/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { PGlite } from '@electric-sql/pglite'
import type { Connection, ConnectionPool, QueryResult } from 'wdc-framework-persistence'

/**
 * A `wdc-framework-persistence` pool over PGlite. PGlite is a single session: the pool hands it to one borrower at a
 * time and the others wait in line — so a `requiresNew` inside a transaction (a second connection while the first is
 * held) would wait forever. Tests over it leave `requiresNew` out.
 */
export class PglitePool implements ConnectionPool {
    #tail: Promise<void> = Promise.resolve()

    constructor(readonly db: PGlite) {}

    acquire(): Promise<Connection> {
        let free!: () => void
        const turn = new Promise<void>((resolve) => (free = resolve))
        const ready = this.#tail.then(() => new PgliteConnection(this.db, free))
        this.#tail = this.#tail.then(() => turn)
        return ready
    }
}

class PgliteConnection implements Connection {
    #released = false

    constructor(
        readonly db: PGlite,
        readonly free: () => void
    ) {}

    async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        if (this.#released) throw new Error('connection used after release')
        const result = await this.db.query<R>(sql, params as unknown[] | undefined)
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length }
    }

    release(destroy?: boolean): void {
        if (this.#released) return
        this.#released = true
        if (destroy) void this.db.query('ROLLBACK').then(this.free, this.free)
        else this.free()
    }
}
