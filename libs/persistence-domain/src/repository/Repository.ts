/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException, ResultTooLargeException } from '../exception/BusinessException.js'
import { Cursor, type Slice } from '../pagination/Cursor.js'
import { Page, type Counted } from '../pagination/Page.js'
import { deepEquals } from './deepEquals.js'
import { RowCap } from './RowCap.js'

/** Largest offset a query takes — the Java `int` range the contract was written for. */
const MAX_OFFSET = 2147483647

/** The signature of the cursors of the default `fetchAfter`, which carry an offset. */
const OFFSET_CURSOR = 'offset'

/** How many rows a step of `stream` asks for by default. */
const STREAM_BATCH = 500

/**
 * How to read the rows of a criteria: {@link ReadOnlyRepository.stream}. One of `max` (every row, refused past it) or
 * `first` (the first rows of the order, by choice).
 */
export type StreamOptions =
    | {
          /** Every row: more than these match, `ResultTooLargeException` before any row. */
          readonly max: number
          readonly first?: undefined
          /** How many rows each step asks for (1 to `RowCap.MAX_BATCH`); 500 by default. */
          readonly batch?: number
      }
    | {
          /**
           * Only the first rows of the order, these many at most: the reading stops there — the caller asked for no
           * more (an export of the first N), so nothing is cut in silence. No count is made.
           */
          readonly first: number
          readonly max?: undefined
          /** How many rows each step asks for (1 to `RowCap.MAX_BATCH`); 500 by default. */
          readonly batch?: number
      }

/** The options of a `stream`, checked: {@link ReadOnlyRepository.checkStream}. */
export interface CheckedStream {
    readonly batch: number
    /** `max` or `first`. */
    readonly rows: number
    /** `true` for `max`: more rows than `rows` are refused. `false` for `first`: the reading stops at `rows`. */
    readonly refuse: boolean
}

/**
 * Contract of a repository that only reads: count, fetch, fetch a page and fetch by key.
 *
 * An entity that the application only reads (a report, a view of the database, a dashboard) implements this one and
 * has no writes to refuse. {@link Repository} extends it with the writes. Every data access is asynchronous.
 * {@link AbstractReadOnlyRepository} implements the methods that have a default.
 *
 * @typeParam E - entity type
 * @typeParam C - search criteria type
 * @typeParam K - primary key type
 */
export interface ReadOnlyRepository<E, C, K> {
    count(criteria: C): Promise<number>

    /**
     * Fetches the rows that match. `offset` defaults to 0; `limit` defaults to 0, which means no limit (subject to
     * {@link RowCap}). The Java overloads `fetch(criteria)` and `fetch(criteria, limit)` are `fetch(criteria)` and
     * `fetch(criteria, 0, limit)`.
     */
    fetch(criteria: C, offset?: number, limit?: number): Promise<E[]>

    /**
     * The rows of a slice, as {@link fetch} answers them, and how many rows match in all, as {@link count} does — in
     * one go. The default asks `count` and then `fetch`; an implementation that can ask both at once (one statement on
     * SQL) overrides it, and {@link fetchPage} follows.
     *
     * The two numbers come from the same reading: on SQL, one statement sees one snapshot, so the total agrees with
     * the rows even outside a transaction.
     */
    fetchAndCount(criteria: C, offset?: number, limit?: number): Promise<Counted<E>>

    /**
     * The page `page` (from 0) of `pageSize` rows, with the total. A page whose first row lies past what an offset can
     * say — beyond any table this holds — is empty, with the real total, instead of wrapping round to another page.
     */
    fetchPage(criteria: C, page: number, pageSize: number): Promise<Page<E>>

