/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from 'wdc-persistence-domain'

import type { EsQuery, EsSortClause } from './EsExecutor.js'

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
 * - `json`: an object, read as it is (`flattened`, or the mapping the field declares).
 */
export type DocKind = 'str' | 'i32' | 'i64' | 'f64' | 'dec' | 'bit' | 'date' | 'odt' | 'strList' | 'json' | 'geo'

/** A point of a `geo` field (`addGeoPoint`): its latitude and longitude, in degrees. */
export interface GeoPoint {
    readonly lat: number
    readonly lon: number
}

/**
 * The partitions of a field's values, for an exact distinct count (`Measure.countDistinct`): the document keeps, in
 * the field at `path`, the partition of its value — `of(value)`, from 0 to `count - 1` — and a value is always in the
 * same partition. The count then adds the distinct values of each partition, each small enough to count exactly.
 * The mapping writes the partition with the value; an index loaded by others must be written with the same `of`.
 * The index records the count of each partition field in its mapping (`_meta.wdc.partitions`, by the path of the
 * field): `createIndex` writes it, and `verifyIndexMapping` tells an index that records another count, or none.
 */
export interface Partitions {
    readonly path: string
    readonly count: number
    readonly of: (value: unknown) => number
}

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
    /** The keyword subfield that holds the value folded (no accents, no case), if any: a folded `sort`, or `fold`. */
    readonly fold?: string
    readonly blank: Blank
    /** The format of a `date` field, for its ranges (`yyyy-MM-dd HH:mm:ss`). */
    readonly format?: string
    /** The decimal places of a `dec` field (`scaled_float`'s scaling factor is 10 to that). */
    readonly scale?: number
    /** The analyzer of a text field (`toIndexMapping`): the field is then `text`, compared by its `exact` subfield. */
    readonly analyzer?: string
    /** The partitions of its values, for an exact distinct count; see {@link Partitions}. */
    readonly partitions?: Partitions
    /** Every document has a value in it (`required`): an aggregate reads no null group of it, and sums it by `sum`. */
    readonly required?: boolean
    /** The index mapping of a `json` field (`addJson`'s `mapping`); none: `flattened`. */
    readonly mapping?: { readonly [key: string]: unknown }
    /** Ascending: the missing values last, as in PostgreSQL. */
    asc(): DocSort
    /** Descending: the missing values first, as in PostgreSQL. */
    desc(): DocSort
}

/**
 * How an order by a field of a nested list reads a document with several elements: the least value (`min`), the
 * greatest (`max`), their sum (`sum`) or their average (`avg`) — SQL's aggregate of a correlated subquery.
 */
export type NestedSortMode = 'min' | 'max' | 'sum' | 'avg'

/** The order by a field of a nested list: the list, the elements it reads, and how it reads several. */
export interface DocNestedSort {
    /** The path of the nested list. */
    readonly path: string
    /** The condition on the elements: only those that match it are read; none, every element. */
    readonly filter?: EsQuery
    readonly mode: NestedSortMode
    /**
     * The value of a document with no element that matches (SQL's `COALESCE`): it is then ordered as that value.
     * Unset: such a document is a missing value, placed as `nullsFirst`/`nullsLast` says.
     */
    readonly missing?: number | string
}

/** The options of an order by a field of a nested list (`NestedScope.asc`, `NestedScope.desc`). */
export interface NestedSortOptions {
    /** Only the elements that match it are read (the `filter` of the nested sort); `null`: every element. */
    readonly where?: EsQuery | null
    /** How several elements are read: by default `min` ascending and `max` descending, as Elasticsearch does. */
    readonly mode?: NestedSortMode
    /** The value of a document with no element that matches, instead of a missing value (`0` for "no stock"). */
    readonly missing?: number | string
}

/** One key of an order: a field, its direction, and where the missing values go. */
export class DocSort {
    constructor(
        readonly field: DocField,
        readonly order: 'asc' | 'desc',
        /** Unset: where PostgreSQL puts them — last ascending, first descending. */
        readonly nulls?: 'first' | 'last',
        /** The field is of a nested list: which of its elements the order reads, and how. */
        readonly nested?: DocNestedSort
    ) {}

    nullsFirst(): DocSort {
        return new DocSort(this.field, this.order, 'first', this.nested)
    }

    nullsLast(): DocSort {
        return new DocSort(this.field, this.order, 'last', this.nested)
    }

    /**
     * The clause of the `sort`. The missing values are placed explicitly, by a value inside the kind's range where the
     * kind is a number or a date: the default (`_last`) puts `Long.MAX_VALUE` in the hit's `sort`, which a date field
     * refuses back in `search_after`, and which a JavaScript number cannot hold. Over a nested list, the clause says
     * the list, the condition on its elements and the mode; a `missing` given is the value of a document without one.
     */
    clause(): EsSortClause {
        const last = (this.nulls ?? (this.order === 'asc' ? 'last' : 'first')) === 'last'
        // a missing value "high" in the order: past every value ascending, before every value descending
        const high = last === (this.order === 'asc')
        const nested = this.nested
        if (nested === undefined) {
            return { [this.field.sort]: { order: this.order, missing: missingValue(this.field.kind, high, last) } }
        }
        return {
            [this.field.sort]: {
                order: this.order,
                mode: nested.mode,
                nested: { path: nested.path, ...(nested.filter === undefined ? {} : { filter: nested.filter }) },
                missing: nested.missing ?? missingValue(this.field.kind, high, last)
            }
        }
    }
}

const NUMERIC: ReadonlySet<DocKind> = new Set(['i32', 'i64', 'f64', 'dec'])

