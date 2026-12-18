/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The aggregations of a search, computed in memory over the documents that matched — or, inside a `nested` one, over
// the elements of their list — and answered in the shape Elasticsearch answers them. Orama has no aggregation of its
// own beyond the facets of a field; the executor reads the documents it keeps, as it reads the elements of a nested
// list. The request is compiled first, once: the condition of a `filter` over the documents becomes the set of the
// documents it matches (one Orama search), over the elements a test of one element (`ElementMatcher`). Then each
// aggregation runs over its rows, its buckets holding the rows of each group. Every answer is exact: one shard holds
// everything, so `terms` counts every group, `cardinality` counts every value, and `doc_count_error_upper_bound` is 0.

import { InvalidRequestException, Words } from 'wdc-persistence-domain'
import { SUM_OF_SCRIPT, type EsQuery } from 'wdc-persistence-elastic'

import { asList, unsupported, type Obj } from './clauses.js'
import { formatDate, parseDate } from './dates.js'
import { ElementMatcher, elementsOf } from './ElementMatcher.js'
import { present, textOf, valueAt, type IndexedField, type OramaIndex } from './OramaIndex.js'

/** A row an aggregation reads: a document, or an element of a nested list (`element`) in its document. */
export interface Row {
    readonly id: string
    readonly source: unknown
    readonly element?: unknown
}

/** What compiling the aggregations needs of the executor. */
export interface AggregationContext {
    readonly index: OramaIndex
    /** The ids of the documents of the index that a query matches. */
    documents(query: EsQuery): Promise<ReadonlySet<string>>
}

type Output = { [key: string]: unknown }

/** A value of a field as the aggregations compare it: a number (a date in epoch milliseconds), a text, a boolean. */
type Value = number | string | boolean

/** An aggregation ready to run over rows. */
interface Compiled {
    readonly name: string
    run(rows: readonly Row[]): Output
    /** A bucket aggregation of one bucket (`filter`, `missing`, `nested`): the aggregations it holds. */
    readonly inner?: readonly Compiled[]
    /** A metric: the number a `terms` orders its buckets by, from its output (`metric`: `sum` of a `stats`). */
    sortValue?(output: Output, metric: string | undefined): number
}

/** Where the rows are: the documents, or the elements of the nested list at that path. */
type Scope = string | undefined

/** The aggregations of a request, compiled: run over the documents that matched, all of them over the same rows. */
export interface Aggregation {
    run(rows: readonly Row[]): Output
    /**
     * Whether an answer depends on the order of the rows (a `top_hits`, whose ties keep it): then the rows come in the
     * order of the index; otherwise in any order, the answers the same.
     */
    readonly ordered: boolean
}

/** Compiles the aggregations of a request (`aggs`), over the documents. */
export async function compileAggregations(
    context: AggregationContext,
    aggs: { readonly [name: string]: object } | undefined
): Promise<Aggregation> {
    const compiled = await compileAll(context, aggs, undefined)
    return { run: (rows) => runAll(compiled, rows), ordered: holds(aggs, 'top_hits') }
}

/** Whether the aggregations, or those they hold, have one of a kind. */
function holds(aggs: { readonly [name: string]: object } | undefined, kind: string): boolean {
    return Object.values(aggs ?? {}).some((agg) => {
        const { aggs: sub, aggregations, ...rest } = agg as Obj & { aggs?: Obj; aggregations?: Obj }
        return kind in rest || holds((sub ?? aggregations) as { readonly [name: string]: object } | undefined, kind)
    })
}

function runAll(compiled: readonly Compiled[], rows: readonly Row[]): Output {
    const out: Output = {}
    for (const c of compiled) out[c.name] = c.run(rows)
    return out
}

/** A bucket: its rows counted, and the aggregations it holds run over them. */
function bucket(rows: readonly Row[], inner: readonly Compiled[], extra: Output = {}): Output {
    return { ...extra, doc_count: rows.length, ...runAll(inner, rows) }
}

async function compileAll(
    context: AggregationContext,
    aggs: { readonly [name: string]: object } | undefined,
    scope: Scope
): Promise<Compiled[]> {
    const out: Compiled[] = []
    for (const [name, agg] of Object.entries(aggs ?? {})) out.push(await compileOne(context, name, agg as Obj, scope))
    return out
}

const METRICS = new Set(['sum', 'avg', 'min', 'max', 'stats', 'value_count', 'cardinality', 'top_hits'])

