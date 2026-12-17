/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { beforeAll, describe, expect, it } from 'vitest'
import {
    Group,
    InvalidRequestException,
    Measure,
    ResultTooLargeException,
    UnsupportedOperationException
} from 'wdc-persistence-domain'
import {
    DocElementBuilder,
    DocMappingBuilder,
    type DocQuery,
    type EsExecutor,
    type EsSearchRequest
} from 'wdc-persistence-elastic'

import { oramaExecutor } from './OramaExecutor.js'

// The aggregate over Orama, beyond the catalog suite: the scenarios of the Elasticsearch aggregate tests over the same
// seeds — periods of a date, several keys, the pages of the composite aggregation, the keys read by terms, an exact
// distinct count, the elements of a nested list, cases, partitions, first and last, the approximate top-N, sumOf —
// each answer checked against the same computation over the seed, in JavaScript, and against the other way the
// library reads it (composite or terms, exact or approximate).

/** An executor that keeps the searches it is sent. */
function recording(base: EsExecutor, sent: EsSearchRequest[]): EsExecutor {
    return {
        ...base,
        search(request) {
            sent.push(request)
            return base.search(request)
        }
    }
}

const round2 = (n: number) => Math.round(n * 100) / 100

interface Sale {
    id?: string
    day?: string
    region?: string
    customer?: string
    amount?: number
    price?: string
}

interface Row {
    id: string
    day: string
    region: string | null
    customer: string
    amount: number | null
}

/** The seed of the Elasticsearch tests: 1500 sales over 2024–2025, a tenth without region, some without amount. */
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

function salesDocs(executor: EsExecutor, required = false): DocQuery<Sale> {
    // prettier-ignore
    return new DocMappingBuilder<Sale>()
        .setIndex('sales')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr ('id')
        .addDate('day',      'day',      { format: 'yyyy-MM-dd', required })
        .addStr ('region')
        .addStr ('customer', 'customer', { required })
        .addF64 ('amount',   'amount',   { required })
        .addDec ('price',    'price',    { scale: 2 })
        .build()
}

