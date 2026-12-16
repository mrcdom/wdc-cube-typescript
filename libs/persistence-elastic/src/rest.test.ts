/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Client } from '@elastic/elasticsearch'
import { esTestClient } from './test-fixtures/esClient.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { elasticExecutor } from './EsExecutor.js'

// A document kept as it came (a cache of another service's objects) over a real Elasticsearch (WDC_ES_URL): the key
// and the date are fields, for the search; the rest of the document is read and written whole.
const ES_URL = process.env.WDC_ES_URL

interface Cached {
    key?: string
    updatedAt?: Date
    history?: unknown
    rest?: { [key: string]: unknown }
}

const MARKS = { type: 'nested', properties: { v: { type: 'integer' }, at: { type: 'date' } } }
const PARTS = { type: 'nested', properties: { name: { type: 'keyword' }, marks: MARKS } }
const ITEMS = { type: 'nested', properties: { code: { type: 'keyword' }, parts: PARTS } }

/** An object of another service: 30 keys besides the key and the date, lists of lists of lists, keys of every kind. */
function cached(key: string, at: Date): Cached {
    const rest: { [key: string]: unknown } = {
        items: [
            {
                code: 'A',
                parts: [
                    { name: 'a1', marks: [{ v: 1, at: '2025-01-01' }, { v: 2 }] },
                    { name: 'a2', marks: [] }
                ]
            },
            { code: 'B', parts: [{ name: 'b1', marks: [{ v: 7, at: '2025-02-01', note: 'not in the mapping' }] }] }
        ],
        status: 'open',
        score: 4.25,
        active: true,
        nothing: null,
        tags: ['x', 'y'],
        owner: { name: 'Ana', contact: { email: 'ana@example.com', phones: ['1', '2'] } }
    }
    for (let i = 0; Object.keys(rest).length < 30; ++i) rest[`extra${i}`] = i % 2 === 0 ? `v${i}` : i
    return {
        key,
        updatedAt: at,
        history: [{ when: '2024-12-01', changes: [{ field: 'status', from: 'new', to: 'open' }] }],
        rest
    }
}

describe.skipIf(!ES_URL)('the rest of a document, and the mapping of a json field (WDC_ES_URL)', () => {
    const index = `wdc_cache_${process.pid}_${Date.now()}`
    let client: Client
    let CACHE: DocQuery<Cached>

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        // prettier-ignore
        CACHE = new DocMappingBuilder<Cached>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => elasticExecutor(client))
            .setId('key')
            .addStr ('key')
            .addOdt ('updatedAt')
            .addJson('history', 'history', {
                mapping: { type: 'nested', properties: { when: { type: 'date' }, changes: { type: 'nested' } } }
            })
            .addRest('rest', { mapping: { properties: { items: ITEMS, status: { type: 'keyword' } } } })
            .build()
        await CACHE.createIndex()
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('createIndex makes the nested mappings declared, of the json field and of the rest', async () => {
        const live = (await client.indices.getMapping({ index }))[index]!.mappings.properties as {
            [key: string]: { type?: string; properties?: { [key: string]: unknown } }
        }
        expect(live['items']).toMatchObject(ITEMS)
        expect(live['history']).toMatchObject({ type: 'nested', properties: { changes: { type: 'nested' } } })
        expect(live['status']).toEqual({ type: 'keyword' })
        expect(await CACHE.verifyIndexMapping()).toEqual([])
    })

    it('insert, then fetchOne by the key and the date: the same object, the keys outside the mapping too', async () => {
        const at = new Date('2025-03-04T05:06:07.890Z')
        const bean = cached('k1', at)
        expect(Object.keys(bean.rest!)).toHaveLength(30)
        await CACHE.insert(bean, { refresh: 'wait_for' })
        const where = {
            bool: {
                filter: [{ term: { key: 'k1' } }, { range: { updatedAt: { gte: at.toISOString() } } }]
            }
        }
        expect(await CACHE.fetchOne(null, where)).toEqual(bean)
        // the document holds the rest at its top, beside the fields
        const doc = (await client.get({ index, id: 'k1' }))._source as { [key: string]: unknown }
        expect(doc).toEqual({ key: 'k1', updatedAt: at.toISOString(), history: bean.history, ...bean.rest })
        // the nested mapping answers a criterion three lists deep
        const deep = { nested: { path: 'items.parts.marks', query: { term: { 'items.parts.marks.v': 7 } } } }
        expect((await CACHE.fetch({ key: 'k' }, { nested: { path: 'items', query: deep } })).map((c) => c.key)).toEqual(
            ['k1']
        )
        // a projection without the rest reads only its fields
        expect(await CACHE.fetchById('k1', { key: 'k', updatedAt: new Date() })).toEqual({ key: 'k1', updatedAt: at })
    })

    it('save replaces the whole document; update writes the keys that changed, and null for one taken out', async () => {
        const bean = cached('k2', new Date('2025-01-01T00:00:00Z'))
        await CACHE.insert(bean, { refresh: 'wait_for' })
        const read = (await CACHE.fetchById('k2'))!
        const changed: Cached = { ...read, rest: { ...read.rest, status: 'closed', added: 1 } }
        delete changed.rest!['extra0']
        await CACHE.update(changed, read, null, { refresh: 'wait_for' })
        const after = (await CACHE.fetchById('k2'))!
        expect(after.rest).toEqual({ ...changed.rest, extra0: null })

        await CACHE.save({ key: 'k2', updatedAt: bean.updatedAt }, { refresh: 'wait_for' })
        expect(await CACHE.fetchById('k2')).toEqual({ key: 'k2', updatedAt: bean.updatedAt, rest: {} })
    })
})
