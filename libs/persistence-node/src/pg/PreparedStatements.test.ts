import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { TransactionSystemException } from 'wdc-persistence-domain'

import type { Connection } from '../connection/Connection.js'
import { TransactionAwareConnectionProvider } from '../connection/TransactionAwareConnectionProvider.js'
import { TransactionServiceImpl } from '../transaction/TransactionServiceImpl.js'
import { PgConnectionPool } from './index.js'

// Named prepared statements on a real PostgreSQL: run with WDC_PG_URL.
const PG_URL = process.env.WDC_PG_URL

describe.skipIf(!PG_URL)('PgConnectionPool: prepared statements', () => {
    const schema = `wdc_prep_${process.pid}`
    let admin: pg.Client
    let raw: pg.Pool

    /** The statements prepared on the connection's session. */
    async function prepared(connection: Connection): Promise<{ name: string; generic: number; custom: number }[]> {
        const { rows } = await connection.query<{ name: string; generic: string; custom: string }>(
            'SELECT name, generic_plans AS generic, custom_plans AS custom FROM pg_prepared_statements ORDER BY name'
        )
        return rows.map((r) => ({ name: r.name, generic: Number(r.generic), custom: Number(r.custom) }))
    }

    async function using<T>(pool: PgConnectionPool, work: (c: Connection) => Promise<T>): Promise<T> {
        const connection = await pool.acquire()
        try {
            return await work(connection)
        } finally {
            connection.release()
        }
    }

    beforeAll(async () => {
        admin = new pg.Client({ connectionString: PG_URL })
        await admin.connect()
        await admin.query(`CREATE SCHEMA "${schema}"`)
        raw = new pg.Pool({ connectionString: PG_URL, options: `-c search_path="${schema}"`, max: 2 })
    })

    afterAll(async () => {
        await raw?.end()
        await admin?.query(`DROP SCHEMA "${schema}" CASCADE`)
        await admin?.end()
    })

    beforeEach(async () => {
        await raw.query('DROP TABLE IF EXISTS pet; CREATE TABLE pet (id int PRIMARY KEY, name text NOT NULL)')
        await raw.query(`INSERT INTO pet SELECT i, 'pet ' || i FROM generate_series(1, 50) AS i`)
        // each test starts from sessions that hold no statements
        await Promise.all(
            [raw.connect(), raw.connect()].map(async (c) => {
                const client = await c
                await client.query('DEALLOCATE ALL')
                client.release(true)
            })
        )
    })

    it('prepares a statement once per session and reuses it', async () => {
        const pool = new PgConnectionPool(raw)
        await using(pool, async (c) => {
            for (let i = 1; i <= 7; i++) {
                const { rows } = await c.query<{ name: string }>('SELECT name FROM pet WHERE id = $1', [i])
                expect(rows).toEqual([{ name: `pet ${i}` }])
            }
            const [statement, ...more] = await prepared(c)
            expect(more).toEqual([])
            expect(statement!.name).toMatch(/^wdc_\d+$/)
            // seven executions of one prepared statement: five custom plans, then the generic one PostgreSQL chose
            expect(statement!.generic + statement!.custom).toBe(7)
        })
        // the session comes back from the pool with its statements: borrowed again, it reuses them
        await using(pool, async (c) => {
            await c.query('SELECT name FROM pet WHERE id = $1', [8])
            expect((await prepared(c)).map((s) => s.generic + s.custom)).toEqual([8])
        })
    })

    it('leaves unnamed what has no plan to reuse, and everything when turned off', async () => {
        await using(new PgConnectionPool(raw), async (c) => {
            await c.query('SELECT count(*) FROM pet')
            // no parameters: the simple protocol, where a text may hold several commands
            await c.query('SELECT 1; SELECT 2')
            await c.query('SET LOCAL statement_timeout = 1000')
            expect(await prepared(c)).toEqual([])
        })
        await using(new PgConnectionPool(raw, { preparedStatements: false }), async (c) => {
            await c.query('SELECT name FROM pet WHERE id = $1', [1])
            expect(await prepared(c)).toEqual([])
        })
    })

    it('keeps at most max statements, closing the least recently used', async () => {
        const pool = new PgConnectionPool(raw, { preparedStatements: { max: 2 } })
        await using(pool, async (c) => {
            const a = 'SELECT name FROM pet WHERE id = $1'
            const b = 'SELECT id FROM pet WHERE name = $1'
            const d = 'SELECT count(*) AS n FROM pet WHERE id < $1'
            const names = async () => (await prepared(c)).map((s) => s.name)
            await c.query(a, [1]) // wdc_1
            await c.query(b, ['pet 2']) // wdc_2
            await c.query(a, [3]) // a is now the most recently used
            await c.query(d, [10]) // wdc_3, in the place of b
            expect(await names()).toEqual(['wdc_1', 'wdc_3'])
            await c.query(b, ['pet 4']) // wdc_4, in the place of a
            expect(await names()).toEqual(['wdc_3', 'wdc_4'])
            expect((await c.query<{ n: string }>(d, [10])).rows).toEqual([{ n: '9' }])
            expect(await names()).toEqual(['wdc_3', 'wdc_4'])
        })
    })

    it('prepares again a statement whose result type changed (DDL), outside a transaction', async () => {
        const pool = new PgConnectionPool(raw)
        await using(pool, async (c) => {
            const all = 'SELECT * FROM pet WHERE id = $1'
            expect((await c.query(all, [1])).rows).toEqual([{ id: 1, name: 'pet 1' }])
            await c.query('ALTER TABLE pet ADD COLUMN size text')
            // the prepared statement's row has two columns: PostgreSQL refuses it, and it is prepared anew
            expect((await c.query(all, [1])).rows).toEqual([{ id: 1, name: 'pet 1', size: null }])
            expect(await prepared(c)).toHaveLength(1)
        })
    })

    it('inside a transaction, lets the error abort it, and prepares anew after the rollback', async () => {
        const pool = new PgConnectionPool(raw)
        const tx = new TransactionServiceImpl(pool)
        const db = new TransactionAwareConnectionProvider(pool)
        const all = 'SELECT * FROM pet WHERE id = $1'
        await tx.required(() => db.query(all, [1]))
        await tx.required(() => db.execute('ALTER TABLE pet ADD COLUMN size text'))
        await expect(tx.required(() => db.query(all, [1]))).rejects.toThrow(/cached plan must not change result type/)
        expect((await tx.required(() => db.query(all, [1]))).rows).toEqual([{ id: 1, name: 'pet 1', size: null }])
    })

    it('runs transactions as before: commit, rollback, a failed statement dooms the transaction', async () => {
        const pool = new PgConnectionPool(raw)
        const tx = new TransactionServiceImpl(pool)
        const db = new TransactionAwareConnectionProvider(pool)
        const insert = 'INSERT INTO pet (id, name) VALUES ($1, $2)'
        const count = async () =>
            Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM pet WHERE id > $1', [50])).rows[0]!.n)
        await tx.required(() => db.execute(insert, [51, 'Rex']))
        await tx.required(async (t) => {
            await db.execute(insert, [52, 'Tom'])
            expect(await count()).toBe(2)
            t.setRollbackOnly()
        })
        expect(await count()).toBe(1)
        await expect(
            tx.required(async () => {
                await db.execute(insert, [53, 'Bob'])
                await db.execute(insert, [51, 'Rex again']).catch(() => undefined) // duplicate key, caught
            })
        ).rejects.toBeInstanceOf(TransactionSystemException)
        expect(await count()).toBe(1)
        // a Parse that fails leaves nothing behind; the session goes on
        await expect(db.query('SELECT nope FROM pet WHERE id = $1', [1])).rejects.toThrow(/nope/)
        expect(await count()).toBe(1)
    })

    it('gives one cache to a session, whatever pool lends it', async () => {
        const first = new PgConnectionPool(raw)
        const second = new PgConnectionPool(raw)
        const c = await first.acquire()
        await c.query('SELECT name FROM pet WHERE id = $1', [1])
        c.release()
        // the other pool over the same pg.Pool is lent the same, idle, session: it gives the new text a new name,
        // and reuses the statement the first pool prepared
        await using(second, async (d) => {
            await d.query('SELECT id FROM pet WHERE name = $1', ['pet 2'])
            await d.query('SELECT name FROM pet WHERE id = $1', [3])
            expect((await prepared(d)).map((s) => [s.name, s.generic + s.custom])).toEqual([
                ['wdc_1', 2],
                ['wdc_2', 1]
            ])
        })
    })

    it('keeps the statements of each session apart, across a pool', async () => {
        const pool = new PgConnectionPool(raw)
        const [a, b] = await Promise.all([pool.acquire(), pool.acquire()])
        try {
            await a.query('SELECT name FROM pet WHERE id = $1', [1])
            await b.query('SELECT name FROM pet WHERE id = $1', [2])
            await b.query('SELECT id FROM pet WHERE name = $1', ['pet 3'])
            expect(await prepared(a)).toHaveLength(1)
            expect(await prepared(b)).toHaveLength(2)
        } finally {
            a.release()
            b.release()
        }
    })
})
