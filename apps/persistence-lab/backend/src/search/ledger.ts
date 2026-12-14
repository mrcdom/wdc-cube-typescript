import type { SqlExecutor } from 'wdc-persistence-sql'

import { DocMappingBuilder, type DocBulkOperation, type DocQuery, type EsExecutor } from 'wdc-persistence-elastic'

/**
 * A dashboard's index: the stock moves of the lab as facts, and the categories as a catalog beside them — two kinds of
 * document in one index, told apart by a discriminator (`type`). A move carries its product's and its category's
 * names, copied in when written, so a panel reads one index; the catalog is searched by words, and what it finds
 * becomes a criterion of the facts (a semi-join).
 *
 * And a cache: a summary per product, written by id with the time it was made, kept only in `_id` and its fields.
 */

export const LEDGER_INDEX = 'ledger'
export const SUMMARY_INDEX = 'stock_summary'

export interface LedgerMove {
    /** `m` and the row's id. */
    id?: string
    productId?: number
    product?: string
    /** A product without a category leaves both blank: what the panel offers as "(blank)". */
    categoryId?: number | null
    category?: string | null
    /** Signed: a move in is positive, a move out negative. */
    quantity?: number
    movedOn?: string
    note?: string | null
}

export interface LedgerCategory {
    id?: number
    name?: string
    namePt?: string | null
}

export interface StockSummary {
    /** `product-` and the product's id: the document's `_id`, not a field of its source. */
    key?: string
    productId?: number
    stock?: number
    moves?: number
    lastMove?: string | null
    savedAt?: Date
}

export interface LedgerIndex {
    readonly MOVES: DocQuery<LedgerMove>
    readonly CATEGORIES: DocQuery<LedgerCategory>
    readonly SUMMARIES: DocQuery<StockSummary>
}

// #region ledger-mapping
export function ledgerMappings(executor: () => EsExecutor): LedgerIndex {
    // prettier-ignore
    const MOVES = new DocMappingBuilder<LedgerMove>()
        .setIndex(LEDGER_INDEX)
        .setDiscriminator('type', 'move')          // every search of this kind starts with { term: { type: 'move' } }
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .addStr ('id',         'move_id')
        // its partition beside it: an exact count of distinct products, read with the groups
        .addI64 ('productId',  'product_id', { partitions: { path: 'product_part', count: 4 } })
        .addStr ('product')
        .addI64 ('categoryId', 'category_id')
        .addStr ('category',   'category',   { fold: 'category.fold' })
        .addI32 ('quantity')
        .addDate('movedOn',    'moved_on',   { format: 'yyyy-MM-dd' })
        .addStr ('note')
        .build()

    // prettier-ignore
    const CATEGORIES = new DocMappingBuilder<LedgerCategory>()
        .setIndex(LEDGER_INDEX)
        .setDiscriminator('type', 'category')
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .addI64('id',     'category_id')
        .addStr('name',   'category',    { fold: 'category.fold', words: 'category.words' })
        .addStr('namePt', 'category_pt', { words: 'category_pt.words' })
        .build()

    // prettier-ignore
    const SUMMARIES = new DocMappingBuilder<StockSummary>()
        .setIndex(SUMMARY_INDEX)
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('key')
        .addStr('key',       '_id')                 // the key is the document's _id, and nothing else
        .addI64('productId', 'product_id')
        .addI32('stock')
        .addI32('moves')
        .addStr('lastMove',  'last_move')
        .addOdt('savedAt',   'saved_at')
        .build()

    return { MOVES, CATEGORIES, SUMMARIES }
}
// #endregion ledger-mapping

// #region ledger-documents
/**
 * Writes the dashboard's index from SQL: the categories, and every stock move with its product's and category's
 * names. One index for both kinds: it is created from the moves' mapping with the categories' merged over it.
 */
export async function indexLedger(sql: SqlExecutor, { MOVES, CATEGORIES, SUMMARIES }: LedgerIndex): Promise<number> {
    const catalog = CATEGORIES.toIndexMapping()
    await MOVES.createIndex({ settings: catalog.settings, mappings: catalog.mappings })
    await SUMMARIES.createIndex()
    await MOVES.deleteWhere(null, { refresh: true })
    await CATEGORIES.deleteWhere(null, { refresh: true })
    await SUMMARIES.deleteWhere(null, { refresh: true })
    const categories = (await sql.query('SELECT id, name, name_pt FROM category ORDER BY id', [])).rows as {
        id: number | string
        name: string
        name_pt: string | null
    }[]
    const moves = (
        await sql.query(
            `SELECT m.id, m.product_id, p.name AS product, p.category_id, c.name AS category, m.quantity,
                    to_char(m.moved_at, 'YYYY-MM-DD') AS moved_on, m.note
               FROM stock_move m JOIN product p ON p.id = m.product_id
               LEFT JOIN category c ON c.id = p.category_id
              ORDER BY m.id`,
            []
        )
    ).rows as {
        id: number | string
        product_id: number | string
        product: string
        category_id: number | string | null
        category: string | null
        quantity: number
        moved_on: string
        note: string | null
    }[]
    await CATEGORIES.bulk(categories.map((c) => ({ save: { id: Number(c.id), name: c.name, namePt: c.name_pt } })))
    const operations: DocBulkOperation<LedgerMove>[] = moves.map((m) => ({
        save: {
            id: `m${m.id}`,
            productId: Number(m.product_id),
            product: m.product,
            categoryId: m.category_id === null ? null : Number(m.category_id),
            category: m.category,
            quantity: m.quantity,
            movedOn: m.moved_on,
            note: m.note
        }
    }))
    for (let i = 0; i < operations.length; i += 5000) {
        await MOVES.bulk(operations.slice(i, i + 5000), i + 5000 >= operations.length ? { refresh: true } : {})
    }
    return categories.length + moves.length
}
// #endregion ledger-documents
