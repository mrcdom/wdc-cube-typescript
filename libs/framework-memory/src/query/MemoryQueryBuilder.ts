/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { criteriaOf, hasCriteria, hasSlice, ProjectionValues } from 'wdc-framework-domain'
import type { Criterion } from 'wdc-framework-domain'

import { cloneValue, jsonCopy } from '../util/values.js'
import { MemoryCriterionTranslator, type RowCondition, type ValueConverter } from './MemoryCriterionTranslator.js'
import { MemoryOrder, type SortKey } from './MemoryOrder.js'
import { MemoryQuery } from './MemoryQuery.js'
import { MemoryQueryContext, resolveSource } from './MemoryQueryContext.js'
import { MemoryRelationKey, type RowColumn } from './MemoryRelationKey.js'
import type { ValueKindName } from './ValueKind.js'

export { type RowColumn } from './MemoryRelationKey.js'

/** Reads a field of a bean (a projection bean, to know whether the field is projected). */
export type BeanGetter<B, V> = (bean: B) => V | null | undefined
/** Writes a field of a bean. */
export type BeanSetter<B, V> = (bean: B, value: V) => void

/** Where a query reads its rows from: a {@link MemoryTable}, or anything that lists rows. */
export interface RowSource<Row> {
    rows(): Iterable<Readonly<Row>>
    /** An index on a value (optional): makes a join by key a lookup instead of a scan. */
    index?<V>(valueOf: (row: Row) => V | null | undefined): { get(value: V | null | undefined): Readonly<Row>[] }
    /**
     * The row of a primary key (optional): an `EQ`/`IN` on the key criterion
     * ({@link MemoryQueryBuilder.addKeyCriterion}) looks the rows up instead of scanning.
     */
    get?(key: never): Readonly<Row> | undefined
}

/**
 * The rows of a query: a fixed source (a {@link MemoryTable}), or a function of the query's context that gives the
 * source of the running query (the table of the request's database: `(ctx) => ctx.ambient.db.customers`).
 */
export type SourceOf<Row> = RowSource<Row> | ((ctx: MemoryQueryContext) => RowSource<Row>)

/**
 * How a child row relates to its parent row — the in-memory `childWhereClause`:
 *
 * - a predicate `(parent, child) => boolean`, the general form; or
 * - `{ parent, child }`, an equality of a parent value with a child value (`child.purchaseId = parent.id`), which uses
 *   an index of the child table when its source has one.
 */
export type MemoryJoin<P, R> =
    | ((parent: Readonly<P>, child: Readonly<R>) => boolean)
    | { readonly parent: (row: Readonly<P>) => unknown; readonly child: (row: Readonly<R>) => unknown }

/**
 * How a row of the criteria's entity is tested by one criterion: a condition, or `null` when the field is not set.
 * Receives the query's context.
 */
export type CriterionCondition<Row> = (
    criterion: Criterion<unknown, unknown>,
    ctx: MemoryQueryContext
) => RowCondition<Row> | null

/** The ordering of a query: the sort keys for the criteria (`null`/empty for table order), in the query's context. */
export type MemoryOrdering<Row> = (
    criteria: unknown,
    ctx: MemoryQueryContext
) => readonly SortKey<Row>[] | null | undefined

/**
 * A field holding the list of the values of one column of a child table ({@link MemoryQueryBuilder.addValueListField})
 * — the counterpart of the SQL `ValueListSpec`, with the same names.
 */
export interface MemoryValueListSpec<Row, CR extends object, V> {
    /** The child rows (a table, or a function of the context giving it). */
    readonly table: SourceOf<CR>
    /** The column (or expression) of the child whose values make the list. */
    readonly value: RowColumn<NoInfer<CR>, V>
    /** The kind of the values, as on the SQL side (`'i64'`, `'str'`…); memory keeps the stored values as they are. */
    readonly kind?: ValueKindName
    /** The correlation with the parent row (the SQL `cq.where(child.PARENT_ID.eq(parent.ID))`). */
    readonly where: MemoryJoin<Row, NoInfer<CR>>
    /**
     * The order of the values: a column, ascending (the position: `(r) => r.pos`), or sort keys
     * (`MemoryOrder.desc(…)`); none keeps the table's order.
     */
    readonly orderBy?: RowColumn<NoInfer<CR>, unknown> | SortKey<NoInfer<CR>> | readonly SortKey<NoInfer<CR>>[]
}

