/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Page } from '../pagination/Page.js'
import { deepEquals } from './deepEquals.js'
import { RowCap } from './RowCap.js'

/** Largest offset a query takes — the Java `int` range the contract was written for. */
const MAX_OFFSET = 2147483647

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
     * The page `page` (from 0) of `pageSize` rows, with the total. A page whose first row lies past what an offset can
     * say — beyond any table this holds — is empty, with the real total, instead of wrapping round to another page.
     */
    fetchPage(criteria: C, page: number, pageSize: number): Promise<Page<E>>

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
    /** The default `fetchPage`: checks the page, counts, and fetches the slice (see the interface). */
    async fetchPage<E, C>(
        repository: Pick<ReadOnlyRepository<E, C, unknown>, 'count' | 'fetch'>,
        criteria: C,
        page: number,
        pageSize: number
    ): Promise<Page<E>> {
        RowCap.checkPage(page, pageSize)
        const total = await repository.count(criteria)
        const offset = page * pageSize
        const items = offset > MAX_OFFSET ? [] : await repository.fetch(criteria, offset, pageSize)
        return Page.of(items, page, pageSize, total)
    }
} as const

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
 * Base of a read-only repository: implements {@link ReadOnlyRepository.fetchPage} over `count` and `fetch`.
 */
export abstract class AbstractReadOnlyRepository<E, C, K> implements ReadOnlyRepository<E, C, K> {
    abstract count(criteria: C): Promise<number>

    abstract fetch(criteria: C, offset?: number, limit?: number): Promise<E[]>

    fetchPage(criteria: C, page: number, pageSize: number): Promise<Page<E>> {
        return ReadOnlyRepository.fetchPage(this, criteria, page, pageSize)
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
