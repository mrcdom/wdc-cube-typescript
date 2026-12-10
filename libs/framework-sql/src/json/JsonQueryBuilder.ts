/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { hasCriteria, hasSlice } from 'wdc-framework-domain'

import { subquery, type Field, type SortField } from '../sql/Field.js'
import { fetchCount, select, selectCount, type Select, type SqlExecutor } from '../sql/Statement.js'
import type { Column, Table } from '../sql/Table.js'
import { JsonChildQueryBuilder } from './JsonChildQueryBuilder.js'
import { jsonFieldEntry, type JsonDialect, type JsonFieldEntry } from './JsonDialect.js'
import type { JsonQuery, OrderFunction, WhereClause } from './JsonQuery.js'
import { fromBase64, JsonNumber, parseJsonText, parseTimestamp, type JsonText } from './JsonText.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'
import { QueryContext } from './QueryContext.js'
import { RelationKey, type ColumnOf } from './RelationKey.js'

/** Reads a field of a bean. */
export type Getter<B, V> = (bean: B) => V | null | undefined
/** Writes a field of a bean. */
export type Setter<B, V> = (bean: B, value: V) => void

type FieldProjection<B, T> = (fields: JsonFieldEntry[], ctx: QueryContext, bean: B, table: T) => void
type FieldReader<B> = (bean: B, value: JsonText) => void

/** The epoch of `OffsetDateTime.MIN`'s date — the projection sentinel of a date-time field. */
const DATE_SENTINEL = -62135596800000

function textOf(value: JsonText): string | undefined {
    if (typeof value === 'string') return value
    if (value instanceof JsonNumber) return value.text
    if (typeof value === 'boolean') return String(value)
    return undefined
}

/**
 * The table's primary key, resolved on the given instance — which has its own alias inside a subselect.
 *
 * Serves the slicing of a child collection, which needs something to say "these rows, and not the others".
 *
 * @throws Error if the table declares no primary key, or if it is composite — a single-column `IN` cannot express
 *         it, and emitting approximate SQL would silently return the wrong collection
 */
