import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import type { QueryAmbient } from 'wdc-persistence-domain'
import type { LabRepositories, ServerInfo, TableInfo } from 'wdc-persistence-lab-model'
import {
    TransactionAwareConnectionProvider,
    TransactionServiceImpl,
    type Connection,
    type ConnectionPool,
    type QueryResult
} from 'wdc-persistence-node'
import { PgConnectionPool } from 'wdc-persistence-node/pg'
import { DataGuard, insertInto, type SqlExecutor } from 'wdc-persistence-sql'

import { createMemoryRepositories, loadMemory, memoryCounts } from './memory/store.js'
import { Recorder } from './recorder.js'
import {
    CATEGORY,
    LAB_DDL,
    LAB_DROP,
    LAB_TABLES,
    PRODUCT,
    PRODUCT_NOTE,
    PRODUCT_TAG,
    STOCK_MOVE,
    TAG
} from './schema.js'
import { generateLabData, type LabData } from './seed.js'
import { useExecutor } from './sql/queries.js'
import { createSqlRepositories } from './sql/repositories.js'

/**
 * The lab's database, and the wiring every SQL repository runs through:
 *
 * ```
 * repository → DataGuard → TransactionAwareConnectionProvider → RecordingPool → PGlite or pg
 * ```
 *
 * - `TransactionServiceImpl` (wdc-persistence-node) opens and finishes the transactions: `BEGIN`, `COMMIT` and
 *   `ROLLBACK` are plain statements on a pooled connection, and the current transaction follows the async flow.
 * - `TransactionAwareConnectionProvider` hands a repository the current transaction's connection, or borrows one
 *   from the pool for a single statement outside a transaction.
 * - `DataGuard` refuses values no column can hold, and turns the database's constraint errors into the domain's
 *   exceptions.
 * - `RecordingPool` is the lab's own: it tells the run what each connection sent.
 */

// #region pglite-pool
/**
 * A pool over PGlite. PGlite is one session, so the pool lends it to one borrower at a time and the others wait —
 * which is also why a `requiresNew` inside a transaction (a second connection while the first is held) cannot run
 * over it: it would wait forever.
 */
class PglitePool implements ConnectionPool {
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
        return { rows: result.rows, rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0) }
    }

    release(destroy?: boolean): void {
        if (this.#released) return
        this.#released = true
        if (destroy) void this.db.query('ROLLBACK').then(this.free, this.free)
        else this.free()
    }
}
// #endregion pglite-pool

/** Every connection it lends tells the current run what it sent. */
class RecordingPool implements ConnectionPool {
    #next = 1

    constructor(readonly inner: ConnectionPool) {}

    async acquire(): Promise<Connection> {
        const connection = await this.inner.acquire()
        return new RecordingConnection(connection, this.#next++)
    }
}

class RecordingConnection implements Connection {
    constructor(
        readonly inner: Connection,
        readonly number: number
    ) {}

    async query<R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
        const started = performance.now()
        try {
            const result = await this.inner.query<R>(sql, params)
            Recorder.statement(this.number, {
                sql,
                params: [...(params ?? [])],
                rows: result.rowCount ?? result.rows.length,
                ms: performance.now() - started,
                firstRow: firstValue(result.rows[0])
            })
            return result
        } catch (caught) {
            Recorder.statement(this.number, {
                sql,
                params: [...(params ?? [])],
                rows: null,
                ms: performance.now() - started,
                error: caught instanceof Error ? caught.message : String(caught)
            })
            throw caught
        }
    }

    release(destroy?: boolean): void {
        this.inner.release(destroy)
    }
}

/** The first column of a row — for the lab's JSON queries, the row's JSON text as the database built it. */
function firstValue(row: unknown): unknown {
    if (row == null || typeof row !== 'object') return undefined
    const values = Object.values(row)
    if (values.length !== 1) return row
    const value = values[0]
    return typeof value === 'string' && value.length > 4000 ? value.slice(0, 4000) + '…' : value
}

export interface LabDatabase {
    info(): Promise<ServerInfo>
    reset(): Promise<void>
    /** The repositories of one request, over SQL or over memory. */
    sql(ambient: QueryAmbient): LabRepositories
    memory(ambient: QueryAmbient): LabRepositories
    /** Statements outside the repositories (the SQL chapter): the same recorded, guarded path. */
    readonly executor: SqlExecutor
    readonly twoSessions: boolean
    close(): Promise<void>
}

/** The lab's tables live in a schema of their own on a real server, so they never meet anything else there. */
const PG_SCHEMA = 'persistence_lab'

