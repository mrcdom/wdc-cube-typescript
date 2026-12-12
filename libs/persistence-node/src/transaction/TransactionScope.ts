/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { AfterCommitTasks, type AfterCommitTask } from 'wdc-persistence-domain'

import type { Connection, ConnectionPool } from '../connection/Connection.js'

const CURRENT = new AsyncLocalStorage<TransactionScope | undefined>()

/**
 * Transaction frame bound to the current asynchronous flow (via `AsyncLocalStorage`, the Node counterpart of Java's
 * `ThreadLocal`), managing the transaction directly over its connection with `BEGIN`/`COMMIT`/`ROLLBACK`.
 *
 * **Reentrancy (REQUIRED propagation):** {@link TransactionScope.begin} joins the active transaction when there is
 * one — **sharing the owner's connection** (a single physical transaction) — or opens a new one and becomes the owner.
 * Only the owner commits/rolls back and releases the connection in {@link TransactionScope.close}; participants are
 * no-ops.
 *
 * **Installation:** a new owner becomes current only inside {@link TransactionScope.run}; the flow that called `run`
 * keeps whatever it had before. Participants are never installed: the owner is already current.
 *
 * **Suspension (REQUIRES_NEW / NOT_SUPPORTED):** {@link TransactionScope.runSuspended} runs a function with no current
 * transaction; the suspended one stays alive (not committed) and is current again when the function settles. A scope
 * opened inside it uses a **second connection** from the pool, independent of the suspended one.
 *
 * Used by the `TransactionServiceImpl` (CMT style) and by the repositories, which obtain the current transaction's
 * connection via {@link TransactionScope.connection} (or through a `TransactionAwareConnectionProvider`). A transaction
 * belongs to one flow: concurrent requests each see only their own.
 */
export class TransactionScope {
    readonly #connection: Connection
    readonly #owner: boolean
    /** The frame that owns the physical transaction: itself, or the one a participant joined. */
    readonly #root: TransactionScope
    /** Rollback requested ({@link setRollbackOnly}): the owner rolls back without throwing. Only the owner's counts. */
    #rollbackOnly = false
    /** Doomed by a call inside it that failed ({@link markFailed}): the owner rolls back and its caller is told. */
    #failed = false
    #closed = false
    /** Tasks for after the commit; only the owner's queue counts (participants hand them to it). */
    readonly #afterCommitTasks = new AfterCommitTasks()
    /** Whether the owner finished with a commit that succeeded. */
    #committed = false

    private constructor(connection: Connection, root: TransactionScope | undefined) {
        this.#connection = connection
        this.#owner = root === undefined
        this.#root = root ?? this
    }

    // :: REQUIRED propagation

