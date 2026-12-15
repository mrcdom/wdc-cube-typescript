/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { isSqlNode, Param, quoteName, quoteText, RawSql, SqlTemplate, type RenderContext, type SqlNode } from './Sql.js'

/** A value or an expression of the same type (a nullable column included: comparing with `NULL` is never true). */
export type FieldOrValue<T> = T | Field<T | null>

function arg(value: unknown): SqlNode {
    return value instanceof Field ? value : new Param(value)
}

// :: Conditions

/** A boolean expression for `WHERE`, `ON` or `CASE`. */
export abstract class Condition implements SqlNode {
    abstract render(ctx: RenderContext): string

    /** `this AND other`. */
    and(other: Condition | null | undefined): Condition {
        return and(this, other)
    }

    /** `this OR other`. */
    or(other: Condition | null | undefined): Condition {
        return or(this, other)
    }

    /** `NOT this`. */
    not(): Condition {
        return not(this)
    }
}

class TemplateCondition extends Condition {
    constructor(readonly node: SqlNode) {
        super()
    }

    render(ctx: RenderContext): string {
        return this.node.render(ctx)
    }
}

class ConstantCondition extends Condition {
    constructor(readonly text: 'TRUE' | 'FALSE') {
        super()
    }

    render(): string {
        return this.text
    }
}

/**
 * The condition that filters nothing. Joined with others it disappears, and alone it leaves the `WHERE` out — never
 * a false condition, which would turn "no filter" into "no results".
 */
class NoCondition extends Condition {
    render(): string {
        return 'TRUE'
    }
}

const NO_CONDITION: Condition = new NoCondition()
const TRUE_CONDITION: Condition = new ConstantCondition('TRUE')
const FALSE_CONDITION: Condition = new ConstantCondition('FALSE')

class Junction extends Condition {
    constructor(
        readonly operator: 'AND' | 'OR',
        readonly conditions: readonly Condition[]
    ) {
        super()
    }

    render(ctx: RenderContext): string {
        return '(' + this.conditions.map((c) => c.render(ctx)).join(` ${this.operator} `) + ')'
    }
}

class Not extends Condition {
    constructor(readonly condition: Condition) {
        super()
    }

    render(ctx: RenderContext): string {
        return `NOT (${this.condition.render(ctx)})`
    }
}

class Exists extends Condition {
    constructor(readonly query: SqlNode) {
        super()
    }

    render(ctx: RenderContext): string {
        return `EXISTS (${this.query.render(ctx)})`
    }
}

function junction(operator: 'AND' | 'OR', conditions: readonly (Condition | null | undefined)[]): Condition {
    const useful = conditions.filter((c): c is Condition => c != null && c !== NO_CONDITION)
    if (useful.length === 0) {
        return NO_CONDITION
    }
    return useful.length === 1 ? useful[0] : new Junction(operator, useful)
}

/** The condition that filters nothing ({@link Condition}s joined with it stay as they are). */
export function noCondition(): Condition {
    return NO_CONDITION
}

/** Whether the condition is {@link noCondition}. */
export function isNoCondition(condition: Condition | null | undefined): boolean {
    return condition === NO_CONDITION
}

/** `TRUE`. */
export function trueCondition(): Condition {
    return TRUE_CONDITION
}

/** `FALSE`. */
export function falseCondition(): Condition {
    return FALSE_CONDITION
}

/** Joins with `AND`, skipping `null`s and {@link noCondition}; nothing left is {@link noCondition}. */
export function and(...conditions: (Condition | null | undefined)[]): Condition {
    return junction('AND', conditions)
}

/** Joins with `OR`, skipping `null`s and {@link noCondition}; nothing left is {@link noCondition}. */
export function or(...conditions: (Condition | null | undefined)[]): Condition {
    return junction('OR', conditions)
}

/** `NOT condition`. */
export function not(condition: Condition): Condition {
    return new Not(condition)
}

/** `EXISTS (query)`. */
export function exists(query: SqlNode): Condition {
    return new Exists(query)
}

/** A condition written as SQL; see {@link sql}. */
export function condition(strings: TemplateStringsArray, ...parts: unknown[]): Condition {
    return new TemplateCondition(new SqlTemplate(strings, parts))
}

