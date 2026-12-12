/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Structural equality, the counterpart of Java's `Objects.deepEquals` for bean values.
 *
 * - primitives by `Object.is` (so `NaN` equals `NaN`, as Java's `Double.equals`), except that `null` and `undefined`
 *   are both "no value" and equal each other;
 * - `Date` by instant; typed arrays and `ArrayBuffer`/`DataView` by content (an image's bytes);
 * - arrays element by element; `Set` and `Map` by members (keys by identity, map values deeply);
 * - other objects by their own enumerable keys, deeply, when they have the same prototype.
 *
 * Cycles are tolerated: a pair already being compared counts as equal.
 */
export function deepEquals(a: unknown, b: unknown): boolean {
    return eq(a, b, new Map())
}

function eq(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
    if (a == null || b == null) {
        return a == null && b == null
    }
    if (Object.is(a, b)) {
        return true
    }
    if (typeof a !== 'object' || typeof b !== 'object') {
        return false
    }
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
        return false
    }

    let pairs = seen.get(a)
    if (pairs?.has(b)) {
        return true
    }
    if (!pairs) {
        pairs = new Set()
        seen.set(a, pairs)
    }
    pairs.add(b)

    if (a instanceof Date) {
        return Object.is(a.getTime(), (b as Date).getTime())
    }
    if (ArrayBuffer.isView(a)) {
        return bytesEqual(a, b as ArrayBufferView)
    }
    if (a instanceof ArrayBuffer) {
        return bytesEqual(new Uint8Array(a), new Uint8Array(b as ArrayBuffer))
    }
    if (Array.isArray(a)) {
        const other = b as unknown[]
        if (a.length !== other.length) return false
        for (let i = 0; i < a.length; i++) {
            if (!eq(a[i], other[i], seen)) return false
        }
        return true
    }
    if (a instanceof Set) {
        const other = b as Set<unknown>
        if (a.size !== other.size) return false
        for (const item of a) {
            if (!other.has(item) && ![...other].some((candidate) => eq(item, candidate, seen))) return false
        }
        return true
    }
    if (a instanceof Map) {
        const other = b as Map<unknown, unknown>
        if (a.size !== other.size) return false
        for (const [key, value] of a) {
            if (!other.has(key) || !eq(value, other.get(key), seen)) return false
        }
        return true
    }

    const keysA = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined)
    const keysB = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
        if (!Object.hasOwn(b, key)) return false
        if (!eq((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], seen)) return false
    }
    return true
}

function bytesEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
    if (a.byteLength !== b.byteLength) return false
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    for (let i = 0; i < x.length; i++) {
        if (x[i] !== y[i]) return false
    }
    return true
}
