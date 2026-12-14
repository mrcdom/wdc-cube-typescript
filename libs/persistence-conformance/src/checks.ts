/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    ConstraintViolationException,
    InvalidRequestException,
    Measure,
    NotFoundException,
    ProjectionList,
    ProjectionValues,
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException
} from 'wdc-persistence-domain'

import { assert } from './assert.js'
import {
    type Product,
    ProductCriteria,
    type ProductDetails,
    type Purchase,
    PurchaseCriteria,
    type PurchaseItem,
    PurchaseItemCriteria,
    PurchaseRepository,
    type Store,
    type User,
    UserCriteria
} from './store.js'

const PV = ProjectionValues.INSTANCE

/** A named check of the suite. */
export interface ConformanceCheck {
    readonly name: string
    run(): Promise<void>
}

/** Creates an **empty** store for each check. */
export type StoreFactory = () => Store | Promise<Store>

/** The ids of the seeded rows. */
export interface Seed {
    users: { alice: number; bob: number; carol: number }
    products: { coffee: number; tea: number; cocoa: number; cake: number; juice: number }
    purchases: { first: number; second: number; third: number }
}

const day = (iso: string) => new Date(`${iso}T10:00:00.000Z`)

/**
 * The data every check starts from, written through the repositories in one transaction.
 *
 * Text is chosen to order alike under any collation (one case per position), and prices are exact in two decimals.
 *
 * | product | price | description       |
 * | ------- | ----- | ----------------- |
 * | Coffee  | 10.5  | `Dark roast 100%` |
 * | Tea     | 4.25  | `Green_leaf`      |
 * | Cocoa   | 7     | (null)            |
 * | Cake    | 10.5  | `Chocolate cake`  |
 * | Juice   | 3     | `orange JUICE`    |
 *
 * Purchases: first (alice, 2024-01-10: coffee ×2, tea ×1), second (bob, 2024-02-15: cocoa ×5, coffee ×1, cake ×3),
 * third (alice, 2024-03-20: juice ×10).
 */
export async function seedStore(store: Store): Promise<Seed> {
    return store.transactions.required(async () => {
        const user = async (userName: string, name: string, roles: string) => {
            const bean: User = { userName, name, roles, password: 'secret' }
            await store.users.insert(bean)
            return bean.id as number
        }
        const alice = await user('alice', 'Alice Adams', 'ADMIN')
        const bob = await user('bob', 'Bob Brown', 'CUSTOMER')
        const carol = await user('carol', 'Carol Clark', 'CUSTOMER,MANAGER')
        const product = async (name: string, price: number, description?: string) => {
            const bean: Product = { name, price, description }
            await store.products.insert(bean)
            return bean.id as number
        }
        const coffee = await product('Coffee', 10.5, 'Dark roast 100%')
        const tea = await product('Tea', 4.25, 'Green_leaf')
        const cocoa = await product('Cocoa', 7)
        const cake = await product('Cake', 10.5, 'Chocolate cake')
        const juice = await product('Juice', 3, 'orange JUICE')
        const purchase = async (userId: number, date: string, items: [number, number][]) => {
            const bean: Purchase = {
                buyDate: day(date),
                user: { id: userId },
                items: items.map(([productId, amount]) => ({ amount, product: { id: productId } }))
            }
            await store.purchases.insert(bean)
            return bean.id as number
        }
        const first = await purchase(alice, '2024-01-10', [
            [coffee, 2],
            [tea, 1]
        ])
        const second = await purchase(bob, '2024-02-15', [
            [cocoa, 5],
            [coffee, 1],
            [cake, 3]
        ])
        const third = await purchase(alice, '2024-03-20', [[juice, 10]])
        return {
            users: { alice, bob, carol },
            products: { coffee, tea, cocoa, cake, juice },
            purchases: { first, second, third }
        }
    })
}

type CheckBody = (store: Store, seed: Seed) => Promise<void>

const ids = (beans: readonly { id?: number }[]) => beans.map((b) => b.id)

function products(build: (c: ProductCriteria) => unknown): ProductCriteria {
    const criteria = new ProductCriteria()
    build(criteria)
    return criteria
}

/**
 * The conformance suite of the store: named async checks of the repositories' contract, run end to end on a store
 * built by `factory` — SQL over PGlite or PostgreSQL, with one transaction service or another. Each check gets a
 * fresh store, seeds it ({@link seedStore}) and asserts with a tiny assert — so it runs under any test runner:
 *
 * ```ts
 * for (const check of storeConformance(() => createStore())) it(check.name, () => check.run())
 * ```
 */
