/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { RowCap } from 'wdc-persistence-domain'
import type { Counted, Criteria, Criterion } from 'wdc-persistence-domain'

import { valueKey } from '../util/values.js'
import { runAggregate, type AggregateRow, type MemoryAggregateSpec } from './MemoryAggregate.js'
import { MemoryCriterionTranslator, type RowCondition, type ValueConverter } from './MemoryCriterionTranslator.js'
import { MemoryOrder, type SortKey } from './MemoryOrder.js'
import type { MemoryQueryBuilder, RowSource } from './MemoryQueryBuilder.js'
import { ambientOf, MemoryQueryContext, resolveSource, type MemoryQueryOptions } from './MemoryQueryContext.js'

/** `true` when `criteria` looks like a `Criteria` (has `criterions()`). */
function isCriteria(criteria: unknown): criteria is Criteria {
    return (
        typeof criteria === 'object' &&
        criteria !== null &&
        typeof (criteria as { criterions?: unknown }).criterions === 'function'
    )
}

/**
 * The values an `EQ` or `IN` of a criterion bounds the column to, or `null` when the criterion does not bound it to a
 * list (another operator, or a disjunctive field).
 */
function boundingValues(
    criterion: Criterion<unknown, unknown>,
    converter: ValueConverter<unknown, unknown> | undefined
): unknown[] | null {
    const predicates = criterion.predicates()
    if (criterion.disjunctive() && predicates.length > 1) return null
    for (const predicate of predicates) {
        if (predicate.operator !== 'EQ' && predicate.operator !== 'IN') continue
        const values = predicate.values.filter((v) => v != null)
        if (predicate.operator === 'EQ' && values.length === 0) continue
        return converter ? values.map((v) => converter(v)) : [...values]
    }
    return null
}

/**
 * The slice of a fetch, and its ambient values — the counterpart of the SQL `FetchOptions` (the order is the mapping's
 * ordering of the criteria; the slice follows the {@link RowCap} rules).
 */
export interface MemoryFetchOptions extends MemoryQueryOptions {
    readonly offset?: number | null
    /** `0`/absent: no limit, but at most {@link RowCap} rows. */
    readonly limit?: number | null
}

/** The options of a count — the counterpart of the SQL `CountOptions`. */
export interface MemoryCountOptions<Bean> extends MemoryQueryOptions {
    /** A projection whose filtered relations (`ProjectionValues.filtered`) restrict the rows, as the fetch does. */
    readonly projection?: Bean | null
}

/**
 * A built query over memory rows: projection, criteria, ordering, slices and the row cap — see
 * {@link MemoryQueryBuilder}. Every method is synchronous: memory needs no waiting; repositories wrap the results in
 * their promises.
 *
 * Every method that starts a query takes, last, its options (`{ ambient }`: the values the mapping's callbacks read
 * as `ctx.ambient`). Called without them inside another query (a relation, a criterion condition), it runs with the
 * ambient of that query.
 *
 * Results are **copies**: a caller that changes a fetched bean changes nothing stored.
 */
export class MemoryQuery<Bean extends object, Row extends object> {
    readonly #builder: MemoryQueryBuilder<Bean, Row>

    /** @internal Built by {@link MemoryQueryBuilder.build}. */
    constructor(builder: MemoryQueryBuilder<Bean, Row>) {
        this.#builder = builder
    }

