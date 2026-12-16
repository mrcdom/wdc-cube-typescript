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
import { Group, InvalidRequestException, Measure, ResultTooLargeException } from 'wdc-persistence-domain'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { DocElementBuilder } from './DocRelation.js'
import { elasticExecutor, type EsExecutor, type EsSearchRequest } from './EsExecutor.js'

// The aggregate over a real Elasticsearch (WDC_ES_URL), over a synthetic index of sales: every answer is checked
// against the same computation over the seed, in JavaScript. The meaning shared with SQL is the catalog suite's
// (catalog.test.ts); here, what only a bigger seed shows: periods of a date, several keys, the pages of the
// composite aggregation, and an exact distinct count.
const ES_URL = process.env.WDC_ES_URL

interface Sale {
    id?: string
    day?: string
    region?: string
    customer?: string
    amount?: number
}

interface Row {
    id: string
    day: string
    region: string | null
    customer: string
    amount: number | null
}

/** A deterministic seed: 1500 sales over 2024–2025, a tenth without region, some without amount. */
function makeSales(): Row[] {
    let state = 7
    const next = () => {
        state = (state * 1103515245 + 12345) % 2147483648
        return state / 2147483648
    }
    const regions = ['north', 'south', 'east', 'west']
    return Array.from({ length: 1500 }, (_, i) => {
        const d = new Date(Date.UTC(2024, 0, 1) + Math.floor(next() * 730) * 86400000)
        return {
            id: `s${String(i).padStart(4, '0')}`,
            day: d.toISOString().slice(0, 10),
            region: next() < 0.1 ? null : regions[Math.floor(next() * regions.length)]!,
            customer: `c${Math.floor(next() * 400)}`,
            amount: next() < 0.05 ? null : Math.round(next() * 10000) / 100
        }
    })
}

/** The sales; `required`: the day, the customer and the amount declared in every document (the amount only where
 * the search selects those with one). */
function salesDocs(index: string, executor: EsExecutor, required = false): DocQuery<Sale> {
    // prettier-ignore
    return new DocMappingBuilder<Sale>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr ('id')
        .addDate('day', 'day', { format: 'yyyy-MM-dd', required })
        .addStr ('region')
        .addStr ('customer', 'customer', { required })
        .addF64 ('amount', 'amount', { required })
        .build()
}

const round2 = (n: number) => Math.round(n * 100) / 100

