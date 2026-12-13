/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    AfterCommitTasks,
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException,
    type AfterCommitTask,
    type TransactionContext,
    type TransactionService,
    type TransactionWork
} from 'wdc-persistence-domain'

import { resolvePool, type ConnectionPool, type ConnectionPoolSource } from '../connection/Connection.js'
import { TransactionScope } from './TransactionScope.js'

/** @internal */
export const PARTICIPANT_FAILED = 'The transaction was rolled back: a call inside it failed.'

/**
 * {@link TransactionService} implementation in the EJB CMT style, over a {@link ConnectionPool}, reentrant.
 *
 * Built on the {@link TransactionScope} frame: REQUIRED propagation joins the active transaction sharing the same
 * connection; REQUIRES_NEW/NOT_SUPPORTED suspend the current one and resume it at the end (REQUIRES_NEW opening a
 * second connection).
 *
 * `work` semantics: COMMIT on normal completion (only the owner commits), ROLLBACK on any error (rethrown intact) or if
 * {@link TransactionContext.setRollbackOnly} was called. Failures while opening or finishing the transaction become
 * `TransactionSystemException`.
 *
 * **A participant that fails dooms the transaction**, even if its caller catches the error and carries on: the owner
 * rolls back and throws `TransactionSystemException` instead of returning the block's result, which would report as
 * done a write that was undone. Only an explicit {@link TransactionContext.setRollbackOnly} rolls back without
 * throwing.
 *
 * {@link afterCommit} stores the task in the owner of the physical transaction ({@link TransactionScope}); the owner's
 * frame runs the tasks after its commit, once the connection is released and with no transaction current.
 *
 * **Flow affinity:** the transaction is bound to the asynchronous flow (`AsyncLocalStorage`), so concurrent requests
 * never see each other's transaction. Work started inside a transaction (including `Promise.all` branches) shares it
 * and its connection; it must settle before the work does.
 */
export class TransactionServiceImpl implements TransactionService {
    /** Handle given to `work`; reads the state of the ambient transaction. */
    static readonly HANDLE: TransactionContext = {
        setRollbackOnly() {
            const current = TransactionScope.current()
            if (!current) throw new Error('setRollbackOnly: no active transaction in this scope')
            current.setRollbackOnly()
        },
        isRollbackOnly() {
            return TransactionScope.current()?.isRollbackOnly() ?? false
        },
        isActive() {
            return TransactionScope.isActive()
        }
    }

    /** Pool of this context (per module). Lazy resolution — the backend may inject it in the module bootstrap. */
    readonly #poolSource: ConnectionPoolSource

    constructor(pool: ConnectionPoolSource) {
        this.#poolSource = pool
    }

    // :: REQUIRED

    async required<T>(work: TransactionWork<T>): Promise<T> {
        return finish(await this.#beginRequired(), work)
    }

    // :: REQUIRES_NEW

    requiresNew<T>(work: TransactionWork<T>): Promise<T> {
        return TransactionScope.runSuspended(async () => finish(await this.#beginNew(), work))
    }

    // :: MANDATORY

    async mandatory<T>(work: TransactionWork<T>): Promise<T> {
        if (!TransactionScope.isActive()) {
            throw new TransactionRequiredException('mandatory: no active transaction in scope')
        }
        return finish(await this.#beginRequired(), work)
    }

    // :: SUPPORTS

    async supports<T>(work: TransactionWork<T>): Promise<T> {
        if (TransactionScope.isActive()) {
            return finish(await this.#beginRequired(), work)
        }
        return work(TransactionServiceImpl.HANDLE) // no transaction
    }

    // :: NOT_SUPPORTED

    notSupported<T>(work: TransactionWork<T>): Promise<T> {
        return TransactionScope.runSuspended(async () => work(TransactionServiceImpl.HANDLE)) // no transaction
    }

    // :: NEVER

    async never<T>(work: TransactionWork<T>): Promise<T> {
        if (TransactionScope.isActive()) {
            throw new TransactionNotAllowedException('never: there is an active transaction in scope')
        }
        return work(TransactionServiceImpl.HANDLE)
    }

    // :: After commit

    afterCommit(task: AfterCommitTask): void {
        const current = TransactionScope.current()
        if (current) {
            current.afterCommit(task)
        } else {
            // No transaction: runs right away (outside any, as it would after a commit). runAll never rejects.
            void TransactionScope.runSuspended(() => AfterCommitTasks.runAll([task]))
        }
    }

    // -------------------------------------------------------------------------

    async #beginRequired(): Promise<TransactionScope> {
        const pool = this.#pool()
        try {
            return await TransactionScope.begin(pool)
        } catch (e) {
            throw new TransactionSystemException('Failed to open/join the transaction', { cause: e })
        }
    }

    async #beginNew(): Promise<TransactionScope> {
        const pool = this.#pool()
        try {
            return await TransactionScope.beginNew(pool)
        } catch (e) {
            throw new TransactionSystemException('Failed to open a new transaction', { cause: e })
        }
    }

    #pool(): ConnectionPool {
        const pool = resolvePool(this.#poolSource)
        if (!pool) throw new TransactionSystemException('ConnectionPool not initialized for this TransactionService')
        return pool
    }
}

/**
 * Runs `work` in the transaction frame: commits on success (only the owner commits; a participant is a no-op), dooms
 * the transaction on error (rethrown) and closes the frame. The owner of a doomed transaction throws after rolling
 * back. After the owner's commit, runs the tasks scheduled with `afterCommit`.
 */
async function finish<T>(scope: TransactionScope, work: TransactionWork<T>): Promise<T> {
    let result: T
    try {
        const call = async () => work(TransactionServiceImpl.HANDLE)
        result = await (scope.ownsTransaction() ? scope.run(call) : call())
    } catch (e) {
        scope.markFailed()
        await closeSwallowing(scope, e)
        throw e
    }
    try {
        await scope.close() // owner: commit (if not marked) or rollback; participant: no-op
    } catch (e) {
        throw new TransactionSystemException('Failed to finish the transaction', { cause: e })
    }
    if (scope.ownsTransaction() && scope.isFailed()) {
        // a participant failed and the block carried on: it was rolled back, so the result is not a success
        throw new TransactionSystemException(PARTICIPANT_FAILED)
    }
    // The caller's flow: no transaction of this frame is current here (a suspended one, if any, is not either).
    await TransactionScope.runSuspended(() => AfterCommitTasks.runAll(scope.takeAfterCommit()))
    return result
}

/**
 * Closes the frame on the error path without masking the original error. A failure to close is attached to it in a
 * `suppressed` array (the counterpart of Java's `addSuppressed`).
 */
async function closeSwallowing(scope: TransactionScope, original: unknown): Promise<void> {
    try {
        await scope.close()
    } catch (suppressed) {
        if (typeof original === 'object' && original !== null && Object.isExtensible(original)) {
            const holder = original as { suppressed?: unknown[] }
            ;(holder.suppressed ??= []).push(suppressed)
        }
    }
}
