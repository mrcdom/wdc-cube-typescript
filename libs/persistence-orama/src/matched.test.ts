/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { describe, expect, it } from 'vitest'
import { DocElementBuilder, DocMappingBuilder, type EsExecutor, type EsQuery } from 'wdc-persistence-elastic'

import { oramaExecutor } from './OramaExecutor.js'

// The aggregations over the documents a condition matches, read from Orama's filter alone (no search of the hits):
// the same answers as over an index that holds only those documents, with no condition — while documents are written
// again and deleted, so Orama's database holds documents no longer there — and the same total as the hits'.

interface Item {
    id?: string
    name?: string
    category?: string
    brand?: string
    price?: string
    levels?: { unitId?: number; quantity?: number }[]
}

function random(seed: number): () => number {
    let state = seed
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648
        return state / 2147483648
    }
}

const WORDS = ['Ração', 'gato', 'Cão', 'areia', 'Premium', 'filhote']

function makeItem(i: number, next: () => number): Item {
    const word = () => WORDS[Math.floor(next() * WORDS.length)]
    return {
        id: `i${String(i).padStart(4, '0')}`,
        name: `${word()} ${word()} ${i}`,
        // few categories: the top_hits below keeps ties, read in the order of the index
        category: `c${Math.floor(next() * 4)}`,
        brand: `b${Math.floor(next() * 30)}`,
        price: (1 + Math.floor(next() * 20000) / 100).toFixed(2),
        levels: [1, 2, 3].map((unitId) => ({ unitId, quantity: Math.floor(next() * 10) }))
    }
}

function items(executor: EsExecutor, index: string) {
    // prettier-ignore
    const LEVEL = new DocElementBuilder<NonNullable<Item['levels']>[number]>()
        .setBeanFactory(() => ({}))
        .addI32('unitId',   'unit_id')
        .addI32('quantity')
        .build()
    // prettier-ignore
    return new DocMappingBuilder<Item>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr('id')
        .addStr('name',     'name',  { sort: 'name.sort' })
        .addStr('category')
        .addStr('brand')
        .addDec('price',    'price', { scale: 2 })
        .addNestedList('levels', LEVEL)
        .build()
}

const AGGS = {
    categories: { terms: { field: 'category', size: 10 } },
    brands: {
        terms: { field: 'brand', size: 5, order: { total: 'desc' } },
        aggs: { total: { sum: { field: 'price' } } }
    },
    expensive: { filter: { range: { price: { gte: 100 } } }, aggs: { n: { cardinality: { field: 'brand' } } } },
    first: { top_hits: { size: 6, _source: false, sort: [{ category: 'asc' }], docvalue_fields: ['id'] } },
    levels: { nested: { path: 'levels' }, aggs: { q: { stats: { field: 'levels.quantity' } } } }
}

const QUERIES: { readonly [what: string]: EsQuery } = {
    'a folded *text*': { wildcard: { 'name.sort': { value: '*gato*' } } },
    'a nested condition': { nested: { path: 'levels', query: { range: { 'levels.quantity': { gte: 8 } } } } },
    'a bool with must_not': {
        bool: { filter: [{ prefix: { 'name.sort': 'r' } }], must_not: [{ term: { category: 'c1' } }] }
    }
}

describe('aggregate — Orama: over the documents a condition matches', () => {
    it('the same as over an index of only those documents, through overwrites and deletes', async () => {
        const next = random(11)
        const executor = oramaExecutor()
        const ITEMS = items(executor, 'items')
        await ITEMS.createIndex()
        const held = new Map<string, Item>()
        for (let i = 0; i < 600; i++) {
            const item = makeItem(i, next)
            held.set(item.id!, item)
        }
        await ITEMS.bulk([...held.values()].map((insert) => ({ insert })))
        for (let round = 0; round < 4; round++) {
            // documents written again (they move to the end of the index) and deleted, left in Orama's database
            for (let k = 0; k < 40; k++) {
                const i = Math.floor(next() * 600)
                const item = makeItem(i, next)
                held.set(item.id!, item)
                await ITEMS.save(item)
            }
            for (let k = 0; k < 10; k++) {
                const id = `i${String(Math.floor(next() * 600)).padStart(4, '0')}`
                if (held.delete(id)) await ITEMS.deleteById(id)
            }
            for (const [what, query] of Object.entries(QUERIES)) {
                const answer = await executor.search({ index: 'items', size: 0, query, aggs: AGGS })
                const hits = await executor.search({ index: 'items', size: 1000, query, _source: false })
                expect(answer.hits.total.value, what).toBe(hits.hits.total.value)
                // an index of only the documents matched, in the order of the index
                const alone = oramaExecutor()
                const ALONE = items(alone, 'alone')
                await ALONE.createIndex()
                await ALONE.bulk(hits.hits.hits.map((h) => ({ insert: held.get(h._id!)! })))
                const expected = await alone.search({ index: 'alone', size: 0, aggs: AGGS })
                const strip = (o: unknown) =>
                    JSON.parse(JSON.stringify(o).replaceAll('"_index":"alone"', '"_index":"items"'))
                expect(answer.aggregations, `${what}, round ${round}`).toEqual(strip(expected.aggregations))
            }
        }
    })
})
