import { PGlite } from '@electric-sql/pglite'
import type { QueryAmbient } from 'wdc-persistence-domain'
import type { LabRepositories, DatabaseInfo, TableInfo } from 'wdc-persistence-lab-model'
import { PgliteTransactionService, type PgliteResult, type PgliteSession } from 'wdc-persistence-pglite'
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
 * The lab's database — a PGlite, PostgreSQL in WebAssembly, in the page's worker — and the wiring every SQL
 * repository runs through:
 *
 * ```
 * repository → DataGuard → PgliteTransactionService.executor → RecordingSession → PGlite
 * ```
 *
 * - `PgliteTransactionService` (wdc-persistence-pglite) owns the one session: it sends `BEGIN`, `COMMIT` and
 *   `ROLLBACK`, and its executor runs each statement in the current transaction, or on its own outside one.
 * - `DataGuard` refuses values no column can hold, and turns the database's constraint errors into the domain's
 *   exceptions.
 * - `RecordingSession` is the lab's own: it tells the run what the session was sent.
 */

// #region recording-session
/** Every statement the session runs — the transaction's own included — goes to the current run's recording. */
class RecordingSession implements PgliteSession {
    constructor(readonly db: PGlite) {}

    async query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgliteResult<R>> {
        const started = performance.now()
        try {
            const result = await this.db.query<R>(sql, params)
            Recorder.statement({
                sql,
                params: [...(params ?? [])],
                rows: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
                ms: performance.now() - started,
                firstRow: firstValue(result.rows[0])
            })
            return result
        } catch (caught) {
            Recorder.statement({
                sql,
                params: [...(params ?? [])],
                rows: null,
                ms: performance.now() - started,
                error: caught instanceof Error ? caught.message : String(caught)
            })
            throw caught
        }
    }
}
// #endregion recording-session

/** The first column of a row — for the lab's JSON queries, the row's JSON text as the database built it. */
function firstValue(row: unknown): unknown {
    if (row == null || typeof row !== 'object') return undefined
    const values = Object.values(row)
    if (values.length !== 1) return row
    const value = values[0]
    return typeof value === 'string' && value.length > 4000 ? value.slice(0, 4000) + '…' : value
}

export interface LabDatabase {
    info(): Promise<DatabaseInfo>
    reset(): Promise<void>
    /** The repositories of one request, over SQL or over memory. */
    sql(ambient: QueryAmbient): LabRepositories
    memory(ambient: QueryAmbient): LabRepositories
    /** Statements outside the repositories (the SQL chapter): the same recorded, guarded path. */
    readonly executor: SqlExecutor
    close(): Promise<void>
}

/** Opens a PGlite in memory, creates the lab's tables and loads the seed into it and into the memory backend. */
export async function openLabDatabase(): Promise<LabDatabase> {
    const db = await PGlite.create()
    // #region executor
    const transactions = new PgliteTransactionService(new RecordingSession(db))
    const executor: SqlExecutor = DataGuard.wrap(transactions.executor)
    // #endregion executor
    useExecutor(executor)

    const { rows } = await db.query<{ version: string }>('SELECT version() AS version')
    const version = rows[0]!.version.split(',')[0]!.trim()

    async function reset(): Promise<void> {
        const data = generateLabData()
        await db.exec(LAB_DROP)
        await db.exec(LAB_DDL)
        await insertSeed(executor, data)
        await db.exec(`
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
        async info() {
            const memory = memoryCounts()
            const tables: TableInfo[] = []
            for (const name of LAB_TABLES) {
                const { rows } = await executor.query(`SELECT count(*) AS n FROM ${name}`, [])
                tables.push({ name, sql: Number(rows[0]!.n), memory: memory[name] ?? 0 })
            }
            return { database: 'PGlite', version, tables }
        },
        reset,
        sql: (ambient) => createSqlRepositories(executor, transactions, ambient),
        memory: (ambient) => createMemoryRepositories(ambient),
        close: () => db.close()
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