/** @internal A registered field: how it is projected, filled into a projection, set by name, and filtered. */
export interface FieldEntry<Bean, Row> {
    readonly name: string
    presence(projection: Bean): unknown
    project(bean: Bean, row: Readonly<Row>, projection: Bean): void
    fill?(bean: Bean): void
    assign?(bean: Bean, value: unknown): void
    /** The column of a scalar field, in the running context — for the aggregates. */
    readonly column?: (row: Readonly<Row>) => unknown
    /** Whether the scalar field is a decimal (`addDec`, exact text): a sum over it is exact text too. */
    readonly decimal?: boolean
    /** What the field's projection requires of the row (a related row matching the relation's criteria). */
    filter?(projection: Bean): RowCondition<Row> | null
}

/** @internal The key criterion: an `EQ`/`IN` on it looks the rows up by key. */
export interface KeyCriterion {
    readonly name: string
    readonly converter?: ValueConverter<unknown, unknown>
}

const PV = ProjectionValues.INSTANCE

/** A column read in the running query's context. */
function bound<Row, V>(column: RowColumn<Row, V>): (row: Readonly<Row>) => V | null | undefined {
    return (row) => column(row, MemoryQueryContext.running())
}

function firstOf<E>(collection: Iterable<E> | null | undefined): E | undefined {
    if (collection == null) return undefined
    const it = collection[Symbol.iterator]().next()
    return it.done ? undefined : it.value
}

/**
 * Declarative query over a {@link MemoryTable}, with projection — the in-memory counterpart of the SQL
 * `JsonQueryBuilder`, with the same declarations, so that a repository's mapping reads alike on both backends.
 *
 * - **Fields**: `addI64/addI32/addF64/addDec/addStr/addBit/addEnm/addOdt/addLdt/addDate/addBin(name, get, set, column)`
 *   — `get` tells whether a projection asks for the field, `set` writes it into the result, `column` reads it from the
 *   row. A projected field whose column is `null` stays unset (`undefined`), as the JSON reader of the SQL side does.
 *   {@link MemoryQueryBuilder.addJson} holds a JSON document; {@link MemoryQueryBuilder.addValueListField} a list of
 *   values read from a child table.
 * - **Relations**: {@link MemoryQueryBuilder.addBeanField} (1:1, with an optional {@link MemoryRelationKey} and the
 *   criteria a filtered projection carries — `ProjectionValues.filtered`), {@link MemoryQueryBuilder.addBeanListField}
 *   and {@link MemoryQueryBuilder.addBeanSetField} (1:N, with the criteria, ordering and slice the projected collection
 *   carries). {@link MemoryQueryBuilder.lazy} defers them, for mappings that refer to each other.
 * - **Criteria**: each criterion **name** is mapped to a column ({@link MemoryQueryBuilder.addCriterion}; the key's
 *   with {@link MemoryQueryBuilder.addKeyCriterion}), to several ({@link MemoryQueryBuilder.addCriterionAny}) or to a
 *   condition of its own ({@link MemoryQueryBuilder.addCriterionCondition}). A set criterion with no mapping is
 *   refused, never ignored. The `anyOf()` groups are translated with the same mapping.
 * - **Ordering** ({@link MemoryQueryBuilder.setOrdering}) and the **projection check**
 *   ({@link MemoryQueryBuilder.setProjectionCheck}), as on the SQL side.
 * - **Context**: every column getter, row source, criterion condition and ordering receives the query's
 *   {@link MemoryQueryContext} as its last argument (`ctx`), whose `ambient` holds the values the query was asked
 *   with (`fetch(criteria, projection, { ambient })`, the `QueryAmbient` of `wdc-framework-domain`) — so a static
 *   mapping reaches the request's database, language or reference day without a global scope.
 *
 * ```ts
 * const QUERY = new MemoryQueryBuilder<User, UserRow>()
 *     .setTable(db.users)
 *     .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
 *     .addI64('id', (u) => u.id, (u, v) => (u.id = v), (r) => r.id)
 *     .addStr('name', (u) => u.name, (u, v) => (u.name = v), (r) => r.name)
 *     .addKeyCriterion('userId', (r) => r.id)
 *     .addCriterion('name', (r) => r.name)
 *     .build()
 * ```
 *
 * @typeParam Bean - domain bean
 * @typeParam Row - stored row
 */
