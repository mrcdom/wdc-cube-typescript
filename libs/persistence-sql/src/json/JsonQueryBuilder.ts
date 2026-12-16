/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    beanGetter,
    beanSetter,
    criteriaOf,
    hasCriteria,
    hasSlice,
    Cursor,
    DistinctValuesRule,
    InvalidRequestException,
    ReadOnlyRepository,
    RowCap,
    UnsupportedOperationException,
    Aggregates,
    type BeanKeys,
    type Counted,
    type DistinctValue,
    type DistinctValues,
    type DistinctValuesOptions,
    type CursorValue,
    type Slice
} from 'wdc-persistence-domain'

import {
    and,
    Condition,
    exists,
    falseCondition,
    fieldOf,
    inline,
    inlineText,
    not,
    trueCondition,
    row,
    SortField,
    sql,
    subquery,
    val,
    type Field
} from '../sql/Field.js'
import { quoteName, renderSql, type SqlNode } from '../sql/Sql.js'
import {
    fetchCount,
    select,
    selectCount,
    selectOne,
    type Select,
    type Selectable,
    type SqlExecutor,
    type SqlRow
} from '../sql/Statement.js'
import { Column, DerivedTable, type Table } from '../sql/Table.js'
import {
    measureSql,
    timeGroupSql,
    type AggregateOrder,
    type AggregateRow,
    type AggregateSpec,
    type AggregateValue,
    type GroupKey,
    Measure,
    type MeasureExpression
} from './JsonAggregate.js'
import { JsonChildQueryBuilder } from './JsonChildQueryBuilder.js'
import { jsonFieldEntry, type JsonDialect, type JsonFieldEntry } from './JsonDialect.js'
import type {
    CountOptions,
    CursorOptions,
    FetchOptions,
    JsonQuery,
    OrderFunction,
    ProjectionJoin,
    QueryOptions,
    SqlStreamOptions,
    WhereClause
} from './JsonQuery.js'
import { JsonNumber, parseJsonText, type JsonText } from './JsonText.js'
import {
    enumKind,
    JsonValueKinds,
    type JsonValueKind,
    type JsonValueKindName,
    type JsonValueOf
} from './JsonValueKind.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'
import { QueryContext } from './QueryContext.js'
import { RelationKey, type ColumnOf } from './RelationKey.js'

/** Reads a field of a bean. */
export type Getter<B, V> = (bean: B) => V | null | undefined
/** Writes a field of a bean. */
export type Setter<B, V> = (bean: B, value: V) => void

/** Where the fields of a projection go: the JSON entries, and the joins of the to-one relations. */
interface ProjectionSink {
    readonly fields: JsonFieldEntry[]
    /** `null`: no `FROM` to join to (a projection asked on its own); the relations are scalar subqueries. */
    readonly joins: ProjectionJoin[] | null
}

type FieldProjection<B, T> = (sink: ProjectionSink, ctx: QueryContext, bean: B, table: T) => void
type FieldFilter<B, T> = (filters: Condition[], ctx: QueryContext, bean: B, table: T) => void
type FieldReader<B> = (bean: B, value: JsonText) => void

/** A scalar field as an aggregate sees it: its expression and how its value reads. */
interface ScalarField<B, T> {
    readonly column: ColumnOf<T, unknown>
    readonly kind: JsonValueKind<unknown>
    readonly setter: Setter<B, unknown>
}

/** The ordering of an entity's criteria. */
type Ordering<T> = (table: T, criteria: unknown, ctx: QueryContext) => readonly SortField[] | null | undefined

/** The epoch of `OffsetDateTime.MIN`'s date — the projection sentinel of a date-time field. */
const DATE_SENTINEL = -62135596800000

function isJsonObject(value: JsonText): value is { [key: string]: JsonText } {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof JsonNumber)
}

/**
 * The rows past the cursor's values in an order, as branches whose union is those rows and each of which an index on
 * the order's columns reads as one range, in order:
 *
 * - a run of fields in one direction, with values, is one row comparison — `("NAME", "ID") > ($1, $2)` — which the
 *   index answers by seeking, at any depth;
 * - the nulls the order puts after the values are branches of their own (`"NAME" IS NULL`), which PostgreSQL drops
 *   for a `NOT NULL` column;
 * - a null value of the cursor gives the rows that follow the nulls, or are null too and past the rest.
 *
 * Nulls go where PostgreSQL puts them: last when ascending, first when descending, unless the order says.
 */
function pastCursor(sort: readonly SortField[], values: readonly CursorValue[]): Condition[] {
    const nullsLast = (s: SortField) => (s.nulls ?? (s.order === 'ASC' ? 'LAST' : 'FIRST')) === 'LAST'
    const equal = (from: number, to: number): Condition[] =>
        sort
            .slice(from, to)
            .map((s, k) => (values[from + k] === null ? s.field.isNull() : s.field.eq(values[from + k])))
    const pastFrom = (i: number): Condition[] => {
        if (i >= sort.length) return []
        const first = sort[i]!
        if (values[i] === null) {
            const rest = pastFrom(i + 1).map((b) => and(first.field.isNull(), b))
            return nullsLast(first) ? rest : [first.field.isNotNull(), ...rest]
        }
        let j = i
        while (j < sort.length && sort[j]!.order === first.order && values[j] !== null) j++
        const fields = row(...sort.slice(i, j).map((s) => s.field))
        const cursor = row(...values.slice(i, j).map((v) => val(v)))
        const branches: Condition[] = [first.order === 'ASC' ? fields.gt(cursor) : fields.lt(cursor)]
        for (let k = i; k < j; k++) {
            if (nullsLast(sort[k]!)) branches.push(and(...equal(i, k), sort[k]!.field.isNull()))
        }
        const prefix = equal(i, j)
        return [...branches, ...pastFrom(j).map((b) => and(...prefix, b))]
    }
    return pastFrom(0)
}

function fieldList(value: Field<unknown> | readonly Field<unknown>[]): readonly Field<unknown>[] {
    return Array.isArray(value) ? (value as readonly Field<unknown>[]) : [value as Field<unknown>]
}

/** The getter, setter and column of a field: the short form `(column)` reads and writes the property `fn`. */
function accessors<B, V, C>(fn: string, args: readonly unknown[]): [Getter<B, V>, Setter<B, V>, C] {
    return args.length === 1
        ? [beanGetter<B, V>(fn), beanSetter<B, V>(fn), args[0] as C]
        : [args[0] as Getter<B, V>, args[1] as Setter<B, V>, args[2] as C]
}

/** The collection when it holds something; `null` for an absent or empty one (it asks for nothing). */
function nonEmpty<E>(collection: Iterable<E> | null | undefined): Iterable<E> | null {
    if (collection == null) return null
    return collection[Symbol.iterator]().next().done === true ? null : collection
}

/**
 * The other side of a relation, in the short form of `addBeanField`/`addBeanListField`/`addBeanSetField`: its query,
 * or a repository (class or object) exposing it as `QUERY` and, optionally, `applyConditions(cq)` — the conditions of
 * the criteria a filtered relation or a collection carries (`cq.criteria`), which the library then adds to the join.
 */
export type RelationTarget<C, U extends Table> =
    | JsonQuery<C, U>
    | {
          readonly QUERY: JsonQuery<C, U>
          applyConditions?(cq: JsonChildQueryBuilder<never, U>): Condition | null | undefined
      }

/** The join of a relation's short form: returns the correlation (`cq.child.FK.eq(cq.parent.ID)`), or adds it. */
export type RelationJoin<T, U> = (cq: JsonChildQueryBuilder<T, U>) => Condition | Select | void

interface RelationArgs<B, T extends Table> {
    readonly getter: Getter<B, unknown>
    readonly setter: Setter<B, unknown>
    readonly query: JsonQuery<unknown, Table>
    readonly clause: (cq: JsonChildQueryBuilder<T, Table>) => void
    readonly key?: (key: RelationKey<T>) => void
}

/** The parts of a relation registration, in the long form or the short one. */
function relationArgs<B, T extends Table>(fn: string, args: readonly unknown[]): RelationArgs<B, T> {
    const first = args[0]
    if (typeof first === 'function' && !('QUERY' in first)) {
        return {
            getter: first as Getter<B, unknown>,
            setter: args[1] as Setter<B, unknown>,
            query: args[2] as JsonQuery<unknown, Table>,
            clause: args[3] as (cq: JsonChildQueryBuilder<T, Table>) => void,
            key: args[4] as ((key: RelationKey<T>) => void) | undefined
        }
    }
    const target = first as RelationTarget<unknown, Table>
    const repository = 'QUERY' in target ? target : null
    const query = repository?.QUERY ?? (target as JsonQuery<unknown, Table>)
    const join = args[1] as RelationJoin<T, Table>
    return {
        getter: beanGetter<B, unknown>(fn),
        setter: beanSetter<B, unknown>(fn),
        query,
        clause: (cq) => {
            const condition = join(cq)
            const conditions = repository?.applyConditions?.(cq as JsonChildQueryBuilder<never, Table>)
            cq.where(condition instanceof Condition ? condition : null, conditions)
        },
        key: args[2] as ((key: RelationKey<T>) => void) | undefined
    }
}

/**
 * The table's primary key, resolved on the given instance — which has its own alias inside a subselect.
 *
 * Serves the slicing of a collection, which needs something to say "these rows, and not the others"; a composite key
 * is matched as a row value (`(a, b) IN (…)`).
 *
 * @throws Error if the table declares no primary key: emitting approximate SQL would silently return the wrong rows
 */
function primaryKeyOf(table: Table): readonly Field<unknown>[] {
    const pk = table.primaryKey()
    if (pk.length === 0) {
        throw new Error(`collection slicing requires a primary key, and ${table.tableName} declares none`)
    }
    return pk
}

/**
 * Refuses an ordered collection where the dialect cannot order inside the aggregation, instead of returning it out of
 * the requested order: a wrongly ordered result passes for correct, and the error only shows up far from here.
 */
/** `a, b, c`: nodes rendered one after another, as a list inside a template. */
function commaList(nodes: readonly SqlNode[]): SqlNode {
    return { render: (ctx) => nodes.map((n) => n.render(ctx)).join(', ') }
}