async function compileOne(context: AggregationContext, name: string, agg: Obj, scope: Scope): Promise<Compiled> {
    const { aggs, aggregations, meta: _meta, ...rest } = agg as Obj & { aggs?: Obj; aggregations?: Obj }
    const entries = Object.entries(rest)
    if (entries.length !== 1) throw new InvalidRequestException(`the aggregation ${name} takes one kind`)
    const [kind, body] = entries[0]!
    const params = (body ?? {}) as Obj
    const sub = (aggs ?? aggregations) as { readonly [name: string]: object } | undefined
    if (METRICS.has(kind) && sub !== undefined && Object.keys(sub).length > 0) {
        throw new InvalidRequestException(`the ${kind} aggregation ${name} takes no sub-aggregation`)
    }
    const inner = () => compileAll(context, sub, scope)
    switch (kind) {
        case 'filter': {
            const test = await rowTest(context, params as EsQuery, scope)
            const held = await inner()
            return { name, inner: held, run: (rows) => bucket(rows.filter(test), held) }
        }
        case 'filters':
            return filtersAgg(context, name, params, scope, await inner())
        case 'missing': {
            const field = fieldOf(context.index, params['field'], scope, 'missing')
            const held = await inner()
            return {
                name,
                inner: held,
                run: (rows) =>
                    bucket(
                        rows.filter((r) => valuesOf(field, r).length === 0),
                        held
                    )
            }
        }
        case 'nested': {
            const path = String(params['path'])
            const list = context.index.field(path)
            if (list === undefined || list.kind !== 'nested') {
                throw new InvalidRequestException(`[nested] ${path} is not a nested list of ${context.index.name}`)
            }
            if (scope !== undefined || list.list !== undefined) {
                throw unsupported(`the nested aggregation over ${path}, inside the nested list ${scope ?? list.list}`)
            }
            const held = await compileAll(context, sub, path)
            return {
                name,
                inner: held,
                run: (rows) =>
                    bucket(
                        rows.flatMap((r) => elementsOf(r.source, path).map((element) => ({ ...r, element }))),
                        held
                    )
            }
        }
        case 'terms':
            return termsAgg(context, name, params, scope, await inner())
        case 'composite':
            return compositeAgg(context, name, params, scope, await inner())
        case 'date_histogram':
            return histogramAgg(context, name, params, scope, await inner())
        case 'sum':
        case 'avg':
        case 'min':
        case 'max':
        case 'stats':
            return numericMetric(context, name, kind, params, scope)
        case 'value_count':
        case 'cardinality':
            return countMetric(context, name, kind, params, scope)
        case 'top_hits':
            return topHits(context, name, params, scope)
        default:
            // reverse_nested, multi_terms, geotile_grid, histogram, range, percentiles, scripted_metric, pipelines…
            throw unsupported(`the ${kind} aggregation (${name})`)
    }
}

/** The test of a row by a query: over the documents, the set of those it matches; over the elements, one element's. */
async function rowTest(context: AggregationContext, query: EsQuery, scope: Scope): Promise<(row: Row) => boolean> {
    if (scope === undefined) {
        const ids = await context.documents(query)
        return (row) => ids.has(row.id)
    }
    const test = new ElementMatcher(context.index, scope).compile(query)
    return (row) => test(row.element)
}

// :: Fields and their values

/** A field an aggregation reads; `undefined` for one the index does not map, which has no value, as in Elasticsearch. */
function fieldOf(index: OramaIndex, path: unknown, scope: Scope, what: string): IndexedField | undefined {
    if (typeof path !== 'string') throw new InvalidRequestException(`the ${what} aggregation needs a field`)
    const field = index.field(path)
    if (field === undefined) return undefined
    if (field.kind === 'nested' || field.kind === 'other' || field.kind === 'text' || field.kind === 'words') {
        throw unsupported(`the ${what} aggregation over the ${field.kind} field ${path}`)
    }
    // a field of a nested list has no value outside its list, nor a field of the document inside it
    return field.list === scope ? field : undefined
}

/** A value of a field as it compares: a number rounded to its scale, a date in epoch milliseconds, a text. */
function typed(field: IndexedField, raw: unknown): Value {
    switch (field.kind) {
        case 'number': {
            const n = typeof raw === 'number' ? raw : Number(raw)
            return field.factor === undefined ? n : Math.round(n * field.factor) / field.factor
        }
        case 'date':
            return parseDate(raw, field.format, field.path)
        case 'boolean':
            return raw === true || raw === 'true'
        case 'sort':
            // the normalizer of the library's orders: case and accents aside
            return Words.fold(textOf(raw))
        default:
            return textOf(raw)
    }
}

/** The raw value of a field in a row: of the element inside a nested list, of the document outside. */
function rawOf(field: IndexedField, row: Row): unknown {
    return field.list === undefined ? valueAt(row.source, field.source) : valueAt(row.element, field.inner!)
}

/** The values of a field in a row, each one apart: of the element inside a nested list, of the document outside. */
function valuesOf(field: IndexedField | undefined, row: Row): Value[] {
    if (field === undefined) return []
    const raw = rawOf(field, row)
    if (raw === null || raw === undefined) return []
    if (!Array.isArray(raw)) return [typed(field, raw)]
    return raw.filter(present).map((v) => typed(field, v))
}

/**
 * Each value of a field in a row once (a keyword's values are a set, as its doc values are), or `missing` for a row
 * with none if given: a single value with no list made, as most are.
 */
function eachDistinct(
    field: IndexedField | undefined,
    row: Row,
    missing: Value | undefined,
    visit: (value: Value) => void
): void {
    const raw = field === undefined ? undefined : rawOf(field, row)
    if (raw !== null && raw !== undefined && !Array.isArray(raw)) {
        visit(typed(field!, raw))
        return
    }
    const values = distinct(valuesOf(field, row))
    if (values.length === 0) {
        if (missing !== undefined) visit(missing)
        return
    }
    for (const v of values) visit(v)
}

