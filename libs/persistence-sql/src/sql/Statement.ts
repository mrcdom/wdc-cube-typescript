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

/** How a joined table is joined. */
export type JoinKind = 'JOIN' | 'LEFT JOIN' | 'JOIN LATERAL' | 'LEFT JOIN LATERAL'

/** A join of a `FROM` item: `LEFT JOIN "T" AS "t" ON …`. */
class Join implements SqlNode {
    constructor(
        readonly kind: JoinKind,
        readonly target: SqlNode,
        readonly on: Condition
    ) {}

    render(ctx: RenderContext): string {
        const on = isNoCondition(this.on) ? 'TRUE' : this.on.render(ctx)
        return ` ${this.kind} ${this.target.render(ctx)} ON ${on}`
    }
}

/** A `FROM` item with the joins attached to it. */
interface FromItem {
    readonly table: SqlNode
    readonly joins: Join[]
}

/**
 * A `SELECT`, built in steps and mutable, as jOOQ's `SelectQuery`: `where` and `and` add conditions, `orderBy`,
 * `limit` and `offset` set the rest. Usable as a subquery anywhere a {@link SqlNode} goes.
 *
 * Joins (`join`, `leftJoin`, `leftJoinLateral`) attach to the `FROM` item added last <b>when they are called</b>:
 * `from(a).leftJoin(b, …).from(c)` renders `FROM a LEFT JOIN b ON … , c`, so a lateral join always sees the table it
 * was declared after, whatever is added to the `FROM` later.
 */
export class Select extends Statement {
    readonly #fields: Selectable[]
    readonly #from: FromItem[] = []
    readonly #conditions: Condition[] = []
    readonly #groupBy: SqlNode[] = []
    readonly #having: Condition[] = []
    readonly #orderBy: SortField[] = []
    #limit: number | undefined
    #offset: number | undefined

    constructor(fields: readonly Selectable[]) {
        super()
        this.#fields = [...fields]
    }

    /** Adds tables to the `FROM`. */
    from(...tables: SqlNode[]): this {
        for (const table of tables) {
            this.#from.push({ table, joins: [] })
        }
        return this
    }