export function storeConformance(factory: StoreFactory): ConformanceCheck[] {
    const checks: ConformanceCheck[] = []
    const check = (name: string, body: CheckBody) => {
        checks.push({
            name,
            async run() {
                const store = await factory()
                const seed = await seedStore(store)
                await body(store, seed)
            }
        })
    }

    // :: Projection

    check('projection: a 1:1 relation asked only by its key', async (s, d) => {
        const found = await s.purchases.fetchById(d.purchases.second)
        assert.equal(found?.user, { id: d.users.bob })
        assert.equal(found?.buyDate, day('2024-02-15'))
        assert.absent(found?.items, 'items not projected')
    })

    check('projection: a 1:1 relation with fields beyond its key', async (s, d) => {
        const found = await s.purchases.fetchById(d.purchases.first, { id: PV.i64, user: { name: PV.str } })
        assert.equal(found?.user, { name: 'Alice Adams' })
        assert.absent(found?.buyDate)
    })

    check('projection: nested children with their own projection, criteria, ordering and slice', async (s, d) => {
        const itemCriteria = new PurchaseItemCriteria().withOrderBy('MOST_EXPENSIVE_FIRST')
        const projection: Purchase = {
            id: PV.i64,
            items: new ProjectionList<PurchaseItem>(
                { id: PV.i64, price: PV.f64, product: { id: PV.i64, name: PV.str } },
                itemCriteria
            )
                .withLimit(2)
                .withOffset(1)
        }
        const found = await s.purchases.fetchById(d.purchases.second, projection)
        const items = found?.items ?? []
        assert.equal(
            items.map((i) => i.product?.name),
            ['Cake', 'Cocoa'],
            'price desc, ties by key, offset 1 limit 2'
        )
        assert.equal(
            items.map((i) => i.price),
            [10.5, 7]
        )
        assert.absent(items[0].amount, 'amount not projected')
    })

    check('projection: a child collection filtered by its criteria', async (s) => {
        const itemCriteria = new PurchaseItemCriteria()
        itemCriteria.amount().ge(3)
        const projection: Purchase = {
            id: PV.i64,
            items: new ProjectionList<PurchaseItem>({ amount: PV.i32 }, itemCriteria).withLimit(10)
        }
        const all = await s.purchases.fetch(
            new PurchaseCriteria().withProjection(projection).withOrderBy('OLDEST_FIRST')
        )
        assert.equal(
            all.map((p) => (p.items ?? []).map((i) => i.amount)),
            [[], [5, 3], [10]]
        )
    })

    check('projection: purchase items must be asked with a limit, within the maximum', async (s) => {
        const ask = (items: ProjectionList<PurchaseItem>) =>
            s.purchases.fetch(new PurchaseCriteria().withProjection({ id: PV.i64, items }))
        await assert.rejects(ask(new ProjectionList<PurchaseItem>({ id: PV.i64 })), InvalidRequestException, 'no limit')
        await assert.rejects(
            ask(new ProjectionList<PurchaseItem>({ id: PV.i64 }).withLimit(PurchaseRepository.MAX_ITEMS + 1)),
            InvalidRequestException,
            'above max'
        )
    })

    check('projection: the way back of a collection is refused', async (s) => {
        const items = new ProjectionList<PurchaseItem>({
            id: PV.i64,
            purchase: { id: PV.i64, items: new ProjectionList<PurchaseItem>({ id: PV.i64 }).withLimit(1) }
        }).withLimit(5)
        await assert.rejects(
            s.purchases.fetch(new PurchaseCriteria().withProjection({ id: PV.i64, items })),
            InvalidRequestException,
            'purchase.items.purchase.items'
        )
        await assert.rejects(
            s.purchaseItems.fetch(
                new PurchaseItemCriteria().withProjection({
                    id: PV.i64,
                    purchase: { id: PV.i64, items: new ProjectionList<PurchaseItem>({ id: PV.i64 }).withLimit(1) }
                })
            ),
            InvalidRequestException,
            'item.purchase.items'
        )
    })

    check('projection: binary columns round-trip', async (s, d) => {
        assert.equal(await s.products.updateImage(d.products.tea, new Uint8Array([1, 2, 3])), true)
        assert.equal(await s.products.fetchImage(d.products.tea), new Uint8Array([1, 2, 3]))
        const found = await s.products.fetchById(d.products.tea, { id: PV.i64, image: PV.bin })
        assert.equal(found?.image, new Uint8Array([1, 2, 3]))
        await assert.rejects(s.products.fetchImage(987654), NotFoundException)
    })

    check('projection: results are copies — changing them changes nothing stored', async (s, d) => {
        await s.products.updateImage(d.products.tea, new Uint8Array([9]))
        const found = await s.products.fetchById(d.products.tea, { id: PV.i64, name: PV.str, image: PV.bin })
        found!.name = 'changed'
        found!.image![0] = 0
        const again = await s.products.fetchById(d.products.tea, { id: PV.i64, name: PV.str, image: PV.bin })
        assert.equal(again?.name, 'Tea')
        assert.equal(again?.image, new Uint8Array([9]))
        const purchase = await s.purchases.fetchById(d.purchases.first)
        purchase!.buyDate!.setTime(0)
        assert.equal((await s.purchases.fetchById(d.purchases.first))?.buyDate, day('2024-01-10'))
    })

    // :: JSON fields, value lists, relation criteria, null relations

    check('json: a JSON field round-trips as jsonb; not in the default projection; results are copies', async (s) => {
        const details: ProductDetails = { origin: 'Brazil', grades: [3, 1, 2], roast: { level: 2, notes: null } }
        const bean: Product = { name: 'Beans', price: 9, description: 'Whole', details }
        await s.products.insert(bean)
        details.grades!.push(9)
        const projection: Product = { id: PV.i64, details: {} }
        const found = await s.products.fetchById(bean.id!, projection)
        assert.equal(found?.details, { origin: 'Brazil', grades: [3, 1, 2], roast: { level: 2, notes: null } })
        assert.absent((await s.products.fetchById(bean.id!))?.details, 'not in the default projection')
        found!.details!.roast!.level = 5
        assert.equal((await s.products.fetchById(bean.id!, projection))?.details?.roast?.level, 2)
        await s.products.update({ id: bean.id, details: { origin: 'Peru' } })
        assert.equal((await s.products.fetchById(bean.id!, projection))?.details, { origin: 'Peru' })
        await s.products.update({ id: bean.id }, null, { details: {} })
        assert.absent((await s.products.fetchById(bean.id!, projection))?.details, 'cleared')
    })

    check('value list: the product ids of a purchase, in item order; none is an empty list', async (s, d) => {
        const p = d.products
        const projection: Purchase = { id: PV.i64, productIds: [PV.i64] }
        const all = await s.purchases.fetch(
            new PurchaseCriteria().withProjection(projection).withOrderBy('OLDEST_FIRST')
        )
        assert.equal(
            all.map((x) => x.productIds),
            [[p.coffee, p.tea], [p.cocoa, p.coffee, p.cake], [p.juice]]
        )
        const empty: Purchase = { user: { id: d.users.carol }, buyDate: day('2024-04-01') }
        await s.purchases.insert(empty)
        assert.equal((await s.purchases.fetchById(empty.id!, projection))?.productIds, [])
        assert.absent((await s.purchases.fetchById(empty.id!))?.productIds, 'not in the default projection')
    })

    check('relation criteria: a filtered 1:1 relation keeps the rows whose related row matches', async (s, d) => {
        const named = (pattern: string) => products((c) => c.name().like(pattern))
        const fetch = (product: Product) =>
            s.purchaseItems.fetch(
                new PurchaseItemCriteria()
                    .withOrderBy('OLDEST_FIRST')
                    .withProjection({ id: PV.i64, amount: PV.i32, product })
            )
        const co = await fetch(PV.filtered({ id: PV.i64, name: PV.str }, named('Co%')))
        assert.equal(
            co.map((i) => [i.amount, i.product?.name]),
            [
                [2, 'Coffee'],
                [5, 'Cocoa'],
                [1, 'Coffee']
            ]
        )
        const byKey = await fetch(PV.filtered({ id: PV.i64 }, named('T%')))
        assert.equal(
            byKey.map((i) => i.product),
            [{ id: d.products.tea }],
            'asked only by its key, still filtered'
        )
        assert.equal((await fetch(PV.filtered({ id: PV.i64 }, named('Nothing%')))).length, 0)
        assert.equal((await fetch(PV.filtered({ id: PV.i64 }, new ProductCriteria()))).length, 6, 'no condition')
    })

    check('relation key: a null reference is no bean; a missing row keeps the key', async (s, d) => {
        const gone: Product = { name: 'Gone', price: 1, description: 'deleted' }
        await s.products.insert(gone)
        await s.products.update({ id: d.products.tea, replacement: { id: d.products.cake } })
        await s.products.update({ id: d.products.cocoa, replacement: { id: gone.id } })
        await s.products.delete(new ProductCriteria().withProductId(gone.id))
        const replaced = async (replacement: Product) =>
            (
                await s.products.fetch(
                    products((c) => c.productId().in([d.products.coffee, d.products.tea, d.products.cocoa]))
                        .withOrderBy('OLDEST_FIRST')
                        .withProjection({ id: PV.i64, replacement })
                )
            ).map((p) => p.replacement ?? null)
        assert.equal(await replaced({ id: PV.i64 }), [null, { id: d.products.cake }, { id: gone.id }], 'by key')
        assert.equal(
            await replaced({ id: PV.i64, name: PV.str }),
            [null, { id: d.products.cake, name: 'Cake' }, { id: gone.id }],
            'beyond the key'
        )
        await s.products.update({ id: d.products.tea }, null, { replacement: { id: PV.i64 } })
        assert.absent(
            (await s.products.fetchById(d.products.tea, { id: PV.i64, replacement: { id: PV.i64 } }))?.replacement
        )
    })

    // :: Filtered to-one relations and the slice of a root fetch

    check('relation criteria: a filtered to-one relation restricts the rows, in fetch and count', async (s, d) => {
        const projection = (): Purchase => ({
            id: PV.i64,
            user: PV.filtered({ id: PV.i64, name: PV.str }, new UserCriteria().name().eq('Alice Adams'))
        })
        const found = await s.purchases.fetch(new PurchaseCriteria().withProjection(projection()))
        assert.equal(
            found.map((p) => p.id),
            [d.purchases.first, d.purchases.third]
        )
        assert.equal(found[0].user, { id: d.users.alice, name: 'Alice Adams' })
        assert.equal(await s.purchases.count(new PurchaseCriteria().withProjection(projection())), 2)
        assert.equal(await s.purchases.count(new PurchaseCriteria()), 3, 'unfiltered')
    })

    check('relation criteria: a relation asked only by its key still filters', async (s, d) => {
        const byLogin = (login: string) =>
            new PurchaseCriteria().withProjection({
                id: PV.i64,
                user: PV.filtered({ id: PV.i64 }, new UserCriteria().userName().eq(login))
            })
        const bob = await s.purchases.fetch(byLogin('bob'))
        assert.equal(
            bob.map((p) => [p.id, p.user]),
            [[d.purchases.second, { id: d.users.bob }]]
        )
        assert.equal(await s.purchases.fetch(byLogin('carol')), [], 'a user without purchases')
    })

    check('relation criteria: inside a collection, only the children whose relation matches', async (s, d) => {
        const expensive = new ProductCriteria()
        expensive.price().ge(10)
        const projection: Purchase = {
            id: PV.i64,
            items: new ProjectionList<PurchaseItem>({
                id: PV.i64,
                product: PV.filtered<Product>({ name: PV.str }, expensive)
            }).withLimit(10)
        }
        const second = await s.purchases.fetchById(d.purchases.second, projection)
        assert.equal(
            second?.items?.map((i) => i.product?.name),
            ['Coffee', 'Cake']
        )
        const first = await s.purchases.fetchById(d.purchases.first, projection)
        assert.equal(
            first?.items?.map((i) => i.product?.name),
            ['Coffee']
        )
    })

    check('relation criteria: combined with the criteria of the root, paged', async (s, d) => {
        const criteria = new PurchaseCriteria().withOrderBy('NEWEST_FIRST').withProjection({
            id: PV.i64,
            user: PV.filtered({ id: PV.i64 }, new UserCriteria().userName().eq('alice'))
        })
        assert.equal(
            (await s.purchases.fetch(criteria, 0, 1)).map((p) => p.id),
            [d.purchases.third]
        )
        assert.equal(
            (await s.purchases.fetch(criteria, 1, 5)).map((p) => p.id),
            [d.purchases.first]
        )
    })

    // :: Cursor

    check('write: a delete by an empty IN deletes nothing', async (s) => {
        const none = new ProductCriteria()
        none.productId().in([])
        assert.equal(await s.products.delete(none), 0)
        assert.equal(await s.products.count(new ProductCriteria()), 5)
    })

    check('ordering: purchases and users by their orderings', async (s, d) => {
        const purchases = await s.purchases.fetch(new PurchaseCriteria().withOrderBy('MOST_RECENT_PURCHASE_FIRST'))
        assert.equal(ids(purchases), [d.purchases.third, d.purchases.second, d.purchases.first])
        const users = await s.users.fetch(new UserCriteria().withOrderBy('NAME_A_TO_Z'))
        assert.equal(
            users.map((u) => u.name),
            ['Alice Adams', 'Bob Brown', 'Carol Clark']
        )
    })

    const names = async (s: Store, build: (c: ProductCriteria) => unknown) =>
        (await s.products.fetch(products(build).withOrderBy('NAME_A_TO_Z'))).map((p) => p.name)

    // :: Aggregates

    check('aggregate: totals by product over the criteria, ordered by product; a grand total', async (s, d) => {
        const p = d.products
        const all = await s.purchaseItems.totalsByProduct(new PurchaseItemCriteria())
        assert.equal(all, [
            { productId: p.coffee, items: 2, amount: 3, total: 31.5, minPrice: 10.5, maxPrice: 10.5 },
            { productId: p.tea, items: 1, amount: 1, total: 4.25, minPrice: 4.25, maxPrice: 4.25 },
            { productId: p.cocoa, items: 1, amount: 5, total: 35, minPrice: 7, maxPrice: 7 },
            { productId: p.cake, items: 1, amount: 3, total: 31.5, minPrice: 10.5, maxPrice: 10.5 },
            { productId: p.juice, items: 1, amount: 10, total: 30, minPrice: 3, maxPrice: 3 }
        ])
        const alice = new PurchaseItemCriteria()
        alice.userId().eq(d.users.alice)
        assert.equal(
            (await s.purchaseItems.totalsByProduct(alice)).map((t) => [t.productId, t.amount, t.total]),
            [
                [p.coffee, 2, 21],
                [p.tea, 1, 4.25],
                [p.juice, 10, 30]
            ]
        )
        const none = new PurchaseItemCriteria()
        none.amount().gt(100)
        assert.equal(await s.purchaseItems.totalsByProduct(none), [])
        assert.equal(await s.purchaseItems.grandTotal(new PurchaseItemCriteria()), { items: 6, amount: 22 })
        assert.equal(await s.purchaseItems.grandTotal(none), { items: 0, amount: null })
    })

    check(
        'aggregate: the domain spec — fields by name, order by a measure, a top-N, a group of every row',
        async (s, d) => {
            const items = s.purchaseItems
            const all = new PurchaseItemCriteria()
            const byPrice = { price: 'price' }
            const counts = {
                items: Measure.count(),
                amount: Measure.sum('amount'),
                avg: Measure.avg('amount', { scale: 1 })
            }
            assert.equal(await items.aggregate(all, { groupBy: byPrice, measures: counts }), [
                { price: 3, items: 1, amount: 10, avg: 10 },
                { price: 4.25, items: 1, amount: 1, avg: 1 },
                { price: 7, items: 1, amount: 5, avg: 5 },
                { price: 10.5, items: 3, amount: 6, avg: 2 }
            ])
            assert.equal(
                await items.aggregate(all, {
                    groupBy: byPrice,
                    measures: { amount: Measure.sum('amount') },
                    orderBy: [{ by: 'amount', desc: true }],
                    limit: 2
                }),
                [
                    { price: 3, amount: 10 },
                    { price: 10.5, amount: 6 }
                ]
            )
            const alice = new PurchaseItemCriteria()
            alice.userId().eq(d.users.alice)
            assert.equal(
                await items.aggregate(alice, {
                    measures: {
                        lines: Measure.count(),
                        prices: Measure.countDistinct('price'),
                        cheapest: Measure.min('price'),
                        dearest: Measure.max('price')
                    }
                }),
                [{ lines: 3, prices: 3, cheapest: 3, dearest: 10.5 }]
            )
            const none = new PurchaseItemCriteria()
            none.amount().gt(100)
            assert.equal(await items.aggregate(none, { groupBy: byPrice, measures: counts }), [])
            assert.equal(
                await items.aggregate(none, { measures: { items: Measure.count(), amount: Measure.sum('amount') } }),
                [{ items: 0, amount: null }]
            )
            await assert.rejects(
                items.aggregate(all, { measures: { n: Measure.count() }, limit: 0 }),
                InvalidRequestException
            )
            await assert.rejects(
                items.aggregate(all, { groupBy: { x: 'nothing' }, measures: { n: Measure.count() } }),
                InvalidRequestException
            )
        }
    )

    // :: Owned lists

    check(
        'child diff: replaceItems updates by position, inserts, deletes; undone with its transaction',
        async (s, d) => {
            const p = d.products
            const second = d.purchases.second
            const itemsOf = async () =>
                (
                    await s.purchaseItems.fetch(
                        new PurchaseItemCriteria()
                            .withPurchaseId(second)
                            .withOrderBy('OLDEST_FIRST')
                            .withProjection({ id: PV.i64, amount: PV.i32, price: PV.f64, product: { id: PV.i64 } })
                    )
                ).map((i) => [i.id, i.product?.id, i.amount, i.price])
            const [cocoa, coffee] = await itemsOf()
            const item = (productId: number, amount: number): PurchaseItem => ({ amount, product: { id: productId } })
            assert.equal(
                await s.transactions.required(() =>
                    s.purchases.replaceItems(second, [item(p.cocoa, 5), item(p.tea, 2)])
                ),
                { inserted: 0, updated: 1, deleted: 1 }
            )
            assert.equal(await itemsOf(), [cocoa, [coffee[0], p.tea, 2, 4.25]], 'same keys, price recomputed')
            const grown = await s.transactions.required(() =>
                s.purchases.replaceItems(second, [item(p.cocoa, 5), item(p.tea, 2), item(p.juice, 1), item(p.cake, 1)])
            )
            assert.equal(grown, { inserted: 2, updated: 0, deleted: 0 })
            const before = await itemsOf()
            assert.equal(before.length, 4)
            await assert.rejects(
                s.transactions.required(async () => {
                    await s.purchases.replaceItems(second, [item(p.coffee, 9)])
                    throw new Error('rollback')
                }),
                Error
            )
            assert.equal(await itemsOf(), before, 'rolled back')
        }
    )

    // :: Operators

    check('operator: dates compare by instant', async (s, d) => {
        const dates = async (build: (c: PurchaseCriteria) => unknown) => {
            const c = new PurchaseCriteria().withOrderBy('OLDEST_FIRST')
            build(c)
            return ids(await s.purchases.fetch(c))
        }
        const { first, second, third } = d.purchases
        assert.equal(await dates((c) => c.buyDate().ge(day('2024-02-01'))), [second, third])
        assert.equal(await dates((c) => c.buyDate().between(day('2024-01-10'), day('2024-02-15'))), [first, second])
        assert.equal(await dates((c) => c.buyDate().eq(day('2024-03-20'))), [third])
    })

    check('operator: criteria that are not columns of the row', async (s, d) => {
        const purchases = new PurchaseCriteria().withOrderBy('OLDEST_FIRST')
        purchases.productId().eq(d.products.coffee)
        assert.equal(ids(await s.purchases.fetch(purchases)), [d.purchases.first, d.purchases.second])
        const items = new PurchaseItemCriteria()
        items.userId().eq(d.users.alice)
        assert.equal(await s.purchaseItems.count(items), 3)
        const users = new UserCriteria()
        users.roles().containing('MANAGER')
        assert.equal(
            (await s.users.fetch(users)).map((u) => u.userName),
            ['carol']
        )
    })

    // :: Ordering and paging

    // :: Writes

    check('write: insert assigns the key and stores what was given', async (s) => {
        const bean: Product = { name: 'Bread', price: 2.5, description: 'Whole grain' }
        assert.equal(await s.products.insert(bean), true)
        assert.ok(typeof bean.id === 'number', 'the id is written back')
        assert.equal(await s.products.fetchById(bean.id!), { ...bean })
        bean.name = 'changed after insert'
        assert.equal((await s.products.fetchById(bean.id!))?.name, 'Bread', 'the stored row is not the bean')
    })

    check('write: a price is recorded as NUMERIC(20, 2): rounded half away from zero, also on the bean', async (s) => {
        const bean: Product = { name: 'Bread', price: 2.675 }
        await s.products.insert(bean)
        assert.equal(bean.price, 2.68, 'the recorded price is put on the bean')
        assert.equal((await s.products.fetchById(bean.id!))?.price, 2.68)
        assert.equal(await names(s, (c) => c.price().eq(2.68)), ['Bread'])
        assert.equal(await names(s, (c) => c.price().eq(2.675)), [], 'compared with what was recorded')
        await s.products.update({ id: bean.id, price: 1.005 })
        assert.equal((await s.products.fetchById(bean.id!))?.price, 1.01)
        const item: PurchaseItem = { amount: 1, purchase: { id: 1 }, product: { id: bean.id } }
        const purchase: Purchase = {
            user: { id: (await s.users.fetch(new UserCriteria(), 0, 1))[0].id },
            items: [item]
        }
        await s.purchases.insert(purchase)
        assert.equal(item.price, 1.01, "an item's price is its product's, as recorded")
    })

    check('write: a non-finite price is refused', async (s) => {
        await assert.rejects(s.products.insert({ name: 'Bad', price: Number.NaN }), InvalidRequestException)
    })

    check('write: update with a projection writes the projected fields; no value clears', async (s, d) => {
        const id = d.products.coffee
        const updated = await s.products.update({ id, name: 'Ignored', description: undefined }, null, {
            description: PV.str
        })
        assert.equal(updated, true)
        const found = await s.products.fetchById(id)
        assert.absent(found?.description, 'cleared')
        assert.equal(found?.name, 'Coffee', 'not projected, not written')
    })

    check('write: update without projection nor old bean writes the fields with a value', async (s, d) => {
        const id = d.products.tea
        assert.equal(await s.products.update({ id, name: 'Green tea' }), true)
        const found = await s.products.fetchById(id)
        assert.equal([found?.name, found?.price, found?.description], ['Green tea', 4.25, 'Green_leaf'])
    })

    check('write: update with the old bean writes only what changed; nothing changed is false', async (s, d) => {
        const old = (await s.products.fetchById(d.products.cake))!
        assert.equal(await s.products.update({ ...old }, old), false)
        assert.equal(await s.products.update({ ...old, price: 11 }, old), true)
        assert.equal((await s.products.fetchById(d.products.cake))?.price, 11)
        assert.equal(await s.products.update({ id: 987654, name: 'x' }), false, 'no such row')
        await assert.rejects(s.products.update({ name: 'x' }), InvalidRequestException, 'without the key')
    })

    check('write: a unique constraint refuses a second login, trimmed and in any case', async (s) => {
        await assert.rejects(
            s.transactions.required(() => s.users.insert({ userName: ' ALICE ', name: 'Other', password: 'x' })),
            ConstraintViolationException
        )
        assert.equal(await s.users.count(new UserCriteria()), 3)
    })

    check('write: the price of an item is its product’s, also when the product changes', async (s, d) => {
        const item: PurchaseItem = {
            amount: 1,
            price: 999,
            purchase: { id: d.purchases.first },
            product: { id: d.products.cocoa }
        }
        await s.purchaseItems.insert(item)
        assert.equal(item.price, 7, 'recorded price put on the bean')
        assert.equal((await s.purchaseItems.fetchById(item.id!))?.price, 7)
        const old = (await s.purchaseItems.fetchById(item.id!))!
        assert.equal(await s.purchaseItems.update({ ...old, product: { id: d.products.juice } }, old), true)
        assert.equal((await s.purchaseItems.fetchById(item.id!))?.price, 3)
        await assert.rejects(
            s.purchaseItems.insert({ amount: 0, purchase: { id: d.purchases.first }, product: { id: d.products.tea } }),
            InvalidRequestException
        )
    })

    check('write: a delete without criteria is refused', async (s) => {
        await assert.rejects(s.users.delete(new UserCriteria()), InvalidRequestException)
        await assert.rejects(s.products.delete(new ProductCriteria()), InvalidRequestException)
        await assert.rejects(s.purchases.delete(new PurchaseCriteria()), InvalidRequestException)
        await assert.rejects(s.purchaseItems.delete(new PurchaseItemCriteria()), InvalidRequestException)
    })

    check('write: delete by criteria; a purchase takes its items along', async (s, d) => {
        assert.equal(await s.users.delete(new UserCriteria().withUserId(d.users.carol)), 1)
        assert.equal(await s.users.count(new UserCriteria()), 2)
        assert.equal(await s.purchases.delete(new PurchaseCriteria().withPurchaseId(d.purchases.second)), 1)
        assert.equal(await s.purchaseItems.count(new PurchaseItemCriteria().withPurchaseId(d.purchases.second)), 0)
        assert.equal(await s.purchaseItems.count(new PurchaseItemCriteria()), 3)
        const amount = new PurchaseItemCriteria()
        amount.amount().ge(2)
        assert.equal(await s.purchaseItems.delete(amount), 2)
        assert.equal(await s.purchaseItems.count(new PurchaseItemCriteria()), 1)
    })

    // :: Transactions

    check('transaction: required commits on success and returns the result', async (s) => {
        const id = await s.transactions.required(async () => {
            const bean: Product = { name: 'Bread', price: 2 }
            await s.products.insert(bean)
            return bean.id!
        })
        assert.equal((await s.products.fetchById(id))?.name, 'Bread')
    })

    check('transaction: an error rolls back and is rethrown intact', async (s, d) => {
        const boom = new Error('boom')
        let caught: unknown
        try {
            await s.transactions.required(async () => {
                await s.products.insert({ name: 'Bread', price: 2 })
                await s.products.update({ id: d.products.tea, name: 'Changed' })
                await s.users.delete(new UserCriteria().withUserId(d.users.carol))
                throw boom
            })
        } catch (error) {
            caught = error
        }
        assert.ok(caught === boom, 'the same error')
        assert.equal(await s.products.count(new ProductCriteria()), 5)
        assert.equal((await s.products.fetchById(d.products.tea))?.name, 'Tea')
        assert.ok((await s.users.fetchById(d.users.carol)) != null, 'the delete was undone')
    })

    check('transaction: setRollbackOnly rolls back without throwing', async (s) => {
        const result = await s.transactions.required(async (tx) => {
            await s.products.insert({ name: 'Bread', price: 2 })
            tx.setRollbackOnly()
            assert.equal(tx.isRollbackOnly(), true)
            return 'done'
        })
        assert.equal(result, 'done')
        assert.equal(await s.products.count(new ProductCriteria()), 5)
    })

    check('transaction: a failed participant dooms the transaction', async (s) => {
        await assert.rejects(
            s.transactions.required(async (tx) => {
                await s.products.insert({ name: 'Bread', price: 2 })
                try {
                    await s.transactions.required(() => {
                        throw new Error('inner')
                    })
                } catch {
                    // carried on
                }
                assert.equal(tx.isRollbackOnly(), true)
                return 'not a success'
            }),
            TransactionSystemException
        )
        assert.equal(await s.products.count(new ProductCriteria()), 5)
    })

    check('transaction: requiresNew commits on its own', async (s) => {
        await assert.rejects(
            s.transactions.required(async () => {
                await s.products.insert({ name: 'Outer', price: 1 })
                await s.transactions.requiresNew(() =>
                    s.users.insert({ userName: 'inner', name: 'Inner', password: 'x' })
                )
                throw new Error('outer fails')
            }),
            Error
        )
        assert.equal(await s.products.count(products((c) => c.name().eq('Outer'))), 0)
        const inner = new UserCriteria()
        inner.userName().eq('inner')
        assert.equal(await s.users.count(inner), 1)
    })

    check('transaction: a requiresNew that fails leaves the outer one alone', async (s) => {
        await s.transactions.required(async (tx) => {
            await s.products.insert({ name: 'Outer', price: 1 })
            try {
                await s.transactions.requiresNew(async () => {
                    await s.users.insert({ userName: 'inner', name: 'Inner', password: 'x' })
                    throw new Error('inner fails')
                })
            } catch {
                // the outer carries on
            }
            assert.equal(tx.isRollbackOnly(), false)
        })
        assert.equal(await s.products.count(products((c) => c.name().eq('Outer'))), 1)
        assert.equal(await s.users.count(new UserCriteria()), 3)
    })

    check('transaction: afterCommit runs after the commit of the physical transaction only', async (s) => {
        const log: string[] = []
        await s.transactions.required(async () => {
            s.transactions.afterCommit(() => {
                log.push('outer')
            })
            await s.transactions.required(async () => {
                s.transactions.afterCommit(() => {
                    log.push('joined')
                })
            })
            log.push('end of work')
        })
        assert.equal(log, ['end of work', 'outer', 'joined'])
        log.length = 0
        await s.transactions
            .required(async () => {
                await s.transactions.requiresNew(async () => {
                    s.transactions.afterCommit(() => {
                        log.push('new')
                    })
                })
                s.transactions.afterCommit(() => {
                    log.push('rolled back')
                })
                throw new Error('rollback')
            })
            .catch(() => undefined)
        assert.equal(log, ['new'])
        log.length = 0
        s.transactions.afterCommit(() => {
            log.push('no transaction')
        })
        assert.equal(log, ['no transaction'], 'runs at once')
    })

    check('transaction: mandatory, never, supports and notSupported', async (s) => {
        const t = s.transactions
        await assert.rejects(
            t.mandatory(() => 1),
            TransactionRequiredException
        )
        assert.equal(await t.never((tx) => tx.isActive()), false)
        assert.equal(await t.supports((tx) => tx.isActive()), false)
        await t.required(async (tx) => {
            assert.equal(tx.isActive(), true)
            assert.equal(await t.mandatory((inner) => inner.isActive()), true)
            assert.equal(await t.supports((inner) => inner.isActive()), true)
            await assert.rejects(
                t.never(() => 1),
                TransactionNotAllowedException
            )
            assert.equal(await t.notSupported((inner) => inner.isActive()), false)
            assert.equal(tx.isActive(), true, 'resumed')
        })
    })

    return checks
}
