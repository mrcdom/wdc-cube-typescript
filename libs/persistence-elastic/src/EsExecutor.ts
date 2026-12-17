/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    ConcurrentUpdateException,
    ConstraintViolationException,
    InvalidRequestException,
    OfflineException,
    ResultTooLargeException,
    TooManyRequestsException
} from 'wdc-persistence-domain'

/**
 * A clause of the Query DSL: `{ term: { uf: 'SP' } }`, `{ bool: { filter: [...] } }` — a literal, or the client's own
 * `QueryDslQueryContainer`. The library builds clauses and passes them on; it never reads one.
 */
export type EsQuery = object

/** One key of a `sort`: the field and how it orders. */
export type EsSortClause = {
    readonly [field: string]: {
        readonly order: 'asc' | 'desc'
        readonly missing?: unknown
        /** How several values of a document are read: `min`, `max`, `sum`, `avg`. */
        readonly mode?: string
        /** A field of a nested list: the list, and the condition its elements must meet to be read. */
        readonly nested?: { readonly path: string; readonly filter?: EsQuery }
    }
}

/** The part of a search request the library sends. */
export interface EsSearchRequest {
    /** The index, or the logical key the executor resolves (`resolveIndex`). */
    readonly index: string
    readonly query?: EsQuery
    readonly from?: number
    readonly size?: number
    readonly sort?: readonly EsSortClause[]
    readonly search_after?: readonly unknown[]
    /** The paths of `_source` to bring; `true` the whole of it, `false` none. */
    readonly _source?: boolean | readonly string[]
    readonly track_total_hits?: boolean
    /** Brings each hit's `_seq_no` and `_primary_term`: the version a write sends back (optimistic concurrency). */
    readonly seq_no_primary_term?: boolean
    readonly request_cache?: boolean
    /** The aggregations (the values of a semi-join). */
    readonly aggs?: { readonly [name: string]: object }
    /**
     * A point in time to read from (a `stream`): the search then reads the index as it was when the point was opened,
     * and is sent without the index (the point names it).
     */
    readonly pit?: { readonly id: string; readonly keep_alive: string }
}

/** One hit of a search response. */
export interface EsHit {
    readonly _id?: string
    readonly _source?: unknown
    readonly _seq_no?: number
    readonly _primary_term?: number
    readonly sort?: readonly unknown[]
    /** The relations read in the same search (`nested`, `has_child`, `has_parent`), by name. */
    readonly inner_hits?: {
        readonly [name: string]: {
            readonly hits: {
                readonly total?: number | { readonly value: number; readonly relation?: string }
                readonly hits: readonly EsHit[]
            }
        }
    }
}

/** The part of a search response the library reads. */
export interface EsSearchResponse {
    readonly hits: {
        readonly total?: number | { readonly value: number; readonly relation?: string }
        readonly hits: readonly EsHit[]
    }
    readonly aggregations?: { readonly [name: string]: unknown }
    /** The id of the point in time to send with the next search, when the search read from one. */
    readonly pit_id?: string
}

/** When a write is visible to the searches: `false` at the next refresh (1 s by default), `wait_for` before answering. */
export type EsRefresh = boolean | 'wait_for'

/** The version of a document a write expects (optimistic concurrency): a change since it was read refuses the write. */
export interface EsVersion {
    readonly seqNo: number
    readonly primaryTerm: number
}

/** The options every write of one document takes. */
interface EsDocWrite {
    readonly index: string
    readonly id: string
    /** The shard of the document: the parent's id, for a child of a parent-child join. */
    readonly routing?: string
    /** The version the document must still have; another one is a `ConcurrentUpdateException`. */
    readonly ifVersion?: EsVersion
    readonly refresh?: EsRefresh
}

/** A whole document written: created (`create`, refused when the id exists) or created or replaced (`index`). */
export interface EsIndexRequest extends EsDocWrite {
    readonly document: object
    readonly opType: 'create' | 'index'
}

