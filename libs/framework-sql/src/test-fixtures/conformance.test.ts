import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { storeConformance } from 'wdc-framework-memory/conformance'
import { TransactionAwareConnectionProvider, TransactionServiceImpl } from 'wdc-framework-persistence'
import { PgConnectionPool } from 'wdc-framework-persistence/pg'

import { DataGuard } from '../sql/DataGuard.js'
import type { SqlExecutor } from '../sql/Statement.js'
import { CONFORMANCE_DDL, CONFORMANCE_RESET, createSqlStore } from './conformanceStore.js'
import { relationConformance } from './conformanceRelationChecks.js'
import { PglitePool } from './PglitePool.js'

// The store conformance suite of wdc-framework-memory, run over SQL with the transactions of
// wdc-framework-persistence: the repositories get their connection from the TransactionAwareConnectionProvider.

function storeOver(pool: PglitePool | PgConnectionPool) {
    const transactions = new TransactionServiceImpl(pool)
    const connections = new TransactionAwareConnectionProvider(pool)
    const executor: SqlExecutor = DataGuard.wrap({
        async query(sql, params) {
            const result = await connections.query<Record<string, unknown>>(sql, params)
            return { rows: result.rows, rowCount: result.rowCount }
        }
    })
    return createSqlStore(executor, transactions)
}

/** A single PGlite session cannot hold a second transaction while the first is open (see PglitePool). */
const NEEDS_TWO_SESSIONS = /requiresNew|afterCommit/

describe('store conformance — SQL on PGlite, transactions of wdc-framework-persistence', () => {
    let db: PGlite
    let pool: PglitePool
    beforeAll(async () => {
        db = new PGlite()
        await db.exec(CONFORMANCE_DDL)
        pool = new PglitePool(db)
    })
    afterAll(() => db.close())

    const factory = async () => {
        await db.exec(CONFORMANCE_RESET)
        return storeOver(pool)
    }
    for (const check of [...storeConformance(factory), ...relationConformance(factory)]) {
        it.skipIf(NEEDS_TWO_SESSIONS.test(check.name))(check.name, () => check.run(), 30_000)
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
        await pgPool.query(CONFORMANCE_DDL)
    })
    afterAll(async () => {
        await pgPool?.end()
        await admin?.query(`DROP SCHEMA "${schema}" CASCADE`)
        await admin?.end()
    })

    const factory = async () => {
        await pgPool.query(CONFORMANCE_RESET)
        return storeOver(new PgConnectionPool(pgPool))
    }
    for (const check of [...storeConformance(factory), ...relationConformance(factory)]) {
        it(check.name, () => check.run(), 60_000)
    }
})