/** The values of a row, each once: a keyword's values are a set, as its doc values are. */
function distinct(values: Value[]): Value[] {
    return values.length < 2 ? values : [...new Set(values)]
}

function compareText(a: string, b: string): number {
    // by code point, as Elasticsearch orders keywords (their UTF-8 bytes): not by UTF-16 unit
    const ai = a[Symbol.iterator]()
    const bi = b[Symbol.iterator]()
    for (;;) {
        const x = ai.next()
        const y = bi.next()
        if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1
        const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!
        if (d !== 0) return d
    }
}

function compareValues(a: Value, b: Value): number {
    if (typeof a === 'string' && typeof b === 'string') return compareText(a, b)
    const x = Number(a)
    const y = Number(b)
    return x < y ? -1 : x > y ? 1 : 0
}

/** A value as a bucket's key in a `terms`: a number, a boolean 1 or 0, a date in epoch milliseconds with its text. */
function termsKey(field: IndexedField, value: Value, format: string | undefined): Output {
    switch (field.kind) {
        case 'boolean':
            return { key: value === true ? 1 : 0, key_as_string: String(value) }
        case 'date':
            return { key: value, key_as_string: formatDate(value as number, format ?? field.format) }
        default:
            return { key: value }
    }
}

/** A stable hash of a key's text, for the partitions of a `terms` (`include: { partition, num_partitions }`). */
function hash(text: string): number {
    let h = 0x811c9dc5
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i)
        h = Math.imul(h, 0x01000193) >>> 0
    }
    return h
}

/** A group of a `terms`: its key, how many rows it has, and the rows themselves when aggregations read them. */
interface Group {
    readonly key: Value
    count: number
    readonly held: Row[] | undefined
}

/**
 * The groups of the values of a field, in one pass over the rows: a row once per value it has; a row with none, under
 * `missing` if given. The rows of each group are kept only when `keep` (aggregations below read them); otherwise
 * each group is a count.
 */
function groupRows(field: IndexedField | undefined, rows: readonly Row[], missing: Value | undefined, keep: boolean) {
    const groups = new Map<Value, Group>()
    let row: Row
    const visit = (key: Value) => {
        const group = groups.get(key)
        if (group === undefined) groups.set(key, { key, count: 1, held: keep ? [row] : undefined })
        else {
            group.count++
            group.held?.push(row)
        }
    }
    for (row of rows) eachDistinct(field, row, missing, visit)
    return groups
}

// :: Bucket aggregations

const TERMS_KINDS = new Set(['keyword', 'number', 'date', 'boolean'])

/** The parameters an aggregation takes; any other is refused by name, never ignored. */
function onlyKnown(kind: string, name: string, params: Obj, known: readonly string[]): void {
    for (const key of Object.keys(params)) {
        if (!known.includes(key)) throw unsupported(`the ${kind} aggregation (${name}) with ${key}`)
    }
}

type Direction = 'asc' | 'desc'

/** The order of a `terms`: its keys as given, with the key ascending as the last tie-break, as Elasticsearch adds it. */
function termsOrder(order: unknown): { path: string; dir: Direction }[] {
    const list = order === undefined ? [{ _count: 'desc' }] : asList(order)
    const keys = list.map((o) => {
        const entries = Object.entries(o as Obj)
        if (entries.length !== 1) throw new InvalidRequestException('a terms order takes one key per clause')
        const [path, dir] = entries[0]!
        if (dir !== 'asc' && dir !== 'desc') throw new InvalidRequestException(`a terms order ${String(dir)}`)
        return { path: path === '_term' ? '_key' : path, dir: dir as Direction }
    })
    if (!keys.some((k) => k.path === '_key')) keys.push({ path: '_key', dir: 'asc' })
    return keys
}

/**
 * The number a bucket orders by, at a path of its aggregations: `_count`, a metric (`s0`, `s0.sum`), or through
 * aggregations of one bucket (`f1>s0.sum`, `f1>_count`).
 */
function orderValue(inner: readonly Compiled[], path: string): (out: Output) => number {
    const at = path.indexOf('>')
    const head = at < 0 ? path : path.slice(0, at)
    if (head === '_count' && at < 0) return (out) => out['doc_count'] as number
    const dot = head.indexOf('.')
    const name = dot < 0 ? head : head.slice(0, dot)
    const metric = dot < 0 ? undefined : head.slice(dot + 1)
    const agg = inner.find((c) => c.name === name)
    if (agg === undefined) throw new InvalidRequestException(`no aggregation ${name} to order the buckets by (${path})`)
    if (at >= 0) {
        if (agg.inner === undefined) {
            throw new InvalidRequestException(`the order ${path} goes through ${name}, which is not of one bucket`)
        }
        const next = orderValue(agg.inner, path.slice(at + 1))
        return (out) => next(out[name] as Output)
    }
    if (agg.sortValue !== undefined) {
        const sortValue = agg.sortValue.bind(agg)
        return (out) => sortValue(out[name] as Output, metric)
    }
    if (agg.inner !== undefined && metric === undefined) return (out) => (out[name] as Output)['doc_count'] as number
    throw new InvalidRequestException(`the buckets cannot be ordered by ${path}: ${name} holds many buckets`)
}

