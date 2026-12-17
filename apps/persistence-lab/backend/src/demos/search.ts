import { ConcurrentUpdateException, Criteria, ProjectionList, ProjectionValues } from 'wdc-persistence-domain'
import {
    PRODUCT_FACETS,
    PRODUCT_ORDERINGS,
    ProductCriteria,
    ProductKind,
    type ProductDoc,
    type ProductOrderBy
} from 'wdc-persistence-lab-model'

import { LabRequestError, type Chapter, type ScenarioContext } from '../lab.js'
import { indexProducts } from '../search/indexer.js'
import { indexStock, type MoveCriteria, type StockIndex, type StockMove, type StockProduct } from '../search/stock.js'
import { generateLabData } from '../seed.js'
import { LIST, int, json, oneOf, text } from './params.js'

/**
 * Search: the products in a search index — Orama beside PGlite, or Elasticsearch in the Docker mode — written from the
 * SQL rows and read by `wdc-persistence-elastic`, with the criteria of the SQL chapters.
 */

const PV = ProjectionValues.INSTANCE
const SEARCH_LIST: ProductDoc = {
    id: PV.i64,
    sku: PV.str,
    name: PV.str,
    kind: 'GOOD',
    price: PV.bDec,
    category: PV.str
}
const ids = (rows: readonly { id?: number }[]) => rows.map((r) => r.id!)
/** The product the writing scenarios change, and put back. */
const SYNC_ID = 7
const ORDERS = PRODUCT_ORDERINGS.filter((o) => o !== 'STOCK_LOW_FIRST')
/** The categories of the goods: the products that have stock moves. */
const STOCK_CATEGORIES = ['Office', 'Kitchen', 'Garden', 'Paper', 'Pens', 'Cookware', 'Tools']

/** A scenario that needs Elasticsearch: a parent-child join, which Orama refuses; the page does not offer it there. */
function needsElasticsearch(ctx: ScenarioContext): void {
    if (ctx.repos.search.engine !== 'Elasticsearch') {
        throw new LabRequestError('this scenario needs Elasticsearch: start the lab in the Docker mode')
    }
}

/** The stock indexes written already: the moves are not changed by any scenario, so once per database is enough. */
const STOCK_WRITTEN = new WeakSet<StockIndex>()

/** The stock index, written from SQL the first time a scenario asks for it. */
async function stockIndex(ctx: ScenarioContext): Promise<StockIndex> {
    const stock = ctx.db.stock
    if (!STOCK_WRITTEN.has(stock)) {
        const written = await indexStock(ctx.db.executor, stock)
        ctx.narrate(`wrote the stock index: ${written} documents, products and their moves`)
        STOCK_WRITTEN.add(stock)
    }
    return stock
}

/** Writes the documents of these products again, from SQL: what a scenario that changed them leaves behind. */
async function reindex(ctx: ScenarioContext, productIds: readonly number[]): Promise<void> {
    await indexProducts(ctx.db.executor, ctx.db.documents, productIds)
}

