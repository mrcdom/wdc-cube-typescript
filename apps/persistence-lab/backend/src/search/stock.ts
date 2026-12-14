import type { SqlExecutor } from 'wdc-persistence-sql'

import {
    DocMappingBuilder,
    type DocBulkOperation,
    type DocQuery,
    type EsExecutor,
    type RelationTarget
} from 'wdc-persistence-elastic'

/**
 * Parents and children in one index: the products and their stock moves, a join of Elasticsearch. A move is a
 * document of its own, in its product's shard, so it can be written without writing the product again — and searched
 * from either side: the products by their moves (`has_child`), the moves by their product (`has_parent`).
 *
 * Orama has no join: the index exists in the Docker mode only, and is written when a scenario first asks for it.
 */

export const STOCK_INDEX = 'stock'

export interface StockProduct {
    id?: number
    sku?: string
    name?: string
    category?: string | null
    moves?: StockMove[]
}

export interface StockMove {
    /** `m` and the row's id: the products' ids are numbers too, and the index holds both. */
    id?: string
    quantity?: number
    movedOn?: string
    note?: string
    product?: StockProduct
}

/** The criteria of the moves of a product, as a relation reads them. */
export interface MoveCriteria {
    /** Deliveries of at least this many units (a move out has a negative quantity). */
    readonly atLeast?: number
    /** The largest deliveries first. */
    readonly largestFirst?: boolean
}

/** The criteria of the product of a move. */
export interface StockProductCriteria {
    readonly category?: string
}

export interface StockIndex {
    readonly PRODUCTS: DocQuery<StockProduct>
    readonly MOVES: DocQuery<StockMove>
}

// #region stock-mapping
export function stockMappings(executor: () => EsExecutor): StockIndex {
    const moves: RelationTarget<StockMove, DocQuery<StockMove>> = {
        get QUERY() {
            return MOVES
        },
        conditions: (criteria, scope) => {
            const c = criteria as MoveCriteria
            return c.atLeast === undefined ? null : { range: { [scope.field('quantity').exact]: { gte: c.atLeast } } }
        },
        order: (criteria, scope) =>
            (criteria as MoveCriteria).largestFirst
                ? [scope.field('quantity').desc(), scope.field('movedOn').desc()]
                : [scope.field('movedOn').desc()]
    }
    const product: RelationTarget<StockProduct, DocQuery<StockProduct>> = {
        get QUERY() {
            return PRODUCTS
        },
        conditions: (criteria, scope) => {
            const c = criteria as StockProductCriteria
            return c.category === undefined ? null : { term: { [scope.field('category').exact]: c.category } }
        }
    }

    // prettier-ignore
    const PRODUCTS: DocQuery<StockProduct> = new DocMappingBuilder<StockProduct>()
        .setIndex(STOCK_INDEX)
        .setJoin('relation', 'product')         // parents and children share the index
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .addI64      ('id')
        .addStr      ('sku')
        .addStr      ('name')
        .addStr      ('category')
        .addChildList('moves', moves)
        .build()

    // prettier-ignore
    const MOVES: DocQuery<StockMove> = new DocMappingBuilder<StockMove>()
        .setIndex(STOCK_INDEX)
        .setJoin('relation', 'move')
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .addStr     ('id',       'move_id')
        .addI32     ('quantity')
        .addDate    ('movedOn',  'moved_on', { format: 'yyyy-MM-dd' })
        .addStr     ('note')
        .addParent  ('product',  product)
        .build()

    return { PRODUCTS, MOVES }
}
// #endregion stock-mapping

// #region stock-documents
/**
 * Writes the index from SQL: every product as a parent, every stock move as its child. A move takes its product's id
 * (`parent`), which is also the shard it is written to. Emptied first: the rows are the truth, the index a copy.
 */
export async function indexStock(sql: SqlExecutor, { PRODUCTS, MOVES }: StockIndex): Promise<number> {
    await PRODUCTS.createIndex()
    await PRODUCTS.deleteWhere(null, { refresh: true })
    await MOVES.deleteWhere(null, { refresh: true })
    const products = (
        await sql.query(
            `SELECT p.id, p.sku, p.name, c.name AS category
               FROM product p LEFT JOIN category c ON c.id = p.category_id ORDER BY p.id`,
            []
        )
    ).rows as { id: number | string; sku: string; name: string; category: string | null }[]
    const moves = (
        await sql.query(
            `SELECT id, product_id, quantity, to_char(moved_at, 'YYYY-MM-DD') AS moved_on, note
               FROM stock_move ORDER BY id`,
            []
        )
    ).rows as { id: number | string; product_id: number | string; quantity: number; moved_on: string; note: string }[]
    await PRODUCTS.bulk(
        products.map((p) => ({ save: { id: Number(p.id), sku: p.sku, name: p.name, category: p.category } }))
    )
    const operations: DocBulkOperation<StockMove>[] = moves.map((m) => ({
        save: { id: `m${m.id}`, quantity: m.quantity, movedOn: m.moved_on, note: m.note },
        parent: Number(m.product_id)
    }))
    for (let i = 0; i < operations.length; i += 5000) {
        await MOVES.bulk(operations.slice(i, i + 5000), i + 5000 >= operations.length ? { refresh: true } : {})
    }
    return products.length + moves.length
}
// #endregion stock-documents
