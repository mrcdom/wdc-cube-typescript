/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    ConcurrentUpdateException,
    ConstraintViolationException,
    ProjectionValues,
    type Repository
} from 'wdc-persistence-domain'

import { assert } from './assert.js'
import { type Catalog, type CatalogSeed, type ProductReader, seedCatalog } from './catalog.js'
import type { ConformanceCheck } from './checks.js'
import { type Product, ProductCriteria } from './store.js'

const PV = ProjectionValues.INSTANCE

/** The products as a backend that also writes them, one at a time and with no transaction, serves them. */
export type ProductWriter = ProductReader &
    Pick<Repository<Product, ProductCriteria, number>, 'insert' | 'update' | 'delete'>

/**
 * A catalog whose repository writes: each write is seen by the next read. A database writes in a transaction of its
 * own; a search engine refreshes the index.
 */
export interface WritingCatalog extends Catalog {
    readonly products: ProductWriter
    /**
     * Whether a write over a stale read is refused (`ConcurrentUpdateException`, optimistic concurrency): the version
     * read with the data goes with the write. Without it, the write sends only the fields that changed since the read,
     * and keeps what another write changed in the others.
     */
    readonly versioned: boolean
}

/** Creates an **empty** writing catalog for each check. */
export type WritingCatalogFactory = () => WritingCatalog | Promise<WritingCatalog>

const byId = (id: number) => new ProductCriteria().withProductId(id)

/**
 * The writes suite: what every backend that writes must do alike, with no transaction — the insert, the partial
 * update, the delete, and a write over a stale read. It starts from the catalog's products ({@link seedCatalog}).
 * The transactions are the store suite's ({@link storeConformance}), which a database runs besides.
 *
 * ```ts
 * for (const check of writesConformance(() => createCatalog())) it(check.name, () => check.run())
 * ```
 */
export function writesConformance(factory: WritingCatalogFactory): ConformanceCheck[] {
    const checks: ConformanceCheck[] = []
    const check = (name: string, body: (catalog: WritingCatalog, seed: CatalogSeed) => Promise<void>) => {
        checks.push({
            name,
            async run() {
                const catalog = await factory()
                const seed = await seedCatalog(catalog)
                await body(catalog, seed)
            }
        })
    }

    check('writes: insert assigns the key when absent; the next read sees the row as written', async (s) => {
        const bread: Product = { name: 'Bread', price: 2.5, description: 'Rye' }
        assert.equal(await s.products.insert(bread), true)
        assert.ok(typeof bread.id === 'number', 'the key is set on the bean')
        const found = await s.products.fetchById(bread.id!)
        assert.equal([found?.name, found?.price, found?.description], ['Bread', 2.5, 'Rye'])

        const salt: Product = { name: 'Salt', price: 1 }
        await s.products.insert(salt)
        const plain = await s.products.fetchById(salt.id!)
        assert.equal(plain?.name, 'Salt')
        assert.absent(plain?.description, 'a field the insert left out stays without value')
        assert.equal(await s.products.count(new ProductCriteria()), 7)
    })

    check(
        'writes: an insert with a key already taken is a ConstraintViolationException; the row is kept',
        async (s, d) => {
            await assert.rejects(
                s.products.insert({ id: d.products.coffee, name: 'Other', price: 1 }),
                ConstraintViolationException
            )
            const coffee = await s.products.fetchById(d.products.coffee)
            assert.equal([coffee?.name, coffee?.price], ['Coffee', 10.5])
            assert.equal(await s.products.count(new ProductCriteria()), 5)
        }
    )

    check('writes: update writes the fields the projection marks; one without value there is cleared', async (s, d) => {
        const changed = await s.products.update({ id: d.products.tea, name: 'Ignored', price: 5 }, null, {
            price: PV.f64,
            description: PV.str
        })
        assert.equal(changed, true)
        const tea = await s.products.fetchById(d.products.tea)
        assert.equal([tea?.name, tea?.price], ['Tea', 5], 'the name is not in the projection: kept')
        assert.absent(tea?.description, 'the description is in the projection, without value: cleared')
    })

    check('writes: update with the read writes the fields that differ; none differing, nothing', async (s, d) => {
        const read = (await s.products.fetchById(d.products.cake))!
        const renamed = { ...read, name: 'Cheesecake' }
        assert.equal(await s.products.update(renamed, read), true)
        const cake = await s.products.fetchById(d.products.cake)
        assert.equal([cake?.name, cake?.price, cake?.description], ['Cheesecake', 10.5, 'Chocolate cake'])

        const again = (await s.products.fetchById(d.products.cake))!
        assert.equal(await s.products.update({ ...again }, again), false, 'nothing differs: nothing written')
    })

    check('writes: update of a key no row has is false, and writes nothing', async (s) => {
        assert.equal(await s.products.update({ id: 987654, name: 'Ghost' }, null, { name: PV.str }), false)
        assert.equal(await s.products.fetchById(987654), null)
        assert.equal(await s.products.count(new ProductCriteria()), 5)
    })

    check('writes: over a stale read, the other write is kept — merged, or refused when versioned', async (s, d) => {
        const first = (await s.products.fetchById(d.products.juice))!
        const second = (await s.products.fetchById(d.products.juice))!
        assert.equal(await s.products.update({ ...second, price: 4 }, second), true)

        const stale = s.products.update({ ...first, name: 'Lemonade' }, first)
        if (s.versioned) {
            await assert.rejects(stale, ConcurrentUpdateException)
            const juice = await s.products.fetchById(d.products.juice)
            assert.equal([juice?.name, juice?.price], ['Juice', 4], 'refused: nothing of it written')
        } else {
            assert.equal(await stale, true)
            const juice = await s.products.fetchById(d.products.juice)
            assert.equal([juice?.name, juice?.price], ['Lemonade', 4], 'only the name differed from its read')
        }
    })

    check('writes: delete by the key — how many; the next read no longer sees the row', async (s, d) => {
        assert.equal(await s.products.delete(byId(d.products.cocoa)), 1)
        assert.equal(await s.products.fetchById(d.products.cocoa), null)
        assert.equal(await s.products.count(new ProductCriteria()), 4)
        assert.equal(await s.products.delete(byId(d.products.cocoa)), 0, 'gone already: none')
    })

    return checks
}
