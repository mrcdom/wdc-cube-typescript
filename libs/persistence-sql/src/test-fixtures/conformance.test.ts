import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { TransactionAwareConnectionProvider, TransactionServiceImpl } from 'wdc-persistence-node'
import { PgConnectionPool } from 'wdc-persistence-node/pg'
import { PgliteTransactionService } from 'wdc-persistence-pglite'

import { DataGuard } from '../sql/DataGuard.js'
import type { SqlExecutor } from '../sql/Statement.js'
import {
    catalogConformance,
    stockConformance,
    storeConformance,
    writesConformance,
    type ProductWriter,
    type Stock,
    type Store,
    type WritingCatalog
} from 'wdc-persistence-conformance'
import { createSqlStock, STOCK_DDL, STOCK_RESET } from './conformanceStock.js'
import { CONFORMANCE_DDL, CONFORMANCE_RESET, createSqlStore } from './conformanceStore.js'
import { PglitePool } from './PglitePool.js'

// The conformance suites (wdc-persistence-conformance), the store's and the catalog's, run over SQL with the transactions of wdc-persistence-node: the
// repositories get their connection from the TransactionAwareConnectionProvider.

function storeOver(pool: PglitePool | PgConnectionPool) {
    const transactions = new TransactionServiceImpl(pool)
    const connections = new TransactionAwareConnectionProvider(pool)
    const executor: SqlExecutor = DataGuard.wrap({
        async query(sql, params) {
            const result = await connections.query<Record<string, unknown>>(sql, params)
            return { rows: result.rows, rowCount: result.rowCount }
        }
    })
    return { ...createSqlStore(executor, transactions), stock: () => createSqlStock(executor, transactions) }
}

/**
 * The store's products as a catalog: storing them is a transaction of inserts, and each write of the writes suite a
 * transaction of its own. With no version column, a write over a stale read sends the fields that changed.
 */
function catalogOf(store: Store): WritingCatalog {
    const repository = store.products
    const products: ProductWriter = Object.assign(Object.create(repository) as ProductWriter, {
        insert: (bean: Parameters<ProductWriter['insert']>[0]) =>
            store.transactions.required(() => repository.insert(bean)),
        update: (...args: Parameters<ProductWriter['update']>) =>
            store.transactions.required(() => repository.update(...args)),
        delete: (criteria: Parameters<ProductWriter['delete']>[0]) =>
            store.transactions.required(() => repository.delete(criteria))
    })
    return {
        products,
        versioned: false,
        add: (beans) =>
            store.transactions.required(async () => {
                const ids: number[] = []
                for (const given of beans) {
                    const bean = { ...given }
                    await store.products.insert(bean)
                    ids.push(bean.id!)
                }
                return ids
            })
    }
}

/**
 * The suites over a factory of empty stores: the store's, the catalog's over its products, and the stock's over the
 * products with their levels per unit (the tables of the stock suite, emptied with the store's).
 */
function suites(factory: () => Promise<Store & { stock: () => Stock }>) {
    const catalog = async () => catalogOf(await factory())
    const stock = async () => (await factory()).stock()
    return [
        ...storeConformance(factory),
        ...catalogConformance(catalog),
        ...writesConformance(catalog),
        ...stockConformance(stock)
    ]
}

/** A single PGlite session cannot hold a second transaction while the first is open (see PglitePool). */
const NEEDS_TWO_SESSIONS = /requiresNew|afterCommit/

describe('store conformance — SQL on PGlite, transactions of wdc-persistence-node', () => {
    let db: PGlite
    let pool: PglitePool
    beforeAll(async () => {
        db = new PGlite()
        await db.exec(CONFORMANCE_DDL + STOCK_DDL)
        pool = new PglitePool(db)
    })
    afterAll(() => db.close())

    const factory = async () => {
        await db.exec(CONFORMANCE_RESET + STOCK_RESET)
        return storeOver(pool)
    }
    for (const check of suites(factory)) {
        it.skipIf(NEEDS_TWO_SESSIONS.test(check.name))(check.name, () => check.run(), 30_000)
    }
})

// The same suite with the transactions of wdc-persistence-pglite — the service the browser uses: it owns the one
// session, and its executor runs the repositories' statements. Only requiresNew inside a transaction needs a second
// session; the service refuses it, so the checks that rely on it are left out.
const NEEDS_SECOND_SESSION = /requiresNew commits on its own|afterCommit/

describe('store conformance — SQL on PGlite, transactions of wdc-persistence-pglite', () => {
    let db: PGlite
    beforeAll(async () => {
        db = new PGlite()
        await db.exec(CONFORMANCE_DDL + STOCK_DDL)
    })
    afterAll(() => db.close())

    const factory = async () => {
        await db.exec(CONFORMANCE_RESET + STOCK_RESET)
        const transactions = new PgliteTransactionService(db)
        const executor = DataGuard.wrap(transactions.executor)
        return { ...createSqlStore(executor, transactions), stock: () => createSqlStock(executor, transactions) }
    }
    for (const check of suites(factory)) {
        it.skipIf(NEEDS_SECOND_SESSION.test(check.name))(check.name, () => check.run(), 30_000)
    }
})

const PG_URL = process.env.WDC_PG_URL

describe.skipIf(!PG_URL)('store conformance — SQL on PostgreSQL (WDC_PG_URL)', () => {
    const schema = `wdc_conformance_${process.pid}_${Date.now()}`
    let admin: pg.Client
    let pgPool: pg.Pool
    beforeAll(async () => {
        admin = new pg.Client({ connectionString: PG_URL })
        await admin.connect()
        await admin.query(`CREATE SCHEMA "${schema}"`)
        pgPool = new pg.Pool({ connectionString: PG_URL, options: `-c search_path="${schema}"`, max: 4 })
        await pgPool.query(CONFORMANCE_DDL + STOCK_DDL)
    })
    afterAll(async () => {
        await pgPool?.end()
        await admin?.query(`DROP SCHEMA "${schema}" CASCADE`)
        await admin?.end()
    })

    const factory = async () => {
        await pgPool.query(CONFORMANCE_RESET + STOCK_RESET)
        return storeOver(new PgConnectionPool(pgPool))
    }
    for (const check of suites(factory)) {
        it(check.name, () => check.run(), 60_000)
    }
})