/** `CASE WHEN c1 THEN 'a' WHEN c2 THEN 'b' END`, and the position of the label for the order (`CASE … THEN 0 …`). */
function caseSql(
    labels: readonly string[],
    when: readonly Condition[]
): { expr: Field<unknown>; order: Field<unknown> } {
    const branches = (value: (i: number) => SqlNode) =>
        commaFree(labels.map((_, i) => sql`WHEN ${when[i]!} THEN ${value(i)}`))
    return {
        expr: sql`CASE ${branches((i) => inlineText(labels[i]!))} END`,
        order: sql`CASE ${branches((i) => inline(String(i)))} END`
    }
}

/** Nodes rendered one after another, separated by a space. */
function commaFree(nodes: readonly SqlNode[]): SqlNode {
    return { render: (ctx) => nodes.map((n) => n.render(ctx)).join(' ') }
}

function requireOrderedAggregation(dialect: JsonDialect, sort: readonly SortField[] | null | undefined): void {
    if (sort != null && sort.length > 0 && !dialect.supportsOrderedAggregation()) {
        throw new Error('the dialect cannot order inside the aggregation; order the collection on the application side')
    }
}

/** The column of {@link JsonQuery.fetchAndCount}'s total, beside each row's JSON. */
const TOTAL_COLUMN = '_total'

/**
 * Puts the joins of a projection in the query's `FROM`, in their order — a relation's own relations come after it —
 * each joined table followed by the joins asked for it ({@link QueryContext.join}). The query must already have the
 * joins of the table it reads (`attachJoins`): a relation may be correlated through them.
 */
function addJoins(ctx: QueryContext, query: Select, joins: readonly ProjectionJoin[]): Select {
    for (const join of joins) {
        if ('query' in join) {
            query.leftJoinLateral(join.query, join.alias)
        } else {
            query.leftJoin(join.table, join.on)
            ctx.attachJoins(query, join.table)
        }
    }
    return query
}

/**
 * A to-one relation of the rows a list or a page returns, joined as a table: `LEFT JOIN <related> ON <clause>`. The
 * relation's JSON — its fields, its collections, its derived values — is built in the projection of whoever contains
 * it, from the joined columns: once per row returned. Built inside the join (a lateral subquery), it would be a value
 * of the nullable side, which PostgreSQL computes at the scan of the related table — for every row of that table
 * when the join is a hash join. The relation's own relations are further joins, after it, correlated with its alias.
 *
 * The related table's primary key tells a missing row (`CASE WHEN pk IS NULL`). `null` when it has none, or when the
 * clause is more than conditions on the related table (it joins tables of its own, or orders, or cuts): the relation
 * is then a lateral subquery.
 */
function joinedColumns(
    ctx: QueryContext,
    joins: ProjectionJoin[],
    childQuery: JsonQuery<unknown, Table>,
    childPrjBean: unknown,
    clause: WhereClause<Table>
): Field<string> | null {
    const table = childQuery.newTable(childQuery.alias() + ctx.nextUniqueInt())
    const found = table.primaryKey()[0]
    if (found === undefined) return null
    // the conditions are gathered on a select of their own, which reads the related table until the join does: the
    // joins a condition asks for the related table land there, and tell the clause is more than conditions
    const conditions = ctx.attachJoins(select().from(table), table)
    clause(table, conditions, ctx)
    conditions.where(...childQuery.filtersOf(ctx, table, childPrjBean))
    ctx.detachJoins(table)
    if (!conditions.isOnlyFiltered()) return null
    joins.push({ table, on: conditions.condition() })
    const json = childQuery.projection(ctx, table, childPrjBean, joins)
    return sql<string>`CASE WHEN ${found.isNull()} THEN NULL ELSE ${json} END`
}

/** A to-one relation as a lateral subquery that builds its JSON: `LEFT JOIN LATERAL (SELECT <json> …) ON TRUE`. */
function joinedLateral(
    ctx: QueryContext,
    joins: ProjectionJoin[],
    childQuery: JsonQuery<unknown, Table>,
    childPrjBean: unknown,
    clause: WhereClause<Table>
): Field<string> {
    const alias = ctx.alias('j')
    const column = quoteName(alias) + '.' + quoteName(childQuery.alias() + '_json')
    joins.push({ query: childQuery.selectWith(ctx, childPrjBean, clause, false, true), alias })
    return fieldOf<string>({ render: () => column })
}

/** A value list's element order. */
type ValueOrder<U> = (
    table: U,
    ctx: QueryContext
) => SortField | Field<unknown> | readonly (SortField | Field<unknown>)[] | null | undefined

/**
 * A field holding the list of the values of one column of a child table (`addValueListField`): the keys of a
 * campaign's recipients, the tags of a product…
 *
 * @typeParam T the parent table
 * @typeParam U the child table
 * @typeParam K the kind of the values
 */
export interface ValueListSpec<T, U extends Table, K extends JsonValueKindName> {
    /** The child table (any instance; the query aliases its own). */
    readonly table: U
    /** The column (or expression) of the child whose values make the list. */
    readonly value: ColumnOf<U, unknown>
    /** How the values read: `'i64'`, `'str'`, `'dec'`… */
    readonly kind: K
    /**
     * The correlation with the parent row, and any other condition: returned (`(cq) => cq.child.PARENT_ID.eq(cq.parent.ID)`)
     * or added (`cq.where(…)`).
     */
    readonly where: (cq: JsonChildQueryBuilder<T, U>) => Condition | Select | void
    /** The order of the values: a column, ascending (the position), or sort fields; none leaves it to the database. */
    readonly orderBy?: ValueOrder<U>
}

/**
 * Declarative query builder for bean ↔ table mapping with JSON projection.
 *
 * <b>Projection</b> support: a bean whose fields are set (not `undefined`/`null`) indicates which columns to include
 * in the SELECT. <b>Lazy</b> support: registration of child collections is deferred until the first execution.
 * Collections (1:N) via correlated subselect with a JSON array. Each row comes from the database as one JSON text,
 * read back into a bean. SELECTs only — writes use {@link insertInto}/{@link update}/{@link deleteFrom}.
 *
 * Typical usage (in the repository):
 *
 * ```ts
 * const QUERY = new JsonQueryBuilder<User, EnUser>()
 *     .setAlias('u')
 *     .setBeanFactory(() => new User())
 *     .setTableFactory((alias) => EnUser.EN_USER.as(alias))
 *     .setExecutor(() => currentExecutor())
 *     .addI64('id', (u) => u.id, (u, v) => (u.id = v), (t) => t.ID)
 *     .addStr('login', (u) => u.login, (u, v) => (u.login = v), (t) => t.LOGIN)
 *     .build()
 *
 * // Full projection:
 * const list = await QUERY.fetch(QUERY.newProjectionBean(), (t, q) => q.where(t.STATUS.eq('ACTIVE')))
 *
 * // Partial projection (only id and login):
 * const prj = QUERY.newProjectionBean((u) => { u.name = undefined })
 * ```
 *
 * @typeParam B domain bean type
 * @typeParam T table type (e.g. EnUser)
 */
export class JsonQueryBuilder<B, T extends Table> {
    #tableName = 't'
    #beanFactory: (() => B) | undefined
    #tableFactory: ((alias: string) => T) | undefined
    #executorSupplier: (() => SqlExecutor) | undefined
    #dialect: JsonDialect = PostgresJsonDialect.INSTANCE
    readonly #fillProjBean: ((bean: B) => void)[] = []
    readonly #fieldPrjList: FieldProjection<B, T>[] = []
    readonly #fieldFilters: FieldFilter<B, T>[] = []
    readonly #fieldReaders = new Map<string, FieldReader<B>>()
    readonly #scalars = new Map<string, ScalarField<B, T>>()
    /**
     * How to ask a projection bean whether each field was requested.
     *
     * Exists for the foreign key shortcut: this is how `projectsBeyond` finds out whether the association's projection
     * requests anything beyond the key. Covers every registered field — scalar or relation.
     */
    readonly #fieldPresence = new Map<string, (bean: B) => unknown>()
    /** Translation of this entity's criteria `OrderBy`; `undefined` when the entity did not register one. */
    #ordering: Ordering<T> | undefined
    #projectionCheck: ((projection: B) => void) | undefined
    readonly #lazyInit: ((builder: this) => void)[] = []
    #lazyDone = false

    // :: Configuration

    /** Base alias for the main table (e.g. "u" for user). */
    setAlias(name: string): this {
        this.#tableName = name
        return this
    }

    /** Domain bean factory (e.g. `() => new User()`). */
    setBeanFactory(beanFactory: () => B): this {
        this.#beanFactory = beanFactory
        return this
    }

    /** Aliased table factory (e.g. `(alias) => EN_USER.as(alias)`). */
    setTableFactory(tableFactory: (alias: string) => T): this {
        this.#tableFactory = tableFactory
        return this
    }

    /**
     * Supplier of the {@link SqlExecutor} used by the queries. Each application injects its own (resolved per
     * execution — typically the current transaction's connection), keeping this package free of any global holder.
     * A query may also be given its executor directly (`fetch(prj, where, { executor })`), which wins over this one.
     */
    setExecutor(executorSupplier: () => SqlExecutor): this {
        this.#executorSupplier = executorSupplier
        return this
    }

    /** The JSON dialect of the database; PostgreSQL by default. */
    setDialect(dialect: JsonDialect): this {
        this.#dialect = dialect
        return this
    }

    /**
     * How to translate this entity's criteria `OrderBy` into `ORDER BY`.
     *
     * The translation is per entity and lives in the repository — it is the one that knows the columns. Registered
     * here, it lets a child collection be ordered with the same vocabulary the root query already uses, without
     * inventing a second one.
     *
     * Receives the criteria as `unknown` because the child collection carries the criteria of <b>its own</b> entity,
     * which the caller does not know statically; the function checks the type and returns the default order (or an
     * empty list) when it does not recognize it. The context gives the ambient values (an order by a translated name).
     */
    setOrdering(ordering: Ordering<T>): this {
        this.#ordering = ordering
        return this
    }

