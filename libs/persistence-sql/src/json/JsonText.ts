/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from 'wdc-persistence-domain'

/**
 * A JSON number kept as its text, so a decimal reads exactly (`0.10` stays `0.10`, a 19-digit key keeps every digit):
 * the field that reads it decides whether it is a `number` or a decimal string.
 */
export class JsonNumber {
    constructor(readonly text: string) {}

    toNumber(): number {
        return Number(this.text)
    }

    toString(): string {
        return this.text
    }
}

/**
 * A JSON value as the mappings read it: as {@link parseJsonText} answers it, numbers kept as {@link JsonNumber}; or as
 * `JSON.parse` answers it, numbers as `number` (the fast path of a projection without decimals). Readers accept both.
 */
export type JsonText = null | boolean | number | string | JsonNumber | JsonText[] | { [key: string]: JsonText }

/** A JSON number as a `number`, from either form; `undefined` for anything else. */
export function jsonNumber(value: JsonText): number | undefined {
    if (typeof value === 'number') return value
    return value instanceof JsonNumber ? value.toNumber() : undefined
}

/** The value as plain JSON (what `JSON.parse` would answer): every {@link JsonNumber} becomes a `number`. */
export function plainJson(value: JsonText): unknown {
    if (value instanceof JsonNumber) return value.toNumber()
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(plainJson)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) out[key] = plainJson(value[key])
    return out
}

/** Parses JSON keeping each number as its text. */
export function parseJsonText(text: string): JsonText {
    let i = 0

    const fail = (what: string): never => {
        throw new SyntaxError(`JSON parse error: ${what} at ${i}`)
    }
    const ws = () => {
        while (i < text.length && ' \t\n\r'.includes(text[i])) i++
    }
    const str = (): string => {
        i++ // opening quote
        let out = ''
        for (;;) {
            if (i >= text.length) fail('unterminated string')
            const ch = text[i++]
            if (ch === '"') return out
            if (ch !== '\\') {
                out += ch
                continue
            }
            const esc = text[i++]
            switch (esc) {
                case '"':
                case '\\':
                case '/':
                    out += esc
                    break
                case 'b':
                    out += '\b'
                    break
                case 'f':
                    out += '\f'
                    break
                case 'n':
                    out += '\n'
                    break
                case 'r':
                    out += '\r'
                    break
                case 't':
                    out += '\t'
                    break
                case 'u': {
                    const hex = text.slice(i, i + 4)
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad unicode escape')
                    out += String.fromCharCode(parseInt(hex, 16))
                    i += 4
                    break
                }
                default:
                    fail('bad escape')
            }
        }
    }
    const value = (): JsonText => {
        ws()
        const ch = text[i]
        if (ch === '{') {
            i++
            const obj: { [key: string]: JsonText } = {}
            ws()
            if (text[i] === '}') {
                i++
                return obj
            }
            for (;;) {
                ws()
                if (text[i] !== '"') fail('expected a key')
                const key = str()
                ws()
                if (text[i++] !== ':') fail("expected ':'")
                obj[key] = value()
                ws()
                const sep = text[i++]
                if (sep === '}') return obj
                if (sep !== ',') fail("expected ',' or '}'")
            }
        }
        if (ch === '[') {
            i++
            const arr: JsonText[] = []
            ws()
            if (text[i] === ']') {
                i++
                return arr
            }
            for (;;) {
                arr.push(value())
                ws()
                const sep = text[i++]
                if (sep === ']') return arr
                if (sep !== ',') fail("expected ',' or ']'")
            }
        }
        if (ch === '"') return str()
        if (text.startsWith('true', i)) {
            i += 4
            return true
        }
        if (text.startsWith('false', i)) {
            i += 5
            return false
        }
        if (text.startsWith('null', i)) {
            i += 4
            return null
        }
        const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 400))
        if (m === null) return fail('unexpected token')
        i += m[0].length
        return new JsonNumber(m[0])
    }

    const result = value()
    ws()
    if (i < text.length) fail('trailing text')
    return result
}

// :: Base64 (binary fields)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const LOOKUP = new Map(ALPHABET.split('').map((c, i) => [c, i]))

/** Encodes bytes as Base64. */
export function toBase64(bytes: Uint8Array): string {
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i]
        const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
        const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
        out += ALPHABET[b0 >> 2] + ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]
        out += i + 1 < bytes.length ? ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '='
        out += i + 2 < bytes.length ? ALPHABET[b2 & 63] : '='
    }
    return out
}

/**
 * Decodes Base64, skipping whitespace and line breaks — PostgreSQL's `encode(…, 'base64')` breaks lines every 76
 * characters (RFC 2045), as Java's MIME decoder tolerates.
 */
export function fromBase64(text: string): Uint8Array {
    const out: number[] = []
    let buffer = 0
    let bits = 0
    for (const ch of text) {
        if (ch === '=') break
        const v = LOOKUP.get(ch)
        if (v === undefined) continue // whitespace, line breaks
        buffer = (buffer << 6) | v
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out.push((buffer >> bits) & 0xff)
        }
    }
    return Uint8Array.from(out)
}

// :: Timestamps

const MIN_YEAR = 1
const MAX_YEAR = 9999

function hasZone(text: string): boolean {
    if (text.endsWith('Z') || text.endsWith('z')) {
        return true
    }
    const time = text.indexOf('T')
    return time >= 0 && (text.indexOf('+', time) >= 0 || text.indexOf('-', time) >= 0)
}

/**
 * A timestamp of the database's JSON: with a zone (`Z`, or an offset after the time), as it is; without one — a
 * `TIMESTAMP` column, the common case — as UTC. Fractions beyond the millisecond are cut: a `Date` holds no more.
 */
export function parseTimestamp(s: string): Date {
    let text = s.trim().replace(' ', 'T')
    if (!hasZone(text)) {
        text += 'Z'
    }
    // cut the fraction to milliseconds; the engines differ on longer ones
    text = text.replace(/(\.\d{3})\d+/, '$1')
    const date = new Date(text)
    if (Number.isNaN(date.getTime())) {
        throw new SyntaxError(`not a timestamp: ${s}`)
    }
    return date
}

/**
 * The value to write to a `TIMESTAMP` column without time zone read by `addLdt`: the same instant, in UTC, as ISO
 * text without a zone (`2024-01-15T12:30:00.000`) — reading interprets the column as UTC. `null` for nothing.
 *
 * @throws InvalidRequestException for a date out of the years 1 to 9999, which the table could not read back
 */
export function toUtcLdt(value: Date | null | undefined): string | null {
    if (value == null) {
        return null
    }
    const year = value.getUTCFullYear()
    if (Number.isNaN(year) || year < MIN_YEAR || year > MAX_YEAR) {
        throw new InvalidRequestException(`a date out of the years 1 to 9999: ${String(value)}`)
    }
    return value.toISOString().slice(0, -1)
}