describe.skipIf(!ES_URL)('aggregate — Elasticsearch (WDC_ES_URL)', () => {
    const index = `wdc_sales_${process.pid}_${Date.now()}`
    const sales = makeSales()
    const sent: EsSearchRequest[] = []
    let client: Client
    let SALES: DocQuery<Sale>
    let SALES_EXECUTOR: EsExecutor

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        const base = elasticExecutor(client)
        SALES_EXECUTOR = base
        const executor: EsExecutor = {
            search(request) {
                sent.push(request)
                return base.search(request)
            }
        }
        SALES = salesDocs(index, executor)
        const { settings, mappings } = SALES.toIndexMapping()
        await client.indices.create({ index, settings: settings as never, mappings: mappings as never })
        const operations = sales.flatMap((s) => [
            { index: { _index: index, _id: s.id } },
            Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null))
        ])
        const bulk = await client.bulk({ refresh: true, operations })
        expect(bulk.errors).toBe(false)
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('by month: the first day of each month, the sum null where no amount, in the order of the months', async () => {
        const rows = await SALES.aggregate({
            groupBy: { month: Group.month('day') },
            measures: { n: Measure.count(), total: Measure.sum('amount', { scale: 2 }) }
        })
        const expected = new Map<string, { n: number; total: number | null }>()
        for (const s of sales) {
            const month = `${s.day.slice(0, 7)}-01`
            const e = expected.get(month) ?? { n: 0, total: null }
            e.n++
            if (s.amount !== null) e.total = (e.total ?? 0) + s.amount
            expected.set(month, e)
        }
        expect(rows).toEqual(
            [...expected.entries()]
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([month, e]) => ({ month, n: e.n, total: e.total === null ? null : round2(e.total) }))
        )
        expect(rows).toHaveLength(24)
        const years = await SALES.aggregate({ groupBy: { year: Group.year('day') }, measures: { n: Measure.count() } })
        expect(years).toEqual([
            { year: '2024-01-01', n: sales.filter((s) => s.day < '2025').length },
            { year: '2025-01-01', n: sales.filter((s) => s.day >= '2025').length }
        ])
    })

    it('two keys, the missing region a group of its own; the pages of the composite read to the end', async () => {
        sent.length = 0
        const rows = await SALES.aggregate(
            {
                groupBy: { region: 'region', month: Group.month('day') },
                measures: { n: Measure.count() },
                orderBy: [{ by: 'n', desc: true }],
                limit: 10
            },
            { pageSize: 7 }
        )
        const counts = new Map<string, number>()
        for (const s of sales) {
            const key = JSON.stringify([s.region, `${s.day.slice(0, 7)}-01`])
            counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        const all = [...counts.entries()].map(([k, n]) => {
            const [region, month] = JSON.parse(k) as [string | null, string]
            return { region, month, n }
        })
        // the order asked for, then the keys in their order (nulls last), as the tie-break
        const byKey = (a: { region: string | null; month: string }, b: { region: string | null; month: string }) =>
            a.region === b.region
                ? a.month < b.month
                    ? -1
                    : 1
                : a.region === null
                  ? 1
                  : b.region === null
                    ? -1
                    : a.region < b.region
                      ? -1
                      : 1
        expect(rows).toEqual(all.sort((a, b) => b.n - a.n || byKey(a, b)).slice(0, 10))
        expect(sent.length).toBe(Math.ceil((counts.size + 1) / 7))
        expect(counts.size).toBe(5 * 24)
    })

    it('a distinct count is exact, per group and filtered, over pages', async () => {
        const rows = await SALES.aggregate(
            {
                groupBy: { region: 'region' },
                measures: {
                    customers: Measure.countDistinct('customer'),
                    big: Measure.filtered(Measure.countDistinct('customer'), { range: { amount: { gte: 50 } } })
                }
            },
            { pageSize: 50 }
        )
        const of = (region: string | null, keep: (s: Row) => boolean) =>
            new Set(sales.filter((s) => s.region === region && keep(s)).map((s) => s.customer)).size
        expect(rows).toEqual(
            ['east', 'north', 'south', 'west', null].map((region) => ({
                region,
                customers: of(region, () => true),
                big: of(region, (s) => s.amount !== null && s.amount >= 50)
            }))
        )
        const [total] = await SALES.aggregate({ measures: { customers: Measure.countDistinct('customer') } })
        expect(total).toEqual({ customers: new Set(sales.map((s) => s.customer)).size })
    })

    it('more groups than it may read are refused, never cut; a period of a field that is not a date too', async () => {
        await expect(
            SALES.aggregate({ groupBy: { customer: 'customer' }, measures: { n: Measure.count() } }, { maxGroups: 100 })
        ).rejects.toBeInstanceOf(ResultTooLargeException)
        await expect(
            SALES.aggregate({ groupBy: { m: Group.month('region') }, measures: { n: Measure.count() } })
        ).rejects.toBeInstanceOf(InvalidRequestException)
        const [min] = await SALES.aggregate({ measures: { first: Measure.min('day'), last: Measure.max('day') } })
        expect(min).toEqual({
            first: sales.map((s) => s.day).sort()[0],
            last: sales
                .map((s) => s.day)
                .sort()
                .at(-1)
        })
        const byDay = await SALES.aggregate({
            groupBy: { day: 'day' },
            measures: { n: Measure.count() },
            limit: 1
        })
        expect(byDay).toEqual([{ day: sales.map((s) => s.day).sort()[0], n: expect.any(Number) as number }])
    })

    it('terms and date_histogram answer as the composite does: nulls, order, top-N, per', async () => {
        const measures = {
            n: Measure.count(),
            total: Measure.sum('amount', { scale: 2 }),
            mean: Measure.avg('amount', { scale: 4 }),
            low: Measure.min('amount'),
            big: Measure.filtered(Measure.sum('amount', { scale: 2 }), { range: { amount: { gte: 50 } } })
        }
        const specs = [
            { groupBy: { region: 'region', month: Group.month('day') }, measures },
            { groupBy: { month: Group.month('day'), region: 'region' }, measures, orderBy: [{ by: 'total' as const }] },
            {
                groupBy: { region: 'region', year: Group.year('day') },
                measures,
                orderBy: [{ by: 'n' as const, desc: true }],
                limit: 2,
                per: ['year' as const]
            },
            { groupBy: { day: 'day' }, measures, orderBy: [{ by: 'big' as const, desc: true }], limit: 7 },
            { groupBy: { region: 'region' }, measures, where: { range: { amount: { gte: 99 } } } }
        ]
        for (const spec of specs) {
            const composite = await SALES.aggregate(spec as never)
            sent.length = 0
            const native = await SALES.aggregate(spec as never, { groupsPerKey: 1000 })
            expect(native).toEqual(composite)
            expect(sent).toHaveLength(1)
            expect(JSON.stringify(sent[0]!.aggs)).not.toContain('composite')
        }
        // fields declared in every document (the amount, where it is): a `sum`, no `missing`, the same answer
        const REQUIRED = salesDocs(index, { search: (r) => (sent.push(r), SALES_EXECUTOR.search(r)) }, true)
        const where = { exists: { field: 'amount' } }
        const nothing = { range: { amount: { gt: 1e9 } } }
        for (const spec of [
            { groupBy: { month: Group.month('day') }, measures, where },
            {
                groupBy: { month: Group.month('day'), region: 'region' },
                measures,
                where,
                orderBy: [{ by: 'n' as const }]
            },
            { measures, where },
            { measures, where: nothing },
            { groupBy: { month: Group.month('day') }, measures, where: nothing }
        ]) {
            sent.length = 0
            expect(await REQUIRED.aggregate(spec as never, { groupsPerKey: 10 })).toEqual(
                await SALES.aggregate(spec as never, { groupsPerKey: 10 })
            )
            expect(JSON.stringify(sent[0]!.aggs ?? {})).not.toMatch(
                /"stats"|"missing":\{"field":"day"|"filter":\{"match_all"/
            )
        }

        // measures filtered by one condition share a filter: the same answers as the condition written apart for each
        const shared = { range: { amount: { gte: 50 } } }
        const apart = (n: number) => ({
            bool: { filter: [shared], must: Array.from({ length: n }, () => ({ match_all: {} })) }
        })
        const filtered = (c: (n: number) => object) => ({
            n: Measure.filtered(Measure.count(), c(1)),
            total: Measure.filtered(Measure.sum('amount', { scale: 2 }), c(2)),
            low: Measure.filtered(Measure.min('amount'), c(3)),
            customers: Measure.filtered(Measure.countDistinct('customer'), c(4)),
            last: Measure.filtered(Measure.last('amount', 'day'), c(5))
        })
        for (const groupBy of [{ month: Group.month('day') }, { region: 'region' }, {}]) {
            sent.length = 0
            const one = await SALES.aggregate({ groupBy, measures: filtered(() => shared) } as never)
            // one filter, f0, wherever the measures are (a group and its null group): none of the others
            expect(JSON.stringify(sent[0]!.aggs)).toContain('"f0":')
            expect(JSON.stringify(sent[0]!.aggs)).not.toMatch(/"f[1-4]":/)
            expect(one).toEqual(await SALES.aggregate({ groupBy, measures: filtered(apart) } as never))
        }

        // a key past its bound: read again by the composite aggregation, the same answer
        const spec = { groupBy: { region: 'region', customer: 'customer' }, measures }
        sent.length = 0
        expect(await SALES.aggregate(spec, { groupsPerKey: { region: 10, customer: 50 } })).toEqual(
            await SALES.aggregate(spec)
        )
        expect(JSON.stringify(sent[0]!.aggs)).not.toContain('composite')
        expect(JSON.stringify(sent[1]!.aggs)).toContain('composite')
    })
})

// What only Elasticsearch has, over a synthetic index of orders: the elements of a nested list, a map tile, a distinct
// count by partitions, and the approximate top-N — each checked against the same computation over the seed.
interface Item {
    sku?: string
    qty?: number
}

interface Order {
    id?: string
    region?: string
    customer?: string
    placed?: Date
    point?: { lat: number; lon: number }
    items?: Item[]
}

interface OrderRow {
    id: string
    region: string | null
    customer: string
    placed: Date
    point: { lat: number; lon: number } | null
    items: { sku: string; qty: number }[]
}

function makeOrders(): OrderRow[] {
    let state = 11
    const next = () => {
        state = (state * 1103515245 + 12345) % 2147483648
        return state / 2147483648
    }
    const regions = ['north', 'south', 'east', 'west']
    return Array.from({ length: 600 }, (_, i) => ({
        id: `o${String(i).padStart(4, '0')}`,
        region: next() < 0.1 ? null : regions[Math.floor(next() * regions.length)]!,
        customer: `c${Math.floor(next() * 250)}`,
        // a distinct instant each: the first and the last have no tie
        placed: new Date(Date.UTC(2024, 0, 1) + i * 3_600_000 + Math.floor(next() * 3_000_000)),
        point: next() < 0.1 ? null : { lat: -33 + next() * 30, lon: -70 + next() * 35 },
        items: Array.from({ length: Math.floor(next() * 4) }, () => ({
            sku: `k${Math.floor(next() * 12)}`,
            qty: 1 + Math.floor(next() * 5)
        }))
    }))
}

/** The web map tile of a point at a zoom: `zoom/x/y`. */
function tileOf(point: { lat: number; lon: number }, zoom: number): string {
    const n = 2 ** zoom
    const lat = (point.lat * Math.PI) / 180
    const x = Math.floor(((point.lon + 180) / 360) * n)
    const y = Math.floor(((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * n)
    return `${zoom}/${x}/${y}`
}

describe.skipIf(!ES_URL)('aggregate — Elasticsearch only: nested, tiles, partitions (WDC_ES_URL)', () => {
    const index = `wdc_orders_${process.pid}_${Date.now()}`
    const orders = makeOrders()
    const sent: EsSearchRequest[] = []
    let client: Client
    let ORDERS: DocQuery<Order>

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
        const ITEM = new DocElementBuilder<Item>()
            .setBeanFactory(() => ({}))
            .addStr('sku')
            .addI32('qty')
            .build()
        // prettier-ignore
        ORDERS = new DocMappingBuilder<Order>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr       ('id')
            .addStr       ('region')
            .addStr       ('customer', 'customer', { partitions: { path: 'customer_part', count: 8 } })
            .addOdt       ('placed')
            .addGeoPoint  ('point')
            .addNestedList('items', { QUERY: ITEM, conditions: () => null })
            .build()
        await ORDERS.createIndex()
        await ORDERS.bulk(
            orders.map((o) => ({
                insert: Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Order
            })),
            { refresh: 'wait_for' }
        )
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('over the elements of a nested list: their groups and sums, only those the nested criterion selects', async () => {
        const of = (keep: (item: { sku: string; qty: number }) => boolean) => {
            const by = new Map<string, { n: number; qty: number }>()
            for (const o of orders) {
                for (const item of o.items.filter(keep)) {
                    const e = by.get(item.sku) ?? { n: 0, qty: 0 }
                    e.n++
                    e.qty += item.qty
                    by.set(item.sku, e)
                }
            }
            return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([sku, e]) => ({ sku, ...e }))
        }
        const spec = { groupBy: { sku: 'items.sku' }, measures: { n: Measure.count(), qty: Measure.sum('items.qty') } }
        expect(await ORDERS.aggregate(spec)).toEqual(of(() => true))
        // the documents with an item of 3 or more, and of their items only those
        const big = ORDERS.nested('items').where({ range: { 'items.qty': { gte: 3 } } })
        expect(await ORDERS.aggregate({ ...spec, where: big })).toEqual(of((i) => i.qty >= 3))
        const [all] = await ORDERS.aggregate({
            measures: { n: Measure.count(), qty: Measure.sum('items.qty') },
            where: big
        })
        const items = orders.flatMap((o) => o.items).filter((i) => i.qty >= 3)
        expect(all).toEqual({ n: items.length, qty: items.reduce((a, i) => a + i.qty, 0) })
        await expect(
            ORDERS.aggregate({ groupBy: { region: 'region', sku: 'items.sku' }, measures: { n: Measure.count() } })
        ).rejects.toBeInstanceOf(InvalidRequestException)
    })

    it('over the elements of a nested list, a bounded key read by terms answers as the composite does', async () => {
        const spec = {
            groupBy: { sku: 'items.sku' },
            measures: { n: Measure.count(), qty: Measure.sum('items.qty') },
            where: ORDERS.nested('items').where({ range: { 'items.qty': { gte: 2 } } }),
            orderBy: [{ by: 'qty' as const, desc: true }],
            limit: 5
        }
        sent.length = 0
        expect(await ORDERS.aggregate(spec, { groupsPerKey: 20 })).toEqual(await ORDERS.aggregate(spec))
        expect(JSON.stringify(sent[0]!.aggs)).not.toContain('composite')
        expect(JSON.stringify(sent[1]!.aggs)).toContain('composite')
    })

    it('by case over the elements of a nested list: each element in the first case it meets', async () => {
        const size = Group.cases({
            big: ORDERS.nested('items').where({ range: { 'items.qty': { gte: 3 } } }),
            one: { term: { 'items.qty': 1 } }
        })
        const items = orders.flatMap((o) => o.items)
        const sum = (list: typeof items) => ({ n: list.length, qty: list.reduce((a, i) => a + i.qty, 0) })
        const big = items.filter((i) => i.qty >= 3)
        const one = items.filter((i) => i.qty === 1)
        const rest = items.filter((i) => i.qty !== 1 && i.qty < 3)
        expect(
            await ORDERS.aggregate({
                groupBy: { size },
                measures: { n: Measure.count(), qty: Measure.sum('items.qty') }
            })
        ).toEqual([
            { size: 'big', ...sum(big) },
            { size: 'one', ...sum(one) },
            ...(rest.length > 0 ? [{ size: null, ...sum(rest) }] : [])
        ])
        // a case over the document is refused: inside the list, it would match nothing
        await expect(
            ORDERS.aggregate({
                groupBy: { size: Group.cases({ north: { term: { region: 'north' } } }), sku: 'items.sku' },
                measures: { n: Measure.count() }
            })
        ).rejects.toThrow(/over the elements of items/)
    })

    it('by map tile: the zoom/x/y of each point, the documents without one the null group', async () => {
        const rows = await ORDERS.aggregate({
            groupBy: { tile: Group.tile('point', 5) },
            measures: { n: Measure.count() }
        })
        const counts = new Map<string | null, number>()
        for (const o of orders) {
            const tile = o.point === null ? null : tileOf(o.point, 5)
            counts.set(tile, (counts.get(tile) ?? 0) + 1)
        }
        const expected = [...counts.entries()]
            .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a < b ? -1 : 1))
            .map(([tile, n]) => ({ tile, n }))
        expect(rows).toEqual(expected)
        await expect(
            ORDERS.aggregate({ groupBy: { t: Group.tile('region', 5) }, measures: { n: Measure.count() } })
        ).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(
            ORDERS.aggregate({ groupBy: { t: Group.tile('point', 30) }, measures: { n: Measure.count() } })
        ).rejects.toBeInstanceOf(InvalidRequestException)
    })

    it('a distinct count by partitions: exact, in the same reading as the groups', async () => {
        sent.length = 0
        const rows = await ORDERS.aggregate({
            groupBy: { region: 'region' },
            measures: { customers: Measure.countDistinct('customer') }
        })
        expect(rows).toEqual(
            ['east', 'north', 'south', 'west', null].map((region) => ({
                region,
                customers: new Set(orders.filter((o) => o.region === region).map((o) => o.customer)).size
            }))
        )
        // one reading: the composite of the regions, a cardinality per partition inside each
        expect(sent).toHaveLength(1)
        expect(JSON.stringify(sent[0]!.aggs)).toContain('"cardinality"')
        expect(JSON.stringify(sent[0]!.aggs)).toContain('"customer_part"')
    })

    it('the index records its partition counts: verifyIndexMapping tells another count, or none', async () => {
        expect(await ORDERS.verifyIndexMapping()).toEqual([])
        const meta = async (partitions?: object) =>
            client.indices.putMapping({ index, _meta: partitions === undefined ? {} : { wdc: { partitions } } })
        try {
            await meta({ customer_part: 4 })
            expect(await ORDERS.verifyIndexMapping()).toEqual(['customer_part: 4 partitions in the index, 8 declared'])
            await meta()
            expect(await ORDERS.verifyIndexMapping()).toEqual([
                'customer_part: the index does not record its partitions (_meta.wdc.partitions), 8 declared'
            ])
        } finally {
            await meta({ customer_part: 8 })
        }
        expect(await ORDERS.verifyIndexMapping()).toEqual([])
    })

    it('first and last over instants, ranges of dates, and a top-N per region', async () => {
        const regions = ['east', 'north', 'south', 'west', null]
        const ofRegion = (r: string | null) => orders.filter((o) => o.region === r)
        const byPlaced = (a: OrderRow, b: OrderRow) => a.placed.getTime() - b.placed.getTime()
        expect(
            await ORDERS.aggregate({
                groupBy: { region: 'region' },
                measures: { first: Measure.first('customer', 'placed'), last: Measure.last('placed', 'placed') }
            })
        ).toEqual(
            regions.map((region) => ({
                region,
                first: ofRegion(region).sort(byPlaced)[0]!.customer,
                last: ofRegion(region).sort(byPlaced).at(-1)!.placed
            }))
        )
        const halves = Group.ranges('placed', {
            first: { to: '2024-01-15T00:00:00Z' },
            then: { from: '2024-01-15T00:00:00Z' }
        })
        const cut = Date.UTC(2024, 0, 15)
        expect(await ORDERS.aggregate({ groupBy: { half: halves }, measures: { n: Measure.count() } })).toEqual([
            { half: 'first', n: orders.filter((o) => o.placed.getTime() < cut).length },
            { half: 'then', n: orders.filter((o) => o.placed.getTime() >= cut).length }
        ])
        // the 3 customers with the most orders of each region, ties by the customer
        const rows = await ORDERS.aggregate({
            groupBy: { region: 'region', customer: 'customer' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'region' }, { by: 'n', desc: true }],
            limit: 3,
            per: ['region']
        })
        const expected = regions.flatMap((region) => {
            const counts = new Map<string, number>()
            for (const o of ofRegion(region)) counts.set(o.customer, (counts.get(o.customer) ?? 0) + 1)
            return [...counts.entries()]
                .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
                .slice(0, 3)
                .map(([customer, n]) => ({ region, customer, n }))
        })
        expect(rows).toEqual(expected)
    })

    it('approximate: a top-N in one terms aggregation, the null group apart; refused where it does not apply', async () => {
        sent.length = 0
        const spec = {
            groupBy: { region: 'region' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'n', desc: true }],
            limit: 2
        } as const
        const approximate = await ORDERS.aggregate(spec, { approximate: true })
        expect(sent).toHaveLength(1)
        expect(JSON.stringify(sent[0]!.aggs)).toContain('"terms"')
        // one shard: the same as the exact one
        expect(approximate).toEqual(await ORDERS.aggregate(spec))
        await expect(ORDERS.aggregate({ ...spec, limit: undefined }, { approximate: true })).rejects.toBeInstanceOf(
            InvalidRequestException
        )
        await expect(
            ORDERS.aggregate({ ...spec, orderBy: [{ by: 'region' }] }, { approximate: true })
        ).rejects.toBeInstanceOf(InvalidRequestException)
    })

    it('approximate with per: the body written by hand, a terms per key by the measure, same answer', async () => {
        sent.length = 0
        const spec = {
            groupBy: { region: 'region', customer: 'customer' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'n', desc: true }],
            limit: 3,
            per: ['region']
        } as const
        const rows = await ORDERS.aggregate(spec, { approximate: { limits: { region: 2 } } })
        expect(sent).toHaveLength(1)
        // the query a person writes: the 2 regions with most orders, the 3 customers with most orders in each
        const order = [{ _count: 'desc' as const }, { _key: 'asc' as const }]
        const byHand = await client.search({
            index,
            size: 0,
            aggs: {
                r: {
                    terms: { field: 'region', size: 2, order },
                    aggs: { c: { terms: { field: 'customer', size: 3, order } } }
                }
            }
        })
        type T = { buckets: { key: string; doc_count: number; c?: T }[] }
        const expected = (byHand.aggregations!['r'] as T).buckets.flatMap((r) =>
            r.c!.buckets.map((c) => ({ region: r.key, customer: c.key, n: c.doc_count }))
        )
        // the same groups; the aggregate puts them in its order (n, then the keys), the buckets come region by region
        const byKeys = (a: { region: unknown; customer: unknown }, b: { region: unknown; customer: unknown }) =>
            `${String(a.region)}/${String(a.customer)}` < `${String(b.region)}/${String(b.customer)}` ? -1 : 1
        expect(rows.filter((r) => r.region !== null).sort(byKeys)).toEqual(expected.sort(byKeys))
        // the null region beside, and on one shard the same as the exact top-N of those regions
        const regions = new Set<string | null>([...expected.map((r) => r.region), null])
        const exact = (await ORDERS.aggregate(spec)).filter((r) => regions.has(r.region as string | null))
        expect(rows).toEqual(exact)
    })
})

