/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { and, count, Field, inline, isNoCondition, subquery, type Condition, type SortField } from './Field.js'
import { Param, quoteName, renderSql, SqlTemplate, type RenderContext, type RenderedSql, type SqlNode } from './Sql.js'
import { Column, DerivedTable, type Sequence, type Table, type TableLike } from './Table.js'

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
    readonly #with: CommonTableExpression[] = []

    abstract render(ctx: RenderContext): string

    /** Adds common table expressions, written before the statement: `WITH "a" AS (…), "b" AS (…) …`. */
    with(...ctes: CommonTableExpression[]): this {
        this.#with.push(...ctes)
        return this
    }

    /** The `WITH` of the statement, ending in a space; empty with none. */
    protected renderWith(ctx: RenderContext): string {
        return this.#with.length === 0 ? '' : 'WITH ' + this.#with.map((c) => c.definition(ctx)).join(', ') + ' '
    }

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

/**
 * A common table expression: a query named, written in the `WITH` of a statement ({@link Statement.with}) and read
 * as a table — in a `FROM`, an `UPDATE … FROM`, a subquery. Its columns are those of the query's select list, read by
 * name with {@link field}.
 *
 * ```ts
 * const next = cte('next', select(q.ID).from(q).where(q.STATUS.eq('new')).orderBy(q.ID.asc()).limit(1)
 *     .forUpdate({ skipLocked: true }))
 * update(q).with(next).set(q.STATUS, 'taken').from(next).where(q.ID.eq(next.field('ID'))).returningAll()
 * ```
 */
export class CommonTableExpression implements TableLike {
    constructor(
        readonly name: string,
        readonly query: SqlNode
    ) {}

    get qualifier(): string {
        return this.name
    }

    /** A column of the query, by the name its select list gives it. */
    field<T = unknown>(name: string): Column<T> {
        return new Column<T>(this, name)
    }

    /** `"name" AS (query)`, as the `WITH` writes it. */
    definition(ctx: RenderContext): string {
        return `${quoteName(this.name)} AS (${this.query.render(ctx)})`
    }

    render(): string {
        return quoteName(this.name)
    }
}

/** A query named, for the `WITH` of a statement: see {@link CommonTableExpression}. */
export function cte(name: string, query: SqlNode): CommonTableExpression {
    return new CommonTableExpression(name, query)
}

/** A statement written as SQL: see {@link statement}. */
class SqlStatement extends Statement {
    constructor(readonly node: SqlNode) {
        super()
    }

    render(ctx: RenderContext): string {
        return this.renderWith(ctx) + this.node.render(ctx)
    }
}

/**
 * A statement written as SQL, run as the others are (`fetch`, `fetchOne`, `execute`): the template's strings are the
 * text, a {@link SqlNode} in it (a field, a table, a query) renders in place, and any other value is a bound
 * parameter. Either a tag, or over a node (`sql`, `condition`, a query):
 *
 * ```ts
 * await statement`select * from "T" where "ID" = ${id}`.fetch(executor) // … "ID" = $1, [id]
 * await statement(sql`select * from ${t} where ${t.ID} = ${id}`).fetchOne(executor)
 * ```
 *
 * The text is sent as written: never build its strings from user input — a value goes in a `${…}`.
 */
export function statement(node: SqlNode): Statement
export function statement(strings: TemplateStringsArray, ...parts: unknown[]): Statement
export function statement(first: SqlNode | TemplateStringsArray, ...parts: unknown[]): Statement {
    if (Array.isArray(first) && 'raw' in first) {
        return new SqlStatement(new SqlTemplate(first as TemplateStringsArray, parts))
    }
    return new SqlStatement(first as SqlNode)
}

/** The row lock of a {@link Select.forUpdate}. */
export interface ForUpdateOptions {
    /** `OF`: the tables whose rows are locked; all those of the `FROM` when left out. */
    readonly of?: readonly TableLike[]
    /** `SKIP LOCKED`: a row another transaction holds is left out, not waited for (a queue's next item). */
    readonly skipLocked?: boolean
    /** `NOWAIT`: a row another transaction holds fails the statement, not waited for. */
    readonly noWait?: boolean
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
    #distinct = false
    #lock: ForUpdateOptions | undefined

    constructor(fields: readonly Selectable[]) {
        super()
        this.#fields = [...fields]
    }

    /** `SELECT DISTINCT`: each row once. */
    distinct(): this {
        this.#distinct = true
        return this
    }