function binary(left: SqlNode, operator: string, right: unknown): Condition {
    const r = arg(right)
    return new TemplateCondition({ render: (ctx) => `${left.render(ctx)} ${operator} ${r.render(ctx)}` })
}

// :: Sorting

/** A field with a direction, for `ORDER BY`. */
export class SortField implements SqlNode {
    constructor(
        readonly field: Field<unknown>,
        readonly order: 'ASC' | 'DESC',
        readonly nulls?: 'FIRST' | 'LAST'
    ) {}

    /** The same order with the nulls first. */
    nullsFirst(): SortField {
        return new SortField(this.field, this.order, 'FIRST')
    }

    /** The same order with the nulls last. */
    nullsLast(): SortField {
        return new SortField(this.field, this.order, 'LAST')
    }

    render(ctx: RenderContext): string {
        const nulls = this.nulls ? ` NULLS ${this.nulls}` : ''
        return `${this.field.render(ctx)} ${this.order}${nulls}`
    }
}

// :: Fields

/**
 * A typed SQL expression: a column, a bound value, a subquery or a piece of SQL. The type parameter is the value it
 * holds on the TypeScript side; it only serves the compiler.
 */
export abstract class Field<T = unknown> implements SqlNode {
    declare readonly __type?: T

    abstract render(ctx: RenderContext): string

    /** `this = value`. */
    eq(value: FieldOrValue<T>): Condition {
        return binary(this, '=', value)
    }

    /** `this <> value`. */
    ne(value: FieldOrValue<T>): Condition {
        return binary(this, '<>', value)
    }

    /** `this < value`. */
    lt(value: FieldOrValue<T>): Condition {
        return binary(this, '<', value)
    }

    /** `this <= value`. */
    le(value: FieldOrValue<T>): Condition {
        return binary(this, '<=', value)
    }

    /** `this > value`. */
    gt(value: FieldOrValue<T>): Condition {
        return binary(this, '>', value)
    }

    /** `this >= value`. */
    ge(value: FieldOrValue<T>): Condition {
        return binary(this, '>=', value)
    }

    /** `this BETWEEN start AND end`. */
    between(start: FieldOrValue<T>, end: FieldOrValue<T>): Condition {
        const s = arg(start)
        const e = arg(end)
        return new TemplateCondition({
            render: (ctx) => `${this.render(ctx)} BETWEEN ${s.render(ctx)} AND ${e.render(ctx)}`
        })
    }

    /**
     * `this IN (values)`, or `this IN (subquery)`. An empty list is `FALSE`: in nothing, no row is.
     *
     * A list of values is one parameter, an array — `this = ANY($1)`, which PostgreSQL makes of an `IN` list anyway —
     * so the statement's text does not change with the size of the list, and one prepared statement serves them all.
     * A list holding expressions stays `IN (…)`.
     */
    in(values: readonly FieldOrValue<T>[] | SqlNode): Condition {
        if (!Array.isArray(values)) {
            const query = values as SqlNode
            return new TemplateCondition({ render: (ctx) => `${this.render(ctx)} IN (${query.render(ctx)})` })
        }
        if (values.length === 0) {
            return FALSE_CONDITION
        }
        if (!values.some(isSqlNode)) {
            const list = [...values]
            return new TemplateCondition({ render: (ctx) => `${this.render(ctx)} = ANY(${ctx.bind(list)})` })
        }
        const args = values.map(arg)
        return new TemplateCondition({
            render: (ctx) => `${this.render(ctx)} IN (${args.map((a) => a.render(ctx)).join(', ')})`
        })
    }

    /** `this IS NULL`. */
    isNull(): Condition {
        return new TemplateCondition({ render: (ctx) => `${this.render(ctx)} IS NULL` })
    }

    /** `this IS NOT NULL`. */
    isNotNull(): Condition {
        return new TemplateCondition({ render: (ctx) => `${this.render(ctx)} IS NOT NULL` })
    }

    /** `this LIKE pattern [ESCAPE escape]`. */
    like(pattern: FieldOrValue<string>, escape?: string): Condition {
        return this.#like('LIKE', pattern, escape)
    }

    /** `this ILIKE pattern [ESCAPE escape]`: case-insensitive. */
    likeIgnoreCase(pattern: FieldOrValue<string>, escape?: string): Condition {
        return this.#like('ILIKE', pattern, escape)
    }

