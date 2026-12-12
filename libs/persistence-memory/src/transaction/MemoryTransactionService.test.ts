import { afterEach, describe, expect, it } from 'vitest'
import { AfterCommitTasks, TransactionConflictException, TransactionSystemException } from 'wdc-persistence-domain'

import type { MemoryChange } from '../table/MemoryTable.js'
import { MemoryTransactionService, PARTICIPANT_FAILED } from './MemoryTransactionService.js'

interface Row {
    id: number
    v: string
}

function setup(onCommit?: (changes: readonly MemoryChange[]) => void | Promise<void>) {
    const tx = new MemoryTransactionService({ onCommit })
    const t = tx.table<Row>('row', (r) => r.id)
    return { tx, t }
}

const tick = () => Promise.resolve()

describe('MemoryTransactionService', () => {
    const original = AfterCommitTasks.onTaskError
    afterEach(() => {
        AfterCommitTasks.onTaskError = original
    })

    it('journals the changes of each commit, in order, before the work resolves', async () => {
        const journal: MemoryChange[][] = []
        const { tx, t } = setup((changes) => {
            journal.push([...changes])
        })
        await tx.required(() => {
            t.insert({ id: 1, v: 'a' })
            t.patch(1, { v: 'b' })
        })
        await tx.required(() => t.delete(1))
        await tx.required(() => undefined)
        expect(journal.map((c) => c.map((x) => x.op))).toEqual([['insert', 'update'], ['delete']])
    })

    it('a failing hook rolls the memory back and throws TransactionSystemException', async () => {
        const { tx, t } = setup(() => Promise.reject(new Error('disk full')))
        const error = await tx.required(() => t.insert({ id: 1, v: 'a' })).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(TransactionSystemException)
        expect((error as Error).cause).toEqual(new Error('disk full'))
        expect(t.size).toBe(0)
    })

    it('auto-commit writes go to the journal; their failure is reported', async () => {
        const errors: unknown[] = []
        const journal: string[] = []
        const tx = new MemoryTransactionService({
            onCommit: (changes) => {
                if (changes[0].key === 2) throw new Error('nope')
                journal.push(changes.map((c) => c.op).join())
            },
            onJournalError: (e) => errors.push(e)
        })
        const t = tx.table<Row>('row', (r) => r.id)
        t.insert({ id: 1, v: 'a' })
        t.insert({ id: 2, v: 'b' })
        await tx.required(() => undefined)
        await tick()
        expect(journal).toEqual(['insert'])
        expect(errors).toHaveLength(1)
        expect(t.size).toBe(2)
    })

    it('one transaction at a time: concurrent flows are queued', async () => {
        const { tx } = setup()
        const log: string[] = []
        const flow = (name: string) =>
            tx.required(async () => {
                log.push(`${name} start`)
                await tick()
                await tick()
                log.push(`${name} end`)
            })
        await Promise.all([flow('a'), flow('b')])
        expect(log).toEqual(['a start', 'a end', 'b start', 'b end'])
    })

    it('exclusive serializes whole flows; transactions inside do not queue again', async () => {
        const { tx, t } = setup()
        const log: string[] = []
        const flow = (id: number) =>
            tx.exclusive(async () => {
                log.push(`${id} read ${t.size}`)
                await tick()
                await tx.required(() => t.insert({ id, v: 'x' }))
                log.push(`${id} wrote`)
                return id
            })
        expect(await Promise.all([flow(1), flow(2)])).toEqual([1, 2])
        expect(log).toEqual(['1 read 0', '1 wrote', '2 read 1', '2 wrote'])
        await expect(tx.exclusive(() => Promise.reject(new Error('x')))).rejects.toThrow('x')
        expect(await tx.exclusive(() => 'next')).toBe('next')
    })

    it('a suspended transaction keeps its rows: the new one may not write them', async () => {
        const { tx, t } = setup()
        await tx.required(async () => {
            t.insert({ id: 1, v: 'outer' })
            await expect(tx.requiresNew(() => t.patch(1, { v: 'inner' }))).rejects.toBeInstanceOf(
                TransactionConflictException
            )
            await tx.requiresNew(() => t.insert({ id: 2, v: 'inner' }))
        })
        expect(t.snapshot()).toEqual([
            { id: 1, v: 'outer' },
            { id: 2, v: 'inner' }
        ])
    })

    it('rolls back in reverse order and keeps the sequence going', async () => {
        const { tx, t } = setup()
        t.insert({ id: t.nextId(), v: 'a' })
        await tx
            .required(() => {
                t.insert({ id: t.nextId(), v: 'b' })
                t.patch(1, { v: 'changed' })
                t.patch(1, { v: 'twice' })
                t.delete(1)
                throw new Error('undo')
            })
            .catch(() => undefined)
        expect(t.snapshot()).toEqual([{ id: 1, v: 'a' }])
        expect(t.nextId()).toBe(3)
    })

    it('a doomed transaction throws the participant message; setRollbackOnly needs a transaction', async () => {
        const { tx } = setup()
        const error = await tx
            .required(async () => {
                await tx.required(() => Promise.reject(new Error('inner'))).catch(() => undefined)
            })
            .catch((e: unknown) => e)
        expect((error as Error).message).toBe(PARTICIPANT_FAILED)
        await expect(tx.notSupported((h) => h.setRollbackOnly())).rejects.toThrow(/no active transaction/)
        expect(tx.isActive()).toBe(false)
    })

    it('a required inside notSupported opens a transaction of its own', async () => {
        const { tx, t } = setup()
        await tx
            .required(async () => {
                t.insert({ id: 1, v: 'outer' })
                await tx.notSupported(() => tx.required(() => t.insert({ id: 2, v: 'own' })))
                throw new Error('outer rolls back')
            })
            .catch(() => undefined)
        expect(t.snapshot()).toEqual([{ id: 2, v: 'own' }])
    })

    it('after-commit tasks run once the flow is out of the transaction; failures are reported', async () => {
        const { tx } = setup()
        const errors: unknown[] = []
        AfterCommitTasks.onTaskError = (e) => errors.push(e)
        let activeInTask: boolean | undefined
        await tx.required(() => {
            tx.afterCommit(() => {
                activeInTask = tx.isActive()
            })
            tx.afterCommit(() => {
                throw new Error('task')
            })
        })
        expect(activeInTask).toBe(false)
        expect(errors).toHaveLength(1)
    })

    it('attaches existing tables', async () => {
        const { tx } = setup()
        const { MemoryTable } = await import('../table/MemoryTable.js')
        const other = new MemoryTable<Row>({ name: 'other', key: (r) => r.id })
        tx.attach(other)
        await tx.required(() => other.insert({ id: 1, v: 'a' })).catch(() => undefined)
        await tx.required((h) => {
            other.insert({ id: 2, v: 'b' })
            h.setRollbackOnly()
        })
        expect(other.snapshot()).toEqual([{ id: 1, v: 'a' }])
    })
})
