/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Copy of a stored value, so that whoever receives it cannot change what is stored (and the other way round).
 *
 * Primitives are immutable and go as they are. A `Date` and a `Uint8Array` are copied; arrays and plain objects are
 * copied deeply (a column that holds a JSON document). Anything else (a class instance) goes as it is: a column is
 * expected to hold values, not objects with behavior.
 */
export function cloneValue<V>(value: V): V {
    if (value === null || typeof value !== 'object') {
        return value
    }
    if (value instanceof Date) {
        return new Date(value.getTime()) as V
    }
    if (value instanceof Uint8Array) {
        return value.slice() as V
    }
    if (Array.isArray(value)) {
        return value.map((item: unknown) => cloneValue(item)) as V
    }
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto === Object.prototype || proto === null) {
        const copy: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            copy[key] = cloneValue(item)
        }
        return copy as V
    }
    return value
}

/** Copy of a row: a shallow copy of its own properties, each value through {@link cloneValue}. */
export function cloneRow<R extends object>(row: R): R {
    return cloneValue(row as unknown as Record<string, unknown>) as unknown as R
}

/** What a value is compared as: dates by their instant, bytes as text of their hex, the rest as they are. */
function comparable(value: unknown): unknown {
    if (value instanceof Date) {
        return value.getTime()
    }
    if (value instanceof Uint8Array) {
        let hex = ''
        for (const byte of value) {
            hex += byte.toString(16).padStart(2, '0')
        }
        return hex
    }
    return value
}

/**
 * SQL ordering of two non-null values: negative, zero or positive.
 *
 * Numbers (and bigints) by value, dates by instant, booleans with `false` first, text by UTF-16 code unit — the `C`
 * collation of a database. A database whose collation follows a language orders text differently (`'a'` before
 * `'B'`); data that must order alike on both sides keeps to one case.
 *
 * @throws TypeError when the values are of kinds that do not compare (a number with a text, say) — in SQL that is a
 *         type error of the query, not a row that does not match
 */
export function compareValues(a: unknown, b: unknown): number {
    const x = comparable(a)
    const y = comparable(b)
    const tx = typeof x
    const ty = typeof y
    const numeric = (t: string) => t === 'number' || t === 'bigint'
    if (numeric(tx) && numeric(ty)) {
        return (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0
    }
    if (tx !== ty || (tx !== 'string' && tx !== 'boolean')) {
        throw new TypeError(`cannot compare ${describe(a)} with ${describe(b)}`)
    }
    return (x as string) < (y as string) ? -1 : (x as string) > (y as string) ? 1 : 0
}

/** Equality of two non-null values as SQL `=` sees it: by content (dates, bytes) — see {@link compareValues}. */
export function sameValue(a: unknown, b: unknown): boolean {
    return compareValues(a, b) === 0
}

function describe(value: unknown): string {
    if (value instanceof Date) return 'a date'
    if (value instanceof Uint8Array) return 'bytes'
    return `a ${typeof value} (${String(value)})`
}
