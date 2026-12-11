/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { RowCap } from 'wdc-framework-domain'
import type { Criteria, Criterion } from 'wdc-framework-domain'

import { valueKey } from '../util/values.js'
import { MemoryAggregateBuilder } from './MemoryAggregate.js'
import { MemoryCriterionTranslator, type RowCondition, type ValueConverter } from './MemoryCriterionTranslator.js'
import { MemoryOrder, type SortKey } from './MemoryOrder.js'
import type { MemoryQueryBuilder, RowSource } from './MemoryQueryBuilder.js'
import { MemoryQueryContext, resolveSource } from './MemoryQueryContext.js'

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
 * A built query over memory rows: projection, criteria, ordering, slices and the row cap — see
 * {@link MemoryQueryBuilder}. Every method is synchronous: memory needs no waiting; repositories wrap the results in
 * their promises.
 *
 * Results are **copies**: a caller that changes a fetched bean changes nothing stored.
 */
export class MemoryQuery<Bean extends object, Row extends object, Ctx = unknown> {
    readonly #builder: MemoryQueryBuilder<Bean, Row, Ctx>
    readonly #context: Ctx | typeof MemoryQueryContext.INHERIT

    /** @internal Built by {@link MemoryQueryBuilder.build}. */
    constructor(
        builder: MemoryQueryBuilder<Bean, Row, Ctx>,
        context: Ctx | typeof MemoryQueryContext.INHERIT = MemoryQueryContext.INHERIT
    ) {
        this.#builder = builder
        this.#context = context
    }

    /**
     * The same query run with `context`: what its column getters, row source, criterion conditions and ordering
     * receive as their last argument — and so do the queries of its relations. A query without a context runs with
     * the one of the query that reached it (or `undefined`).
     *
     * ```ts
     * const found = CustomerRepositoryImpl.QUERY.withContext({ db, locale: 'pt-BR', day }).fetch(criteria, projection)
     * ```
     */
    withContext(context: Ctx): MemoryQuery<Bean, Row, Ctx> {
        return new MemoryQuery(this.#builder, context)
    }

    #run<T>(work: () => T): T {
        return MemoryQueryContext.run(this.#context, work)
    }

    #init(): MemoryQueryBuilder<Bean, Row, Ctx> {
        const builder = this.#builder
        if (!builder.initialized) {
            builder.initialized = true
            for (const init of builder.lazyInits) init(builder)
        }
        return builder
    }

