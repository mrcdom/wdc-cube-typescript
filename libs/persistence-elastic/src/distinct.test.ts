/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Client } from '@elastic/elasticsearch'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { DocElementBuilder } from './DocRelation.js'
import { elasticExecutor, type EsExecutor, type EsSearchRequest } from './EsExecutor.js'
import { esTestClient } from './test-fixtures/esClient.js'

// distinctValues for filter panels and autocompletes, over a real Elasticsearch (WDC_ES_URL): a keyword with no
// folded subfield, a field of a nested list, several fields in one search, and a label of several fields.
const ES_URL = process.env.WDC_ES_URL

interface Visit {
    reason?: string
}
interface Place {
    id?: string
    code?: number
    name?: string
    district?: string
    city?: string
    state?: string
    visits?: Visit[]
}

const places: Place[] = [
    {
        id: '1',
        code: 3550308,
        name: 'SÃO PAULO',
        city: 'São Paulo',
        state: 'SP',
        visits: [{ reason: 'febre' }, { reason: 'febre' }, { reason: 'tosse' }]
    },
    { id: '2', code: 3550308, name: 'SÃO PAULO', city: 'São Paulo', state: 'SP', visits: [{ reason: 'dor' }] },
    { id: '3', code: 3548906, name: 'São Carlos', city: 'São Carlos', state: 'SP', visits: [] },
    { id: '4', code: 3304557, name: 'Lagoa São João', city: 'Rio de Janeiro', state: 'RJ', visits: [{}] },
    { id: '5', code: 4106902, name: 'Curitiba', city: 'Curitiba', state: 'PR', visits: [{ reason: 'tosse' }] },
    { id: '6', code: 9999999, name: 'Santos' },
    { id: '7', code: 1302603, name: 'Ribeirão', city: 'Manaus' },
    { id: '8', code: 3500000, name: 'Centro', district: 'Centro', state: 'SP' }
]

