/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Pool, PoolClient } from 'pg'

import type { Connection, ConnectionPool, QueryResult } from '../connection/Connection.js'
import { DEFAULT_MAX_PREPARED, PreparedStatements } from './PreparedStatements.js'

export { DEFAULT_MAX_PREPARED, PreparedStatements }

/** How a {@link PgConnectionPool} runs the statements. */
export interface PgConnectionPoolOptions {
    /**
     * Named prepared statements (on by default): each session prepares a statement text once and reuses it — the
     * server parses it once, and plans it once where its generic plan wins. `{ max }` bounds how many each session
     * keeps (200 by default; the least recently used is closed). `false` sends every statement unnamed: for a pooler
     * that hands a client a different session per transaction and does not keep prepared statements — PgBouncer in
     * transaction or statement mode before 1.21, or with `max_prepared_statements = 0`.
     */
    readonly preparedStatements?: boolean | { readonly max?: number }
}

/**
 * {@link ConnectionPool} over a `pg.Pool` (the `pg` package is an optional peer dependency; only its types are used
 * here, the pool is built by the application).
 *
 * ```ts
 * import pg from 'pg'
 * import { PgConnectionPool } from 'wdc-persistence-node/pg'
 * const pool = new PgConnectionPool(new pg.Pool({ connectionString: process.env.DATABASE_URL }))
 * ```
 *
 * The statements with parameters are prepared and their plans reused, per session (see
 * {@link PgConnectionPoolOptions.preparedStatements}).
 */
export class PgConnectionPool implements ConnectionPool {
    readonly #max: number | null

    constructor(
        readonly pool: Pool,
        options: PgConnectionPoolOptions = {}
    ) {
        const prepared = options.preparedStatements ?? true
        this.#max =
            prepared === false
                ? null
                : prepared === true
                  ? DEFAULT_MAX_PREPARED
                  : (prepared.max ?? DEFAULT_MAX_PREPARED)
    }

    async acquire(): Promise<Connection> {
        const client = await this.pool.connect()
        return new PgConnection(client, this.#max === null ? null : PreparedStatements.of(client, this.#max))
    }
}

/** A `pg.PoolClient` as a {@link Connection}. */
export class PgConnection implements Connection {
    #released = false

    /** @param statements the session's prepared statements; `null` (the default) sends every statement unnamed */
    constructor(
        readonly client: PoolClient,
        readonly statements: PreparedStatements | null = null
    ) {}

    async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        const result =
            this.statements !== null && PreparedStatements.preparable(sql, params)
                ? await this.statements.query(this.client, sql, params)
                : await this.client.query(sql, params as unknown[] | undefined)
        return { rows: result.rows as R[], rowCount: result.rowCount ?? 0, command: result.command }
    }

    release(destroy?: boolean): void {
        if (this.#released) return
        this.#released = true
        // `release(true)` ends the session instead of putting it back in the pool.
        this.client.release(destroy ? true : undefined)
    }
}
