/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** Paginated result of a query. Plain data: it travels as JSON as it is. */
export interface Page<T> {
    /** Items of the current page. */
    readonly items: readonly T[]
    /** Page number (0-based). */
    readonly page: number
    /** Total number of pages. */
    readonly totalPages: number
    /** Total number of items without pagination. */
    readonly totalItems: number
}

export const Page = {
    /**
     * Builds a `Page` computing `totalPages` from `pageSize`.
     *
     * @param items - items of the page (copied)
     * @param page - page number (0-based)
     * @param pageSize - page size (must be > 0; otherwise `totalPages` is 0)
     * @param totalItems - total number of items without pagination
     */
    of<T>(items: Iterable<T>, page: number, pageSize: number, totalItems: number): Page<T> {
        const totalPages = pageSize > 0 ? Math.ceil(totalItems / pageSize) : 0
        return Object.freeze({ items: Object.freeze([...items]), page, totalPages, totalItems })
    }
} as const