    /**
     * The `limit` rows (1 to {@link RowCap.MAX_ROWS}) that come after `cursor` in the criteria's order, and the cursor
     * of the next ones; `null` starts at the first row. Pass back the `next` of the answer, with the same criteria, to
     * continue; with `next` `null`, no row is left.
     *
     * The default carries an offset: a row inserted or deleted before the cursor moves the rows after it. A backend
     * that can (SQL, Elasticsearch) carries the values of the last row instead — the next step starts after that row
     * whatever changed before it, and costs the same at any depth.
     *
     * @throws InvalidRequestException if the cursor is not one this repository wrote for this order
     */
    fetchAfter(criteria: C, cursor: string | null, limit: number): Promise<Slice<E>>

    /**
     * The rows of the criteria, in its order, a step at a time — for an export, on the server. With `max`, every row:
     * when more match, it throws `ResultTooLargeException` before the first row, instead of cutting the reading. With
     * `first`, the first rows of the order only. A step asks for `batch` rows, up to {@link RowCap.MAX_BATCH}.
     *
     * The default reads by `fetchAfter`, whose step stays within {@link RowCap.MAX_ROWS}: a larger `batch` is read in
     * steps of that size. A backend that reads larger steps (Elasticsearch, over a point in time) overrides it. Leaving
     * the loop early (`break`) ends the reading and frees what it held.
     */
    stream(criteria: C, options: StreamOptions): AsyncIterable<E>

    /**
     * Fetches by key — typically by building the `XxxCriteria` with equality on the key and delegating to `fetch`.
     *
     * @param projection - `null`/`undefined` projects {@link ReadOnlyRepository.newProjection}.
     * @returns the entity, or `null` if there is no row with that key.
     */
    fetchById(id: K, projection?: E | null): Promise<E | null>

    newProjection(): E
}

/**
 * Contract of a repository that reads and writes: the reads of {@link ReadOnlyRepository}, plus insert, update and
 * delete. {@link AbstractRepository} implements the methods that have a default.
 *
 * @typeParam E - entity type
 * @typeParam C - search criteria type
 * @typeParam K - primary key type
 */
export interface Repository<E, C, K> extends ReadOnlyRepository<E, C, K> {
    insert(bean: E): Promise<boolean>

    /**
     * Updates an entity.
     *
     * @param newBean - new values
     * @param oldBean - the values as they were read: only the fields that differ from them are written (may be absent)
     * @param projection - tells which fields to consider — fields that are set (not `null`/`undefined`) in the
     *        projection are updated, and a `null` in `newBean` then clears the column. With neither a projection nor
     *        `oldBean`, only the fields of `newBean` with a value are written: clearing a column takes marking it in a
     *        projection
     */
    update(newBean: E, oldBean?: E | null, projection?: E | null): Promise<boolean>

    /** Inserts if `oldBean` is `null`/`undefined`; updates otherwise. */
    insertOrUpdate(newBean: E, oldBean?: E | null): Promise<boolean>

    delete(criteria: C): Promise<number>
}

