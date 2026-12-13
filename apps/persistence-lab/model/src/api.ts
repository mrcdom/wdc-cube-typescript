/**
 * The contract between the lab's pages and its back end, which the page runs in a Web Worker.
 *
 * One operation runs everything: `run` with a chapter, a scenario and its parameters. The back end runs the scenario
 * on each backend asked for and answers what each one did — the result, the SQL statements it sent, the events of
 * its transactions — and whether the two answered the same. Requests and answers cross to the worker as JSON text.
 */

/** What the page asks the back end. */
export type LabOperation = 'info' | 'reset' | 'run'

/** A message from the page to the worker: the operation, and its body as JSON text. */
export interface LabCall {
    readonly id: number
    readonly operation: LabOperation
    readonly body: string
}

/** The worker's answer to a {@link LabCall} of the same `id`: the answer as JSON text, or why it failed. */
export type LabReply =
    | { readonly id: number; readonly ok: true; readonly body: string }
    | { readonly id: number; readonly ok: false; readonly message: string }

/** Where a scenario runs. */
export const Backend = {
    SQL: 'sql',
    MEMORY: 'memory'
} as const
export type Backend = (typeof Backend)[keyof typeof Backend]
export const BACKENDS = Object.values(Backend)

/** One statement the database received, in the order it was sent. */
export interface StatementRecord {
    sql: string
    params: unknown[]
    /** Rows returned or affected. */
    rows: number | null
    ms: number
    /** The database's error, when the statement failed. */
    error?: string
    /** The first row's first value: for a JSON query, the row exactly as the database built it. */
    firstRow?: unknown
}

/** An error as the lab shows it: the exception's class and its message. */
export interface RunError {
    type: string
    message: string
}

/** What one backend did with one scenario. */
export interface BackendRun {
    backend: Backend
    ok: boolean
    /** The scenario's answer, made JSON-safe by {@link toJsonSafe}. */
    result?: unknown
    error?: RunError
    /** SQL only: the statements, with their parameters. */
    statements: StatementRecord[]
    /** What the scenario narrated: the steps of a transaction, the rows a memory commit changed. */
    events: string[]
    ms: number
    /** Set when the scenario cannot run here, and why (PGlite, one session, cannot `requiresNew` inside a transaction). */
    skipped?: string
}

export interface RunRequest {
    chapter: string
    scenario: string
    params?: Record<string, unknown>
    /** Default: both. */
    backends?: Backend[]
}

export interface RunResponse {
    chapter: string
    scenario: string
    runs: BackendRun[]
    /** Whether the backends that ran answered the same result (or failed with the same error class). */
    parity: 'same' | 'different' | 'single'
}

/** A table of the lab, as the overview counts it on each backend. */
export interface TableInfo {
    name: string
    sql: number
    memory: number
}

export interface DatabaseInfo {
    /** `PGlite`: PostgreSQL in WebAssembly, one session, in the page's worker. */
    database: string
    version: string
    tables: TableInfo[]
}

/** A piece of the back end's own source code, shown next to what it produced. */
export interface SourceRegion {
    name: string
    file: string
    line: number
    code: string
}

/** A value as it travels to the page: dates as ISO text, bytes as `{ base64, length }`, sets as arrays. */
export function toJsonSafe(value: unknown): unknown {
    if (value === null || value === undefined) {
        return value ?? null
    }
    if (value instanceof Date) {
        return value.toISOString()
    }
    if (value instanceof Uint8Array) {
        return { base64: base64Of(value), length: value.length }
    }
    if (value instanceof Set) {
        return [...value].map(toJsonSafe)
    }
    if (Array.isArray(value)) {
        return value.map(toJsonSafe)
    }
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value as object)) {
            const item = (value as Record<string, unknown>)[key]
            if (item !== undefined) {
                out[key] = toJsonSafe(item)
            }
        }
        return out
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return String(value)
    }
    return value
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Base64 by hand: the same on Node and in a browser, with no global of either. */
function base64Of(bytes: Uint8Array): string {
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i]!
        const b = bytes[i + 1]
        const c = bytes[i + 2]
        out += ALPHABET[a >> 2]
        out += ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]
        out += b === undefined ? '=' : ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]
        out += c === undefined ? '=' : ALPHABET[c & 63]
    }
    return out
}

/**
 * The text two answers are compared by: {@link toJsonSafe}, with the keys of every object sorted. A `jsonb` column
 * does not keep the order its keys were written in — PostgreSQL stores them sorted by length — so the same document
 * read from SQL and from memory can list its keys differently and still be the same value.
 */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(sortKeys(toJsonSafe(value)))
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys)
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key])
        return out
    }
    return value
}
