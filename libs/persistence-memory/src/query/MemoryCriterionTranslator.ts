/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException, Operator, TextCriterion } from 'wdc-persistence-domain'
import type { Criterion, Predicate } from 'wdc-persistence-domain'

import { compareValues, sameValue, valueKey } from '../util/values.js'

/**
 * A condition on a row: `true` when the row matches. The in-memory counterpart of a SQL condition.
 *
 * SQL's third value — *unknown*, the result of comparing with `NULL` — counts as `false`. That is exact here because
 * the translation never negates a condition: `unknown AND x` and `false AND x` both drop the row, and `unknown OR x`
 * and `false OR x` both leave it to `x`.
 */
export type RowCondition<Row> = (row: Readonly<Row>) => boolean

/** Converts a criterion value into the value stored in the row (the domain type into the column type). */
export type ValueConverter<A, B> = (value: A) => B

const cache = new Map<string, RegExp>()
const CACHE_MAX = 256

/**
 * The regular expression of a `LIKE` pattern: `%` is any run of characters, `_` one character, and
 * {@link TextCriterion.ESCAPE} makes the next character literal. Anchored at both ends, as `LIKE` is.
 *
 * @throws InvalidRequestException if the pattern ends in an escape that escapes nothing (as the SQL translation)
 */
export function likePattern(pattern: string, ignoreCase: boolean): RegExp {
    const id = (ignoreCase ? 'i' : 's') + pattern
    const cached = cache.get(id)
    if (cached) {
        return cached
    }
    let source = '^'
    let escaped = false
    for (const ch of pattern) {
        if (escaped) {
            source += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
            escaped = false
        } else if (ch === TextCriterion.ESCAPE) {
            escaped = true
        } else if (ch === '%') {
            source += '[\\s\\S]*'
        } else if (ch === '_') {
            source += '[\\s\\S]'
        } else {
            source += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
        }
    }
    if (escaped) {
        throw new InvalidRequestException('criterion: LIKE pattern ends in an escape that escapes nothing')
    }
    const regex = new RegExp(source + '$', ignoreCase ? 'iu' : 'u')
    if (cache.size >= CACHE_MAX) cache.clear()
    cache.set(id, regex)
    return regex
}

/** A value compared by order: nothing is not before or after anything — refused (400) rather than matching no row. */
function compared<V>(op: Operator, value: V | null): V {
    if (value == null) {
        throw new InvalidRequestException(`criterion: ${op} needs a value`)
    }
    return value
}

function text(op: Operator, value: unknown): string {
    if (typeof value !== 'string') {
        throw new InvalidRequestException(`criterion: ${op} only applies to text`)
    }
    return value
}

/** The kind of a value for the `IN` lookup: values of one kind compare by their {@link valueKey}. */
function kindOf(value: unknown): string {
    if (value instanceof Date) return 'date'
    if (value instanceof Uint8Array) return 'bytes'
    return typeof value
}

const LOOKUP_KINDS = new Set(['number', 'string', 'boolean', 'bigint', 'date', 'bytes'])

/**
 * The lookup of an `IN` list: a `Set` of the values' keys when they are all of one kind, answering `true`/`false` for a
 * row value of that kind — a hash lookup instead of a scan of the list. `undefined` sends the value to the linear
 * comparison, which keeps its rules (a number and a bigint are equal; a number and a text do not compare, and throw).
 */
function inLookup(given: readonly unknown[]): (value: unknown) => boolean | undefined {
    if (given.length === 0) return () => false
    const kind = kindOf(given[0])
    if (!LOOKUP_KINDS.has(kind) || given.some((g) => kindOf(g) !== kind)) {
        return () => undefined
    }
    const keys = new Set(given.map(valueKey))
    return (value) => (kindOf(value) === kind ? keys.has(valueKey(value)) : undefined)
}

function predicateCondition<A, B>(
    column: (row: never) => B | null | undefined,
    predicate: Predicate<A>,
    converter: ValueConverter<A, B> | undefined
): (row: never) => boolean {
    const op = predicate.operator
    if (op === 'IS_NULL') {
        return (row) => column(row) == null
    }
    if (op === 'IS_NOT_NULL') {
        return (row) => column(row) != null
    }
    const values = predicate.values.map((v) => (v == null ? null : converter ? converter(v) : (v as unknown as B)))
    if (!Operator.accepts(op, values.length)) {
        // Refused, not dropped: a field set with no condition behind it would make a guarded delete delete everything.
        throw new Error(`criterion: ${op} doesn't accept ${values.length} value(s)`)
    }
    const cmp = (row: never, test: (c: number) => boolean, value: B) => {
        const v = column(row)
        return v != null && test(compareValues(v, value))
    }
    switch (op) {
        case 'EQ': {
            const value = values[0]
            return value == null ? (row) => column(row) == null : (row) => cmp(row, (c) => c === 0, value)
        }
        case 'NE': {
            const value = values[0]
            return value == null ? (row) => column(row) != null : (row) => cmp(row, (c) => c !== 0, value)
        }
        case 'GT': {
            const value = compared(op, values[0])
            return (row) => cmp(row, (c) => c > 0, value)
        }
        case 'GE': {
            const value = compared(op, values[0])
            return (row) => cmp(row, (c) => c >= 0, value)
        }
        case 'LT': {
            const value = compared(op, values[0])
            return (row) => cmp(row, (c) => c < 0, value)
        }
        case 'LE': {
            const value = compared(op, values[0])
            return (row) => cmp(row, (c) => c <= 0, value)
        }
        case 'LIKE':
        case 'ILIKE': {
            const regex = likePattern(text(op, values[0]), op === 'ILIKE')
            return (row) => {
                const v = column(row)
                return typeof v === 'string' && regex.test(v)
            }
        }
        case 'BETWEEN': {
            const start = compared(op, values[0])
            const end = compared(op, values[1])
            return (row) => {
                const v = column(row)
                return v != null && compareValues(v, start) >= 0 && compareValues(v, end) <= 0
            }
        }
        case 'IN': {
            // An empty list matches no row; a null in the list matches the rows where the column is null.
            const given = values.filter((v): v is B => v != null)
            const withNull = given.length !== values.length
            const lookup = inLookup(given)
            return (row) => {
                const v = column(row)
                if (v == null) return withNull
                const found = lookup(v)
                return found ?? given.some((g) => sameValue(v, g))
            }
        }
        default:
            throw new Error(`criterion: unknown operator ${String(op)}`)
    }
}

