/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'

/**
 * The rows of one step of a cursor and the cursor of the next: what {@link ReadOnlyRepository.fetchAfter} answers.
 * Plain data, like `Page`.
 */
export interface Slice<T> {
    /** The rows of the step, in the criteria's order. */
    readonly items: readonly T[]
    /** The cursor that continues after the last row, or `null` when no row is left. Opaque: pass it back as it is. */
    readonly next: string | null
}

/** A value a cursor carries: one of the values the rows were ordered by. */
export type CursorValue = string | number | boolean | null

const VERSION = 1

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** JSON with every character past ASCII written as `\uXXXX`: one byte per character, whatever the values. */
function asciiJson(value: unknown): string {
    return JSON.stringify(value).replace(
        /[\u0080-\uffff]/g,
        (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
    )
}

/** Base64url of an ASCII text, without padding. */
function toBase64Url(text: string): string {
    let out = ''
    for (let i = 0; i < text.length; i += 3) {
        const n = (text.charCodeAt(i) << 16) | ((text.charCodeAt(i + 1) || 0) << 8) | (text.charCodeAt(i + 2) || 0)
        const chars = Math.min(4, Math.ceil(((text.length - i) * 8) / 6))
        for (let j = 0; j < chars; j++) out += ALPHABET[(n >> (18 - 6 * j)) & 63]
    }
    return out
}

/** The ASCII text of a base64url, or `null` if it is not one. */
function fromBase64Url(text: string): string | null {
    if (text.length % 4 === 1) return null
    let out = ''
    for (let i = 0; i < text.length; i += 4) {
        let n = 0
        const chars = Math.min(4, text.length - i)
        for (let j = 0; j < 4; j++) {
            const digit = j < chars ? ALPHABET.indexOf(text[i + j]!) : 0
            if (digit < 0) return null
            n = (n << 6) | digit
        }
        for (let j = 0; j < chars - 1; j++) out += String.fromCharCode((n >> (16 - 8 * j)) & 255)
    }
    return out
}

function isCursorValue(value: unknown): value is CursorValue {
    return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

/**
 * Writes and reads the cursors of the backends. A cursor holds the values of the last row of a step and a signature of
 * the order it was taken in; the backend that reads it checks both, so a cursor from another order, another backend
 * or edited by hand is refused instead of answering the wrong rows.
 *
 * The cursor is not signed: it tells which rows come next, and the criteria still say which rows may be seen.
 */
export const Cursor = {
    /** The cursor of the values the last row was ordered by, under `signature`. */
    encode(signature: string, values: readonly CursorValue[]): string {
        return toBase64Url(asciiJson({ v: VERSION, s: signature, o: values }))
    },

    /**
     * The values of a cursor written under `signature`, `count` of them.
     *
     * @throws InvalidRequestException if the text is not a cursor, or not one of this order
     */
    decode(cursor: string, signature: string, count: number): CursorValue[] {
        let parsed: unknown
        try {
            parsed = JSON.parse(fromBase64Url(cursor) ?? '')
        } catch {
            throw new InvalidRequestException('the cursor is not one this backend wrote')
        }
        const { v, s, o } = (parsed ?? {}) as { v?: unknown; s?: unknown; o?: unknown }
        if (v !== VERSION || typeof s !== 'string' || !Array.isArray(o) || !o.every(isCursorValue)) {
            throw new InvalidRequestException('the cursor is not one this backend wrote')
        }
        if (s !== signature || o.length !== count) {
            throw new InvalidRequestException('the cursor belongs to another order: start again without a cursor')
        }
        return o
    },

    /**
     * A short, stable signature of a text (FNV-1a over its UTF-16 units, 52 bits, in base 36): what a backend writes
     * for the order it used.
     */
    signature(text: string): string {
        let hash = 0xcbf29ce484222325n
        for (let i = 0; i < text.length; i++) {
            hash ^= BigInt(text.charCodeAt(i))
            hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
        }
        return (hash & 0xfffffffffffffn).toString(36)
    }
} as const