const SCENARIOS = {
    index: {
        source: ['demo-search-index', 'index-documents', 'document-mapping'],
        // #region demo-search-index
        async run(ctx, params) {
            // The index is a copy of the rows: SQL reads every product with its category, its tags and its notes, and
            // one bulk writes their documents. The lab ran this when it loaded; here it runs again.
            const written = await indexProducts(ctx.db.executor, ctx.db.documents)
            const id = int(params, 'productId', 1, 1, 1_000_000)
            return { written, document: await ctx.db.documents.fetchById(id, null) }
        }
        // #endregion demo-search-index
    },
    same: {
        source: ['demo-search-same', 'search-conditions'],
        // #region demo-search-same
        async run({ repos, narrate }, params) {
            // One criteria, two engines: the SQL repository and the search repository read the same ProductCriteria.
            const criteria = () => ProductCriteria.fromJson(json(params, 'criteria') as never)
            const limit = int(params, 'limit', 10, 1, 50)
            const sql = await repos.products.fetchAndCount(criteria().withProjection(LIST), 0, limit)
            const found = await repos.search.fetchAndCount(criteria().withProjection(SEARCH_LIST as never), 0, limit)
            const same = sql.totalItems === found.totalItems && ids(sql.items).join() === ids(found.items).join()
            narrate(same ? 'the same products, in the same order' : 'the answers differ')
            return {
                sql: { total: sql.totalItems, ids: ids(sql.items) },
                search: { total: found.totalItems, ids: ids(found.items) },
                rows: found.items
            }
        }
        // #endregion demo-search-same
    },
    words: {
        source: ['demo-search-words', 'reader-mapping'],
        // #region demo-search-words
        async run({ repos }, params) {
            // Each word asked starts a word of the name, accents and case aside — in SQL and in the index alike.
            const words = text(params, 'words', 'cad')
            const criteria = () => new ProductCriteria().name().matchingWords(words)
            const found = await repos.search.fetchAndCount(criteria(), 0, 10)
            const sql = await repos.products.count(criteria())
            return { words, total: found.totalItems, sqlTotal: sql, rows: found.items }
        }
        // #endregion demo-search-words
    },
    cursor: {
        source: ['demo-search-cursor', 'search-conditions'],
        // #region demo-search-cursor
        async run({ repos, narrate }, params) {
            // A page at a time by cursor: the sort values of the last document, and the total, in one search.
            const orderBy = oneOf(params, 'orderBy', ORDERS, 'PRICE_HIGH_FIRST') as ProductOrderBy
            const size = int(params, 'size', 5, 1, 20)
            const criteria = new ProductCriteria().active().eq(true).withOrderBy(orderBy)
            const pages = []
            let cursor: string | null = null
            for (let page = 1; page <= 3; page++) {
                const step = await repos.search.fetchAfterAndCount(criteria, cursor, size)
                pages.push({ page, total: step.totalItems, rows: step.items })
                narrate(`page ${page}: ${step.items.length} of ${step.totalItems}`)
                cursor = step.next
                if (cursor === null) break
            }
            return { next: cursor, pages }
        }
        // #endregion demo-search-cursor
    },
    facets: {
        source: ['demo-search-facets'],
        // #region demo-search-facets
        async run({ repos }, params) {
            // A filter panel: the active products, filtered by the words of their name and by a kind. Each field
            // offers its values among the products the OTHER filters keep: the kind is left out of its own field.
            const words = text(params, 'words', '')
            const kind = oneOf(params, 'kind', ['(any)', ...Object.values(ProductKind)], '(any)')
            const typed = text(params, 'category', '')
            const criteria = new ProductCriteria().active().eq(true)
            if (words.trim()) criteria.name().matchingWords(words)
            if (kind !== '(any)') criteria.kind().eq(kind)
            const out: Record<string, unknown> = { total: await repos.search.count(criteria) }
            for (const [facet, own] of PRODUCT_FACETS) {
                const slice = own === null ? criteria : Criteria.without(criteria, own)
                out[facet] = await repos.search.distinctValues(facet, slice, { limit: 20 })
            }
            // the autocomplete of the category: the exact one, then those that start with the text, then the rest
            if (typed.trim()) {
                out['categorySuggestions'] = await repos.search.distinctValues(
                    'category',
                    Criteria.without(criteria, 'categoryId'),
                    { limit: 5, text: typed }
                )
            }
            return out
        }
        // #endregion demo-search-facets
    },
    export: {
        source: ['demo-search-export'],
        // #region demo-search-export
        async run({ repos, narrate }, params) {
            // An export: the documents in order, a step at a time over a point in time, the total checked first.
            const batch = int(params, 'batch', 25, 5, 100)
            const criteria = new ProductCriteria().withOrderBy('NAME').withProjection(SEARCH_LIST as never)
            let read = 0
            let first: ProductDoc | undefined
            let last: ProductDoc | undefined
            for await (const doc of repos.search.stream(criteria, { batch, max: 10_000 })) {
                first ??= doc
                last = doc
                read++
            }
            narrate(`read ${read} documents in steps of ${batch}`)
            return { read, first, last }
        }
        // #endregion demo-search-export
    },
    sync: {
        source: ['demo-search-sync', 'index-documents'],
        cleanup: async (ctx) => {
            // the seed's price back, and the document written from it
            const seeded = generateLabData().products.find((p) => p.id === SYNC_ID)!
            await ctx.db.executor.query('UPDATE product SET price = $1 WHERE id = $2', [seeded.price, SYNC_ID])
            await reindex(ctx, [SYNC_ID])
        },
        // #region demo-search-sync
        async run(ctx) {
            // The row changes in a transaction; its document is written again after the commit — never before, and
            // not at all if the transaction rolls back.
            const { repos, narrate } = ctx
            const before = await repos.search.fetchById(SYNC_ID)
            await repos.transactions.required(async () => {
                const old = (await repos.products.fetchById(SYNC_ID))!
                await repos.products.update({ ...old, price: '999.99' }, old)
                repos.transactions.afterCommit(async () => {
                    narrate('after commit: the document is written again')
                    await reindex(ctx, [SYNC_ID])
                })
                narrate('updated the row; the index still has the old price')
            })
            return { before: before?.price, after: (await repos.search.fetchById(SYNC_ID))?.price }
        }
        // #endregion demo-search-sync
    },
    versions: {
        source: ['demo-search-versions'],
        cleanup: (ctx) => reindex(ctx, [SYNC_ID]),
        // #region demo-search-versions
        async run({ repos, narrate }) {
            // Two readers of the same document; the first one writes. The second wrote over what it read, which is
            // no longer the document: its write is refused.
            const first = (await repos.search.fetchById(SYNC_ID))!
            const second = (await repos.search.fetchById(SYNC_ID))!
            await repos.search.update({ ...first, name: `${first.name} (edited)` }, first)
            narrate('the first reader wrote the name')
            try {
                await repos.search.update({ ...second, sku: 'SKU-OVER' }, second)
                narrate('the second reader wrote too')
            } catch (error) {
                if (!(error instanceof ConcurrentUpdateException)) throw error
                narrate(`the second reader was refused: ${error.constructor.name}`)
            }
            return repos.search.fetchById(SYNC_ID)
        }
        // #endregion demo-search-versions
    },
    months: {
        source: ['demo-search-months'],
        // #region demo-search-months
        async run(ctx) {
            // Groups by kind and month of release, with a measure filtered to the active products: a composite
            // aggregation, which Elasticsearch answers, and Orama computes in memory over the documents that match.
            return ctx.repos.search.releasesByMonth(new ProductCriteria())
        }
        // #endregion demo-search-months
    },
    children: {
        source: ['demo-search-children', 'stock-mapping', 'stock-documents'],
        // #region demo-search-children
        async run(ctx, params) {
            // The products that received a delivery of at least N units (has_child), each with its three largest
            // deliveries (inner_hits) — the children's criteria, order and limit, in the same search.
            needsElasticsearch(ctx)
            const { PRODUCTS } = await stockIndex(ctx)
            const atLeast = int(params, 'atLeast', 38, 1, 40)
            const moves = PRODUCTS.children('moves')
            const largest: MoveCriteria = { atLeast, largestFirst: true }
            const prj: StockProduct = {
                id: PV.i64,
                sku: PV.str,
                name: PV.str,
                moves: new ProjectionList<StockMove>(
                    { id: PV.str, quantity: PV.i32, movedOn: PV.str },
                    largest
                ).withLimit(3)
            }
            const where = moves.where({ range: { [moves.field('quantity').exact]: { gte: atLeast } } })
            const { items, totalItems } = await PRODUCTS.fetchAndCount(prj, where, {
                orderBy: [PRODUCTS.field('id').asc()],
                limit: 10
            })
            // at least two such deliveries: the same relation, counted
            const twice = await PRODUCTS.fetchCount(
                moves.where({ range: { [moves.field('quantity').exact]: { gte: atLeast } } }, { min: 2 })
            )
            return { atLeast, total: totalItems, atLeastTwice: twice, rows: items }
        }
        // #endregion demo-search-children
    },
    parent: {
        source: ['demo-search-parent', 'stock-mapping'],
        // #region demo-search-parent
        async run(ctx, params) {
            // The moves of the products of a category (has_parent), each with its product (inner_hits), in one
            // search: the parent is read, not looked up again.
            needsElasticsearch(ctx)
            const { MOVES } = await stockIndex(ctx)
            const category = oneOf(params, 'category', STOCK_CATEGORIES, 'Kitchen')
            const product = MOVES.parent('product')
            const prj: StockMove = {
                id: PV.str,
                quantity: PV.i32,
                movedOn: PV.str,
                product: { id: PV.i64, sku: PV.str, name: PV.str }
            }
            const { items, totalItems } = await MOVES.fetchAndCount(
                prj,
                product.where({ term: { [product.field('category').exact]: category } }),
                { orderBy: [MOVES.field('movedOn').desc(), MOVES.field('id').asc()], limit: 10 }
            )
            return { category, total: totalItems, rows: items }
        }
        // #endregion demo-search-parent
    }
} satisfies Chapter

/** The search track, chapter by chapter: the same scenarios as one chapter each page names. */
export const search: Chapter = { index: SCENARIOS.index, same: SCENARIOS.same }
export const searchWords: Chapter = { words: SCENARIOS.words, facets: SCENARIOS.facets }
export const searchPaging: Chapter = { cursor: SCENARIOS.cursor, export: SCENARIOS.export }
export const searchRelations: Chapter = { children: SCENARIOS.children, parent: SCENARIOS.parent }
export const searchAggregates: Chapter = { months: SCENARIOS.months }
export const searchWrites: Chapter = { sync: SCENARIOS.sync, versions: SCENARIOS.versions }
