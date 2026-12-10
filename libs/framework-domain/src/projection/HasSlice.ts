/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Projection collection that slices how many child rows to fetch.
 *
 * **Slicing without ordering returns rows in undefined order** — the database promises no order at all without
 * `ORDER BY`, and the same five rows may come out differently between two executions. The order comes from the
 * criteria the collection carries, via {@link HasCriteria}: that is where the child entity's ordering lives.
 */
export interface HasSlice {
    /** Maximum number of child rows, or `undefined` to fetch all of them. */
    readonly limit: number | undefined
    /** How many rows to skip before starting, or `undefined` to start from the first one. */
    readonly offset: number | undefined
}

/**
 * Marker for collections that carry an additional filtering criteria — implemented by the projection collections
 * ({@link ProjectionList}, {@link ProjectionSet}) to propagate it into correlated sub-queries.
 */
export interface HasCriteria {
    readonly criteria: unknown
}

/** `true` when `value` carries a slice ({@link HasSlice}). */
export function hasSlice(value: unknown): value is HasSlice {
    return typeof value === 'object' && value !== null && 'limit' in value && 'offset' in value
}

/** `true` when `value` carries a criteria ({@link HasCriteria}). */
export function hasCriteria(value: unknown): value is HasCriteria {
    return typeof value === 'object' && value !== null && 'criteria' in value
}
