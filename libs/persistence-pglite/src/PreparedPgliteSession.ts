/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { opener, type PendingDatabase } from './opening.js'
import type { PgliteResult, PgliteSession } from './PgliteTransactionService.js'

/** A message of the server as PGlite parses it (`execProtocolStream`); only what this session reads is typed. */
export interface PgliteBackendMessage {
    readonly name: string
    /** `parameterDescription`: the types of the parameters. */
    readonly dataTypeIDs?: readonly number[]
    /** `rowDescription`: the columns; `dataRow`: the values, as text. */
    readonly fields?: readonly ({ readonly name: string; readonly dataTypeID: number } | string | null)[]
    /** `commandComplete`: the command tag (`SELECT 3`, `INSERT 0 1`). */
    readonly text?: string
    /** `readyForQuery`: the transaction status, `I` idle, `T` in a transaction, `E` aborted. */
    readonly status?: string
}

/**
 * The part of a PGlite database the prepared statements use: the extended protocol, the lock of its queries, and its
 * type conversions. `PGlite` (`@electric-sql/pglite`) has it, so this package needs neither its code nor its types.
 */
export interface PgliteProtocol {
    execProtocolStream(
        message: Uint8Array,
        options?: { readonly syncToFs?: boolean; readonly throwOnError?: boolean }
    ): Promise<readonly PgliteBackendMessage[]>
    runExclusive<T>(work: () => Promise<T>): Promise<T>
    syncToFs(): Promise<void>
    readonly serializers: Readonly<Record<number | string, ((value: never) => string) | undefined>>
    readonly parsers: Readonly<Record<number | string, ((text: string, typeId: number) => unknown) | undefined>>
    readonly waitReady?: Promise<void>
}

/**
 * Whether the session is a PGlite database of this thread: it has the protocol the prepared statements use, and runs
 * it here (`execProtocolRawSync`). A `PGliteWorker`, whose calls go to another tab, is left to the caller: wrapped in
 * a {@link PreparedPgliteSession}, it is prepared too.
 */
export function isPgliteProtocol(session: unknown): session is PgliteProtocol & PgliteSession {
    const s = session as (Partial<PgliteProtocol> & { execProtocolRawSync?: unknown }) | null
    return (
        typeof s === 'object' &&
        s !== null &&
        typeof s.execProtocolRawSync === 'function' &&
        typeof s.execProtocolStream === 'function' &&
        typeof s.runExclusive === 'function' &&
        typeof s.syncToFs === 'function' &&
        typeof s.serializers === 'object' &&
        typeof s.parsers === 'object'
    )
}

/** How many statements a database keeps prepared by default. */
export const DEFAULT_MAX_PREPARED = 200

/** Options of a {@link PreparedPgliteSession}. */
export interface PreparedPgliteOptions {
    /** How many statements stay prepared (200 by default); the least recently used is closed to make room. */
    readonly max?: number
}

/** The statements worth preparing: queries and writes. Transaction control, settings and DDL have no plan to reuse. */
const PREPARABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|VALUES|TABLE|MERGE)\b/i

// :: The extended protocol's messages (frontend), as PostgreSQL defines them

/** UTF-8 by hand, where the runtime has no `TextEncoder`; a lone surrogate becomes U+FFFD, as there. */
function utf8(text: string): Uint8Array {
    const out: number[] = []
    for (const ch of text) {
        let cp = ch.codePointAt(0)!
        if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd
        if (cp < 0x80) out.push(cp)
        else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63))
        else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
        else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
    }
    return Uint8Array.from(out)
}

/** The runtime's `TextEncoder` (browsers, workers, Node), or {@link utf8}. */
const encoder: { encode(text: string): Uint8Array } = (() => {
    const native = (globalThis as { TextEncoder?: new () => { encode(text: string): Uint8Array } }).TextEncoder
    return native !== undefined ? new native() : { encode: utf8 }
})()

/** A frontend message: its type byte, then its length (itself included) and its body. */
function message(type: string, parts: readonly Uint8Array[]): Uint8Array {
    const length = 4 + parts.reduce((n, p) => n + p.length, 0)
    const out = new Uint8Array(1 + length)
    out[0] = type.charCodeAt(0)
    new DataView(out.buffer).setInt32(1, length)
    let at = 5
    for (const part of parts) {
        out.set(part, at)
        at += part.length
    }
    return out
}

