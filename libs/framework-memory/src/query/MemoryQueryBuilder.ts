/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { hasCriteria, hasSlice, ProjectionValues, RowCap } from 'wdc-framework-domain'
import type { Criteria, Criterion } from 'wdc-framework-domain'

import { cloneValue } from '../util/values.js'
import { MemoryCriterionTranslator, type RowCondition, type ValueConverter } from './MemoryCriterionTranslator.js'
import { MemoryOrder, type SortKey } from './MemoryOrder.js'

/** Reads a field of a bean (a projection bean, to know whether the field is projected). */
export type BeanGetter<B, V> = (bean: B) => V | null | undefined
/** Writes a field of a bean. */
export type BeanSetter<B, V> = (bean: B, value: V) => void
/** Reads a column of a stored row — the in-memory "column" of the SQL mapping. */
export type RowColumn<Row, V> = (row: Readonly<Row>) => V | null | undefined

/** Where a query reads its rows from: a {@link MemoryTable}, or anything that lists rows. */
export interface RowSource<Row> {
    rows(): Iterable<Readonly<Row>>
    /** An index on a value (optional): makes a join by key a lookup instead of a scan. */
    index?<V>(valueOf: (row: Row) => V | null | undefined): { get(value: V | null | undefined): Readonly<Row>[] }
}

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

/** How a row of the criteria's entity is tested by one criterion: a condition, or `null` when the field is not set. */
export type CriterionCondition<Row> = (criterion: Criterion<unknown, unknown>) => RowCondition<Row> | null

/** The ordering of a query: the sort keys for the criteria (`null`/empty for table order). */
export type MemoryOrdering<Row> = (criteria: unknown) => readonly SortKey<Row>[] | null | undefined

/**
 * The key of an associated entity that the parent row already holds (its foreign key column) — the in-memory
 * `RelationKey`. When the association's projection asks for nothing beyond these fields, the child bean is built from
 * the parent row, without looking the child up. The names are the **child's** field names.
 */
export class MemoryRelationKey<Row> {
    readonly #entries: { name: string; column: RowColumn<Row, unknown> }[] = []

    /** @internal Created by {@link MemoryQueryBuilder.addBeanField}. */
    constructor() {
        // Only the builder instantiates it.
    }

    /** The child field `name` is the value of `column` in this row. */
    add(name: string, column: RowColumn<Row, unknown>): this {
        this.#entries.push({ name, column })
        return this
    }
    /** Same as {@link MemoryRelationKey.add}, named as the field kind (as the SQL `RelationKey`). */
    addI64(name: string, column: RowColumn<Row, number>): this {
        return this.add(name, column)
    }
    addI32(name: string, column: RowColumn<Row, number>): this {
        return this.add(name, column)
    }
    addStr(name: string, column: RowColumn<Row, string>): this {
        return this.add(name, column)
    }

    /** @internal */
    get names(): readonly string[] {
        return this.#entries.map((e) => e.name)
    }
    /** @internal */
    get entries(): readonly { name: string; column: RowColumn<Row, unknown> }[] {
        return this.#entries
    }
}

/** A registered field: how it is projected, filled into a projection, and set by name. */
interface FieldEntry<Bean, Row> {
    readonly name: string
    presence(projection: Bean): unknown
    project(bean: Bean, row: Readonly<Row>, projection: Bean): void
    fill?(bean: Bean): void
    assign?(bean: Bean, value: unknown): void
}

const PV = ProjectionValues.INSTANCE