/** Some fields of a document written (`_update` with a partial `doc`): a document that does not exist is not written. */
export interface EsUpdateRequest extends EsDocWrite {
    readonly doc: object
}

export type EsDeleteRequest = EsDocWrite

/** What a write did, and the version the document has after it. */
export interface EsWriteResult {
    /** `not_found`: no document with the id (an update or a delete); `noop`: an update that changed nothing. */
    readonly result: 'created' | 'updated' | 'deleted' | 'noop' | 'not_found'
    readonly version?: EsVersion
}

/** The documents a condition selects, deleted (`_delete_by_query`). */
export interface EsDeleteByQueryRequest {
    readonly index: string
    readonly query: EsQuery
    readonly refresh?: boolean
}

/** One operation of a `bulk`: its action line and, but for a delete, its document. */
export interface EsBulkOperation {
    readonly action: 'create' | 'index' | 'update' | 'delete'
    readonly index: string
    readonly id: string
    readonly routing?: string
    readonly ifVersion?: EsVersion
    /** The document (`create`, `index`) or the fields (`update`). */
    readonly document?: object
}

/** The result of one operation of a `bulk`, in its position: what it did, or the domain's exception for its failure. */
export interface EsBulkItem {
    readonly id: string
    readonly result?: EsWriteResult['result']
    readonly version?: EsVersion
    readonly error?: unknown
}

/** An index created from its definition. */
export interface EsCreateIndexRequest {
    readonly index: string
    readonly settings: object
    readonly mappings: object
}

/**
 * Runs the searches and the writes of the repositories — the one door to the server, as `SqlExecutor` is for SQL. It
 * throws the domain's exceptions ({@link EsErrors.translate}); a test or another engine can stand in for it. The
 * writes and the index operations are optional: an executor that only reads leaves them out.
 */
export interface EsExecutor {
    search(request: EsSearchRequest): Promise<EsSearchResponse>
    /** Opens a point in time over the index (the logical key, as in `search`), kept `keepAlive` between searches. */
    openPointInTime?(index: string, keepAlive: string): Promise<string>
    /** Closes a point in time `openPointInTime` opened. */
    closePointInTime?(id: string): Promise<void>
    /** Writes a whole document; `create` over an id that exists is a `ConstraintViolationException`. */
    index?(request: EsIndexRequest): Promise<EsWriteResult>
    /** Writes some fields of a document; `not_found` when there is none with the id. */
    update?(request: EsUpdateRequest): Promise<EsWriteResult>
    /** Deletes a document; `not_found` when there is none with the id. */
    delete?(request: EsDeleteRequest): Promise<EsWriteResult>
    /** Deletes the documents a condition selects; how many were deleted. */
    deleteByQuery?(request: EsDeleteByQueryRequest): Promise<number>
    /** Sends the operations in one request; one result per operation, in their order — a failure is its item's. */
    bulk?(operations: readonly EsBulkOperation[], refresh?: EsRefresh): Promise<EsBulkItem[]>
    /** Creates an index; `false` when it exists already (nothing is changed then). */
    createIndex?(request: EsCreateIndexRequest): Promise<boolean>
    /** The mappings of an index (its `properties`…), or `null` when there is no such index. */
    getMapping?(index: string): Promise<{ readonly [key: string]: unknown } | null>
}

/**
 * What {@link elasticExecutor} needs of the official client: `search`; for a `stream` the point in time; for the
 * writes `index`, `update`, `delete`, `deleteByQuery`, `bulk` and `indices`, as `@elastic/elasticsearch` 8.x and 9.x
 * have them.
 */
export interface EsSearchClient {
    search(request: never): Promise<unknown>
    openPointInTime?(request: never): Promise<unknown>
    closePointInTime?(request: never): Promise<unknown>
    index?(request: never): Promise<unknown>
    update?(request: never): Promise<unknown>
    delete?(request: never): Promise<unknown>
    deleteByQuery?(request: never): Promise<unknown>
    bulk?(request: never): Promise<unknown>
    readonly indices?: {
        create?(request: never): Promise<unknown>
        getMapping?(request: never): Promise<unknown>
    }
}

