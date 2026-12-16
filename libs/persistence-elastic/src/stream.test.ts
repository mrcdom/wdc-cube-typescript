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
import { ProjectionValues } from 'wdc-persistence-domain'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { elasticExecutor, type EsExecutor, type EsSearchRequest } from './EsExecutor.js'

// A stream in the order of the index over a real Elasticsearch (WDC_ES_URL), over an index whose id is the _id alone:
// the documents a scroll by _doc reads, over a point in time that is closed at the end.
const ES_URL = process.env.WDC_ES_URL
const PV = ProjectionValues.INSTANCE

interface Entry {
    key?: string
    group?: number
}

describe.skipIf(!ES_URL)('stream — the order of the index, the id the _id alone (WDC_ES_URL)', () => {
    const index = `wdc_entries_${process.pid}_${Date.now()}`
    const sent: EsSearchRequest[] = []
    const opened: string[] = []
    const closed: string[] = []
    let client: Client
    let ENTRIES: DocQuery<Entry>

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        const base = elasticExecutor(client)
        const executor: EsExecutor = {
            ...base,
            search(request) {
                sent.push(request)
                return base.search(request)
            },
            async openPointInTime(i, keepAlive) {
                const id = await base.openPointInTime!(i, keepAlive)
                opened.push(id)
                return id
            },
            closePointInTime(id) {
                closed.push(id)
                return base.closePointInTime!(id)
            }
        }
        // prettier-ignore
        ENTRIES = new DocMappingBuilder<Entry>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('key')
            .addStr('key',   '_id')
            .addI32('group', 'group')
            .build()
        await client.indices.create({
            index,
            settings: { number_of_shards: 3 },
            mappings: ENTRIES.toIndexMapping().mappings
        })
        const docs = Array.from({ length: 45_000 }, (_, i) => ({ key: `e${String(i).padStart(5, '0')}`, group: i % 4 }))
        for (let from = 0; from < docs.length; from += 15_000) {
            await client.bulk({
                operations: docs
                    .slice(from, from + 15_000)
                    .flatMap((d) => [{ index: { _index: index, _id: d.key } }, { group: d.group }])
            })
        }
        await client.indices.refresh({ index })
    }, 300_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    /** The ids a scroll by _doc reads, the reading the stream replaces. */
    async function scrolled(query: object): Promise<string[]> {
        const out: string[] = []
        let response = await client.search({ index, scroll: '1m', size: 10_000, sort: ['_doc'], _source: false, query })
        while (response.hits.hits.length > 0) {
            out.push(...response.hits.hits.map((h) => h._id!))
            response = await client.scroll({ scroll_id: response._scroll_id!, scroll: '1m' })
        }
        await client.clearScroll({ scroll_id: response._scroll_id! })
        return out
    }

    it('first 100 000, batch 10 000: the documents of a scroll by _doc, in N searches over one point, closed', async () => {
        const where = { terms: { group: [1, 2, 3] } }
        sent.length = opened.length = closed.length = 0
        const keys: string[] = []
        for await (const e of ENTRIES.stream({ key: PV.str }, where, {
            order: 'index',
            first: 100_000,
            batch: 10_000
        })) {
            keys.push(e.key!)
        }
        const expected = await scrolled(where)
        expect(keys).toHaveLength(33_750)
        expect(new Set(keys).size).toBe(keys.length)
        expect([...keys].sort()).toEqual([...expected].sort())
        // 4 full steps and the rest, each over the point, no _source for the _id alone
        expect(sent).toHaveLength(4)
        expect(sent.every((r) => r.pit !== undefined && r.size === 10_000 && r._source === false)).toBe(true)
        expect(sent[0]!.sort).toEqual([{ _shard_doc: { order: 'asc' } }])
        expect(opened).toHaveLength(1)
        expect(closed).toHaveLength(1)
    }, 120_000)

    it('max reads every document with the projection; leaving the loop early closes the point', async () => {
        sent.length = opened.length = closed.length = 0
        const read: Entry[] = []
        for await (const e of ENTRIES.stream({ key: PV.str, group: PV.i32 }, null, {
            order: 'index',
            max: 45_000,
            batch: 10_000
        })) {
            read.push(e)
        }
        expect(read).toHaveLength(45_000)
        expect(read.find((e) => e.key === 'e00007')).toEqual({ key: 'e00007', group: 3 })
        expect(sent[0]!.track_total_hits).toBe(true)
        expect(closed).toHaveLength(1)

        let n = 0
        for await (const _ of ENTRIES.stream({ key: PV.str }, null, { order: 'index', first: 100_000, batch: 1000 })) {
            if (++n === 1500) break
        }
        expect(opened).toHaveLength(2)
        expect(closed).toHaveLength(2)
    }, 120_000)
})