/** Numbers compared as Elasticsearch's `Double.compare`: NaN (an average of nothing) above every number. */
function compareNumbers(a: number, b: number): number {
    if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) === Number.isNaN(b) ? 0 : Number.isNaN(a) ? 1 : -1
    return a < b ? -1 : a > b ? 1 : 0
}

function termsAgg(
    context: AggregationContext,
    name: string,
    params: Obj,
    scope: Scope,
    inner: readonly Compiled[]
): Compiled {
    onlyKnown('terms', name, params, [
        'field',
        'size',
        'shard_size',
        'order',
        'missing',
        'include',
        'format',
        'min_doc_count',
        'shard_min_doc_count',
        'execution_hint',
        'collect_mode',
        'show_term_doc_count_error'
    ])
    const field = fieldOf(context.index, params['field'], scope, 'terms')
    if (field !== undefined && !TERMS_KINDS.has(field.kind)) {
        throw unsupported(`a terms aggregation over the ${field.kind} field ${field.path}`)
    }
    const size = params['size'] === undefined ? 10 : Number(params['size'])
    if (!Number.isInteger(size) || size < 0) throw new InvalidRequestException(`a terms size of ${String(size)}`)
    const minCount = params['min_doc_count'] === undefined ? 1 : Number(params['min_doc_count'])
    if (minCount < 1)
        throw unsupported(`a terms aggregation with min_doc_count ${minCount} (the groups of no document)`)
    const include = params['include'] as { partition?: unknown; num_partitions?: unknown } | undefined
    if (
        include !== undefined &&
        (typeof include !== 'object' || Array.isArray(include) || !('num_partitions' in include))
    )
        throw unsupported(`a terms include other than partitions (${name})`)
    const partitions = include === undefined ? undefined : Number(include.num_partitions)
    const partition = include === undefined ? undefined : Number(include.partition)
    const format = typeof params['format'] === 'string' ? params['format'] : undefined
    const missing = params['missing'] === undefined || field === undefined ? undefined : typed(field, params['missing'])
    const order = termsOrder(params['order']).map((o) => ({
        ...o,
        value: o.path === '_key' ? undefined : orderValue(inner, o.path)
    }))
    // an order by an aggregation it holds needs them over every bucket; otherwise only over those kept
    const byInner = order.some((o) => o.value !== undefined && o.path !== '_count')
    return {
        name,
        run(rows) {
            const groups = groupRows(field, rows, missing, inner.length > 0)
            let buckets = [...groups.values()].map(({ key, count, held }) => ({
                key,
                count,
                held: held ?? [],
                out: { ...termsKey(field!, key, format), doc_count: count } as Output
            }))
            if (partitions !== undefined) {
                buckets = buckets.filter((b) => hash(textOf(b.key)) % partitions === partition)
            }
            buckets = buckets.filter((b) => b.count >= minCount)
            if (byInner) for (const b of buckets) Object.assign(b.out, runAll(inner, b.held))
            buckets.sort((a, b) => {
                for (const o of order) {
                    const d =
                        o.value === undefined
                            ? compareValues(a.key, b.key)
                            : compareNumbers(o.value(a.out), o.value(b.out))
                    if (d !== 0) return o.dir === 'asc' ? d : -d
                }
                return 0
            })
            const kept = buckets.slice(0, size)
            if (!byInner) for (const b of kept) Object.assign(b.out, runAll(inner, b.held))
            const other = buckets.slice(size).reduce((n, b) => n + b.count, 0)
            return { doc_count_error_upper_bound: 0, sum_other_doc_count: other, buckets: kept.map((b) => b.out) }
        }
    }
}

async function filtersAgg(
    context: AggregationContext,
    name: string,
    params: Obj,
    scope: Scope,
    inner: readonly Compiled[]
): Promise<Compiled> {
    onlyKnown('filters', name, params, ['filters', 'other_bucket', 'other_bucket_key'])
    const given = params['filters']
    const keyed = !Array.isArray(given)
    const named = keyed
        ? Object.entries((given ?? {}) as Obj)
        : (given as unknown[]).map((q, i) => [String(i), q] as const)
    const tests = await Promise.all(named.map(([, q]) => rowTest(context, q as EsQuery, scope)))
    const otherKey = typeof params['other_bucket_key'] === 'string' ? params['other_bucket_key'] : undefined
    const other = params['other_bucket'] === true || otherKey !== undefined
    return {
        name,
        run(rows) {
            const buckets = named.map(([key], i) => [key, bucket(rows.filter(tests[i]!), inner)] as const)
            if (other) {
                const rest = rows.filter((r) => !tests.some((t) => t(r)))
                buckets.push([otherKey ?? '_other_', bucket(rest, inner)])
            }
            return { buckets: keyed ? Object.fromEntries(buckets) : buckets.map(([, b]) => b) }
        }
    }
}

// :: Dates

const DAY = 86_400_000

/** The start of a value's period, and of the next one, in UTC. */
interface Interval {
    floor(ms: number): number
    next(start: number): number
}

