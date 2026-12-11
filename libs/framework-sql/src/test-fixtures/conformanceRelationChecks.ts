/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// New checks of the store conformance suite, written against `wdc-framework-memory/conformance` only (backend
// neutral): to be moved into the shared suite (`checks.ts`) once the memory backend answers them too. Until then they
// run here, over SQL.

import { ProjectionList, ProjectionValues } from 'wdc-framework-domain'
import {
    assert,
    ProductCriteria,
    PurchaseCriteria,
    seedStore,
    UserCriteria,
    type ConformanceCheck,
    type Product,
    type Purchase,
    type PurchaseItem,
    type Seed,
    type Store,
    type StoreFactory
} from 'wdc-framework-memory/conformance'

const PV = ProjectionValues.INSTANCE

type CheckBody = (store: Store, seed: Seed) => Promise<void>

/** The checks of filtered to-one relations (`ProjectionValues.filtered`) and of the slice of a root fetch. */
export function relationConformance(factory: StoreFactory): ConformanceCheck[] {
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
        const criteria = new PurchaseCriteria()
            .withOrderBy('NEWEST_FIRST')
            .withProjection({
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

    return checks
}