interface Code {
    id?: string
    code?: string
}

describe.skipIf(!ES_URL)('aggregate — a key past the buckets of a response, by partitions (WDC_ES_URL)', () => {
    const index = `wdc_codes_${process.pid}_${Date.now()}`
    const sent: EsSearchRequest[] = []
    let client: Client
    let CODES: DocQuery<Code>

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
        CODES = new DocMappingBuilder<Code>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStr('code')
            .build()
        await CODES.createIndex()
        // 80 000 codes, one of every 7 in two documents, and 50 documents without a code
        const docs = [
            ...Array.from({ length: 80_000 }, (_, i) => ({ code: `k${String(i).padStart(5, '0')}` })),
            ...Array.from({ length: Math.ceil(80_000 / 7) }, (_, i) => ({
                code: `k${String(i * 7).padStart(5, '0')}`
            })),
            ...Array.from({ length: 50 }, () => ({}))
        ]
        for (let from = 0; from < docs.length; from += 20_000) {
            await client.bulk({
                operations: docs
                    .slice(from, from + 20_000)
                    .flatMap((d, i) => [
                        { index: { _index: index, _id: String(from + i) } },
                        { id: String(from + i), ...d }
                    ])
            })
        }
        await client.indices.refresh({ index })
    }, 300_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('80 000 values bounded by 160 000: 4 searches of a terms partition, in parallel, as composite', async () => {
        const spec = { groupBy: { code: 'code' }, measures: { n: Measure.count() } } as const
        sent.length = 0
        const partitioned = await CODES.aggregate(spec, { groupsPerKey: 160_000, maxGroups: 200_000 })
        expect(sent).toHaveLength(4)
        expect(sent.map((r) => (r.aggs!['g0'] as { terms: { include: object } }).terms.include)).toEqual(
            [0, 1, 2, 3].map((partition) => ({ partition, num_partitions: 4 }))
        )
        expect(partitioned).toHaveLength(80_001)
        expect(partitioned.at(-1)).toEqual({ code: null, n: 50 })
        expect(partitioned[0]).toEqual({ code: 'k00000', n: 2 })
        sent.length = 0
        const composite = await CODES.aggregate(spec, { maxGroups: 200_000 })
        expect(JSON.stringify(sent[0]!.aggs)).toContain('"composite"')
        expect(partitioned).toEqual(composite)
    }, 120_000)
})

