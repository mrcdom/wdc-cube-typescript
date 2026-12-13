import { PGlite } from '@electric-sql/pglite'
import { beforeEach, describe, expect, it } from 'vitest'
import { TransactionSystemException } from 'wdc-persistence-domain'

import { TransactionAwareConnectionProvider } from '../connection/TransactionAwareConnectionProvider.js'
import { PglitePool } from '../test/PglitePool.js'
import { TransactionServiceImpl } from './TransactionServiceImpl.js'

const pg = new PGlite()
const pool = new PglitePool(pg)
const tx = new TransactionServiceImpl(pool)
const db = new TransactionAwareConnectionProvider(pool)

async function names(): Promise<string[]> {
    const result = await db.query<{ name: string }>('SELECT name FROM pet ORDER BY name')
    return result.rows.map((r) => r.name)
}

describe('TransactionServiceImpl on PostgreSQL (PGlite)', () => {
    beforeEach(async () => {
        await pg.exec('DROP TABLE IF EXISTS pet; CREATE TABLE pet (name text PRIMARY KEY)')
    })

    it('commits and rolls back for real', async () => {
        await tx.required(() => db.execute('INSERT INTO pet VALUES ($1)', ['Rex']))
        await tx.required(async (ctx) => {
            await db.execute('INSERT INTO pet VALUES ($1)', ['Tom'])
            expect(await names()).toEqual(['Rex', 'Tom'])
            ctx.setRollbackOnly()
        })
        await expect(
            tx.required(async () => {
                await db.execute('INSERT INTO pet VALUES ($1)', ['Bob'])
                throw new Error('business rule')
            })
        ).rejects.toThrow('business rule')
        expect(await tx.supports(names)).toEqual(['Rex'])
    })

    it('a failed statement in a participant dooms the transaction', async () => {
        await tx.required(() => db.execute("INSERT INTO pet VALUES ('Rex')"))
        await expect(
            tx.required(async () => {
                await db.execute("INSERT INTO pet VALUES ('Tom')")
                await tx.required(() => db.execute("INSERT INTO pet VALUES ('Rex')")).catch(() => undefined)
                return 'done'
            })
        ).rejects.toThrow(TransactionSystemException)
        expect(await names()).toEqual(['Rex'])
    })

    it('concurrent requests each run in their own transaction (serialized by the single session)', async () => {
        const seen: Record<string, string[]> = {}
        const insert = (name: string, rollback: boolean) =>
            tx.required(async (ctx) => {
                await db.execute('INSERT INTO pet VALUES ($1)', [name])
                await new Promise((resolve) => setImmediate(resolve))
                seen[name] = await names()
                if (rollback) ctx.setRollbackOnly()
            })
        await Promise.all([insert('B', true), insert('A', false), insert('C', false)])
        expect(seen).toEqual({ B: ['B'], A: ['A'], C: ['A', 'C'] })
        expect(await names()).toEqual(['A', 'C'])
        expect(pool.acquired).toBeGreaterThanOrEqual(3)
    })
})