/** The defaults of {@link ReadOnlyRepository}, for implementations that are not subclasses. */
export const ReadOnlyRepository = {
    /** The default `fetchAndCount`: `count`, then `fetch` — two questions (see the interface). */
    async fetchAndCount<E, C>(
        repository: Pick<ReadOnlyRepository<E, C, unknown>, 'count' | 'fetch'>,
        criteria: C,
        offset = 0,
        limit = 0
    ): Promise<Counted<E>> {
        const totalItems = await repository.count(criteria)
        const items = await repository.fetch(criteria, offset, limit)
        return { items, totalItems }
    },

    /**
     * The default `fetchPage`: checks the page, then asks the slice and the total with `fetchAndCount` when the
     * repository has it — `count` and `fetch` otherwise (see the interface).
     */
    async fetchPage<E, C>(
        repository: Pick<ReadOnlyRepository<E, C, unknown>, 'count' | 'fetch'> &
            Partial<Pick<ReadOnlyRepository<E, C, unknown>, 'fetchAndCount'>>,
        criteria: C,
        page: number,
        pageSize: number
    ): Promise<Page<E>> {
        RowCap.checkPage(page, pageSize)
        const offset = page * pageSize
        if (offset > MAX_OFFSET) {
            return Page.of([], page, pageSize, await repository.count(criteria))
        }
        const { items, totalItems } = repository.fetchAndCount
            ? await repository.fetchAndCount(criteria, offset, pageSize)
            : await ReadOnlyRepository.fetchAndCount(repository, criteria, offset, pageSize)
        return Page.of(items, page, pageSize, totalItems)
    },

    /** The default `fetchAfter`: a cursor that carries the offset of the next row (see the interface). */
    async fetchAfter<E, C>(
        repository: Pick<ReadOnlyRepository<E, C, unknown>, 'fetch'>,
        criteria: C,
        cursor: string | null,
        limit: number
    ): Promise<Slice<E>> {
        checkStep(limit)
        const offset = cursor === null ? 0 : offsetOf(cursor)
        const items = await repository.fetch(criteria, offset, limit)
        const next = items.length < limit ? null : Cursor.encode(OFFSET_CURSOR, [offset + items.length])
        return { items, next }
    },

    /**
     * The options of a `stream` checked, with the default `batch`: one of `max` and `first`, each a positive integer,
     * and a batch of 1 to {@link RowCap.MAX_BATCH}.
     *
     * @throws InvalidRequestException otherwise
     */
    checkStream(options: StreamOptions): CheckedStream {
        const batch = options.batch ?? STREAM_BATCH
        if (!Number.isInteger(batch) || batch < 1 || batch > RowCap.MAX_BATCH) {
            throw new InvalidRequestException(
                `a step of a stream takes 1 to ${RowCap.MAX_BATCH} rows, not ${String(batch)}`
            )
        }
        const { max, first } = options
        if ((max === undefined) === (first === undefined)) {
            throw new InvalidRequestException("a stream takes one of 'max' and 'first'")
        }
        const bound = max ?? first
        if (!Number.isInteger(bound) || bound < 1) {
            throw new InvalidRequestException(
                `'${max === undefined ? 'first' : 'max'}' must be a positive integer, not ${String(bound)}`
            )
        }
        return { batch, rows: bound, refuse: max !== undefined }
    },

    /**
     * The default `stream`: with `max`, `count` against it first; then `fetchAfter` step by step, in steps of at most
     * `largestStep` rows — {@link RowCap.MAX_ROWS} by default, the most a `fetchAfter` takes (see the interface). A
     * backend whose own cursor reads larger steps on the server passes up to {@link RowCap.MAX_BATCH}, with a
     * `fetchAfter` that takes them.
     */
    async *stream<E, C>(
        repository: Pick<ReadOnlyRepository<E, C, unknown>, 'count' | 'fetchAfter'>,
        criteria: C,
        options: StreamOptions,
        largestStep: number = RowCap.MAX_ROWS
    ): AsyncGenerator<E, void, undefined> {
        const { batch, rows, refuse } = ReadOnlyRepository.checkStream(options)
        const step = Math.min(batch, largestStep)
        if (refuse) {
            const total = await repository.count(criteria)
            if (total > rows) {
                throw new ResultTooLargeException(`${total} rows match, more than the ${rows} the reading may bring`)
            }
        }
        // `max` reads one row past it, so that rows written since the count are still not cut in silence
        const until = refuse ? rows + 1 : rows
        let cursor: string | null = null
        let read = 0
        do {
            const slice: Slice<E> = await repository.fetchAfter(criteria, cursor, Math.min(step, until - read))
            for (const item of slice.items) {
                if (++read > rows) {
                    throw new ResultTooLargeException(`more than the ${rows} rows the reading may bring`)
                }
                yield item
            }
            cursor = read < until ? slice.next : null
        } while (cursor !== null)
    }
} as const

