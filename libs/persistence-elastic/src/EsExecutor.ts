/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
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
    readonly [field: string]: { readonly order: 'asc' | 'desc'; readonly missing?: unknown }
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
    readonly _source?: false | readonly string[]
    readonly track_total_hits?: boolean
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

/**
 * Runs the searches of the repositories — the one door to the server, as `SqlExecutor` is for SQL. It throws the
 * domain's exceptions ({@link EsErrors.translate}); a test or another engine can stand in for it.
 */
export interface EsExecutor {
    search(request: EsSearchRequest): Promise<EsSearchResponse>
    /** Opens a point in time over the index (the logical key, as in `search`), kept `keepAlive` between searches. */
    openPointInTime?(index: string, keepAlive: string): Promise<string>
    /** Closes a point in time `openPointInTime` opened. */
    closePointInTime?(id: string): Promise<void>
}

/**
 * What {@link elasticExecutor} needs of the official client: `search`, and for a `stream` the point in time, as
 * `@elastic/elasticsearch` 8.x and 9.x have them.
 */
export interface EsSearchClient {
    search(request: never): Promise<unknown>
    openPointInTime?(request: never): Promise<unknown>
    closePointInTime?(request: never): Promise<unknown>
}

/** The options of {@link elasticExecutor}. */
export interface ElasticExecutorOptions {
    /** The physical index (or alias) of a logical key — `setIndex('news')` read as `'news-v3'`; the key itself by default. */
    readonly resolveIndex?: (key: string) => string
    /** Sends `request_cache` with every search (filter-only searches are cached by the shards). */
    readonly requestCache?: boolean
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
              })
    }
}

interface ClientError {
    readonly name?: string
    readonly message?: string
    readonly meta?: {
        readonly statusCode?: number
        readonly headers?: { readonly [name: string]: unknown }
        readonly body?: { readonly error?: EsErrorBody | string }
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
     * other 400 `InvalidRequestException` with the server's reason. Anything else is returned as it came.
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
        if (status === 400) {
            if (/result window is too large/i.test(reason)) {
                return new ResultTooLargeException(reason, { cause: error })
            }
            return new InvalidRequestException(reason || (e.message ?? 'bad request'), { cause: error })
        }
        return error
    }
} as const
