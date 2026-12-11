/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { criteriaOf, hasCriteria, hasSlice } from 'wdc-framework-domain'

import { exists, fieldOf, row, sql, subquery, type Condition, type Field, type SortField } from '../sql/Field.js'
import { quoteName, type SqlNode } from '../sql/Sql.js'
import { fetchCount, select, selectCount, selectOne, type Select, type SqlExecutor } from '../sql/Statement.js'
import type { Table } from '../sql/Table.js'
import {
    measureSql,
    type AggregateOrder,
    type AggregateRow,
    type Measure,
    type AggregateSpec,
    type AggregateValue
} from './JsonAggregate.js'
import { JsonChildQueryBuilder } from './JsonChildQueryBuilder.js'
import { jsonFieldEntry, type JsonDialect, type JsonFieldEntry } from './JsonDialect.js'
import type {
    CountOptions,
    FetchOptions,
    JsonQuery,
    LateralJoin,
    OrderFunction,
    QueryOptions,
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

/** Where the fields of a projection go: the JSON entries, and the lateral joins of the to-one relations. */
interface ProjectionSink {
    readonly fields: JsonFieldEntry[]
    /** `null`: no `FROM` to join to (a projection asked on its own); the relations are scalar subqueries. */
    readonly joins: LateralJoin[] | null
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

function fieldList(value: Field<unknown> | readonly Field<unknown>[]): readonly Field<unknown>[] {
    return Array.isArray(value) ? (value as readonly Field<unknown>[]) : [value as Field<unknown>]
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

/** Puts the lateral joins of a projection in the query's `FROM`. */
function addJoins(query: Select, joins: readonly LateralJoin[]): Select {
    for (const join of joins) {
        query.leftJoinLateral(join.query, join.alias)
    }
    return query
}

/** A value list's element order. */
type ValueOrder<U> = (table: U, ctx: QueryContext) => SortField | readonly SortField[] | null | undefined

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
    /** The correlation with the parent row, and any other condition (`cq.where(child.PARENT_ID.eq(parent.ID))`). */
    readonly where: (cq: JsonChildQueryBuilder<T, U>) => void
    /** The order of the values (the position column); none leaves it to the database. */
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
                if (kind.exact) ctx.requireExactNumbers()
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

    /** Long field (BIGINT), as a `number`. */
    addI64(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.i64, () => 0, column)
    }

    /** Integer field (INT). */
    addI32(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.i32, () => 0, column)
    }

    /**
     * Scalar enum field (VARCHAR in the database, a string union or enum in the application).
     *
     * The `parser` must be the enum's own lookup. It must return `null`/`undefined` for unknown values — never throw.
     *
     * @param sentinel any value of the enum; the projection sentinel
     * @param parser   deserialization function text → E
     */
    addEnm<E>(
        fn: string,
        getter: Getter<B, E>,
        setter: Setter<B, E>,
        sentinel: E,
        parser: (text: string) => E | null | undefined,
        column: ColumnOf<T, string>
    ): this {
        return this.addScalar(fn, getter, setter, enumKind(parser), () => sentinel, column)
    }

    /** String field (VARCHAR). */
    addStr(fn: string, getter: Getter<B, string>, setter: Setter<B, string>, column: ColumnOf<T, string>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.str, () => '', column)
    }

    /** Boolean field. */
    addBit(fn: string, getter: Getter<B, boolean>, setter: Setter<B, boolean>, column: ColumnOf<T, boolean>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.bit, () => false, column)
    }

    /** Date-time field with time zone (TIMESTAMPTZ), as a `Date`. */
    addOdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.odt, () => new Date(DATE_SENTINEL), column)
    }

    /**
     * Date-time field without time zone (TIMESTAMP) mapped to a `Date` in the domain, the column read as UTC.
     *
     * Useful when the database stores TIMESTAMP (without TZ) but the domain speaks instants. Reading applies a lenient
     * parse that accepts both full ISO-8601 and the `yyyy-MM-dd HH:mm:ss[.n]` form; writing goes through
     * {@link toUtcLdt}.
     */
    addLdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.ldt, () => new Date(DATE_SENTINEL), column)
    }

    /** Double field (DOUBLE PRECISION / NUMERIC), as a `number`. */
    addF64(
        fn: string,
        getter: Getter<B, number>,
        setter: Setter<B, number>,
        column: ColumnOf<T, number | string>
    ): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.f64, () => 0, column)
    }

    /**
     * Decimal field (DECIMAL / NUMERIC), as its exact text (`'12.50'`). A projection that holds one is parsed keeping
     * every number's text, which costs about twice the native `JSON.parse` the other projections use.
     */
    addDec(
        fn: string,
        getter: Getter<B, string>,
        setter: Setter<B, string>,
        column: ColumnOf<T, number | string>
    ): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.dec, () => '0', column)
    }

    /** Binary field (BYTEA / BLOB). Serialized as Base64 in the JSON. */
    addBin(
        fn: string,
        getter: Getter<B, Uint8Array>,
        setter: Setter<B, Uint8Array>,
        column: ColumnOf<T, Uint8Array>
    ): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.bin, () => new Uint8Array(0), column)
    }

    /**
     * JSON field (`json` / `jsonb` column, or an expression of either): the value goes into the row's JSON as it is,
     * and is read back as `JSON.parse` would answer it (numbers as `number`). For structured values that are not
     * child tables — opening hours, attachment lists, settings.
     *
     * @param sentinel the projection sentinel; `{}` by default
     */
    addJson<V>(
        fn: string,
        getter: Getter<B, V>,
        setter: Setter<B, V>,
        column: ColumnOf<T, unknown>,
        sentinel: () => V = () => ({}) as V
    ): this {
        return this.addScalar(fn, getter, setter, JsonValueKinds.json as JsonValueKind<V>, sentinel, column)
    }

    /**
     * A list of the values of one column of a child table, in the child's order: the keys of a campaign's recipients,
     * the tags of a product. One JSON array of values per parent row (`[3, 8, 15]`), instead of a collection of beans
     * holding one value each.
     *
     * ```ts
     * qb.addValueListField('recipientIds', (c) => c.recipientIds, (c, v) => (c.recipientIds = v), {
     *     table: EN_CAMPAIGN_RECIPIENT,
     *     value: (r) => r.CUSTOMER_ID,
     *     kind: 'i64',
     *     where: (cq) => cq.where(cq.getChildTable().CAMPAIGN_ID.eq(cq.getSuperTable().ID)),
     *     orderBy: (r) => r.POS.asc()
     * })
     * ```
     *
     * The projection sentinel is an empty list. A `null` value of the column is left out of the list.
     */
    addValueListField<U extends Table, K extends JsonValueKindName>(
        fn: string,
        getter: Getter<B, readonly JsonValueOf<K>[]>,
        setter: Setter<B, JsonValueOf<K>[]>,
        spec: ValueListSpec<T, U, K>
    ): this {
        const kind = JsonValueKinds[spec.kind] as JsonValueKind<JsonValueOf<K>>
        this.#fillProjBean.push((bean) => setter(bean, []))
        this.#fieldPresence.set(fn, getter)
        this.#fieldPrjList.push((sink, ctx, bean, table) => {
            if (getter(bean) == null) return
            if (kind.exact) ctx.requireExactNumbers()
            const tbChild = spec.table.as(ctx.alias('v'))
            const value = spec.value(tbChild, ctx)
            const order = spec.orderBy?.(tbChild, ctx)
            const sort: readonly SortField[] | null =
                order == null ? null : Array.isArray(order) ? (order as readonly SortField[]) : [order as SortField]
            const dialect = ctx.dialect()
            const query = select(dialect.jsonArrayAgg(dialect.jsonValue(value, kind.type), sort).as('v_json')).from(
                tbChild
            )
            const cq = new JsonChildQueryBuilder<T, U>(ctx, table)
            cq.childTableRef = tbChild
            cq.dslRef = query
            spec.where(cq)
            query.where(value.isNotNull())
            sink.fields.push(jsonFieldEntry(fn, subquery(query), 'RAW_JSON'))
        })
        this.#fieldReaders.set(fn, (bean, value) => {
            if (!Array.isArray(value)) return
            const values: JsonValueOf<K>[] = []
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
     * between repositories and expensive initialization.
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
     * @param fn               JSON name of the field
     * @param getter           getter of the set on the parent bean
     * @param setter           setter of the set on the parent bean
     * @param childQuery       JsonQuery built for the child bean
     * @param childWhereClause callback that defines the correlation (WHERE child.fk = parent.pk)
     */
    addBeanSetField<C, U extends Table>(
        fn: string,
        getter: Getter<B, Iterable<C>>,
        setter: Setter<B, Set<C>>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void
    ): this {
        return this.#addCollection(fn, getter, childQuery, childWhereClause, (bean, value) => {
            const beans = this.#readArray(childQuery as unknown as JsonQuery<C, Table>, value)
            if (beans !== undefined) setter(bean, new Set(beans))
        })
    }

    /** Registers a `ChildBean[]` field loaded via correlated subselect. */
    addBeanListField<C, U extends Table>(
        fn: string,
        getter: Getter<B, Iterable<C>>,
        setter: Setter<B, C[]>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void
    ): this {
        return this.#addCollection(fn, getter, childQuery, childWhereClause, (bean, value) => {
            const beans = this.#readArray(childQuery as unknown as JsonQuery<C, Table>, value)
            if (beans !== undefined) setter(bean, beans)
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
     * the id. Otherwise the related row is read through a lateral join (`LEFT JOIN LATERAL (…) ON TRUE`, planned by
     * PostgreSQL as an ordinary left join), or a correlated subquery where the dialect has no lateral join or the
     * projection is asked outside a query (`projection(ctx, table, prj)` without joins). The correlation must match at
     * most one row: a scalar subquery would fail on two, a join would repeat the parent row.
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
     * @param key declares the child-field → this-table-column mapping; omitted disables the shortcut
     */
    addBeanField<C, U extends Table>(
        fn: string,
        getter: Getter<B, C>,
        setter: Setter<B, C>,
        childQuery: JsonQuery<C, U>,
        childWhereClause: (cq: JsonChildQueryBuilder<T, U>) => void,
        key?: (key: RelationKey<T>) => void
    ): this {
        this.#fieldPresence.set(fn, getter)

        let relationKey: RelationKey<T> | null = null
        if (key) {
            relationKey = new RelationKey<T>()
            key(relationKey)
            if (relationKey.isEmpty()) relationKey = null
        }

        const clauseOf = (ctx: QueryContext, table: T, criteria: unknown): WhereClause<U> => {
            const cq = new JsonChildQueryBuilder<T, U>(ctx, table)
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
                const alias = ctx.alias('j')
                const column = quoteName(alias) + '.' + quoteName(childQuery.alias() + '_json')
                sink.joins.push({ query: childQuery.selectWith(ctx, childPrjBean, clause, false), alias })
                related = fieldOf<string>({ render: () => column })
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

    /** `SELECT <projection> FROM <from>` with the lateral joins of the projection; no condition yet. */
    #projected(ctx: QueryContext, prjBean: B | null | undefined, table: T, from: SqlNode, isAgg: boolean): Select {
        const joins: LateralJoin[] = []
        const projection = this.projection(ctx, table, prjBean, joins)
        const prjField = isAgg ? ctx.dialect().jsonArrayAgg(projection) : projection
        return addJoins(select(prjField.as(this.#me.tableName() + '_json')).from(from), joins)
    }

    select(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Select {
        this.#check(prjBean)
        return this.#selectRoot(new QueryContext(this.#me.dialect(), options?.ambient), prjBean, whereClause, options)
    }

    #selectRoot(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options: FetchOptions<T> | undefined
    ): Select {
        this.#builder.runLazyInit()
        const name = this.#me.tableName()
        const where = this.#filtered(ctx, prjBean, whereClause)
        const order = options?.orderBy
        const limit = options?.limit
        const offset = options?.offset
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())

        if (limit == null && offset == null) {
            const query = this.#projected(ctx, prjBean, tbRoot, tbRoot, false)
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
        const cut = (q: Select, table: T): Select => {
            where(table, q, ctx)
            const sort = order?.(table, ctx)
            if (sort != null && sort.length > 0) q.orderBy(sort)
            if (limit != null) q.limit(limit)
            if (offset != null && offset > 0) q.offset(offset)
            return q
        }

        if (keyColumns.length === 0) {
            // No key to say which rows: the whole rows are cut in a derived table, read under the root's alias.
            const slice = cut(select(...tbKey.fields()).from(tbKey), tbKey)
            const query = this.#projected(ctx, prjBean, tbRoot, slice.asTable(tbRoot.qualifier), false)
            const sort = order?.(tbRoot, ctx)
            if (sort != null && sort.length > 0) query.orderBy(sort)
            return query
        }

        const keys = cut(select(...keyColumns).from(tbKey), tbKey)
        const query = this.#projected(ctx, prjBean, tbRoot, tbRoot, false)
        query.where(row(...fieldList(keyOf(tbRoot))).in(keys))
        const sort = order?.(tbRoot, ctx)
        if (sort != null && sort.length > 0) query.orderBy(sort)
        return query
    }

    selectWith(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>, isAgg: boolean): Select {
        this.#builder.runLazyInit()
        const tbRoot = this.#me.newTable(this.#me.tableName() + ctx.nextUniqueInt())
        const query = this.#projected(ctx, prjBean, tbRoot, tbRoot, isAgg)
        this.#filtered(ctx, prjBean, whereClause)(tbRoot, query, ctx)
        return query
    }

    selectExists(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>): Select {
        this.#builder.runLazyInit()
        const table = this.#me.newTable(this.#me.tableName() + ctx.nextUniqueInt())
        const query = selectOne().from(table)
        this.#filtered(ctx, prjBean, whereClause)(table, query, ctx)
        return query
    }

    projection(ctx: QueryContext, table: T, prjBean: B | null | undefined, joins?: LateralJoin[]): Field<string> {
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
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())

        const sort = order != null ? order(tbRoot, ctx) : null
        if (sort != null && sort.length > 0 && !dialect.supportsOrderedAggregation()) {
            // Refuses instead of returning the collection out of the requested order: a wrongly ordered result passes
            // for correct, and the error only shows up far from here.
            throw new Error(
                'the dialect cannot order inside the aggregation; order the collection on the application side'
            )
        }

        if ((limit != null || offset != null) && dialect.supportsCorrelatedDerivedTable()) {
            return this.#selectSliced(ctx, prjBean, where, order, limit, offset)
        }

        // The ordering goes INSIDE the aggregation. Wrapping this query in a derived table — where a plain ORDER BY
        // would fit — would put the correlation with the parent row out of reach on some databases.
        const joins: LateralJoin[] = []
        const agg = addJoins(
            select(dialect.jsonArrayAgg(this.projection(ctx, tbRoot, prjBean, joins), sort).as(name + '_json')).from(
                tbRoot
            ),
            joins
        )
        where(tbRoot, agg, ctx)

        // The slice does not fit in the aggregation. It comes out as an IN over the primary key: a correlated subquery
        // — this one does see the parent — that repeats the same filter, orders and cuts, returning the keys of the
        // rows that stay.
        if (limit != null || offset != null) {
            const tbSlice = this.#me.newTable(name + ctx.nextUniqueInt())
            const keep = select(...primaryKeyOf(tbSlice)).from(tbSlice)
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
        const slice = select(...tbSlice.fields()).from(tbSlice)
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
        const joins: LateralJoin[] = []
        const projection = this.projection(ctx, tbRoot, prjBean, joins)
        return addJoins(
            select(
                ctx
                    .dialect()
                    .jsonArrayAgg(projection, sort)
                    .as(name + '_json')
            ).from(slice.asTable(tbRoot.qualifier)),
            joins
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
        const rows = await query.fetch(options?.executor ?? this.#me.executor())
        const column = this.#me.tableName() + '_json'
        // The native parser, unless some field needs the exact text of a number (a decimal): about twice as fast
        const parse: (text: string) => JsonText = ctx.exactNumbers
            ? parseJsonText
            : (text) => JSON.parse(text) as JsonText
        const beans: B[] = []
        for (const r of rows) {
            const value = r[column]
            if (value == null) continue
            const json = typeof value === 'string' ? parse(value) : (value as JsonText)
            const bean = this.fromJson(json)
            if (bean === null) {
                throw new SyntaxError('JSON parse error: not an object')
            }
            beans.push(bean)
        }
        return beans
    }

    fetchToList(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B[]> {
        return this.fetch(prjBean, whereClause, options)
    }

    async fetchCount(whereClause: WhereClause<T>, options?: CountOptions<B>): Promise<number> {
        this.#builder.runLazyInit()
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const root = this.#me.newTable(ctx.alias(this.#me.tableName()))
        const query = selectCount().from(root)
        this.#filtered(ctx, options?.projection, whereClause)(root, query, ctx)
        return fetchCount(options?.executor ?? this.#me.executor(), query)
    }

    async aggregate<M extends string>(
        spec: AggregateSpec<B, T, M>,
        options?: QueryOptions
    ): Promise<AggregateRow<B, M>[]> {
        this.#builder.runLazyInit()
        const ctx = new QueryContext(this.#me.dialect(), options?.ambient)
        const dialect = ctx.dialect()
        const table = this.#me.newTable(ctx.alias(this.#me.tableName()))

        const scalarOf = (name: string): ScalarField<B, T> => {
            const scalar = this.#me.scalar(name)
            if (scalar === undefined) {
                throw new Error(`aggregate: ${name} is not a scalar field of the mapping ${this.#me.tableName()}`)
            }
            return scalar
        }
        const groups = (spec.groupBy ?? []).map((name) => {
            const scalar = scalarOf(name)
            return { name, scalar, expr: scalar.column(table, ctx) }
        })
        const measures = (Object.keys(spec.measures) as M[]).map((name) => {
            const measure = spec.measures[name]
            let field: Field<unknown> | undefined
            let kind: JsonValueKind<unknown> | undefined =
                measure.kind === undefined ? undefined : JsonValueKinds[measure.kind]
            if (typeof measure.over === 'string') {
                const scalar = scalarOf(measure.over)
                field = scalar.column(table, ctx)
                kind ??= scalar.kind
            } else if (measure.over !== undefined) {
                field = measure.over(table, ctx)
            }
            return { name, ...measureSql(measure as Measure<unknown>, field, kind) }
        })
        if (groups.some((g) => g.scalar.kind.exact) || measures.some((m) => m.kind.exact)) {
            ctx.requireExactNumbers()
        }

        const json = dialect.jsonObject([
            jsonFieldEntry(
                'g',
                dialect.jsonObject(groups.map((g) => jsonFieldEntry(g.name, g.expr, g.scalar.kind.type))),
                'RAW_JSON'
            ),
            jsonFieldEntry(
                'm',
                dialect.jsonObject(measures.map((m) => jsonFieldEntry(m.name, m.expr, m.kind.type))),
                'RAW_JSON'
            )
        ])
        const query = select(json.as('agg_json')).from(table)
        this.#filtered(ctx, spec.projection, spec.where ?? (() => undefined))(table, query, ctx)
        if (groups.length > 0) {
            query.groupBy(...groups.map((g) => g.expr))
        }
        if (spec.having !== undefined) {
            const byName = {} as { [K in M]: Field<unknown> }
            for (const m of measures) byName[m.name] = m.expr
            query.having(spec.having(byName))
        }
        const order: readonly AggregateOrder[] = spec.orderBy ?? groups.map((g) => ({ by: g.name }))
        for (const o of order) {
            const expr = groups.find((g) => g.name === o.by)?.expr ?? measures.find((m) => m.name === o.by)?.expr
            if (expr === undefined) {
                throw new Error(`aggregate: cannot order by ${o.by}, which is neither a group field nor a measure`)
            }
            query.orderBy(o.desc === true ? expr.desc() : expr.asc())
        }

        const rows = await query.fetch(options?.executor ?? this.#me.executor())
        const parse = ctx.exactNumbers ? parseJsonText : (text: string) => JSON.parse(text) as JsonText
        return rows.map((r) => {
            const value = r['agg_json']
            const json = typeof value === 'string' ? parse(value) : (value as JsonText)
            const g = isJsonObject(json) && isJsonObject(json['g']) ? json['g'] : {}
            const m = isJsonObject(json) && isJsonObject(json['m']) ? json['m'] : {}
            const group = this.#me.newBean()
            for (const { name, scalar } of groups) {
                const v = g[name]
                const read = v == null ? undefined : scalar.kind.read(v)
                if (read !== undefined) scalar.setter(group, read)
            }
            const values = {} as { [K in M]: AggregateValue }
            for (const { name, kind } of measures) {
                const v = m[name]
                values[name] = v == null ? null : ((kind.read(v) as AggregateValue | undefined) ?? null)
            }
            return { group, values }
        })
    }
}