const CALENDAR: { readonly [unit: string]: Interval } = (() => {
    const fixed = (size: number): Interval => ({
        floor: (ms) => Math.floor(ms / size) * size,
        next: (start) => start + size
    })
    const months = (count: number): Interval => ({
        floor(ms) {
            const d = new Date(ms)
            const month = d.getUTCFullYear() * 12 + d.getUTCMonth()
            const start = month - (((month % count) + count) % count)
            return Date.UTC(Math.floor(start / 12), start % 12, 1)
        },
        next(start) {
            const d = new Date(start)
            return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + count, 1)
        }
    })
    const week: Interval = {
        // a week starts on Monday, as ISO's (1970-01-01 was a Thursday)
        floor: (ms) => Math.floor((ms - 4 * DAY) / (7 * DAY)) * 7 * DAY + 4 * DAY,
        next: (start) => start + 7 * DAY
    }
    const units: { [unit: string]: Interval } = {
        minute: fixed(60_000),
        hour: fixed(3_600_000),
        day: fixed(DAY),
        week,
        month: months(1),
        quarter: months(3),
        year: months(12)
    }
    for (const [short, long] of [
        ['1m', 'minute'],
        ['1h', 'hour'],
        ['1d', 'day'],
        ['1w', 'week'],
        ['1M', 'month'],
        ['1q', 'quarter'],
        ['1y', 'year']
    ] as const) {
        units[short] = units[long]!
    }
    return units
})()

const FIXED_UNITS: { readonly [unit: string]: number } = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: DAY }

const UTC_ZONES = new Set(['UTC', 'Z', '+00:00', '-00:00', 'Etc/UTC', 'GMT', '+0000'])

/** The interval of a `date_histogram` (or its source in a composite), in UTC. */
function intervalOf(kind: string, name: string, params: Obj): Interval {
    const zone = params['time_zone']
    if (zone !== undefined && !UTC_ZONES.has(textOf(zone))) {
        throw unsupported(`a ${kind} in the time zone ${textOf(zone)} (${name}): the periods are of UTC`)
    }
    const offset = params['offset']
    if (offset !== undefined && offset !== 0 && offset !== '0' && offset !== '+0d') {
        throw unsupported(`a ${kind} with an offset (${name})`)
    }
    if (params['interval'] !== undefined) throw unsupported(`a ${kind} with interval (${name}): calendar or fixed`)
    const calendar = params['calendar_interval']
    if (calendar !== undefined) {
        const interval = CALENDAR[textOf(calendar)]
        if (interval === undefined) throw new InvalidRequestException(`the calendar interval ${textOf(calendar)}`)
        return interval
    }
    const fixed = /^(\d+)(ms|s|m|h|d)$/.exec(textOf(params['fixed_interval'] ?? ''))
    if (fixed === null) {
        throw new InvalidRequestException(`the ${kind} ${name} needs a calendar_interval or a fixed_interval`)
    }
    const size = Number(fixed[1]) * FIXED_UNITS[fixed[2]!]!
    if (size < 1) throw new InvalidRequestException(`the fixed interval ${fixed[0]}`)
    return { floor: (ms) => Math.floor(ms / size) * size, next: (start) => start + size }
}

/** A field a date histogram reads: a date, or a number of epoch milliseconds. */
function dateField(context: AggregationContext, params: Obj, scope: Scope, kind: string): IndexedField | undefined {
    const field = fieldOf(context.index, params['field'], scope, kind)
    if (field !== undefined && field.kind !== 'date' && field.kind !== 'number') {
        throw new InvalidRequestException(`a ${kind} over the ${field.kind} field ${field.path}`)
    }
    return field
}

function histogramAgg(
    context: AggregationContext,
    name: string,
    params: Obj,
    scope: Scope,
    inner: readonly Compiled[]
): Compiled {
    onlyKnown('date_histogram', name, params, [
        'field',
        'calendar_interval',
        'fixed_interval',
        'interval',
        'format',
        'min_doc_count',
        'time_zone',
        'offset',
        'missing',
        'order'
    ])
    const field = dateField(context, params, scope, 'date_histogram')
    const interval = intervalOf('date_histogram', name, params)
    const order = params['order'] as Obj | undefined
    if (order !== undefined && !(Object.keys(order).length === 1 && order['_key'] === 'asc')) {
        throw unsupported(`a date_histogram order other than by _key ascending (${name})`)
    }
    const format = typeof params['format'] === 'string' ? params['format'] : field?.format
    const minCount = params['min_doc_count'] === undefined ? 0 : Number(params['min_doc_count'])
    const missing = params['missing'] === undefined || field === undefined ? undefined : typed(field, params['missing'])
    return {
        name,
        run(rows) {
            const groups = new Map<number, Row[]>()
            for (const row of rows) {
                let values = valuesOf(field, row)
                if (values.length === 0 && missing !== undefined) values = [missing]
                // a row once per period it has a value in
                for (const start of distinct(values.map((v) => interval.floor(v as number)))) {
                    const list = groups.get(start as number)
                    if (list === undefined) groups.set(start as number, [row])
                    else list.push(row)
                }
            }
            let starts = [...groups.keys()].sort((a, b) => a - b)
            // with min_doc_count 0, the periods between the first and the last are there, empty
            if (minCount === 0 && starts.length > 1) {
                const all: number[] = []
                for (let at = starts[0]!; at <= starts.at(-1)!; at = interval.next(at)) all.push(at)
                starts = all
            }
            const buckets = starts
                .map((start) => ({ start, held: groups.get(start) ?? [] }))
                .filter((b) => b.held.length >= minCount)
                .map((b) => bucket(b.held, inner, { key_as_string: formatDate(b.start, format), key: b.start }))
            return { buckets }
        }
    }
}