export async function openLabDatabase(url = process.env.WDC_PG_URL): Promise<LabDatabase> {
    let raw: ConnectionPool
    let admin: (sql: string) => Promise<unknown>
    let close: () => Promise<void>
    let database: string

    if (url) {
        const setup = new pg.Client({ connectionString: url })
        await setup.connect()
        await setup.query(`CREATE SCHEMA IF NOT EXISTS ${PG_SCHEMA}`)
        await setup.end()
        const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${PG_SCHEMA}`, max: 4 })
        raw = new PgConnectionPool(pool)
        admin = (sql) => pool.query(sql)
        close = () => pool.end()
        database = 'PostgreSQL'
    } else {
        const db = new PGlite()
        await db.waitReady
        raw = new PglitePool(db)
        admin = (sql) => db.exec(sql)
        close = () => db.close()
        database = 'PGlite'
    }

    const pool = new RecordingPool(raw)
    const transactions = new TransactionServiceImpl(pool)
    const connections = new TransactionAwareConnectionProvider(pool)
    // #region executor
    const executor: SqlExecutor = DataGuard.wrap({
        async query(sql, params) {
            const result = await connections.query<Record<string, unknown>>(sql, params)
            return { rows: result.rows, rowCount: result.rowCount }
        }
    })
    // #endregion executor
    useExecutor(executor)

    const versionRows = (await admin('SELECT version() AS version')) as
        { rows: { version: string }[] } | { rows: { version: string }[] }[]
    const version = (Array.isArray(versionRows) ? versionRows[0]!.rows[0]!.version : versionRows.rows[0]!.version)
        .split(',')[0]!
        .trim()

    async function reset(): Promise<void> {
        const data = generateLabData()
        await admin(LAB_DROP)
        await admin(LAB_DDL)
        await insertSeed(executor, data)
        await admin(`
            SELECT setval('sq_category', (SELECT max(id) FROM category));
            SELECT setval('sq_tag', (SELECT max(id) FROM tag));
            SELECT setval('sq_product', (SELECT max(id) FROM product));
            SELECT setval('sq_stock_move', (SELECT max(id) FROM stock_move));
        `)
        loadMemory(data)
    }

    await reset()

    return {
        executor,
        twoSessions: url !== undefined,
        async info() {
            const memory = memoryCounts()
            const tables: TableInfo[] = []
            for (const name of LAB_TABLES) {
                const { rows } = await executor.query(`SELECT count(*) AS n FROM ${name}`, [])
                tables.push({ name, sql: Number(rows[0]!.n), memory: memory[name] ?? 0 })
            }
            return { database, version, twoSessions: url !== undefined, tables }
        },
        reset,
        sql: (ambient) => createSqlRepositories(executor, transactions, ambient),
        memory: (ambient) => createMemoryRepositories(ambient),
        close
    }
}

// #region seed-insert
/** The seed, through the typed SQL model: many rows per statement (`insertInto(t).values(items, …)`). */
async function insertSeed(executor: SqlExecutor, data: LabData): Promise<void> {
    const batches = <T>(items: readonly T[], size = 400): T[][] => {
        const out: T[][] = []
        for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
        return out
    }
    await insertInto(CATEGORY)
        .values(data.categories, (row, c) =>
            row
                .set(CATEGORY.ID, c.id)
                .set(CATEGORY.NAME, c.name)
                .set(CATEGORY.NAME_PT, c.namePt)
                .set(CATEGORY.PARENT_ID, c.parentId)
        )
        .execute(executor)
    await insertInto(TAG)
        .values(data.tags, (row, t) => row.set(TAG.ID, t.id).set(TAG.NAME, t.name))
        .execute(executor)
    for (const batch of batches(data.products, 100)) {
        await insertInto(PRODUCT)
            .values(batch, (row, p) =>
                row
                    .set(PRODUCT.ID, p.id)
                    .set(PRODUCT.SKU, p.sku)
                    .set(PRODUCT.NAME, p.name)
                    .set(PRODUCT.NAME_PT, p.namePt)
                    .set(PRODUCT.KIND, p.kind)
                    .set(PRODUCT.PRICE, p.price)
                    .set(PRODUCT.WEIGHT_KG, p.weightKg)
                    .set(PRODUCT.RATING, p.rating)
                    .set(PRODUCT.ACTIVE, p.active)
                    .set(PRODUCT.RELEASED_ON, p.releasedOn)
                    .set(PRODUCT.VALID_UNTIL, p.validUntil)
                    .set(PRODUCT.CREATED_AT, p.createdAt)
                    .set(PRODUCT.UPDATED_AT, p.updatedAt == null ? null : p.updatedAt.toISOString().slice(0, 23))
                    .set(PRODUCT.THUMBNAIL, p.thumbnail)
                    .set(PRODUCT.ATTRIBUTES, p.attributes == null ? null : JSON.stringify(p.attributes))
                    .set(PRODUCT.CATEGORY_ID, p.categoryId)
                    .set(PRODUCT.REPLACEMENT_ID, p.replacementId)
            )
            .execute(executor)
    }
    if (data.productTags.length > 0) {
        await insertInto(PRODUCT_TAG)
            .values(data.productTags, (row, pt) =>
                row.set(PRODUCT_TAG.PRODUCT_ID, pt.productId).set(PRODUCT_TAG.TAG_ID, pt.tagId)
            )
            .execute(executor)
    }
    if (data.notes.length > 0) {
        await insertInto(PRODUCT_NOTE)
            .values(data.notes, (row, n) =>
                row
                    .set(PRODUCT_NOTE.PRODUCT_ID, n.productId)
                    .set(PRODUCT_NOTE.POS, n.pos)
                    .set(PRODUCT_NOTE.TEXT, n.text)
                    .set(PRODUCT_NOTE.TEXT_PT, n.textPt)
            )
            .execute(executor)
    }
    for (const batch of batches(data.moves)) {
        await insertInto(STOCK_MOVE)
            .values(batch, (row, m) =>
                row
                    .set(STOCK_MOVE.ID, m.id)
                    .set(STOCK_MOVE.PRODUCT_ID, m.productId)
                    .set(STOCK_MOVE.QUANTITY, m.quantity)
                    .set(STOCK_MOVE.MOVED_AT, m.movedAt.toISOString().slice(0, 23))
                    .set(STOCK_MOVE.NOTE, m.note)
            )
            .execute(executor)
    }
}
// #endregion seed-insert
