import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException
} from 'wdc-persistence-domain'

import { PgliteTransactionService, type PgliteResult, type PgliteSession } from './PgliteTransactionService.js'

const db = new PGlite()
afterAll(() => db.close())

let tx: PgliteTransactionService

const insert = (name: string) => tx.executor.query('INSERT INTO pet VALUES ($1)', [name])
const names = async () =>
    (await tx.executor.query<{ name: string }>('SELECT name FROM pet ORDER BY name')).rows.map((r) => r.name)
const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

beforeEach(async () => {
    await db.exec('DROP TABLE IF EXISTS pet; CREATE TABLE pet (name text PRIMARY KEY)')
    tx = new PgliteTransactionService(db)
})

describe('PgliteTransactionService — required', () => {
    it('commits on success and returns the result; rolls back on error and rethrows it intact', async () => {
        expect(await tx.required(async (ctx) => (await insert('Rex'), ctx.isActive()))).toBe(true)
        const boom = new Error('boom')
        await expect(tx.required(async () => (await insert('Tom'), Promise.reject(boom)))).rejects.toBe(boom)
        expect(await names()).toEqual(['Rex'])
        expect(tx.isActive()).toBe(false)
    })

    it('setRollbackOnly rolls back without throwing; outside a transaction it throws', async () => {
        const result = await tx.required(async (ctx) => {
            await insert('Rex')
            await tx.required((inner) => inner.setRollbackOnly())
            expect(ctx.isRollbackOnly()).toBe(true)
            return 'kept'
        })
        expect(result).toBe('kept')
        expect(await names()).toEqual([])
        await expect(tx.supports((ctx) => ctx.setRollbackOnly())).rejects.toThrow('no active transaction')
    })

    it('a nested required joins; a participant that fails dooms the transaction even when caught', async () => {
        const outcome = tx.required(async (ctx) => {
            await insert('Rex')
            await tx.required(() => insert('Tom'))
            expect(await names()).toEqual(['Rex', 'Tom'])
            await tx.required(() => Promise.reject(new Error('inner'))).catch(() => undefined)
            expect(ctx.isRollbackOnly()).toBe(true)
            return 'not a success'
        })
        await expect(outcome).rejects.toThrow(TransactionSystemException)
        expect(await names()).toEqual([])
    })

    it('a statement that fails dooms the transaction, as PostgreSQL aborts it, even when the owner catches it', async () => {
        await tx.required(() => insert('Rex'))
        const outcome = tx.required(async () => {
            await insert('Tom')
            await insert('Rex').catch(() => undefined) // duplicate key
            return 'not a success'
        })
        await expect(outcome).rejects.toThrow(TransactionSystemException)
        expect(await names()).toEqual(['Rex'])
    })
})

// recognised by its type; the message only says why
async function expectSingleSession(work: Promise<unknown>): Promise<void> {
    const error: unknown = await work.then(
        () => undefined,
        (e: unknown) => e
    )
    expect(error).toBeInstanceOf(TransactionSystemException)
    expect((error as Error).message).toMatch(/single session/)
}

describe('PgliteTransactionService — one session', () => {
    it('requiresNew opens a transaction when none is open; inside one it throws, and the outer carries on', async () => {
        await tx.requiresNew(() => insert('Rex'))
        await tx.required(async (ctx) => {
            await insert('Tom')
            await expectSingleSession(tx.requiresNew(() => insert('Bob')))
            expect(ctx.isRollbackOnly()).toBe(false)
        })
        expect(await names()).toEqual(['Rex', 'Tom'])
    })

    it('notSupported under a transaction runs without one, but may not use the session', async () => {
        await tx.required(async (ctx) => {
            await insert('Rex')
            const inside = await tx.notSupported(async (none) => {
                await expectSingleSession(insert('Tom'))
                await expectSingleSession(tx.required(() => insert('Bob')))
                return none.isActive()
            })
            expect(inside).toBe(false)
            expect(ctx.isActive()).toBe(true)
            expect(ctx.isRollbackOnly()).toBe(false)
        })
        expect(await names()).toEqual(['Rex'])
    })

    it('notSupported with no transaction open runs its statements on their own', async () => {
        await tx.notSupported(() => insert('Rex'))
        expect(await names()).toEqual(['Rex'])
    })

    it('mandatory, supports and never', async () => {
        await expect(tx.mandatory(() => 1)).rejects.toThrow(TransactionRequiredException)
        expect(await tx.supports((ctx) => ctx.isActive())).toBe(false)
        expect(await tx.never((ctx) => ctx.isActive())).toBe(false)
        await tx.required(async () => {
            expect(await tx.mandatory((ctx) => ctx.isActive())).toBe(true)
            expect(await tx.supports((ctx) => ctx.isActive())).toBe(true)
            await expect(tx.never(() => 1)).rejects.toThrow(TransactionNotAllowedException)
        })
    })
})

