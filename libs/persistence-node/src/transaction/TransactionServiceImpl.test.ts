import { describe, expect, it } from 'vitest'
import {
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException
} from 'wdc-persistence-domain'

import { TransactionAwareConnectionProvider } from '../connection/TransactionAwareConnectionProvider.js'
import { FakePool } from '../test/FakePool.js'
import { TransactionScope } from './TransactionScope.js'
import { TransactionServiceImpl } from './TransactionServiceImpl.js'

function setup() {
    const pool = new FakePool()
    return { pool, tx: new TransactionServiceImpl(pool), db: new TransactionAwareConnectionProvider(pool) }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('TransactionServiceImpl — REQUIRED', () => {
    it('commits on success, releases the connection and returns the result', async () => {
        const { pool, tx, db } = setup()
        const result = await tx.required(async (ctx) => {
            expect(ctx.isActive()).toBe(true)
            await db.query('INSERT 1')
            return 42
        })
        expect(result).toBe(42)
        expect(pool.log).toEqual(['1:BEGIN', '1:INSERT 1', '1:COMMIT'])
        expect(pool.connections[0].released).toBe('release')
        expect(TransactionScope.isActive()).toBe(false)
    })

    it('rolls back on error and rethrows it intact', async () => {
        const { pool, tx } = setup()
        const error = new Error('boom')
        await expect(tx.required(() => Promise.reject(error))).rejects.toBe(error)
        await expect(
            tx.required(() => {
                throw error
            })
        ).rejects.toBe(error)
        expect(pool.log).toEqual(['1:BEGIN', '1:ROLLBACK', '2:BEGIN', '2:ROLLBACK'])
        expect(pool.open).toEqual([])
    })

    it('a nested REQUIRED joins, sharing the connection; only the owner finishes', async () => {
        const { pool, tx, db } = setup()
        await tx.required(async () => {
            const outer = TransactionScope.current()
            await tx.required(async () => {
                expect(TransactionScope.current()).toBe(outer)
                await db.execute('UPDATE')
            })
            expect(pool.connections[0].released).toBeUndefined()
        })
        expect(pool.log).toEqual(['1:BEGIN', '1:UPDATE', '1:COMMIT'])
    })

    it('a failed participant dooms the transaction even when its error is caught', async () => {
        const { pool, tx } = setup()
        const ran: string[] = []
        const outcome = tx.required(async (ctx) => {
            await tx.required(() => Promise.reject(new Error('inner'))).catch(() => ran.push('caught'))
            expect(ctx.isRollbackOnly()).toBe(true)
            return 'result'
        })
        await expect(outcome).rejects.toThrow(TransactionSystemException)
        await expect(outcome).rejects.toThrow('a call inside it failed')
        expect(ran).toEqual(['caught'])
        expect(pool.log).toEqual(['1:BEGIN', '1:ROLLBACK'])
    })

    it('setRollbackOnly rolls back without throwing, and is one-way and shared with participants', async () => {
        const { pool, tx } = setup()
        const result = await tx.required(async (ctx) => {
            await tx.required((inner) => inner.setRollbackOnly())
            expect(ctx.isRollbackOnly()).toBe(true)
            return 'kept'
        })
        expect(result).toBe('kept')
        expect(pool.log).toEqual(['1:BEGIN', '1:ROLLBACK'])
    })

    it('setRollbackOnly outside a transaction throws; isRollbackOnly is false', async () => {
        const { tx } = setup()
        await tx.never((ctx) => {
            expect(ctx.isRollbackOnly()).toBe(false)
            expect(() => ctx.setRollbackOnly()).toThrow('no active transaction')
        })
    })
})

describe('TransactionServiceImpl — suspension', () => {
    it('REQUIRES_NEW uses a second connection, commits on its own and resumes the outer one', async () => {
        const { pool, tx, db } = setup()
        await tx.required(async (ctx) => {
            const outer = TransactionScope.current()
            await tx.requiresNew(async () => {
                expect(TransactionScope.current()).not.toBe(outer)
                await db.execute('AUDIT')
            })
            expect(TransactionScope.current()).toBe(outer)
            await db.execute('WORK')
            ctx.setRollbackOnly()
        })
        expect(pool.log).toEqual(['1:BEGIN', '1:WORK', '1:ROLLBACK', '2:BEGIN', '2:AUDIT', '2:COMMIT'])
        expect(pool.open).toEqual([])
    })

    it('a failed REQUIRES_NEW does not doom the outer transaction', async () => {
        const { pool, tx } = setup()
        await tx.required(async () => {
            await tx.requiresNew(() => Promise.reject(new Error('inner'))).catch(() => undefined)
        })
        expect(pool.log).toEqual(['1:BEGIN', '1:COMMIT', '2:BEGIN', '2:ROLLBACK'])
    })

    it('NOT_SUPPORTED runs with no transaction and resumes the outer one', async () => {
        const { pool, tx, db } = setup()
        await tx.required(async () => {
            const outer = TransactionScope.current()
            await tx.notSupported(async (ctx) => {
                expect(ctx.isActive()).toBe(false)
                await db.query('READ')
                await expect(db.execute('WRITE')).rejects.toThrow(TransactionRequiredException)
            })
            expect(TransactionScope.current()).toBe(outer)
        })
        expect(pool.log).toEqual(['1:BEGIN', '1:COMMIT', '2:READ'])
        expect(pool.open).toEqual([])
    })
})

describe('TransactionServiceImpl — MANDATORY, SUPPORTS, NEVER', () => {
    it('MANDATORY requires a transaction and joins it', async () => {
        const { pool, tx } = setup()
        await expect(tx.mandatory(() => 1)).rejects.toThrow(TransactionRequiredException)
        await tx.required(() => tx.mandatory((ctx) => expect(ctx.isActive()).toBe(true)))
        expect(pool.log).toEqual(['1:BEGIN', '1:COMMIT'])
    })

    it('SUPPORTS joins a transaction, or runs with none (a connection per read)', async () => {
        const { pool, tx, db } = setup()
        const n = await tx.supports(async (ctx) => {
            expect(ctx.isActive()).toBe(false)
            await db.query('READ 1')
            await db.query('READ 2')
            return 2
        })
        expect(n).toBe(2)
        expect(pool.log).toEqual(['1:READ 1', '2:READ 2'])
        expect(pool.open).toEqual([])
        await tx.required(() => tx.supports(() => db.query('READ 3')))
        expect(pool.log.slice(2)).toEqual(['3:BEGIN', '3:READ 3', '3:COMMIT'])
    })

    it('a failed SUPPORTS participant dooms the transaction', async () => {
        const { tx } = setup()
        await expect(
            tx.required(async () => {
                await tx.supports(() => Promise.reject(new Error('x'))).catch(() => undefined)
            })
        ).rejects.toThrow(TransactionSystemException)
    })

    it('NEVER forbids a transaction', async () => {
        const { tx } = setup()
        expect(await tx.never(() => 'ok')).toBe('ok')
        await expect(tx.required(() => tx.never(() => 1))).rejects.toThrow(TransactionNotAllowedException)
    })
})

describe('TransactionServiceImpl — afterCommit', () => {
    it('runs after the commit of the physical transaction, in order, with no transaction and the connection released', async () => {
        const { pool, tx } = setup()
        const log: string[] = []
        await tx.required(async () => {
            tx.afterCommit(() => {
                log.push(`a active=${TransactionScope.isActive()} released=${pool.connections[0].released}`)
            })
            await tx.required(() => tx.afterCommit(async () => void log.push('b')))
            expect(log).toEqual([])
        })
        expect(log).toEqual(['a active=false released=release', 'b'])
    })

    it('is discarded on rollback, error or doom', async () => {
        const { tx } = setup()
        const log: string[] = []
        await tx.required((ctx) => {
            tx.afterCommit(() => void log.push('marked'))
            ctx.setRollbackOnly()
        })
        await tx
            .required(() => {
                tx.afterCommit(() => void log.push('error'))
                throw new Error('x')
            })
            .catch(() => undefined)
        expect(log).toEqual([])
    })

    it('inside REQUIRES_NEW, runs at its commit even if the outer one rolls back', async () => {
        const { tx } = setup()
        const log: string[] = []
        await tx.required(async (ctx) => {
            await tx.requiresNew(() => tx.afterCommit(() => void log.push('inner')))
            expect(log).toEqual(['inner'])
            tx.afterCommit(() => void log.push('outer'))
            ctx.setRollbackOnly()
        })
        expect(log).toEqual(['inner'])
    })

    it('with no transaction (or in NOT_SUPPORTED) runs right away', async () => {
        const { tx } = setup()
        const log: string[] = []
        tx.afterCommit(() => void log.push('now'))
        await tx.required(() => tx.notSupported(() => tx.afterCommit(() => void log.push('suspended'))))
        await tick()
        expect(log).toEqual(['now', 'suspended'])
    })
})

describe('TransactionServiceImpl — infrastructure failures', () => {
    it('a failed COMMIT becomes TransactionSystemException; the rollback is tried, the connection recycled', async () => {
        const { pool, tx } = setup()
        const ran: string[] = []
        pool.failOn.set('COMMIT', new Error('disk full'))
        const outcome = tx.required(() => tx.afterCommit(() => void ran.push('x')))
        await expect(outcome).rejects.toThrow(TransactionSystemException)
        await expect(outcome).rejects.toHaveProperty('cause.message', 'disk full')
        expect(pool.log).toEqual(['1:BEGIN', '1:COMMIT', '1:ROLLBACK'])
        expect(pool.connections[0].released).toBe('release')
        expect(ran).toEqual([])
    })

    it('when neither COMMIT nor ROLLBACK goes through, the session is destroyed', async () => {
        const { pool, tx } = setup()
        pool.failOn.set('COMMIT', new Error('gone'))
        pool.failOn.set('ROLLBACK', new Error('gone'))
        await expect(tx.required(() => 1)).rejects.toThrow(TransactionSystemException)
        expect(pool.connections[0].released).toBe('destroy')
    })

    it('a COMMIT the database turned into a ROLLBACK is a failure', async () => {
        const { pool, tx } = setup()
        pool.answer.set('COMMIT', 'ROLLBACK')
        await expect(tx.required(() => 1)).rejects.toThrow(TransactionSystemException)
        expect(pool.connections[0].released).toBe('release')
    })

    it('a failed close on the error path is attached to the original error, which is rethrown', async () => {
        const { pool, tx } = setup()
        pool.failOn.set('ROLLBACK', new Error('rollback failed'))
        const error = new Error('work') as Error & { suppressed?: unknown[] }
        await expect(tx.required(() => Promise.reject(error))).rejects.toBe(error)
        expect(error.suppressed).toHaveLength(1)
        expect((error.suppressed as Error[])[0].message).toBe('rollback failed')
        expect(pool.connections[0].released).toBe('destroy')
    })

    it('BEGIN, acquire and a missing pool fail with TransactionSystemException', async () => {
        const { pool, tx } = setup()
        pool.failOn.set('BEGIN', new Error('no'))
        await expect(tx.required(() => 1)).rejects.toThrow('Failed to open/join the transaction')
        expect(pool.connections[0].released).toBe('destroy')
        pool.failOn.clear()
        pool.failAcquire = true
        await expect(tx.requiresNew(() => 1)).rejects.toThrow('Failed to open a new transaction')

        const late: { pool?: FakePool } = {}
        const lazy = new TransactionServiceImpl(() => late.pool)
        await expect(lazy.required(() => 1)).rejects.toThrow(TransactionSystemException)
        late.pool = new FakePool()
        expect(await lazy.required(() => 2)).toBe(2)
    })
})

describe('TransactionServiceImpl — concurrency', () => {
    it('two concurrent requests do not see each other’s transaction', async () => {
        const { pool, tx, db } = setup()
        const seen: Record<string, unknown[]> = { a: [], b: [] }
        const request = (name: 'a' | 'b', rollback: boolean) =>
            tx.required(async (ctx) => {
                for (let i = 0; i < 3; i++) {
                    await db.execute(`${name}${i}`)
                    seen[name].push(TransactionScope.current())
                    await tick()
                }
                await Promise.all([db.execute(`${name}-p1`), db.execute(`${name}-p2`)])
                if (rollback) ctx.setRollbackOnly()
            })
        await Promise.all([request('a', false), request('b', true), tx.never(tick)])
        expect(new Set(seen.a).size).toBe(1)
        expect(new Set(seen.b).size).toBe(1)
        expect(seen.a[0]).not.toBe(seen.b[0])
        const [a, b] = pool.connections
        expect(a.log).toEqual(['BEGIN', 'a0', 'a1', 'a2', 'a-p1', 'a-p2', 'COMMIT'])
        expect(b.log).toEqual(['BEGIN', 'b0', 'b1', 'b2', 'b-p1', 'b-p2', 'ROLLBACK'])
        expect(TransactionScope.isActive()).toBe(false)
    })
})

describe('TransactionAwareConnectionProvider', () => {
    it('hands out the transaction connection without releasing it, or a standalone one per call', async () => {
        const { pool, tx, db } = setup()
        await tx.required(async () => {
            const c = await db.acquire()
            expect(c).toBe(db.transactionalConnection())
            db.release(c)
            expect(pool.connections[0].released).toBeUndefined()
        })
        const standalone = await db.acquire()
        expect(standalone).toBe(pool.connections[1])
        db.release(standalone)
        expect(pool.connections[1].released).toBe('release')
        expect(() => db.transactionalConnection()).toThrow(TransactionRequiredException)
        await expect(new TransactionAwareConnectionProvider(() => undefined).acquire()).rejects.toThrow(
            'not initialized'
        )
    })

    it('a closed scope is no longer current, even for work left running', async () => {
        const { tx } = setup()
        let leaked: Promise<boolean> | undefined
        await tx.required(() => {
            leaked = tick()
                .then(tick)
                .then(() => TransactionScope.isActive())
        })
        expect(await leaked).toBe(false)
    })
})
