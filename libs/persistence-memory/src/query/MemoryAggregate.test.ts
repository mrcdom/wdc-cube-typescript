import { describe, expect, it } from 'vitest'
import { ComparableCriterion, type Criterion } from 'wdc-persistence-domain'

import { MemoryTable } from '../table/MemoryTable.js'
import { Measure } from './MemoryAggregate.js'
import { MemoryQueryBuilder } from './MemoryQueryBuilder.js'

interface Sale {
    id?: number
    price?: number
    amount?: number
    cost?: string
}
interface SaleRow {
    id: number
    productId: number | null
    day: Date
    price: number | null
    amount: number
    cost: string | null
}

class SaleCriteria {
    readonly amount = new ComparableCriterion<SaleCriteria, number>(this, 'amount')
    criterions() {
        return [this.amount] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return []
    }
}

function fixture() {
    const sales = new MemoryTable<SaleRow>({ name: 'sale', key: (r) => r.id })
    const d = (iso: string) => new Date(`${iso}T00:00:00Z`)
    sales.insertAll([
        { id: 1, productId: 2, day: d('2026-01-02'), price: 0.1, amount: 1, cost: '0.10' },
        { id: 2, productId: 1, day: d('2026-01-01'), price: 0.2, amount: 2, cost: '10.25' },
        { id: 3, productId: 2, day: d('2026-01-01'), price: 0.2, amount: 3, cost: '9.5' },
        { id: 4, productId: null, day: d('2026-01-02'), price: null, amount: 4, cost: null },
        { id: 5, productId: 1, day: d('2026-01-01'), price: 0.7, amount: 5, cost: '0.20' }
    ])
    const SALE = new MemoryQueryBuilder<Sale, SaleRow>()
        .setTable(sales)
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addF64(
            'price',
            (b) => b.price,
            (b, v) => (b.price = v),
            (r) => r.price
        )
        .addI32(
            'amount',
            (b) => b.amount,
            (b, v) => (b.amount = v),
            (r) => r.amount
        )
        .addDec(
            'cost',
            (b) => b.cost,
            (b, v) => (b.cost = v),
            (r) => r.cost
        )
        .addCriterion('amount', (r) => r.amount)
        .build()
    return { sales, SALE, d }
}

describe('MemoryQuery.aggregate', () => {
    it('groups by keys (null a group of its own, last), counts, sums, averages, min and max', () => {
        const { SALE } = fixture()
        const byProduct = SALE.aggregate({
            groupBy: { productId: (r) => r.productId },
            measures: {
                sales: Measure.count(),
                prices: Measure.countDistinct('price'),
                amount: Measure.sum('amount'),
                revenue: Measure.sum((r) => (r.price == null ? null : r.price * r.amount), { scale: 2 }),
                average: Measure.avg('amount'),
                cheapest: Measure.min('price'),
                dearest: Measure.max('price')
            }
        })
        expect(byProduct).toEqual([
            {
                productId: 1,
                sales: 2,
                prices: 2,
                amount: 7,
                revenue: 3.9,
                average: 3.5,
                cheapest: 0.2,
                dearest: 0.7
            },
            {
                productId: 2,
                sales: 2,
                prices: 2,
                amount: 4,
                revenue: 0.7,
                average: 2,
                cheapest: 0.1,
                dearest: 0.2
            },
            {
                productId: null,
                sales: 1,
                prices: 0,
                amount: 4,
                revenue: null,
                average: 4,
                cheapest: null,
                dearest: null
            }
        ])
    })

    it('filters by the criteria or a row condition; without keys, one result even over no row', () => {
        const { SALE } = fixture()
        const measures = { n: Measure.count(), amount: Measure.sum('amount'), price: Measure.max('price') }
        const big = new SaleCriteria()
        big.amount.ge(3)
        expect(SALE.aggregate({ measures, where: big })).toEqual([{ n: 3, amount: 12, price: 0.7 }])
        expect(SALE.aggregate({ measures, where: (r) => r.amount >= 3 })).toEqual([{ n: 3, amount: 12, price: 0.7 }])
        const none = new SaleCriteria()
        none.amount.gt(100)
        expect(SALE.aggregate({ measures, where: none })).toEqual([{ n: 0, amount: null, price: null }])
        expect(SALE.aggregate({ groupBy: { id: 'id' }, measures: { n: Measure.count() }, where: none })).toEqual([])
    })

    it('sums decimals exactly, as text; orders by a measure, descending', () => {
        const { SALE } = fixture()
        expect(SALE.aggregate({ measures: { cost: Measure.sum('cost'), top: Measure.max('cost') } })).toEqual([
            { cost: '20.05', top: '10.25' }
        ])
        expect(
            SALE.aggregate({
                groupBy: { productId: (r) => r.productId },
                measures: { amount: Measure.sum('amount') },
                orderBy: [{ by: 'amount', desc: true }, { by: 'productId' }]
            })
        ).toEqual([
            { productId: 1, amount: 7 },
            { productId: 2, amount: 4 },
            { productId: null, amount: 4 }
        ])
    })

    it('groups dates by instant and orders them; having keeps some groups', () => {
        const { SALE, d } = fixture()
        const byDay = () =>
            SALE.aggregate({
                groupBy: { day: (r) => r.day },
                measures: { amount: Measure.sum('amount') },
                having: (r) => ((r.amount as number | null) ?? 0) > 5
            })
        const found = byDay()
        expect(found).toEqual([{ day: d('2026-01-01'), amount: 10 }])
        ;(found[0].day as Date).setTime(0)
        expect(byDay()[0].day).toEqual(d('2026-01-01'))
    })

    it('refuses an unknown field, a name declared twice and an empty spec', () => {
        const { SALE } = fixture()
        expect(() => SALE.aggregate({ measures: { x: Measure.sum('nope') } })).toThrow(/not a scalar field/)
        expect(() => SALE.aggregate({ groupBy: { n: 'id' }, measures: { n: Measure.count() } })).toThrow(/twice/)
        expect(() => SALE.aggregate({})).toThrow(/nothing/)
    })
})
