/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'
import { hasSlice } from '../projection/HasSlice.js'

function sizeOf(collection: unknown): number {
    if (Array.isArray(collection)) return collection.length
    if (collection instanceof Set || collection instanceof Map) return collection.size
    if (typeof collection === 'object' && collection !== null && Symbol.iterator in collection) {
        return (collection as Iterable<unknown>)[Symbol.iterator]().next().done ? 0 : 1
    }
    return 0
}

function requireInteger(name: string, value: number): void {
    if (!Number.isInteger(value)) {
        throw new InvalidRequestException(`'${name}' must be an integer`)
    }
}

/**
 * The most rows a query of a repository returns, and the slices it accepts — part of the repository's contract, the
 * same in-process and through the REST API.
 *
 * A negative `offset` or `limit` is refused, and so is a `limit` or page size above the cap. A `fetch` without a limit
 * that would bring more rows is refused too, instead of cut short: a list cut at the cap would look complete to whoever
 * shows it. The caller pages it with `limit` and `offset`, or with `fetchPage`.
 */
export const RowCap = {
    MAX_ROWS: 1000,

    /**
     * The most rows one step of a reading on the server ({@link ReadOnlyRepository.stream}) asks for — an export, which
     * never reaches a client a step at a time. A step of `fetchAfter`, which may, stays within {@link MAX_ROWS}.
     */
    MAX_BATCH: 10000,

    /**
     * Checks the slice of a `fetch`, as the client of a remote repository does before sending it.
     *
     * @throws InvalidRequestException if the offset or the limit is negative (or not an integer), or the limit is above
     *         the cap
     */
    checkSlice(offset: number, limit: number): void {
        requireInteger('offset', offset)
        requireInteger('limit', limit)
        if (offset < 0) {
            throw new InvalidRequestException("'offset' must not be negative")
        }
        if (limit < 0) {
            throw new InvalidRequestException("'limit' must not be negative")
        }
        if (limit > RowCap.MAX_ROWS) {
            throw new InvalidRequestException(`limit above the maximum of ${RowCap.MAX_ROWS} rows`)
        }
    },

    /**
     * The limit to query with: the requested one, or, when there is none (`0`), one row past the cap — which tells
     * "exactly the cap" from "more than it".
     *
     * @throws InvalidRequestException if the slice is refused ({@link RowCap.checkSlice})
     */
    queryLimit(offset: number, limit: number): number {
        RowCap.checkSlice(offset, limit)
        return limit === 0 ? RowCap.MAX_ROWS + 1 : limit
    },

    /**
     * The rows of a `fetch`, checked against the cap when the request had no limit.
     *
     * @throws InvalidRequestException if a query without limit brought more rows than the cap
     */
    fetched<E>(requestedLimit: number, rows: E[]): E[] {
        if (requestedLimit === 0 && rows.length > RowCap.MAX_ROWS) {
            throw new InvalidRequestException(`more than ${RowCap.MAX_ROWS} rows: page the query with limit and offset`)
        }
        return rows
    },

    /**
     * @throws InvalidRequestException if the page is negative, or the page size is not between 1 and the cap — a page
     *         of 0 rows would be the whole table
     */
    checkPage(page: number, pageSize: number): void {
        requireInteger('page', page)
        requireInteger('pageSize', pageSize)
        if (page < 0) {
            throw new InvalidRequestException('page must not be negative')
        }
        if (pageSize < 1 || pageSize > RowCap.MAX_ROWS) {
            throw new InvalidRequestException(`pageSize must be between 1 and ${RowCap.MAX_ROWS}`)
        }
    },

    /**
     * For a repository's check of the projections it is asked for: the collection `name` of a row may grow so that it
     * must be asked with a limit, of at most `max` rows — a slice the caller pages with its offset. A collection not
     * projected (`null`/`undefined` or empty) asks for nothing.
     *
     * @throws InvalidRequestException if the collection is projected without a limit, or with one above `max`
     */
    requireLimit(collection: Iterable<unknown> | null | undefined, name: string, max: number): void {
        if (collection == null || sizeOf(collection) === 0) {
            return
        }
        const limit = hasSlice(collection) ? collection.limit : undefined
        if (limit == null || limit < 1) {
            throw new InvalidRequestException(`the collection '${name}' must be asked with a limit (at most ${max})`)
        }
        if (limit > max) {
            throw new InvalidRequestException(`the 'limit' of the collection '${name}' must be at most ${max}`)
        }
    }
} as const
