import { ProjectionValues } from 'wdc-persistence-domain'
import { ProductCriteria, PRODUCT_KINDS, StockMoveCriteria, type Product } from 'wdc-persistence-lab-model'

import type { Chapter } from '../lab.js'
import { ALL_SCALARS, int, ints, oneOf, text } from './params.js'

/**
 * The chapters that write. Every scenario runs inside a transaction that it marks rollback-only at the end: the
 * statements are real, the answer is read back inside the transaction, and the data the next visitor sees is the
 * seed's.
 */

const PV = ProjectionValues.INSTANCE

/** The id the inserted product takes: explicit, so both backends answer the same (a sequence is not rolled back). */
const NEW_PRODUCT_ID = 5001

/** A fixed moment, so the two backends write the same `created_at`. */
const CREATED_AT = new Date('2026-12-01T09:30:00Z')

export const writes: Chapter = {
    insert: {
        source: ['demo-insert', 'sql-product-repository'],
        // #region demo-insert
        async run({ repos, narrate }, params) {
            // Try the sku of another product (OFF-0001) for the unique key, more than 12 characters for the column's
            // size, or a price that is not a number: each one is refused with a typed exception.
            const product: Product = {
                id: NEW_PRODUCT_ID,
                sku: text(params, 'sku', 'LAB-NEW-1'),
                name: text(params, 'name', 'Lab notebook'),
                kind: oneOf(params, 'kind', PRODUCT_KINDS, 'GOOD'),
                price: text(params, 'price', '12.345'),
                rating: 4,
                releasedOn: '2026-11-30',
                createdAt: CREATED_AT,
                attributes: { color: 'teal', warrantyMonths: 12 },
                category: { id: 2 }
            }
            return repos.transactions.required(async (tx) => {
                const inserted = await repos.products.insert(product)
                narrate(`insert answered ${inserted}; the price as the column keeps it: ${product.price}`)
                const stored = await repos.products.fetchById(NEW_PRODUCT_ID, {
                    ...ALL_SCALARS,
                    category: { id: PV.i64, name: PV.str }
                })
                tx.setRollbackOnly()
                narrate('marked rollback-only: the product is gone when the transaction ends')
                return { inserted, stored }
            })
        }
        // #endregion demo-insert
    },
    update: {
        source: ['demo-update', 'sql-product-repository'],
        // #region demo-update
        async run({ repos, narrate }, params) {
            // update(new, old, projection) writes only the projected fields whose value changed.
            const id = int(params, 'productId', 3, 1, 120)
            const projection: Product = { id: PV.i64, name: PV.str, price: PV.bDec, rating: PV.i32, active: PV.bool }
            return repos.transactions.required(async (tx) => {
                const before = await repos.products.fetchById(id, projection)
                if (before === null) return { before, changed: false }
                const after: Product = { ...before }
                if (typeof params.name === 'string' && params.name !== '') after.name = params.name
                if (typeof params.price === 'string' && params.price !== '') after.price = params.price
                if (params.rating !== undefined && params.rating !== '') after.rating = int(params, 'rating', 3, 1, 5)
                const changed = await repos.products.update(after, before, projection)
                narrate(changed ? 'only the changed columns were written' : 'nothing changed: no statement was sent')
                const again = await repos.products.update(after, after, projection)
                narrate(`the same update a second time answered ${again}`)
                const stored = await repos.products.fetchById(id, projection)
                tx.setRollbackOnly()
                return { before, changed, again, stored }
            })
        }
        // #endregion demo-update
    },
    notes: {
        source: ['demo-notes', 'sql-replace-notes', 'memory-replace-notes'],
        // #region demo-notes
        async run({ repos, narrate }, params) {
            // An owned, ordered list: the notes become exactly these, position by position, in the request's
            // language. Product 1 has three notes; try fewer, more, or the same ones in another order.
            const id = int(params, 'productId', 1, 1, 120)
            const texts = Array.isArray(params.notes) ? params.notes.map(String).slice(0, 10) : ['First', 'Second']
            const projection: Product = { id: PV.i64, notes: [{ pos: PV.i32, text: PV.str }] }
            return repos.transactions.required(async (tx) => {
                const before = await repos.products.fetchById(id, projection)
                const diff = await repos.products.replaceNotes(
                    id,
                    texts.map((t, i) => ({ pos: i + 1, text: t }))
                )
                narrate(`${diff.updated} updated, ${diff.inserted} inserted, ${diff.deleted} deleted`)
                const after = await repos.products.fetchById(id, projection)
                tx.setRollbackOnly()
                return { before: before?.notes ?? [], diff, after: after?.notes ?? [] }
            })
        }
        // #endregion demo-notes
    },
    tags: {
        source: ['demo-tags'],
        // #region demo-tags
        async run({ repos, narrate }, params) {
            // A many-to-many link with a composite key: the tags of a product become this set — the ones removed in
            // one delete, the ones added in one multi-row insert, the ones kept untouched.
            const id = int(params, 'productId', 1, 1, 120)
            const tagIds = ints(params, 'tagIds').filter((t) => t <= 8)
            const projection: Product = { id: PV.i64, tags: new Set([{ id: PV.i64, name: PV.str }]) }
            return repos.transactions.required(async (tx) => {
                const before = await repos.products.fetchById(id, projection)
                const diff = await repos.products.setTags(id, tagIds)
                narrate(`${diff.inserted} added, ${diff.deleted} removed`)
                const after = await repos.products.fetchById(id, projection)
                tx.setRollbackOnly()
                return { before: before?.tags ?? [], diff, after: after?.tags ?? [] }
            })
        }
        // #endregion demo-tags
    },
    delete: {
        source: ['demo-delete', 'sql-product-repository'],
        // #region demo-delete
        async run({ repos, narrate }, params) {
            // delete requires the key criterion; the product's tags, notes and moves go with it.
            const id = int(params, 'productId', 1, 1, 120)
            const criteria = new ProductCriteria().withProductId(id)
            return repos.transactions.required(async (tx) => {
                const moves = await repos.moves.count(movesOf(id))
                const deleted = await repos.products.delete(criteria)
                narrate(`deleted ${deleted} product(s), which had ${moves} stock move(s)`)
                const left = {
                    products: await repos.products.count(criteria),
                    moves: await repos.moves.count(movesOf(id))
                }
                tx.setRollbackOnly()
                return { deleted, movesBefore: moves, left }
            })
        }
        // #endregion demo-delete
    },
    deleteWithoutKey: {
        source: ['demo-delete-without-key'],
        // #region demo-delete-without-key
        async run({ repos }) {
            // A delete with no key criterion would empty the table: the repository refuses it before any statement.
            const criteria = new ProductCriteria()
            criteria.kind().eq('SERVICE')
            return repos.transactions.required(() => repos.products.delete(criteria))
        }
        // #endregion demo-delete-without-key
    }
}

function movesOf(productId: number): StockMoveCriteria {
    const criteria = new StockMoveCriteria()
    criteria.productId().eq(productId)
    return criteria
}