describe('aggregate — Orama: sales', () => {
    const sales = makeSales()
    const sent: EsSearchRequest[] = []
    let base: EsExecutor
    let SALES: DocQuery<Sale>

    beforeAll(async () => {
        base = oramaExecutor()
        SALES = salesDocs(recording(base, sent))
        await SALES.createIndex()
        await SALES.bulk(
            sales.map((s) => ({
                insert: {
                    ...(Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null)) as Sale),
                    ...(s.amount === null ? {} : { price: s.amount.toFixed(2) })
                }
            }))
        )
    })

    it('by month and by year: the first day of each period, the sum null where no amount', async () => {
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
        const days = await SALES.aggregate({ groupBy: { day: Group.day('day') }, measures: { n: Measure.count() } })
        expect(days.reduce((n, r) => n + (r.n as number), 0)).toBe(sales.length)
        expect(days.map((r) => r.day)).toEqual([...new Set(sales.map((s) => s.day))].sort())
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
        // every page of 7 read, the last one short: as many searches as Elasticsearch takes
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

    it('more groups than it may read are refused; min and max of a date in its format; a decimal keeps its scale', async () => {
        await expect(
            SALES.aggregate({ groupBy: { customer: 'customer' }, measures: { n: Measure.count() } }, { maxGroups: 100 })
        ).rejects.toBeInstanceOf(ResultTooLargeException)
        const days = sales.map((s) => s.day).sort()
        expect(await SALES.aggregate({ measures: { first: Measure.min('day'), last: Measure.max('day') } })).toEqual([
            { first: days[0], last: days.at(-1) }
        ])
        const priced = sales.filter((s) => s.amount !== null && s.region === 'north')
        const [north] = await SALES.aggregate({
            measures: { total: Measure.sum('price'), avg: Measure.avg('price', { scale: 2 }) },
            where: { term: { region: 'north' } }
        })
        const cents = priced.reduce((n, s) => n + Math.round(s.amount! * 100), 0)
        expect(north).toEqual({ total: (cents / 100).toFixed(2), avg: round2(cents / 100 / priced.length) })
    })

    it('terms and date_histogram answer as the composite does: nulls, order, top-N, per; required fields', async () => {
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
        const REQUIRED = salesDocs(base, true)
        const where = { exists: { field: 'amount' } }
        const nothing = { range: { amount: { gt: 1e9 } } }
        for (const spec of [
            { groupBy: { month: Group.month('day') }, measures, where },
            { groupBy: { month: Group.month('day'), region: 'region' }, measures, where, orderBy: [{ by: 'n' }] },
            { measures, where },
            { measures, where: nothing },
            { groupBy: { month: Group.month('day') }, measures, where: nothing }
        ]) {
            expect(await REQUIRED.aggregate(spec as never, { groupsPerKey: 10 })).toEqual(
                await SALES.aggregate(spec as never, { groupsPerKey: 10 })
            )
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

    it('a key past the buckets of a response: read by partitions of its terms, the same as the composite', async () => {
        const spec = { groupBy: { customer: 'customer' }, measures: { n: Measure.count() } } as const
        sent.length = 0
        const partitioned = await SALES.aggregate(spec, { groupsPerKey: 70_000, maxGroups: 100_000 })
        expect(sent.map((r) => (r.aggs!['g0'] as { terms: { include?: object } }).terms.include)).toEqual([
            { partition: 0, num_partitions: 2 },
            { partition: 1, num_partitions: 2 }
        ])
        expect(partitioned).toEqual(await SALES.aggregate(spec))
        expect(partitioned).toHaveLength(new Set(sales.map((s) => s.customer)).size)
    })

    it('ranges and cases: each in its declared order, the null group last; a case without a pattern', async () => {
        const bands = Group.ranges('amount', { low: { to: 25 }, mid: { from: 25, to: 75 }, high: { from: 75 } })
        const band = (a: number | null) => (a === null ? null : a < 25 ? 'low' : a < 75 ? 'mid' : 'high')
        const count = (pick: (s: Row) => string | null) => {
            const counts = new Map<string | null, number>()
            for (const s of sales) counts.set(pick(s), (counts.get(pick(s)) ?? 0) + 1)
            return counts
        }
        const byBand = count((s) => band(s.amount))
        expect(await SALES.aggregate({ groupBy: { band: bands }, measures: { n: Measure.count() } })).toEqual(
            ['low', 'mid', 'high', null].map((b) => ({ band: b, n: byBand.get(b) })).filter((r) => r.n !== undefined)
        )
        const cases = Group.cases({
            north: { term: { region: 'north' } },
            big: { range: { amount: { gte: 90 } } },
            early: { range: { day: { lt: '2024-02-01', format: 'yyyy-MM-dd' } } }
        })
        const caseOf = (s: Row) =>
            s.region === 'north'
                ? 'north'
                : s.amount !== null && s.amount >= 90
                  ? 'big'
                  : s.day < '2024-02-01'
                    ? 'early'
                    : null
        const byCase = count(caseOf)
        expect(await SALES.aggregate({ groupBy: { kind: cases }, measures: { n: Measure.count() } })).toEqual(
            ['north', 'big', 'early', null].map((k) => ({ kind: k, n: byCase.get(k) }))
        )
    })

    it('the approximate top-N: one terms ordered by the measure, the same as the exact one on one index', async () => {
        for (const by of ['n', 'total', 'low'] as const) {
            const spec = {
                groupBy: { region: 'region' },
                measures: {
                    n: Measure.count(),
                    total: Measure.sum('amount', { scale: 2 }),
                    low: Measure.min('amount')
                },
                orderBy: [{ by, desc: true }],
                limit: 3
            }
            sent.length = 0
            const approximate = await SALES.aggregate(spec, { approximate: true })
            expect(sent).toHaveLength(1)
            expect(approximate).toEqual(await SALES.aggregate(spec))
        }
        const per = {
            groupBy: { region: 'region', customer: 'customer' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'n' as const, desc: true }],
            limit: 3,
            per: ['region' as const]
        }
        // every region (4 and the null one), the 3 customers of each with the most sales: the exact answer
        expect(await SALES.aggregate(per, { approximate: { limits: { region: 4 } } })).toEqual(
            await SALES.aggregate(per)
        )
    })
})

// The elements of a nested list, cases over them, first and last over instants, partitions of a distinct count: the
// orders of the Elasticsearch tests.
interface Item {
    sku?: string
    qty?: number
}

interface Order {
    id?: string
    region?: string
    customer?: string
    placed?: Date
    items?: Item[]
}

interface OrderRow {
    id: string
    region: string | null
    customer: string
    placed: Date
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
        placed: new Date(Date.UTC(2024, 0, 1) + i * 3_600_000 + Math.floor(next() * 3_000_000)),
        items: Array.from({ length: Math.floor(next() * 4) }, () => ({
            sku: `k${Math.floor(next() * 12)}`,
            qty: 1 + Math.floor(next() * 5)
        }))
    }))
}