/**
 * The order by a field of the elements of a nested list (`path`), checked: a `sum` or an `avg` of a field that is not
 * a number, or a `missing` of another kind than the field's, is refused before it is sent.
 */
export function nestedSort(
    field: DocField,
    path: string,
    order: 'asc' | 'desc',
    options: NestedSortOptions | undefined
): DocSort {
    const mode = options?.mode ?? (order === 'asc' ? 'min' : 'max')
    if (!['min', 'max', 'sum', 'avg'].includes(mode)) {
        throw new InvalidRequestException(
            `an order by ${field.path} reads its elements by min, max, sum or avg, not ${String(mode)}`
        )
    }
    if ((mode === 'sum' || mode === 'avg') && !NUMERIC.has(field.kind)) {
        throw new InvalidRequestException(`an order by ${field.path} takes ${mode} of a number, not of a ${field.kind}`)
    }
    const missing = options?.missing
    if (missing !== undefined) {
        // a date as its epoch milliseconds, as the hit's `sort` holds it
        const number = typeof missing === 'number' && Number.isFinite(missing)
        const byNumber = NUMERIC.has(field.kind) || field.kind === 'date' || field.kind === 'odt'
        if (byNumber ? !number : typeof missing !== 'string') {
            throw new InvalidRequestException(
                `the missing value of an order by ${field.path} is a value of its kind (${field.kind}), not ${JSON.stringify(missing)}`
            )
        }
    }
    const filter = options?.where ?? undefined
    return new DocSort(field, order, undefined, {
        path,
        mode,
        ...(filter === undefined ? {} : { filter }),
        ...(missing === undefined ? {} : { missing })
    })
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
        case 'geo':
            return geoPoint(value)
    }
}

/** A point as Elasticsearch takes it: `{ lat, lon }`, `"lat,lon"`, or `[lon, lat]`; `undefined` for anything else. */
function geoPoint(value: unknown): GeoPoint | undefined {
    let lat: unknown
    let lon: unknown
    if (Array.isArray(value)) {
        ;[lon, lat] = value as unknown[]
    } else if (typeof value === 'string') {
        ;[lat, lon] = value.split(',').map((v) => Number(v.trim()))
    } else if (typeof value === 'object' && value !== null) {
        ;({ lat, lon } = value as { lat?: unknown; lon?: unknown })
    }
    const ok = (n: unknown, max: number): n is number =>
        typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= max
    return ok(lat, 90) && ok(lon, 180) ? { lat, lon } : undefined
}

/** The path that names the document's `_id`: a field there is not in `_source`. */
export const ID_PATH = '_id'

const DEC = /^-?\d+(\.\d+)?$/

/**
 * The value of `_source` for a bean's value, the inverse of {@link readValue}: `null` for none; a `Date` of an `odt`
 * as ISO text; a decimal as its text, so the document keeps every digit. A value the kind cannot hold is refused
 * (`InvalidRequestException`), never written as something else.
 */
export function writeValue(field: DocField, value: unknown): unknown {
    if (value === null || value === undefined) return null
    const wrong = (what: string) =>
        new InvalidRequestException(
            `the field ${field.name} takes ${what}, not ${JSON.stringify(value) ?? typeof value}`
        )
    const text = (v: unknown) => {
        if (typeof v !== 'string') throw wrong('a text')
        if (!v.isWellFormed()) throw new InvalidRequestException(`the field ${field.name}: text that is not Unicode`)
        return v
    }
    switch (field.kind) {
        case 'str':
        case 'date':
            return text(value)
        case 'i32':
        case 'i64':
            if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw wrong('an integer')
            if (field.kind === 'i32' && (value < -2147483648 || value > 2147483647)) throw wrong('a 32-bit integer')
            return value
        case 'f64':
            if (typeof value !== 'number' || !Number.isFinite(value)) throw wrong('a finite number')
            return value
        case 'dec': {
            const t = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
            if (typeof t !== 'string' || !DEC.test(t)) throw wrong('a decimal')
            return t
        }
        case 'bit':
            if (typeof value !== 'boolean') throw wrong('a boolean')
            return value
        case 'odt':
            if (value instanceof Date) {
                if (!Number.isFinite(value.getTime())) throw wrong('a valid date')
                return value.toISOString()
            }
            return text(value)
        case 'strList':
            if (!Array.isArray(value)) throw wrong('a list of texts')
            return value.map(text)
        case 'json':
            if (typeof value !== 'object') throw wrong('an object')
            return value
        case 'geo': {
            const point = typeof value === 'object' && !Array.isArray(value) ? geoPoint(value) : undefined
            if (point === undefined) throw wrong('a point { lat, lon }, within ±90 and ±180')
            return { lat: point.lat, lon: point.lon }
        }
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
            // with an analyzer and no keyword subfield, a text searched by its analyzer
            return field.analyzer !== undefined && field.exact === field.path
                ? { type: 'text', analyzer: field.analyzer }
                : { type: 'keyword' }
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
            return field.mapping === undefined ? { type: 'flattened' } : { ...field.mapping }
        case 'geo':
            return { type: 'geo_point' }
    }
}

/** A partition by a stable hash of the value's text (32-bit FNV-1a): the default `of` of {@link Partitions}. */
export function partitionOf(count: number): (value: unknown) => number {
    return (value) => {
        const text = value instanceof Date ? value.toISOString() : String(value)
        let hash = 0x811c9dc5
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i)
            hash = Math.imul(hash, 0x01000193) >>> 0
        }
        return hash % count
    }
}