// :: The composite aggregation

interface Source {
    readonly name: string
    readonly field: IndexedField | undefined
    readonly missingBucket: boolean
    readonly desc: boolean
    /** Nulls first: by default ascending, last descending. */
    readonly nullsFirst: boolean
    /** The key of a row's value: a date histogram's period. */
    readonly keyOf: (value: Value) => Value
    /** A key as the bucket gives it, and back from the bucket's `after`. */
    readonly write: (key: Value) => unknown
    readonly read: (written: unknown) => Value
}

function compositeSource(context: AggregationContext, spec: Obj, scope: Scope, name: string): Source {
    const entries = Object.entries(spec)
    if (entries.length !== 1) throw new InvalidRequestException(`a source of the composite ${name} takes one name`)
    const [sourceName, def] = entries[0]!
    const kinds = Object.entries(def as Obj)
    if (kinds.length !== 1) throw new InvalidRequestException(`the source ${sourceName} takes one kind`)
    const [kind, body] = kinds[0]!
    const params = (body ?? {}) as Obj
    const desc = params['order'] === 'desc'
    const missingOrder = params['missing_order'] ?? 'default'
    const common = {
        name: sourceName,
        missingBucket: params['missing_bucket'] === true,
        desc,
        nullsFirst: missingOrder === 'default' ? !desc : missingOrder === 'first'
    }
    const format = typeof params['format'] === 'string' ? params['format'] : undefined
    if (kind === 'terms') {
        onlyKnown('composite terms', sourceName, params, [
            'field',
            'missing_bucket',
            'missing_order',
            'order',
            'format'
        ])
        const field = fieldOf(context.index, params['field'], scope, 'composite terms')
        if (field !== undefined && !TERMS_KINDS.has(field.kind)) {
            throw unsupported(`a composite terms over the ${field.kind} field ${field.path}`)
        }
        const date = field?.kind === 'date'
        return {
            ...common,
            field,
            keyOf: (v) => v,
            write: (key) => (date && format !== undefined ? formatDate(key as number, format) : key),
            read: (written) =>
                field === undefined
                    ? (written as Value)
                    : date && format !== undefined
                      ? parseDate(written, format, field.path)
                      : typed(field, written)
        }
    }
    if (kind === 'date_histogram') {
        onlyKnown('composite date_histogram', sourceName, params, [
            'field',
            'calendar_interval',
            'fixed_interval',
            'interval',
            'format',
            'missing_bucket',
            'missing_order',
            'order',
            'time_zone',
            'offset'
        ])
        const field = dateField(context, params, scope, 'composite date_histogram')
        const interval = intervalOf('composite date_histogram', sourceName, params)
        return {
            ...common,
            field,
            keyOf: (v) => interval.floor(v as number),
            write: (key) => (format === undefined ? key : formatDate(key as number, format)),
            read: (written) =>
                typeof written === 'number' || format === undefined
                    ? Number(written)
                    : parseDate(written, format, sourceName)
        }
    }
    // geotile_grid, histogram: Orama keeps no point, and the library sends no histogram
    throw unsupported(`a composite source ${kind} (${sourceName})`)
}

function compositeAgg(
    context: AggregationContext,
    name: string,
    params: Obj,
    scope: Scope,
    inner: readonly Compiled[]
): Compiled {
    onlyKnown('composite', name, params, ['size', 'sources', 'after'])
    const sources = asList(params['sources'] ?? []).map((s) => compositeSource(context, s as Obj, scope, name))
    if (sources.length === 0) throw new InvalidRequestException(`the composite ${name} needs a source`)
    const size = params['size'] === undefined ? 10 : Number(params['size'])
    if (!Number.isInteger(size) || size < 1) throw new InvalidRequestException(`a composite size of ${String(size)}`)
    const afterGiven = params['after'] as Obj | undefined
    const after =
        afterGiven === undefined
            ? undefined
            : sources.map((s) => {
                  const v = afterGiven[s.name]
                  return v === null || v === undefined ? null : s.read(v)
              })
    const compareKeys = (a: readonly (Value | null)[], b: readonly (Value | null)[]) => {
        for (let i = 0; i < sources.length; i++) {
            const s = sources[i]!
            const x = a[i] ?? null
            const y = b[i] ?? null
            if (x === null || y === null) {
                if (x === y) continue
                return (x === null) === s.nullsFirst ? -1 : 1
            }
            const d = compareValues(x, y)
            if (d !== 0) return s.desc ? -d : d
        }
        return 0
    }
    return {
        name,
        run(rows) {
            const groups = new Map<string, { key: (Value | null)[]; held: Row[] }>()
            for (const row of rows) {
                // the keys of a row: one per value of each source, every combination
                let combos: (Value | null)[][] = [[]]
                for (const s of sources) {
                    const keys = distinct(valuesOf(s.field, row).map(s.keyOf))
                    if (keys.length === 0 && !s.missingBucket) {
                        combos = []
                        break
                    }
                    const options: (Value | null)[] = keys.length === 0 ? [null] : keys
                    combos = combos.flatMap((c) => options.map((k) => [...c, k]))
                }
                for (const key of combos) {
                    const id = JSON.stringify(key)
                    const group = groups.get(id)
                    if (group === undefined) groups.set(id, { key, held: [row] })
                    else group.held.push(row)
                }
            }
            let ordered = [...groups.values()].sort((a, b) => compareKeys(a.key, b.key))
            if (after !== undefined) ordered = ordered.filter((g) => compareKeys(g.key, after) > 0)
            const page = ordered.slice(0, size)
            const written = (key: readonly (Value | null)[]) =>
                Object.fromEntries(sources.map((s, i) => [s.name, key[i] === null ? null : s.write(key[i]!)]))
            const buckets = page.map((g) => bucket(g.held, inner, { key: written(g.key) }))
            return {
                ...(page.length === 0 ? {} : { after_key: written(page.at(-1)!.key) }),
                buckets
            }
        }
    }
}