describe('aggregate — Orama: the elements of a nested list, instants, partitions', () => {
    const orders = makeOrders()
    const sent: EsSearchRequest[] = []
    let ORDERS: DocQuery<Order>

    beforeAll(async () => {
        // prettier-ignore
        const ITEM = new DocElementBuilder<Item>()
            .setBeanFactory(() => ({}))
            .addStr('sku')
            .addI32('qty')
            .build()
        const executor = recording(oramaExecutor(), sent)
        ORDERS = new DocMappingBuilder<Order>()
            .setIndex('orders')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStr('region')
            .addStr('customer', 'customer', { partitions: { path: 'customer_part', count: 8 } })
            .addOdt('placed')
            .addNestedList('items', { QUERY: ITEM, conditions: () => null })
            .build()
        await ORDERS.createIndex()
        await ORDERS.bulk(
            orders.map((o) => ({
                insert: Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Order
            }))
        )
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
        const big = ORDERS.nested('items').where({ range: { 'items.qty': { gte: 3 } } })
        expect(await ORDERS.aggregate({ ...spec, where: big })).toEqual(of((i) => i.qty >= 3))
        const [all] = await ORDERS.aggregate({
            measures: { n: Measure.count(), qty: Measure.sum('items.qty'), skus: Measure.countDistinct('items.sku') },
            where: big
        })
        const items = orders.flatMap((o) => o.items).filter((i) => i.qty >= 3)
        expect(all).toEqual({
            n: items.length,
            qty: items.reduce((a, i) => a + i.qty, 0),
            skus: new Set(items.map((i) => i.sku)).size
        })
        // the documents of a region, and all of their items
        const north = orders.filter((o) => o.region === 'north').flatMap((o) => o.items)
        const [own] = await ORDERS.aggregate({
            measures: { n: Measure.count(), most: Measure.max('items.qty') },
            where: { term: { region: 'north' } }
        })
        expect(own).toEqual({ n: north.length, most: Math.max(...north.map((i) => i.qty)) })
        // the bounded key read by terms answers as the composite does
        const top = { ...spec, where: big, orderBy: [{ by: 'qty' as const, desc: true }], limit: 5 }
        expect(await ORDERS.aggregate(top, { groupsPerKey: 20 })).toEqual(await ORDERS.aggregate(top))
        // a top-N of the skus within each quantity: per over the elements
        const perQty = await ORDERS.aggregate({
            groupBy: { qty: 'items.qty', sku: 'items.sku' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'qty' }, { by: 'n', desc: true }],
            limit: 2,
            per: ['qty']
        })
        const expected = [1, 2, 3, 4, 5].flatMap((qty) => {
            const counts = new Map<string, number>()
            for (const i of orders.flatMap((o) => o.items).filter((i) => i.qty === qty)) {
                counts.set(i.sku, (counts.get(i.sku) ?? 0) + 1)
            }
            return [...counts.entries()]
                .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
                .slice(0, 2)
                .map(([sku, n]) => ({ qty, sku, n }))
        })
        expect(perQty).toEqual(expected)
        await expect(
            ORDERS.aggregate({ groupBy: { region: 'region', sku: 'items.sku' }, measures: { n: Measure.count() } })
        ).rejects.toBeInstanceOf(InvalidRequestException)
    })

    it('by case over the elements of a nested list: each element in the first case it meets', async () => {
        const size = Group.cases({
            big: ORDERS.nested('items').where({ range: { 'items.qty': { gte: 3 } } }),
            one: { term: { 'items.qty': 1 } }
        })
        const items = orders.flatMap((o) => o.items)
        const sum = (list: typeof items) => ({ n: list.length, qty: list.reduce((a, i) => a + i.qty, 0) })
        const rest = items.filter((i) => i.qty !== 1 && i.qty < 3)
        expect(
            await ORDERS.aggregate({
                groupBy: { size },
                measures: { n: Measure.count(), qty: Measure.sum('items.qty') }
            })
        ).toEqual([
            { size: 'big', ...sum(items.filter((i) => i.qty >= 3)) },
            { size: 'one', ...sum(items.filter((i) => i.qty === 1)) },
            ...(rest.length > 0 ? [{ size: null, ...sum(rest) }] : [])
        ])
    })

    it('a distinct count by partitions, in the same reading as the groups', async () => {
        sent.length = 0
        expect(
            await ORDERS.aggregate({
                groupBy: { region: 'region' },
                measures: { customers: Measure.countDistinct('customer') }
            })
        ).toEqual(
            ['east', 'north', 'south', 'west', null].map((region) => ({
                region,
                customers: new Set(orders.filter((o) => o.region === region).map((o) => o.customer)).size
            }))
        )
        expect(sent).toHaveLength(1)
        expect(JSON.stringify(sent[0]!.aggs)).toContain('"cardinality"')
    })

    it('first and last over instants, ranges of instants, and a top-N per region', async () => {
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
        const cut = Date.UTC(2024, 0, 15)
        expect(
            await ORDERS.aggregate({
                groupBy: {
                    half: Group.ranges('placed', {
                        first: { to: '2024-01-15T00:00:00Z' },
                        then: { from: '2024-01-15T00:00:00Z' }
                    })
                },
                measures: { n: Measure.count() }
            })
        ).toEqual([
            { half: 'first', n: orders.filter((o) => o.placed.getTime() < cut).length },
            { half: 'then', n: orders.filter((o) => o.placed.getTime() >= cut).length }
        ])
        const rows = await ORDERS.aggregate({
            groupBy: { region: 'region', customer: 'customer' },
            measures: { n: Measure.count() },
            orderBy: [{ by: 'region' }, { by: 'n', desc: true }],
            limit: 3,
            per: ['region']
        })
        expect(rows).toEqual(
            regions.flatMap((region) => {
                const counts = new Map<string, number>()
                for (const o of ofRegion(region)) counts.set(o.customer, (counts.get(o.customer) ?? 0) + 1)
                return [...counts.entries()]
                    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
                    .slice(0, 3)
                    .map(([customer, n]) => ({ region, customer, n }))
            })
        )
    })
})

