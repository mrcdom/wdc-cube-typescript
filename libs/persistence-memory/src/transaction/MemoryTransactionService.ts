/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    AfterCommitTasks,
    TransactionConflictException,
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException
} from 'wdc-persistence-domain'
import type { AfterCommitTask, TransactionContext, TransactionService, TransactionWork } from 'wdc-persistence-domain'

import { type ChangeTracker, type MemoryChange, MemoryTable } from '../table/MemoryTable.js'

/** Message of the `TransactionSystemException` thrown to the opener of a transaction a participant doomed. */
export const PARTICIPANT_FAILED = 'The transaction was rolled back: a call inside it failed.'

/**
 * Receives the changes of each commit, in commit order — to persist them (IndexedDB, a file, a server). The
 * transaction commits only when the returned promise resolves: a rejection rolls the memory back and the opener gets a
 * `TransactionSystemException`. So the journal, not the memory, is the commit point.
 */
export type CommitHook = (changes: readonly MemoryChange[]) => void | Promise<void>

/** How a {@link MemoryTransactionService} is created. */
export interface MemoryTransactionServiceOptions {
    /** See {@link CommitHook}. */
    readonly onCommit?: CommitHook | null
    /**
     * Where a failure of the hook is reported for a write made **outside** a transaction (auto-commit), which nobody
     * awaits. Defaults to `AfterCommitTasks.onTaskError`.
     */
    readonly onJournalError?: ((error: unknown) => void) | null
}

/** A physical transaction: its undo log, its changes for the journal, the rows it touched and its tasks. */
class PhysicalTransaction {
    readonly undo: (() => void)[] = []
    readonly changes: MemoryChange[] = []
    /** Rows written, by table — what another open transaction may not write (see the conflict rule). */
    readonly touched = new Map<string, Set<unknown>>()
    readonly afterCommit = new AfterCommitTasks()
    rollbackOnly = false
    failed = false
    closed = false

    touches(table: string, key: unknown): boolean {
        return this.touched.get(table)?.has(key) ?? false
    }

    touch(table: string, key: unknown): void {
        let keys = this.touched.get(table)
        if (!keys) this.touched.set(table, (keys = new Set()))
        keys.add(key)
    }

    rollback(): void {
        for (let i = this.undo.length - 1; i >= 0; i--) {
            this.undo[i]()
        }
        this.undo.length = 0
        this.changes.length = 0
    }
}

/** A frame of the current flow: a physical transaction, or `null` where a transaction is suspended. */
interface Frame {
    readonly tx: PhysicalTransaction | null
}

/**
 * `TransactionService` over {@link MemoryTable}s, for a single-threaded runtime — a browser, a service worker, or
 * Node used as one. No Node API is used.
 *
 * **Semantics** — those of the Java `TransactionServiceImpl`/`TransactionScope`:
 *
 * - `required` joins the current transaction or opens one; `requiresNew` suspends the current one and opens another,
 *   which commits or rolls back on its own; `mandatory`, `supports`, `notSupported` and `never` as their names say.
 * - The work's error rolls back and is rethrown intact. A **participant that fails dooms** the transaction even if its
 *   caller catches the error: the owner rolls back and throws `TransactionSystemException` ({@link PARTICIPANT_FAILED})
 *   instead of returning the result. `setRollbackOnly()` rolls back without throwing.
 * - `afterCommit` tasks belong to the **physical** transaction, run after its commit (outside it), and are discarded
 *   on rollback; without a transaction they run at once.
 * - Rollback replays the **undo log** each {@link MemoryTable} write left; sequences are not given back.
 * - At commit, the {@link CommitHook} receives the changes and is awaited; its failure rolls back.
 *
 * **How the current transaction is tracked.** Browsers have no `AsyncLocalStorage`, so nothing ties a transaction to
 * an asynchronous flow. This service keeps **one** flow instead: a stack of frames — a `requiresNew` pushes a new
 * transaction over the suspended one, a `notSupported` pushes an empty frame — and the top of the stack is the current
 * transaction. Two flows must therefore never interleave transactional work, and a queue sees to it:
 *
 * - a `required`/`requiresNew` that starts with no flow running waits for the queue, holds it until it ends (after
 *   its after-commit tasks) and serializes with the other ones: **one transaction at a time**;
 * - anything called while the flow runs — nested `required`, `requiresNew`, repository calls — is taken as part of
 *   that flow.
 *
 * So a flow that awaits something between two transactions (a request handler that reads, then writes) must hold the
 * queue for its whole length, or another flow may start in the gap and see — or join — its work: run it inside
 * {@link MemoryTransactionService.exclusive}, which queues flows the way the transactions queue. The usual service
 * worker routes each request through it:
 *
 * ```ts
 * self.addEventListener('fetch', (event) => event.respondWith(tx.exclusive(() => route(event.request))))
 * ```
 *
 * **Isolation.** A transaction suspended by `requiresNew` stays open; the new one sees its uncommitted rows (there is
 * no MVCC), but may not **write** a row the suspended one wrote — that would be a lock wait that never ends on a
 * database: it throws `TransactionConflictException` instead.
 *
 * **Writes outside a transaction** apply at once (auto-commit) and go to the hook on their own, which nobody awaits;
 * a failure there goes to `onJournalError`.
 */
