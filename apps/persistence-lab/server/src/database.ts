import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@elastic/elasticsearch'
import pg from 'pg'
import { elasticExecutor } from 'wdc-persistence-elastic'
import {
    Recorder,
    createLabDatabase,
    recordingExecutor,
    useSources,
    type LabDatabase
} from 'wdc-persistence-lab-backend'
import { TransactionAwareConnectionProvider, TransactionServiceImpl } from 'wdc-persistence-node'
import type { Connection, ConnectionPool, QueryResult } from 'wdc-persistence-node'
import { PgConnectionPool } from 'wdc-persistence-node/pg'
import { DataGuard, type SqlExecutor } from 'wdc-persistence-sql'

/**
 * The lab's database in the Docker mode: PostgreSQL through a pool (`wdc-persistence-node`), so every propagation
 * works — `requiresNew` borrows a second session — and Elasticsearch through the official client. The scenarios, the
 * repositories and the seed are the page's own (`wdc-persistence-lab-backend`).
 */

/** Where the servers of `docker-compose.yml` listen; `LAB_PG_URL` and `LAB_ES_URL` override them. */
export const DEFAULT_PG_URL = 'postgres://postgres:lab@localhost:55433/postgres'
export const DEFAULT_ES_URL = 'http://localhost:59201'

// #region recording-pool
/** Every statement a session of the pool runs — the transactions' own included — goes to the run's recording. */
class RecordingPool implements ConnectionPool {
    constructor(readonly inner: ConnectionPool) {}

    async acquire(): Promise<Connection> {
        const connection = await this.inner.acquire()
        return {
            async query<R = Record<string, unknown>>(
                sql: string,
                params?: readonly unknown[]
            ): Promise<QueryResult<R>> {
                const started = performance.now()
                try {
                    const result = await connection.query<R>(sql, params)
                    Recorder.statement({
                        sql,
                        params: [...(params ?? [])],
                        rows: result.rows.length > 0 ? result.rows.length : result.rowCount,
                        ms: performance.now() - started,
                        firstRow: result.rows.length > 0 ? Object.values(result.rows[0] as object)[0] : undefined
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
            },
            release: (destroy?: boolean) => connection.release(destroy)
        }
    }
}
// #endregion recording-pool

export async function openServerDatabase(
    env: { readonly pgUrl?: string; readonly esUrl?: string } = {}
): Promise<LabDatabase> {
    const pgPool = new pg.Pool({ connectionString: env.pgUrl ?? DEFAULT_PG_URL, max: 4 })
    // #region node-executor
    const pool = new RecordingPool(new PgConnectionPool(pgPool))
    const transactions = new TransactionServiceImpl(pool)
    const executor: SqlExecutor = DataGuard.wrap(new TransactionAwareConnectionProvider(pool))
    // #endregion node-executor

    // #region elastic-executor
    const client = new Client({ node: env.esUrl ?? DEFAULT_ES_URL })
    const search = recordingExecutor(elasticExecutor(client))
    // #endregion elastic-executor

    const { rows } = await pgPool.query<{ version: string }>('SELECT version() AS version')
    const info = (await client.info()) as { version: { number: string } }
    return createLabDatabase({
        database: 'PostgreSQL',
        version: rows[0]!.version
            .split(' on ')[0]!
            .replace(/^PostgreSQL /, '')
            .trim(),
        sessions: 'many',
        executor,
        transactions,
        exec: async (script) => {
            await pgPool.query(script)
        },
        search: { engine: 'Elasticsearch', version: info.version.number, executor: search },
        close: async () => {
            await client.close()
            await pgPool.end()
        }
    })
}

/** The back end shows its own source: on Node, read from the files of `backend/src` and of this package. */
export function useSourcesFromDisk(): void {
    const here = fileURLToPath(new URL('.', import.meta.url))
    const roots = [join(here, '../../backend/src'), join(here, '../src')]
    const files: Record<string, string> = {}
    for (const root of roots) {
        for (const entry of readdirSync(root, { recursive: true }) as string[]) {
            if (!entry.endsWith('.ts')) continue
            const name = root.includes('backend') ? `backend/src/${entry}` : `server/src/${entry}`
            files[name] = readFileSync(join(root, entry), 'utf8')
        }
    }
    useSources(files)
}