export class MemoryQueryBuilder<Bean extends object, Row extends object> {
    /** @internal */ beanFactory: () => Bean = () => ({}) as Bean
    /** @internal */ source: SourceOf<Row> | null = null
    /** @internal */ ordering: MemoryOrdering<Row> | null = null
    /** @internal */ projectionCheck: ((projection: Bean) => void) | null = null
    /** @internal */ readonly fields = new Map<string, FieldEntry<Bean, Row>>()
    /** @internal */ readonly criterions = new Map<string, CriterionCondition<Row>>()
    /** @internal */ keyCriterion: KeyCriterion | null = null
    /** @internal */ readonly lazyInits: ((builder: this) => void)[] = []
    /** @internal */ initialized = false

    // :: Configuration

    /** The bean factory; defaults to a plain object. */
    setBeanFactory(factory: () => Bean): this {
        this.beanFactory = factory
        return this
    }

    /**
     * Where the rows come from — the table, or a function of the query's context giving it (the table of the request's
     * database: `(ctx) => ctx.ambient.db.customers`).
     */
    setTable(source: SourceOf<Row>): this {
        this.source = source
        return this
    }

    /**
     * How this entity's criteria ordering becomes sort keys. Receives the criteria as `unknown` because a child
     * collection carries the criteria of its own entity; return `[]`/`null` for one it does not recognize (and, as
     * the SQL repositories do, order by the key when none is asked for: a slice of rows in no order is no page).
     */
    setOrdering(ordering: MemoryOrdering<Row>): this {
        this.ordering = ordering
        return this
    }

    /**
     * What a query that starts from this mapping must not be asked for: receives the projection before the query
     * runs and throws (`InvalidRequestException`) to refuse it. Reached as a relation of another mapping, the query
     * follows that one's check.
     */
    setProjectionCheck(check: (projection: Bean) => void): this {
        this.projectionCheck = check
        return this
    }

    /** Defers registrations (typically relations) to the first use of the query. */
    lazy(init: (builder: this) => void): this {
        this.lazyInits.push(init)
        return this
    }

    // :: Criteria

    /** The criterion `name` compares `column`; `converter` turns the criterion's value into the column's type. */
    addCriterion<V, A = V>(name: string, column: RowColumn<Row, V>, converter?: ValueConverter<A, V>): this {
        const read = bound(column)
        this.criterions.set(name, (criterion) =>
            MemoryCriterionTranslator.translate(read, criterion as Criterion<unknown, A>, converter)
        )
        return this
    }

    /**
     * The criterion `name` compares the table's **primary key** (`column` must read the key the table is keyed by): as
     * {@link MemoryQueryBuilder.addCriterion}, and an `EQ` or `IN` on it looks the rows up by key
     * (`RowSource.get`) instead of scanning the table — when the query has an ordering (without one, the rows keep
     * the table's order, which only a scan gives).
     */
    addKeyCriterion<V, A = V>(name: string, column: RowColumn<Row, V>, converter?: ValueConverter<A, V>): this {
        this.addCriterion(name, column, converter)
        this.keyCriterion = { name, converter: converter as ValueConverter<unknown, unknown> | undefined }
        return this
    }