describe.skipIf(!ES_URL)('distinctValues for panels — Elasticsearch (WDC_ES_URL)', () => {
    const index = `wdc_distinct_${process.pid}_${Date.now()}`
    let client: Client
    let PLACES: DocQuery<Place>
    let FOLDED: DocQuery<Place>
    const sent: EsSearchRequest[] = []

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
        // prettier-ignore
        const VISIT = new DocElementBuilder<Visit>()
            .setBeanFactory(() => ({}))
            .addStr('reason')
            .build()
        const build = (fold: boolean) =>
            new DocMappingBuilder<Place>()
                .setIndex(index)
                .setBeanFactory(() => ({}))
                .setExecutor(() => executor)
                .setId('id')
                .addStr('id')
                .addI32('code')
                .addStr('name', 'name', fold ? { fold: 'name.fold' } : {})
                .addStr('district')
                .addStr('city')
                .addStr('state')
                .addNestedList('visits', { QUERY: VISIT, conditions: () => null })
                .build()
        PLACES = build(false)
        FOLDED = build(true)
        await FOLDED.createIndex()
        await FOLDED.bulk(
            places.map((insert) => ({ insert })),
            { refresh: 'wait_for' }
        )
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('a keyword with no folded subfield: sao finds SÃO PAULO and São Carlos, as with the subfield', async () => {
        for (const text of ['sao', 'São']) {
            const plain = await PLACES.distinctValues('name', null, { limit: 10, text })
            expect(plain).toEqual({
                values: [
                    { value: 'São Carlos', count: 1 },
                    { value: 'SÃO PAULO', count: 2 },
                    { value: 'Lagoa São João', count: 1 }
                ],
                more: false
            })
            expect(await FOLDED.distinctValues('name', null, { limit: 10, text })).toEqual(plain)
        }
        expect((await PLACES.distinctValues('name', null, { limit: 10, text: 'rao' })).values).toEqual([
            { value: 'Ribeirão', count: 1 }
        ])
    })

    it('a label read from a document: each value once, with the label of a document that has one', async () => {
        const answer = await PLACES.distinctValues('state', null, {
            limit: 10,
            blank: false,
            label: 'city',
            labelFrom: 'document'
        })
        // SP: São Paulo or São Carlos, never both; 8 has no city, so it is never the one read
        expect(answer.values.map((v) => v.value)).toEqual(['PR', 'RJ', 'SP'])
        expect(answer.values.map((v) => v.count)).toEqual([1, 1, 4])
        expect(['São Carlos', 'São Paulo']).toContain(answer.values[2]!.label)
        // by field, a value comes once for each label
        const byField = await PLACES.distinctValues('state', null, { limit: 10, blank: false, label: 'city' })
        expect(byField.values.filter((v) => v.value === 'SP').map((v) => v.label)).toEqual([
            'São Carlos',
            'São Paulo',
            null
        ])
    })

    it('a field of a nested list: documents counted, the blank the documents with no reason', async () => {
        expect(await PLACES.distinctValues('visits.reason', null, { limit: 10 })).toEqual({
            values: [
                // 3 has no visit, 4 a visit with no reason, 6, 7 and 8 no list
                { value: null, count: 5 },
                { value: 'dor', count: 1 },
                // twice in 1: one document
                { value: 'febre', count: 1 },
                { value: 'tosse', count: 2 }
            ],
            more: false
        })
        // the condition is over the document
        expect(await PLACES.distinctValues('visits.reason', { term: { state: 'SP' } }, { limit: 10 })).toEqual({
            values: [
                { value: null, count: 2 },
                { value: 'dor', count: 1 },
                { value: 'febre', count: 1 },
                { value: 'tosse', count: 1 }
            ],
            more: false
        })
        expect((await PLACES.distinctValues('visits.reason', null, { limit: 10, text: 'OS' })).values).toEqual([
            { value: 'tosse', count: 2 }
        ])
    })

    it('three fields, one of a nested list, in one search: the same answer as three calls', async () => {
        const where = { bool: { must_not: [{ term: { id: '5' } }] } }
        const one = {
            state: await PLACES.distinctValues('state', where, { limit: 10 }),
            'visits.reason': await PLACES.distinctValues('visits.reason', where, { limit: 2 }),
            city: await PLACES.distinctValues('city', where, { limit: 10, blank: false })
        }
        sent.length = 0
        const all = await PLACES.distinctValuesOf(
            ['state', { field: 'visits.reason', limit: 2 }, { field: 'city', blank: false }],
            where,
            { limit: 10 }
        )
        expect(sent).toHaveLength(1)
        expect(all).toEqual(one)
        expect(all['visits.reason']!.more).toBe(true)
    })

    it('a label of two fields: the code and its city and state', async () => {
        const options = { limit: 10, label: ['city', 'state'], labelSeparator: '/' }
        expect(await PLACES.distinctValues('code', null, { ...options, blank: false })).toEqual({
            values: [
                { value: 4106902, count: 1, label: 'Curitiba/PR', labelParts: ['Curitiba', 'PR'] },
                { value: 1302603, count: 1, label: 'Manaus', labelParts: ['Manaus', null] },
                { value: 3304557, count: 1, label: 'Rio de Janeiro/RJ', labelParts: ['Rio de Janeiro', 'RJ'] },
                { value: 3548906, count: 1, label: 'São Carlos/SP', labelParts: ['São Carlos', 'SP'] },
                { value: 3550308, count: 2, label: 'São Paulo/SP', labelParts: ['São Paulo', 'SP'] },
                { value: 3500000, count: 1, label: 'SP', labelParts: [null, 'SP'] },
                { value: 9999999, count: 1, label: null, labelParts: [null, null] }
            ],
            more: false
        })
        expect((await PLACES.distinctValues('code', null, { ...options, text: 'são paulo' })).values).toEqual([
            { value: 3550308, count: 2, label: 'São Paulo/SP', labelParts: ['São Paulo', 'SP'] }
        ])
    })

    it('the parts of a label of three fields: a document with no city', async () => {
        const label = ['district', 'city', 'state']
        const where = { term: { id: '8' } }
        const expected = { value: 3500000, count: 1, label: 'Centro - SP', labelParts: ['Centro', null, 'SP'] }
        expect((await PLACES.distinctValues('code', where, { limit: 10, label })).values).toEqual([expected])
        expect((await PLACES.distinctValues('code', null, { limit: 10, label, text: 'centro' })).values).toEqual([
            expected
        ])
        const all = await PLACES.distinctValuesOf([{ field: 'code', label }], where, { limit: 10 })
        expect(all['code']!.values).toEqual([expected])
    })
})