    /**
     * What a query that starts from this mapping must not be asked for: before such a query is built, `check`
     * receives the projection asked for and refuses what this model cannot deliver (`InvalidRequestException`, 400).
     * It only refuses — it does not trim the projection and answer the rest.
     *
     * The builder judges no projection: not by the entities in it — the same entity met again is not the same rows —
     * nor by the size of its collections, which costs nothing to a query that needs no bound. Both are the
     * repository's knowledge of its data: which relation is the way back of which, what nesting is a repetition, and
     * which collection may grow so that it must be asked with a limit (`RowCap.requireLimit`). The check runs where a
     * query starts from this mapping (`select`, `fetchOne`, `fetch`); reached as a relation of another mapping, the
     * query follows that one's check.
     */
    setProjectionCheck(check: (projection: B) => void): this {
        this.#projectionCheck = check
        return this
    }

    // :: Scalar field registration

    /**
     * Registers a scalar field of a given kind: the general form of `addI64`, `addStr`… — and the one to use for a
     * kind chosen at run time.
     *
     * @param sentinel the projection sentinel (any non-null value)
     */
    addScalar<V>(
        fn: string,
        getter: Getter<B, V>,
        setter: Setter<B, V>,
        kind: JsonValueKind<V>,
        sentinel: () => V,
        column: ColumnOf<T, unknown>
    ): this {
        this.#fillProjBean.push((bean) => setter(bean, sentinel()))
        this.#fieldPresence.set(fn, getter)
        this.#scalars.set(fn, { column, kind, setter: setter as Setter<B, unknown> })
        this.#fieldPrjList.push((sink, ctx, bean, table) => {
            if (getter(bean) != null) {
                sink.fields.push(jsonFieldEntry(fn, column(table, ctx), kind.type))
            }
        })
        this.#fieldReaders.set(fn, (bean, value) => {
            const v = kind.read(value)
            if (v !== undefined) {
                setter(bean, v)
            }
        })
        return this
    }

    /**
     * Long field (BIGINT), as a `number`. The short form `addI64('id', (t) => t.ID)` reads and writes the bean
     * property of the same name (`(b) => b.id`, `(b, v) => (b.id = v)`) — every `addXxx` has it.
     */
    addI64(fn: BeanKeys<B, number>, column: ColumnOf<T, number>): this
    addI64(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this
    addI64(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, number, ColumnOf<T, number>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.i64, () => 0, column)
    }

    /** Integer field (INT). */
    addI32(fn: BeanKeys<B, number>, column: ColumnOf<T, number>): this
    addI32(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this
    addI32(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, number, ColumnOf<T, number>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.i32, () => 0, column)
    }

    /**
     * Scalar enum field (VARCHAR in the database, a string union or enum in the application).
     *
     * The short form takes the enum's values (`['ACTIVE', 'BLOCKED'] as const`, `Object.values(Status)`): the first is
     * the projection sentinel, and a text that is none of them reads as absent. The long form takes the sentinel and
     * the `parser`, the enum's own lookup — it must return `null`/`undefined` for unknown values, never throw.
     */
    addEnm<const E extends string>(fn: BeanKeys<B, NoInfer<E>>, values: readonly E[], column: ColumnOf<T, string>): this
    addEnm<E>(
        fn: string,
        getter: Getter<B, E>,
        setter: Setter<B, E>,
        sentinel: E,
        parser: (text: string) => E | null | undefined,
        column: ColumnOf<T, string>
    ): this
    addEnm(fn: string, ...args: unknown[]): this {
        if (args.length === 2) {
            const values = args[0] as readonly string[]
            const column = args[1] as ColumnOf<T, string>
            const parser = (text: string) => (values.includes(text) ? text : undefined)
            const sentinel = values[0]
            return this.addScalar(
                fn,
                beanGetter<B, string>(fn),
                beanSetter<B, string>(fn),
                enumKind(parser),
                () => sentinel,
                column
            )
        }
        const [getter, setter, sentinel, parser, column] = args as [
            Getter<B, unknown>,
            Setter<B, unknown>,
            unknown,
            (text: string) => unknown,
            ColumnOf<T, string>
        ]
        return this.addScalar(fn, getter, setter, enumKind(parser), () => sentinel, column)
    }

    /** String field (VARCHAR). */
    addStr(fn: BeanKeys<B, string>, column: ColumnOf<T, string>): this
    addStr(fn: string, getter: Getter<B, string>, setter: Setter<B, string>, column: ColumnOf<T, string>): this
    addStr(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, string, ColumnOf<T, string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.str, () => '', column)
    }

    /** Boolean field. */
    addBit(fn: BeanKeys<B, boolean>, column: ColumnOf<T, boolean>): this
    addBit(fn: string, getter: Getter<B, boolean>, setter: Setter<B, boolean>, column: ColumnOf<T, boolean>): this
    addBit(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, boolean, ColumnOf<T, boolean>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.bit, () => false, column)
    }

    /** Date-time field with time zone (TIMESTAMPTZ), as a `Date`. */
    addOdt(fn: BeanKeys<B, Date>, column: ColumnOf<T, Date | string>): this
    addOdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this
    addOdt(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, Date, ColumnOf<T, Date | string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.odt, () => new Date(DATE_SENTINEL), column)
    }

    /**
     * Date-time field without time zone (TIMESTAMP) mapped to a `Date` in the domain, the column read as UTC.
     *
     * Useful when the database stores TIMESTAMP (without TZ) but the domain speaks instants. Reading applies a lenient
     * parse that accepts both full ISO-8601 and the `yyyy-MM-dd HH:mm:ss[.n]` form; writing goes through
     * {@link toUtcLdt}.
     */
    addLdt(fn: BeanKeys<B, Date>, column: ColumnOf<T, Date | string>): this
    addLdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this
    addLdt(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, Date, ColumnOf<T, Date | string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.ldt, () => new Date(DATE_SENTINEL), column)
    }

    /** Date field without time (DATE), as its ISO text (`'2024-01-10'`). */
    addDate(fn: BeanKeys<B, string>, column: ColumnOf<T, string>): this
    addDate(fn: string, getter: Getter<B, string>, setter: Setter<B, string>, column: ColumnOf<T, string>): this
    addDate(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, string, ColumnOf<T, string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.date, () => '0001-01-01', column)
    }

    /** Double field (DOUBLE PRECISION / NUMERIC), as a `number`. */
    addF64(fn: BeanKeys<B, number>, column: ColumnOf<T, number | string>): this
    addF64(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number | string>): this
    addF64(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, number, ColumnOf<T, number | string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.f64, () => 0, column)
    }

    /**
     * Decimal field (DECIMAL / NUMERIC), as its exact text (`'12.50'`): the statement writes it as text, so the row
     * is still read by the native `JSON.parse`.
     */
    addDec(fn: BeanKeys<B, string>, column: ColumnOf<T, number | string>): this
    addDec(fn: string, getter: Getter<B, string>, setter: Setter<B, string>, column: ColumnOf<T, number | string>): this
    addDec(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, string, ColumnOf<T, number | string>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.dec, () => '0', column)
    }

    /** Binary field (BYTEA / BLOB). Serialized as Base64 in the JSON. */
    addBin(fn: BeanKeys<B, Uint8Array>, column: ColumnOf<T, Uint8Array>): this
    addBin(
        fn: string,
        getter: Getter<B, Uint8Array>,
        setter: Setter<B, Uint8Array>,
        column: ColumnOf<T, Uint8Array>
    ): this
    addBin(fn: string, ...args: unknown[]): this {
        const [getter, setter, column] = accessors<B, Uint8Array, ColumnOf<T, Uint8Array>>(fn, args)
        return this.addScalar(fn, getter, setter, JsonValueKinds.bin, () => new Uint8Array(0), column)
    }

    /**
     * JSON field (`json` / `jsonb` column, or an expression of either): the value goes into the row's JSON as it is,
     * and is read back as `JSON.parse` would answer it (numbers as `number`). For structured values that are not
     * child tables — opening hours, attachment lists, settings.
     *
     * @param sentinel the projection sentinel; `{}` by default
     */
    addJson<V = unknown>(fn: keyof B & string, column: ColumnOf<T, unknown>, sentinel?: () => V): this
    addJson<V>(
        fn: string,
        getter: Getter<B, V>,
        setter: Setter<B, V>,
        column: ColumnOf<T, unknown>,
        sentinel?: () => V
    ): this
    addJson(fn: string, ...args: unknown[]): this {
        const short = args.length <= 2
        const getter = short ? beanGetter<B, unknown>(fn) : (args[0] as Getter<B, unknown>)
        const setter = short ? beanSetter<B, unknown>(fn) : (args[1] as Setter<B, unknown>)
        const column = (short ? args[0] : args[2]) as ColumnOf<T, unknown>
        const sentinel = ((short ? args[1] : args[3]) as (() => unknown) | undefined) ?? (() => ({}))
        return this.addScalar(fn, getter, setter, JsonValueKinds.json, sentinel, column)
    }

    /**
     * A list of the values of one column of a child table, in the child's order: the keys of a campaign's recipients,
     * the tags of a product. One JSON array of values per parent row (`[3, 8, 15]`), instead of a collection of beans
     * holding one value each.
     *
     * ```ts
     * qb.addValueListField('recipientIds', {
     *     table: EN_CAMPAIGN_RECIPIENT,
     *     value: (r) => r.CUSTOMER_ID,
     *     kind: 'i64',
     *     where: (cq) => cq.child.CAMPAIGN_ID.eq(cq.parent.ID),
     *     orderBy: (r) => r.POS
     * })
     * ```
     *
     * Projected when the projection holds a non-empty list (`[PV.i64]`), as the collections; not in
     * {@link JsonQuery.newProjectionBean}. A `null` value of the column is left out of the list; no child row gives
     * `[]`.
     */
    addValueListField<U extends Table, K extends JsonValueKindName>(
        fn: BeanKeys<B, JsonValueOf<NoInfer<K>>[]>,
        spec: ValueListSpec<T, U, K>
    ): this
    addValueListField<U extends Table, K extends JsonValueKindName>(
        fn: string,
        getter: Getter<B, readonly JsonValueOf<K>[]>,
        setter: Setter<B, JsonValueOf<K>[]>,
        spec: ValueListSpec<T, U, K>
    ): this
    addValueListField(fn: string, ...args: unknown[]): this {
        const short = args.length === 1
        const getter = short ? beanGetter<B, Iterable<unknown>>(fn) : (args[0] as Getter<B, Iterable<unknown>>)
        const setter = short ? beanSetter<B, unknown[]>(fn) : (args[1] as Setter<B, unknown[]>)
        const spec = (short ? args[0] : args[2]) as ValueListSpec<T, Table, JsonValueKindName>
        const kind = JsonValueKinds[spec.kind] as JsonValueKind<unknown>
        this.#fieldPresence.set(fn, (bean) => nonEmpty(getter(bean)))
        this.#fieldPrjList.push((sink, ctx, bean, table) => {
            if (nonEmpty(getter(bean)) == null) return
            const tbChild = spec.table.as(ctx.alias('v'))
            const value = spec.value(tbChild, ctx)
            const order = spec.orderBy?.(tbChild, ctx)
            const sort: readonly SortField[] | null =
                order == null
                    ? null
                    : (Array.isArray(order)
                          ? (order as readonly (SortField | Field<unknown>)[])
                          : [order as SortField | Field<unknown>]
                      ).map((o) => (o instanceof SortField ? o : o.asc()))
            const dialect = ctx.dialect()
            const query = ctx.attachJoins(
                select(dialect.jsonArrayAgg(dialect.jsonValue(value, kind.type), sort).as('v_json')).from(tbChild),
                tbChild
            )
            const cq = new JsonChildQueryBuilder<T, Table>(ctx, table)
            cq.childTableRef = tbChild
            cq.dslRef = query
            const condition = spec.where(cq)
            if (condition instanceof Condition) query.where(condition)
            query.where(value.isNotNull())
            sink.fields.push(jsonFieldEntry(fn, subquery(query), 'RAW_JSON'))
        })
        this.#fieldReaders.set(fn, (bean, value) => {
            if (!Array.isArray(value)) return
            const values: unknown[] = []
            for (const item of value) {
                const v = item === null ? undefined : kind.read(item)
                if (v !== undefined) values.push(v)
            }
            setter(bean, values)
        })
        return this
    }

    // :: Lazy (defer child query registration)

    /**
     * Defers field registration (typically child collections) until the first execution. Avoids circular dependencies
     * between repositories and expensive initialization. The callback may chain them
     * (`.lazy((qb) => qb.addBeanField(…).addBeanListField(…))`); what it returns is ignored.
     */
    lazy(initCallback: (builder: this) => void): this {
        this.#lazyInit.push(initCallback)
        return this
    }

    /** Runs the lazy initialization exactly once. */
    runLazyInit(): void {
        if (!this.#lazyDone) {
            this.#lazyDone = true
            for (const init of this.#lazyInit) {
                init(this)
            }
        }
    }

    // :: Child collections (1:N) — correlated subselect

    /**
     * The JSON entry of a child collection (1:N), with the ordering and slice the collection itself declares.
     *
     * Shared by {@link addBeanSetField} and {@link addBeanListField}: what differs between the two is the collection
     * type, not how the subquery is built. Returns `null` when there is nothing to project.
     */
    #childCollectionEntry<C, U extends Table>(
        fn: string,
        childPrjBeans: Iterable<C> | null | undefined,
        ctx: QueryContext,
        table: T,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void
    ): JsonFieldEntry | null {
        if (childPrjBeans == null) {
            return null
        }
        const first = childPrjBeans[Symbol.iterator]().next()
        if (first.done || first.value == null) {
            return null
        }
        const childPrjBean = first.value

        const cq = new JsonChildQueryBuilder<T, U>(ctx, table)
        if (hasCriteria(childPrjBeans)) {
            cq.criteriaRef = childPrjBeans.criteria
        }
        const clause: WhereClause<U> = (tbChild, q) => {
            cq.childTableRef = tbChild
            cq.dslRef = q
            childWhereClause(cq)
        }

        // Ordering and slice come from what the collection itself declares: the criteria it carries (HasCriteria)
        // bring the child entity's OrderBy, and HasSlice brings the limit and offset. With neither, the query is the
        // plain aggregation.
        const listCriteria = cq.criteriaRef
        let order: OrderFunction<U> | null = null
        if (childQuery.hasOrdering()) {
            // with no order asked for, the child entity's own (by key): an aggregate of rows in no order differs
            // between databases, and between runs of one
            order = (tb, c) => childQuery.orderingOf(tb, listCriteria, c)
        }
        let limit: number | undefined
        let offset: number | undefined
        if (hasSlice(childPrjBeans)) {
            limit = childPrjBeans.limit
            offset = childPrjBeans.offset
        }

        const query = childQuery.selectOrdered(ctx, childPrjBean, clause, order, limit, offset)
        return jsonFieldEntry(fn, subquery(query), 'RAW_JSON')
    }

    #readArray<C>(childQuery: JsonQuery<C, Table>, value: JsonText): C[] | undefined {
        if (!Array.isArray(value)) {
            return undefined
        }
        const beans: C[] = []
        for (const item of value) {
            const child = childQuery.fromJson(item)
            if (child != null) {
                beans.push(child)
            }
        }
        return beans
    }

    /**
     * Registers a `Set<ChildBean>` field loaded via correlated subselect.
     *
     * Short form: `addBeanSetField('tags', TagRepositoryImpl, (cq) => cq.child.OWNER_ID.eq(cq.parent.ID))` — the bean
     * property of the same name, the target's `QUERY` and its `applyConditions(cq)` (see {@link RelationTarget}); the
     * join only states the correlation.
     *
     * @param fn               JSON name of the field
     * @param getter           getter of the set on the parent bean
     * @param setter           setter of the set on the parent bean
     * @param childQuery       JsonQuery built for the child bean
     * @param childWhereClause callback that defines the correlation (WHERE child.fk = parent.pk)
     */
    addBeanSetField<C, U extends Table>(
        fn: BeanKeys<B, Set<NoInfer<C>>>,
        target: RelationTarget<C, U>,
        join: RelationJoin<T, U>
    ): this
    addBeanSetField<C, U extends Table>(
        fn: string,
        getter: Getter<B, Iterable<C>>,
        setter: Setter<B, Set<C>>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void
    ): this
    addBeanSetField(fn: string, ...args: unknown[]): this {
        const r = relationArgs<B, T>(fn, args)
        return this.#addCollection(fn, r.getter as Getter<B, Iterable<unknown>>, r.query, r.clause, (bean, value) => {
            const beans = this.#readArray(r.query as JsonQuery<unknown, Table>, value)
            if (beans !== undefined) (r.setter as Setter<B, Set<unknown>>)(bean, new Set(beans))
        })
    }

    /** Registers a `ChildBean[]` field loaded via correlated subselect (short form as {@link addBeanSetField}). */
    addBeanListField<C, U extends Table>(
        fn: BeanKeys<B, NoInfer<C>[]>,
        target: RelationTarget<C, U>,
        join: RelationJoin<T, U>
    ): this
    addBeanListField<C, U extends Table>(
        fn: string,
        getter: Getter<B, Iterable<C>>,
        setter: Setter<B, C[]>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void
    ): this
    addBeanListField(fn: string, ...args: unknown[]): this {
        const r = relationArgs<B, T>(fn, args)
        return this.#addCollection(fn, r.getter as Getter<B, Iterable<unknown>>, r.query, r.clause, (bean, value) => {
            const beans = this.#readArray(r.query as JsonQuery<unknown, Table>, value)
            if (beans !== undefined) (r.setter as Setter<B, unknown[]>)(bean, beans)
        })
    }

    #addCollection<C, U extends Table>(
        fn: string,
        getter: Getter<B, Iterable<C>>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void,
        reader: FieldReader<B>
    ): this {
        this.#fieldPresence.set(fn, getter)
        this.#fieldPrjList.push((sink, ctx, bean, table) => {
            const entry = this.#childCollectionEntry(fn, getter(bean), ctx, table, childQuery, childWhereClause)
            if (entry !== null) {
                sink.fields.push(entry)
            }
        })
        this.#fieldReaders.set(fn, reader)
        return this
    }

    /**
     * Registers a `ChildBean` field (N:1 or 1:1 relation).
     *
     * <b>How it is read.</b> With `key`, declares <b>which columns of this table hold the key</b> of the associated
     * entity. With the key declared, a projection that requests nothing beyond it is built from the row itself, with
     * no access to the other table — the common case of `newProjection()`, which brings the association only to carry
     * the id. Otherwise, for the rows a list or a page returns, the related table is joined (`LEFT JOIN related ON
     * <the clause>`) and brings only its columns: the relation's JSON — its fields, its collections, its own relations,
     * joined after it — is built in the projection of the row, once per row returned. Where the clause is more than
     * conditions on the related table (it joins tables of its own), or that table has no primary key to tell a missing
     * row by, the relation is a lateral subquery that builds its JSON (`LEFT JOIN LATERAL (…) ON TRUE`). A read of
     * one row (`limit: 1`, as `fetchById` asks) uses correlated subqueries: for one row, planning the joins costs more
     * than it saves. Inside a collection, or inside a relation read by a correlated subquery, it is a correlated
     * subquery: there the enclosing subquery runs once per parent row, and a join in it would be planned — as a hash
     * join — once per parent row too. It is also a correlated subquery where the dialect has no lateral join or the
     * projection is asked outside a query (`projection(ctx, table, prj)` without joins). The correlation must match
     * at most one row: a scalar subquery would fail on two, a join would repeat the parent row.
     *
     * <b>Missing rows.</b> With the key declared, a row whose key columns are null (any of them) reads the relation as
     * absent (JSON `null`: the field is not set), and a row whose related row is missing — deleted without a foreign
     * key, or left out by the related entity's own conditions — still reads the key, taken from the columns of this
     * row: `{ id: 7 }`, not nothing.
     *
     * <b>Criteria.</b> A projection marked by `ProjectionValues.filtered(bean, criteria)` (`criteriaOf(bean)`) passes
     * the related entity's criteria to the clause through `cq.criteria`, as a collection's `ProjectionList` does; the
     * clause applies them with the related repository's conditions (`UserRepositoryImpl.applyConditions(cq)`). The
     * relation then also filters this side: only rows whose related row matches are returned (an `EXISTS` over the
     * same clause), by `fetch`, by `fetchCount` given the projection, and in a collection of another mapping.
     *
     * <b>The names declared in the key are those of the child's JSON</b>, not those of this table: that is how the
     * reading on the other side recognizes the object that comes out of here.
     *
     * <b>Short form:</b> `addBeanField('user', UserRepositoryImpl, (cq) => cq.child.ID.eq(cq.parent.USERID), (k) =>
     * k.addI64('id', (t) => t.USERID))` — the bean property of the same name, and the target's `QUERY` and
     * `applyConditions(cq)` (see {@link RelationTarget}): the join only states the correlation.
     *
     * @param key declares the child-field → this-table-column mapping; omitted disables the shortcut
     */
    addBeanField<C, U extends Table>(
        fn: BeanKeys<B, NoInfer<C>>,
        target: RelationTarget<C, U>,
        join: RelationJoin<T, U>,
        key?: (key: RelationKey<T>) => void
    ): this
    addBeanField<C, U extends Table>(
        fn: string,
        getter: Getter<B, C>,
        setter: Setter<B, C>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void,
        key?: (key: RelationKey<T>) => void
    ): this
    addBeanField(fn: string, ...args: unknown[]): this {
        const r = relationArgs<B, T>(fn, args)
        const getter = r.getter as Getter<B, unknown>
        const setter = r.setter as Setter<B, unknown>
        const childQuery = r.query
        const childWhereClause = r.clause
        const key = r.key
        this.#fieldPresence.set(fn, getter)

        let relationKey: RelationKey<T> | null = null
        if (key) {
            relationKey = new RelationKey<T>()
            key(relationKey)
            if (relationKey.isEmpty()) relationKey = null
        }

        const clauseOf = (ctx: QueryContext, table: T, criteria: unknown): WhereClause<Table> => {
            const cq = new JsonChildQueryBuilder<T, Table>(ctx, table)
            cq.criteriaRef = criteria ?? null
            return (tbChild, q) => {
                cq.childTableRef = tbChild
                cq.dslRef = q
                childWhereClause(cq)
            }
        }

        this.#fieldPrjList.push((sink, ctx, bean, table) => {
            const childPrjBean = getter(bean)
            if (childPrjBean == null) {
                return
            }
            const dialect = ctx.dialect()

            // The key is already in this row: if the associated projection requests nothing else, building it here
            // avoids reading the other table only to rediscover the foreign key column.
            if (relationKey !== null && !childQuery.projectsBeyond(childPrjBean, relationKey.names())) {
                const keyObject = dialect.jsonObject(relationKey.entries(table, ctx))
                const value = sql<string>`CASE WHEN ${relationKey.isNull(table, ctx)} THEN NULL ELSE ${keyObject} END`
                sink.fields.push(jsonFieldEntry(fn, value, 'RAW_JSON'))
                return
            }

            const clause = clauseOf(ctx, table, criteriaOf(childPrjBean))
            let related: Field<string>
            if (sink.joins !== null && dialect.supportsLateralJoin()) {
                related =
                    joinedColumns(ctx, sink.joins, childQuery, childPrjBean, clause) ??
                    joinedLateral(ctx, sink.joins, childQuery, childPrjBean, clause)
            } else {
                related = subquery<string>(childQuery.selectWith(ctx, childPrjBean, clause, false))
            }

            if (relationKey !== null) {
                const keyObject = dialect.jsonObject(relationKey.entries(table, ctx))
                related = sql<string>`CASE WHEN ${relationKey.isNull(table, ctx)} THEN NULL ELSE coalesce(${related}, ${keyObject}) END`
            }
            sink.fields.push(jsonFieldEntry(fn, related, 'RAW_JSON'))
        })

        this.#fieldFilters.push((filters, ctx, bean, table) => {
            const childPrjBean = getter(bean)
            if (childPrjBean == null) return
            const criteria = criteriaOf(childPrjBean)
            if (criteria === undefined) return
            filters.push(exists(childQuery.selectExists(ctx, childPrjBean, clauseOf(ctx, table, criteria))))
        })

        this.#fieldReaders.set(fn, (bean, value) => {
            if (isJsonObject(value)) {
                const child = childQuery.fromJson(value)
                if (child != null) setter(bean, child)
            }
        })
        return this
    }

    // :: Build

    /** Builds the query instance, ready for execution. */
    build(): JsonQuery<B, T> {
        return new BuiltJsonQuery(this, {
            tableName: () => this.#tableName,
            newBean: () => {
                if (this.#beanFactory === undefined) {
                    throw new Error('JsonQueryBuilder: setBeanFactory(...) was not configured')
                }
                return this.#beanFactory()
            },
            newTable: (alias) => {
                if (this.#tableFactory === undefined) {
                    throw new Error('JsonQueryBuilder: setTableFactory(...) was not configured')
                }
                return this.#tableFactory(alias)
            },
            executor: () => {
                if (this.#executorSupplier === undefined) {
                    throw new Error('JsonQueryBuilder: setExecutor(...) was not configured')
                }
                return this.#executorSupplier()
            },
            dialect: () => this.#dialect,
            fillProjBean: (bean) => this.#fillProjBean.forEach((fill) => fill(bean)),
            fieldPrjList: (sink, ctx, bean, table) => this.#fieldPrjList.forEach((f) => f(sink, ctx, bean, table)),
            fieldFilters: (filters, ctx, bean, table) =>
                this.#fieldFilters.forEach((f) => f(filters, ctx, bean, table)),
            reader: (name) => this.#fieldReaders.get(name),
            scalar: (name) => this.#scalars.get(name),
            presence: () => this.#fieldPresence,
            ordering: () => this.#ordering,
            projectionCheck: () => this.#projectionCheck
        })
    }
}

