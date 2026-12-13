/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { TransactionRequiredException } from 'wdc-persistence-domain'

import { TransactionScope } from '../transaction/TransactionScope.js'
import { resolvePool, type Connection, type ConnectionPoolSource, type QueryResult } from './Connection.js'

/**
 * How a repository gets its connection, aware of the {@link TransactionScope} — binds the data access to the
 * programmatic transaction control (`TransactionService`).
 *
 * - **Inside a transaction** ({@link TransactionScope.current} is defined): hands out the connection of the current
 *   scope, so that all statements of the block share the **same physical transaction**. {@link release} does not give
 *   it back — the `TransactionScope` owns it and finalizes it when the scope ends.
 * - **Outside a transaction** (e.g. a read under SUPPORTS): borrows a standalone connection from the pool (autocommit)
 *   and {@link release} returns it to the pool.
 */
export class TransactionAwareConnectionProvider {
    readonly #poolSource: ConnectionPoolSource

    constructor(pool: ConnectionPoolSource) {
        this.#poolSource = pool
    }

    /** The current transaction's connection, or a standalone one borrowed from the pool. Pair with {@link release}. */
    async acquire(): Promise<Connection> {
        const scope = TransactionScope.current()
        if (scope) return scope.connection()
        const pool = resolvePool(this.#poolSource)
        if (!pool) throw new Error('ConnectionPool not initialized for this connection provider')
        return pool.acquire()
    }

    /** Gives back a connection obtained with {@link acquire}; a no-op for the transaction's own connection. */
    release(connection: Connection): void {
        if (TransactionScope.current()?.connection() === connection) return
        connection.release()
    }

    /** Runs `fn` with a connection from {@link acquire}, releasing it afterwards. */
    async withConnection<T>(fn: (connection: Connection) => Promise<T>): Promise<T> {
        const connection = await this.acquire()
        try {
            return await fn(connection)
        } finally {
            this.release(connection)
        }
    }

    /** Runs one statement — in the current transaction, or on a standalone connection (autocommit). */
    query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        return this.withConnection((connection) => connection.query<R>(sql, params))
    }

    /**
     * The current transaction's connection, for work that must not run in autocommit (a write made of several
     * statements, a read-modify-write).
     *
     * @throws TransactionRequiredException if there is no active transaction
     */
    transactionalConnection(): Connection {
        const scope = TransactionScope.current()
        if (!scope) throw new TransactionRequiredException('An active transaction is required for this operation')
        return scope.connection()
    }

    /**
     * Runs one statement in the current transaction.
     *
     * @throws TransactionRequiredException if there is no active transaction
     */
    execute<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        try {
            return this.transactionalConnection().query<R>(sql, params)
        } catch (e) {
            return Promise.reject(e as Error)
        }
    }
}