// :: Metrics

/** Adds numbers as Elasticsearch's sums do: compensated (Kahan), so the order of the rows changes nothing visible. */
class Sum {
    value = 0
    #compensation = 0
    add(n: number): void {
        const y = n - this.#compensation
        const t = this.value + y
        this.#compensation = t - this.value - y
        this.value = t
    }
}

/** The numbers a metric reads in a row: the values of its field, or of the `sumOf` script. */
function numbersOf(context: AggregationContext, name: string, kind: string, params: Obj, scope: Scope) {
    const script = params['script'] as { source?: unknown; params?: { fields?: unknown } } | undefined
    if (script !== undefined) {
        const fields = script.params?.fields
        if (params['field'] !== undefined || script.source !== SUM_OF_SCRIPT || !Array.isArray(fields)) {
            throw unsupported(`a script in the ${kind} aggregation (${name}): Orama runs no Painless`)
        }
        const read = fields.map((f) => numericField(context, f, scope, kind))
        // the sum of the fields of a row, those without a value aside; none with a value, no value
        return {
            field: undefined,
            numbers: (row: Row): number[] => {
                let total = 0
                let any = false
                for (const f of read) {
                    for (const v of valuesOf(f, row)) {
                        total += v as number
                        any = true
                    }
                }
                return any ? [total] : []
            }
        }
    }
    const field = numericField(context, params['field'], scope, kind)
    return { field, numbers: (row: Row) => valuesOf(field, row) as number[] }
}

function numericField(
    context: AggregationContext,
    path: unknown,
    scope: Scope,
    kind: string
): IndexedField | undefined {
    const field = fieldOf(context.index, path, scope, kind)
    if (field !== undefined && field.kind !== 'number' && field.kind !== 'date' && field.kind !== 'boolean') {
        throw new InvalidRequestException(`the ${kind} aggregation over the ${field.kind} field ${field.path}`)
    }
    return field
}

function numericMetric(context: AggregationContext, name: string, kind: string, params: Obj, scope: Scope): Compiled {
    onlyKnown(kind, name, params, ['field', 'script', 'format'])
    const { field, numbers } = numbersOf(context, name, kind, params, scope)
    const format = typeof params['format'] === 'string' ? params['format'] : field?.format
    const date = field?.kind === 'date'
    const asString = (v: number | null): Output =>
        v === null || (!date && params['format'] === undefined) ? {} : { value_as_string: formatDate(v, format) }
    const read = (rows: readonly Row[]) => {
        const sum = new Sum()
        let count = 0
        let min = Infinity
        let max = -Infinity
        for (const row of rows) {
            for (const n of numbers(row)) {
                sum.add(n)
                count++
                if (n < min) min = n
                if (n > max) max = n
            }
        }
        return { sum: sum.value, count, min, max }
    }
    switch (kind) {
        case 'sum':
            return {
                name,
                run: (rows) => ({ value: read(rows).sum }),
                sortValue: (out) => out['value'] as number
            }
        case 'avg':
            return {
                name,
                run(rows) {
                    const r = read(rows)
                    return r.count === 0 ? { value: null } : { value: r.sum / r.count }
                },
                sortValue: (out) => (out['value'] as number | null) ?? NaN
            }
        case 'min':
        case 'max':
            return {
                name,
                run(rows) {
                    const r = read(rows)
                    const value = r.count === 0 ? null : kind === 'min' ? r.min : r.max
                    return { value, ...asString(value) }
                },
                sortValue: (out) => (out['value'] as number | null) ?? (kind === 'min' ? Infinity : -Infinity)
            }
        default:
            return {
                name,
                run(rows) {
                    const r = read(rows)
                    if (r.count === 0) return { count: 0, min: null, max: null, avg: null, sum: 0 }
                    return {
                        count: r.count,
                        min: r.min,
                        max: r.max,
                        avg: r.sum / r.count,
                        sum: r.sum,
                        ...(date || params['format'] !== undefined
                            ? {
                                  min_as_string: formatDate(r.min, format),
                                  max_as_string: formatDate(r.max, format),
                                  avg_as_string: formatDate(r.sum / r.count, format),
                                  sum_as_string: formatDate(r.sum, format)
                              }
                            : {})
                    }
                },
                sortValue(out, metric) {
                    switch (metric) {
                        case 'count':
                        case 'sum':
                            return out[metric] as number
                        case 'min':
                            return (out['min'] as number | null) ?? Infinity
                        case 'max':
                            return (out['max'] as number | null) ?? -Infinity
                        case 'avg':
                            return (out['avg'] as number | null) ?? NaN
                        default:
                            throw new InvalidRequestException(`the stats ${name} has no ${String(metric)} to order by`)
                    }
                }
            }
    }
}

