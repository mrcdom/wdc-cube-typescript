import { Group, Measure, ProjectionValues, Words } from 'wdc-persistence-domain'
import { EsCriterionTranslator as T, type DocField, type DocValuesMemo, type EsQuery } from 'wdc-persistence-elastic'

import { LabRequestError, type Chapter, type ScenarioContext } from '../lab.js'
import { indexLedger, type LedgerIndex, type LedgerMove } from '../search/ledger.js'
import { int, oneOf, strings, text } from './params.js'

/**
 * A dashboard: the stock moves as facts in a search index, the categories as a catalog beside them, and what a panel
 * of filters, series and rankings asks of them. The index is written from SQL the first time a scenario runs.
 */

const PV = ProjectionValues.INSTANCE
const MOVE_LIST: LedgerMove = {
    id: PV.str,
    product: PV.str,
    category: PV.str,
    quantity: PV.i32,
    movedOn: PV.str,
    note: PV.str
}
const BLANK = '(blank)'
const NOTES = ['purchase', 'sale', 'return', 'adjustment']
const CATEGORIES = ['Office', 'Kitchen', 'Garden', 'Paper', 'Pens', 'Cookware', 'Tools']

/** The ledgers written already: no scenario changes the moves, so once per database is enough. */
const WRITTEN = new WeakSet<LedgerIndex>()

async function ledger(ctx: ScenarioContext): Promise<LedgerIndex> {
    const index = ctx.db.ledger
    if (!WRITTEN.has(index)) {
        const written = await indexLedger(ctx.db.executor, index)
        ctx.narrate(`wrote the ledger: ${written} documents, categories and moves`)
        WRITTEN.add(index)
    }
    return index
}

/** A scenario that needs Elasticsearch: Orama refuses what it asks, so the page does not offer it there. */
function needsElasticsearch(ctx: ScenarioContext): void {
    if (ctx.repos.search.engine !== 'Elasticsearch') {
        throw new LabRequestError('this scenario needs Elasticsearch: start the lab in the Docker mode')
    }
}

/** The words of a text, each the start of a word of the field: what `matchingWords` sends. */
function wordsOf(field: DocField, words: string): EsQuery {
    const cut = Words.split(Words.fold(words))
    if (cut.length === 0) throw new LabRequestError('type a word to look for')
    return { match: { [field.words!]: { query: cut.join(' '), operator: 'and' } } }
}