/** `true` when `criteria` looks like a `Criteria` (has `criterions()`). */
function isCriteria(criteria: unknown): criteria is Criteria {
    return (
        typeof criteria === 'object' &&
        criteria !== null &&
        typeof (criteria as { criterions?: unknown }).criterions === 'function'
    )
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
 * - **Relations**: {@link MemoryQueryBuilder.addBeanField} (1:1, with an optional {@link MemoryRelationKey} shortcut),
 *   {@link MemoryQueryBuilder.addBeanListField} and {@link MemoryQueryBuilder.addBeanSetField} (1:N, with the
 *   criteria, ordering and slice the projected collection carries). {@link MemoryQueryBuilder.lazy} defers them,
 *   for mappings that refer to each other.
 * - **Criteria**: each criterion **name** is mapped to a column ({@link MemoryQueryBuilder.addCriterion}), to several
 *   ({@link MemoryQueryBuilder.addCriterionAny}) or to a condition of its own
 *   ({@link MemoryQueryBuilder.addCriterionCondition}). A set criterion with no mapping is refused, never ignored.
 *   The `anyOf()` groups are translated with the same mapping.
 * - **Ordering** ({@link MemoryQueryBuilder.setOrdering}) and the **projection check**
 *   ({@link MemoryQueryBuilder.setProjectionCheck}), as on the SQL side.
 *
 * ```ts
 * const QUERY = new MemoryQueryBuilder<User, UserRow>()
 *     .setTable(db.users)
 *     .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
 *     .addI64('id', (u) => u.id, (u, v) => (u.id = v), (r) => r.id)
 *     .addStr('name', (u) => u.name, (u, v) => (u.name = v), (r) => r.name)
 *     .addCriterion('userId', (r) => r.id)
 *     .addCriterion('name', (r) => r.name)
 *     .build()
 * ```
 *
 * @typeParam Bean - domain bean
 * @typeParam Row - stored row
 */
export class MemoryQueryBuilder<Bean extends object, Row extends object> {
    /** @internal */ beanFactory: () => Bean = () => ({}) as Bean
    /** @internal */ source: RowSource<Row> | null = null
    /** @internal */ ordering: MemoryOrdering<Row> | null = null
    /** @internal */ projectionCheck: ((projection: Bean) => void) | null = null
    /** @internal */ readonly fields = new Map<string, FieldEntry<Bean, Row>>()
    /** @internal */ readonly criterions = new Map<string, CriterionCondition<Row>>()
    /** @internal */ readonly lazyInits: ((builder: this) => void)[] = []

    // :: Configuration

    /** The bean factory; defaults to a plain object. */
    setBeanFactory(factory: () => Bean): this {
        this.beanFactory = factory
        return this
    }

    /** Where the rows come from — the table. */
    setTable(source: RowSource<Row>): this {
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
        this.criterions.set(name, (criterion) =>
            MemoryCriterionTranslator.translate(column, criterion as Criterion<unknown, A>, converter)
        )
        return this
    }

    /** The criterion `name` matches when any of `columns` satisfies it (a term searched in several columns). */
    addCriterionAny<V>(name: string, columns: readonly RowColumn<Row, V>[]): this {
        this.criterions.set(name, (criterion) =>
            MemoryCriterionTranslator.translateAny(columns, criterion as Criterion<unknown, V>)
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

    /** A field of any kind; `sentinel` is what {@link MemoryQuery.newProjectionBean} puts in it. */
    addField<V>(
        name: string,
        get: BeanGetter<Bean, V>,
        set: BeanSetter<Bean, V>,
        column: RowColumn<Row, V>,
        sentinel: V
    ): this {
        this.fields.set(name, {
            name,
            presence: get,
            project(bean, row, projection) {
                if (get(projection) != null) {
                    const value = column(row)
                    if (value != null) set(bean, cloneValue(value))
                }
            },
            fill(bean) {
                set(bean, cloneValue(sentinel))
            },
            assign(bean, value) {
                set(bean, cloneValue(value as V))
            }
        })
        return this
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
        return this.addField(name, get, set, column, PV.bDec)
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

    // :: Relations

    /**
     * A 1:1 relation: the child bean of the first child row that `join` relates to this row (none, the field stays
     * unset).
     *
     * @param key - declares which columns of this row hold the child's key: a projection of the child that asks for
     *        nothing beyond them is built from this row, without the lookup. As on the SQL side, the child bean is then
     *        built even when the foreign key is null (with the key unset).
     */
    addBeanField<CB extends object, CR extends object>(
        name: string,
        get: BeanGetter<Bean, CB>,
        set: BeanSetter<Bean, CB>,
        childQuery: MemoryQuery<CB, CR>,
        join: MemoryJoin<Row, CR>,
        key?: (key: MemoryRelationKey<Row>) => void
    ): this {
        let relationKey: MemoryRelationKey<Row> | null = null
        if (key) {
            relationKey = new MemoryRelationKey<Row>()
            key(relationKey)
        }
        const related = relate(childQuery, join)
        this.fields.set(name, {
            name,
            presence: get,
            project(bean, row, projection) {
                const childProjection = get(projection)
                if (childProjection == null) return
                if (
                    relationKey != null &&
                    relationKey.entries.length > 0 &&
                    !childQuery.projectsBeyond(childProjection, relationKey.names)
                ) {
                    const child = childQuery.newBean()
                    for (const entry of relationKey.entries) {
                        const value = entry.column(row)
                        if (value != null) childQuery.assign(child, entry.name, value)
                    }
                    set(bean, child)
                    return
                }
                const childRow = related(row).find(() => true)
                if (childRow !== undefined) {
                    set(bean, childQuery.project(childRow, childProjection))
                }
            }
        })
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
        const related = relate(childQuery, join)
        this.fields.set(name, {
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
                const condition = childQuery.condition(criteria)
                let rows = related(row)
                if (condition) rows = rows.filter(condition)
                if (childQuery.hasOrdering()) {
                    rows.sort(MemoryOrder.comparator(childQuery.orderingOf(criteria)))
                }
                if (hasSlice(collection)) {
                    const offset = collection.offset ?? 0
                    rows = rows.slice(offset, collection.limit == null ? undefined : offset + collection.limit)
                }
                set(
                    bean,
                    rows.map((r) => childQuery.project(r, childProjection))
                )
            }
        })
        return this
    }

    // :: Build

    /** The query, ready to run. The builder must not be changed afterwards. */
    build(): MemoryQuery<Bean, Row> {
        return new MemoryQuery(this)
    }
}

/** The child rows related to a parent row, as a fresh array. */
function relate<P, CB extends object, CR extends object>(
    childQuery: MemoryQuery<CB, CR>,
    join: MemoryJoin<P, CR>
): (parent: Readonly<P>) => Readonly<CR>[] {
    if (typeof join === 'function') {
        return (parent) => {
            const out: Readonly<CR>[] = []
            for (const child of childQuery.source().rows()) {
                if (join(parent, child)) out.push(child)
            }
            return out
        }
    }
    let index: { get(value: unknown): Readonly<CR>[] } | null | undefined
    return (parent) => {
        const value = join.parent(parent)
        if (value == null) return []
        if (index === undefined) {
            const source = childQuery.source()
            index = source.index ? source.index((row: CR) => join.child(row)) : null
        }
        if (index) return [...index.get(value)]
        const out: Readonly<CR>[] = []
        for (const child of childQuery.source().rows()) {
            const v = join.child(child)
            if (v != null && v === value) out.push(child)
        }
        return out
    }
}

/**
 * A built query over memory rows: projection, criteria, ordering, slices and the row cap — see
 * {@link MemoryQueryBuilder}. Every method is synchronous: memory needs no waiting; repositories wrap the results in
 * their promises.
 *
 * Results are **copies**: a caller that changes a fetched bean changes nothing stored.
 */
export class MemoryQuery<Bean extends object, Row extends object> {
    readonly #builder: MemoryQueryBuilder<Bean, Row>
    #ready = false

    /** @internal Built by {@link MemoryQueryBuilder.build}. */
    constructor(builder: MemoryQueryBuilder<Bean, Row>) {
        this.#builder = builder
    }

    #init(): MemoryQueryBuilder<Bean, Row> {
        if (!this.#ready) {
            this.#ready = true
            for (const init of this.#builder.lazyInits) init(this.#builder)
        }
        return this.#builder
    }

    /** The row source. */
    source(): RowSource<Row> {
        const source = this.#builder.source
        if (source == null) {
            throw new Error('MemoryQueryBuilder: setTable(...) was not configured')
        }
        return source
    }

    /** A new, empty bean. */
    newBean(): Bean {
        return this.#builder.beanFactory()
    }

    /** A bean with every scalar field projected (relations are not), changed by `adapt` when given. */
    newProjectionBean(adapt?: (bean: Bean) => void): Bean {
        const builder = this.#init()
        const bean = builder.beanFactory()
        for (const field of builder.fields.values()) field.fill?.(bean)
        adapt?.(bean)
        return bean
    }

    /** `true` when an ordering was registered. */
    hasOrdering(): boolean {
        return this.#builder.ordering != null
    }

    /** The sort keys for the criteria (`[]` when there is no ordering or it does not recognize the criteria). */
    orderingOf(criteria: unknown): readonly SortKey<Row>[] {
        return this.#builder.ordering?.(criteria) ?? []
    }

    /** Whether `projection` asks for any field beyond `names`. */
    projectsBeyond(projection: Bean | null | undefined, names: readonly string[]): boolean {
        if (projection == null) return false
        for (const field of this.#init().fields.values()) {
            if (!names.includes(field.name) && field.presence(projection) != null) return true
        }
        return false
    }

    /** @internal Sets the field `name` of `bean` (the relation-key shortcut). */
    assign(bean: Bean, name: string, value: unknown): void {
        this.#init().fields.get(name)?.assign?.(bean, value)
    }

    /**
     * The condition of a criteria, or `null` when it does not filter (no field set, or not a `Criteria`).
     *
     * @throws Error if a set criterion has no mapping — ignoring it would answer the whole table as filtered
     */
    condition(criteria: unknown): RowCondition<Row> | null {
        if (!isCriteria(criteria)) {
            return null
        }
        const mappings = this.#init().criterions
        const conditions: (RowCondition<Row> | null)[] = []
        for (const criterion of criteria.criterions()) {
            if (criterion == null || !criterion.isSet()) continue
            const mapping = mappings.get(criterion.name())
            if (mapping == null) {
                throw new Error(`MemoryQuery: criterion '${criterion.name()}' has no mapping`)
            }
            conditions.push(mapping(criterion))
        }
        conditions.push(MemoryCriterionTranslator.anyOf(criteria.anyOf(), (group) => this.condition(group)))
        return MemoryCriterionTranslator.and(conditions)
    }

    /** `true` when the row matches the criteria. */
    matches(row: Readonly<Row>, criteria: unknown): boolean {
        const condition = this.condition(criteria)
        return condition == null || condition(row)
    }

    /**
     * The stored rows that match, in the criteria's order — **read-only**, for the repository's writes and for joins.
     */
    rows(criteria: unknown): Readonly<Row>[] {
        const condition = this.condition(criteria)
        const rows: Readonly<Row>[] = []
        for (const row of this.source().rows()) {
            if (condition == null || condition(row)) rows.push(row)
        }
        if (this.hasOrdering()) {
            rows.sort(MemoryOrder.comparator(this.orderingOf(criteria)))
        }
        return rows
    }

    /** The bean of a row, with the fields `projection` asks for (all scalars when `null`). A copy. */
    project(row: Readonly<Row>, projection?: Bean | null): Bean {
        const builder = this.#init()
        const prj = projection ?? this.newProjectionBean()
        const bean = builder.beanFactory()
        for (const field of builder.fields.values()) field.project(bean, row, prj)
        return bean
    }

    /** How many rows match. */
    count(criteria: unknown): number {
        const condition = this.condition(criteria)
        if (condition == null) {
            let n = 0
            for (const _ of this.source().rows()) n++
            return n
        }
        let n = 0
        for (const row of this.source().rows()) if (condition(row)) n++
        return n
    }

    /**
     * The beans of the rows that match, ordered and sliced, under the {@link RowCap} rules: a negative slice or a
     * limit above the cap is refused, and so is a query without limit (`0`) that matches more rows than the cap.
     *
     * @param projection - the fields to fetch; `null` fetches every scalar. Checked by the projection check.
     * @throws InvalidRequestException for a refused slice, an over-the-cap result, or a refused projection
     */
    fetch(criteria: unknown, projection?: Bean | null, offset = 0, limit = 0): Bean[] {
        const builder = this.#init()
        if (projection != null && builder.projectionCheck) {
            builder.projectionCheck(projection)
        }
        const queryLimit = RowCap.queryLimit(offset, limit)
        const rows = this.rows(criteria).slice(offset, offset + queryLimit)
        return RowCap.fetched(
            limit,
            rows.map((row) => this.project(row, projection))
        )
    }

    /** The first bean that matches, or `null` (projection checked as in {@link MemoryQuery.fetch}). */
    fetchOne(criteria: unknown, projection?: Bean | null): Bean | null {
        return this.fetch(criteria, projection, 0, 1)[0] ?? null
    }
}
