import { describe, expect, it } from 'vitest'
import { ComparableCriterion, type Criterion } from 'wdc-framework-domain'

import { MemoryTable } from '../table/MemoryTable.js'
import { MemoryQueryBuilder } from './MemoryQueryBuilder.js'

interface Sale {
    id?: number
    price?: number
    amount?: number
}
interface SaleRow {
    id: number
    productId: number | null
    day: Date
    price: number | null
    amount: number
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
        { id: 1, productId: 2, day: d('2026-01-02'), price: 0.1, amount: 1 },
        { id: 2, productId: 1, day: d('2026-01-01'), price: 0.2, amount: 2 },
        { id: 3, productId: 2, day: d('2026-01-01'), price: 0.2, amount: 3 },
        { id: 4, productId: null, day: d('2026-01-02'), price: null, amount: 4 },
        { id: 5, productId: 1, day: d('2026-01-01'), price: 0.7, amount: 5 }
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
        .addCriterion('amount', (r) => r.amount)
        .build()
    return { sales, SALE, d }
}

describe('MemoryAggregate', () => {
    it('groups by keys (null a group of its own, last), counts, sums, min and max', () => {
        const { SALE } = fixture()
        const byProduct = SALE.aggregate()
            .groupBy('productId', (r) => r.productId)
            .count('sales')
            .count('priced', 'price')
            .sum('amount', 'amount')
            .sum('revenue', (r) => (r.price == null ? null : r.price * r.amount), { scale: 2 })
            .min('cheapest', 'price')
            .max('dearest', 'price')
            .build()
        expect(byProduct.fetch(null)).toEqual([
            { productId: 1, sales: 2, priced: 2, amount: 7, revenue: 3.9, cheapest: 0.2, dearest: 0.7 },
            { productId: 2, sales: 2, priced: 2, amount: 4, revenue: 0.7, cheapest: 0.1, dearest: 0.2 },
            { productId: null, sales: 1, priced: 0, amount: 4, revenue: null, cheapest: null, dearest: null }
        ])
    })

    it('filters by the criteria; without keys, one result even over no row', () => {
        const { SALE } = fixture()
        const totals = SALE.aggregate().count('n').sum('amount', 'amount').max('price', 'price').build()
        const big = new SaleCriteria()
        big.amount.ge(3)
        expect(totals.fetch(big)).toEqual([{ n: 3, amount: 12, price: 0.7 }])
        const none = new SaleCriteria()
        none.amount.gt(100)
        expect(totals.fetch(none)).toEqual([{ n: 0, amount: null, price: null }])
        const grouped = SALE.aggregate()
            .groupBy('id', 'id')
            .count('n')
            .build()
        expect(grouped.fetch(none)).toEqual([])
    })

    it('groups dates by instant and orders them; having keeps some groups', () => {
        const { SALE, d } = fixture()
        const byDay = SALE.aggregate()
            .groupBy('day', (r) => r.day)
            .sum('amount', 'amount')
            .having((r) => (r.amount ?? 0) > 5)
            .build()
        const found = byDay.fetch(null)
        expect(found).toEqual([{ day: d('2026-01-01'), amount: 10 }])
        found[0].day!.setTime(0)
        expect(byDay.fetch(null)[0].day).toEqual(d('2026-01-01'))
    })

    it('refuses an unknown field and an alias declared twice', () => {
        const { SALE } = fixture()
        expect(() => SALE.aggregate().sum('x', 'nope').build().fetch(null)).toThrow(/not a scalar field/)
        expect(() => SALE.aggregate().count('n').count('n')).toThrow(/twice/)
        expect(() => SALE.aggregate().build()).toThrow(/nothing/)
    })
})