describe('aggregate — Orama: sumOf', () => {
    interface Visit {
        id?: string
        area?: string
        young?: number
        old?: number
    }
    const visits: Visit[] = Array.from({ length: 1200 }, (_, i) => ({
        id: String(i),
        area: `a${String(i % 60).padStart(2, '0')}`,
        ...(i % 3 === 0 ? {} : { young: (i * 7) % 23 }),
        ...(i % 5 === 0 ? {} : { old: (i * 11) % 17 })
    }))
    visits.push({ id: 'x1', area: 'empty' }, { id: 'x2', area: 'empty' })
    let VISITS: DocQuery<Visit>

    beforeAll(async () => {
        const executor = oramaExecutor()
        VISITS = new DocMappingBuilder<Visit>()
            .setIndex('visits')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStr('area')
            .addI32('young')
            .addI32('old')
            .build()
        await VISITS.createIndex()
        await VISITS.bulk(visits.map((insert) => ({ insert })))
    })

    it('the sum of two fields as one measure, exact and approximate, and filtered', async () => {
        const spec = {
            groupBy: { area: 'area' },
            measures: { ps: Measure.sumOf(['young', 'old']) },
            orderBy: [{ by: 'ps', desc: true }],
            limit: 15
        } as const
        const apart = await VISITS.aggregate({
            groupBy: { area: 'area' },
            measures: { y: Measure.sum('young'), o: Measure.sum('old') }
        })
        const added = apart.map((r) => ({
            area: r.area,
            ps: r.y === null && r.o === null ? null : Number(r.y ?? 0) + Number(r.o ?? 0)
        }))
        const largest = added
            .filter((r) => r.ps !== null)
            .sort((a, b) => b.ps! - a.ps! || (String(a.area) < String(b.area) ? -1 : 1))
            .slice(0, 15)
        // the terms ranks a group with no value as a sum of 0: the 15 largest
        expect(await VISITS.aggregate(spec, { approximate: true })).toEqual(largest)
        // read exactly, the groups with no value come first, as in SQL
        const exact = await VISITS.aggregate({ ...spec, limit: 20 })
        expect(exact.slice(0, 5)).toEqual(['a00', 'a15', 'a30', 'a45', 'empty'].map((area) => ({ area, ps: null })))
        expect(exact.slice(5)).toEqual(largest)
        const odd = { range: { young: { gte: 10 } } }
        const [one] = await VISITS.aggregate({
            measures: { ps: Measure.filtered(Measure.sumOf(['young', 'old']), odd) }
        })
        const [two] = await VISITS.aggregate({
            measures: { y: Measure.filtered(Measure.sum('young'), odd), o: Measure.filtered(Measure.sum('old'), odd) }
        })
        expect(one!.ps).toBe(Number(two!.y) + Number(two!.o))
    })
})

