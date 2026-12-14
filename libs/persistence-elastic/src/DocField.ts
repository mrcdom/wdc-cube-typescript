/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { EsSortClause } from './EsExecutor.js'

/**
 * The kinds of value of a document field, with the names of `wdc-persistence-sql` where they mean the same:
 *
 * - `str`: text (`keyword`, or `text` with a `keyword` subfield);
 * - `i32`, `i64`, `f64`: numbers (`integer`, `long`, `double`);
 * - `dec`: a decimal, read as its text (`'12.50'`) — `scaled_float` or `keyword`;
 * - `bit`: `boolean`;
 * - `date`: a date or date-time read as the text the document holds (`'2024-01-10 12:00:00'`), compared in the field's
 *   `format`;
 * - `odt`: a date-time read as a `Date`, compared as ISO text;
 * - `strList`: a list of texts (`keyword`, many values);
 * - `json`: an object, read as it is (`flattened` or `object`).
 */
export type DocKind = 'str' | 'i32' | 'i64' | 'f64' | 'dec' | 'bit' | 'date' | 'odt' | 'strList' | 'json'

/** When a text counts as blank: only when absent, or also when it holds `''`. */
export type Blank = 'absent' | 'absentOrEmpty'

/** A field of a document mapping, as the criteria, the order and the projection see it. */
export interface DocField {
    /** The bean's field. */
    readonly name: string
    readonly kind: DocKind
    /** Where the value is in `_source` (dotted for an inner object). */
    readonly path: string
    /** The field compared by equality, lists, ranges and patterns: the path itself, or its `keyword` subfield. */
    readonly exact: string
    /** The subfield of the word search (`matchingWords`); none: the word search is refused. */
    readonly words?: string
    /** The field the order reads: the exact one, or a subfield with a normalizer (case and accents aside). */
    readonly sort: string
    readonly blank: Blank
    /** The format of a `date` field, for its ranges (`yyyy-MM-dd HH:mm:ss`). */
    readonly format?: string
    /** The decimal places of a `dec` field (`scaled_float`'s scaling factor is 10 to that). */
    readonly scale?: number
    /** Ascending: the missing values last, as in PostgreSQL. */
    asc(): DocSort
    /** Descending: the missing values first, as in PostgreSQL. */
    desc(): DocSort
}

/** One key of an order: a field, its direction, and where the missing values go. */
export class DocSort {
    constructor(
        readonly field: DocField,
        readonly order: 'asc' | 'desc',
        /** Unset: where PostgreSQL puts them — last ascending, first descending. */
        readonly nulls?: 'first' | 'last'
    ) {}

    nullsFirst(): DocSort {
        return new DocSort(this.field, this.order, 'first')
    }

    nullsLast(): DocSort {
        return new DocSort(this.field, this.order, 'last')
    }

    /**
     * The clause of the `sort`. The missing values are placed explicitly, by a value inside the kind's range where the
     * kind is a number or a date: the default (`_last`) puts `Long.MAX_VALUE` in the hit's `sort`, which a date field
     * refuses back in `search_after`, and which a JavaScript number cannot hold.
     */
    clause(): EsSortClause {
        const last = (this.nulls ?? (this.order === 'asc' ? 'last' : 'first')) === 'last'
        // a missing value "high" in the order: past every value ascending, before every value descending
        const high = last === (this.order === 'asc')
        return { [this.field.sort]: { order: this.order, missing: missingValue(this.field.kind, high, last) } }
    }
}

const MISSING: Partial<Record<DocKind, readonly [low: number, high: number]>> = {
    i32: [-2147483648, 2147483647],
    i64: [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    f64: [-Number.MAX_VALUE, Number.MAX_VALUE],
    // 0001-01-01 and 9999-12-31T23:59:59.999, in epoch milliseconds
    date: [-62135596800000, 253402300799999],
    odt: [-62135596800000, 253402300799999]
}

function missingValue(kind: DocKind, high: boolean, last: boolean): unknown {
    const range = MISSING[kind]
    return range === undefined ? (last ? '_last' : '_first') : range[high ? 1 : 0]
}

function text(value: unknown): string | undefined {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return undefined
}

function number(value: unknown): number | undefined {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
    return Number.isFinite(n) ? n : undefined
}

/** The bean's value of a value of `_source`; `undefined` when there is none a bean can hold. */
export function readValue(kind: DocKind, value: unknown): unknown {
    if (value === null || value === undefined) return undefined
    switch (kind) {
        case 'str':
        case 'date':
        case 'dec':
            return text(value)
        case 'i32': {
            const n = number(value)
            return n === undefined ? undefined : Math.trunc(n)
        }
        case 'i64':
        case 'f64':
            return number(value)
        case 'bit':
            return typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : undefined
        case 'odt': {
            const d = typeof value === 'string' || typeof value === 'number' ? new Date(value) : undefined
            return d !== undefined && Number.isFinite(d.getTime()) ? d : undefined
        }
        case 'strList':
            return (Array.isArray(value) ? value : [value]).map(text).filter((v) => v !== undefined)
        case 'json':
            return value
    }
}

/** A value of a criterion as the query sends it: a `Date` as ISO text, the rest as they are. */
export function queryValue(value: unknown): unknown {
    return value instanceof Date ? value.toISOString() : value
}

/** The type of a kind in the index mapping (`toIndexMapping`). */
export function mappingType(field: DocField): { [key: string]: unknown } {
    switch (field.kind) {
        case 'str':
        case 'strList':
            return { type: 'keyword' }
        case 'i32':
            return { type: 'integer' }
        case 'i64':
            return { type: 'long' }
        case 'f64':
            return { type: 'double' }
        case 'dec':
            return { type: 'scaled_float', scaling_factor: 10 ** (field.scale ?? 2) }
        case 'bit':
            return { type: 'boolean' }
        case 'date':
            return field.format === undefined ? { type: 'date' } : { type: 'date', format: field.format }
        case 'odt':
            return { type: 'date' }
        case 'json':
            return { type: 'flattened' }
    }
}