/** The options of {@link elasticExecutor}. */
export interface ElasticExecutorOptions {
    /** The physical index (or alias) of a logical key — `setIndex('news')` read as `'news-v3'`; the key itself by default. */
    readonly resolveIndex?: (key: string) => string
    /** Sends `request_cache` with every search (filter-only searches are cached by the shards). */
    readonly requestCache?: boolean
    /**
     * Called with each search as it is sent — the physical index, the query, the aggregations — before the server
     * answers: to log it, or to compare what a query or an aggregate builds with a search written by hand.
     */
    readonly onSearch?: (request: { readonly [key: string]: unknown }) => void
}

/**
 * The executor over the official client, `@elastic/elasticsearch` (9.x; 8.19 talks to a 9.x cluster too): it
 * resolves the index, sends the search, and translates the errors into the domain's exceptions.
 */
export function elasticExecutor(client: EsSearchClient, options: ElasticExecutorOptions = {}): EsExecutor {
    const resolve = options.resolveIndex ?? ((key: string) => key)
    const search = client.search.bind(client) as (request: object) => Promise<unknown>
    const open = client.openPointInTime?.bind(client) as ((request: object) => Promise<{ id: string }>) | undefined
    const close = client.closePointInTime?.bind(client) as ((request: object) => Promise<unknown>) | undefined
    const translated = async <T>(call: () => Promise<T>): Promise<T> => {
        try {
            return await call()
        } catch (error) {
            throw EsErrors.translate(error)
        }
    }
    const method = (name: 'index' | 'update' | 'delete' | 'deleteByQuery' | 'bulk') =>
        client[name]?.bind(client) as ((request: object) => Promise<unknown>) | undefined
    const indices = client.indices
    const write = writes(resolve, {
        index: method('index'),
        update: method('update'),
        delete: method('delete'),
        deleteByQuery: method('deleteByQuery'),
        bulk: method('bulk'),
        create: indices?.create?.bind(indices) as ((request: object) => Promise<unknown>) | undefined,
        getMapping: indices?.getMapping?.bind(indices) as ((request: object) => Promise<unknown>) | undefined
    })
    return {
        search(request) {
            // a search over a point in time names no index, and the shards do not cache it
            const { index, pit, ...rest } = request
            const sent =
                pit === undefined
                    ? {
                          ...rest,
                          index: resolve(index),
                          ...(options.requestCache === undefined ? {} : { request_cache: options.requestCache })
                      }
                    : { ...rest, pit }
            options.onSearch?.(sent)
            return translated(async () => (await search(sent)) as EsSearchResponse)
        },
        ...(open === undefined || close === undefined
            ? {}
            : {
                  openPointInTime: (index: string, keepAlive: string) =>
                      translated(async () => (await open({ index: resolve(index), keep_alive: keepAlive })).id),
                  closePointInTime: (id: string) =>
                      translated(async () => {
                          await close({ id })
                      })
              }),
        ...write
    }
}

type Call = ((request: object) => Promise<unknown>) | undefined

interface WriteResponse {
    readonly result?: string
    readonly _seq_no?: number
    readonly _primary_term?: number
}

function versionOf(response: WriteResponse): EsVersion | undefined {
    return response._seq_no === undefined || response._primary_term === undefined
        ? undefined
        : { seqNo: response._seq_no, primaryTerm: response._primary_term }
}

function writeResult(response: unknown): EsWriteResult {
    const r = (response ?? {}) as WriteResponse
    const version = versionOf(r)
    return { result: (r.result ?? 'updated') as EsWriteResult['result'], ...(version === undefined ? {} : { version }) }
}

function concurrency(request: { readonly ifVersion?: EsVersion }): object {
    const v = request.ifVersion
    return v === undefined ? {} : { if_seq_no: v.seqNo, if_primary_term: v.primaryTerm }
}

function routingOf(request: { readonly routing?: string }): object {
    return request.routing === undefined ? {} : { routing: request.routing }
}