    /** Joins the active transaction (participant sharing the owner's connection) or opens a new one (owner). */
    static async begin(pool: ConnectionPool): Promise<TransactionScope> {
        const current = TransactionScope.current()
        if (current) {
            // Participant: shares the owner's connection (and therefore transaction). No lifecycle of its own.
            return new TransactionScope(current.#connection, current.#root)
        }
        return TransactionScope.beginNew(pool)
    }

    /**
     * Unconditionally opens a new owner transaction on a connection of its own. Install it with
     * {@link TransactionScope.run}; when a transaction is already active, run inside {@link runSuspended} (REQUIRES_NEW
     * case).
     */
    static async beginNew(pool: ConnectionPool): Promise<TransactionScope> {
        const connection = await pool.acquire()
        try {
            await connection.query('BEGIN')
        } catch (e) {
            // No transaction opened: the session is ended, or a half-open one would go back to the pool.
            silentRelease(connection, true)
            throw e
        }
        return new TransactionScope(connection, undefined)
    }

    /**
     * Runs `fn` with this frame's owner as the current transaction of the flow (and of everything `fn` starts).
     */
    run<T>(fn: () => T): T {
        return CURRENT.run(this.#root, fn)
    }

    // :: Suspend / Resume (REQUIRES_NEW, NOT_SUPPORTED)

    /**
     * Runs `fn` with no current transaction. The suspended transaction stays alive (it is not committed) and is current
     * again for the caller once `fn` returns — the scoped form of Java's `suspend()`/`resume(...)` pair.
     */
    static runSuspended<T>(fn: () => T): T {
        return CURRENT.run(undefined, fn)
    }

    // :: Access / state

    /** The flow's current transaction (its owner frame), or `undefined` if there is no active transaction. */
    static current(): TransactionScope | undefined {
        const current = CURRENT.getStore()
        return current && !current.#closed ? current : undefined
    }

    /** Checks whether there is an active transaction in the current flow. */
    static isActive(): boolean {
        return TransactionScope.current() !== undefined
    }

    /**
     * Gets the current transaction's connection.
     *
     * @throws Error if the frame has already been closed
     */
    connection(): Connection {
        if (this.#closed) throw new Error('TransactionScope already closed')
        return this.#connection
    }

    /** Whether the owner's {@link close} will roll back: rollback requested, or a call inside it failed. */
    isRollbackOnly(): boolean {
        return this.#root.#rollbackOnly || this.#root.#failed
    }

    /** Marks the transaction for rollback (one-way). The commit is not executed on the owner's close. */
    setRollbackOnly(): void {
        this.#root.#rollbackOnly = true
    }

    /**
     * Dooms the transaction because a call inside it failed (one-way). Like {@link setRollbackOnly}, the owner's
     * {@link close} rolls back; unlike it, whoever opened the transaction is told (`TransactionServiceImpl` throws).
     */
    markFailed(): void {
        this.#root.#failed = true
    }

    /** Whether a call inside this physical transaction failed ({@link markFailed}). */
    isFailed(): boolean {
        return this.#root.#failed
    }

    /** Whether this frame owns the physical transaction (commits or rolls back in {@link close}). */
    ownsTransaction(): boolean {
        return this.#owner
    }

    /**
     * Schedules `task` for after the commit of this physical transaction (the owner's, also when called on a
     * participant). Whoever closes the owner runs it, through {@link takeAfterCommit}.
     *
     * @throws Error if the transaction is already closed
     */
    afterCommit(task: AfterCommitTask): void {
        if (this.#root.#closed) throw new Error('TransactionScope already closed')
        this.#root.#afterCommitTasks.add(task)
    }

    /**
     * The scheduled tasks, if the owner was closed with a commit; empty if it was rolled back, is still open, or this
     * is a participant. Drains the queue: each task is delivered only once.
     */
    takeAfterCommit(): AfterCommitTask[] {
        if (!this.#owner || !this.#closed) return []
        const tasks = this.#afterCommitTasks.drain()
        return this.#committed ? tasks : []
    }

    // :: Closing

    /**
     * Closes the frame. Participant: no-op (the connection belongs to the owner). Owner: commits (or rolls back if
     * marked or doomed) and releases the connection.
     *
     * When neither the commit nor the rollback went through, the transaction is still pending on the session: the
     * connection is destroyed instead of recycled, and the database rolls the transaction back with the session.
     */
    async close(): Promise<void> {
        if (this.#closed) return
        this.#closed = true

        // Participant: shares the owner's connection — nothing to close/finish.
        if (!this.#owner) return

        const connection = this.#connection
        let settled = false
        try {
            if (this.#rollbackOnly || this.#failed) {
                await connection.query('ROLLBACK')
            } else {
                const result = await connection.query('COMMIT')
                settled = true
                if (result.command !== undefined && result.command.toUpperCase() === 'ROLLBACK') {
                    // PostgreSQL answers COMMIT on an aborted transaction with a rollback, not an error.
                    throw new Error('The database rolled the transaction back instead of committing it')
                }
                this.#committed = true
            }
            settled = true
        } catch (e) {
            if (!settled) {
                try {
                    await connection.query('ROLLBACK')
                    settled = true
                } catch {
                    // the session is ended below
                }
            }
            throw e
        } finally {
            silentRelease(connection, !settled)
        }
    }
}

function silentRelease(connection: Connection, destroy: boolean): void {
    try {
        connection.release(destroy)
    } catch {
        // best effort
    }
}
