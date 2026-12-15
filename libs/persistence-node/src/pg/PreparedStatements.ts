/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { PoolClient, QueryResult as PgQueryResult } from 'pg'

/** How many statements a session keeps prepared by default. */
export const DEFAULT_MAX_PREPARED = 200

/**
 * The statements worth preparing: queries and writes with parameters. A text without parameters goes as it is — `pg`
 * sends it by the simple protocol, where it may hold several commands — and so do transaction control, settings and
 * DDL, which have no plan to reuse.
 */
const PREPARABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|VALUES|TABLE|MERGE)\b/i

/**
 * Whether, after the error, the session's statement of that name is no longer the one prepared: its result type
 * changed under it (`cached plan must not change result type`, after DDL on a table it reads all the columns of), or
 * the session lost it (a pooler that reset the session or handed the client another one: `26000`).
 */
function isStale(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code
    return (
        code === '26000' ||
        (code === '0A000' && /cached plan must not change result type/.test(String((error as Error).message)))
    )
}

/** What `pg` records of the statements a session has parsed (`client.connection.parsedStatements`; internal). */
type Parsed = Record<string, string | undefined>

/** The client as this cache reads it: `pg`'s record of the parsed statements, and the transaction status. */
interface ClientInternals {
    readonly connection?: { readonly parsedStatements?: Parsed }
    getTransactionStatus?(): string | null
}

/**
 * Closes a prepared statement by the protocol's `Close` message, as one more query of the client (a `pg` submittable).
 * Unlike `DEALLOCATE`, it is no error for a name the session does not have, and it runs inside an aborted
 * transaction without touching it; a pooler that keeps prepared statements (PgBouncer 1.21 and later) translates it.
 */
function closeStatement(client: PoolClient, name: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const noop = () => undefined
        client.query({
            submit(connection: { close(msg: { type: 'S'; name: string }): void; sync(): void }) {
                connection.close({ type: 'S', name })
                connection.sync()
            },
            handleError: reject,
            handleReadyForQuery: () => resolve(),
            handleRowDescription: noop,
            handleDataRow: noop,
            handleCommandComplete: noop,
            handleEmptyQuery: noop,
            handlePortalSuspended: noop,
            handleCopyInResponse: noop,
            handleCopyData: noop
        } as never)
    })
}

/** The prepared statements of each session (`null`: this `pg` does not let them be tracked). */
const SESSIONS = new WeakMap<PoolClient, PreparedStatements | null>()

/**
 * The named prepared statements of one session (a `pg` client): each statement text is prepared once — `pg` sends
 * `Parse` the first time a name is used and only `Bind`/`Execute` afterwards — so the server parses and analyses it
 * once, and plans it once when its generic plan wins (PostgreSQL's own choice after five executions,
 * `plan_cache_mode = auto`).
 *
 * - At most `max` statements stay prepared: the least recently used one is closed to make room. The names are never
 *   reused (`wdc_1`, `wdc_2`, …), so a statement whose `Parse` failed leaves nothing behind.
 * - A statement whose result type changed under it, or that the session lost, is closed and forgotten; outside a
 *   transaction it runs again, prepared anew, once. Inside one the error has aborted it: the next statement after the
 *   rollback prepares it under a new name.
 *
 * The statements run one after another on the session, as the connection's statements already do.
 */
export class PreparedStatements {
    /** The name of each prepared text, from the least recently used. */
    readonly #names = new Map<string, string>()
    readonly #parsed: Parsed
    #next = 0

    private constructor(
        readonly max: number,
        parsed: Parsed
    ) {
        this.#parsed = parsed
    }

    /**
     * The statements of a client's session — one cache per session, whatever pool lends it, so two pools over one
     * `pg.Pool` never give one name to two texts; the first to ask sets its bound. `null` when this `pg` keeps its
     * parsed statements or the transaction status where this cache cannot see them: the statements then go unnamed.
     */
    static of(client: PoolClient, max: number): PreparedStatements | null {
        let statements = SESSIONS.get(client)
        if (statements === undefined) {
            const internals = client as unknown as ClientInternals
            const parsed = internals.connection?.parsedStatements
            const usable =
                typeof parsed === 'object' && parsed !== null && typeof internals.getTransactionStatus === 'function'
            statements = usable ? new PreparedStatements(Math.max(1, Math.floor(max)), parsed) : null
            SESSIONS.set(client, statements)
        }
        return statements
    }

    /** Whether the text is worth preparing (see {@link PREPARABLE}). */
    static preparable(sql: string, params: readonly unknown[] | undefined): params is readonly unknown[] {
        return params !== undefined && params.length > 0 && PREPARABLE.test(sql)
    }

    /** How many statements are prepared. */
    get size(): number {
        return this.#names.size
    }

    /** Runs the statement prepared under its name. */
    async query(client: PoolClient, sql: string, params: readonly unknown[], retry = true): Promise<PgQueryResult> {
        let name = this.#names.get(sql)
        if (name !== undefined) {
            this.#names.delete(sql)
        } else {
            while (this.#names.size >= this.max) {
                const [oldest, evicted] = this.#names.entries().next().value as [string, string]
                this.#names.delete(oldest)
                await this.#close(client, evicted)
            }
            name = `wdc_${++this.#next}`
        }
        this.#names.set(sql, name)
        try {
            return await client.query({ name, text: sql, values: params as unknown[] })
        } catch (error) {
            if (isStale(error)) {
                this.#names.delete(sql)
                await this.#close(client, name)
                const status = (client as unknown as ClientInternals).getTransactionStatus?.()
                if (retry && status === 'I') return this.query(client, sql, params, false)
            } else if (this.#parsed[name] === undefined) {
                // the Parse failed: the session has no statement of this name
                this.#names.delete(sql)
            }
            throw error
        }
    }

    async #close(client: PoolClient, name: string): Promise<void> {
        if (this.#parsed[name] === undefined) return
        await closeStatement(client, name)
        delete this.#parsed[name]
    }
}
