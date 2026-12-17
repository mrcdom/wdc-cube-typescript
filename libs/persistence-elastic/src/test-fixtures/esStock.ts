/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The stock suite of the conformance (wdc-persistence-conformance) over a search index: one document per product,
// its levels per unit a nested list — a condition on one level is a `nested` query, and the order by the unit's
// stock a nested sort over the unit's levels. The same repository runs over Elasticsearch and over Orama.

import {
    AbstractReadOnlyRepository,
    Aggregates,
    ProjectionValues,
    RowCap,
    type AggregateRow,
    type AggregateSpec,
    type AggregatingRepository,
    type GroupKey,
    type Measure,
    type StreamOptions
} from 'wdc-persistence-domain'
import type { Stock, StockCriteria, StockedProduct, StockLevel } from 'wdc-persistence-conformance'

import type { DocSort } from '../DocField.js'
import { DocMappingBuilder, type DocQuery } from '../DocQuery.js'
import { DocElementBuilder } from '../DocRelation.js'
import { EsCriterionTranslator as T } from '../EsCriterionTranslator.js'
import type { EsExecutor, EsQuery } from '../EsExecutor.js'
import type { IndexingClient } from './esCatalog.js'

// prettier-ignore
const LEVEL = new DocElementBuilder<StockLevel>()
    .setBeanFactory(() => ({}))
    .addI32('unitId',   'unit_id')
    .addI32('quantity')
    .addI32('minimum')
    .addStr('status')
    .addDate('counted',  'counted', { format: 'yyyy-MM-dd' })
    .build()

/** The products' mapping: the id, the name, and the levels as a nested list. */
export function stockDocs(index: string, executor: EsExecutor): DocQuery<StockedProduct> {
    // prettier-ignore
    return new DocMappingBuilder<StockedProduct>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addI64       ('id')
        .addStr       ('name')
        .addNestedList('levels', LEVEL)
        .build()
}

/** The levels of the unit; with no unit, none (SQL's `UNITID = NULL`). */
function ofUnit(docs: DocQuery<StockedProduct>, unit: number | undefined): EsQuery {
    return unit === undefined ? { match_none: {} } : { term: { [docs.nested('levels').field('unitId').exact]: unit } }
}

function ordering(docs: DocQuery<StockedProduct>, c: StockCriteria | null | undefined): DocSort[] {
    const levels = docs.nested('levels')
    const where = ofUnit(docs, c?.unit)
    switch (c?.orderBy) {
        case 'STOCK_LOW_FIRST':
            return [levels.asc('quantity', { where, mode: 'sum' })]
        case 'STOCK_HIGH_FIRST':
            return [levels.desc('quantity', { where, mode: 'sum' })]
        case 'STOCK_LOW_FIRST_NONE_AS_ZERO':
            return [levels.asc('quantity', { where, mode: 'sum', missing: 0 })]
        case 'STOCK_HIGH_FIRST_NONE_AS_ZERO':
            return [levels.desc('quantity', { where, mode: 'sum', missing: 0 })]
        case 'MINIMUM_HIGH_FIRST':
            return [levels.desc('minimum', { where })]
        case 'MINIMUM_HIGH_FIRST_NONE_LAST':
            return [levels.desc('minimum', { where }).nullsLast()]
        default:
            return []
    }
}

/** A level of the unit (of any unit, without one) with the status asked: one element, both conditions. */
function conditions(docs: DocQuery<StockedProduct>, c: StockCriteria | null | undefined): EsQuery | null {
    const levels = docs.nested('levels')
    const status = c == null ? null : T.translate(levels.field('status'), c.status())
    if (status === null) return null
    return levels.where(T.and([c?.unit === undefined ? null : ofUnit(docs, c.unit), status]))
}

class EsStockRepository extends AbstractReadOnlyRepository<StockedProduct, StockCriteria, number> {
    constructor(readonly docs: DocQuery<StockedProduct>) {
        super()
    }

    newProjection(): StockedProduct {
        const PV = ProjectionValues.INSTANCE
        return { id: PV.i64, name: PV.str }
    }

    count(criteria: StockCriteria): Promise<number> {
        return this.docs.fetchCount(conditions(this.docs, criteria))
    }