function cstring(text: string): Uint8Array {
    const bytes = encoder.encode(text)
    const out = new Uint8Array(bytes.length + 1)
    out.set(bytes)
    return out
}

function int16(value: number): Uint8Array {
    const out = new Uint8Array(2)
    new DataView(out.buffer).setInt16(0, value)
    return out
}

function int32(value: number): Uint8Array {
    const out = new Uint8Array(4)
    new DataView(out.buffer).setInt32(0, value)
    return out
}

function concat(messages: readonly Uint8Array[]): Uint8Array {
    const out = new Uint8Array(messages.reduce((n, m) => n + m.length, 0))
    let at = 0
    for (const m of messages) {
        out.set(m, at)
        at += m.length
    }
    return out
}

const SYNC = message('S', [])

/** `Parse` of a named statement (no parameter types: the server infers them), `Describe` of it, `Sync`. */
function parseAndDescribe(name: string, sql: string): Uint8Array {
    return concat([
        message('P', [cstring(name), cstring(sql), int16(0)]),
        message('D', [encoder.encode('S'), cstring(name)]),
        SYNC
    ])
}

/** `Bind` of the named statement to the unnamed portal (all values as text), `Describe`, `Execute`, `Sync`. */
function bindAndExecute(name: string, values: readonly (string | null)[]): Uint8Array {
    const params: Uint8Array[] = []
    for (const value of values) {
        if (value === null) {
            params.push(int32(-1))
        } else {
            const bytes = encoder.encode(value)
            params.push(int32(bytes.length), bytes)
        }
    }
    return concat([
        message('B', [cstring(''), cstring(name), int16(0), int16(values.length), ...params, int16(0)]),
        message('D', [encoder.encode('P'), cstring('')]),
        message('E', [cstring(''), int32(0)]),
        SYNC
    ])
}

/** `Close` of a named statement, `Sync`: no error when the database has no statement of that name. */
function close(name: string): Uint8Array {
    return concat([message('C', [encoder.encode('S'), cstring(name)]), SYNC])
}

// :: The session

interface Prepared {
    readonly name: string
    /** The types of the parameters, as the server inferred them: they choose each value's conversion to text. */
    readonly types: readonly number[]
}

/** The statements prepared on each database, whatever session prepared them: one name is never given two texts. */
const DATABASES = new WeakMap<PgliteProtocol, { readonly names: Map<string, Prepared>; next: number }>()

/** Whether, after the error, the statement of that name is no longer the one prepared (see `wdc-persistence-node`). */
function isStale(error: { readonly code?: unknown; readonly message?: unknown }): boolean {
    return (
        error.code === '26000' ||
        (error.code === '0A000' && /cached plan must not change result type/.test(String(error.message)))
    )
}

/**
 * A {@link PgliteSession} that runs its queries and writes as named prepared statements of the PGlite database: each
 * statement text is parsed and described once, then only bound and executed — one call into the database instead of
 * PGlite's five — and PostgreSQL plans it once when its generic plan wins (its own choice after five executions,
 * `plan_cache_mode = auto`). Transaction control, settings and DDL go through PGlite's own `query`.
 *
 * - At most `max` statements stay prepared; the least recently used is closed (`Close`) to make room.
 * - A statement whose result type changed under it (DDL) or that the database lost is closed and forgotten; outside a
 *   transaction it runs again, prepared anew, once. Inside one the error has aborted it.
 * - The values are converted by PGlite's serializers for the types the server inferred, and the rows by its parsers,
 *   as `query` does; the statements take PGlite's lock (`runExclusive`) and are synced to its storage afterwards.
 *
 * {@link PgliteTransactionService} uses it on its own when given the PGlite database itself; a session that wraps the
 * database (one opened lazily, say) gets it by building one over the database, or a promise or function of it.
 */
export class PreparedPgliteSession implements PgliteSession {
    readonly #source: () => Promise<PgliteProtocol>
    /** The database, once open: an opening that succeeded is kept. */
    #db: PgliteProtocol | undefined
    readonly #max: number

    /**
     * @param database the database, or one not open yet — its promise, or a function that opens it, called once on the
     *                 first statement (a failure to open is thrown to that statement, and the next one opens again)
     */
    constructor(database: PgliteProtocol | PendingDatabase<PgliteProtocol>, options: PreparedPgliteOptions = {}) {
        this.#source = opener(database)
        this.#max = Math.max(1, Math.floor(options.max ?? DEFAULT_MAX_PREPARED))
    }

