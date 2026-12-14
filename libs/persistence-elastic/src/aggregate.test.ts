/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Client } from '@elastic/elasticsearch'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Group, InvalidRequestException, Measure, ResultTooLargeException } from 'wdc-persistence-domain'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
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

function salesDocs(index: string, executor: EsExecutor): DocQuery<Sale> {
    // prettier-ignore
    return new DocMappingBuilder<Sale>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr ('id')
        .addDate('day', 'day', { format: 'yyyy-MM-dd' })
        .addStr ('region')
        .addStr ('customer')
        .addF64 ('amount')
        .build()
}

const round2 = (n: number) => Math.round(n * 100) / 100

describe.skipIf(!ES_URL)('aggregate — Elasticsearch (WDC_ES_URL)', () => {
    const index = `wdc_sales_${process.pid}_${Date.now()}`
    const sales = makeSales()
    const sent: EsSearchRequest[] = []
    let client: Client
    let SALES: DocQuery<Sale>

    beforeAll(async () => {
        client = new Client({ node: ES_URL })
        const base = elasticExecutor(client)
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
})