    async fetch(criteria: StockCriteria, offset = 0, limit = 0): Promise<StockedProduct[]> {
        const rows = await this.docs.fetch(
            criteria?.projection ?? this.newProjection(),
            conditions(this.docs, criteria),
            {
                orderBy: ordering(this.docs, criteria),
                offset,
                limit: RowCap.queryLimit(offset, limit)
            }
        )
        return RowCap.fetched(limit, rows)
    }

    override fetchAfter(criteria: StockCriteria, cursor: string | null, limit: number) {
        return this.docs.fetchAfter(criteria?.projection ?? this.newProjection(), conditions(this.docs, criteria), {
            orderBy: ordering(this.docs, criteria),
            after: cursor,
            limit
        })
    }

    override stream(criteria: StockCriteria, options: StreamOptions) {
        return this.docs.stream(criteria?.projection ?? this.newProjection(), conditions(this.docs, criteria), {
            ...options,
            orderBy: ordering(this.docs, criteria)
        })
    }

    fetchById(id: number, projection?: StockedProduct | null): Promise<StockedProduct | null> {
        return this.docs.fetchById(id, projection ?? this.newProjection())
    }
}

/** A level of the unit (when given) with the status asked, as one element: the levels an aggregate reads. */
function levelConditions(docs: DocQuery<StockedProduct>, c: StockCriteria | null | undefined): EsQuery | null {
    const levels = docs.nested('levels')
    const status = c == null ? null : T.translate(levels.field('status'), c.status())
    const unit = c?.unit === undefined ? null : ofUnit(docs, c.unit)
    return status === null && unit === null ? null : levels.where(T.and([unit, status]))
}

/** A name of `StockLevel` as the mapping names the field of the elements: `levels.quantity`. */
const level = (name: string) => `levels.${name}`

/**
 * The aggregates over the levels: the elements of the nested list, the names of `StockLevel` read as its fields, and
 * the criteria — of the aggregate, of a case, of a filtered measure — as conditions over one element.
 */
class EsStockLevels implements AggregatingRepository<StockCriteria> {
    constructor(readonly docs: DocQuery<StockedProduct>) {}

    aggregate<G extends string = never, M extends string = never>(
        criteria: StockCriteria,
        spec: AggregateSpec<G, M, StockCriteria>
    ) {
        const mapped = Aggregates.mapWhere(spec, (c) => levelConditions(this.docs, c) ?? { match_all: {} })
        const groupBy = Object.fromEntries(
            Object.entries((mapped.groupBy ?? {}) as { [name: string]: GroupKey<EsQuery> }).map(([name, key]) => [
                name,
                typeof key === 'string' ? level(key) : 'field' in key ? { ...key, field: level(key.field) } : key
            ])
        )
        const measures = Object.fromEntries(
            Object.entries((mapped.measures ?? {}) as { [name: string]: Measure<string, EsQuery> }).map(([name, m]) => [
                name,
                {
                    ...m,
                    ...(m.over === undefined ? {} : { over: level(m.over) }),
                    ...(m.by === undefined ? {} : { by: level(m.by) }),
                    ...(m.of === undefined ? {} : { of: m.of.map(level) })
                }
            ])
        )
        return this.docs.aggregate({
            ...mapped,
            groupBy,
            measures,
            where: levelConditions(this.docs, criteria)
        } as never) as Promise<AggregateRow<G | M>[]>
    }
}

/** An empty stock on a fresh index: `add` indexes the products with their levels, ids from 1, seen by the next search. */
export async function createEsStock(client: IndexingClient, index: string, executor: EsExecutor): Promise<Stock> {
    const docs = stockDocs(index, executor)
    const definition = docs.toIndexMapping()
    await client.indices.delete({ index, ignore_unavailable: true })
    await client.indices.create({ index, settings: definition.settings, mappings: definition.mappings })
    let next = 1
    return {
        products: new EsStockRepository(docs),
        levels: new EsStockLevels(docs),
        async add(products) {
            const ids = products.map(() => next++)
            const operations = products.flatMap((p, i) => [
                { index: { _index: index, _id: String(ids[i]) } },
                {
                    id: ids[i],
                    name: p.name,
                    levels: (p.levels ?? []).map((l) => ({
                        unit_id: l.unitId,
                        quantity: l.quantity,
                        minimum: l.minimum,
                        status: l.status,
                        counted: l.counted
                    }))
                }
            ])
            const result = await client.bulk({ refresh: true, operations })
            if (result.errors) throw new Error(`bulk indexing failed: ${JSON.stringify(result.items).slice(0, 500)}`)
            return ids
        }
    }
}
