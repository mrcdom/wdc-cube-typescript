/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'
import type { HasCriteria, HasSlice } from './HasSlice.js'

function checkSlice(name: 'limit' | 'offset', value: number | null | undefined): number | undefined {
    if (value == null) {
        return undefined
    }
    if (!Number.isInteger(value)) {
        throw new InvalidRequestException(`'${name}' must be an integer`)
    }
    if (value < 0) {
        throw new InvalidRequestException(`'${name}' must not be negative`)
    }
    return value
}

/**
 * Projection collection of a 1:N relation — carries the projected bean, the child entity's criteria and, optionally,
 * the slice to apply.
 *
 * The criteria also carries the ordering, which is where the `ORDER BY` comes from. Without an order,
 * {@link ProjectionList.withLimit} and {@link ProjectionList.withOffset} cut rows in undefined order — see
 * {@link HasSlice}.
 *
 * It is an `Array` holding the single projected bean, so a bean's `items?: Item[]` field accepts it. Derived arrays
 * (`map`, `filter`…) are plain arrays.
 */
export class ProjectionList<E> extends Array<E> implements HasCriteria, HasSlice {
    static override get [Symbol.species](): ArrayConstructor {
        return Array
    }

    #criteria: unknown
    #limit: number | undefined
    #offset: number | undefined

    constructor(bean: E, criteria?: unknown) {
        super()
        this.#criteria = criteria ?? null
        this.push(bean)
    }

    /** The child entity's criteria (filter and ordering), or `null`. */
    get criteria(): unknown {
        return this.#criteria
    }

    /** Maximum number of child rows to fetch, or `undefined` for all. */
    get limit(): number | undefined {
        return this.#limit
    }

    /** Child rows to skip before starting, or `undefined` to start at the first. */
    get offset(): number | undefined {
        return this.#offset
    }

    /** Maximum number of child rows to fetch. Order them too, or the cut is arbitrary. */
    withLimit(limit: number | null | undefined): this {
        this.#limit = checkSlice('limit', limit)
        return this
    }

    /** Child rows to skip before starting. Order them too, or the skip is arbitrary. */
    withOffset(offset: number | null | undefined): this {
        this.#offset = checkSlice('offset', offset)
        return this
    }
}

/**
 * Projection collection of a 1:N relation — carries the projected bean, the child entity's criteria and, optionally,
 * the slice to apply.
 *
 * The criteria also carries the ordering. **Asking for an order here is not pointless**: the set read from the query
 * preserves insertion order (as every JavaScript `Set`) — it is this class, the projection one, that holds a single
 * element and needs no ordering.
 */
export class ProjectionSet<E> extends Set<E> implements HasCriteria, HasSlice {
    #criteria: unknown
    #limit: number | undefined
    #offset: number | undefined

    constructor(bean: E, criteria?: unknown) {
        super([bean])
        this.#criteria = criteria ?? null
    }

    /** The child entity's criteria (filter and ordering), or `null`. */
    get criteria(): unknown {
        return this.#criteria
    }

    /** Maximum number of child rows to fetch, or `undefined` for all. */
    get limit(): number | undefined {
        return this.#limit
    }

    /** Child rows to skip before starting, or `undefined` to start at the first. */
    get offset(): number | undefined {
        return this.#offset
    }

    /** Maximum number of child rows to fetch. Order them too, or the cut is arbitrary. */
    withLimit(limit: number | null | undefined): this {
        this.#limit = checkSlice('limit', limit)
        return this
    }

    /** Child rows to skip before starting. Order them too, or the skip is arbitrary. */
    withOffset(offset: number | null | undefined): this {
        this.#offset = checkSlice('offset', offset)
        return this
    }
}
