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
    TransactionSystemException
} from 'wdc-persistence-domain'
import type { AfterCommitTask, TransactionContext, TransactionService, TransactionWork } from 'wdc-persistence-domain'

import { isPending, opener, type PendingDatabase } from './opening.js'
import { isPgliteProtocol, PreparedPgliteSession, type PreparedPgliteOptions } from './PreparedPgliteSession.js'

/**
 * The part of a PGlite database this service uses. `PGlite` and `PGliteWorker` (`@electric-sql/pglite`) both fit it,
 * so this package needs neither their code nor their types.
 */
export interface PgliteSession {
    query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgliteResult<R>>
}

/** What a PGlite statement answers: the rows, and how many rows an `INSERT`/`UPDATE`/`DELETE` touched. */
export interface PgliteResult<R> {
    readonly rows: R[]
    readonly affectedRows?: number
}

/** The rows of a statement and how many it returned or touched — the shape `wdc-persistence-sql` runs on. */
export interface PgliteQueryResult<R = Record<string, unknown>> {
    readonly rows: R[]
    readonly rowCount: number
}

/**
 * Runs SQL text with positional parameters (`$1`, `$2`, …) on the session: in the current transaction, or on its own
 * (autocommit). A `SqlExecutor` of `wdc-persistence-sql` as it is — wrap it with `DataGuard.wrap`.
 */
export interface PgliteExecutor {
    query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<PgliteQueryResult<R>>
}

/** Options of a {@link PgliteTransactionService}. */
export interface PgliteTransactionOptions {
    /**
     * Named prepared statements, when the session is the PGlite database itself, or a database not open yet that
     * turns out to be one (on by default): each query or write is prepared once and its plan reused (see
     * {@link PreparedPgliteSession}). `{ max }` bounds how many stay prepared; `false` runs every statement through
     * PGlite's `query`. A session that wraps the database gets them by being a `PreparedPgliteSession`.
     */
    readonly preparedStatements?: boolean | PreparedPgliteOptions
}

/** Message of the `TransactionSystemException` thrown to the opener of a transaction a failed call doomed. */
const PARTICIPANT_FAILED = 'The transaction was rolled back: a call inside it failed.'

/** Message of the `TransactionSystemException` for work that would need a second session. */
const SINGLE_SESSION =
    'PGlite is a single session, and an open transaction holds it: a second transaction, or a statement outside ' +
    'that one, cannot run until it ends.'

/** A physical transaction: its state and its after-commit tasks. The session holds the rest. */
class PhysicalTransaction {
    readonly afterCommit = new AfterCommitTasks()
    rollbackOnly = false
    failed = false
    closed = false
}

/** A frame of the current flow: a physical transaction, or `null` where a transaction is suspended. */
interface Frame {
    readonly tx: PhysicalTransaction | null
}

/**
 * `TransactionService` over a PGlite database, for a single-threaded runtime — a browser, a worker, or Node used as
 * one. No Node API is used.
 *
 * The service owns the session: it sends `BEGIN`, `COMMIT` and `ROLLBACK`, and its {@link executor} is how the
 * repositories run their statements, in the current transaction or on their own.
 *
 * **Semantics** — those of `TransactionServiceImpl` (`wdc-persistence-node`), with one session:
 *
 * - `required` joins the current transaction or opens one; `mandatory`, `supports` and `never` as their names say.
 * - The work's error rolls back and is rethrown intact. A call inside the transaction that fails — a participant, or
 *   a statement, which PostgreSQL aborts the transaction for — **dooms** it even if its caller catches the error: the
 *   owner rolls back and throws `TransactionSystemException` instead of returning the result. `setRollbackOnly()` rolls back without throwing.
 * - `afterCommit` tasks run after the commit (outside the transaction, which may then open its own) and are discarded
 *   on rollback; without a transaction they run at once.
 *
 * **What one session cannot do.** A transaction that is suspended still holds the session, so nothing else can use it
 * until it ends:
 *
 * - `requiresNew` with a transaction open throws `TransactionSystemException`. With none open, it is a `required`.
 * - Inside `notSupported` under an open transaction, the work runs, but a statement or a new transaction throws the
 *   same exception — on the session it would join the suspended transaction.
 *
 * **How the current transaction is tracked.** Browsers have no `AsyncLocalStorage`, so nothing ties a transaction to
 * an asynchronous flow. The service keeps **one** flow instead: a stack of frames whose top is the current
 * transaction, and a queue so that flows never interleave:
 *
 * - a call — a propagation, or a statement of the {@link executor} — made with no flow running takes the queue and
 *   holds it until it ends (after its after-commit tasks): **one flow at a time**;
 * - anything called while a flow runs is taken as part of that flow.
 *
 * So a flow that awaits something between two calls (a handler that reads, then writes) must hold the queue for its
 * whole length, or another flow may start in the gap and see — or join — its transaction: run it inside
 * {@link PgliteTransactionService.exclusive}.
 */
export class PgliteTransactionService implements TransactionService {
    readonly #session: PgliteSession
    readonly #stack: Frame[] = []
    #queue: Promise<unknown> = Promise.resolve()
    #holders = 0
    readonly #handle: TransactionContext

    /** Runs the repositories' statements: in the current transaction, or on their own (autocommit). */
    readonly executor: PgliteExecutor

