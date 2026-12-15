import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { TransactionSystemException } from 'wdc-persistence-domain'

import { PgliteTransactionService } from './PgliteTransactionService.js'
import { PreparedPgliteSession } from './PreparedPgliteSession.js'

const db = new PGlite()
afterAll(() => db.close())

/** The statements prepared on the session: their names and how many times each was planned. */
async function prepared(): Promise<{ name: string; runs: number; statement: string }[]> {
    const { rows } = await db.query<{ name: string; runs: number; statement: string }>(
        'SELECT name, (generic_plans + custom_plans)::int AS runs, statement FROM pg_prepared_statements ORDER BY name'
    )
    return rows
}

beforeEach(async () => {
    await db.exec(
        'DEALLOCATE ALL; DROP TABLE IF EXISTS pet; ' +
            'CREATE TABLE pet (id int PRIMARY KEY, name text NOT NULL, born timestamptz, weight numeric(6, 2), tags jsonb)'
    )
    await db.query(`INSERT INTO pet (id, name) SELECT i, 'pet ' || i FROM generate_series(1, 20) AS i`)
})

describe('PreparedPgliteSession', () => {
    it('prepares a statement once and reuses it, through the transaction service given the database', async () => {
        const tx = new PgliteTransactionService(db)
        for (let i = 1; i <= 7; i++) {
            const { rows } = await tx.executor.query('SELECT name FROM pet WHERE id = $1', [i])
            expect(rows).toEqual([{ name: `pet ${i}` }])
        }
        const statements = await prepared()
        expect(statements.map((s) => [s.statement, s.runs])).toEqual([['SELECT name FROM pet WHERE id = $1', 7]])
        // transaction control and DDL go through PGlite's own query
        await tx.required(() => tx.executor.query('SET LOCAL statement_timeout = 1000'))
        expect(await prepared()).toHaveLength(1)
    })

    it('reads and writes every kind of value as PGlite query does', async () => {
        const session = new PreparedPgliteSession(db)
        const born = new Date('2024-03-05T12:30:00.000Z')
        const write = await session.query('UPDATE pet SET name = $2, born = $3, weight = $4, tags = $5 WHERE id = $1', [
            1,
            'Pão de açúcar 🐶',
            born,
            '12.50',
            JSON.stringify({ vet: ['ana'], ok: true })
        ])
        expect(write.affectedRows).toBe(1)
        const sql =
            'SELECT id, name, born, weight, tags, $2::int[] AS ids FROM pet WHERE id = ANY($1::int[]) ORDER BY id'
        const params = [
            [1, 2],
            [7, 8]
        ]
        const ours = await session.query(sql, params)
        const theirs = await db.query(sql, params)
        expect(ours.rows).toEqual(theirs.rows)
        expect(ours.rows[0]).toEqual({
            id: 1,
            name: 'Pão de açúcar 🐶',
            born,
            weight: '12.50',
            tags: { vet: ['ana'], ok: true },
            ids: [7, 8]
        })
        expect(ours.rows[1]).toMatchObject({ id: 2, born: null, weight: null, tags: null })
        const removed = await session.query('DELETE FROM pet WHERE id > $1', [18])
        expect(removed).toEqual({ rows: [], affectedRows: 2 })
    })

    it('keeps at most max statements, closing the least recently used', async () => {
        const session = new PreparedPgliteSession(db, { max: 2 })
        const a = 'SELECT name FROM pet WHERE id = $1'
        const b = 'SELECT id FROM pet WHERE name = $1'
        const c = 'SELECT count(*)::int AS n FROM pet WHERE id < $1'
        await session.query(a, [1])
        await session.query(b, ['pet 2'])
        await session.query(a, [3]) // a is now the most recently used
        await session.query(c, [10])
        expect((await prepared()).map((s) => s.statement)).toEqual([a, c])
        await session.query(b, ['pet 4'])
        expect((await prepared()).map((s) => s.statement)).toEqual([c, b])
        expect((await session.query(c, [10])).rows).toEqual([{ n: 9 }])
    })

    it('prepares again a statement whose result type changed, or that the database lost, outside a transaction', async () => {
        const tx = new PgliteTransactionService(db)
        const one = 'SELECT * FROM pet WHERE id = $1'
        expect((await tx.executor.query(one, [1])).rows).toEqual([
            { id: 1, name: 'pet 1', born: null, weight: null, tags: null }
        ])
        await tx.executor.query('ALTER TABLE pet ADD COLUMN size text')
        expect((await tx.executor.query(one, [1])).rows).toEqual([
            { id: 1, name: 'pet 1', born: null, weight: null, tags: null, size: null }
        ])
        expect(await prepared()).toHaveLength(1)
        // dropped behind its back (a DISCARD ALL, say): prepared anew
        await db.exec('DEALLOCATE ALL')
        expect((await tx.executor.query(one, [2])).rows).toHaveLength(1)
        expect(await prepared()).toHaveLength(1)
    })

    it('inside a transaction, lets the error doom it, and prepares anew after the rollback', async () => {
        const tx = new PgliteTransactionService(db)
        const one = 'SELECT * FROM pet WHERE id = $1'
        await tx.executor.query(one, [1])
        await tx.executor.query('ALTER TABLE pet ADD COLUMN size text')
        await expect(tx.required(() => tx.executor.query(one, [1]))).rejects.toThrow(
            /cached plan must not change result type/
        )
        expect((await tx.required(() => tx.executor.query(one, [1]))).rows[0]).toHaveProperty('size', null)
    })

    it('throws the errors of the database, with their codes, and leaves nothing behind a failed parse', async () => {
        const tx = new PgliteTransactionService(db)
        await expect(tx.executor.query('SELECT nope FROM pet WHERE id = $1', [1])).rejects.toMatchObject({
            code: '42703',
            query: 'SELECT nope FROM pet WHERE id = $1'
        })
        expect(await prepared()).toEqual([])
        await expect(
            tx.required(async () => {
                await tx.executor.query('INSERT INTO pet (id, name) VALUES ($1, $2)', [21, 'Rex'])
                await tx.executor
                    .query('INSERT INTO pet (id, name) VALUES ($1, $2)', [1, 'dup'])
                    .catch((e: unknown) => {
                        expect(e).toMatchObject({ code: '23505' })
                    })
            })
        ).rejects.toBeInstanceOf(TransactionSystemException)
        expect((await tx.executor.query('SELECT count(*)::int AS n FROM pet WHERE id > $1', [20])).rows).toEqual([
            { n: 0 }
        ])
    })

    it('is off when asked, and for a session that wraps the database, unless it is built over it', async () => {
        const off = new PgliteTransactionService(db, { preparedStatements: false })
        await off.executor.query('SELECT name FROM pet WHERE id = $1', [1])
        const wrapped = new PgliteTransactionService({ query: (sql, params) => db.query(sql, params) })
        await wrapped.executor.query('SELECT name FROM pet WHERE id = $1', [1])
        expect(await prepared()).toEqual([])
        // a lazily opened database: a function (or a promise) of it
        const lazy = new PgliteTransactionService(new PreparedPgliteSession(async () => db))
        expect((await lazy.executor.query('SELECT name FROM pet WHERE id = $1', [1])).rows).toEqual([{ name: 'pet 1' }])
        expect(await prepared()).toHaveLength(1)
    })
})
