/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Pool, PoolClient } from 'pg'

import type { Connection, ConnectionPool, QueryResult } from '../connection/Connection.js'

/**
 * {@link ConnectionPool} over a `pg.Pool` (the `pg` package is an optional peer dependency; only its types are used
 * here, the pool is built by the application).
 *
 * ```ts
 * import pg from 'pg'
 * import { PgConnectionPool } from 'wdc-framework-persistence/pg'
 *
 * const pool = new PgConnectionPool(new pg.Pool({ connectionString: process.env.DATABASE_URL }))
 * ```
 */
export class PgConnectionPool implements ConnectionPool {
    constructor(readonly pool: Pool) {}

    async acquire(): Promise<Connection> {
        return new PgConnection(await this.pool.connect())
    }
}

/** A `pg.PoolClient` as a {@link Connection}. */
export class PgConnection implements Connection {
    #released = false

    constructor(readonly client: PoolClient) {}

    async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        const result = await this.client.query(sql, params as unknown[] | undefined)
        return { rows: result.rows as R[], rowCount: result.rowCount ?? 0, command: result.command }
    }

    release(destroy?: boolean): void {
        if (this.#released) return
        this.#released = true
        // `release(true)` ends the session instead of putting it back in the pool.
        this.client.release(destroy ? true : undefined)
    }
}