interface Visit {
    id?: string
    area?: string
    young?: number
    old?: number
}

describe.skipIf(!ES_URL)('aggregate — the sum of several fields as one measure (WDC_ES_URL)', () => {
    const index = `wdc_visits_${process.pid}_${Date.now()}`
    const sent: EsSearchRequest[] = []
    let client: Client
    let VISITS: DocQuery<Visit>
    // 60 areas; each visit counts by age band, a band without a value often, both now and then
    const visits: Visit[] = Array.from({ length: 1200 }, (_, i) => ({
        id: String(i),
        area: `a${String(i % 60).padStart(2, '0')}`,
        ...(i % 3 === 0 ? {} : { young: (i * 7) % 23 }),
        ...(i % 5 === 0 ? {} : { old: (i * 11) % 17 })
    }))
    // an area whose visits have neither band
    visits.push({ id: 'x1', area: 'empty' }, { id: 'x2', area: 'empty' })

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
        VISITS = new DocMappingBuilder<Visit>()
            .setIndex(index)
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStr('area')
            .addI32('young')
            .addI32('old')
            .build()
        await VISITS.createIndex()
        await VISITS.bulk(
            visits.map((insert) => ({ insert })),
            { refresh: 'wait_for' }
        )
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    it('sumOf ordered, approximate: one search, a terms ordered by it, the same as adding the two sums', async () => {
        const spec = {
            groupBy: { area: 'area' },
            measures: { ps: Measure.sumOf(['young', 'old']) },
            orderBy: [{ by: 'ps', desc: true }],
            limit: 15
        } as const
        sent.length = 0
        const rows = await VISITS.aggregate(spec, { approximate: true })
        expect(sent).toHaveLength(1)
        expect(sent[0]!.aggs!['t0']).toMatchObject({
            terms: { field: 'area', size: 15, order: [{ 's0.sum': 'desc' }, { _key: 'asc' }] }
        })
        // the two sums, added by the caller
        const apart = await VISITS.aggregate({
            groupBy: { area: 'area' },
            measures: { y: Measure.sum('young'), o: Measure.sum('old') }
        })
        const added = apart.map((r) => ({
            area: r.area,
            ps: r.y === null && r.o === null ? null : Number(r.y ?? 0) + Number(r.o ?? 0)
        }))
        // the terms ranks a group with no value as a sum of 0: the 15 largest, then by the key
        const largest = added
            .filter((r) => r.ps !== null)
            .sort((a, b) => b.ps! - a.ps! || (String(a.area) < String(b.area) ? -1 : 1))
            .slice(0, 15)
        expect(rows).toEqual(largest)
        // read exactly, the groups with no value come first, as in SQL; past them, the same
        const exact = await VISITS.aggregate({ ...spec, limit: 20 })
        expect(exact.slice(0, 5)).toEqual(['a00', 'a15', 'a30', 'a45', 'empty'].map((area) => ({ area, ps: null })))
        expect(exact.slice(5)).toEqual(largest)
        // filtered: only the visits that meet the condition, the same as the two filtered sums
        const odd = { range: { young: { gte: 10 } } }
        const [one] = await VISITS.aggregate({
            measures: { ps: Measure.filtered(Measure.sumOf(['young', 'old']), odd) }
        })
        const [two] = await VISITS.aggregate({
            measures: {
                y: Measure.filtered(Measure.sum('young'), odd),
                o: Measure.filtered(Measure.sum('old'), odd)
            }
        })
        expect(one!.ps).toBe(Number(two!.y) + Number(two!.o))
    })
})
