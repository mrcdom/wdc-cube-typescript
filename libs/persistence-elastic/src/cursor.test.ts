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
import { elasticExecutor, type EsExecutor, type EsSearchRequest } from './EsExecutor.js'

// A large step of the cursor over a real Elasticsearch (WDC_ES_URL): the same rows and the same cursor as the steps of
// a client, in one search.
const ES_URL = process.env.WDC_ES_URL

interface Reading {
    id?: string
    at?: number
}

describe.skipIf(!ES_URL)('fetchAfter — a large step of the cursor (WDC_ES_URL)', () => {
    const index = `wdc_readings_${process.pid}_${Date.now()}`
    const sent: EsSearchRequest[] = []
    let client: Client
    let READINGS: DocQuery<Reading>

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        const base = elasticExecutor(client)
        const executor: EsExecutor = {
            ...base,
            search(request) {
                sent.push(request)
                return base.search(request)
            }
        }
        READINGS = new DocMappingBuilder<Reading>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addI32('at')
            .build()
        await READINGS.createIndex()
        // 21 000 readings, many sharing a moment, so the id breaks the ties of the order
        const docs = Array.from({ length: 21_000 }, (_, i) => ({
            id: `r${String(i).padStart(5, '0')}`,
            at: (i * 37) % 5000
        }))
        for (let from = 0; from < docs.length; from += 7000) {
            await client.bulk({
                operations: docs.slice(from, from + 7000).flatMap((d) => [{ index: { _index: index, _id: d.id } }, d])
            })
        }
        await client.indices.refresh({ index })
    }, 300_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('10 000 rows from a cursor in one search, as 10 steps of 1000, with the same cursor at the end', async () => {
        const orderBy = [READINGS.field('at').desc()]
        const start = (await READINGS.fetchAfter(null, null, { orderBy, limit: 500 })).next
        expect(start).not.toBeNull()

        sent.length = 0
        const large = await READINGS.fetchAfter(null, null, { orderBy, limit: 10_000, after: start, largeStep: true })
        expect(sent).toHaveLength(1)
        expect(sent[0]?.size).toBe(10_000)

        let after = start
        const items: Reading[] = []
        for (let i = 0; i < 10; ++i) {
            const step = await READINGS.fetchAfter(null, null, { orderBy, limit: 1000, after })
            items.push(...step.items)
            after = step.next
        }
        expect(large.items).toHaveLength(10_000)
        expect(large.items).toEqual(items)
        expect(large.next).toBe(after)

        // and the next page goes on from either cursor alike
        const fromLarge = await READINGS.fetchAfter(null, null, { orderBy, limit: 1000, after: large.next })
        const fromSteps = await READINGS.fetchAfter(null, null, { orderBy, limit: 1000, after })
        expect(fromLarge).toEqual(fromSteps)
        expect(fromLarge.items[0]).not.toEqual(items.at(-1))
    }, 120_000)

    it('the rest, shorter than the step, ends the cursor; a rest of the whole window answers one empty step', async () => {
        const orderBy = [READINGS.field('at').asc()]
        const step = (limit: number, after: string | null) =>
            READINGS.fetchAfter(null, null, { orderBy, limit, after, largeStep: true })
        const middle = await step(10_000, (await step(1500, null)).next)
        const rest = await step(10_000, middle.next)
        expect(rest.items).toHaveLength(9500)
        expect(rest.next).toBeNull()

        // 1000 + 10 000 leave exactly 10 000: a step of the whole window cannot tell, so one more step answers none
        const exact = await step(10_000, (await step(10_000, (await step(1000, null)).next)).next)
        expect(exact.items).toHaveLength(10_000)
        expect(exact.next).not.toBeNull()
        expect(await step(10_000, exact.next)).toEqual({ items: [], next: null })
    }, 120_000)
})