    /** The row source (of the running context, when it is a function of the context). */
    source(): RowSource<Row> {
        const source = this.#builder.source
        if (source == null) {
            throw new Error('MemoryQueryBuilder: setTable(...) was not configured')
        }
        return this.#run(() => resolveSource(source))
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
        const ordering = this.#builder.ordering
        if (ordering == null) return []
        return this.#run(() => ordering(criteria, MemoryQueryContext.current<Ctx>()) ?? [])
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

    /** @internal The column of the scalar field `name`, read in the running context (the aggregates). */
    fieldColumn(name: string): (row: Readonly<Row>) => unknown {
        const column = this.#init().fields.get(name)?.column
        if (column == null) {
            throw new Error(`MemoryQuery: '${name}' is not a scalar field of the mapping`)
        }
        return column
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
        return this.#run(() => {
            const mappings = this.#init().criterions
            const context = MemoryQueryContext.current<Ctx>()
            const conditions: (RowCondition<Row> | null)[] = []
            for (const criterion of criteria.criterions()) {
                if (criterion == null || !criterion.isSet()) continue
                const mapping = mappings.get(criterion.name())
                if (mapping == null) {
                    throw new Error(`MemoryQuery: criterion '${criterion.name()}' has no mapping`)
                }
                conditions.push(mapping(criterion, context))
            }
            conditions.push(MemoryCriterionTranslator.anyOf(criteria.anyOf(), (group) => this.condition(group)))
            return MemoryCriterionTranslator.and(conditions)
        })
    }

    /**
     * What a projection requires of a row: for each relation projected with criteria (`ProjectionValues.filtered`), a
     * related row that matches them. `null` when the projection filters nothing.
     */
    projectionCondition(projection: Bean | null | undefined): RowCondition<Row> | null {
        if (projection == null) return null
        return this.#run(() =>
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
    matches(row: Readonly<Row>, criteria: unknown): boolean {
        return this.#run(() => {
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

    /**
     * The stored rows that match — the criteria and, when given, what the projection requires
     * ({@link MemoryQuery.projectionCondition}) — in the criteria's order: **read-only**, for the repository's writes
     * and for joins.
     */
    rows(criteria: unknown, projection?: Bean | null): Readonly<Row>[] {
        return this.#run(() => {
            const condition = MemoryCriterionTranslator.and([
                this.condition(criteria),
                this.projectionCondition(projection)
            ])
            const ordered = this.hasOrdering()
            const candidates = this.#candidates(criteria, ordered)
            let rows: Readonly<Row>[]
            if (candidates != null) {
                rows = condition == null ? candidates : candidates.filter(condition)
            } else {
                rows = []
                for (const row of this.source().rows()) {
                    if (condition == null || condition(row)) rows.push(row)
                }
            }
            if (ordered) {
                rows.sort(MemoryOrder.comparator(this.orderingOf(criteria)))
            }
            return rows
        })
    }

    /** @internal The rows that match the criteria, in no particular order (the aggregates). */
    unorderedRows(criteria: unknown): Readonly<Row>[] {
        return this.#run(() => {
            const condition = this.condition(criteria)
            const candidates = this.#candidates(criteria, true)
            if (candidates != null) return condition == null ? candidates : candidates.filter(condition)
            const rows: Readonly<Row>[] = []
            for (const row of this.source().rows()) if (condition == null || condition(row)) rows.push(row)
            return rows
        })
    }

    /** The bean of a row, with the fields `projection` asks for (all scalars when `null`). A copy. */
    project(row: Readonly<Row>, projection?: Bean | null): Bean {
        return this.#run(() => {
            const builder = this.#init()
            const prj = projection ?? this.newProjectionBean()
            const bean = builder.beanFactory()
            for (const field of builder.fields.values()) field.project(bean, row, prj)
            return bean
        })
    }

    /**
     * How many rows match — the criteria and, when given, what the projection requires (a relation projected with
     * criteria).
     */
    count(criteria: unknown, projection?: Bean | null): number {
        return this.#run(() => {
            const condition = MemoryCriterionTranslator.and([
                this.condition(criteria),
                this.projectionCondition(projection)
            ])
            const candidates = this.#candidates(criteria, true)
            if (candidates != null) {
                return condition == null ? candidates.length : candidates.filter(condition).length
            }
            let n = 0
            for (const row of this.source().rows()) if (condition == null || condition(row)) n++
            return n
        })
    }

    /**
     * The beans of the rows that match, ordered and sliced, under the {@link RowCap} rules: a negative slice or a
     * limit above the cap is refused, and so is a query without limit (`0`) that matches more rows than the cap. A
     * relation projected with criteria (`ProjectionValues.filtered`) leaves out the rows whose related row does not
     * match them. The slice is cut before projecting: the rows it skips are never projected.
     *
     * @param projection - the fields to fetch; `null` fetches every scalar. Checked by the projection check.
     * @throws InvalidRequestException for a refused slice, an over-the-cap result, or a refused projection
     */
    fetch(criteria: unknown, projection?: Bean | null, offset = 0, limit = 0): Bean[] {
        return this.#run(() => {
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

    /** The first bean that matches, or `null` (projection checked as in {@link MemoryQuery.fetch}). */
    fetchOne(criteria: unknown, projection?: Bean | null): Bean | null {
        return this.fetch(criteria, projection, 0, 1)[0] ?? null
    }

    /**
     * An aggregate over this mapping (`GROUP BY`): group keys and aggregates over its fields or columns, filtered by
     * the criteria's conditions — see {@link MemoryAggregateBuilder}.
     */
    aggregate(): MemoryAggregateBuilder<Row, Ctx> {
        return new MemoryAggregateBuilder<Row, Ctx>(this as unknown as MemoryQuery<object, Row, Ctx>)
    }
}