function refreshOf(refresh: EsRefresh | undefined): object {
    return refresh === undefined ? {} : { refresh }
}

/** A 404 of a write: no document with the id (the index itself missing stays an error). */
function notFound(error: unknown): boolean {
    const e = (error ?? {}) as ClientError
    if (e.meta?.statusCode !== 404) return false
    const body = e.meta.body as { result?: string; error?: EsErrorBody | string } | undefined
    if (body?.result === 'not_found') return true
    const type = typeof body?.error === 'object' ? body.error.type : undefined
    return type === 'document_missing_exception'
}

/** The writes of {@link elasticExecutor}, each present when the client has its method. */
function writes(
    resolve: (key: string) => string,
    calls: {
        index: Call
        update: Call
        delete: Call
        deleteByQuery: Call
        bulk: Call
        create: Call
        getMapping: Call
    }
): Partial<EsExecutor> {
    const out: { -readonly [K in keyof EsExecutor]?: EsExecutor[K] } = {}
    const { index, update, delete: del, deleteByQuery, bulk, create, getMapping } = calls
    const attempt = async (call: () => Promise<unknown>): Promise<EsWriteResult> => {
        try {
            return writeResult(await call())
        } catch (error) {
            if (notFound(error)) return { result: 'not_found' }
            throw EsErrors.translate(error)
        }
    }
    if (index !== undefined) {
        out.index = (r) =>
            attempt(() =>
                index({
                    index: resolve(r.index),
                    id: r.id,
                    document: r.document,
                    op_type: r.opType,
                    ...routingOf(r),
                    ...concurrency(r),
                    ...refreshOf(r.refresh)
                })
            )
    }
    if (update !== undefined) {
        out.update = (r) =>
            attempt(() =>
                update({
                    index: resolve(r.index),
                    id: r.id,
                    doc: r.doc,
                    ...routingOf(r),
                    ...concurrency(r),
                    ...refreshOf(r.refresh)
                })
            )
    }
    if (del !== undefined) {
        out.delete = (r) =>
            attempt(() =>
                del({ index: resolve(r.index), id: r.id, ...routingOf(r), ...concurrency(r), ...refreshOf(r.refresh) })
            )
    }
    if (deleteByQuery !== undefined) {
        out.deleteByQuery = async (r) => {
            try {
                const response = (await deleteByQuery({
                    index: resolve(r.index),
                    query: r.query,
                    ...refreshOf(r.refresh)
                })) as { deleted?: number; failures?: readonly unknown[]; version_conflicts?: number }
                if ((response.failures?.length ?? 0) > 0 || (response.version_conflicts ?? 0) > 0) {
                    // aborted part of the way: what was deleted stays deleted, and the caller is told
                    throw new ConcurrentUpdateException(
                        `the delete stopped after ${response.deleted ?? 0} documents: some changed meanwhile or failed`
                    )
                }
                return response.deleted ?? 0
            } catch (error) {
                throw EsErrors.translate(error)
            }
        }
    }
    if (bulk !== undefined) {
        out.bulk = async (operations, refresh) => {
            const body: object[] = []
            for (const op of operations) {
                body.push({
                    [op.action]: { _index: resolve(op.index), _id: op.id, ...routingOf(op), ...concurrency(op) }
                })
                if (op.action === 'update') body.push({ doc: op.document })
                else if (op.action !== 'delete') body.push(op.document ?? {})
            }
            let response: { items?: readonly { readonly [action: string]: BulkResponseItem }[] }
            try {
                response = (await bulk({ operations: body, ...refreshOf(refresh) })) as typeof response
            } catch (error) {
                throw EsErrors.translate(error)
            }
            const items = response.items ?? []
            return operations.map((op, i): EsBulkItem => {
                const item = items[i]?.[op.action]
                if (item === undefined) return { id: op.id, error: new Error('the bulk answered no item for it') }
                if (
                    item.status === 404 &&
                    (item.result === 'not_found' || item.error?.type === 'document_missing_exception')
                ) {
                    return { id: op.id, result: 'not_found' }
                }
                if (item.error !== undefined) {
                    return {
                        id: op.id,
                        error: EsErrors.translate({ meta: { statusCode: item.status, body: { error: item.error } } })
                    }
                }
                const version = versionOf(item)
                return {
                    id: op.id,
                    result: (item.result ?? 'updated') as EsWriteResult['result'],
                    ...(version === undefined ? {} : { version })
                }
            })
        }
    }
    if (create !== undefined) {
        out.createIndex = async (r) => {
            try {
                await create({ index: resolve(r.index), settings: r.settings, mappings: r.mappings })
                return true
            } catch (error) {
                const e = (error ?? {}) as ClientError
                const type = typeof e.meta?.body?.error === 'object' ? e.meta.body.error.type : undefined
                if (type === 'resource_already_exists_exception') return false
                throw EsErrors.translate(error)
            }
        }
    }
    if (getMapping !== undefined) {
        out.getMapping = async (key) => {
            try {
                const response = (await getMapping({ index: resolve(key) })) as {
                    [physical: string]: { mappings?: { [key: string]: unknown } }
                }
                // keyed by the physical index, which an alias hides
                return Object.values(response)[0]?.mappings ?? {}
            } catch (error) {
                const e = (error ?? {}) as ClientError
                if (e.meta?.statusCode === 404) return null
                throw EsErrors.translate(error)
            }
        }
    }
    return out
}

