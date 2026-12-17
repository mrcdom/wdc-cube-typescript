/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    ProjectionValues,
    TextCriterion,
    type Criteria,
    type Criterion,
    type ReadOnlyRepository,
    type Slice
} from 'wdc-persistence-domain'

import { assert } from './assert.js'
import type { ConformanceCheck } from './checks.js'

// The stock suite: products with their stock level per unit — a child table in SQL, a nested list in a search
// engine — read "for a unit": filtered by a condition on the unit's level, ordered by the unit's stock. The checks
// every backend answers alike, SQL being the reference: a correlated subquery over the levels.

const PV = ProjectionValues.INSTANCE

type AnyCriterion = Criterion<unknown, unknown>

/** The stock of a product in one unit. A product may have no level in a unit, or (in this suite) two. */
export interface StockLevel {
    unitId?: number
    quantity?: number
    minimum?: number
    status?: string
}

/** A product with its stock levels. */
export interface StockedProduct {
    id?: number
    name?: string
    levels?: StockLevel[]
}

/**
 * The orders "for a unit" (`StockCriteria.unit`), each followed by the key:
 *
 * - by the unit's stock — the quantities of its levels summed — a product with no level there as SQL's `NULL` (last
 *   ascending, first descending), or `NONE_AS_ZERO` as 0;
 * - by the greatest minimum of the unit's levels, descending, the product with none first, or `NONE_LAST` last.
 */
export const StockOrderBy = {
    STOCK_LOW_FIRST: 'STOCK_LOW_FIRST',
    STOCK_HIGH_FIRST: 'STOCK_HIGH_FIRST',
    STOCK_LOW_FIRST_NONE_AS_ZERO: 'STOCK_LOW_FIRST_NONE_AS_ZERO',
    STOCK_HIGH_FIRST_NONE_AS_ZERO: 'STOCK_HIGH_FIRST_NONE_AS_ZERO',
    MINIMUM_HIGH_FIRST: 'MINIMUM_HIGH_FIRST',
    MINIMUM_HIGH_FIRST_NONE_LAST: 'MINIMUM_HIGH_FIRST_NONE_LAST'
} as const
export type StockOrderBy = (typeof StockOrderBy)[keyof typeof StockOrderBy]

/**
 * The criteria of the products of a unit. `unit` is the unit the list works for: the unit of the level `status`
 * asks about, and of the level the order reads. `status` matches the products with **one** level of the unit with
 * that status — not a level of the unit and another with the status; without a unit, a level of any unit.
 */
export class StockCriteria implements Criteria {
    projection?: StockedProduct
    orderBy?: StockOrderBy
    unit?: number
    readonly #status: TextCriterion<StockCriteria>

    constructor() {
        this.#status = new TextCriterion(this, 'status')
    }