export const dashboard: Chapter = {
    kinds: {
        source: ['demo-dashboard-kinds', 'ledger-mapping', 'ledger-documents'],
        // #region demo-dashboard-kinds
        async run(ctx) {
            // Two mappings over one index: each search of a kind starts with its discriminator's term, and each write
            // adds it. Neither kind sees the other's documents.
            const { MOVES, CATEGORIES } = await ledger(ctx)
            return {
                moves: await MOVES.fetchCount(null),
                categories: await CATEGORIES.fetchCount(null),
                aCategory: await CATEGORIES.fetchById(2, null),
                aMove: await MOVES.fetchById('m1', null)
            }
        }
        // #endregion demo-dashboard-kinds
    },
    semijoin: {
        source: ['demo-dashboard-semijoin'],
        // #region demo-dashboard-semijoin
        async run(ctx, params) {
            // The catalog searched by words, in either language; the codes it finds become a criterion of the facts.
            // Two searches, the first one remembered by the memo for the rest of the request.
            const { MOVES, CATEGORIES } = await ledger(ctx)
            const words = text(params, 'words', 'cozinha')
            const found = T.or([wordsOf(CATEGORIES.field('name'), words), wordsOf(CATEGORIES.field('namePt'), words)])
            const memo: DocValuesMemo = new Map()
            const codes = await CATEGORIES.values('id', found, { max: 100, memo })
            const where = T.inValues(MOVES.field('categoryId'), codes)
            const { items, totalItems } = await MOVES.fetchAndCount(MOVE_LIST, where, {
                orderBy: [MOVES.field('movedOn').desc(), MOVES.field('id').asc()],
                limit: 10
            })
            return { words, categories: codes, total: totalItems, rows: items }
        }
        // #endregion demo-dashboard-semijoin
    },
    panel: {
        source: ['demo-dashboard-panel'],
        // #region demo-dashboard-panel
        async run(ctx, params) {
            // A panel of filters: the notes (one OR the other, "(blank)" for none) AND a category. Each field offers
            // its values among the moves the OTHER filters keep; the category by its id, labelled by its name.
            const { MOVES } = await ledger(ctx)
            const f = (name: keyof LedgerMove) => MOVES.field(name)
            const notes = strings(params, 'notes').filter((n) => n === BLANK || NOTES.includes(n))
            const category = oneOf(params, 'category', ['(any)', BLANK, ...CATEGORIES], '(any)')
            const byNote = T.or(
                notes.map((n) => (n === BLANK ? T.isBlank(f('note')) : { term: { [f('note').exact]: n } }))
            )
            const byCategory =
                category === '(any)'
                    ? null
                    : category === BLANK
                      ? T.isBlank(f('categoryId'))
                      : { term: { [f('category').exact]: category } }
            return {
                total: await MOVES.fetchCount(T.and([byNote, byCategory])),
                category: await MOVES.distinctValues('categoryId', byNote, { limit: 20, label: 'category' }),
                note: await MOVES.distinctValues('note', byCategory, { limit: 20 })
            }
        }
        // #endregion demo-dashboard-panel
    },
    months: {
        source: ['demo-dashboard-months', 'ledger-mapping'],
        // #region demo-dashboard-months
        async run(ctx, params) {
            // A series: the moves by month and by direction — named conditions, each move in the first it meets — with
            // the units and how many distinct products moved, counted exactly by partitions in the same reading.
            needsElasticsearch(ctx)
            const { MOVES } = await ledger(ctx)
            const quantity = MOVES.field('quantity').exact
            return MOVES.aggregate({
                groupBy: {
                    month: Group.month('movedOn'),
                    direction: Group.cases({
                        in: { range: { [quantity]: { gt: 0 } } },
                        out: { range: { [quantity]: { lt: 0 } } }
                    })
                },
                measures: {
                    moves: Measure.count(),
                    units: Measure.sum('quantity'),
                    products: Measure.countDistinct('productId')
                },
                orderBy: [{ by: 'month', desc: true }, { by: 'direction' }],
                limit: int(params, 'months', 4, 1, 12) * 2
            })
        }
        // #endregion demo-dashboard-months
    },
    rankings: {
        source: ['demo-dashboard-rankings'],
        // #region demo-dashboard-rankings
        async run(ctx, params) {
            // Bands of a number, in the order declared; the products that sent out the most units in each category, a
            // top-N per group over every group read; and the products with the most moves, exact and approximate.
            needsElasticsearch(ctx)
            const { MOVES } = await ledger(ctx)
            const top = int(params, 'top', 3, 1, 10)
            const quantity = MOVES.field('quantity').exact
            const bands = await MOVES.aggregate({
                groupBy: {
                    size: Group.ranges('quantity', {
                        'out, 20 or more': { to: -19 },
                        'out, under 20': { from: -19, to: 0 },
                        'in, under 20': { from: 1, to: 20 },
                        'in, 20 or more': { from: 20 }
                    })
                },
                measures: { moves: Measure.count(), units: Measure.sum('quantity') }
            })
            const perCategory = await MOVES.aggregate({
                groupBy: { category: 'category', productId: 'productId' },
                measures: { product: Measure.first('product', 'movedOn'), unitsOut: Measure.sum('quantity') },
                where: { range: { [quantity]: { lt: 0 } } },
                orderBy: [{ by: 'category' }, { by: 'unitsOut' }],
                limit: top,
                per: ['category']
            })
            const busiest = {
                groupBy: { productId: 'productId' },
                measures: { moves: Measure.count(), product: Measure.first('product', 'movedOn') },
                orderBy: [{ by: 'moves', desc: true }, { by: 'productId' }],
                limit: 5
            } as const
            const exact = await MOVES.aggregate(busiest)
            const approximate = await MOVES.aggregate(busiest, { approximate: true })
            ctx.narrate(
                JSON.stringify(exact) === JSON.stringify(approximate)
                    ? 'the approximate top-5 is the exact one here: one shard'
                    : 'the approximate top-5 differs from the exact one'
            )
            return { bands, perCategory, busiest: { exact, approximate } }
        }
        // #endregion demo-dashboard-rankings
    },
    cache: {
        source: ['demo-dashboard-cache', 'ledger-mapping'],
        // #region demo-dashboard-cache
        async run(ctx, params) {
            // A cache of a summary per product, by id: read it; if it is missing or older than its validity, make it
            // from SQL and write it. The key lives only in _id. Then keep it, or invalidate it.
            const { SUMMARIES } = await ledger(ctx)
            const productId = int(params, 'productId', 7, 1, 120)
            const validFor = int(params, 'validForSeconds', 60, 1, 3600)
            const key = `product-${productId}`
            const cached = await SUMMARIES.fetchById(key, null)
            const age = cached?.savedAt ? (Date.now() - cached.savedAt.getTime()) / 1000 : null
            let summary = cached
            if (age === null || age > validFor) {
                ctx.narrate(
                    age === null ? 'not in the cache: made from SQL' : `stale (${Math.round(age)} s): made again`
                )
                const { rows } = await ctx.db.executor.query(
                    `SELECT coalesce(sum(quantity), 0)::int AS stock, count(*)::int AS moves,
                            to_char(max(moved_at), 'YYYY-MM-DD') AS last_move
                       FROM stock_move WHERE product_id = $1`,
                    [productId]
                )
                const row = rows[0] as { stock: number; moves: number; last_move: string | null }
                summary = {
                    key,
                    productId,
                    stock: row.stock,
                    moves: row.moves,
                    lastMove: row.last_move,
                    savedAt: new Date()
                }
                await SUMMARIES.save(summary, { refresh: 'wait_for' })
            } else {
                ctx.narrate(`from the cache, ${Math.round(age)} s old`)
            }
            if (oneOf(params, 'then', ['keep', 'invalidate'], 'keep') === 'invalidate') {
                await SUMMARIES.deleteById(key, { refresh: 'wait_for' })
                ctx.narrate('invalidated: the next run makes it again')
            }
            return summary
        }
        // #endregion demo-dashboard-cache
    }
}