interface BulkResponseItem extends WriteResponse {
    readonly status?: number
    readonly error?: EsErrorBody
}

interface ClientError {
    readonly name?: string
    readonly message?: string
    readonly meta?: {
        readonly statusCode?: number
        readonly headers?: { readonly [name: string]: unknown }
        readonly body?: { readonly error?: EsErrorBody | string; readonly result?: string }
    }
}

interface EsErrorBody {
    readonly type?: string
    readonly reason?: string
    readonly root_cause?: readonly { readonly type?: string; readonly reason?: string }[]
    readonly caused_by?: { readonly type?: string; readonly reason?: string }
}

const OFFLINE = new Set(['ConnectionError', 'TimeoutError', 'NoLivingConnectionsError'])

function reasonOf(error: EsErrorBody | string | undefined): string {
    if (error === undefined) return ''
    if (typeof error === 'string') return error
    return error.root_cause?.[0]?.reason ?? error.caused_by?.reason ?? error.reason ?? error.type ?? ''
}

/** How the errors of Elasticsearch become the domain's exceptions. */
export const EsErrors = {
    /**
     * The domain's exception for an error of the client: the server out of reach is `OfflineException`; 429 (a full
     * queue, a breaker) `TooManyRequestsException`; a window past `max_result_window` `ResultTooLargeException`; any
     * other 400 `InvalidRequestException` with the server's reason; a 409 `ConstraintViolationException` when a
     * document with the id exists already (a create), `ConcurrentUpdateException` when the document changed since
     * the version the write sent. Anything else is returned as it came.
     */
    translate(error: unknown): unknown {
        const e = (error ?? {}) as ClientError
        if (e.name !== undefined && OFFLINE.has(e.name)) {
            return new OfflineException(error)
        }
        const status = e.meta?.statusCode
        const reason = reasonOf(e.meta?.body?.error)
        if (status === 429) {
            const retry = Number(e.meta?.headers?.['retry-after'])
            return new TooManyRequestsException(
                reason || 'Elasticsearch is busy',
                Number.isFinite(retry) ? retry : null
            )
        }
        if (status === 409) {
            if (/document already exists/i.test(reason)) {
                return new ConstraintViolationException('a document with this id exists already', { cause: error })
            }
            return new ConcurrentUpdateException(reason || 'the document changed since it was read', { cause: error })
        }
        if (status === 400) {
            if (/result window is too large/i.test(reason)) {
                return new ResultTooLargeException(reason, { cause: error })
            }
            return new InvalidRequestException(reason || (e.message ?? 'bad request'), { cause: error })
        }
        return error
    }
} as const
