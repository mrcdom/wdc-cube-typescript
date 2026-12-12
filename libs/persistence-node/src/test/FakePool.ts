import type { Connection, ConnectionPool, QueryResult } from '../connection/Connection.js'

/** A pool that records what each connection was asked, and can be told to fail. */
export class FakePool implements ConnectionPool {
    readonly connections: FakeConnection[] = []
    failAcquire = false
    /** SQL text (e.g. 'COMMIT') → error thrown when it runs. */
    readonly failOn = new Map<string, Error>()
    /** SQL text → command tag answered. */
    readonly answer = new Map<string, string>()

    async acquire(): Promise<Connection> {
        await Promise.resolve()
        if (this.failAcquire) throw new Error('pool exhausted')
        const connection = new FakeConnection(this, this.connections.length + 1)
        this.connections.push(connection)
        return connection
    }

    get open(): FakeConnection[] {
        return this.connections.filter((c) => c.released === undefined)
    }

    /** Every statement, tagged with the connection id: '1:BEGIN'. */
    get log(): string[] {
        return this.connections.flatMap((c) => c.log.map((s) => `${c.id}:${s}`))
    }
}

export class FakeConnection implements Connection {
    readonly log: string[] = []
    released: 'release' | 'destroy' | undefined

    constructor(
        readonly pool: FakePool,
        readonly id: number
    ) {}

    async query<R>(sql: string): Promise<QueryResult<R>> {
        await Promise.resolve()
        if (this.released) throw new Error('connection used after release')
        this.log.push(sql)
        const error = this.pool.failOn.get(sql)
        if (error) throw error
        return { rows: [], rowCount: 0, command: this.pool.answer.get(sql) ?? sql.split(' ')[0] }
    }

    release(destroy?: boolean): void {
        if (this.released) throw new Error('double release')
        this.released = destroy ? 'destroy' : 'release'
    }
}