    #join(kind: JoinKind, target: SqlNode, on: readonly (Condition | null | undefined)[]): this {
        const last = this.#from.at(-1)
        if (last === undefined) {
            throw new Error('Select: a join needs a FROM item to attach to')
        }
        last.joins.push(new Join(kind, target, and(...on)))
        return this
    }

    /** `JOIN table ON conditions` (an inner join), attached to the last `FROM` item. */
    join(table: SqlNode, ...on: (Condition | null | undefined)[]): this {
        return this.#join('JOIN', table, on)
    }

    /** `LEFT JOIN table ON conditions`, attached to the last `FROM` item. */
    leftJoin(table: SqlNode, ...on: (Condition | null | undefined)[]): this {
        return this.#join('LEFT JOIN', table, on)
    }

    /**
     * `LEFT JOIN LATERAL (query) AS alias ON TRUE`: a subquery that may refer to the columns of the tables before it,
     * evaluated for each of their rows — what a correlated scalar subquery does, but readable as a table (several
     * columns), and planned by PostgreSQL as an ordinary join when it is simple enough to be pulled up.
     */
    leftJoinLateral(query: SqlNode, alias: string, ...on: (Condition | null | undefined)[]): this {
        return this.#join('LEFT JOIN LATERAL', new DerivedTable(query, alias), on)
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

    /** Adds expressions to the `GROUP BY`. */
    groupBy(...fields: SqlNode[]): this {
        this.#groupBy.push(...fields)
        return this
    }

    /** Adds conditions to the `HAVING` (joined by `AND`); `null`s are skipped. */
    having(...conditions: (Condition | null | undefined)[]): this {
        for (const c of conditions) {
            if (c != null) {
                this.#having.push(c)
            }
        }
        return this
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

    /**
     * Whether this select reads one table and has nothing but conditions — no join, grouping, order or slice: its
     * `WHERE` can then stand as the `ON` of a join of that table (internal use).
     */
    isOnlyFiltered(): boolean {
        return (
            this.#from.length === 1 &&
            this.#from[0]!.joins.length === 0 &&
            this.#groupBy.length === 0 &&
            this.#having.length === 0 &&
            this.#orderBy.length === 0 &&
            this.#limit === undefined &&
            this.#offset === undefined
        )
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
            out +=
                ' FROM ' +
                this.#from.map((f) => f.table.render(ctx) + f.joins.map((j) => j.render(ctx)).join('')).join(', ')
        }
        out += renderWhere(ctx, this.condition())
        if (this.#groupBy.length > 0) {
            out += ' GROUP BY ' + this.#groupBy.map((g) => g.render(ctx)).join(', ')
        }
        const having = and(...this.#having)
        if (!isNoCondition(having)) {
            out += ' HAVING ' + having.render(ctx)
        }
        if (this.#orderBy.length > 0) {
            out += ' ORDER BY ' + this.#orderBy.map((s) => s.render(ctx)).join(', ')
        }
        if (this.#limit !== undefined) {
            // The limit is written in the text — an integer, the size of a page — so that the plan of a prepared
            // statement knows it: bound, PostgreSQL's generic plan takes an unknown limit for a tenth of the rows, and
            // chooses nested loops for a page of a thousand. The offset, of many values, stays bound.
            out +=
                ' LIMIT ' +
                (Number.isSafeInteger(this.#limit) && this.#limit >= 0 ? String(this.#limit) : ctx.bind(this.#limit))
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

/** Sets the columns of a row being written: what {@link Insert}, {@link Update} and an {@link InsertRow} share. */
export interface ColumnSetter {
    /** Sets a column to a value or an expression (a subquery, say). */
    set<T>(column: Column<T>, value: T | Field<T> | null): this
}

/** One row of a multi-row {@link Insert}, as {@link Insert.values} hands it to its callback. */
export class InsertRow implements ColumnSetter {
    /** @internal */
    readonly values = new Map<string, SqlNode>()

    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.values.set(column.name, valueNode(value))
        return this
    }
}

/**
 * An `INSERT INTO table (…) VALUES (…), (…)`, set column by column.
 *
 * One row with {@link set}; several with {@link values}, which renders a single statement:
 *
 * ```ts
 * await insertInto(EN_PHONE)
 *     .values(phones, (row, phone, i) => row.set(EN_PHONE.CUSTOMER_ID, id).set(EN_PHONE.POS, i + 1).set(EN_PHONE.NUMBER, phone))
 *     .execute(executor)
 * ```
 *
 * The column list is the union of the columns the rows set, in the order they are first met; a row that leaves one
 * out gets its `DEFAULT`. With no row at all, nothing is sent to the database ({@link execute} answers `0`,
 * {@link fetch} an empty list). Every value is a bound parameter: PostgreSQL takes at most 65535 per statement, so
 * split bulk loads in batches (rows × columns below that).
 */
export class Insert extends Statement {
    readonly #table: Table
    readonly #rows: InsertRow[] = []
    #returning: Column[] = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Sets a column of the current row (the last one added; the first one when none was) to a value or an expression. */
    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        let current = this.#rows.at(-1)
        if (current === undefined) {
            current = new InsertRow()
            this.#rows.push(current)
        }
        current.set(column, value)
        return this
    }

    /**
     * Adds one row per item; `set` writes the row's columns. An empty row set by {@link set} before is replaced, not
     * kept: `insertInto(t).values(items, …)` inserts exactly the items.
     */
    values<R>(items: Iterable<R>, set: (row: InsertRow, item: R, index: number) => void): this {
        if (this.#rows.length === 1 && this.#rows[0].values.size === 0) {
            this.#rows.length = 0
        }
        let index = 0
        for (const item of items) {
            const row = new InsertRow()
            set(row, item, index++)
            this.#rows.push(row)
        }
        return this
    }

    /** How many rows this statement inserts. */
    rowCount(): number {
        return this.#rows.length
    }

    /** `RETURNING columns`. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    override async fetch(executor: SqlExecutor): Promise<SqlRow[]> {
        return this.#rows.length === 0 ? [] : super.fetch(executor)
    }

    override async execute(executor: SqlExecutor): Promise<number> {
        return this.#rows.length === 0 ? 0 : super.execute(executor)
    }

    render(ctx: RenderContext): string {
        if (this.#rows.length === 0) {
            throw new Error(`INSERT INTO ${this.#table.tableName}: no row to insert`)
        }
        const columns: string[] = []
        const seen = new Set<string>()
        for (const row of this.#rows) {
            for (const name of row.values.keys()) {
                if (!seen.has(name)) {
                    seen.add(name)
                    columns.push(name)
                }
            }
        }
        const tuples = this.#rows.map(
            (row) => '(' + columns.map((name) => row.values.get(name)?.render(ctx) ?? 'DEFAULT').join(', ') + ')'
        )
        const table = quoteName(this.#table.tableName)
        return (
            `INSERT INTO ${table} (${columns.map(quoteName).join(', ')}) VALUES ${tuples.join(', ')}` +
            renderReturning(ctx, this.#returning)
        )
    }
}

/** An `UPDATE table SET … WHERE …`. */
export class Update extends Statement implements ColumnSetter {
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

    /** Whether any column was set: an `UPDATE` with nothing to set is not a statement. */
    hasValues(): boolean {
        return this.#values.size > 0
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
