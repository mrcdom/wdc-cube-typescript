/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    Criteria,
    Group,
    InvalidRequestException,
    Measure,
    ProjectionValues,
    ResultTooLargeException,
    RowCap,
    type AggregatingRepository,
    type DistinctValuesRepository,
    type ReadOnlyRepository,
    type Slice
} from 'wdc-persistence-domain'

import { assert } from './assert.js'
import type { ConformanceCheck } from './checks.js'
import { type Product, ProductCriteria, ProductOrderBy } from './store.js'

const PV = ProjectionValues.INSTANCE

/** The products as a read-only backend serves them: what a search engine's repository offers. */
export type ProductReader = ReadOnlyRepository<Product, ProductCriteria, number> &
    AggregatingRepository<ProductCriteria> &
    DistinctValuesRepository<ProductCriteria>

/**
 * A backend under the catalog suite: its product repository, and a way to store products — a transaction of
 * inserts in SQL, an indexing in a search engine — that the next read sees.
 */
export interface Catalog {
    readonly products: ProductReader
    /** Stores the products, in order; the ids assigned (the backend's own, or the next in order). */
    add(products: readonly Product[]): Promise<number[]>
}

/** Creates an **empty** catalog for each check. */
export type CatalogFactory = () => Catalog | Promise<Catalog>

/** The ids of the seeded products. */
export interface CatalogSeed {
    products: { coffee: number; tea: number; cocoa: number; cake: number; juice: number }
}

/**
 * The products every catalog check starts from — the same as the store's ({@link seedStore}), in the same order.
 *
 * | product | price | description       |
 * | ------- | ----- | ----------------- |
 * | Coffee  | 10.5  | `Dark roast 100%` |
 * | Tea     | 4.25  | `Green_leaf`      |
 * | Cocoa   | 7     | (null)            |
 * | Cake    | 10.5  | `Chocolate cake`  |
 * | Juice   | 3     | `orange JUICE`    |
 */
export async function seedCatalog(catalog: Catalog): Promise<CatalogSeed> {
    const [coffee, tea, cocoa, cake, juice] = await catalog.add([
        { name: 'Coffee', price: 10.5, description: 'Dark roast 100%' },
        { name: 'Tea', price: 4.25, description: 'Green_leaf' },
        { name: 'Cocoa', price: 7 },
        { name: 'Cake', price: 10.5, description: 'Chocolate cake' },
        { name: 'Juice', price: 3, description: 'orange JUICE' }
    ])
    return { products: { coffee: coffee!, tea: tea!, cocoa: cocoa!, cake: cake!, juice: juice! } }
}

const ids = (beans: readonly { id?: number }[]) => beans.map((b) => b.id)

function products(build: (c: ProductCriteria) => unknown): ProductCriteria {
    const criteria = new ProductCriteria()
    build(criteria)
    return criteria
}

/**
 * The catalog suite: the reading of the products — projection, operators, ordering, slices, cursors — that every
 * backend must answer alike, a database or a search engine. A backend that also writes runs the writes suite
 * (`writesConformance`) besides, and one that writes with transactions the store suite ({@link storeConformance}).
 *
 * ```ts
 * for (const check of catalogConformance(() => createCatalog())) it(check.name, () => check.run())
 * ```
 */