/**
 * Translates a criteria field into a {@link RowCondition} — the in-memory counterpart of the SQL `CriterionTranslator`,
 * with the same rules:
 *
 * - **A field that is not set returns `null`** and stays out; an entirely empty criteria matches every row — never
 *   none, which would turn "no filter" into "no results".
 * - The requests of a field join with `AND`, or with `OR` when the field was marked with `or()`.
 * - `EQ null` / `NE null` are `IS NULL` / `IS NOT NULL`; any other comparison with a null column is not true.
 * - `IN []` matches no row; a `null` in the list matches the null column.
 * - `LIKE`/`ILIKE` follow {@link TextCriterion}: `%`, `_` and the escape `\`. A pattern ending in a lone escape, an
 *   ordered comparison with null, or an operator with the wrong count of values is refused.
 */
export const MemoryCriterionTranslator = {
    /**
     * Condition of a field over one column.
     *
     * @param column - reads the column from the row
     * @param converter - converts the criterion's value into the column's type, when they differ
     */
    translate<Row, A, B = A>(
        column: (row: Readonly<Row>) => B | null | undefined,
        criterion: Criterion<unknown, A> | null | undefined,
        converter?: ValueConverter<A, B>
    ): RowCondition<Row> | null {
        if (criterion == null || !criterion.isSet()) {
            return null
        }
        const ofField = criterion
            .predicates()
            .map((p) => predicateCondition(column as (row: never) => B, p, converter) as RowCondition<Row>)
        if (ofField.length === 0) {
            return null
        }
        if (ofField.length === 1) {
            return ofField[0]
        }
        return criterion.disjunctive() ? MemoryCriterionTranslator.or(ofField) : MemoryCriterionTranslator.and(ofField)
    },

    /**
     * Condition of a field that applies to **several** columns: the row matches when any column satisfies the whole
     * field. `null` when the field is not set or there are no columns.
     */
    translateAny<Row, A, B = A>(
        columns: readonly ((row: Readonly<Row>) => B | null | undefined)[],
        criterion: Criterion<unknown, A> | null | undefined,
        converter?: ValueConverter<A, B>
    ): RowCondition<Row> | null {
        const ofColumns: RowCondition<Row>[] = []
        for (const column of columns) {
            const c = MemoryCriterionTranslator.translate(column, criterion, converter)
            if (c) ofColumns.push(c)
        }
        if (ofColumns.length === 0) {
            return null
        }
        return ofColumns.length === 1 ? ofColumns[0] : MemoryCriterionTranslator.or(ofColumns)
    },

    /**
     * Condition of the alternative groups (`Criteria.anyOf()`): at least one must hold. A group that translates to no
     * condition holds for every row and makes the whole alternative hold: the result is then `null`.
     */
    anyOf<Row, C>(
        groups: readonly C[] | null | undefined,
        apply: (group: C) => RowCondition<Row> | null
    ): RowCondition<Row> | null {
        if (groups == null || groups.length === 0) {
            return null
        }
        const alternatives: RowCondition<Row>[] = []
        for (const group of groups) {
            const c = apply(group)
            if (c == null) {
                return null
            }
            alternatives.push(c)
        }
        return alternatives.length === 1 ? alternatives[0] : MemoryCriterionTranslator.or(alternatives)
    },

    /** Joins the conditions that are not `null` with `AND`; `null` when none is left (no filter). */
    and<Row>(conditions: readonly (RowCondition<Row> | null | undefined)[]): RowCondition<Row> | null {
        const useful = conditions.filter((c): c is RowCondition<Row> => c != null)
        if (useful.length === 0) return null
        if (useful.length === 1) return useful[0]
        return (row) => useful.every((c) => c(row))
    },

    /** Joins the conditions with `OR`. */
    or<Row>(conditions: readonly RowCondition<Row>[]): RowCondition<Row> {
        return (row) => conditions.some((c) => c(row))
    }
} as const