describe('aggregate — Orama: refused by name', () => {
    it('a map tile, a script other than sumOf, a time zone, a reverse_nested', async () => {
        const executor = oramaExecutor()
        interface Place {
            id?: string
            point?: { lat: number; lon: number }
            day?: string
        }
        const PLACES = new DocMappingBuilder<Place>()
            .setIndex('places')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addGeoPoint('point')
            .addDate('day', 'day', { format: 'yyyy-MM-dd' })
            .build()
        await PLACES.createIndex()
        await PLACES.bulk([{ insert: { id: 'p1', point: { lat: 1, lon: 2 }, day: '2024-01-02' } }])
        await expect(
            PLACES.aggregate({ groupBy: { tile: Group.tile('point', 5) }, measures: { n: Measure.count() } })
        ).rejects.toThrow(UnsupportedOperationException)
        const search = (aggs: object) => executor.search({ index: 'places', size: 0, aggs: aggs as never })
        await expect(search({ s: { sum: { script: { source: 'doc.x.value * 2' } } } })).rejects.toThrow(/no Painless/)
        await expect(
            search({
                h: { date_histogram: { field: 'day', calendar_interval: 'day', time_zone: 'America/Sao_Paulo' } }
            })
        ).rejects.toThrow(/time zone/)
        await expect(search({ r: { reverse_nested: {} } })).rejects.toThrow(/reverse_nested/)
        // a day of the week as Elasticsearch writes it, the periods between filled
        const answer = await search({
            h: { date_histogram: { field: 'day', calendar_interval: 'week', format: 'yyyy-MM-dd' } }
        })
        expect(answer.aggregations).toEqual({
            h: { buckets: [{ key_as_string: '2024-01-01', key: Date.UTC(2024, 0, 1), doc_count: 1 }] }
        })
    })
})