export function catalogConformance(factory: CatalogFactory): ConformanceCheck[] {
    const checks: ConformanceCheck[] = []
    const check = (name: string, body: (catalog: Catalog, seed: CatalogSeed) => Promise<void>) => {
        checks.push({
            name,
            async run() {
                const catalog = await factory()
                const seed = await seedCatalog(catalog)
                await body(catalog, seed)
            }
        })
    }

    const names = async (s: Catalog, build: (c: ProductCriteria) => unknown) =>
        (await s.products.fetch(products(build).withOrderBy('NAME_A_TO_Z'))).map((p) => p.name)

    check('projection: the default projection fetches the scalar fields, not the image', async (s, d) => {
        const found = await s.products.fetchById(d.products.coffee)
        assert.equal(found?.name, 'Coffee')
        assert.equal(found?.price, 10.5)
        assert.equal(found?.description, 'Dark roast 100%')
        assert.absent(found?.image, 'image')
    })

    check('projection: only the projected fields are set', async (s, d) => {
        const found = await s.products.fetchById(d.products.tea, { id: PV.i64, name: PV.str })
        assert.equal(found?.id, d.products.tea)
        assert.equal(found?.name, 'Tea')
        assert.absent(found?.price, 'price')
        assert.absent(found?.description, 'description')
    })

    check('projection: the key is fetched even when the projection leaves it out', async (s, d) => {
        const found = await s.products.fetch(
            products((c) => c.withProductId(d.products.tea).withProjection({ name: PV.str }))
        )
        assert.equal(found.length, 1)
        assert.equal(found[0].id, d.products.tea)
    })

    check('projection: fetchById of an unknown key is null', async (s) => {
        assert.equal(await s.products.fetchById(987654), null)
    })

    check('projection: a projected null column stays without value', async (s, d) => {
        const found = await s.products.fetchById(d.products.cocoa)
        assert.absent(found?.description)
        assert.equal(found?.name, 'Cocoa')
    })

    check('paging: a page of a non-unique order, ties by key, after an offset', async (s, d) => {
        const page = await s.products.fetch(
            new ProductCriteria().withOrderBy('CHEAPEST_FIRST').withProjection({ name: PV.str }),
            1,
            3
        )
        assert.equal(
            page.map((p) => [p.id, p.name]),
            [
                [d.products.tea, 'Tea'],
                [d.products.cocoa, 'Cocoa'],
                [d.products.coffee, 'Coffee']
            ]
        )
        const tail = await s.products.fetch(new ProductCriteria().withOrderBy('CHEAPEST_FIRST'), 4, 10)
        assert.equal(
            tail.map((p) => p.id),
            [d.products.cake]
        )
    })

    check('cursor: fetchAfter walks every order step by step, ties and nulls included', async (s) => {
        const orders = Object.values(ProductOrderBy)
        for (const orderBy of orders) {
            const criteria = new ProductCriteria().withOrderBy(orderBy)
            const expected = (await s.products.fetch(criteria)).map((p) => p.name)
            for (const step of [1, 2, 5, 6]) {
                const names: (string | undefined)[] = []
                let cursor: string | null = null
                for (let steps = 0; steps < 10; steps++) {
                    const slice: Slice<Product> = await s.products.fetchAfter(criteria, cursor, step)
                    names.push(...slice.items.map((p) => p.name))
                    cursor = slice.next
                    if (cursor === null) break
                }
                assert.equal(names, expected, `${orderBy} by ${step}`)
                assert.equal(cursor, null, `${orderBy} by ${step}: the last step says so`)
            }
        }
        const described = new ProductCriteria().withOrderBy('DESCRIPTION_A_TO_Z')
        assert.equal((await s.products.fetch(described)).at(-1)?.name, 'Cocoa', 'no description: last ascending')
        const backwards = new ProductCriteria().withOrderBy('DESCRIPTION_Z_TO_A')
        assert.equal((await s.products.fetch(backwards))[0]?.name, 'Cocoa', 'no description: first descending')
    })

    check('cursor: a row written before the cursor moves no row after it; a foreign cursor is refused', async (s) => {
        const byName = new ProductCriteria().withOrderBy('NAME_A_TO_Z')
        const first = await s.products.fetchAfter(byName, null, 2)
        assert.equal(
            first.items.map((p) => p.name),
            ['Cake', 'Cocoa']
        )
        await s.add([{ name: 'Apple', price: 1 }])
        const second = await s.products.fetchAfter(byName, first.next, 2)
        assert.equal(
            second.items.map((p) => p.name),
            ['Coffee', 'Juice']
        )
        const cheapest = new ProductCriteria().withOrderBy('CHEAPEST_FIRST')
        await assert.rejects(s.products.fetchAfter(cheapest, first.next, 2), InvalidRequestException)
        await assert.rejects(s.products.fetchAfter(byName, 'not-a-cursor', 2), InvalidRequestException)
        await assert.rejects(s.products.fetchAfter(byName, null, 0), InvalidRequestException)
        await assert.rejects(s.products.fetchAfter(byName, null, RowCap.MAX_ROWS + 1), InvalidRequestException)
    })

    check('cursor: stream reads every row in its order, and refuses past its max before any row', async (s) => {
        const byPrice = new ProductCriteria().withOrderBy('MOST_EXPENSIVE_FIRST')
        const names: (string | undefined)[] = []
        for await (const p of s.products.stream(byPrice, { max: 5, batch: 2 })) names.push(p.name)
        assert.equal(names, ['Coffee', 'Cake', 'Cocoa', 'Tea', 'Juice'])
        const read: unknown[] = []
        await assert.rejects(async () => {
            for await (const p of s.products.stream(byPrice, { max: 4 })) read.push(p)
        }, ResultTooLargeException)
        assert.equal(read, [])
    })

    check('cursor: stream takes steps past the cap of a fetchAfter, and reads every row once, in order', async (s) => {
        const many = RowCap.MAX_ROWS + 500
        await s.add(Array.from({ length: many }, (_, i) => ({ name: `Bulk ${String(i).padStart(4, '0')}`, price: 1 })))
        const all = many + 5
        const byName = new ProductCriteria().withOrderBy('NAME_A_TO_Z')
        const names: (string | undefined)[] = []
        for await (const p of s.products.stream(byName, { max: all, batch: RowCap.MAX_BATCH })) names.push(p.name)
        assert.equal(names.length, all)
        assert.equal(
            names,
            [...names].sort((a, b) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
            'in the order asked for'
        )
        assert.equal(new Set(names).size, all, 'no row twice')
        const first: unknown[] = []
        for await (const p of s.products.stream(byName, { first: RowCap.MAX_ROWS + 1, batch: 1200 })) first.push(p)
        assert.equal(first.length, RowCap.MAX_ROWS + 1)
    })

    check('cursor: stream with first reads only the first rows of the order; leaving early ends it', async (s) => {
        const byPrice = new ProductCriteria().withOrderBy('MOST_EXPENSIVE_FIRST')
        const first: (string | undefined)[] = []
        for await (const p of s.products.stream(byPrice, { first: 3, batch: 2 })) first.push(p.name)
        assert.equal(first, ['Coffee', 'Cake', 'Cocoa'])
        const early: (string | undefined)[] = []
        for await (const p of s.products.stream(byPrice, { max: 5, batch: 2 })) {
            early.push(p.name)
            if (early.length === 3) break
        }
        assert.equal(early, ['Coffee', 'Cake', 'Cocoa'])
        await assert.rejects(async () => {
            for await (const p of s.products.stream(byPrice, { max: 5, batch: RowCap.MAX_BATCH + 1 }))
                early.push(p.name)
        }, InvalidRequestException)
    })

    // :: distinct values — a filter panel's domains, and its autocomplete

    const valuesOf = async (
        s: Catalog,
        field: string,
        criteria: ProductCriteria | null,
        options: { limit: number; text?: string; blank?: boolean }
    ) => {
        const answer = await s.products.distinctValues(field, criteria, options)
        return { values: answer.values.map((v) => [v.value, v.count]), more: answer.more }
    }

    check('distinct values: the domain of a field with its counts, the blank first; more, never cut', async (s) => {
        assert.equal(await valuesOf(s, 'description', null, { limit: 10 }), {
            values: [
                [null, 1],
                ['Chocolate cake', 1],
                ['Dark roast 100%', 1],
                ['Green_leaf', 1],
                ['orange JUICE', 1]
            ],
            more: false
        })
        assert.equal((await valuesOf(s, 'description', null, { limit: 10, blank: false })).values.length, 4)
        assert.equal(await valuesOf(s, 'price', null, { limit: 10 }), {
            values: [
                [3, 1],
                [4.25, 1],
                [7, 1],
                [10.5, 2]
            ],
            more: false
        })
        assert.equal(
            await valuesOf(
                s,
                'description',
                products((c) => c.price().gt(5)),
                { limit: 10 }
            ),
            {
                values: [
                    [null, 1],
                    ['Chocolate cake', 1],
                    ['Dark roast 100%', 1]
                ],
                more: false
            }
        )
        assert.equal(await valuesOf(s, 'description', null, { limit: 2 }), {
            values: [
                [null, 1],
                ['Chocolate cake', 1]
            ],
            more: true
        })
        await assert.rejects(s.products.distinctValues('description', null, { limit: 0 }), InvalidRequestException)
        await assert.rejects(
            s.products.distinctValues('name', null, { limit: 5, text: 'c', blank: true }),
            InvalidRequestException
        )
    })

    check("distinct values: a field's own filter left out (Criteria.without), the groups kept", async (s) => {
        const filtered = products((c) => c.price().gt(5).description().eq('Dark roast 100%'))
        assert.equal((await valuesOf(s, 'description', filtered, { limit: 10 })).values, [['Dark roast 100%', 1]])
        assert.equal(
            (await valuesOf(s, 'description', Criteria.without(filtered, 'description'), { limit: 10 })).values,
            [
                [null, 1],
                ['Chocolate cake', 1],
                ['Dark roast 100%', 1]
            ]
        )
        // the criteria itself still filters by its description
        assert.equal(
            (await s.products.fetch(filtered)).map((p) => p.name),
            ['Coffee']
        )
        // a group restricts the rows whatever is left out
        const restricted = products((c) =>
            c
                .price()
                .gt(5)
                .withAnyOf(products((g) => g.description().eq('Chocolate cake')))
        )
        restricted.description().eq('Dark roast 100%')
        assert.equal(
            (await valuesOf(s, 'description', Criteria.without(restricted, 'description'), { limit: 10 })).values,
            [['Chocolate cake', 1]]
        )
    })

    check('distinct values: by a text — the exact one, those that start with it, those that have it', async (s) => {
        const texts = async (field: string, text: string, limit = 10) =>
            (await valuesOf(s, field, null, { limit, text })).values.map(([v]) => v)
        assert.equal(await texts('name', 'C'), ['Cake', 'Cocoa', 'Coffee', 'Juice'])
        assert.equal(await texts('name', 'co'), ['Cocoa', 'Coffee'])
        assert.equal(await texts('name', 'TEA'), ['Tea'])
        assert.equal(await texts('name', 'çA'), ['Cake'])
        assert.equal(await texts('name', 'zz'), [])
        assert.equal(await valuesOf(s, 'name', null, { limit: 10, text: '  ' }), { values: [], more: false })
        assert.equal(await texts('description', 'cake'), ['Chocolate cake'])
        assert.equal(await texts('description', 'JUICE'), ['orange JUICE'])
        // the text is taken literally: % and _ are not patterns
        assert.equal(await texts('description', '100%'), ['Dark roast 100%'])
        assert.equal(await texts('description', '_leaf'), ['Green_leaf'])
        assert.equal(await texts('description', 'n_l'), ['Green_leaf'])
        assert.equal(await texts('description', 'o%'), [])
        assert.equal(await valuesOf(s, 'name', null, { limit: 1, text: 'c' }), { values: [['Cake', 1]], more: true })
        await assert.rejects(s.products.distinctValues('price', null, { limit: 5, text: '1' }), InvalidRequestException)
    })

    check(
        'distinct values: labelled by another field — in the order of the labels, a text looked for in them',
        async (s) => {
            const labelled = async (field: string, label: string, options: { limit: number; text?: string }) => {
                const answer = await s.products.distinctValues(field, null, { ...options, label })
                return { values: answer.values.map((v) => [v.value, v.label, v.count]), more: answer.more }
            }
            // a value with two labels comes once for each; one with none after the labelled ones
            assert.equal(await labelled('price', 'description', { limit: 10 }), {
                values: [
                    [10.5, 'Chocolate cake', 1],
                    [10.5, 'Dark roast 100%', 1],
                    [4.25, 'Green_leaf', 1],
                    [3, 'orange JUICE', 1],
                    [7, null, 1]
                ],
                more: false
            })
            assert.equal(await labelled('price', 'description', { limit: 2 }), {
                values: [
                    [10.5, 'Chocolate cake', 1],
                    [10.5, 'Dark roast 100%', 1]
                ],
                more: true
            })
            // the blank first, its label null
            assert.equal((await labelled('description', 'name', { limit: 2 })).values, [
                [null, null, 1],
                ['Chocolate cake', 'Cake', 1]
            ])
            // a text is looked for in the label, even when the value is not a text
            assert.equal((await labelled('price', 'description', { limit: 10, text: 'c' })).values, [
                [10.5, 'Chocolate cake', 1],
                [3, 'orange JUICE', 1]
            ])
            assert.equal((await labelled('price', 'description', { limit: 10, text: 'ROAST' })).values, [
                [10.5, 'Dark roast 100%', 1]
            ])
            await assert.rejects(labelled('name', 'name', { limit: 5 }), InvalidRequestException)
            await assert.rejects(labelled('name', 'price', { limit: 5 }), InvalidRequestException)
        }
    )

    // :: aggregates — the same answers on every backend

    check('aggregate: groups by a field, a missing value a group of its own; the default order', async (s) => {
        const all = new ProductCriteria()
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { price: 'price' },
                measures: { n: Measure.count(), total: Measure.sum('price') }
            }),
            [
                { price: 3, n: 1, total: 3 },
                { price: 4.25, n: 1, total: 4.25 },
                { price: 7, n: 1, total: 7 },
                { price: 10.5, n: 2, total: 21 }
            ]
        )
        const byDescription = { groupBy: { d: 'description' }, measures: { n: Measure.count() } } as const
        assert.equal(
            (await s.products.aggregate(all, byDescription)).map((r) => r.d),
            ['Chocolate cake', 'Dark roast 100%', 'Green_leaf', 'orange JUICE', null]
        )
        // descending, the missing value comes first, as in SQL
        assert.equal(
            (await s.products.aggregate(all, { ...byDescription, orderBy: [{ by: 'd', desc: true }] })).map((r) => r.d),
            [null, 'orange JUICE', 'Green_leaf', 'Dark roast 100%', 'Chocolate cake']
        )
    })

    check('aggregate: ordered by a measure, a top-N; a group of every row, also over none', async (s) => {
        const all = new ProductCriteria()
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { price: 'price' },
                measures: { total: Measure.sum('price') },
                orderBy: [{ by: 'total', desc: true }],
                limit: 2
            }),
            [
                { price: 10.5, total: 21 },
                { price: 7, total: 7 }
            ]
        )
        const measures = {
            n: Measure.count(),
            prices: Measure.countDistinct('price'),
            descriptions: Measure.countDistinct('description'),
            cheapest: Measure.min('price'),
            dearest: Measure.max('price'),
            average: Measure.avg('price', { scale: 1 }),
            total: Measure.sum('price')
        }
        assert.equal(await s.products.aggregate(all, { measures }), [
            { n: 5, prices: 4, descriptions: 4, cheapest: 3, dearest: 10.5, average: 7.1, total: 35.25 }
        ])
        const none = products((c) => c.price().gt(100))
        assert.equal(await s.products.aggregate(none, { groupBy: { price: 'price' }, measures }), [])
        assert.equal(await s.products.aggregate(none, { measures }), [
            { n: 0, prices: 0, descriptions: 0, cheapest: null, dearest: null, average: null, total: null }
        ])
    })

    check('aggregate: a filtered measure counts only the rows of its group that meet its criteria', async (s) => {
        const dear = products((c) => c.price().gt(5))
        const measures = {
            n: Measure.count(),
            dear: Measure.filtered(Measure.count(), dear),
            dearTotal: Measure.filtered(Measure.sum('price'), dear),
            dearPrices: Measure.filtered(Measure.countDistinct('price'), dear)
        }
        assert.equal(await s.products.aggregate(new ProductCriteria(), { measures }), [
            { n: 5, dear: 3, dearTotal: 28, dearPrices: 2 }
        ])
        assert.equal(
            await s.products.aggregate(new ProductCriteria(), {
                groupBy: { d: 'description' },
                measures,
                orderBy: [{ by: 'dearTotal', desc: true }, { by: 'd' }]
            }),
            [
                { d: 'Green_leaf', n: 1, dear: 0, dearTotal: null, dearPrices: 0 },
                { d: 'orange JUICE', n: 1, dear: 0, dearTotal: null, dearPrices: 0 },
                { d: 'Chocolate cake', n: 1, dear: 1, dearTotal: 10.5, dearPrices: 1 },
                { d: 'Dark roast 100%', n: 1, dear: 1, dearTotal: 10.5, dearPrices: 1 },
                { d: null, n: 1, dear: 1, dearTotal: 7, dearPrices: 1 }
            ]
        )
    })

    check('aggregate: sumOf — the fields of each row added up as one measure, which orders and filters', async (s) => {
        const all = new ProductCriteria()
        // the catalog has one number: the price twice, the same as twice its sum
        const twice = Measure.sumOf(['price', 'price'])
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { d: 'description' },
                measures: { twice, total: Measure.sum('price') },
                orderBy: [{ by: 'twice', desc: true }],
                limit: 3
            }),
            [
                { d: 'Chocolate cake', twice: 21, total: 10.5 },
                { d: 'Dark roast 100%', twice: 21, total: 10.5 },
                { d: null, twice: 14, total: 7 }
            ]
        )
        const dear = products((c) => c.price().gt(5))
        assert.equal(await s.products.aggregate(all, { measures: { twice, dear: Measure.filtered(twice, dear) } }), [
            { twice: 70.5, dear: 56 }
        ])
        // no row: null, as a sum
        const none = products((c) => c.price().gt(100))
        assert.equal(await s.products.aggregate(none, { measures: { twice } }), [{ twice: null }])
    })

    check(
        'aggregate: groups by ranges of a value, in their declared order; outside every range, the null group',
        async (s) => {
            const all = new ProductCriteria()
            const n = { n: Measure.count() }
            assert.equal(
                await s.products.aggregate(all, {
                    groupBy: {
                        band: Group.ranges('price', {
                            cheap: { to: 5 },
                            middle: { from: 5, to: 10 },
                            dear: { from: 10 }
                        })
                    },
                    measures: n
                }),
                [
                    { band: 'cheap', n: 2 },
                    { band: 'middle', n: 1 },
                    { band: 'dear', n: 2 }
                ]
            )
            // a bound is included at its start, left out at its end; the gaps are the null group
            const gaps = {
                groupBy: { band: Group.ranges('price', { dear: { from: 10.5 }, low: { to: 4.25 } }) },
                measures: n
            }
            assert.equal(await s.products.aggregate(all, gaps), [
                { band: 'dear', n: 2 },
                { band: 'low', n: 1 },
                { band: null, n: 2 }
            ])
            assert.equal(await s.products.aggregate(all, { ...gaps, orderBy: [{ by: 'band', desc: true }] }), [
                { band: null, n: 2 },
                { band: 'low', n: 1 },
                { band: 'dear', n: 2 }
            ])
            await assert.rejects(
                s.products.aggregate(all, {
                    groupBy: { b: Group.ranges('price', { a: { to: 6 }, b: { from: 5 } }) },
                    measures: n
                }),
                InvalidRequestException
            )
            await assert.rejects(
                s.products.aggregate(all, {
                    groupBy: { b: Group.ranges('price', { a: { from: 6, to: 6 } }) },
                    measures: n
                }),
                InvalidRequestException
            )
        }
    )

    check('aggregate: groups by named criteria, the first a row meets; none met, the null group', async (s) => {
        const all = new ProductCriteria()
        const kinds = Group.cases({
            dear: products((c) => c.price().gt(8)),
            c: products((c) => c.name().startingWith('C')),
            everything: new ProductCriteria()
        })
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { kind: kinds },
                measures: { n: Measure.count(), total: Measure.sum('price') }
            }),
            [
                { kind: 'dear', n: 2, total: 21 },
                { kind: 'c', n: 1, total: 7 },
                { kind: 'everything', n: 2, total: 7.25 }
            ]
        )
        const some = Group.cases({
            dear: products((c) => c.price().gt(8)),
            c: products((c) => c.name().startingWith('C'))
        })
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { kind: some, d: 'description' },
                measures: { n: Measure.count() }
            }),
            [
                { kind: 'dear', d: 'Chocolate cake', n: 1 },
                { kind: 'dear', d: 'Dark roast 100%', n: 1 },
                { kind: 'c', d: null, n: 1 },
                { kind: null, d: 'Green_leaf', n: 1 },
                { kind: null, d: 'orange JUICE', n: 1 }
            ]
        )
    })

    check('aggregate: first and last — the value of the row with the lowest and the highest of a field', async (s) => {
        const all = new ProductCriteria()
        const measures = {
            cheapest: Measure.first('name', 'price'),
            lastByName: Measure.last('name', 'name'),
            firstDescription: Measure.first('description', 'name'),
            // the rows without a description aside
            lastDescribed: Measure.last('name', 'description'),
            dearCheapest: Measure.filtered(
                Measure.first('name', 'price'),
                products((c) => c.price().gt(5))
            )
        }
        assert.equal(await s.products.aggregate(all, { measures }), [
            {
                cheapest: 'Juice',
                lastByName: 'Tea',
                firstDescription: 'Chocolate cake',
                lastDescribed: 'Juice',
                dearCheapest: 'Cocoa'
            }
        ])
        assert.equal(
            await s.products.aggregate(all, {
                groupBy: { band: Group.ranges('price', { cheap: { to: 5 }, dear: { from: 5 } }) },
                measures: { first: Measure.first('name', 'price'), price: Measure.first('price', 'price') }
            }),
            [
                { band: 'cheap', first: 'Juice', price: 3 },
                { band: 'dear', first: 'Cocoa', price: 7 }
            ]
        )
        const none = products((c) => c.price().gt(100))
        assert.equal(await s.products.aggregate(none, { measures: { first: Measure.first('name', 'price') } }), [
            { first: null }
        ])
    })

    check('aggregate: per — the first groups of each value of an outer key, in the order asked for', async (s) => {
        const all = new ProductCriteria()
        const spec = {
            groupBy: { band: Group.ranges('price', { cheap: { to: 5 }, dear: { from: 5 } }), name: 'name' },
            measures: { p: Measure.sum('price') },
            orderBy: [{ by: 'band' }, { by: 'p', desc: true }]
        } as const
        // a tie on the order (Coffee and Cake, 10.5) is broken by the group keys
        assert.equal(await s.products.aggregate(all, { ...spec, limit: 1, per: ['band'] }), [
            { band: 'cheap', name: 'Tea', p: 4.25 },
            { band: 'dear', name: 'Cake', p: 10.5 }
        ])
        assert.equal(await s.products.aggregate(all, { ...spec, limit: 2, per: ['band'] }), [
            { band: 'cheap', name: 'Tea', p: 4.25 },
            { band: 'cheap', name: 'Juice', p: 3 },
            { band: 'dear', name: 'Cake', p: 10.5 },
            { band: 'dear', name: 'Coffee', p: 10.5 }
        ])
        // by the measure first: the groups of every band, interleaved
        assert.equal(
            (await s.products.aggregate(all, { ...spec, orderBy: [{ by: 'p' }], limit: 1, per: ['band'] })).map(
                (r) => r.name
            ),
            ['Juice', 'Cocoa']
        )
        await assert.rejects(s.products.aggregate(all, { ...spec, per: ['band'] }), InvalidRequestException)
        await assert.rejects(
            s.products.aggregate(all, { ...spec, limit: 1, per: ['p' as 'band'] }),
            InvalidRequestException
        )
        await assert.rejects(
            s.products.aggregate(all, { ...spec, limit: 1, per: ['band', 'name'] }),
            InvalidRequestException
        )
    })

    check('aggregate: refuses a limit that is not positive, an unknown field, and an unknown order', async (s) => {
        const all = new ProductCriteria()
        await assert.rejects(
            s.products.aggregate(all, { measures: { n: Measure.count() }, limit: 0 }),
            InvalidRequestException
        )
        await assert.rejects(
            s.products.aggregate(all, { groupBy: { x: 'nothing' }, measures: { n: Measure.count() } }),
            InvalidRequestException
        )
        await assert.rejects(
            s.products.aggregate(all, {
                measures: { n: Measure.count() },
                orderBy: [{ by: 'm' as 'n' }]
            }),
            InvalidRequestException
        )
    })

    check('operator: EQ and NE (NE leaves out null columns)', async (s) => {
        assert.equal(await names(s, (c) => c.name().eq('Tea')), ['Tea'])
        assert.equal(await names(s, (c) => c.price().ne(10.5)), ['Cocoa', 'Juice', 'Tea'])
        assert.equal(await names(s, (c) => c.description().ne('Green_leaf')), ['Cake', 'Coffee', 'Juice'])
    })

    check('operator: requests on a field hold together (AND)', async (s) => {
        assert.equal(await names(s, (c) => c.price().ne(10.5).price().ne(3)), ['Cocoa', 'Tea'])
        assert.equal(await names(s, (c) => c.price().ge(4).price().le(8)), ['Cocoa', 'Tea'])
    })

    check('operator: GT, GE, LT, LE', async (s) => {
        assert.equal(await names(s, (c) => c.price().gt(7)), ['Cake', 'Coffee'])
        assert.equal(await names(s, (c) => c.price().ge(7)), ['Cake', 'Cocoa', 'Coffee'])
        assert.equal(await names(s, (c) => c.price().lt(4.25)), ['Juice'])
        assert.equal(await names(s, (c) => c.price().le(4.25)), ['Juice', 'Tea'])
        assert.equal(await names(s, (c) => c.name().ge('Juice')), ['Juice', 'Tea'])
    })

    check('operator: BETWEEN, with open bounds', async (s) => {
        assert.equal(await names(s, (c) => c.price().between(4.25, 7)), ['Cocoa', 'Tea'])
        assert.equal(await names(s, (c) => c.price().between(null, 4.25)), ['Juice', 'Tea'])
        assert.equal(await names(s, (c) => c.price().between(10, null)), ['Cake', 'Coffee'])
    })

    check('operator: IN; an empty IN matches nothing; a null in IN matches null', async (s, d) => {
        assert.equal(await names(s, (c) => c.productId().in([d.products.coffee, d.products.cocoa])), [
            'Cocoa',
            'Coffee'
        ])
        const none = products((c) => c.productId().in([]))
        assert.equal(await s.products.fetch(none), [])
        assert.equal(await s.products.count(none), 0)
        assert.equal(await s.products.count(new ProductCriteria()), 5)
        assert.equal(await names(s, (c) => c.description().restore('IN', ['Green_leaf', null])), ['Cocoa', 'Tea'])
    })

    check('operator: IS NULL, IS NOT NULL, and EQ/NE null from the wire', async (s) => {
        assert.equal(await names(s, (c) => c.description().isNull()), ['Cocoa'])
        assert.equal(await names(s, (c) => c.description().isNotNull()), ['Cake', 'Coffee', 'Juice', 'Tea'])
        assert.equal(await names(s, (c) => c.description().restore('EQ', [null])), ['Cocoa'])
        assert.equal(await names(s, (c) => c.description().restore('NE', [null])), ['Cake', 'Coffee', 'Juice', 'Tea'])
    })

    check('operator: LIKE is case-sensitive, ILIKE is not; % and _ are wildcards', async (s) => {
        assert.equal(await names(s, (c) => c.name().like('Co%')), ['Cocoa', 'Coffee'])
        assert.equal(await names(s, (c) => c.name().like('co%')), [])
        assert.equal(await names(s, (c) => c.name().ilike('co%')), ['Cocoa', 'Coffee'])
        assert.equal(await names(s, (c) => c.name().like('T_a')), ['Tea'])
        assert.equal(await names(s, (c) => c.name().like('%a%e')), ['Cake'])
    })

    check('operator: containing and startingWith take the text literally', async (s) => {
        assert.equal(await names(s, (c) => c.description().containing('100%')), ['Coffee'])
        assert.equal(await names(s, (c) => c.description().containing('_')), ['Tea'])
        assert.equal(await names(s, (c) => c.description().like('%\\_%')), ['Tea'])
        assert.equal(await names(s, (c) => c.description().startingWith('ORANGE')), ['Juice'])
        assert.equal(await names(s, (c) => c.description().containing('CAKE')), ['Cake'])
    })

    check('operator: matchingWords — each word starts some word, accents and case aside', async (s) => {
        assert.equal(await names(s, (c) => c.description().matchingWords('choc cake')), ['Cake'])
        assert.equal(await names(s, (c) => c.description().matchingWords('CAKE chóc')), ['Cake'])
        assert.equal(await names(s, (c) => c.description().matchingWords('green leaf')), ['Tea'])
        assert.equal(await names(s, (c) => c.description().matchingWords('ROAST 10')), ['Coffee'])
        assert.equal(await names(s, (c) => c.description().matchingWords('Ju')), ['Juice'])
        assert.equal(await names(s, (c) => c.description().matchingWords('oast')), [])
        assert.equal(await names(s, (c) => c.description().matchingWords('cake xyz')), [])
        assert.equal(await names(s, (c) => c.description().matchingWords(' -.- ')), [
            'Cake',
            'Cocoa',
            'Coffee',
            'Juice',
            'Tea'
        ])
        assert.equal(
            await names(s, (c) => c.description().or().matchingWords('green').description().matchingWords('orange')),
            ['Juice', 'Tea']
        )
    })

    check('operator: a pattern ending in a lone escape is refused', async (s) => {
        await assert.rejects(s.products.fetch(products((c) => c.name().like('Tea\\'))), InvalidRequestException)
    })

    check('operator: a disjunctive field (or) joins its requests with OR', async (s) => {
        assert.equal(await names(s, (c) => c.name().or().startingWith('Ca').name().startingWith('Te')), ['Cake', 'Tea'])
        assert.equal(
            await names(s, (c) => c.name().or().eq('Tea').name().eq('Juice').price().gt(4)),
            ['Tea'],
            'other fields still AND'
        )
    })

    check(
        'operator: not leaves out what the request matches, and lets the blank through; ne does not',
        async (s, d) => {
            assert.equal(await names(s, (c) => c.description().not().matchingWords('cake')), [
                'Cocoa',
                'Coffee',
                'Juice',
                'Tea'
            ])
            assert.equal(await names(s, (c) => c.description().not().eq('Chocolate cake')), [
                'Cocoa',
                'Coffee',
                'Juice',
                'Tea'
            ])
            assert.equal(await names(s, (c) => c.description().ne('Chocolate cake')), ['Coffee', 'Juice', 'Tea'])
            assert.equal(await names(s, (c) => c.description().not().isNull()), ['Cake', 'Coffee', 'Juice', 'Tea'])
            assert.equal(await names(s, (c) => c.price().not().between(4, 8)), ['Cake', 'Coffee', 'Juice'])
            assert.equal(await names(s, (c) => c.productId().not().in([d.products.coffee, d.products.tea])), [
                'Cake',
                'Cocoa',
                'Juice'
            ])
        }
    )

    check('operator: either and not on one field — every required one, an alternative, none excluded', async (s) => {
        assert.equal(
            await names(s, (c) => {
                c.name().in(['Coffee', 'Tea', 'Cake', 'Cocoa'])
                c.name().either().eq('Coffee')
                c.name().either().eq('Cake')
                c.name().either().eq('Juice')
                c.name().not().eq('Cake')
            }),
            ['Coffee']
        )
        assert.equal(
            await names(s, (c) => {
                c.name().or().eq('Tea')
                c.name().eq('Juice')
                c.name().not().eq('Tea')
            }),
            ['Juice'],
            'the unmarked requests of a disjunctive field are alternatives'
        )
    })

    check('operator: a folded pattern compares accents and case aside, on both sides', async (s) => {
        await s.add([{ name: 'SÃO PAULO', price: 1, description: 'Pão de queijo' }])
        assert.equal(await names(s, (c) => c.name().containingFolded('sao')), ['SÃO PAULO'])
        assert.equal(await names(s, (c) => c.name().containingFolded('PAULO')), ['SÃO PAULO'])
        assert.equal(await names(s, (c) => c.name().startingWithFolded('São')), ['SÃO PAULO'])
        assert.equal(await names(s, (c) => c.name().startingWithFolded('paulo')), [])
        assert.equal(await names(s, (c) => c.description().containingFolded('PAO')), ['SÃO PAULO'])
        assert.equal(await names(s, (c) => c.description().containingFolded('100%')), ['Coffee'])
        assert.equal(await names(s, (c) => c.description().not().containingFolded('o')), ['Cocoa', 'Tea'])
    })

    check('operator: anyOf groups (OR across fields), and a group without filter matches all', async (s) => {
        const groups = (c: ProductCriteria) =>
            c.withAnyOf(
                products((g) => g.name().eq('Tea')),
                products((g) => g.price().ge(10))
            )
        assert.equal(await names(s, groups), ['Cake', 'Coffee', 'Tea'])
        assert.equal(
            await names(s, (c) => {
                groups(c)
                c.description().containing('o')
            }),
            ['Cake', 'Coffee'],
            'own fields AND the groups'
        )
        assert.equal(
            await names(s, (c) =>
                c.withAnyOf(
                    products((g) => g.name().eq('Tea')),
                    new ProductCriteria()
                )
            ),
            ['Cake', 'Cocoa', 'Coffee', 'Juice', 'Tea']
        )
    })

    check('ordering: the orderings of the criteria, ties broken by the key', async (s, d) => {
        const p = d.products
        const order = async (orderBy: ProductCriteria['orderBy']) =>
            ids(await s.products.fetch(new ProductCriteria().withOrderBy(orderBy)))
        assert.equal(await order(undefined), [p.coffee, p.tea, p.cocoa, p.cake, p.juice], 'none: by key')
        assert.equal(await order('NEWEST_FIRST'), [p.juice, p.cake, p.cocoa, p.tea, p.coffee])
        assert.equal(await order('CHEAPEST_FIRST'), [p.juice, p.tea, p.cocoa, p.coffee, p.cake])
        assert.equal(await order('MOST_EXPENSIVE_FIRST'), [p.coffee, p.cake, p.cocoa, p.tea, p.juice])
    })

    check('paging: offset and limit, and fetchPage with the totals', async (s) => {
        const byName = () => new ProductCriteria().withOrderBy('NAME_A_TO_Z')
        assert.equal(
            (await s.products.fetch(byName(), 1, 2)).map((p) => p.name),
            ['Cocoa', 'Coffee']
        )
        assert.equal(
            (await s.products.fetch(byName(), 4, 0)).map((p) => p.name),
            ['Tea']
        )
        const page = await s.products.fetchPage(byName(), 1, 2)
        assert.equal(
            page.items.map((p) => p.name),
            ['Coffee', 'Juice']
        )
        assert.equal([page.page, page.totalItems, page.totalPages], [1, 5, 3])
        assert.equal((await s.products.fetchPage(byName(), 9, 2)).items.length, 0)
    })

    check('paging: fetchAndCount brings the slice and the total of the same reading', async (s) => {
        const byName = () => new ProductCriteria().withOrderBy('NAME_A_TO_Z')
        const slice = await s.products.fetchAndCount(byName(), 1, 2)
        assert.equal(
            slice.items.map((p) => p.name),
            ['Cocoa', 'Coffee']
        )
        assert.equal(slice.totalItems, 5)

        const startingWithC = byName()
        startingWithC.name().like('C%')
        const all = await s.products.fetchAndCount(startingWithC)
        assert.equal(
            [all.items.map((p) => p.name), all.totalItems],
            [['Cake', 'Cocoa', 'Coffee'], 3],
            'without a slice: every row, and the count of the condition'
        )

        const pastTheEnd = await s.products.fetchAndCount(byName(), 9, 2)
        assert.equal([pastTheEnd.items.length, pastTheEnd.totalItems], [0, 5], 'past the last row: the real total')

        const none = byName()
        none.name().like('Nothing%')
        assert.equal(await s.products.fetchAndCount(none, 0, 10), { items: [], totalItems: 0 })

        await assert.rejects(s.products.fetchAndCount(byName(), 0, RowCap.MAX_ROWS + 1), InvalidRequestException)
    })

    check('paging: the row cap refuses bad slices', async (s) => {
        await assert.rejects(s.products.fetch(new ProductCriteria(), 0, RowCap.MAX_ROWS + 1), InvalidRequestException)
        await assert.rejects(s.products.fetch(new ProductCriteria(), -1, 1), InvalidRequestException)
        await assert.rejects(s.products.fetchPage(new ProductCriteria(), 0, 0), InvalidRequestException)
    })

    check('paging: a fetch without limit that passes the cap is refused, not cut', async (s) => {
        await s.add(
            Array.from({ length: RowCap.MAX_ROWS }, (_, i) => ({
                name: `Bulk ${String(i).padStart(4, '0')}`,
                price: 1
            }))
        )
        await assert.rejects(s.products.fetch(new ProductCriteria()), InvalidRequestException)
        assert.equal((await s.products.fetch(new ProductCriteria(), 0, RowCap.MAX_ROWS)).length, RowCap.MAX_ROWS)
        assert.equal(await s.products.count(new ProductCriteria()), RowCap.MAX_ROWS + 5)
    })

    check('ordering: text orders by code point (the C collation), whatever the locale', async (s) => {
        const words = ['banana', 'Zebra', '_under', 'éclair', 'apple', 'Banana', 'a b', 'ab']
        await s.add(words.map((name) => ({ name, price: 1 })))
        assert.equal(await names(s, (c) => c.name().in(words)), [
            'Banana',
            'Zebra',
            '_under',
            'a b',
            'ab',
            'apple',
            'banana',
            'éclair'
        ])
        assert.equal(
            await names(s, (c) => c.name().in(words).name().ge('_')),
            ['_under', 'a b', 'ab', 'apple', 'banana', 'éclair'],
            'comparisons use the same order'
        )
    })

    return checks
}