    status() {
        return this.#status
    }
    withUnit(unit: number | undefined): this {
        this.unit = unit
        return this
    }
    withOrderBy(orderBy: StockOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withProjection(projection: StockedProduct | undefined): this {
        this.projection = projection
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [this.#status] as AnyCriterion[]
    }
    anyOf(): readonly StockCriteria[] {
        return []
    }
}

/** The products of the stock suite: read-only, by `id` and `name`. */
export type StockReader = ReadOnlyRepository<StockedProduct, StockCriteria, number>

/** A backend under the stock suite: its repository, and a way to store products with their levels. */
export interface Stock {
    readonly products: StockReader
    /** Stores the products with their levels, in order, seen by the next read; the ids assigned (1, 2, … in order). */
    add(products: readonly StockedProduct[]): Promise<number[]>
}

/** Creates an **empty** stock for each check. */
export type StockFactory = () => Stock | Promise<Stock>

/**
 * The products every stock check starts from, with their ids 1 to 7 in this order:
 *
 * | product   | unit 1                       | unit 2            | stock in 1 | greatest minimum in 1 |
 * | --------- | ---------------------------- | ----------------- | ---------- | --------------------- |
 * | Food      | 5, min 2, LOW                | 30, min 5, OK     | 5          | 2                     |
 * | Collar    | 12, min 4, OK                | 1, min 3, LOW     | 12         | 4                     |
 * | Shampoo   | 3, min 1, OUT; 4, min 6, LOW | —                 | 7          | 6                     |
 * | Toy       | —                            | —                 | (none)     | (none)                |
 * | Treat     | —                            | 8, min 2, OK      | (none)     | (none)                |
 * | Litter    | 12, min 4, LOW               | —                 | 12         | 4                     |
 * | Bed       | 0, min 0, OUT                | —                 | 0          | 0                     |
 */
export const STOCK_SEED: readonly StockedProduct[] = [
    {
        name: 'Food',
        levels: [
            { unitId: 1, quantity: 5, minimum: 2, status: 'LOW' },
            { unitId: 2, quantity: 30, minimum: 5, status: 'OK' }
        ]
    },
    {
        name: 'Collar',
        levels: [
            { unitId: 1, quantity: 12, minimum: 4, status: 'OK' },
            { unitId: 2, quantity: 1, minimum: 3, status: 'LOW' }
        ]
    },
    {
        name: 'Shampoo',
        levels: [
            { unitId: 1, quantity: 3, minimum: 1, status: 'OUT' },
            { unitId: 1, quantity: 4, minimum: 6, status: 'LOW' }
        ]
    },
    { name: 'Toy', levels: [] },
    { name: 'Treat', levels: [{ unitId: 2, quantity: 8, minimum: 2, status: 'OK' }] },
    { name: 'Litter', levels: [{ unitId: 1, quantity: 12, minimum: 4, status: 'LOW' }] },
    { name: 'Bed', levels: [{ unitId: 1, quantity: 0, minimum: 0, status: 'OUT' }] }
]

function stock(build: (c: StockCriteria) => unknown): StockCriteria {
    const criteria = new StockCriteria()
    build(criteria)
    return criteria
}

/**
 * The stock suite: a condition on one level of a unit, and the order by the unit's stock — its levels summed, a
 * product with none placed as SQL places a `NULL` or counted as 0 — or by its greatest minimum, both directions, the
 * key breaking the ties, a page at a time, through the cursor and as a stream.
 *
 * ```ts
 * for (const check of stockConformance(() => createStock())) it(check.name, () => check.run())
 * ```
 */
export function stockConformance(factory: StockFactory): ConformanceCheck[] {
    const checks: ConformanceCheck[] = []
    const check = (name: string, body: (s: Stock) => Promise<void>) => {
        checks.push({
            name,
            async run() {
                const s = await factory()
                const ids = await s.add(STOCK_SEED)
                assert.equal(ids, [1, 2, 3, 4, 5, 6, 7], 'the ids of the seed')
                await body(s)
            }
        })
    }
    const names = async (s: Stock, criteria: StockCriteria, offset = 0, limit = 0) =>
        (await s.products.fetch(criteria.withProjection({ name: PV.str }), offset, limit)).map((p) => p.name)

    check('stock: a condition on one level of the unit, not across levels', async (s) => {
        const low = (unit: number | undefined) =>
            stock((c) => c.withUnit(unit).withOrderBy('STOCK_LOW_FIRST').status().eq('LOW'))
        // Collar has a level of unit 1 and another that is LOW, but not one LOW level of unit 1
        assert.equal(await names(s, low(1)), ['Food', 'Shampoo', 'Litter'])
        assert.equal(await s.products.count(low(1)), 3)
        assert.equal(await names(s, low(2)), ['Collar'])
        const lowOrOut = stock((c) => c.withUnit(1).withOrderBy('STOCK_LOW_FIRST').status().in(['LOW', 'OUT']))
        assert.equal(await names(s, lowOrOut), ['Bed', 'Food', 'Shampoo', 'Litter'])
        // without a unit: one level of any unit with the status
        const anyUnit = stock((c) => c.status().eq('LOW'))
        assert.equal(
            (await s.products.fetch(anyUnit)).map((p) => p.id),
            [1, 2, 3, 6]
        )
        // not LOW: a level of unit 1 with another status
        const notLow = stock((c) => c.withUnit(1).withOrderBy('STOCK_LOW_FIRST').status().ne('LOW'))
        assert.equal(await names(s, notLow), ['Bed', 'Shampoo', 'Collar'])
    })

    check(
        'stock: by the unit stock, levels summed — no level last ascending, first descending, ties by key',
        async (s) => {
            assert.equal(
                await names(
                    s,
                    stock((c) => c.withUnit(1).withOrderBy('STOCK_LOW_FIRST'))
                ),
                ['Bed', 'Food', 'Shampoo', 'Collar', 'Litter', 'Toy', 'Treat']
            )
            assert.equal(
                await names(
                    s,
                    stock((c) => c.withUnit(1).withOrderBy('STOCK_HIGH_FIRST'))
                ),
                ['Toy', 'Treat', 'Collar', 'Litter', 'Shampoo', 'Food', 'Bed']
            )
            assert.equal(
                await names(
                    s,
                    stock((c) => c.withUnit(2).withOrderBy('STOCK_HIGH_FIRST')),
                    0,
                    4
                ),
                ['Shampoo', 'Toy', 'Litter', 'Bed']
            )
            const filtered = stock((c) => c.withUnit(1).withOrderBy('STOCK_HIGH_FIRST').status().eq('LOW'))
            assert.equal(await names(s, filtered), ['Litter', 'Shampoo', 'Food'])
        }
    )

    check('stock: no level counted as zero, both directions', async (s) => {
        assert.equal(
            await names(
                s,
                stock((c) => c.withUnit(1).withOrderBy('STOCK_LOW_FIRST_NONE_AS_ZERO'))
            ),
            ['Toy', 'Treat', 'Bed', 'Food', 'Shampoo', 'Collar', 'Litter']
        )
        assert.equal(
            await names(
                s,
                stock((c) => c.withUnit(1).withOrderBy('STOCK_HIGH_FIRST_NONE_AS_ZERO'))
            ),
            ['Collar', 'Litter', 'Shampoo', 'Food', 'Toy', 'Treat', 'Bed']
        )
    })

    check('stock: by the greatest minimum of the unit, no level first, or last', async (s) => {
        assert.equal(
            await names(
                s,
                stock((c) => c.withUnit(1).withOrderBy('MINIMUM_HIGH_FIRST'))
            ),
            ['Toy', 'Treat', 'Shampoo', 'Collar', 'Litter', 'Food', 'Bed']
        )
        assert.equal(
            await names(
                s,
                stock((c) => c.withUnit(1).withOrderBy('MINIMUM_HIGH_FIRST_NONE_LAST'))
            ),
            ['Shampoo', 'Collar', 'Litter', 'Food', 'Bed', 'Toy', 'Treat']
        )
    })

    check('stock: the cursor and the stream walk every order step by step, filtered or not', async (s) => {
        for (const orderBy of Object.values(StockOrderBy)) {
            for (const status of [null, ['LOW', 'OUT']]) {
                const criteria = () =>
                    stock((c) => {
                        c.withUnit(1).withOrderBy(orderBy).withProjection({ name: PV.str })
                        if (status !== null) c.status().in(status)
                    })
                const expected = (await s.products.fetch(criteria())).map((p) => p.name)
                for (const step of [1, 2, 3, 7]) {
                    const walked: (string | undefined)[] = []
                    let cursor: string | null = null
                    for (let steps = 0; steps < 10; steps++) {
                        const slice: Slice<StockedProduct> = await s.products.fetchAfter(criteria(), cursor, step)
                        walked.push(...slice.items.map((p) => p.name))
                        cursor = slice.next
                        if (cursor === null) break
                    }
                    assert.equal(walked, expected, `${orderBy} ${String(status)} by ${step}`)
                }
                const streamed: (string | undefined)[] = []
                for await (const p of s.products.stream(criteria(), { max: 100, batch: 2 })) streamed.push(p.name)
                assert.equal(streamed, expected, `${orderBy} ${String(status)} as a stream`)
            }
        }
    })

    return checks
}