function primaryKeyOf(table: Table): Column {
    const pk = table.primaryKey()
    if (pk.length === 0) {
        throw new Error(`collection slicing requires a primary key, and ${table.tableName} declares none`)
    }
    if (pk.length > 1) {
        throw new Error(
            `collection slicing does not support a composite primary key: ${table.tableName} has ${pk.length} key columns`
        )
    }
    return pk[0]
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
    readonly #fieldReaders = new Map<string, FieldReader<B>>()
    /**
     * How to ask a projection bean whether each field was requested.
     *
     * Exists for the foreign key shortcut: this is how `projectsBeyond` finds out whether the association's projection
     * requests anything beyond the key. Covers every registered field — scalar or relation.
     */
    readonly #fieldPresence = new Map<string, (bean: B) => unknown>()
    /** Translation of this entity's criteria `OrderBy`; `undefined` when the entity did not register one. */
    #ordering: ((table: T, criteria: unknown) => readonly SortField[] | null | undefined) | undefined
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
     * empty list) when it does not recognize it.
     */
    setOrdering(ordering: (table: T, criteria: unknown) => readonly SortField[] | null | undefined): this {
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

    #addScalar<V>(
        fn: string,
        getter: Getter<B, V>,
        setter: Setter<B, V>,
        sentinel: () => V,
        column: ColumnOf<T, unknown>,
        type: JsonFieldEntry['type'],
        read: (value: JsonText) => V | undefined
    ): this {
        this.#fillProjBean.push((bean) => setter(bean, sentinel()))
        this.#fieldPresence.set(fn, getter)
        this.#fieldPrjList.push((fields, _ctx, bean, table) => {
            if (getter(bean) != null) {
                fields.push(jsonFieldEntry(fn, column(table), type))
            }
        })
        this.#fieldReaders.set(fn, (bean, value) => {
            const v = read(value)
            if (v !== undefined) {
                setter(bean, v)
            }
        })
        return this
    }

    /** Long field (BIGINT), as a `number`. */
    addI64(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => 0,
            column,
            'NUMBER',
            (v) => (v instanceof JsonNumber ? v.toNumber() : undefined)
        )
    }

    /** Integer field (INT). */
    addI32(fn: string, getter: Getter<B, number>, setter: Setter<B, number>, column: ColumnOf<T, number>): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => 0,
            column,
            'NUMBER',
            (v) => (v instanceof JsonNumber ? Math.trunc(v.toNumber()) : undefined)
        )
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
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => sentinel,
            column,
            'STRING',
            (v) => {
                const text = textOf(v)
                return text === undefined ? undefined : (parser(text) ?? undefined)
            }
        )
    }

    /** String field (VARCHAR). */
    addStr(fn: string, getter: Getter<B, string>, setter: Setter<B, string>, column: ColumnOf<T, string>): this {
        return this.#addScalar(fn, getter, setter, () => '', column, 'STRING', textOf)
    }

    /** Boolean field. */
    addBit(fn: string, getter: Getter<B, boolean>, setter: Setter<B, boolean>, column: ColumnOf<T, boolean>): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => false,
            column,
            'BOOLEAN',
            (v) => (typeof v === 'boolean' ? v : undefined)
        )
    }

    /** Date-time field with time zone (TIMESTAMPTZ), as a `Date`. */
    addOdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => new Date(DATE_SENTINEL),
            column,
            'DATETIME',
            (v) => (typeof v === 'string' ? parseTimestamp(v) : undefined)
        )
    }

    /**
     * Date-time field without time zone (TIMESTAMP) mapped to a `Date` in the domain, the column read as UTC.
     *
     * Useful when the database stores TIMESTAMP (without TZ) but the domain speaks instants. Reading applies a lenient
     * parse that accepts both full ISO-8601 and the `yyyy-MM-dd HH:mm:ss[.n]` form; writing goes through
     * {@link toUtcLdt}.
     */
    addLdt(fn: string, getter: Getter<B, Date>, setter: Setter<B, Date>, column: ColumnOf<T, Date | string>): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => new Date(DATE_SENTINEL),
            column,
            'DATETIME',
            (v) => (typeof v === 'string' ? parseTimestamp(v) : undefined)
        )
    }

    /** Double field (DOUBLE PRECISION / NUMERIC), as a `number`. */
    addF64(
        fn: string,
        getter: Getter<B, number>,
        setter: Setter<B, number>,
        column: ColumnOf<T, number | string>
    ): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => 0,
            column,
            'NUMBER',
            (v) => (v instanceof JsonNumber ? v.toNumber() : undefined)
        )
    }

    /** Decimal field (DECIMAL / NUMERIC), as its exact text (`'12.50'`). */
    addDec(
        fn: string,
        getter: Getter<B, string>,
        setter: Setter<B, string>,
        column: ColumnOf<T, number | string>
    ): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => '0',
            column,
            'NUMBER',
            (v) => (v instanceof JsonNumber ? v.text : undefined)
        )
    }

    /** Binary field (BYTEA / BLOB). Serialized as Base64 in the JSON. */
    addBin(
        fn: string,
        getter: Getter<B, Uint8Array>,
        setter: Setter<B, Uint8Array>,
        column: ColumnOf<T, Uint8Array>
    ): this {
        return this.#addScalar(
            fn,
            getter,
            setter,
            () => new Uint8Array(0),
            column,
            'BINARY',
            (v) => (typeof v === 'string' ? fromBase64(v) : undefined)
        )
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
            order = (tb) => childQuery.orderingOf(tb, listCriteria)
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
        this.#fieldPrjList.push((fields, ctx, bean, table) => {
            const entry = this.#childCollectionEntry(fn, getter(bean), ctx, table, childQuery, childWhereClause)
            if (entry !== null) {
                fields.push(entry)
            }
        })
        this.#fieldReaders.set(fn, reader)
        return this
    }

    /**
     * Registers a `ChildBean` field (N:1 or 1:1 relation) loaded via subselect.
     *
     * With `key`, declares <b>which column of this table holds the key</b> of the associated entity. With the key
     * declared, a projection that requests nothing beyond it is built from the row itself, and the subselect does not
     * happen — the common case of `newProjection()`, which brings the association only to carry the id. Without the
     * key, or when the projection requests any other field, the relation is resolved through the subselect.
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
        }

        this.#fieldPrjList.push((fields, ctx, bean, table) => {
            const childPrjBean = getter(bean)
            if (childPrjBean == null) {
                return
            }

            // The key is already in this row: if the associated projection requests nothing else, building it here
            // avoids a subselect that would only rediscover the foreign key column.
            if (
                relationKey !== null &&
                !relationKey.isEmpty() &&
                !childQuery.projectsBeyond(childPrjBean, relationKey.names())
            ) {
                fields.push(jsonFieldEntry(fn, ctx.dialect().jsonObject(relationKey.entries(table)), 'RAW_JSON'))
                return
            }

            const cq = new JsonChildQueryBuilder<T, U>(ctx, table)
            const clause: WhereClause<U> = (tbChild, q) => {
                cq.childTableRef = tbChild
                cq.dslRef = q
                childWhereClause(cq)
            }
            fields.push(
                jsonFieldEntry(fn, subquery(childQuery.selectWith(ctx, childPrjBean, clause, false)), 'RAW_JSON')
            )
        })

        this.#fieldReaders.set(fn, (bean, value) => {
            if (
                typeof value === 'object' &&
                value !== null &&
                !Array.isArray(value) &&
                !(value instanceof JsonNumber)
            ) {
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
            fieldPrjList: (fields, ctx, bean, table) => this.#fieldPrjList.forEach((f) => f(fields, ctx, bean, table)),
            reader: (name) => this.#fieldReaders.get(name),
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
    reader(name: string): FieldReader<B> | undefined
    presence(): ReadonlyMap<string, (bean: B) => unknown>
    ordering(): ((table: T, criteria: unknown) => readonly SortField[] | null | undefined) | undefined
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

    select(prjBean: B | null | undefined, whereClause: WhereClause<T>): Select {
        const check = this.#me.projectionCheck()
        if (prjBean != null && check !== undefined) {
            check(prjBean)
        }
        return this.selectWith(new QueryContext(this.#me.dialect()), prjBean, whereClause, false)
    }

    selectWith(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>, isAgg: boolean): Select {
        this.#builder.runLazyInit()
        const name = this.#me.tableName()
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        const projection = this.projection(ctx, tbRoot, prjBean)
        const prjField = isAgg ? ctx.dialect().jsonArrayAgg(projection) : projection
        const query = select(prjField.as(name + '_json')).from(tbRoot)
        whereClause(tbRoot, query)
        return query
    }

    projection(ctx: QueryContext, table: T, prjBean: B | null | undefined): Field<string> {
        this.#builder.runLazyInit()
        const entries: JsonFieldEntry[] = []
        this.#me.fieldPrjList(entries, ctx, prjBean ?? this.newProjectionBean(), table)
        return ctx.dialect().jsonObject(entries)
    }

    hasOrdering(): boolean {
        return this.#me.ordering() !== undefined
    }

    orderingOf(table: T, criteria: unknown): readonly SortField[] {
        const ordering = this.#me.ordering()
        return ordering === undefined ? [] : (ordering(table, criteria) ?? [])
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
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())

        const sort = order != null ? order(tbRoot) : null
        if (sort != null && sort.length > 0 && !dialect.supportsOrderedAggregation()) {
            // Refuses instead of returning the collection out of the requested order: a wrongly ordered result passes
            // for correct, and the error only shows up far from here.
            throw new Error(
                'the dialect cannot order inside the aggregation; order the collection on the application side'
            )
        }

        if ((limit != null || offset != null) && dialect.supportsCorrelatedDerivedTable()) {
            return this.#selectSliced(ctx, prjBean, whereClause, order, limit, offset)
        }

        // The ordering goes INSIDE the aggregation. Wrapping this query in a derived table — where a plain ORDER BY
        // would fit — would put the correlation with the parent row out of reach on some databases.
        const agg = select(dialect.jsonArrayAgg(this.projection(ctx, tbRoot, prjBean), sort).as(name + '_json')).from(
            tbRoot
        )
        whereClause(tbRoot, agg)

        // The slice does not fit in the aggregation. It comes out as an IN over the primary key: a correlated subquery
        // — this one does see the parent — that repeats the same filter, orders and cuts, returning the keys of the
        // rows that stay.
        if (limit != null || offset != null) {
            const tbSlice = this.#me.newTable(name + ctx.nextUniqueInt())
            const keep = select(primaryKeyOf(tbSlice)).from(tbSlice)
            whereClause(tbSlice, keep)
            const sliceSort = order != null ? order(tbSlice) : null
            if (sliceSort != null && sliceSort.length > 0) {
                keep.orderBy(sliceSort)
            }
            if (limit != null) keep.limit(limit)
            if (offset != null) keep.offset(offset)
            agg.where(primaryKeyOf(tbRoot).in(keep))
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
        whereClause: WhereClause<T>,
        order: OrderFunction<T> | null | undefined,
        limit: number | null | undefined,
        offset: number | null | undefined
    ): Select {
        const name = this.#me.tableName()
        const tbSlice = this.#me.newTable(name + ctx.nextUniqueInt())
        const slice = select(...tbSlice.fields()).from(tbSlice)
        whereClause(tbSlice, slice)
        const sliceSort = order != null ? order(tbSlice) : null
        if (sliceSort != null && sliceSort.length > 0) {
            slice.orderBy(sliceSort)
        }
        if (limit != null) slice.limit(limit)
        if (offset != null) slice.offset(offset)

        // The rows that stay, under the alias the projection reads its columns from. The order is said again inside
        // the aggregation: only there is it the order of the array.
        const tbRoot = this.#me.newTable(name + ctx.nextUniqueInt())
        const sort = order != null ? order(tbRoot) : null
        return select(
            ctx
                .dialect()
                .jsonArrayAgg(this.projection(ctx, tbRoot, prjBean), sort)
                .as(name + '_json')
        ).from(slice.asTable(tbRoot.qualifier))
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
        if (typeof json !== 'object' || json === null || Array.isArray(json) || json instanceof JsonNumber) {
            return null
        }
        const bean = this.#me.newBean()
        for (const [name, value] of Object.entries(json)) {
            if (value === null) continue
            this.#me.reader(name)?.(bean, value)
        }
        return bean
    }

    async fetchOne(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B | null> {
        const rows = await this.#fetchJson(prjBean, whereClause)
        return rows.length === 0 ? null : this.parseJson(rows[0])
    }

    async fetch(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B[]> {
        const rows = await this.#fetchJson(prjBean, whereClause)
        return rows.map((json) => this.parseJson(json))
    }

    fetchToList(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B[]> {
        return this.fetch(prjBean, whereClause)
    }

    async #fetchJson(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<string[]> {
        const query = this.select(prjBean, whereClause)
        const rows = await query.fetch(this.#me.executor())
        const column = this.#me.tableName() + '_json'
        const out: string[] = []
        for (const row of rows) {
            const value = row[column]
            if (value != null) {
                out.push(typeof value === 'string' ? value : JSON.stringify(value))
            }
        }
        return out
    }

    async fetchCount(whereClause: WhereClause<T>): Promise<number> {
        const ctx = new QueryContext(this.#me.dialect())
        const root = this.#me.newTable(ctx.alias(this.#me.tableName()))
        const query = selectCount().from(root)
        whereClause(root, query)
        return fetchCount(this.#me.executor(), query)
    }
}
