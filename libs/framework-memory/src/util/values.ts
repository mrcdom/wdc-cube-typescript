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

/**
 * Copy of a JSON document as a `jsonb` column gives it back: a deep copy through `JSON.stringify` / `JSON.parse`, so
 * the value read is what SQL would return — a `Date` becomes its ISO text, an `undefined` property disappears (in an
 * array it becomes `null`), a number that is not finite becomes `null`, a class instance becomes a plain object.
 * `undefined` (and `null`) give `null`.
 */
export function jsonCopy<V>(value: V): V {
    if (value === undefined || value === null) {
        return null as V
    }
    if (typeof value !== 'object') {
        return (typeof value === 'number' && !Number.isFinite(value) ? null : value) as V
    }
    return JSON.parse(JSON.stringify(value)) as V
}

/**
 * The key a value is grouped, indexed and looked up by: its content, so that two equal dates or byte arrays meet
 * (`d:<instant>`, `b:<hex>`); any other value is its own key.
 */
export function valueKey(value: unknown): unknown {
    if (value instanceof Date) {
        return `d:${value.getTime()}`
    }
    if (value instanceof Uint8Array) {
        let hex = 'b:'
        for (const byte of value) hex += byte.toString(16).padStart(2, '0')
        return hex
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

/**
 * `value` as a `NUMERIC(…, scale)` column records it: rounded to `scale` decimal places, half away from zero, from the
 * number's shortest decimal text — the text a driver sends to the database (`2.675` is recorded as `2.68` and `1.005`
 * as `1.01`, though neither is exact in binary). A memory table that stands for such a column stores this.
 *
 * `null`/`undefined` stay `null`; a value that is not finite is returned as it is (refusing it is the caller's rule).
 */
export function roundDecimal(value: number | null | undefined, scale: number): number | null {
    if (value == null) return null
    if (!Number.isFinite(value) || !Number.isInteger(scale) || scale < 0) return value
    const text = Math.abs(value).toString()
    if (text.includes('e')) {
        const factor = 10 ** scale
        return (Math.sign(value) * Math.round(Math.abs(value) * factor)) / factor || 0
    }
    const [whole, fraction = ''] = text.split('.')
    let scaled = BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale))
    if ((fraction.charCodeAt(scale) || 48) >= 53) scaled += 1n // the next digit is 5 or more
    const rounded = Number(`${scaled}e-${scale}`)
    return value < 0 && rounded !== 0 ? -rounded : rounded
}