    /**
     * `FOR UPDATE [OF …] [SKIP LOCKED | NOWAIT]`: the rows read are locked until the transaction ends. With
     * `skipLocked`, two transactions reading the same query take different rows — the next item of a queue.
     */
    forUpdate(options: ForUpdateOptions = {}): this {
        if (options.skipLocked === true && options.noWait === true) {
            throw new Error('Select.forUpdate: skipLocked or noWait, not both')
        }
        this.#lock = options
        return this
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
            this.#offset === undefined &&
            !this.#distinct &&
            this.#lock === undefined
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
        let out = this.renderWith(ctx) + (this.#distinct ? 'SELECT DISTINCT ' : 'SELECT ')
        out += this.#fields.map((f) => f.render(ctx)).join(', ')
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
        if (this.#lock !== undefined) {
            out += ' FOR UPDATE'
            const of = this.#lock.of ?? []
            if (of.length > 0) out += ' OF ' + of.map((t) => quoteName(t.qualifier)).join(', ')
            if (this.#lock.skipLocked === true) out += ' SKIP LOCKED'
            else if (this.#lock.noWait === true) out += ' NOWAIT'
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

/** What a `RETURNING` lists: columns, or every column of the table (`*`). */
type Returning = readonly Column[] | 'all'

/**
 * The `RETURNING` of a write. The columns by their names alone, as the table written has them; `qualified` (an
 * `UPDATE … FROM` reads other tables, whose columns may have the same names) by the table's alias or name.
 */
function renderReturning(ctx: RenderContext, returning: Returning, table: Table, qualified: boolean): string {
    if (returning === 'all') return ' RETURNING ' + (qualified ? `${quoteName(table.qualifier)}.*` : '*')
    if (returning.length === 0) return ''
    return ' RETURNING ' + returning.map((c) => (qualified ? c.render() : quoteName(c.name))).join(', ')
}

function addConditions(to: Condition[], conditions: readonly (Condition | null | undefined)[]): void {
    for (const c of conditions) {
        if (c != null) {
            to.push(c)
        }
    }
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

/** The value a conflicting row would have been inserted with: `EXCLUDED."C"`, for {@link OnConflict.doUpdate}. */
export type Excluded = <T>(column: Column<T>) => Field<T>

class ExcludedField<T> extends Field<T> {
    constructor(readonly column: Column<T>) {
        super()
    }

    render(): string {
        return `EXCLUDED.${quoteName(this.column.name)}`
    }
}

const excluded: Excluded = (column) => new ExcludedField(column)

/**
 * What `ON CONFLICT … DO UPDATE` sets on the row already there. A value that reads that row names the table's columns
 * (`t.COUNT`); one that reads the row refused, {@link Excluded}. Its `where` keeps rows from the update: a row it
 * leaves out is neither updated nor inserted.
 */
export class ConflictUpdate implements ColumnSetter {
    /** @internal */
    readonly values = new Map<string, SqlNode>()
    /** @internal */
    readonly conditions: Condition[] = []

    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.values.set(column.name, valueNode(value))
        return this
    }

    /** `DO UPDATE SET … WHERE conditions` (joined by `AND`); `null`s are skipped. */
    where(...conditions: (Condition | null | undefined)[]): this {
        addConditions(this.conditions, conditions)
        return this
    }
}

/** The `ON CONFLICT` of an {@link Insert}, rendered after the rows. */
interface Conflict {
    readonly target: readonly Column[]
    readonly where: Condition | undefined
    readonly update: ConflictUpdate | undefined
}

/** Options of the conflict target: {@link Insert.onConflict}. */
export interface ConflictTargetOptions {
    /**
     * The predicate of a partial unique index (`CREATE UNIQUE INDEX … WHERE a IS NOT NULL`): PostgreSQL takes the index
     * as the conflict's only when the target carries a predicate that implies the index's — write it as the index does.
     */
    readonly where?: Condition
}

/** `ON CONFLICT (target)`, waiting for what to do: {@link Insert.onConflict}. */
export class OnConflict {
    constructor(
        readonly insert: Insert,
        readonly target: readonly Column[],
        readonly apply: (conflict: Conflict) => Insert,
        readonly where?: Condition
    ) {}

    /** `DO NOTHING`: a row that conflicts is not inserted (nor returned). */
    doNothing(): Insert {
        return this.apply({ target: this.target, where: this.where, update: undefined })
    }

    /**
     * `DO UPDATE SET …`: the row already there is updated instead, as `set` writes it.
     *
     * ```ts
     * insertInto(t).set(t.A, a).set(t.B, b).set(t.C, c)
     *     .onConflict(t.A, t.B)
     *     .doUpdate((row, excluded) => row.set(t.C, excluded(t.C)))
     * ```
     */
    doUpdate(set: (row: ConflictUpdate, excluded: Excluded) => unknown): Insert {
        if (this.target.length === 0) {
            throw new Error('ON CONFLICT DO UPDATE needs the conflict target: the columns of a unique index')
        }
        const update = new ConflictUpdate()
        set(update, excluded)
        if (update.values.size === 0) {
            throw new Error('ON CONFLICT DO UPDATE: no column set')
        }
        return this.apply({ target: this.target, where: this.where, update })
    }
}

/**
 * An `INSERT INTO table (…) VALUES (…), (…)`, set column by column, or `INSERT INTO table (…) SELECT …`.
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
 * split bulk loads in batches (rows × columns below that), or insert from an {@link unnestTable}.
 *
 * The rows of a query, with the columns given to {@link insertInto}: `insertInto(t, [t.A, t.B]).select(query)`.
 * Either way, {@link onConflict} says what a row that breaks a unique index does.
 */
export class Insert extends Statement {
    readonly #table: Table
    readonly #columns: readonly Column[] | undefined
    readonly #rows: InsertRow[] = []
    #query: SqlNode | undefined
    #conflict: Conflict | undefined
    #returning: Returning = []

    constructor(table: Table, columns?: readonly Column[]) {
        super()
        this.#table = table
        this.#columns = columns
    }

    #checkRows(what: string): void {
        if (this.#query !== undefined) {
            throw new Error(`INSERT INTO ${this.#table.tableName}: ${what} and a select, not both`)
        }
    }

    /** Sets a column of the current row (the last one added; the first one when none was) to a value or an expression. */
    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.#checkRows('set')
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
        this.#checkRows('values')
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

    /**
     * `INSERT INTO table (columns) SELECT …`: the rows of a query (of a {@link valuesTable}, say), its select list in
     * the order of the columns given to {@link insertInto} — all of the table's, in its order, when none were.
     */
    select(query: SqlNode): this {
        if (this.#rows.length > 0) {
            throw new Error(`INSERT INTO ${this.#table.tableName}: set or values and a select, not both`)
        }
        this.#query = query
        return this
    }

    /**
     * `ON CONFLICT (columns) DO …`: what a row that breaks the unique index of those columns does instead of failing
     * the statement — {@link OnConflict.doNothing} or {@link OnConflict.doUpdate}. With no column, `DO NOTHING`
     * skips a row that breaks any unique index.
     *
     * A partial unique index needs its predicate in the target: `onConflict([t.A, t.B], { where: t.A.isNotNull() })`
     * renders `ON CONFLICT ("a", "b") WHERE "t"."a" IS NOT NULL`.
     */
    onConflict(...columns: Column[]): OnConflict
    onConflict(columns: readonly Column[], options: ConflictTargetOptions): OnConflict
    onConflict(...args: (Column | readonly Column[] | ConflictTargetOptions)[]): OnConflict {
        const apply = (conflict: Conflict) => {
            this.#conflict = conflict
            return this
        }
        if (Array.isArray(args[0])) {
            const columns = args[0] as readonly Column[]
            const where = (args[1] as ConflictTargetOptions | undefined)?.where
            if (where !== undefined && columns.length === 0) {
                throw new Error('ON CONFLICT WHERE needs the conflict target: the columns of the partial unique index')
            }
            return new OnConflict(this, columns, apply, where)
        }
        return new OnConflict(this, args as Column[], apply)
    }

    /** How many rows this statement inserts; with a select, how many rows the select gives is not known before. */
    rowCount(): number {
        return this.#rows.length
    }

    /** `RETURNING columns`. With `DO NOTHING`, a row not inserted is not returned. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    /** `RETURNING *`: every column of the rows written. */
    returningAll(): this {
        this.#returning = 'all'
        return this
    }

    #empty(): boolean {
        return this.#query === undefined && this.#rows.length === 0
    }

    override async fetch(executor: SqlExecutor): Promise<SqlRow[]> {
        return this.#empty() ? [] : super.fetch(executor)
    }

    override async execute(executor: SqlExecutor): Promise<number> {
        return this.#empty() ? 0 : super.execute(executor)
    }

    #renderConflict(ctx: RenderContext): string {
        const conflict = this.#conflict
        if (conflict === undefined) return ''
        const columns = conflict.target.map((c) => quoteName(c.name)).join(', ')
        const predicate = conflict.where === undefined ? '' : ` WHERE ${conflict.where.render(ctx)}`
        const target = conflict.target.length === 0 ? '' : ` (${columns})${predicate}`
        if (conflict.update === undefined) return ` ON CONFLICT${target} DO NOTHING`
        const sets = [...conflict.update.values].map(([name, v]) => `${quoteName(name)} = ${v.render(ctx)}`)
        return (
            ` ON CONFLICT${target} DO UPDATE SET ${sets.join(', ')}` +
            renderWhere(ctx, and(...conflict.update.conditions))
        )
    }

    render(ctx: RenderContext): string {
        // the table as it renders: its schema, and its alias, which a DO UPDATE reads the row already there by
        const head = this.renderWith(ctx) + `INSERT INTO ${this.#table.render()}`
        let body: string
        if (this.#query !== undefined) {
            const columns =
                this.#columns === undefined ? '' : ` (${this.#columns.map((c) => quoteName(c.name)).join(', ')})`
            body = `${columns} ${this.#query.render(ctx)}`
        } else {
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
            body = ` (${columns.map(quoteName).join(', ')}) VALUES ${tuples.join(', ')}`
        }
        return head + body + this.#renderConflict(ctx) + renderReturning(ctx, this.#returning, this.#table, false)
    }
}

/** An `UPDATE table SET … [FROM …] WHERE …`. */
export class Update extends Statement implements ColumnSetter {
    readonly #table: Table
    readonly #values = new Map<string, SqlNode>()
    readonly #from: SqlNode[] = []
    readonly #conditions: Condition[] = []
    #returning: Returning = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Sets a column to a value or an expression. */
    set<T>(column: Column<T>, value: T | Field<T> | null): this {
        this.#values.set(column.name, valueNode(value))
        return this
    }

    /**
     * `FROM tables`: other tables the update reads (a {@link cte}, say), joined to the table by the `WHERE`. With
     * them, a `RETURNING` names its columns by the table (`"q"."ID"`), as they may share names with the others'.
     */
    from(...tables: SqlNode[]): this {
        this.#from.push(...tables)
        return this
    }

    /** Adds conditions (joined by `AND`). */
    where(...conditions: (Condition | null | undefined)[]): this {
        addConditions(this.#conditions, conditions)
        return this
    }

    /** `RETURNING columns`. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    /** `RETURNING *` (`RETURNING "q".*` with a `FROM`): every column of the rows updated. */
    returningAll(): this {
        this.#returning = 'all'
        return this
    }

    /** Whether any column was set: an `UPDATE` with nothing to set is not a statement. */
    hasValues(): boolean {
        return this.#values.size > 0
    }

    render(ctx: RenderContext): string {
        const head = this.renderWith(ctx) + `UPDATE ${this.#table.render()} SET `
        const sets = [...this.#values.entries()].map(([name, v]) => `${quoteName(name)} = ${v.render(ctx)}`)
        const from = this.#from.length === 0 ? '' : ' FROM ' + this.#from.map((t) => t.render(ctx)).join(', ')
        return (
            head +
            sets.join(', ') +
            from +
            renderWhere(ctx, and(...this.#conditions)) +
            renderReturning(ctx, this.#returning, this.#table, this.#from.length > 0)
        )
    }
}

/** A `DELETE FROM table WHERE …`. */
export class Delete extends Statement {
    readonly #table: Table
    readonly #conditions: Condition[] = []
    #returning: Returning = []

    constructor(table: Table) {
        super()
        this.#table = table
    }

    /** Adds conditions (joined by `AND`). */
    where(...conditions: (Condition | null | undefined)[]): this {
        addConditions(this.#conditions, conditions)
        return this
    }

    /** `RETURNING columns`: of the rows deleted. */
    returning(...columns: Column[]): this {
        this.#returning = columns
        return this
    }

    /** `RETURNING *`: every column of the rows deleted. */
    returningAll(): this {
        this.#returning = 'all'
        return this
    }

    render(ctx: RenderContext): string {
        return (
            this.renderWith(ctx) +
            `DELETE FROM ${this.#table.render()}` +
            renderWhere(ctx, and(...this.#conditions)) +
            renderReturning(ctx, this.#returning, this.#table, false)
        )
    }
}

/**
 * `INSERT INTO table`. With columns, the column list of an insert from a query ({@link Insert.select}); the rows
 * {@link Insert.set} or {@link Insert.values} write make their own.
 */
export function insertInto(table: Table, columns?: readonly Column[]): Insert {
    return new Insert(table, columns)
}

/** `UPDATE table`. */
export function update(table: Table): Update {
    return new Update(table)
}

/** `DELETE FROM table`. */
export function deleteFrom(table: Table): Delete {
    return new Delete(table)
}