export class MemoryTransactionService implements TransactionService, ChangeTracker {
    readonly #stack: Frame[] = []
    #queue: Promise<unknown> = Promise.resolve()
    #holders = 0
    #journal: Promise<unknown> = Promise.resolve()
    #onCommit: CommitHook | null
    readonly #onJournalError: ((error: unknown) => void) | null
    readonly #handle: TransactionContext

    constructor(options: MemoryTransactionServiceOptions = {}) {
        this.#onCommit = options.onCommit ?? null
        this.#onJournalError = options.onJournalError ?? null
        const current = () => this.#current()
        this.#handle = Object.freeze({
            setRollbackOnly(): void {
                const tx = current()
                if (tx == null) {
                    throw new Error('setRollbackOnly: no active transaction in this scope')
                }
                tx.rollbackOnly = true
            },
            isRollbackOnly(): boolean {
                const tx = current()
                return tx != null && (tx.rollbackOnly || tx.failed)
            },
            isActive(): boolean {
                return current() != null
            }
        })
    }

    /** Sets the commit hook (see {@link CommitHook}); `null` removes it. */
    setOnCommit(hook: CommitHook | null): void {
        this.#onCommit = hook
    }

    /** A new table whose writes this service tracks. */
    table<Row extends object, K = number>(name: string, key: (row: Row) => K): MemoryTable<Row, K> {
        return new MemoryTable<Row, K>({ name, key, tracker: this })
    }

    /** Makes this service track the writes of the tables. */
    attach(...tables: { trackedBy(tracker: ChangeTracker | null): unknown }[]): void {
        for (const table of tables) table.trackedBy(this)
    }

    /** `true` when there is a current transaction. */
    isActive(): boolean {
        return this.#current() != null
    }

    /**
     * Runs `work` as **the** flow: after every flow queued before it, and before any queued after. Transactions opened
     * inside it do not queue again. Not reentrant — calling it from inside a flow waits for that flow, forever.
     */
    exclusive<T>(work: () => Promise<T> | T): Promise<T> {
        const run = async (): Promise<T> => {
            this.#holders++
            try {
                return await work()
            } finally {
                this.#holders--
            }
        }
        const result = this.#queue.then(run)
        this.#queue = result.catch(() => undefined)
        return result
    }

    // :: Propagations

    required<T>(work: TransactionWork<T>): Promise<T> {
        return this.#entry(() => {
            const tx = this.#current()
            return tx != null ? this.#participate(tx, work) : this.#own(work)
        })
    }

    requiresNew<T>(work: TransactionWork<T>): Promise<T> {
        return this.#entry(() => this.#own(work))
    }

    async mandatory<T>(work: TransactionWork<T>): Promise<T> {
        const tx = this.#current()
        if (tx == null) {
            throw new TransactionRequiredException('mandatory: no active transaction in scope')
        }
        return this.#participate(tx, work)
    }

    async supports<T>(work: TransactionWork<T>): Promise<T> {
        const tx = this.#current()
        return tx != null ? this.#participate(tx, work) : work(this.#handle)
    }

    async notSupported<T>(work: TransactionWork<T>): Promise<T> {
        const frame: Frame = { tx: null }
        this.#stack.push(frame)
        try {
            return await work(this.#handle)
        } finally {
            this.#pop(frame)
        }
    }

    async never<T>(work: TransactionWork<T>): Promise<T> {
        if (this.#current() != null) {
            throw new TransactionNotAllowedException('never: there is an active transaction in scope')
        }
        return work(this.#handle)
    }

    afterCommit(task: AfterCommitTask): void {
        const tx = this.#current()
        if (tx != null) {
            tx.afterCommit.add(task)
        } else {
            void AfterCommitTasks.runAll([task])
        }
    }

    // :: ChangeTracker

    /** @internal Called by the tables: conflict check, apply, and undo log (or auto-commit journal). */
    write(change: MemoryChange, apply: () => void, undo: () => void): void {
        const tx = this.#current()
        for (const frame of this.#stack) {
            const other = frame.tx
            if (other != null && other !== tx && !other.closed && other.touches(change.table, change.key)) {
                throw new TransactionConflictException(
                    `${change.table} ${String(change.key)}: written by a suspended transaction`
                )
            }
        }
        apply()
        if (tx != null) {
            tx.touch(change.table, change.key)
            tx.undo.push(undo)
            tx.changes.push(change)
        } else {
            this.#appendJournal([change]).catch((error: unknown) => this.#reportJournalError(error))
        }
    }

    // :: Core

    #current(): PhysicalTransaction | null {
        const top = this.#stack.at(-1)
        return top?.tx ?? null
    }

    /** A transaction that starts with no flow running takes the queue; inside a flow it runs at once. */
    #entry<T>(start: () => Promise<T>): Promise<T> {
        return this.#stack.length === 0 && this.#holders === 0 ? this.exclusive(start) : start()
    }

    #pop(frame: Frame): void {
        const at = this.#stack.lastIndexOf(frame)
        if (at >= 0) this.#stack.splice(at, 1)
    }

    /** A participant: runs in the current transaction; its failure dooms it. */
    async #participate<T>(tx: PhysicalTransaction, work: TransactionWork<T>): Promise<T> {
        try {
            return await work(this.#handle)
        } catch (error) {
            tx.failed = true
            throw error
        }
    }

    /** The owner of a new physical transaction: runs, commits or rolls back, and runs the after-commit tasks. */
    async #own<T>(work: TransactionWork<T>): Promise<T> {
        const tx = new PhysicalTransaction()
        const frame: Frame = { tx }
        this.#stack.push(frame)
        let result: T
        try {
            result = await work(this.#handle)
        } catch (error) {
            tx.failed = true
            this.#close(tx, frame)
            tx.rollback()
            throw error
        }
        this.#close(tx, frame)
        if (tx.rollbackOnly || tx.failed) {
            tx.rollback()
            if (tx.failed) {
                // a participant failed and the block carried on: it was rolled back, so the result is not a success
                throw new TransactionSystemException(PARTICIPANT_FAILED)
            }
            return result
        }
        if (tx.changes.length > 0) {
            try {
                await this.#appendJournal(tx.changes)
            } catch (error) {
                tx.rollback()
                throw new TransactionSystemException('Failed to finish the transaction', { cause: error })
            }
        }
        await tx.afterCommit.run()
        return result
    }

    #close(tx: PhysicalTransaction, frame: Frame): void {
        tx.closed = true
        this.#pop(frame)
    }

    #appendJournal(changes: readonly MemoryChange[]): Promise<unknown> {
        const hook = this.#onCommit
        if (hook == null) {
            return Promise.resolve()
        }
        const snapshot = Object.freeze([...changes])
        const link = this.#journal.then(() => hook(snapshot))
        this.#journal = link.catch(() => undefined)
        return link
    }

    #reportJournalError(error: unknown): void {
        try {
            ;(this.#onJournalError ?? AfterCommitTasks.onTaskError)(error)
        } catch {
            // The reporter itself failed; nothing else to tell.
        }
    }
}