describe('PgliteTransactionService — afterCommit', () => {
    it('runs after the commit, in order, outside the transaction, which it may open again', async () => {
        const log: string[] = []
        await tx.required(async () => {
            await insert('Rex')
            tx.afterCommit(async () => {
                log.push(`outer active=${tx.isActive()}`)
                await tx.required(() => insert('Tom'))
            })
            await tx.required(async () => tx.afterCommit(() => void log.push('joined')))
            log.push('end of work')
        })
        expect(log).toEqual(['end of work', 'outer active=false', 'joined'])
        expect(await names()).toEqual(['Rex', 'Tom'])
    })

    it('is discarded on rollback; with no transaction it runs at once', async () => {
        const log: string[] = []
        await tx.required((ctx) => {
            tx.afterCommit(() => void log.push('rolled back'))
            ctx.setRollbackOnly()
        })
        tx.afterCommit(() => void log.push('no transaction'))
        expect(log).toEqual(['no transaction'])
    })
})

describe('PgliteTransactionService — one flow at a time', () => {
    it('concurrent transactions are queued: each sees only its own rows and what committed before it', async () => {
        const seen: Record<string, string[]> = {}
        const run = (name: string, rollback: boolean) =>
            tx.required(async (ctx) => {
                await insert(name)
                await tick()
                seen[name] = await names()
                if (rollback) ctx.setRollbackOnly()
            })
        await Promise.all([run('B', true), run('A', false), run('C', false)])
        expect(seen).toEqual({ B: ['B'], A: ['A'], C: ['A', 'C'] })
        expect(await names()).toEqual(['A', 'C'])
    })

    it('a statement made with no flow running takes the queue too', async () => {
        const flow = tx.exclusive(async () => {
            await tick()
            await tx.required(() => insert('Rex'))
        })
        const read = names() // queued after the flow, not run in its gap
        await flow
        expect(await read).toEqual(['Rex'])
    })

    it('exclusive holds the queue between transactions', async () => {
        const order: string[] = []
        const flow = (name: string) =>
            tx.exclusive(async () => {
                const before = (await names()).length
                await tick()
                await tx.required(() => insert(`${name}${before}`))
                order.push(name)
            })
        await Promise.all([flow('a'), flow('b'), flow('c')])
        expect(order).toEqual(['a', 'b', 'c'])
        expect(await names()).toEqual(['a0', 'b1', 'c2'])
    })
})

describe('PgliteTransactionService — infrastructure failures', () => {
    /** A session that records what it is sent and fails the statements named in `failing`. */
    function fakeSession(failing: string[]): { session: PgliteSession; log: string[] } {
        const log: string[] = []
        const session: PgliteSession = {
            query<R>(sql: string): Promise<PgliteResult<R>> {
                log.push(sql)
                return failing.includes(sql)
                    ? Promise.reject(new Error(`${sql} failed`))
                    : Promise.resolve({ rows: [] as R[], affectedRows: 0 })
            }
        }
        return { session, log }
    }

    it('a failed BEGIN or COMMIT becomes TransactionSystemException; after a failed COMMIT it rolls back', async () => {
        const begin = fakeSession(['BEGIN'])
        await expect(new PgliteTransactionService(begin.session).required(() => 1)).rejects.toThrow(
            'Failed to open the transaction'
        )
        const commit = fakeSession(['COMMIT'])
        const service = new PgliteTransactionService(commit.session)
        await expect(service.required(() => service.executor.query('UPDATE'))).rejects.toThrow(
            'Failed to finish the transaction'
        )
        expect(commit.log).toEqual(['BEGIN', 'UPDATE', 'COMMIT', 'ROLLBACK'])
    })

    it('a failed ROLLBACK on the error path is attached to the original error, which is rethrown', async () => {
        const { session } = fakeSession(['ROLLBACK'])
        const service = new PgliteTransactionService(session)
        const boom = new Error('boom')
        await expect(service.required(() => Promise.reject(boom))).rejects.toBe(boom)
        expect((boom as Error & { suppressed?: unknown[] }).suppressed).toHaveLength(1)
    })
})