    #init(): MemoryQueryBuilder<Bean, Row> {
        const builder = this.#builder
        if (!builder.initialized) {
            builder.initialized = true
            for (const init of builder.lazyInits) init(builder)
        }
        return builder
    }

    /** The row source (of the running context, when it is a function of the context). */
    source(options?: MemoryQueryOptions): RowSource<Row> {
        const source = this.#builder.source
        if (source == null) {
            throw new Error('MemoryQueryBuilder: setTable(...) was not configured')
        }
        return MemoryQueryContext.run(ambientOf(options), () => resolveSource(source))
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
    orderingOf(criteria: unknown, options?: MemoryQueryOptions): readonly SortKey<Row>[] {
        const ordering = this.#builder.ordering
        if (ordering == null) return []
        return MemoryQueryContext.run(ambientOf(options), () => ordering(criteria, MemoryQueryContext.running()) ?? [])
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

    /** @internal The scalar field `name`: its column, read in the running context, and its kind (the aggregates). */
    scalarField(name: string): { readonly column: (row: Readonly<Row>) => unknown; readonly decimal: boolean } {
        const field = this.#init().fields.get(name)
        if (field?.column == null) {
            throw new Error(`MemoryQuery: '${name}' is not a scalar field of the mapping`)
        }
        return { column: field.column, decimal: field.decimal === true }
    }

    /**
     * The condition of a criteria, or `null` when it does not filter (no field set, or not a `Criteria`).
     *
     * @throws Error if a set criterion has no mapping — ignoring it would answer the whole table as filtered
     */
    condition(criteria: unknown, options?: MemoryQueryOptions): RowCondition<Row> | null {
        if (!isCriteria(criteria)) {
            return null
        }
        return MemoryQueryContext.run(ambientOf(options), () => {
            const mappings = this.#init().criterions
            const ctx = MemoryQueryContext.running()
            const conditions: (RowCondition<Row> | null)[] = []
            for (const criterion of criteria.criterions()) {
                if (criterion == null || !criterion.isSet()) continue
                const mapping = mappings.get(criterion.name())
                if (mapping == null) {
                    throw new Error(`MemoryQuery: criterion '${criterion.name()}' has no mapping`)
                }
                conditions.push(mapping(criterion, ctx))
            }
            conditions.push(MemoryCriterionTranslator.anyOf(criteria.anyOf(), (group) => this.condition(group)))
            return MemoryCriterionTranslator.and(conditions)
        })
    }

    /**
     * What a projection requires of a row: for each relation projected with criteria (`ProjectionValues.filtered`), a
     * related row that matches them. `null` when the projection filters nothing.
     */
    projectionCondition(projection: Bean | null | undefined, options?: MemoryQueryOptions): RowCondition<Row> | null {
        if (projection == null) return null
        return MemoryQueryContext.run(ambientOf(options), () =>
            MemoryQueryContext.memo(this.#builder, projection, () => {
                const conditions: (RowCondition<Row> | null)[] = []
                for (const field of this.#init().fields.values()) {
                    if (field.filter) conditions.push(field.filter(projection))
                }
                return MemoryCriterionTranslator.and(conditions)
            })
        )
    }

    /** `true` when the row matches the criteria. */
    matches(row: Readonly<Row>, criteria: unknown, options?: MemoryQueryOptions): boolean {
        return MemoryQueryContext.run(ambientOf(options), () => {
            const condition = this.condition(criteria)
            return condition == null || condition(row)
        })
    }

    /**
     * The rows an `EQ`/`IN` on the key criterion bounds the query to, looked up by key — or `null` to scan the table.
     * `ordered` tells whether the caller orders the rows (the lookup does not keep the table's order).
     */
    #candidates(criteria: unknown, ordered: boolean): Readonly<Row>[] | null {
        const key = this.#builder.keyCriterion
        if (key == null || !ordered || !isCriteria(criteria)) return null
        const source = this.source()
        if (typeof source.get !== 'function') return null
        const get = source.get.bind(source) as (key: unknown) => Readonly<Row> | undefined
        for (const criterion of criteria.criterions()) {
            if (criterion == null || criterion.name() !== key.name || !criterion.isSet()) continue
            const values = boundingValues(criterion, key.converter)
            if (values == null) continue
            const seen = new Set<unknown>()
            const rows: Readonly<Row>[] = []
            for (const value of values) {
                const k = valueKey(value)
                if (seen.has(k)) continue
                seen.add(k)
                const row = get(value)
                if (row !== undefined) rows.push(row)
            }
            return rows
        }
        return null
    }

    /** The rows that match the condition, looked up by key when the criteria allow it. */
    #matching(criteria: unknown, condition: RowCondition<Row> | null, ordered: boolean): Readonly<Row>[] {
        const candidates = this.#candidates(criteria, ordered)
        if (candidates != null) return condition == null ? candidates : candidates.filter(condition)
        const rows: Readonly<Row>[] = []
        for (const row of this.source().rows()) if (condition == null || condition(row)) rows.push(row)
        return rows
    }

    /**
     * The stored rows that match — the criteria and, when given, what the projection requires
     * ({@link MemoryQuery.projectionCondition}) — in the criteria's order: **read-only**, for the repository's writes
     * and for joins.
     */
    rows(criteria: unknown, projection?: Bean | null, options?: MemoryQueryOptions): Readonly<Row>[] {
        return MemoryQueryContext.run(ambientOf(options), () => {
            const condition = MemoryCriterionTranslator.and([
                this.condition(criteria),
                this.projectionCondition(projection)
            ])
            const ordered = this.hasOrdering()
            const rows = this.#matching(criteria, condition, ordered)
            if (ordered) {
                rows.sort(MemoryOrder.comparator(this.orderingOf(criteria)))
            }
            return rows
        })
    }

    /**
     * @internal The rows that match the criteria (or a row condition) and the projection's filters, in no particular
     * order (the aggregates).
     */
    unorderedRows(where: unknown, projection?: Bean | null): Readonly<Row>[] {
        const byCondition = typeof where === 'function'
        const condition = MemoryCriterionTranslator.and([
            byCondition ? (where as RowCondition<Row>) : this.condition(where),
            this.projectionCondition(projection)
        ])
        return this.#matching(byCondition ? null : where, condition, true)
    }

    /** The bean of a row, with the fields `projection` asks for (all scalars when `null`). A copy. */
    project(row: Readonly<Row>, projection?: Bean | null, options?: MemoryQueryOptions): Bean {
        return MemoryQueryContext.run(ambientOf(options), () => {
            const builder = this.#init()
            const prj = projection ?? this.newProjectionBean()
            const bean = builder.beanFactory()
            for (const field of builder.fields.values()) field.project(bean, row, prj)
            return bean
        })
    }

    /**
     * How many rows match — the criteria and, when given, what the projection requires (a relation projected with
     * criteria) — as the SQL `fetchCount(where, { projection })`.
     */
    count(criteria: unknown, options?: MemoryCountOptions<Bean>): number {
        return MemoryQueryContext.run(ambientOf(options), () => {
            const condition = MemoryCriterionTranslator.and([
                this.condition(criteria),
                this.projectionCondition(options?.projection)
            ])
            return this.#matching(criteria, condition, true).length
        })
    }

    /**
     * The beans of the rows that match, ordered and sliced, under the {@link RowCap} rules: a negative slice or a
     * limit above the cap is refused, and so is a query without limit (`0`) that matches more rows than the cap. A
     * relation projected with criteria (`ProjectionValues.filtered`) leaves out the rows whose related row does not
     * match them. The slice is cut before projecting: the rows it skips are never projected.
     *
     * ```ts
     * QUERY.fetch(criteria, projection, { offset: 20, limit: 10, ambient })
     * ```
     *
     * @param projection - the fields to fetch; `null` fetches every scalar. Checked by the projection check.
     * @param options - the slice and the ambient values; a number is the offset, followed by the limit (the older,
     *        positional form)
     * @throws InvalidRequestException for a refused slice, an over-the-cap result, or a refused projection
     */
    fetch(
        criteria: unknown,
        projection?: Bean | null,
        options?: MemoryFetchOptions | number,
        positionalLimit?: number
    ): Bean[] {
        const opts: MemoryFetchOptions =
            typeof options === 'number' ? { offset: options, limit: positionalLimit } : (options ?? {})
        const offset = opts.offset ?? 0
        const limit = opts.limit ?? 0
        return MemoryQueryContext.run(ambientOf(opts), () => {
            const builder = this.#init()
            if (projection != null && builder.projectionCheck) {
                builder.projectionCheck(projection)
            }
            const queryLimit = RowCap.queryLimit(offset, limit)
            const rows = this.rows(criteria, projection).slice(offset, offset + queryLimit)
            return RowCap.fetched(
                limit,
                rows.map((row) => this.project(row, projection))
            )
        })
    }

    /**
     * The beans of {@link MemoryQuery.fetch} and the count of {@link MemoryQuery.count} — given the same projection,
     * whose filtered relations restrict both — from one pass over the rows: the matching rows are found and ordered
     * once, counted, and only the slice is projected. The same answer as the SQL `JsonQuery.fetchAndCount`, under the
     * same {@link RowCap} rules as `fetch`.
     */
    fetchAndCount(criteria: unknown, projection?: Bean | null, options?: MemoryFetchOptions): Counted<Bean> {
        const offset = options?.offset ?? 0
        const limit = options?.limit ?? 0
        return MemoryQueryContext.run(ambientOf(options), () => {
            const builder = this.#init()
            if (projection != null && builder.projectionCheck) {
                builder.projectionCheck(projection)
            }
            const queryLimit = RowCap.queryLimit(offset, limit)
            const rows = this.rows(criteria, projection)
            const items = RowCap.fetched(
                limit,
                rows.slice(offset, offset + queryLimit).map((row) => this.project(row, projection))
            )
            return { items, totalItems: rows.length }
        })
    }

    /** The first bean that matches, or `null` (projection checked as in {@link MemoryQuery.fetch}). */
    fetchOne(criteria: unknown, projection?: Bean | null, options?: MemoryQueryOptions): Bean | null {
        return this.fetch(criteria, projection, { ...options, offset: 0, limit: 1 })[0] ?? null
    }

    /**
     * Aggregates the rows the criteria select (`GROUP BY`) — the same spec as the SQL `JsonQuery.aggregate`: group keys
     * and measures over the mapping's fields (by name) or over expressions of the row, one flat result per group.
     *
     * ```ts
     * ITEM.aggregate({
     *     groupBy: { productId: (r) => r.productId },
     *     measures: { items: Measure.count(), amount: Measure.sum('amount') },
     *     where: criteria
     * })
     * // [{ productId: 1, items: 2, amount: 3 }, …]
     * ```
     */
    aggregate<G extends string = never, M extends string = never>(
        spec: MemoryAggregateSpec<Bean, Row, G, M>,
        options?: MemoryQueryOptions
    ): AggregateRow<G | M>[] {
        return MemoryQueryContext.run(ambientOf(options), () => runAggregate(this, spec))
    }
}