    async query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgliteResult<R>> {
        const db = this.#db ?? (this.#db = await this.#source())
        if (!PREPARABLE.test(sql)) {
            return (db as unknown as PgliteSession).query<R>(sql, params)
        }
        await db.waitReady
        return db.runExclusive(async () => {
            const result = await this.#run<R>(db, sql, params ?? [], true)
            await db.syncToFs()
            return result
        })
    }

    async #run<R>(
        db: PgliteProtocol,
        sql: string,
        params: readonly unknown[],
        retry: boolean
    ): Promise<PgliteResult<R>> {
        let cache = DATABASES.get(db)
        if (cache === undefined) {
            cache = { names: new Map(), next: 0 }
            DATABASES.set(db, cache)
        }
        let prepared = cache.names.get(sql)
        if (prepared !== undefined) {
            cache.names.delete(sql)
        } else {
            while (cache.names.size >= this.#max) {
                const [oldest, evicted] = cache.names.entries().next().value as [string, Prepared]
                cache.names.delete(oldest)
                await exec(db, close(evicted.name))
            }
            const name = `wdc_${++cache.next}`
            const described = await exec(db, parseAndDescribe(name, sql))
            failed(described, sql, params)
            const types = described.find((m) => m.name === 'parameterDescription')?.dataTypeIDs ?? []
            prepared = { name, types }
        }
        cache.names.set(sql, prepared)

        const types = prepared.types
        const values = params.map((value, i) => {
            if (value == null) return null
            const serialize = db.serializers[types[i] ?? 0] as ((v: unknown) => string) | undefined
            // a type PGlite has no serializer for: its text, as PGlite's own query sends it
            // oxlint-disable-next-line typescript/no-base-to-string
            return serialize ? serialize(value) : String(value)
        })
        const messages = await exec(db, bindAndExecute(prepared.name, values))
        const error = messages.find((m) => m.name === 'error') as
            (PgliteBackendMessage & { code?: unknown; message?: unknown }) | undefined
        if (error !== undefined && isStale(error)) {
            cache.names.delete(sql)
            await exec(db, close(prepared.name))
            const status = messages.findLast((m) => m.name === 'readyForQuery')?.status
            if (retry && status === 'I') return this.#run(db, sql, params, false)
        }
        failed(messages, sql, params)
        return rowsOf<R>(db, messages)
    }
}

async function exec(db: PgliteProtocol, bytes: Uint8Array): Promise<readonly PgliteBackendMessage[]> {
    return db.execProtocolStream(bytes, { syncToFs: false, throwOnError: false })
}

/** Throws the error the messages hold, if any, with the statement it came from — as PGlite's `query` does. */
function failed(messages: readonly PgliteBackendMessage[], sql: string, params: readonly unknown[]): void {
    const error = messages.find((m) => m.name === 'error')
    if (error === undefined) return
    if (Object.isExtensible(error)) Object.assign(error, { query: sql, params })
    throw error
}

/** The rows of the messages, each value read by PGlite's parser for its type, and the rows a write touched. */
function rowsOf<R>(db: PgliteProtocol, messages: readonly PgliteBackendMessage[]): PgliteResult<R> {
    let columns: readonly { readonly name: string; readonly dataTypeID: number }[] = []
    const rows: R[] = []
    let affectedRows = 0
    for (const m of messages) {
        if (m.name === 'rowDescription') {
            columns = m.fields as readonly { readonly name: string; readonly dataTypeID: number }[]
        } else if (m.name === 'dataRow') {
            const row: Record<string, unknown> = {}
            const values = m.fields as readonly (string | null)[]
            for (let i = 0; i < columns.length; i++) {
                const value = values[i] ?? null
                const type = columns[i]!.dataTypeID
                const parse = db.parsers[type]
                row[columns[i]!.name] = value === null ? null : parse ? parse(value, type) : value
            }
            rows.push(row as R)
        } else if (m.name === 'commandComplete') {
            const words = (m.text ?? '').split(' ')
            const count = parseInt(words[words.length - 1] ?? '', 10)
            if (/^(?:INSERT|UPDATE|DELETE|COPY|MERGE)$/.test(words[0] ?? '') && !Number.isNaN(count)) {
                affectedRows += count
            }
        }
    }
    return { rows, affectedRows }
}