    /**
     * `wdc_words(this) @@ wdc_words_query(text)`: each word of the text starts some word of this column, accents and
     * case aside (`Words` of `wdc-persistence-domain`). The two functions come from `wordsDdl`, and an index on
     * `wdc_words(column)` answers it (`wordsIndex`); both are resolved through the session's `search_path`.
     */
    matchesWords(text: FieldOrValue<string>): Condition {
        const t = arg(text)
        return new TemplateCondition({
            render: (ctx) => `wdc_words(${this.render(ctx)}) @@ wdc_words_query(${t.render(ctx)})`
        })
    }

    #like(operator: string, pattern: FieldOrValue<string>, escape: string | undefined): Condition {
        const p = arg(pattern)
        const esc = escape === undefined ? '' : ` ESCAPE ${quoteText(escape)}`
        return new TemplateCondition({ render: (ctx) => `${this.render(ctx)} ${operator} ${p.render(ctx)}${esc}` })
    }

    /** Ascending. */
    asc(): SortField {
        return new SortField(this, 'ASC')
    }

    /** Descending. */
    desc(): SortField {
        return new SortField(this, 'DESC')
    }

    /** The field under a name, for a select list. */
    as(alias: string): AliasedField<T> {
        return new AliasedField(this, alias)
    }
}

/** A field named in a select list: `expr AS "alias"`. */
export class AliasedField<T = unknown> implements SqlNode {
    declare readonly __type?: T

    constructor(
        readonly field: Field<T>,
        readonly alias: string
    ) {}

    render(ctx: RenderContext): string {
        return `${this.field.render(ctx)} AS ${quoteName(this.alias)}`
    }
}

class NodeField<T> extends Field<T> {
    constructor(readonly node: SqlNode) {
        super()
    }

    render(ctx: RenderContext): string {
        return this.node.render(ctx)
    }
}

class SubqueryField<T> extends Field<T> {
    constructor(readonly query: SqlNode) {
        super()
    }

    render(ctx: RenderContext): string {
        return `(${this.query.render(ctx)})`
    }
}

/** A bound value as a field. */
export function val<T>(value: T): Field<T> {
    return new NodeField<T>(new Param(value))
}

/** A piece of SQL inlined as is, as a field. Never build one from user input. */
export function inline<T = unknown>(text: string): Field<T> {
    return new NodeField<T>(new RawSql(text))
}

/** A text literal inlined (quoted), as a field. */
export function inlineText(text: string): Field<string> {
    return new NodeField<string>(new RawSql(quoteText(text)))
}

/**
 * A field written as SQL: template strings are inlined, {@link SqlNode}s (fields, queries) render in place, and any
 * other value is bound as a parameter.
 *
 * ```ts
 * sql<string>`coalesce(${t.NAME}, ${fallback})`
 * ```
 */
export function sql<T = unknown>(strings: TemplateStringsArray, ...parts: unknown[]): Field<T> {
    return new NodeField<T>(new SqlTemplate(strings, parts))
}

/** A node as a field. */
export function fieldOf<T = unknown>(node: SqlNode): Field<T> {
    return new NodeField<T>(node)
}

/** A scalar subquery as a field: `(select …)`. */
export function subquery<T = unknown>(query: SqlNode): Field<T> {
    return new SubqueryField<T>(query)
}

/** `count(*)`. */
export function count(): Field<number> {
    return inline<number>('count(*)')
}

class RowField extends Field<readonly unknown[]> {
    constructor(readonly fields: readonly Field<unknown>[]) {
        super()
    }

    render(ctx: RenderContext): string {
        return '(' + this.fields.map((f) => f.render(ctx)).join(', ') + ')'
    }
}

/**
 * A row value: `(a, b)`. Compares as a whole, which is how a composite key is matched against a subquery:
 *
 * ```ts
 * row(t.PRODUCT_ID, t.UNIT_ID).in(select(k.PRODUCT_ID, k.UNIT_ID).from(k).where(...))
 * ```
 *
 * A single field is returned as it is (no parentheses).
 */
export function row(...fields: Field<unknown>[]): Field<readonly unknown[]> {
    if (fields.length === 0) {
        throw new Error('row(): at least one field')
    }
    return fields.length === 1 ? (fields[0] as Field<readonly unknown[]>) : new RowField(fields)
}
