/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { JsonFieldType } from './JsonDialect.js'
import { fromBase64, JsonNumber, jsonNumber, parseTimestamp, plainJson, type JsonText } from './JsonText.js'

/**
 * The kind of a value read from the JSON of a row: how it is written into the JSON (`type`) and read back (`read`).
 * The scalar fields of {@link JsonQueryBuilder}, the elements of a value list and the results of an aggregate share
 * them, so a value reads the same wherever it comes from.
 */
export interface JsonValueKind<V> {
    readonly type: JsonFieldType
    /** The value, or `undefined` when the JSON holds something else. */
    readonly read: (value: JsonText) => V | undefined
    /** Whether the value is a decimal, whose exact text matters: a measure over it keeps it a decimal. */
    readonly exact: boolean
}

function textOf(value: JsonText): string | undefined {
    if (typeof value === 'string') return value
    if (value instanceof JsonNumber) return value.text
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return undefined
}

function kind<V>(type: JsonFieldType, read: (value: JsonText) => V | undefined, exact = false): JsonValueKind<V> {
    return { type, read, exact }
}

const timestamp = (v: JsonText) => (typeof v === 'string' ? parseTimestamp(v) : undefined)

/** The kinds of value of the mappings, by the suffix of the builder method that declares them (`addI64` → `i64`). */
export const JsonValueKinds = {
    /** BIGINT, as a `number`. */
    i64: kind<number>('NUMBER', jsonNumber),
    /** INT, as a `number` (truncated). */
    i32: kind<number>('NUMBER', (v) => {
        const n = jsonNumber(v)
        return n === undefined ? undefined : Math.trunc(n)
    }),
    /** DOUBLE PRECISION / NUMERIC, as a `number`. */
    f64: kind<number>('NUMBER', jsonNumber),
    /** DECIMAL / NUMERIC, as its exact text (`'12.50'`). */
    dec: kind<string>(
        'DECIMAL',
        (v) =>
            typeof v === 'string'
                ? v
                : v instanceof JsonNumber
                  ? v.text
                  : typeof v === 'number'
                    ? String(v)
                    : undefined,
        true
    ),
    /** VARCHAR / TEXT. */
    str: kind<string>('STRING', textOf),
    /** BOOLEAN. */
    bit: kind<boolean>('BOOLEAN', (v) => (typeof v === 'boolean' ? v : undefined)),
    /** TIMESTAMPTZ, as a `Date`. */
    odt: kind<Date>('DATETIME', timestamp),
    /** TIMESTAMP read as UTC, as a `Date`. */
    ldt: kind<Date>('DATETIME', timestamp),
    /** DATE, as its ISO text (`'2024-01-10'`). */
    date: kind<string>('STRING', textOf),
    /** BYTEA, as bytes (Base64 in the JSON). */
    bin: kind<Uint8Array>('BINARY', (v) => (typeof v === 'string' ? fromBase64(v) : undefined)),
    /** `json` / `jsonb`, as the plain value `JSON.parse` would answer. */
    json: kind<unknown>('JSON', (v) => plainJson(v))
} as const

/** The name of a kind of value: `'i64'`, `'str'`, `'dec'`… */
export type JsonValueKindName = keyof typeof JsonValueKinds

/** The TypeScript type a kind of value reads as. */
export type JsonValueOf<K extends JsonValueKindName> =
    (typeof JsonValueKinds)[K] extends JsonValueKind<infer V> ? V : never

/** An enum kind: text in the database, read through the enum's own lookup. */
export function enumKind<E>(parser: (text: string) => E | null | undefined): JsonValueKind<E> {
    return kind<E>('STRING', (v) => {
        const text = textOf(v)
        return text === undefined ? undefined : (parser(text) ?? undefined)
    })
}