/** What the built query reads from its builder. */
interface BuilderView<B, T> {
    tableName(): string
    newBean(): B
    newTable(alias: string): T
    executor(): SqlExecutor
    dialect(): JsonDialect
    fillProjBean(bean: B): void
    fieldPrjList: FieldProjection<B, T>
    fieldFilters: FieldFilter<B, T>
    reader(name: string): FieldReader<B> | undefined
    scalar(name: string): ScalarField<B, T> | undefined
    presence(): ReadonlyMap<string, (bean: B) => unknown>
    ordering(): Ordering<T> | undefined
    projectionCheck(): ((projection: B) => void) | undefined
}

class BuiltJsonQuery<B, T extends Table> implements JsonQuery<B, T> {
    readonly #builder: JsonQueryBuilder<B, T>
    readonly #me: BuilderView<B, T>

    constructor(builder: JsonQueryBuilder<B, T>, me: BuilderView<B, T>) {
        this.#builder = builder
        this.#me = me
    }

    newBean(): B {
        return this.#me.newBean()
    }

    newProjectionBean(adapt?: (bean: B) => void): B {
        const bean = this.#me.newBean()
        this.#me.fillProjBean(bean)
        adapt?.(bean)
        return bean
    }

    newTable(alias: string): T {
        return this.#me.newTable(alias)
    }

