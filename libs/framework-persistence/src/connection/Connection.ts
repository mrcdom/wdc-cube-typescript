/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** The result of a statement: the rows it returned and how many rows it returned or affected. */
export interface QueryResult<R = Record<string, unknown>> {
    rows: R[]
    rowCount: number
    /**
     * The command tag the database answered with (`'INSERT'`, `'COMMIT'`, …), when the driver reports it. The
     * transaction service uses it to notice a `COMMIT` that PostgreSQL turned into a `ROLLBACK` (a transaction already
     * aborted by a failed statement).
     */
    command?: string
}

/**
 * A database session borrowed from a {@link ConnectionPool}. Driver-neutral and minimal: statements with bound
 * parameters, and giving the session back. Transactions are driven with plain SQL (`BEGIN`, `COMMIT`, `ROLLBACK`).
 */
export interface Connection {
    /** Runs `sql` with the parameters bound positionally (`$1`, `$2`, … in PostgreSQL). */
    query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>>

    /**
     * Gives the session back to its pool. With `destroy`, the session is ended instead of recycled — used when its
     * transaction could not be settled, so that the database rolls it back with the session (the JDBC `abort`).
     */
    release(destroy?: boolean): void
}

/** Where connections come from (a `pg.Pool` behind `wdc-framework-persistence/pg`, a test double, …). */
export interface ConnectionPool {
    acquire(): Promise<Connection>
}

/** A pool, or a lazy way to reach it (the backend may inject it after the module is built). */
export type ConnectionPoolSource = ConnectionPool | (() => ConnectionPool | null | undefined)

/** @internal Resolves a {@link ConnectionPoolSource}; `undefined` when it is not initialized yet. */
export function resolvePool(source: ConnectionPoolSource | null | undefined): ConnectionPool | undefined {
    if (source == null) return undefined
    return (typeof source === 'function' ? source() : source) ?? undefined
}
