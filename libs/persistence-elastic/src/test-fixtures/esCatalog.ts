/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The catalog of the conformance suite (wdc-persistence-conformance) over Elasticsearch: the products are documents of
// one index, read by a repository over a DocQuery — the way an application writes one.

import {
    AbstractReadOnlyRepository,
    Aggregates,
    InvalidRequestException,
    ProjectionValues,
    RowCap,
    type AggregateSpec,
    type DistinctValuesOptions,
    type StreamOptions
} from 'wdc-persistence-domain'
import { type Product, ProductCriteria, type ProductWriter, type WritingCatalog } from 'wdc-persistence-conformance'

import { DocMappingBuilder, type DocQuery } from '../DocQuery.js'
import type { DocSort } from '../DocField.js'
import { EsCriterionTranslator as T } from '../EsCriterionTranslator.js'
import type { EsExecutor, EsQuery } from '../EsExecutor.js'

/**
 * The products' mapping: the name and the description compared and ordered as keywords, each with a folded subfield for
 * the values searched by a text; the description searched by words. Versioned: a write over a stale read is refused.
 */
export function productDocs(index: string, executor: EsExecutor): DocQuery<Product> {
    // prettier-ignore
    return new DocMappingBuilder<Product>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .setVersioned()
        .addI64('id')
        .addStr('name', 'name', { fold: 'name.fold' })
        .addF64('price')
        .addStr('description', 'description', { words: 'description.words', fold: 'description.fold' })
        .build()
}

function ordering(docs: DocQuery<Product>, criteria: ProductCriteria | null | undefined): DocSort[] {
    const f = (name: keyof Product) => docs.field(name)
    switch (criteria?.orderBy) {
        case 'NEWEST_FIRST':
            return [f('id').desc()]
        case 'NAME_A_TO_Z':
            return [f('name').asc()]
        case 'CHEAPEST_FIRST':
            return [f('price').asc()]
        case 'MOST_EXPENSIVE_FIRST':
            return [f('price').desc()]
        case 'DESCRIPTION_A_TO_Z':
            return [f('description').asc()]
        case 'DESCRIPTION_Z_TO_A':
            return [f('description').desc()]
        default:
            return []
    }
}

function conditions(docs: DocQuery<Product>, c: ProductCriteria | null | undefined): EsQuery | null {
    if (c == null) return null
    return T.and([
        T.translate(docs.field('id'), c.productId()),
        T.translate(docs.field('name'), c.name()),
        T.translate(docs.field('price'), c.price()),
        T.translate(docs.field('description'), c.description()),
        T.anyOf(c.anyOf(), (g) => conditions(docs, g))
    ])
}

/**
 * The product repository over the documents. It writes too, one document at a time, each seen by the next search
 * (`refresh`); the key is the next one when absent.
 */
export class EsProductRepository
    extends AbstractReadOnlyRepository<Product, ProductCriteria, number>
    implements ProductWriter
{
    constructor(
        readonly docs: DocQuery<Product>,
        readonly nextId: () => number
    ) {
        super()
    }

    insert(bean: Product): Promise<boolean> {
        bean.id ??= this.nextId()
        return this.docs.insert(bean, { refresh: 'wait_for' })
    }

    update(newBean: Product, oldBean?: Product | null, projection?: Product | null): Promise<boolean> {
        return this.docs.update(newBean, oldBean, projection, { refresh: 'wait_for' })
    }

    delete(criteria: ProductCriteria): Promise<number> {
        if (!criteria?.productId().isSet()) throw new InvalidRequestException('delete of Product without the key (id)')
        return this.docs.deleteWhere(conditions(this.docs, criteria), { refresh: true })
    }

    newProjection(): Product {
        const PV = ProjectionValues.INSTANCE
        return { id: PV.i64, name: PV.str, price: PV.f64, description: PV.str }
    }

    count(criteria: ProductCriteria): Promise<number> {
        return this.docs.fetchCount(conditions(this.docs, criteria))
    }

    async fetch(criteria: ProductCriteria, offset = 0, limit = 0): Promise<Product[]> {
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

    async fetchAndCount(criteria: ProductCriteria, offset = 0, limit = 0) {
        const { items, totalItems } = await this.docs.fetchAndCount(
            criteria?.projection ?? this.newProjection(),
            conditions(this.docs, criteria),
            { orderBy: ordering(this.docs, criteria), offset, limit: RowCap.queryLimit(offset, limit) }
        )
        return { items: RowCap.fetched(limit, [...items]), totalItems }
    }

    fetchAfter(criteria: ProductCriteria, cursor: string | null, limit: number) {
        return this.docs.fetchAfter(criteria?.projection ?? this.newProjection(), conditions(this.docs, criteria), {
            orderBy: ordering(this.docs, criteria),
            after: cursor,
            limit
        })
    }

    aggregate<G extends string = never, M extends string = never>(
        criteria: ProductCriteria,
        spec: AggregateSpec<G, M, ProductCriteria>
    ) {
        // each filtered measure's criteria, as the repository's own: a filter of its own inside each group
        const measures = Aggregates.mapWhere(spec, (c) => conditions(this.docs, c) ?? { match_all: {} })
        return this.docs.aggregate({ ...measures, where: conditions(this.docs, criteria) })
    }

    distinctValues(field: string, criteria: ProductCriteria | null | undefined, options: DistinctValuesOptions) {
        return this.docs.distinctValues(field as keyof Product, conditions(this.docs, criteria), options)
    }

    override stream(criteria: ProductCriteria, options: StreamOptions) {
        return this.docs.stream(criteria?.projection ?? this.newProjection(), conditions(this.docs, criteria), {
            ...options,
            orderBy: ordering(this.docs, criteria)
        })
    }

    fetchById(id: number, projection?: Product | null): Promise<Product | null> {
        return this.docs.fetchById(id, projection ?? this.newProjection())
    }
}

/** What the catalog needs of the official client: create the index, and index the documents. */
export interface IndexingClient {
    indices: {
        delete(request: { index: string; ignore_unavailable: boolean }): Promise<unknown>
        create(request: { index: string; settings: unknown; mappings: unknown }): Promise<unknown>
    }
    bulk(request: { refresh: boolean; operations: unknown[] }): Promise<{ errors: boolean; items: unknown[] }>
}

/**
 * An empty catalog on a fresh index: `add` indexes the products with the next ids, seen by the next search; the
 * repository writes too, versioned.
 */
export async function createEsCatalog(
    client: IndexingClient,
    index: string,
    executor: EsExecutor
): Promise<WritingCatalog> {
    const docs = productDocs(index, executor)
    const definition = docs.toIndexMapping()
    await client.indices.delete({ index, ignore_unavailable: true })
    await client.indices.create({ index, settings: definition.settings, mappings: definition.mappings })
    let next = 1
    const products = new EsProductRepository(docs, () => next++)
    return {
        products,
        versioned: true,
        async add(beans) {
            const ids = beans.map((b) => b.id ?? next++)
            const operations = beans.flatMap((b, i) => [
                { index: { _index: index, _id: String(ids[i]) } },
                { id: ids[i], name: b.name, price: b.price, description: b.description }
            ])
            const result = await client.bulk({ refresh: true, operations })
            if (result.errors) throw new Error(`bulk indexing failed: ${JSON.stringify(result.items).slice(0, 500)}`)
            return ids
        }
    }
}