    /**
     * @param session the PGlite database (or any session with its `query`), or one not open yet: the promise of it, or
     *                a function that opens it (`() => PGlite.create(…)`). A pending database is opened on the first
     *                statement — once, however many ask at the same time — and kept; a failure to open is thrown to
     *                the statements that waited for it, and the next statement opens again (a function is called
     *                again). Once open, it is prepared as the database given directly would be.
     */
    constructor(session: PgliteSession | PendingDatabase<PgliteSession>, options: PgliteTransactionOptions = {}) {
        const preparedOption = options.preparedStatements ?? true
        const prepared = (db: PgliteSession): PgliteSession =>
            preparedOption !== false && isPgliteProtocol(db)
                ? new PreparedPgliteSession(db, preparedOption === true ? {} : preparedOption)
                : db
        if (isPending(session)) {
            const open = opener(session)
            // an opening that succeeded is kept: from then on, the statements go straight to the session
            let opened: PgliteSession | undefined
            this.#session = {
                query<R>(sql: string, params?: unknown[]): Promise<PgliteResult<R>> {
                    if (opened !== undefined) return opened.query<R>(sql, params)
                    return open().then((db) => (opened ??= prepared(db)).query<R>(sql, params))
                }
            }
        } else {
            this.#session = prepared(session)
        }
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
        this.executor = Object.freeze({
            query: <R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) =>
                this.#entry(() => this.#statement<R>(sql, params))
        })
    }

    /** `true` when there is a current transaction. */
    isActive(): boolean {
        return this.#current() != null
    }

    /**
     * Runs `work` as **the** flow: after every flow queued before it, and before any queued after. Transactions and
     * statements inside it do not queue again. Not reentrant — calling it from inside a flow waits for that flow,
     * forever.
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

    supports<T>(work: TransactionWork<T>): Promise<T> {
        return this.#entry(async () => {
            const tx = this.#current()
            return tx != null ? this.#participate(tx, work) : work(this.#handle)
        })
    }

    notSupported<T>(work: TransactionWork<T>): Promise<T> {
        return this.#entry(async () => {
            const frame: Frame = { tx: null }
            this.#stack.push(frame)
            try {
                return await work(this.#handle)
            } finally {
                this.#pop(frame)
            }
        })
    }

    never<T>(work: TransactionWork<T>): Promise<T> {
        return this.#entry(async () => {
            if (this.#current() != null) {
                throw new TransactionNotAllowedException('never: there is an active transaction in scope')
            }
            return work(this.#handle)
        })
    }

    afterCommit(task: AfterCommitTask): void {
        const tx = this.#current()
        if (tx != null) {
            tx.afterCommit.add(task)
        } else {
            void AfterCommitTasks.runAll([task])
        }
    }

    // :: Core

    #current(): PhysicalTransaction | null {
        const top = this.#stack.at(-1)
        return top?.tx ?? null
    }

    /** Whether a transaction other than the current one is open: it holds the session. */
    #suspended(): boolean {
        const current = this.#current()
        return this.#stack.some((frame) => frame.tx != null && frame.tx !== current && !frame.tx.closed)
    }

    /** A call made with no flow running takes the queue; inside a flow it runs at once. */
    #entry<T>(start: () => Promise<T>): Promise<T> {
        return this.#stack.length === 0 && this.#holders === 0 ? this.exclusive(start) : start()
    }

    #pop(frame: Frame): void {
        const at = this.#stack.lastIndexOf(frame)
        if (at >= 0) this.#stack.splice(at, 1)
    }

    /** One statement on the session. Its failure inside a transaction dooms it, as PostgreSQL aborts it. */
    async #statement<R>(sql: string, params?: readonly unknown[]): Promise<PgliteQueryResult<R>> {
        if (this.#suspended()) {
            throw new TransactionSystemException(SINGLE_SESSION)
        }
        const tx = this.#current()
        try {
            const result = await this.#session.query<R>(sql, params == null ? undefined : [...params])
            return {
                rows: result.rows,
                rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0)
            }
        } catch (error) {
            if (tx != null) tx.failed = true
            throw error
        }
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

    /** The owner of a new physical transaction: begins, runs, commits or rolls back, and runs the after-commit tasks. */
    async #own<T>(work: TransactionWork<T>): Promise<T> {
        if (this.#current() != null || this.#suspended()) {
            throw new TransactionSystemException(SINGLE_SESSION)
        }
        try {
            await this.#session.query('BEGIN')
        } catch (error) {
            throw new TransactionSystemException('Failed to open the transaction', { cause: error })
        }
        const tx = new PhysicalTransaction()
        const frame: Frame = { tx }
        this.#stack.push(frame)
        let result: T
        try {
            result = await work(this.#handle)
        } catch (error) {
            this.#close(tx, frame)
            await this.#rollbackKeeping(error)
            throw error
        }
        this.#close(tx, frame)
        if (tx.rollbackOnly || tx.failed) {
            try {
                await this.#session.query('ROLLBACK')
            } catch (error) {
                throw new TransactionSystemException('Failed to finish the transaction', { cause: error })
            }
            if (tx.failed) {
                // a call inside it failed and the block carried on: it was rolled back, so the result is not a success
                throw new TransactionSystemException(PARTICIPANT_FAILED)
            }
            return result
        }
        try {
            await this.#session.query('COMMIT')
        } catch (error) {
            await this.#rollbackKeeping(error)
            throw new TransactionSystemException('Failed to finish the transaction', { cause: error })
        }
        await tx.afterCommit.run()
        return result
    }

    #close(tx: PhysicalTransaction, frame: Frame): void {
        tx.closed = true
        this.#pop(frame)
    }

    /**
     * Rolls back on the error path without masking the original error. A failure to roll back is attached to it in a
     * `suppressed` array (the counterpart of Java's `addSuppressed`).
     */
    async #rollbackKeeping(original: unknown): Promise<void> {
        try {
            await this.#session.query('ROLLBACK')
        } catch (suppressed) {
            if (typeof original === 'object' && original !== null && Object.isExtensible(original)) {
                const holder = original as { suppressed?: unknown[] }
                ;(holder.suppressed ??= []).push(suppressed)
            }
        }
    }
}
