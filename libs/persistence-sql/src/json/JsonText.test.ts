import { describe, expect, it } from 'vitest'
import { InvalidRequestException } from 'wdc-persistence-domain'

import { fromBase64, JsonNumber, parseJsonText, parseTimestamp, toUtcLdt } from './JsonText.js'

describe('parseJsonText', () => {
    it('keeps numbers as their text', () => {
        const v = parseJsonText('{"a":0.10,"b":[1,-2e3,true,null,"x\\n\\u00e9"],"c":{}}') as Record<string, unknown>
        expect(v.a).toEqual(new JsonNumber('0.10'))
        expect(v.b).toEqual([new JsonNumber('1'), new JsonNumber('-2e3'), true, null, 'x\né'])
        expect(v.c).toEqual({})
        expect(parseJsonText(' 12345678901234567890 ')).toEqual(new JsonNumber('12345678901234567890'))
    })

    it('refuses what is not JSON', () => {
        for (const bad of ['{', '[1,]', '{"a" 1}', 'nul', '"x', '1 2']) {
            expect(() => parseJsonText(bad), bad).toThrow(SyntaxError)
        }
    })
})

describe('parseJsonText answers as JSON.parse does', () => {
    // numbers aside: both normalised to plain JSON
    const plain = (v: unknown): unknown =>
        v instanceof JsonNumber
            ? v.toNumber()
            : Array.isArray(v)
              ? v.map(plain)
              : v !== null && typeof v === 'object'
                ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
                : v

    it('on the same texts', () => {
        const texts = [
            '{"__proto__":{"x":1},"y":2}',
            '{"a":1,"a":2}',
            '"a\\u0000b"',
            '"tab\\tand \\"quote\\" — ç😀"',
            ' [1 , -0, 0.10, 1e3, -1.5E-7] ',
            '{"nested":[{"a":[]},{}]}'
        ]
        for (const text of texts) {
            const ours = parseJsonText(text)
            expect(plain(ours), text).toEqual(JSON.parse(text))
            expect(Object.keys(ours ?? {}), text).toEqual(Object.keys(JSON.parse(text) ?? {}))
        }
    })

    it('keeps a "__proto__" key as an own property, leaving the prototype alone', () => {
        const value = parseJsonText('{"__proto__":{"x":1}}') as Record<string, unknown>
        expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
        expect(Object.keys(value)).toEqual(['__proto__'])
    })

    it('refuses what JSON.parse refuses', () => {
        for (const bad of ['01', '-01', '1.', '.5', '"\t"', '"a\nb"', 'NaN', '+1']) {
            expect(() => JSON.parse(bad), bad).toThrow(SyntaxError)
            expect(() => parseJsonText(bad), bad).toThrow(SyntaxError)
        }
    })
})

describe('Base64', () => {
    it('decodes and skips line breaks', () => {
        for (let n = 0; n < 10; n++) {
            const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff)
            expect(fromBase64(btoa(String.fromCharCode(...bytes)))).toEqual(bytes)
        }
        expect(fromBase64('aG\nk=')).toEqual(Uint8Array.from([104, 105]))
        expect(fromBase64('aGVs\nbG8=')).toEqual(new TextEncoder().encode('hello'))
    })
})

describe('timestamps', () => {
    const NOON_UTC = Date.UTC(2024, 0, 15, 12, 30, 0)

    it('without a zone, is UTC', () => {
        expect(parseTimestamp('2024-01-15 12:30:00').getTime()).toBe(NOON_UTC)
        expect(parseTimestamp('2024-01-15T12:30:00').getTime()).toBe(NOON_UTC)
        expect(parseTimestamp('2024-01-15 12:30:00.123456').getTime()).toBe(NOON_UTC + 123)
    })

    it('with a zone, keeps it', () => {
        expect(parseTimestamp('2024-01-15T12:30:00Z').getTime()).toBe(NOON_UTC)
        expect(parseTimestamp('2024-01-15T14:30:00+02:00').getTime()).toBe(NOON_UTC)
        expect(parseTimestamp('2024-01-15T09:30:00-03:00').getTime()).toBe(NOON_UTC)
        expect(() => parseTimestamp('soon')).toThrow(SyntaxError)
    })

    it('a date written is UTC text, within the years a TIMESTAMP holds', () => {
        expect(toUtcLdt(new Date(NOON_UTC + 5))).toBe('2024-01-15T12:30:00.005')
        expect(toUtcLdt(null)).toBeNull()
        expect(toUtcLdt(new Date(Date.UTC(9999, 11, 31, 23, 59, 59, 999)))).toBe('9999-12-31T23:59:59.999')
        expect(() => toUtcLdt(new Date(Date.UTC(10000, 0, 1)))).toThrow(InvalidRequestException)
        const yearZero = new Date(Date.UTC(2000, 0, 1))
        yearZero.setUTCFullYear(0)
        expect(() => toUtcLdt(yearZero)).toThrow(InvalidRequestException)
    })
})
