/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { and, count, Field, inline, isNoCondition, subquery, type Condition, type SortField } from './Field.js'
import { Param, quoteName, renderSql, type RenderContext, type RenderedSql, type SqlNode } from './Sql.js'
import { DerivedTable, type Column, type Sequence, type Table } from './Table.js'

// :: Execution

/** A row as the driver returns it: column name → value. */
export type SqlRow = Record<string, unknown>

/** What a statement answers: its rows and, for writes, how many rows it touched. */
export interface SqlResult {
    readonly rows: readonly SqlRow[]
    /** Rows touched by an `INSERT`/`UPDATE`/`DELETE`; `pg` names it so. */
    readonly rowCount?: number | null
}

/**
 * Runs SQL text with positional parameters (`$1`, `$2`, …). The application supplies it — typically from the current
 * transaction's connection. A `pg` `Client` or `Pool` already fits it; for other drivers, a small adapter.
 */
export interface SqlExecutor {
    query(sql: string, params: readonly unknown[]): Promise<SqlResult>
}

/** A statement that renders to text and parameters. */
export abstract class Statement implements SqlNode {
    abstract render(ctx: RenderContext): string

    /** The text and parameters of this statement. */
    toSql(): RenderedSql {
        return renderSql(this)
    }

    /** Runs it, answering the rows. */
    async fetch(executor: SqlExecutor): Promise<SqlRow[]> {
        const { sql, params } = this.toSql()
        const result = await executor.query(sql, params)
        return [...result.rows]
    }

    /** Runs it, answering the first row, or `null`. */
    async fetchOne(executor: SqlExecutor): Promise<SqlRow | null> {
        const rows = await this.fetch(executor)
        return rows[0] ?? null
    }

    /** Runs it, answering how many rows it touched (or returned, when the driver does not say). */
    async execute(executor: SqlExecutor): Promise<number> {
        const { sql, params } = this.toSql()
        const result = await executor.query(sql, params)
        return result.rowCount ?? result.rows.length
    }
}

function renderWhere(ctx: RenderContext, condition: Condition): string {
    return isNoCondition(condition) ? '' : ` WHERE ${condition.render(ctx)}`
}

// :: Select

/** A select list item. */
export type Selectable = SqlNode

/**
 * A `SELECT`, built in steps and mutable, as jOOQ's `SelectQuery`: `where` and `and` add conditions, `orderBy`,
 * `limit` and `offset` set the rest. Usable as a subquery anywhere a {@link SqlNode} goes.
 */
export class Select extends Statement {
    readonly #fields: Selectable[]
    readonly #from: SqlNode[] = []
    readonly #conditions: Condition[] = []
    readonly #orderBy: SortField[] = []
    #limit: number | undefined
    #offset: number | undefined

    constructor(fields: readonly Selectable[]) {
        super()
        this.#fields = [...fields]
    }

    /** Adds tables to the `FROM`. */
    from(...tables: SqlNode[]): this {
        this.#from.push(...tables)
        return this
    }

    /** Adds conditions (joined by `AND`); `null`s are skipped. */
    where(...conditions: (Condition | null | undefined)[]): this {
        for (const c of conditions) {
            if (c != null) {
                this.#conditions.push(c)
            }
        }
        return this
    }

    /** Adds a condition (joined by `AND`); `null` is skipped. */
    and(condition: Condition | null | undefined): this {
        return this.where(condition)
    }

    /** Same as {@link where}. */
    addConditions(...conditions: (Condition | null | undefined)[]): this {
        return this.where(...conditions)
    }

    /** Adds sort fields. */
    orderBy(...sort: (SortField | readonly SortField[])[]): this {
        for (const s of sort) {
            if (Array.isArray(s)) {
                this.#orderBy.push(...(s as readonly SortField[]))
            } else {
                this.#orderBy.push(s as SortField)
            }
        }
        return this
    }

    /** Same as {@link orderBy}. */
    addOrderBy(...sort: (SortField | readonly SortField[])[]): this {
        return this.orderBy(...sort)
    }

    /** `LIMIT n`. */
    limit(limit: number): this {
        this.#limit = limit
        return this
    }

    /** `OFFSET n`. */
    offset(offset: number): this {
        this.#offset = offset
        return this
    }