    /** The criterion `name` matches when any of `columns` satisfies it (a term searched in several columns). */
    addCriterionAny<V>(name: string, columns: readonly RowColumn<Row, V>[]): this {
        const read = columns.map((c) => bound(c))
        this.criterions.set(name, (criterion) =>
            MemoryCriterionTranslator.translateAny(read, criterion as Criterion<unknown, V>)
        )
        return this
    }

    /**
     * The criterion `name` becomes the condition `condition` builds — for a field that is not a column of this row
     * (the purchases that hold an item of a product). Use {@link MemoryCriterionTranslator} inside it.
     */
    addCriterionCondition(name: string, condition: CriterionCondition<Row>): this {
        this.criterions.set(name, condition)
        return this
    }

    // :: Scalar fields

    #addScalar<V>(
        name: string,
        get: BeanGetter<Bean, V>,
        set: BeanSetter<Bean, V>,
        column: RowColumn<Row, V>,
        sentinel: V,
        copy: (value: V) => V,
        decimal = false
    ): this {
        const read = bound(column)
        this.fields.set(name, {
            name,
            presence: get,
            column: read,
            decimal,
            project(bean, row, projection) {
                if (get(projection) != null) {
                    const value = read(row)
                    if (value != null) set(bean, copy(value))
                }
            },
            fill(bean) {
                set(bean, cloneValue(sentinel))
            },
            assign(bean, value) {
                set(bean, copy(value as V))
            }
        })
        return this
    }

    /** A field of any kind; `sentinel` is what {@link MemoryQuery.newProjectionBean} puts in it. */
    addField<V>(
        name: string,
        get: BeanGetter<Bean, V>,
        set: BeanSetter<Bean, V>,
        column: RowColumn<Row, V>,
        sentinel: V
    ): this {
        return this.#addScalar(name, get, set, column, sentinel, cloneValue)
    }

    /**
     * A JSON document (a `jsonb` column): the value read is a deep copy, normalized as SQL gives a `jsonb` back
     * (`jsonCopy`: dates become ISO text, `undefined` properties disappear) — a caller that changes it changes nothing
     * stored. Write it with `jsonCopy(value)` too, so what is stored is what SQL would store. `sentinel` (default
     * `{}`) is what {@link MemoryQuery.newProjectionBean} puts in it.
     */
    addJson<V>(
        name: string,
        get: BeanGetter<Bean, V>,
        set: BeanSetter<Bean, V>,
        column: RowColumn<Row, V>,
        sentinel: V = {} as V
    ): this {
        return this.#addScalar(name, get, set, column, sentinel, jsonCopy)
    }

    /** 64-bit integer (as a JavaScript number). */
    addI64(name: string, get: BeanGetter<Bean, number>, set: BeanSetter<Bean, number>, column: RowColumn<Row, number>) {
        return this.addField(name, get, set, column, PV.i64)
    }
    /** 32-bit integer. */
    addI32(name: string, get: BeanGetter<Bean, number>, set: BeanSetter<Bean, number>, column: RowColumn<Row, number>) {
        return this.addField(name, get, set, column, PV.i32)
    }
    /** Floating point. */
    addF64(name: string, get: BeanGetter<Bean, number>, set: BeanSetter<Bean, number>, column: RowColumn<Row, number>) {
        return this.addField(name, get, set, column, PV.f64)
    }
    /** Decimal, as exact text (`'12.50'`). */
    addDec(name: string, get: BeanGetter<Bean, string>, set: BeanSetter<Bean, string>, column: RowColumn<Row, string>) {
        return this.#addScalar(name, get, set, column, PV.bDec, cloneValue, true)
    }
    /** Text. */
    addStr(name: string, get: BeanGetter<Bean, string>, set: BeanSetter<Bean, string>, column: RowColumn<Row, string>) {
        return this.addField(name, get, set, column, PV.str)
    }
    /** Boolean. */
    addBit(
        name: string,
        get: BeanGetter<Bean, boolean>,
        set: BeanSetter<Bean, boolean>,
        column: RowColumn<Row, boolean>
    ) {
        return this.addField(name, get, set, column, PV.bool)
    }
    /** Enumeration stored as its name; `sentinel` is any of its values. */
    addEnm<E extends string>(
        name: string,
        get: BeanGetter<Bean, E>,
        set: BeanSetter<Bean, E>,
        column: RowColumn<Row, E>,
        sentinel: E
    ) {
        return this.addField(name, get, set, column, sentinel)
    }
    /** Instant with offset (`TIMESTAMPTZ`), as a `Date`. */
    addOdt(name: string, get: BeanGetter<Bean, Date>, set: BeanSetter<Bean, Date>, column: RowColumn<Row, Date>) {
        return this.addField(name, get, set, column, PV.offsetDateTime)
    }
    /** Timestamp without zone read as UTC (`TIMESTAMP`), as a `Date` — in memory the same as {@link addOdt}. */
    addLdt(name: string, get: BeanGetter<Bean, Date>, set: BeanSetter<Bean, Date>, column: RowColumn<Row, Date>) {
        return this.addField(name, get, set, column, PV.offsetDateTime)
    }
    /** Date without time, as ISO `YYYY-MM-DD` text. */
    addDate(
        name: string,
        get: BeanGetter<Bean, string>,
        set: BeanSetter<Bean, string>,
        column: RowColumn<Row, string>
    ) {
        return this.addField(name, get, set, column, PV.localDate)
    }
    /** Bytes. */
    addBin(
        name: string,
        get: BeanGetter<Bean, Uint8Array>,
        set: BeanSetter<Bean, Uint8Array>,
        column: RowColumn<Row, Uint8Array>
    ) {
        return this.addField(name, get, set, column, PV.bin)
    }

    /**
     * A list of **values** read from a child table — the counterpart of the SQL `json_agg(column ORDER BY …)`: the
     * `value` of each child row that `where` relates to this row, in the order of `orderBy` (table order without it).
     * A null value is left out of the list, as SQL leaves it; no child row gives `[]`. Projected when the projection
     * holds a non-empty iterable (`[PV.i64]`); not in {@link MemoryQuery.newProjectionBean} (as the collections).
     *
     * ```ts
     * qb.addValueListField('productIds', (b) => b.productIds, (b, v) => (b.productIds = v), {
     *     table: items,
     *     value: (r) => r.productId,
     *     kind: 'i64',
     *     where: { parent: (r) => r.id, child: (r) => r.purchaseId },
     *     orderBy: (r) => r.pos
     * })
     * ```
     */
    addValueListField<V, CR extends object>(
        name: string,
        get: BeanGetter<Bean, Iterable<V>>,
        set: BeanSetter<Bean, V[]>,
        spec: MemoryValueListSpec<Row, CR, V>
    ): this {
        const related = relate(() => resolveSource(spec.table), spec.where)
        const read = bound(spec.value)
        const order = spec.orderBy
        const sortKeys: readonly SortKey<CR>[] =
            order == null
                ? []
                : typeof order === 'function'
                  ? [MemoryOrder.asc(bound(order))]
                  : Array.isArray(order)
                    ? (order as readonly SortKey<CR>[])
                    : [order as SortKey<CR>]
        const comparator = sortKeys.length > 0 ? MemoryOrder.comparator(sortKeys) : null
        this.fields.set(name, {
            name,
            presence(projection) {
                const list = get(projection)
                return list != null && firstOf(list) !== undefined ? list : null
            },
            project(bean, row, projection) {
                const list = get(projection)
                if (list == null || firstOf(list) === undefined) return
                const rows = related(row)
                if (comparator) rows.sort(comparator)
                const values: V[] = []
                for (const r of rows) {
                    const v = read(r)
                    if (v != null) values.push(cloneValue(v))
                }
                set(bean, values)
            }
        })
        return this
    }

    // :: Relations

    /**
     * A 1:1 relation: the child bean of the first child row that `join` relates to this row (none, the field stays
     * unset).
     *
     * - **Criteria.** A projection marked with `ProjectionValues.filtered(bean, criteria)` (`criteriaOf`) carries the
     *   related entity's criteria: the query then returns only the rows whose related row matches them (with the
     *   child query's conditions — the SQL `EXISTS`), and the child bean is that row's. A filtered relation in the
     *   child's own projection filters the child rows the same way.
     *
     * @param key - declares which columns of this row hold the child's key. A projection of the child that asks for
     *        nothing beyond them (and carries no criteria) is built from this row, without the lookup. A row with a
     *        null key column (any of them, as a composite foreign key with a null column is not enforced) has no child
     *        bean (the field stays unset). A key that points to no row (a loose
     *        reference) still gives the child bean with its key.
     */
    addBeanField<CB extends object, CR extends object>(
        name: string,
        get: BeanGetter<Bean, CB>,
        set: BeanSetter<Bean, CB>,
        childQuery: MemoryQuery<CB, CR>,
        join: MemoryJoin<Row, CR>,
        key?: (key: MemoryRelationKey<Row>) => void
    ): this {
        let keyEntries: { name: string; read: (row: Readonly<Row>) => unknown }[] = []
        if (key) {
            const relationKey = new MemoryRelationKey<Row>()
            key(relationKey)
            keyEntries = relationKey.entries.map((e) => ({ name: e.name, read: bound(e.column) }))
        }
        const keyNames = keyEntries.map((e) => e.name)
        const related = relate(() => childQuery.source(), join)
        const entry: FieldEntry<Bean, Row> = {
            name,
            presence: get,
            project(bean, row, projection) {
                const childProjection = get(projection)
                if (childProjection == null) return
                const criteria = criteriaOf(childProjection)
                let keyValues: unknown[] | null = null
                if (keyEntries.length > 0) {
                    keyValues = keyEntries.map((e) => e.read(row))
                    if (keyValues.some((v) => v == null)) return
                    if (criteria === undefined && !childQuery.projectsBeyond(childProjection, keyNames)) {
                        set(bean, keyBean(keyValues))
                        return
                    }
                }
                const accept = acceptOf(childProjection)
                const childRow = related(row).find((r) => accept == null || accept(r))
                if (childRow !== undefined) {
                    set(bean, childQuery.project(childRow, childProjection))
                } else if (keyValues != null && criteria === undefined) {
                    set(bean, keyBean(keyValues))
                }
            },
            filter(projection) {
                const childProjection = get(projection)
                if (childProjection == null || criteriaOf(childProjection) === undefined) return null
                const accept = acceptOf(childProjection)
                return (row) => related(row).some((r) => accept == null || accept(r))
            }
        }
        /** What a related row must satisfy for the child projection: its criteria and its own filtered relations. */
        const acceptOf = (childProjection: CB): RowCondition<CR> | null =>
            MemoryQueryContext.memo(entry, childProjection, () => {
                const criteria = criteriaOf(childProjection)
                return MemoryCriterionTranslator.and([
                    criteria === undefined ? null : childQuery.condition(criteria),
                    childQuery.projectionCondition(childProjection)
                ])
            })
        const keyBean = (values: readonly unknown[]): CB => {
            const child = childQuery.newBean()
            keyEntries.forEach((e, i) => {
                if (values[i] != null) childQuery.assign(child, e.name, values[i])
            })
            return child
        }
        this.fields.set(name, entry)
        return this
    }

    /**
     * A 1:N relation as an array: the child rows `join` relates to this row, filtered by the criteria the projected
     * collection carries (`ProjectionList.criteria`), ordered by the child mapping's ordering for that criteria, and
     * cut by the collection's slice (`limit`/`offset`). An empty projected collection asks for nothing.
     */
    addBeanListField<CB extends object, CR extends object>(
        name: string,
        get: BeanGetter<Bean, Iterable<CB>>,
        set: BeanSetter<Bean, CB[]>,
        childQuery: MemoryQuery<CB, CR>,
        join: MemoryJoin<Row, CR>
    ): this {
        return this.#addCollection(name, get, (bean, items) => set(bean, items), childQuery, join)
    }

    /** A 1:N relation as a `Set` — see {@link MemoryQueryBuilder.addBeanListField}. */
    addBeanSetField<CB extends object, CR extends object>(
        name: string,
        get: BeanGetter<Bean, Iterable<CB>>,
        set: BeanSetter<Bean, Set<CB>>,
        childQuery: MemoryQuery<CB, CR>,
        join: MemoryJoin<Row, CR>
    ): this {
        return this.#addCollection(name, get, (bean, items) => set(bean, new Set(items)), childQuery, join)
    }

    #addCollection<CB extends object, CR extends object>(
        name: string,
        get: BeanGetter<Bean, Iterable<CB>>,
        set: (bean: Bean, items: CB[]) => void,
        childQuery: MemoryQuery<CB, CR>,
        join: MemoryJoin<Row, CR>
    ): this {
        const related = relate(() => childQuery.source(), join)
        const entry: FieldEntry<Bean, Row> = {
            name,
            presence(projection) {
                const collection = get(projection)
                return collection != null && firstOf(collection) !== undefined ? collection : null
            },
            project(bean, row, projection) {
                const collection = get(projection)
                const childProjection = firstOf(collection)
                if (collection == null || childProjection == null) return
                const criteria = hasCriteria(collection) ? collection.criteria : null
                const { condition, comparator } = MemoryQueryContext.memo(entry, collection, () => ({
                    condition: MemoryCriterionTranslator.and([
                        childQuery.condition(criteria),
                        childQuery.projectionCondition(childProjection)
                    ]),
                    comparator: childQuery.hasOrdering()
                        ? MemoryOrder.comparator(childQuery.orderingOf(criteria))
                        : null
                }))
                let rows = related(row)
                if (condition) rows = rows.filter(condition)
                if (comparator) rows.sort(comparator)
                if (hasSlice(collection)) {
                    const offset = collection.offset ?? 0
                    rows = rows.slice(offset, collection.limit == null ? undefined : offset + collection.limit)
                }
                set(
                    bean,
                    rows.map((r) => childQuery.project(r, childProjection))
                )
            }
        }
        this.fields.set(name, entry)
        return this
    }

    // :: Build

    /** The query, ready to run. The builder must not be changed afterwards. */
    build(): MemoryQuery<Bean, Row> {
        return new MemoryQuery(this)
    }
}

/** The child rows related to a parent row, as a fresh array (an index per source, when the source has one). */
function relate<P, CR>(
    sourceOf: () => RowSource<CR>,
    join: MemoryJoin<P, CR>
): (parent: Readonly<P>) => Readonly<CR>[] {
    if (typeof join === 'function') {
        return (parent) => {
            const out: Readonly<CR>[] = []
            for (const child of sourceOf().rows()) {
                if (join(parent, child)) out.push(child)
            }
            return out
        }
    }
    const indexes = new WeakMap<RowSource<CR>, { get(value: unknown): Readonly<CR>[] } | null>()
    return (parent) => {
        const value = join.parent(parent)
        if (value == null) return []
        const source = sourceOf()
        let index = indexes.get(source)
        if (index === undefined) {
            index = source.index ? source.index((row: CR) => join.child(row)) : null
            indexes.set(source, index)
        }
        if (index) return [...index.get(value)]
        const out: Readonly<CR>[] = []
        for (const child of source.rows()) {
            const v = join.child(child)
            if (v != null && v === value) out.push(child)
        }
        return out
    }
}
