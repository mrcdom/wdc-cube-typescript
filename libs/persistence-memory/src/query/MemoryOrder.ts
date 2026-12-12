/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { compareValues } from '../util/values.js'

/**
 * One key of an ordering — the in-memory counterpart of a SQL `SortField`: a column, its direction and where its
 * nulls go.
 */
export interface SortKey<Row> {
    readonly get: (row: Readonly<Row>) => unknown
    readonly descending: boolean
    /**
     * Where `null`s go. Defaults to PostgreSQL's: a null is larger than any value — last when ascending, first when
     * descending.
     */
    readonly nulls: 'first' | 'last'
}

/** Compares two rows. */
export type RowComparator<Row> = (a: Readonly<Row>, b: Readonly<Row>) => number

/** Builds orderings. */
export const MemoryOrder = {
    /** Ascending by `get`; nulls last unless said otherwise. */
    asc<Row>(get: (row: Readonly<Row>) => unknown, nulls: 'first' | 'last' = 'last'): SortKey<Row> {
        return { get, descending: false, nulls }
    },

    /** Descending by `get`; nulls first unless said otherwise. */
    desc<Row>(get: (row: Readonly<Row>) => unknown, nulls: 'first' | 'last' = 'first'): SortKey<Row> {
        return { get, descending: true, nulls }
    },

    /** The comparator of the keys, the first one deciding and the next ones breaking its ties. */
    comparator<Row>(keys: readonly SortKey<Row>[]): RowComparator<Row> {
        return (a, b) => {
            for (const key of keys) {
                const x = key.get(a)
                const y = key.get(b)
                let c: number
                if (x == null || y == null) {
                    if (x == null && y == null) continue
                    c = x == null ? (key.nulls === 'first' ? -1 : 1) : key.nulls === 'first' ? 1 : -1
                } else {
                    c = compareValues(x, y)
                    if (key.descending) c = -c
                }
                if (c !== 0) return c
            }
            return 0
        }
    }
} as const