function countMetric(context: AggregationContext, name: string, kind: string, params: Obj, scope: Scope): Compiled {
    // the precision of a cardinality is Elasticsearch's approximation: in memory, every value is counted
    onlyKnown(kind, name, params, ['field', 'precision_threshold'])
    const field = fieldOf(context.index, params['field'], scope, kind)
    return {
        name,
        run(rows) {
            if (kind === 'value_count') return { value: rows.reduce((n, r) => n + valuesOf(field, r).length, 0) }
            const seen = new Set<Value>()
            for (const row of rows) for (const v of valuesOf(field, row)) seen.add(v)
            return { value: seen.size }
        },
        sortValue: (out) => out['value'] as number
    }
}

/** A value of `docvalue_fields`: a date in its format, a boolean as such, a number, a text. */
function docValue(field: IndexedField, value: Value, format: string | undefined): unknown {
    return field.kind === 'date' ? formatDate(value as number, format ?? field.format) : value
}

function topHits(context: AggregationContext, name: string, params: Obj, scope: Scope): Compiled {
    onlyKnown('top_hits', name, params, ['size', 'from', 'sort', '_source', 'docvalue_fields'])
    if (params['_source'] !== false) {
        throw unsupported(`a top_hits that reads the _source (${name}): its docvalue_fields only`)
    }
    const size = params['size'] === undefined ? 3 : Number(params['size'])
    const from = params['from'] === undefined ? 0 : Number(params['from'])
    const sort = asList(params['sort'] ?? []).map((clause) => {
        const [path, spec] =
            typeof clause === 'string' ? [clause, 'asc'] : (Object.entries(clause as Obj)[0] ?? ['', undefined])
        const order = typeof spec === 'string' ? spec : (spec as Obj | undefined)?.['order']
        const other = typeof spec === 'object' && spec !== null ? Object.keys(spec).filter((k) => k !== 'order') : []
        if (path.startsWith('_') || other.length > 0)
            throw unsupported(`a top_hits sort by ${path} ${other.join(', ')}`)
        const field = fieldOf(context.index, path, scope, 'top_hits sort')
        return { path, field, desc: order === 'desc' }
    })
    const fields = asList(params['docvalue_fields'] ?? []).map((f) => {
        const spec = typeof f === 'string' ? { field: f } : (f as { field?: unknown; format?: unknown })
        const path = String(spec.field)
        return {
            path,
            field: fieldOf(context.index, path, scope, 'top_hits docvalue_fields'),
            format: typeof spec.format === 'string' ? spec.format : undefined
        }
    })
    // a row's value for a sort key: the least ascending, the greatest descending; none goes last
    const keyOf = (row: Row, s: (typeof sort)[number]): Value | null => {
        const values = valuesOf(s.field, row)
        if (values.length === 0) return null
        return values.reduce((best, v) => (compareValues(v, best) * (s.desc ? -1 : 1) < 0 ? v : best))
    }
    return {
        name,
        run(rows) {
            const keyed = rows.map((row) => ({ row, keys: sort.map((s) => keyOf(row, s)) }))
            keyed.sort((a, b) => {
                for (let i = 0; i < sort.length; i++) {
                    const x = a.keys[i] ?? null
                    const y = b.keys[i] ?? null
                    if (x === null || y === null) {
                        if (x === y) continue
                        return x === null ? 1 : -1
                    }
                    const d = compareValues(x, y)
                    if (d !== 0) return sort[i]!.desc ? -d : d
                }
                return 0
            })
            const hits = keyed.slice(from, from + size).map(({ row, keys }) => {
                const values: { [field: string]: unknown[] } = {}
                for (const f of fields) {
                    if (f.field === undefined) continue
                    const own = distinct(valuesOf(f.field, row)).sort(compareValues)
                    if (own.length > 0) values[f.path] = own.map((v) => docValue(f.field!, v, f.format))
                }
                return {
                    _index: context.index.name,
                    _id: row.id,
                    _score: null,
                    ...(Object.keys(values).length === 0 ? {} : { fields: values }),
                    ...(sort.length === 0 ? {} : { sort: keys })
                }
            })
            return { hits: { total: { value: rows.length, relation: 'eq' }, max_score: null, hits } }
        }
    }
}