    alias(): string {
        return this.#me.tableName()
    }

    #check(prjBean: B | null | undefined): void {
        const check = this.#me.projectionCheck()
        if (prjBean != null && check !== undefined) {
            check(prjBean)
        }
    }

    /** The where clause with the filters of the projection's relations added. */
    #filtered(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>): WhereClause<T> {
        return (table, query) => {
            whereClause(table, query, ctx)
            query.where(...this.filtersOf(ctx, table, prjBean))
        }
    }

    filtersOf(ctx: QueryContext, table: T, prjBean: B | null | undefined): Condition[] {
        this.#builder.runLazyInit()
        const filters: Condition[] = []
        if (prjBean != null) {
            this.#me.fieldFilters(filters, ctx, prjBean, table)
        }
        return filters
    }

    /**
     * `SELECT <projection> FROM <from>`, with the joins of the projection's to-one relations when `joined` (otherwise
     * they are correlated subqueries); no condition yet. `extra` are more columns of the select list (the total of
     * {@link fetchAndCount}). `root` makes the projection the text the application reads; otherwise it stays a JSON
     * value of the dialect, for a parent projection.
     */
    #projected(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        table: T,
        from: SqlNode,
        isAgg: boolean,
        joined: boolean,
        extra: readonly Selectable[] = [],
        root = false
    ): Select {
        const joins: ProjectionJoin[] = []
        const projection = this.projection(ctx, table, prjBean, joined ? joins : undefined)
        const json = isAgg ? ctx.dialect().jsonArrayAgg(projection) : projection
        const prjField = root ? ctx.dialect().jsonText(json) : json
        const query = ctx.attachJoins(select(prjField.as(this.#me.tableName() + '_json'), ...extra).from(from), table)
        return addJoins(ctx, query, joins)
    }

    select(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Select {
        this.#check(prjBean)
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const query = this.#selectRoot(ctx, prjBean, whereClause, options)
        ctx.checkJoins()
        return query
    }

    #selectRoot(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options: FetchOptions<T> | undefined,
        extra: readonly Selectable[] = []
    ): Select {
        this.#builder.runLazyInit()
        const name = this.#me.tableName()
        const where = this.#filtered(ctx, prjBean, whereClause)
        const order = options?.orderBy
        const limit = options?.limit
        const offset = options?.offset
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        // A read of one row (`fetchById` is `fetch(criteria, 0, 1)`) reads its to-one relations through correlated
        // subqueries: for one row, planning the joins costs more than the subqueries it saves. A list or a page joins
        // them.
        const joined = limit !== 1

        if (limit == null && offset == null) {
            const query = this.#projected(ctx, prjBean, tbRoot, tbRoot, false, true, extra, true)
            where(tbRoot, query, ctx)
            const sort = order?.(tbRoot, ctx)
            if (sort != null && sort.length > 0) query.orderBy(sort)
            return query
        }

        // The slice: the rows that stay are chosen first — filtered, ordered and cut — and only they are projected.
        // Cutting the projected query itself makes the database build the JSON of each row it reads, the skipped ones
        // included (and every row, when the order is not an index's).
        const keyOf = options?.key ?? ((t: T) => t.primaryKey())
        const tbKey = this.#me.newTable(name + ctx.nextUniqueInt())
        const keyColumns = fieldList(keyOf(tbKey))
        const cut = (q: Select, table: T, sort: readonly SortField[] | null | undefined): Select => {
            ctx.attachJoins(q, table)
            where(table, q, ctx)
            if (sort != null && sort.length > 0) q.orderBy(sort)
            if (limit != null) q.limit(limit)
            if (offset != null && offset > 0) q.offset(offset)
            return q
        }

        if (keyColumns.length === 0) {
            // No key to say which rows: the whole rows are cut in a derived table, read under the root's alias.
            const slice = cut(select(...tbKey.fields()).from(tbKey), tbKey, order?.(tbKey, ctx))
            const query = this.#projected(
                ctx,
                prjBean,
                tbRoot,
                slice.asTable(tbRoot.qualifier),
                false,
                joined,
                extra,
                true
            )
            const sort = order?.(tbRoot, ctx)
            if (sort != null && sort.length > 0) query.orderBy(sort)
            return query
        }

        // The keys of the rows that stay, with the values they were ordered by: the projected rows are ordered by those
        // values again, not by the ordering's expressions — a sum over another table or a joined sort key is computed
        // once per row of the slice, never for the page (`… FROM (SELECT id, <sort> AS _o1 … LIMIT n) k JOIN t ON
        // t.id = k._k1 ORDER BY k._o1`). The slice orders by the names of its own columns.
        const sort = order?.(tbKey, ctx) ?? []
        const keyNames = keyColumns.map((_, i) => `_k${i + 1}`)
        const sortNames = sort.map((_, i) => `_o${i + 1}`)
        const keys = cut(
            select(
                ...keyColumns.map((column, i) => column.as(keyNames[i]!)),
                ...sort.map((s, i) => s.field.as(sortNames[i]!))
            ).from(tbKey),
            tbKey,
            sort.map((s, i) => new SortField(inline(quoteName(sortNames[i]!)), s.order, s.nulls))
        )
        const tbSlice = keys.asTable('k' + ctx.nextUniqueInt())
        const rootKey = fieldList(keyOf(tbRoot))
        const joins: ProjectionJoin[] = []
        const projection = this.projection(ctx, tbRoot, prjBean, joined ? joins : undefined)
        const query = select(
            ctx
                .dialect()
                .jsonText(projection)
                .as(name + '_json'),
            ...extra
        )
            .from(tbSlice)
            .join(tbRoot, ...rootKey.map((column, i) => column.eq(new Column(tbSlice, keyNames[i]!))))
        addJoins(ctx, ctx.attachJoins(query, tbRoot), joins)
        if (sort.length > 0) {
            query.orderBy(sort.map((s, i) => new SortField(new Column(tbSlice, sortNames[i]!), s.order, s.nulls)))
        }
        return query
    }

    selectWith(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        isAgg: boolean,
        joined = false
    ): Select {
        this.#builder.runLazyInit()
        const tbRoot = this.#me.newTable(this.#me.tableName() + ctx.nextUniqueInt())
        const query = this.#projected(ctx, prjBean, tbRoot, tbRoot, isAgg, joined)
        this.#filtered(ctx, prjBean, whereClause)(tbRoot, query, ctx)
        return query
    }

    selectExists(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>): Select {
        this.#builder.runLazyInit()
        const table = this.#me.newTable(this.#me.tableName() + ctx.nextUniqueInt())
        const query = ctx.attachJoins(selectOne().from(table), table)
        this.#filtered(ctx, prjBean, whereClause)(table, query, ctx)
        return query
    }

    projection(ctx: QueryContext, table: T, prjBean: B | null | undefined, joins?: ProjectionJoin[]): Field<string> {
        this.#builder.runLazyInit()
        const sink: ProjectionSink = { fields: [], joins: joins ?? null }
        this.#me.fieldPrjList(sink, ctx, prjBean ?? this.newProjectionBean(), table)
        return ctx.dialect().jsonObject(sink.fields)
    }

    hasOrdering(): boolean {
        return this.#me.ordering() !== undefined
    }

    orderingOf(table: T, criteria: unknown, ctx?: QueryContext): readonly SortField[] {
        const ordering = this.#me.ordering()
        return ordering === undefined
            ? []
            : (ordering(table, criteria, ctx ?? new QueryContext(this.#me.dialect())) ?? [])
    }

    selectOrdered(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        order: OrderFunction<T> | null | undefined,
        limit: number | null | undefined,
        offset: number | null | undefined
    ): Select {
        this.#builder.runLazyInit()

        if (order == null && limit == null && offset == null) {
            // Without ordering or slice, the plain aggregation: whoever requests nothing gets the simplest plan.
            return this.selectWith(ctx, prjBean, whereClause, true)
        }

        const name = this.#me.tableName()
        const dialect = ctx.dialect()
        const where = this.#filtered(ctx, prjBean, whereClause)

        if ((limit != null || offset != null) && dialect.supportsCorrelatedDerivedTable()) {
            return this.#selectSliced(ctx, prjBean, where, order, limit, offset)
        }

        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        const sort = order != null ? order(tbRoot, ctx) : null
        requireOrderedAggregation(dialect, sort)

        // The ordering goes INSIDE the aggregation. Wrapping this query in a derived table — where a plain ORDER BY
        // would fit — would put the correlation with the parent row out of reach on some databases. The to-one
        // relations of the elements stay correlated subqueries (see addBeanField).
        const agg = select(dialect.jsonArrayAgg(this.projection(ctx, tbRoot, prjBean), sort).as(name + '_json')).from(
            tbRoot
        )
        ctx.attachJoins(agg, tbRoot)
        where(tbRoot, agg, ctx)

        // The slice does not fit in the aggregation. It comes out as an IN over the primary key: a correlated subquery
        // — this one does see the parent — that repeats the same filter, orders and cuts, returning the keys of the
        // rows that stay.
        if (limit != null || offset != null) {
            const tbSlice = this.#me.newTable(name + ctx.nextUniqueInt())
            const keep = ctx.attachJoins(select(...primaryKeyOf(tbSlice)).from(tbSlice), tbSlice)
            where(tbSlice, keep, ctx)
            const sliceSort = order != null ? order(tbSlice, ctx) : null
            if (sliceSort != null && sliceSort.length > 0) {
                keep.orderBy(sliceSort)
            }
            if (limit != null) keep.limit(limit)
            if (offset != null) keep.offset(offset)
            agg.where(row(...primaryKeyOf(tbRoot)).in(keep))
        }
        return agg
    }

    /**
     * The slice of a collection where a derived table may refer to the parent row (PostgreSQL): the rows are read once
     * — filtered, ordered and cut in the derived table — and aggregated from it. The other form, an `IN` over the
     * primary key, reads them to choose the keys and then again, one by one, by key.
     */
    #selectSliced(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        where: WhereClause<T>,
        order: OrderFunction<T> | null | undefined,
        limit: number | null | undefined,
        offset: number | null | undefined
    ): Select {
        const name = this.#me.tableName()
        const tbSlice = this.#me.newTable(name + ctx.nextUniqueInt())
        const slice = ctx.attachJoins(select(...tbSlice.fields()).from(tbSlice), tbSlice)
        where(tbSlice, slice, ctx)
        const sliceSort = order != null ? order(tbSlice, ctx) : null
        if (sliceSort != null && sliceSort.length > 0) {
            slice.orderBy(sliceSort)
        }
        if (limit != null) slice.limit(limit)
        if (offset != null) slice.offset(offset)

        // The rows that stay, under the alias the projection reads its columns from. The order is said again inside
        // the aggregation: only there is it the order of the array.
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        const sort = order != null ? order(tbRoot, ctx) : null
        requireOrderedAggregation(ctx.dialect(), sort)
        const projection = this.projection(ctx, tbRoot, prjBean)
        return ctx.attachJoins(
            select(
                ctx
                    .dialect()
                    .jsonArrayAgg(projection, sort)
                    .as(name + '_json')
            ).from(slice.asTable(tbRoot.qualifier)),
            tbRoot
        )
    }

    projectsBeyond(prjBean: B | null | undefined, fields: Iterable<string>): boolean {
        this.#builder.runLazyInit()
        if (prjBean == null) {
            return false
        }
        const keys = new Set(fields)
        for (const [name, get] of this.#me.presence()) {
            if (!keys.has(name) && get(prjBean) != null) {
                return true
            }
        }
        return false
    }

    parseJson(json: string): B {
        const bean = this.fromJson(parseJsonText(json))
        if (bean === null) {
            throw new SyntaxError('JSON parse error: not an object')
        }
        return bean
    }

    fromJson(json: JsonText): B | null {
        this.#builder.runLazyInit()
        if (!isJsonObject(json)) {
            return null
        }
        const bean = this.#me.newBean()
        for (const name of Object.keys(json)) {
            const value = json[name]
            if (value === null) continue
            this.#me.reader(name)?.(bean, value)
        }
        return bean
    }

    async fetchOne(
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options?: FetchOptions<T>
    ): Promise<B | null> {
        const beans = await this.fetch(prjBean, whereClause, options)
        return beans[0] ?? null
    }

    async fetch(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B[]> {
        this.#check(prjBean)
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const query = this.#selectRoot(ctx, prjBean, whereClause, options)
        ctx.checkJoins()
        return this.#beansOf(ctx, await query.fetch(options?.executor ?? this.#me.executor()))
    }

    /** The beans of the rows of a root select, in their order. */
    #beansOf(ctx: QueryContext, rows: readonly SqlRow[]): B[] {
        const column = this.#me.tableName() + '_json'
        const beans: B[] = []
        for (const r of rows) {
            const value = r[column]
            if (value == null) continue
            const json = typeof value === 'string' ? (JSON.parse(value) as JsonText) : (value as JsonText)
            const bean = this.fromJson(json)
            if (bean === null) {
                throw new SyntaxError('JSON parse error: not an object')
            }
            beans.push(bean)
        }
        return beans
    }

    async fetchAndCount(
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options?: FetchOptions<T>
    ): Promise<Counted<B>> {
        this.#check(prjBean)
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        // The count: a select of its own — its own alias, only the joins its conditions ask for, none of the
        // ordering's — written into the page's select list as an uncorrelated scalar subquery. PostgreSQL runs it
        // once (an InitPlan) and plans it apart from the page: an index-only count, and a page that can still stop
        // after its last row. Sharing one scan between the two (a window count, a materialized CTE) made the count
        // pay for the page's ordering and the page for the count's full read: up to ten times slower on large
        // filters, measured on PostgreSQL 19.
        const total = this.#countQuery(ctx, prjBean, whereClause)
        const query = this.#selectRoot(ctx, prjBean, whereClause, options, [subquery(total).as(TOTAL_COLUMN)])
        ctx.checkJoins()
        const executor = options?.executor ?? this.#me.executor()
        const rows = await query.fetch(executor)
        const items = this.#beansOf(ctx, rows)
        if (rows.length > 0) {
            return { items, totalItems: Number(rows[0]![TOTAL_COLUMN]) }
        }
        // No row brought the total: none match (when nothing was skipped), or the slice starts past the last one —
        // the one case that asks again.
        const offset = options?.offset ?? 0
        return { items, totalItems: offset > 0 ? await fetchCount(executor, total) : 0 }
    }

    fetchAfter(
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options: CursorOptions<T>
    ): Promise<Slice<B>> {
        return this.#after(
            prjBean,
            whereClause,
            options,
            options.largeStep === true ? RowCap.MAX_BATCH : RowCap.MAX_ROWS
        )
    }

    stream(prjBean: B | null | undefined, whereClause: WhereClause<T>, options: SqlStreamOptions<T>): AsyncIterable<B> {
        const { orderBy, key, ambient, executor } = options
        // the domain's reading — the count of `max`, the steps, the row past it — over this cursor, in larger steps
        const steps = {
            count: () => this.fetchCount(whereClause, { ambient, executor, projection: prjBean }),
            fetchAfter: (_: null, after: string | null, limit: number) =>
                this.#after(prjBean, whereClause, { orderBy, key, ambient, executor, after, limit }, RowCap.MAX_BATCH)
        }
        return ReadOnlyRepository.stream(steps, null, options, RowCap.MAX_BATCH)
    }

    /** A step of the cursor, of 1 to `largest` rows: `MAX_ROWS` for a step a client asks for, more for a stream. */
    async #after(
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options: CursorOptions<T>,
        largest: number
    ): Promise<Slice<B>> {
        this.#check(prjBean)
        const limit = options.limit
        if (!Number.isInteger(limit) || limit < 1 || limit > largest) {
            throw new InvalidRequestException(`a step of a cursor takes 1 to ${largest} rows, not ${String(limit)}`)
        }
        this.#builder.runLazyInit()
        const ctx = new QueryContext(this.#me.dialect(), options.ambient)
        const name = this.#me.tableName()
        const keyOf = options.key ?? ((t: T) => t.primaryKey())
        // The order, and the key after it: every row has one place, so no row is repeated or lost between steps.
        const orderOf = (table: T, c: QueryContext): SortField[] => {
            const keyColumns = fieldList(keyOf(table))
            if (keyColumns.length === 0) {
                throw new Error(`fetchAfter: the mapping ${name} has no key to break the ties of the order`)
            }
            return [...(options.orderBy?.(table, c) ?? []), ...keyColumns.map((k) => new SortField(k, 'ASC'))]
        }
        // The signature: the order rendered over a table of its own alias, its bound values (an ambient) included.
        const signed = renderSql({
            render: (rc) =>
                orderOf(this.#me.newTable('c'), new QueryContext(this.#me.dialect(), options.ambient))
                    .map((s) => s.render(rc))
                    .join(', ')
        })
        const signature = Cursor.signature(name + ' ' + signed.sql + ' ' + JSON.stringify(signed.params))

        const where = this.#filtered(ctx, prjBean, whereClause)
        const tbKey = this.#me.newTable(name + ctx.nextUniqueInt())
        const sort = orderOf(tbKey, ctx)
        const after = options.after == null ? null : Cursor.decode(options.after, signature, sort.length)
        const keyNames = fieldList(keyOf(tbKey)).map((_, i) => `_k${i + 1}`)
        const sortNames = sort.map((_, i) => `_o${i + 1}`)
        const byNames = sort.map((s, i) => new SortField(inline(quoteName(sortNames[i]!)), s.order, s.nulls))
        /** The keys and order values of the rows of one branch, in order, one more than the limit. */
        const keysOf = (table: T, tableSort: readonly SortField[], branch: Condition | null): Select => {
            const q = ctx.attachJoins(
                select(
                    ...fieldList(keyOf(table)).map((column, i) => column.as(keyNames[i]!)),
                    ...tableSort.map((s, i) => s.field.as(sortNames[i]!))
                ).from(table),
                table
            )
            where(table, q, ctx)
            if (branch !== null) q.where(branch)
            return q.orderBy(byNames).limit(limit + 1)
        }
        const branches = after === null ? [] : pastCursor(sort, after)
        let keys: Select
        if (after === null) {
            keys = keysOf(tbKey, sort, null)
        } else if (branches.length <= 1) {
            keys = keysOf(tbKey, sort, branches[0] ?? falseCondition())
        } else {
            // One select per branch, each reading its own range of the index and stopping at the limit; the union is
            // ordered and cut again. One OR of the branches makes the database read the index from its start.
            const parts = branches.map((branch, b) => {
                if (b === 0) return keysOf(tbKey, sort, branch)
                const table = this.#me.newTable(name + ctx.nextUniqueInt())
                const tableSort = orderOf(table, ctx)
                return keysOf(table, tableSort, pastCursor(tableSort, after)[b]!)
            })
            const union: SqlNode = { render: (rc) => parts.map((p) => `(${p.render(rc)})`).join(' UNION ALL ') }
            keys = select(...[...keyNames, ...sortNames].map((n) => inline(quoteName(n))))
                .from(new DerivedTable(union, 'u' + ctx.nextUniqueInt()))
                .orderBy(byNames)
                .limit(limit + 1)
        }

        const tbSlice = keys.asTable('k' + ctx.nextUniqueInt())
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        const rootKey = fieldList(keyOf(tbRoot))
        const joins: ProjectionJoin[] = []
        const projection = this.projection(ctx, tbRoot, prjBean, joins)
        // the values of the order as text: a parameter of the next step reads them back as the column's type
        const cursorNames = sort.map((_, i) => `_c${i + 1}`)
        const query = select(
            ctx
                .dialect()
                .jsonText(projection)
                .as(name + '_json'),
            ...sortNames.map((n, i) => sql`(${new Column(tbSlice, n)})::text`.as(cursorNames[i]!))
        )
            .from(tbSlice)
            .join(tbRoot, ...rootKey.map((column, i) => column.eq(new Column(tbSlice, keyNames[i]!))))
        addJoins(ctx, ctx.attachJoins(query, tbRoot), joins)
        query.orderBy(sort.map((s, i) => new SortField(new Column(tbSlice, sortNames[i]!), s.order, s.nulls)))
        ctx.checkJoins()

        const rows = await query.fetch(options.executor ?? this.#me.executor())
        const page = rows.slice(0, limit)
        const items = this.#beansOf(ctx, page)
        const last = page[page.length - 1]
        const next =
            rows.length > limit && last !== undefined
                ? Cursor.encode(
                      signature,
                      cursorNames.map((n) => (typeof last[n] === 'string' ? last[n] : null))
                  )
                : null
        return { items, next }
    }

    fetchToList(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B[]> {
        return this.fetch(prjBean, whereClause, options)
    }

    async fetchCount(whereClause: WhereClause<T>, options?: CountOptions<B>): Promise<number> {
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const query = this.#countQuery(ctx, options?.projection, whereClause)
        ctx.checkJoins()
        return fetchCount(options?.executor ?? this.#me.executor(), query)
    }

    /** `SELECT count(*) FROM table WHERE …`, with the filters of the projection's relations. */
    #countQuery(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>): Select {
        this.#builder.runLazyInit()
        const root = this.#me.newTable(ctx.alias(this.#me.tableName()))
        const query = ctx.attachJoins(selectCount().from(root), root)
        this.#filtered(ctx, prjBean, whereClause)(root, query, ctx)
        return query
    }

    async distinctValues(
        name: keyof B & string,
        whereClause: WhereClause<T>,
        options: DistinctValuesOptions & QueryOptions
    ): Promise<DistinctValues> {
        this.#builder.runLazyInit()
        const checked = DistinctValuesRule.check(options)
        const what = `${this.#me.tableName()}.${name}`
        const scalar = this.#me.scalar(name)
        if (scalar === undefined) {
            throw new InvalidRequestException(`distinct values: ${what} is not a scalar field of the mapping`)
        }
        if (scalar.kind.type === 'JSON' || scalar.kind.type === 'BINARY' || scalar.kind.type === 'DATETIME') {
            throw new InvalidRequestException(`distinct values of ${what}, a field of kind ${scalar.kind.type}`)
        }
        const labelName = options.label
        const label = labelName === undefined ? undefined : this.#me.scalar(labelName)
        if (
            labelName !== undefined &&
            (label === undefined || label.kind !== JsonValueKinds.str || labelName === name)
        ) {
            throw new InvalidRequestException(
                `distinct values of ${what} labelled by ${labelName}, which is not another text field of the mapping`
            )
        }
        if (checked.text === '') return { values: [], more: false }
        // a text is looked for in the label, when there is one
        if (checked.text !== undefined && label === undefined && scalar.kind !== JsonValueKinds.str) {
            throw new InvalidRequestException(`distinct values of ${what} by a text need a text field`)
        }
        const size = DistinctValuesRule.candidates(checked.limit)
        type Extra = (value: Field<unknown>, label: Field<unknown> | undefined) => readonly Condition[]
        const where =
            (extra: Extra): WhereClause<T> =>
            (table, query, ctx) => {
                whereClause(table, query, ctx)
                for (const c of extra(scalar.column(table, ctx), label?.column(table, ctx))) query.where(c)
            }
        const read = async (extra: Extra) => {
            const rows = await this.aggregate(
                {
                    groupBy: (labelName === undefined ? { v: name } : { l: labelName, v: name }) as Record<
                        string,
                        GroupKey<T>
                    >,
                    measures: { n: Measure.count<T>() },
                    where: where((value, l) => [value.isNotNull(), ...extra(value, l)]),
                    orderBy: labelName === undefined ? [{ by: 'v' }] : [{ by: 'l' }, { by: 'v' }],
                    limit: size + 1
                },
                options
            )
            const values = rows.slice(0, size).map((r): DistinctValue => ({
                value: r['v'] as DistinctValue['value'],
                count: Number(r['n']),
                ...(labelName === undefined ? {} : { label: (r['l'] as string | null | undefined) ?? null })
            }))
            return { values, more: rows.length > size }
        }
        const labelled = labelName !== undefined
        if (checked.text === undefined) {
            const all = await read(() => [])
            if (checked.blank) {
                const [blank] = await this.aggregate(
                    { measures: { n: Measure.count<T>() }, where: where((value) => [value.isNull()]) },
                    options
                )
                const count = Number(blank?.['n'] ?? 0)
                if (count > 0) all.values.unshift({ value: null, count, ...(labelled ? { label: null } : {}) })
            }
            return DistinctValuesRule.answer(all.values, checked, all.more, labelled)
        }
        // the values that start with the text first; those that have it elsewhere, if the first do not fill the list
        const pattern = checked.text.replace(/[\\%_]/g, (ch) => `\\${ch}`)
        const folded = (column: Field<unknown>) =>
            fieldOf<string>({ render: (ctx) => `wdc_fold(${column.render(ctx)})` })
        const searched = (value: Field<unknown>, l: Field<unknown> | undefined) => folded(l ?? value)
        const starts = (value: Field<unknown>, l: Field<unknown> | undefined) => searched(value, l).like(`${pattern}%`)
        const first = await read((value, l) => [starts(value, l)])
        if (first.values.length > checked.limit) {
            return DistinctValuesRule.answer(first.values, checked, true, labelled)
        }
        const rest = await read((value, l) => [searched(value, l).like(`%${pattern}%`), not(starts(value, l))])
        return DistinctValuesRule.answer([...first.values, ...rest.values], checked, first.more || rest.more, labelled)
    }

    async aggregate<G extends string = never, M extends string = never>(
        spec: AggregateSpec<B, T, G, M>,
        options?: QueryOptions
    ): Promise<AggregateRow<G | M>[]> {
        this.#builder.runLazyInit()
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const dialect = ctx.dialect()
        const table = this.#me.newTable(ctx.alias(this.#me.tableName()))

        const scalarOf = (name: string): ScalarField<B, T> => {
            const scalar = this.#me.scalar(name)
            if (scalar === undefined) {
                throw new InvalidRequestException(
                    `aggregate: ${name} is not a scalar field of the mapping ${this.#me.tableName()}`
                )
            }
            return scalar
        }
        /** The expression and kind of a field (by name) or an expression of the table. */
        const sourceOf = (
            over: string | MeasureExpression<T>
        ): { expr: Field<unknown>; kind?: JsonValueKind<unknown> } => {
            if (typeof over === 'string') {
                const scalar = scalarOf(over)
                return { expr: scalar.column(table, ctx), kind: scalar.kind }
            }
            return { expr: over(table, ctx) }
        }
        // a range or case key is computed once per row, in a lateral subquery: written twice, its parameters would make
        // two expressions, and the GROUP BY would not see the one of the SELECT
        const keyAlias = 'agg_k' + ctx.nextUniqueInt()
        const keyTable = { qualifier: keyAlias, render: () => quoteName(keyAlias) }
        const keyFields: Selectable[] = []
        const lateralKey = (cased: { expr: Field<unknown>; order: Field<unknown> }) => {
            const i = keyFields.length / 2
            keyFields.push(cased.expr.as(`k${i}`), cased.order.as(`o${i}`))
            return { expr: new Column(keyTable, `k${i}`), order: new Column(keyTable, `o${i}`) }
        }
        const groups = (Object.keys(spec.groupBy ?? {}) as G[]).map(
            (name): { name: string; expr: Field<unknown>; kind: JsonValueKind<unknown>; order?: Field<unknown> } => {
                const key = (spec.groupBy as Record<string, GroupKey<T>>)[name]
                if (Aggregates.isTime(key)) {
                    const scalar = scalarOf(key.field)
                    const expr = timeGroupSql(key, scalar.column(table, ctx), scalar.kind)
                    return { name: name as string, expr, kind: scalar.kind as JsonValueKind<unknown> }
                }
                if (Aggregates.isTile(key)) {
                    throw new UnsupportedOperationException('a group by map tile', 'SQL')
                }
                if (Aggregates.isRanges(key)) {
                    // CASE WHEN col >= from AND col < to THEN 'name' … END; ordered by the position of the range
                    const column = scalarOf(key.field as string).column(table, ctx)
                    const ranges = Aggregates.ranges(key)
                    const when = ranges.map((r) =>
                        and(
                            r.from === undefined ? undefined : column.ge(r.from as never),
                            r.to === undefined ? undefined : column.lt(r.to as never)
                        )
                    )
                    return {
                        name: name as string,
                        ...lateralKey(
                            caseSql(
                                ranges.map((r) => r.name),
                                when
                            )
                        ),
                        kind: JsonValueKinds.str as JsonValueKind<unknown>
                    }
                }
                if (Aggregates.isCases(key)) {
                    const labels = Object.keys(key.cases)
                    if (labels.length === 0) {
                        throw new InvalidRequestException('aggregate: a case group needs at least one case')
                    }
                    const when = labels.map((label) => key.cases[label]!(table, ctx) ?? trueCondition())
                    return {
                        name: name as string,
                        ...lateralKey(caseSql(labels, when)),
                        kind: JsonValueKinds.str as JsonValueKind<unknown>
                    }
                }
                const explicit =
                    typeof key === 'object'
                        ? (key as { over: string | MeasureExpression<T>; kind?: JsonValueKindName })
                        : undefined
                const source = sourceOf(explicit?.over ?? (key as string | MeasureExpression<T>))
                const kind =
                    explicit?.kind !== undefined ? JsonValueKinds[explicit.kind] : (source.kind ?? JsonValueKinds.json)
                return { name: name as string, expr: source.expr, kind: kind as JsonValueKind<unknown> }
            }
        )
        const measures = (Object.keys(spec.measures ?? {}) as M[]).map((name) => {
            const measure = (spec.measures as Record<string, Measure<T>>)[name]
            const source = measure.over === undefined ? undefined : sourceOf(measure.over)
            const filter = measure.where === undefined ? undefined : measure.where(table, ctx)
            const by = measure.by === undefined ? undefined : sourceOf(measure.by).expr
            const of = measure.of?.map((o) => sourceOf(o))
            return {
                name: name as string,
                ...measureSql(measure as Measure<unknown>, source?.expr, source?.kind, filter, by, of)
            }
        })
        if (groups.length === 0 && measures.length === 0) {
            throw new InvalidRequestException('aggregate: nothing to select')
        }
        const all = [...groups, ...measures]
        if (new Set(all.map((x) => x.name)).size !== all.length) {
            throw new InvalidRequestException('aggregate: a name is declared twice')
        }

        const order: readonly AggregateOrder[] = spec.orderBy ?? groups.map((g) => ({ by: g.name }))
        /** What a name orders by: a range or case group by the position of its value, the rest by the value. */
        const orderExpr = (by: string): Field<unknown> => {
            const x = all.find((y) => y.name === by)
            if (x === undefined) {
                throw new InvalidRequestException(
                    `aggregate: cannot order by ${by}, which is neither a group key nor a measure`
                )
            }
            const order = (x as { order?: Field<unknown> }).order
            return order ?? x.expr
        }
        // the order asked for, then the group keys it does not name: a total order, as every backend answers
        const total: readonly AggregateOrder[] = [
            ...order,
            ...groups.filter((g) => !order.some((o) => o.by === g.name)).map((g) => ({ by: g.name }))
        ]
        const sorts = total.map((o) => (o.desc === true ? orderExpr(o.by).desc() : orderExpr(o.by).asc()))
        if (spec.limit !== undefined && (!Number.isInteger(spec.limit) || spec.limit < 1)) {
            throw new InvalidRequestException(
                `aggregate: the limit must be a positive integer, not ${String(spec.limit)}`
            )
        }
        const per = Aggregates.per(spec as unknown as Parameters<typeof Aggregates.per>[0])

        const json = dialect.jsonObject(
            all.map((x) => jsonFieldEntry(x.name, x.expr, x.kind.type)),
            { aggregates: true }
        )
        // with `per`, the groups are numbered within the `per` keys — in the order asked for, then by the group keys,
        // a total order — and cut outside the grouped query, which carries the values to order by
        const ranked = total.map((_, i) => `agg_o${i}`)
        const fields: Selectable[] = [dialect.jsonText(json).as('agg_json')]
        if (per.length > 0) {
            const within = sorts
            fields.push(
                sql`row_number() OVER (PARTITION BY ${commaList(per.map(orderExpr))} ORDER BY ${commaList(within)})`.as(
                    'agg_n'
                ),
                ...total.map((o, i) => orderExpr(o.by).as(ranked[i]!))
            )
        }
        const query = ctx.attachJoins(select(...fields).from(table), table)
        if (keyFields.length > 0) {
            query.leftJoinLateral(select(...keyFields), keyAlias)
        }
        this.#filtered(ctx, spec.projection, spec.where ?? (() => undefined))(table, query, ctx)
        if (groups.length > 0) {
            query.groupBy(...groups.flatMap((g) => (g.order === undefined ? [g.expr] : [g.expr, g.order])))
        }
        if (spec.having !== undefined) {
            const byName: Record<string, Field<unknown>> = {}
            for (const x of all) byName[x.name] = x.expr
            query.having(spec.having(byName as { readonly [K in G | M]: Field<unknown> }))
        }
        let statement: Select = query
        if (per.length === 0) {
            if (sorts.length > 0) query.orderBy(sorts)
            if (spec.limit !== undefined) query.limit(spec.limit)
        } else {
            const derived = query.asTable('agg_r')
            statement = select(new Column(derived, 'agg_json').as('agg_json'))
                .from(derived)
                .where(new Column<number>(derived, 'agg_n').le(spec.limit!))
                .orderBy(
                    total.map((o, i) => {
                        const c = new Column(derived, ranked[i]!)
                        return o.desc === true ? c.desc() : c.asc()
                    })
                )
        }

        ctx.checkJoins()
        const rows = await statement.fetch(options?.executor ?? this.#me.executor())
        return rows.map((r) => {
            const value = r['agg_json']
            const json = typeof value === 'string' ? (JSON.parse(value) as JsonText) : (value as JsonText)
            const values = isJsonObject(json) ? json : {}
            const result: Record<string, AggregateValue> = {}
            for (const { name, kind } of all) {
                const v = values[name]
                result[name] = v == null ? null : ((kind.read(v) as AggregateValue | undefined) ?? null)
            }
            return result as AggregateRow<G | M>
        })
    }
}
