import { afterEach, describe, expect, it, vi } from 'vitest'

import * as api from '../index.js'
import { AfterCommitTasks } from './AfterCommitTasks.js'

describe('AfterCommitTasks', () => {
    const original = AfterCommitTasks.onTaskError
    afterEach(() => {
        AfterCommitTasks.onTaskError = original
    })

    it('runs in scheduling order, awaiting async tasks, and empties the queue', async () => {
        const tasks = new AfterCommitTasks()
        const log: string[] = []
        tasks.add(async () => {
            await Promise.resolve()
            log.push('a')
        })
        tasks.add(() => {
            log.push('b')
        })
        await tasks.run()
        expect(log).toEqual(['a', 'b'])
        expect(tasks.drain()).toEqual([])
    })

    it('a failure is reported and does not stop the following tasks', async () => {
        const errors: unknown[] = []
        AfterCommitTasks.onTaskError = (e) => errors.push(e)
        const log: string[] = []
        await AfterCommitTasks.runAll([
            () => {
                throw new Error('sync')
            },
            () => Promise.reject(new Error('async')),
            () => {
                log.push('ran')
            }
        ])
        expect(log).toEqual(['ran'])
        expect(errors.map((e) => (e as Error).message)).toEqual(['sync', 'async'])
    })

    it('the default reporter writes to console.error; a failing reporter is swallowed', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await AfterCommitTasks.runAll([
            () => {
                throw new Error('x')
            }
        ])
        expect(spy).toHaveBeenCalledOnce()
        spy.mockRestore()
        AfterCommitTasks.onTaskError = () => {
            throw new Error('reporter')
        }
        await expect(AfterCommitTasks.runAll([() => Promise.reject(new Error('y'))])).resolves.toBeUndefined()
    })

    it('drain returns a snapshot', () => {
        const tasks = new AfterCommitTasks()
        const task = () => undefined
        tasks.add(task)
        expect(tasks.drain()).toEqual([task])
        expect(tasks.drain()).toEqual([])
    })
})

describe('exceptions', () => {
    const cases: [new (message: string) => Error, string, (new (message: string) => Error)[]][] = [
        [api.BusinessException, 'BusinessException', []],
        [api.InvalidRequestException, 'InvalidRequestException', [api.BusinessException]],
        [api.ConstraintViolationException, 'ConstraintViolationException', [api.InvalidRequestException]],
        [api.NotFoundException, 'NotFoundException', [api.BusinessException]],
        [api.AccessDeniedException, 'AccessDeniedException', []],
        [api.TransactionConflictException, 'TransactionConflictException', []],
        [api.TooManyRequestsException, 'TooManyRequestsException', []],
        [api.TransactionLimitExceededException, 'TransactionLimitExceededException', [api.TooManyRequestsException]],
        [api.TransactionException, 'TransactionException', []],
        [api.TransactionNotAllowedException, 'TransactionNotAllowedException', [api.TransactionException]],
        [api.TransactionRequiredException, 'TransactionRequiredException', [api.TransactionException]],
        [api.TransactionSystemException, 'TransactionSystemException', [api.TransactionException]],
        [api.UnknownTransactionException, 'UnknownTransactionException', [api.TransactionSystemException]]
    ]

    it.each(cases)('%o has its name and hierarchy', (Type, name, parents) => {
        const e = new Type('msg')
        expect(e).toBeInstanceOf(Error)
        expect(e.name).toBe(name)
        expect(e.message).toBe('msg')
        for (const parent of parents) expect(e).toBeInstanceOf(parent)
    })

    it('keeps the transport-specific data pure', () => {
        expect(new api.TooManyRequestsException('slow down').retryAfterSeconds).toBeNull()
        expect(new api.TransactionLimitExceededException('cap', 30).retryAfterSeconds).toBe(30)
        expect(new api.TransactionConflictException('x')).not.toBeInstanceOf(api.AccessDeniedException)
    })

    it('BusinessException.wrap keeps a business error and wraps anything else', () => {
        const business = new api.NotFoundException('nope')
        expect(api.BusinessException.wrap('m', business)).toBe(business)
        const cause = new Error('io')
        const wrapped = api.BusinessException.wrap('failed', cause)
        expect(wrapped.message).toBe('failed')
        expect(wrapped.cause).toBe(cause)
    })

    it('OfflineException carries its cause', () => {
        const cause = new TypeError('fetch failed')
        const e = new api.OfflineException(cause)
        expect(e.cause).toBe(cause)
        expect(e.message).toBe('fetch failed')
        expect(e).toBeInstanceOf(api.BusinessException)
    })
})