interface Order {
    id?: string
    sku?: string[]
    item?: string[]
}

describe.skipIf(!ES_URL)('distinctValues: a list of objects, and a whole domain — Elasticsearch (WDC_ES_URL)', () => {
    const stamp = `${process.pid}_${Date.now()}`
    const orders = `wdc_distinct_orders_${stamp}`
    const codes = `wdc_distinct_codes_${stamp}`
    let client: Client
    let ORDERS: DocQuery<Order>
    let CODES: DocQuery<{ id?: string; code?: number }>

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        const executor = elasticExecutor(client)
        // a list of objects that is not nested: sku and item, the code and the name of each element
        ORDERS = new DocMappingBuilder<Order>()
            .setIndex(orders)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStrList('sku', 'items.code')
            .addStrList('item', 'items.name')
            .build()
        CODES = new DocMappingBuilder<{ id?: string; code?: number }>()
            .setIndex(codes)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addI32('code')
            .build()
        await ORDERS.createIndex()
        await CODES.createIndex()
        const docs: Record<string, unknown>[] = [
            {
                id: '1',
                items: [
                    { code: 'A', name: 'Alfa' },
                    { code: 'B', name: 'Beta' }
                ]
            },
            {
                id: '2',
                items: [
                    { code: 'B', name: 'Beta' },
                    { code: 'C', name: 'Gama' }
                ]
            },
            { id: '3', items: [{ code: 'A', name: 'Alfa' }] },
            { id: '4' }
        ]
        await client.bulk({
            refresh: 'wait_for',
            operations: docs.flatMap((d) => [{ index: { _index: orders, _id: String(d['id']) } }, d])
        })
        await client.bulk({
            refresh: 'wait_for',
            operations: Array.from({ length: 5600 }, (_, i) => [
                { index: { _index: codes, _id: String(i) } },
                { id: String(i), code: 1_000_000 + i }
            ]).flat()
        })
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index: [orders, codes], ignore_unavailable: true })
        await client?.close()
    })

    it('the label of the element that holds the value, never another of the same document', async () => {
        expect(await ORDERS.distinctValues('sku', null, { limit: 10, label: 'item', labelFrom: 'document' })).toEqual({
            values: [
                { value: null, count: 1, label: null },
                { value: 'A', count: 2, label: 'Alfa' },
                { value: 'B', count: 2, label: 'Beta' },
                { value: 'C', count: 1, label: 'Gama' }
            ],
            more: false
        })
        // a text is looked for in the label
        expect(
            await ORDERS.distinctValues('sku', null, { limit: 10, text: 'be', label: 'item', labelFrom: 'document' })
        ).toEqual({ values: [{ value: 'B', count: 2, label: 'Beta' }], more: false })
        // the same in a search of several fields
        const both = await ORDERS.distinctValuesOf(
            [{ field: 'sku', label: 'item', labelFrom: 'document' }, 'item'],
            null,
            {
                limit: 10,
                blank: false
            }
        )
        expect(both['sku']!.values.map((v) => [v.value, v.label])).toEqual([
            ['A', 'Alfa'],
            ['B', 'Beta'],
            ['C', 'Gama']
        ])
    })

    it('a limit above a page of rows: 5 600 values with a limit of 6 000 all come, more false', async () => {
        const all = await CODES.distinctValues('code', null, { limit: 6000 })
        expect(all.values).toHaveLength(5600)
        expect(all.more).toBe(false)
        expect(all.values[0]).toEqual({ value: 1_000_000, count: 1 })
        expect(all.values[5599]).toEqual({ value: 1_005_599, count: 1 })
        const cut = await CODES.distinctValues('code', null, { limit: 5000 })
        expect(cut.values).toHaveLength(5000)
        expect(cut.more).toBe(true)
        const of = await CODES.distinctValuesOf(['code'], null, { limit: 10_000 })
        expect(of['code']!.values).toHaveLength(5600)
        expect(of['code']!.more).toBe(false)
    })
})