function checkStep(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > RowCap.MAX_ROWS) {
        throw new InvalidRequestException(`a step of a cursor takes 1 to ${RowCap.MAX_ROWS} rows, not ${String(limit)}`)
    }
}

function offsetOf(cursor: string): number {
    const [offset] = Cursor.decode(cursor, OFFSET_CURSOR, 1)
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
        throw new InvalidRequestException('the cursor is not one this backend wrote')
    }
    return offset
}

/** The defaults and helpers of {@link Repository}. */
export const Repository = {
    /**
     * Checks whether a field must be included in the UPDATE. Returns `true` when the projection marks the field (not
     * `null`/`undefined`) AND the value changed relative to `oldBean` — compared by content, an image's bytes and a
     * date's instant included.
     *
     * @param newBean - entity with the new values
     * @param oldBean - entity with the old values (may be `null`/`undefined`)
     * @param projection - projection marking the fields to update
     * @param getter - extracts the value of the field of interest
     */
    changed<E, V>(newBean: E, oldBean: E | null | undefined, projection: E, getter: (bean: E) => V): boolean {
        return getter(projection) != null && (oldBean == null || !deepEquals(getter(newBean), getter(oldBean)))
    },

    /** The default `insertOrUpdate`: inserts if `oldBean` is `null`/`undefined`; updates otherwise. */
    insertOrUpdate<E>(
        repository: Pick<Repository<E, unknown, unknown>, 'insert' | 'update'>,
        newBean: E,
        oldBean?: E | null
    ): Promise<boolean> {
        return oldBean == null ? repository.insert(newBean) : repository.update(newBean, oldBean)
    }
} as const

/**
 * Base of a read-only repository: implements {@link ReadOnlyRepository.fetchAndCount} over `count` and `fetch`,
 * {@link ReadOnlyRepository.fetchPage} over `fetchAndCount` — overriding the first is enough for both — and
 * {@link ReadOnlyRepository.fetchAfter} over `fetch`, with {@link ReadOnlyRepository.stream} over it.
 */
export abstract class AbstractReadOnlyRepository<E, C, K> implements ReadOnlyRepository<E, C, K> {
    abstract count(criteria: C): Promise<number>

    abstract fetch(criteria: C, offset?: number, limit?: number): Promise<E[]>

    fetchAndCount(criteria: C, offset?: number, limit?: number): Promise<Counted<E>> {
        return ReadOnlyRepository.fetchAndCount(this, criteria, offset, limit)
    }

    fetchPage(criteria: C, page: number, pageSize: number): Promise<Page<E>> {
        return ReadOnlyRepository.fetchPage(this, criteria, page, pageSize)
    }

    fetchAfter(criteria: C, cursor: string | null, limit: number): Promise<Slice<E>> {
        return ReadOnlyRepository.fetchAfter(this, criteria, cursor, limit)
    }

    stream(criteria: C, options: StreamOptions): AsyncIterable<E> {
        return ReadOnlyRepository.stream(this, criteria, options)
    }

    abstract fetchById(id: K, projection?: E | null): Promise<E | null>

    abstract newProjection(): E
}

/** Base of a repository: the read defaults plus {@link Repository.insertOrUpdate}. */
export abstract class AbstractRepository<E, C, K>
    extends AbstractReadOnlyRepository<E, C, K>
    implements Repository<E, C, K>
{
    /** See {@link Repository.changed}. */
    static changed<E, V>(newBean: E, oldBean: E | null | undefined, projection: E, getter: (bean: E) => V): boolean {
        return Repository.changed(newBean, oldBean, projection, getter)
    }

    abstract insert(bean: E): Promise<boolean>

    abstract update(newBean: E, oldBean?: E | null, projection?: E | null): Promise<boolean>

    insertOrUpdate(newBean: E, oldBean?: E | null): Promise<boolean> {
        return Repository.insertOrUpdate(this, newBean, oldBean)
    }

    abstract delete(criteria: C): Promise<number>
}