    /** The condition of the `WHERE`, as built so far. */
    condition(): Condition {
        return and(...this.#conditions)
    }

    /** This query as a derived table. */
    asTable(alias: string): DerivedTable {
        return new DerivedTable(this, alias)
    }

    /** This query as a scalar field: `(select …)`. */
    asField<T = unknown>(): Field<T> {
        return subquery<T>(this)
    }

    render(ctx: RenderContext): string {
        let out = 'SELECT ' + this.#fields.map((f) => f.render(ctx)).join(', ')
        if (this.#from.length > 0) {
            out += ' FROM ' + this.#from.map((t) => t.render(ctx)).join(', ')
        }
        out += renderWhere(ctx, this.condition())
        if (this.#orderBy.length > 0) {
            out += ' ORDER BY ' + this.#orderBy.map((s) => s.render(ctx)).join(', ')
        }
        if (this.#limit !== undefined) {
            out += ' LIMIT ' + ctx.bind(this.#limit)
        }
        if (this.#offset !== undefined) {
            out += ' OFFSET ' + ctx.bind(this.#offset)
        }
        return out
    }
}

/** `SELECT fields`. */
export function select(...fields: Selectable[]): Select {
    return new Select(fields)
}

/** `SELECT 1`, for `EXISTS`. */
export function selectOne(): Select {
    return new Select([inline('1')])
}

/** `SELECT count(*)`. */
export function selectCount(): Select {
    return new Select([count().as('count')])
}

/** Runs a {@link selectCount}, answering the number. */
export async function fetchCount(executor: SqlExecutor, query: Select): Promise<number> {
    const row = await query.fetchOne(executor)
    return row === null ? 0 : Number(Object.values(row)[0])
}

/** Asks the sequence for its next value. */
export async function nextval(executor: SqlExecutor, sequence: Sequence): Promise<number> {
    const row = await select(sequence.nextval().as('nextval')).fetchOne(executor)
    return Number(row?.nextval)
}

// :: Writes

function valueNode(value: unknown): SqlNode {
    return value instanceof Field ? value : new Param(value)
}

function renderReturning(ctx: RenderContext, returning: readonly Column[]): string {
    return returning.length === 0 ? '' : ' RETURNING ' + returning.map((c) => quoteName(c.name)).join(', ')
}

/** An `INSERT INTO table (…) VALUES (…)`, set column by column. */
export class Insert extends Statement {
    readonly #table: Table
    readonly #values = new Map<string, SqlNode>()
    #returning: Column[] = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Sets a column to a value or an expression (a subquery, say). */
    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.#values.set(column.name, valueNode(value))
        return this
    }

    /** `RETURNING columns`. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    render(ctx: RenderContext): string {
        const names = [...this.#values.keys()].map(quoteName).join(', ')
        const values = [...this.#values.values()].map((v) => v.render(ctx)).join(', ')
        const table = quoteName(this.#table.tableName)
        return `INSERT INTO ${table} (${names}) VALUES (${values})${renderReturning(ctx, this.#returning)}`
    }
}

/** An `UPDATE table SET … WHERE …`. */
export class Update extends Statement {
    readonly #table: Table
    readonly #values = new Map<string, SqlNode>()
    readonly #conditions: Condition[] = []
    #returning: Column[] = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Sets a column to a value or an expression. */
    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.#values.set(column.name, valueNode(value))
        return this
    }

    /** Adds conditions (joined by `AND`). */
    where(...conditions: (Condition | null | undefined)[]): this {
        for (const c of conditions) {
            if (c != null) {
                this.#conditions.push(c)
            }
        }
        return this
    }

    /** `RETURNING columns`. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    render(ctx: RenderContext): string {
        const sets = [...this.#values.entries()].map(([name, v]) => `${quoteName(name)} = ${v.render(ctx)}`)
        return (
            `UPDATE ${this.#table.render()} SET ${sets.join(', ')}` +
            renderWhere(ctx, and(...this.#conditions)) +
            renderReturning(ctx, this.#returning)
        )
    }
}

/** A `DELETE FROM table WHERE …`. */
export class Delete extends Statement {
    readonly #table: Table
    readonly #conditions: Condition[] = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Adds conditions (joined by `AND`). */
    where(...conditions: (Condition | null | undefined)[]): this {
        for (const c of conditions) {
            if (c != null) {
                this.#conditions.push(c)
            }
        }
        return this
    }

    render(ctx: RenderContext): string {
        return `DELETE FROM ${this.#table.render()}` + renderWhere(ctx, and(...this.#conditions))
    }
}

/** `INSERT INTO table`. */
export function insertInto(table: Table): Insert {
    return new Insert(table)
}

/** `UPDATE table`. */
export function update(table: Table): Update {
    return new Update(table)
}

/** `DELETE FROM table`. */
export function deleteFrom(table: Table): Delete {
    return new Delete(table)
}
