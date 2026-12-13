import {
    Column,
    DerivedTable,
    exists,
    insertInto,
    not,
    row,
    select,
    selectOne,
    sql,
    subquery,
    type Select,
    type SqlExecutor
} from 'wdc-persistence-sql'

import type { Chapter } from '../lab.js'
import { CATEGORY, PRODUCT, PRODUCT_TAG, SQ_TAG, STOCK_MOVE, TAG } from '../schema.js'
import { int } from './params.js'

/**
 * The typed SQL model of wdc-persistence-sql, under the repositories: statements built from `Table` and `Column`
 * objects, rendered with bound parameters, run on the executor. SQL only — memory has no statements.
 */

async function shown(executor: SqlExecutor, query: Select) {
    const { sql: text, params } = query.toSql()
    return { sql: text, params, rows: await query.fetch(executor) }
}

export const sqlModel: Chapter = {
    select: {
        backends: ['sql'],
        source: ['demo-sql-select', 'schema'],
        // #region demo-sql-select
        async run({ db }, params) {
            // Tables are aliased objects; a column of one is a typed field. Joins, conditions, ordering and a limit.
            const p = PRODUCT.as('p')
            const c = CATEGORY.as('c')
            const query = select(p.ID, p.NAME, p.PRICE, c.NAME.as('category'))
                .from(p)
                .leftJoin(c, c.ID.eq(p.CATEGORY_ID))
                .where(p.PRICE.ge(int(params, 'minPrice', 100, 0, 10_000)), p.ACTIVE.eq(true))
                .orderBy(p.PRICE.desc(), p.ID.asc())
                .limit(5)
            return shown(db.executor, query)
        }
        // #endregion demo-sql-select
    },
    groupBy: {
        backends: ['sql'],
        source: ['demo-sql-group-by'],
        // #region demo-sql-group-by
        async run({ db }, params) {
            // Grouping and having: the categories with at least N products, with the exact sum of their prices.
            const p = PRODUCT.as('p')
            const c = CATEGORY.as('c')
            const products = sql<number>`count(*)`
            const query = select(c.ID, c.NAME, products.as('products'), sql`sum(${p.PRICE})`.as('total'))
                .from(c)
                .join(p, p.CATEGORY_ID.eq(c.ID))
                .groupBy(c.ID, c.NAME)
                .having(products.ge(int(params, 'minProducts', 12, 1, 100)))
                .orderBy(c.NAME.asc())
            return shown(db.executor, query)
        }
        // #endregion demo-sql-group-by
    },
    exists: {
        backends: ['sql'],
        source: ['demo-sql-exists'],
        // #region demo-sql-exists
        async run({ db }) {
            // A correlated subquery: the goods that never had a stock move — services and digital products have none.
            const p = PRODUCT.as('p')
            const m = STOCK_MOVE.as('m')
            const query = select(p.ID, p.NAME, p.KIND)
                .from(p)
                .where(not(exists(selectOne().from(m).where(m.PRODUCT_ID.eq(p.ID)))), p.KIND.ne('GOOD'))
                .orderBy(p.ID.asc())
                .limit(5)
            return shown(db.executor, query)
        }
        // #endregion demo-sql-exists
    },
    rowValue: {
        backends: ['sql'],
        source: ['demo-sql-row-value'],
        // #region demo-sql-row-value
        async run({ db }) {
            // A composite key compared as a whole: (product_id, tag_id) IN (select …) — the links of the cheapest
            // product of each tag.
            const pt = PRODUCT_TAG.as('pt')
            const k = PRODUCT_TAG.as('k')
            const p = PRODUCT.as('p')
            const t = TAG.as('t')
            const k2 = PRODUCT_TAG.as('k2')
            const p2 = PRODUCT.as('p2')
            const lowest = select(sql`min(${p2.PRICE})`)
                .from(k2)
                .join(p2, p2.ID.eq(k2.PRODUCT_ID))
                .where(k2.TAG_ID.eq(k.TAG_ID))
            const cheapest = select(k.PRODUCT_ID, k.TAG_ID)
                .from(k)
                .join(p, p.ID.eq(k.PRODUCT_ID))
                .where(p.PRICE.eq(subquery(lowest)))
            const query = select(pt.PRODUCT_ID, pt.TAG_ID, t.NAME.as('tag'))
                .from(pt)
                .join(t, t.ID.eq(pt.TAG_ID))
                .where(row(pt.PRODUCT_ID, pt.TAG_ID).in(cheapest))
                .orderBy(pt.TAG_ID.asc())
            return shown(db.executor, query)
        }
        // #endregion demo-sql-row-value
    },
    lateral: {
        backends: ['sql'],
        source: ['demo-sql-lateral'],
        // #region demo-sql-lateral
        async run({ db }) {
            // A lateral join: for each category, its most recent stock move — several columns of a correlated
            // subquery, read as a table.
            const c = CATEGORY.as('c')
            const p = PRODUCT.as('p')
            const m = STOCK_MOVE.as('m')
            const latest = select(m.MOVED_AT.as('moved_at'), m.QUANTITY.as('quantity'), p.NAME.as('product'))
                .from(m)
                .join(p, p.ID.eq(m.PRODUCT_ID))
                .where(p.CATEGORY_ID.eq(c.ID))
                .orderBy(m.MOVED_AT.desc(), m.ID.desc())
                .limit(1)
            const last = new DerivedTable(latest, 'last')
            const query = select(
                c.NAME,
                new Column(last, 'product').as('product'),
                new Column(last, 'quantity').as('quantity'),
                new Column(last, 'moved_at').as('moved_at')
            )
                .from(c)
                .leftJoinLateral(latest, 'last')
                .orderBy(c.NAME.asc())
            return shown(db.executor, query)
        }
        // #endregion demo-sql-lateral
    },
    insertReturning: {
        backends: ['sql'],
        source: ['demo-sql-insert'],
        // #region demo-sql-insert
        async run({ db, repos }) {
            // Many rows in one INSERT, ids from the sequence, RETURNING what the database wrote — inside a
            // transaction marked rollback-only.
            return repos.transactions.required(async (tx) => {
                const names = ['lab-one', 'lab-two', 'lab-three']
                const statement = insertInto(TAG)
                    .values(names, (r, name) => r.set(TAG.ID, SQ_TAG.nextval()).set(TAG.NAME, name))
                    .returning(TAG.ID, TAG.NAME)
                const { sql: text, params } = statement.toSql()
                const rows = await statement.fetch(db.executor)
                tx.setRollbackOnly()
                return { sql: text, params, rows }
            })
        }
        // #endregion demo-sql-insert
    }
}
