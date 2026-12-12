import type { PGlite } from '@electric-sql/pglite'

import type { Connection, ConnectionPool, QueryResult } from '../connection/Connection.js'

/** PGlite is a single session: the pool hands it to one borrower at a time, the others wait in line. */
export class PglitePool implements ConnectionPool {
    #tail: Promise<void> = Promise.resolve()
    acquired = 0

    constructor(readonly db: PGlite) {}

    acquire(): Promise<Connection> {
        let free!: () => void
        const turn = new Promise<void>((resolve) => (free = resolve))
        const ready = this.#tail.then(() => {
            this.acquired++
            return new PgliteConnection(this.db, free)
        })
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
        if (destroy) {
            // a single session cannot be ended: undo whatever is pending before handing it on
            void this.db.query('ROLLBACK').then(this.free, this.free)
        } else {
            this.free()
        }
    }
}