// The size of the aggregates a page asks for, over the indexes of a pet shop's browser build: 5 000 products with 4
// stock levels, and 20 000 lean sales with their items and payments. Each answer checked against JavaScript; the times
// logged, with loose bounds — a regression by an order of magnitude fails, a slow machine does not.

/** A small deterministic generator (mulberry32). */
function random(seed: number): () => number {
    let a = seed
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

interface Stocked {
    id?: string
    name?: string
    category?: string
    brand?: string
    price?: string
    levels?: { unitId?: number; quantity?: number; minimum?: number; status?: string }[]
}

interface LeanSale {
    id?: string
    day?: string
    unitId?: number
    status?: string
    total?: string
    items?: { product?: string; category?: string; qty?: number; amount?: string }[]
    payments?: { method?: string; amount?: string }[]
}

const CATEGORIES = Array.from({ length: 20 }, (_, i) => `cat${String(i).padStart(2, '0')}`)
const METHODS = ['CARD', 'CASH', 'PIX', 'VOUCHER']

function makeStocked(count: number): Stocked[] {
    const next = random(3)
    return Array.from({ length: count }, (_, i) => ({
        id: `p${String(i).padStart(5, '0')}`,
        name: `Product ${i}`,
        category: CATEGORIES[i % CATEGORIES.length],
        brand: `brand${Math.floor(next() * 60)}`,
        price: (1 + Math.floor(next() * 50000) / 100).toFixed(2),
        levels: [1, 2, 3, 4].map((unitId) => ({
            unitId,
            quantity: Math.floor(next() * 40),
            minimum: Math.floor(next() * 8),
            status: ['OK', 'LOW', 'OUT'][Math.floor(next() * 3)]
        }))
    }))
}

function makeSalesOf(count: number, products: readonly Stocked[]): LeanSale[] {
    const next = random(5)
    const start = Date.UTC(2025, 0, 1)
    return Array.from({ length: count }, (_, i) => {
        const items = Array.from({ length: 2 + Math.floor(next() * 2) }, () => {
            const p = products[Math.floor(next() * products.length)]!
            const qty = 1 + Math.floor(next() * 4)
            return { product: p.id, category: p.category, qty, amount: (qty * Number(p.price)).toFixed(2) }
        })
        const cents = items.reduce((n, it) => n + Math.round(Number(it.amount) * 100), 0)
        const split = next() < 0.3 ? Math.floor(cents / 2) : cents
        const payments = [
            { method: METHODS[Math.floor(next() * METHODS.length)], amount: (split / 100).toFixed(2) },
            ...(split === cents
                ? []
                : [
                      {
                          method: METHODS[Math.floor(next() * METHODS.length)],
                          amount: ((cents - split) / 100).toFixed(2)
                      }
                  ])
        ]
        return {
            id: `s${String(i).padStart(6, '0')}`,
            day: new Date(start + Math.floor(next() * 90) * DAY_MS).toISOString().slice(0, 10),
            unitId: 1 + Math.floor(next() * 5),
            status: next() < 0.9 ? 'PAID' : 'CANCELLED',
            total: (cents / 100).toFixed(2),
            items,
            payments
        }
    })
}

const DAY_MS = 86_400_000

/** The time of a call, in milliseconds, and its answer. */
async function timed<T>(run: () => Promise<T>): Promise<[T, number]> {
    const t = performance.now()
    const answer = await run()
    return [answer, performance.now() - t]
}

describe('aggregate — Orama: the size of a pet shop', () => {
    it('5 000 products with 4 levels, 20 000 sales with items and payments: the aggregates of a page', async () => {
        const gc = (globalThis as { gc?: () => void }).gc
        const products = makeStocked(5000)
        const sales = makeSalesOf(20_000, products)
        const executor = oramaExecutor({ maxDocuments: 20_000 })
        // prettier-ignore
        const LEVEL = new DocElementBuilder<NonNullable<Stocked['levels']>[number]>()
            .setBeanFactory(() => ({}))
            .addI32('unitId', 'unit_id')
            .addI32('quantity')
            .addI32('minimum')
            .addStr('status')
            .build()
        const PRODUCTS = new DocMappingBuilder<Stocked>()
            .setIndex('products')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addStr('name')
            .addStr('category')
            .addStr('brand')
            .addDec('price', 'price', { scale: 2 })
            .addNestedList('levels', LEVEL)
            .build()
        // prettier-ignore
        const ITEM = new DocElementBuilder<NonNullable<LeanSale['items']>[number]>()
            .setBeanFactory(() => ({}))
            .addStr('product')
            .addStr('category')
            .addI32('qty')
            .addDec('amount', 'amount', { scale: 2 })
            .build()
        // prettier-ignore
        const PAYMENT = new DocElementBuilder<NonNullable<LeanSale['payments']>[number]>()
            .setBeanFactory(() => ({}))
            .addStr('method')
            .addDec('amount', 'amount', { scale: 2 })
            .build()
        const SALES = new DocMappingBuilder<LeanSale>()
            .setIndex('sales')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addDate('day', 'day', { format: 'yyyy-MM-dd' })
            .addI32('unitId', 'unit_id')
            .addStr('status')
            .addDec('total', 'total', { scale: 2 })
            .addNestedList('items', ITEM)
            .addNestedList('payments', PAYMENT)
            .build()
        await PRODUCTS.createIndex()
        await SALES.createIndex()
        gc?.()
        const heap = process.memoryUsage().heapUsed
        const [, productsIndexed] = await timed(() => PRODUCTS.bulk(products.map((insert) => ({ insert }))))
        const [, salesIndexed] = await timed(async () => {
            for (let from = 0; from < sales.length; from += 10_000) {
                await SALES.bulk(sales.slice(from, from + 10_000).map((insert) => ({ insert })))
            }
        })
        gc?.()
        const used = (process.memoryUsage().heapUsed - heap) / 2 ** 20

        const paid = { term: { status: 'PAID' } }
        const cents = (text: string | undefined) => Math.round(Number(text) * 100)
        const times: { [what: string]: number } = {}

        // totals by day over the 90 days, of the sales paid
        const [byDay, dayTime] = await timed(() =>
            SALES.aggregate({
                groupBy: { day: Group.day('day') },
                measures: { n: Measure.count(), total: Measure.sum('total') },
                where: paid
            })
        )
        times['totals by day (90)'] = dayTime
        const days = new Map<string, number>()
        for (const s of sales) if (s.status === 'PAID') days.set(s.day!, (days.get(s.day!) ?? 0) + cents(s.total))
        expect(byDay).toHaveLength(90)
        expect(byDay.map((r) => cents(r.total as string))).toEqual(
            [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c)
        )
        const [byDayNative, dayNativeTime] = await timed(() =>
            SALES.aggregate(
                {
                    groupBy: { day: Group.day('day') },
                    measures: { n: Measure.count(), total: Measure.sum('total') },
                    where: paid
                },
                { groupsPerKey: 100 }
            )
        )
        times['totals by day (90), date_histogram'] = dayNativeTime
        expect(byDayNative).toEqual(byDay)

        // by payment method: the elements of a nested list
        const [byMethod, methodTime] = await timed(() =>
            SALES.aggregate({
                groupBy: { method: 'payments.method' },
                measures: { n: Measure.count(), amount: Measure.sum('payments.amount') }
            })
        )
        times['by payment method'] = methodTime
        const methods = new Map<string, number>()
        for (const p of sales.flatMap((s) => s.payments!)) {
            methods.set(p.method!, (methods.get(p.method!) ?? 0) + cents(p.amount))
        }
        expect(byMethod.map((r) => [r.method, cents(r.amount as string)])).toEqual(
            [...methods.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
        )

        // the 10 products most sold of each category: a top-N within a top-N, over the items
        const topSpec = {
            groupBy: { category: 'items.category', product: 'items.product' },
            measures: { qty: Measure.sum('items.qty') },
            orderBy: [{ by: 'category' as const }, { by: 'qty' as const, desc: true }],
            limit: 10,
            per: ['category' as const]
        }
        const [top, topTime] = await timed(() => SALES.aggregate(topSpec))
        times['top 10 products per category'] = topTime
        const sold = new Map<string, Map<string, number>>()
        for (const it of sales.flatMap((s) => s.items!)) {
            const of = sold.get(it.category!) ?? new Map<string, number>()
            of.set(it.product!, (of.get(it.product!) ?? 0) + it.qty!)
            sold.set(it.category!, of)
        }
        expect(top).toEqual(
            [...sold.keys()].sort().flatMap((category) =>
                [...sold.get(category)!.entries()]
                    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
                    .slice(0, 10)
                    .map(([product, qty]) => ({ category, product, qty }))
            )
        )
        const [approximate, approximateTime] = await timed(() =>
            SALES.aggregate(
                { ...topSpec, orderBy: [{ by: 'qty', desc: true }] },
                { approximate: { limits: { category: 20 } } }
            )
        )
        times['top 10 products per category, approximate'] = approximateTime
        expect(approximate).toHaveLength(200)

        // facets as terms: the products by category and by brand, the prices in bands, the levels by status
        const [facets, facetsTime] = await timed(() =>
            Promise.all([
                PRODUCTS.aggregate(
                    { groupBy: { category: 'category' }, measures: { n: Measure.count() } },
                    { groupsPerKey: 50 }
                ),
                PRODUCTS.aggregate(
                    { groupBy: { brand: 'brand' }, measures: { n: Measure.count() } },
                    { groupsPerKey: 100 }
                ),
                PRODUCTS.aggregate({
                    groupBy: {
                        band: Group.ranges('price', {
                            low: { to: 50 },
                            mid: { from: 50, to: 200 },
                            high: { from: 200 }
                        })
                    },
                    measures: { n: Measure.count() }
                }),
                PRODUCTS.aggregate({
                    groupBy: { status: 'levels.status' },
                    measures: { n: Measure.count(), qty: Measure.sum('levels.quantity') },
                    where: PRODUCTS.nested('levels').where({ term: { 'levels.unit_id': 2 } })
                })
            ])
        )
        times['facets: category, brand, price bands, stock by status'] = facetsTime
        expect(facets[0]).toHaveLength(20)
        expect(facets[1].reduce((n, r) => n + (r.n as number), 0)).toBe(5000)
        expect(facets[2].reduce((n, r) => n + (r.n as number), 0)).toBe(5000)
        expect(facets[3].reduce((n, r) => n + (r.n as number), 0)).toBe(5000)
        const [, distinctTime] = await timed(() => SALES.distinctValues('unitId', paid, { limit: 10 }))
        times['distinct values of the unit, paid'] = distinctTime

        console.info(
            `orama aggregates: 5000 products × 4 levels indexed in ${productsIndexed.toFixed(0)} ms, 20000 sales in ` +
                `${salesIndexed.toFixed(0)} ms, ~${used.toFixed(0)} MB of heap${gc === undefined ? ' (no gc)' : ''}\n` +
                Object.entries(times)
                    .map(([what, ms]) => `  ${what}: ${ms.toFixed(0)} ms`)
                    .join('\n')
        )
        for (const ms of Object.values(times)) expect(ms).toBeLessThan(10_000)
    }, 300_000)
})
