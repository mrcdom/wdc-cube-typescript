/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { search as oramaSearch } from '@orama/orama'
import {
    ConcurrentUpdateException,
    ConstraintViolationException,
    InvalidRequestException,
    UnsupportedOperationException,
    Words
} from 'wdc-persistence-domain'
import type {
    EsBulkItem,
    EsExecutor,
    EsHit,
    EsQuery,
    EsSearchRequest,
    EsSearchResponse,
    EsSortClause,
    EsVersion,
    EsWriteResult
} from 'wdc-persistence-elastic'

import { parseDate } from './dates.js'
import { BACKEND, KEY, OramaIndex, present, textOf, valueAt, type IndexedField, type Stored } from './OramaIndex.js'

/** The options of {@link oramaExecutor}. */
export interface OramaExecutorOptions {
    /** The most documents an index holds; a write past it is refused. 5 000 by default: Orama keeps it all in memory. */
    readonly maxDocuments?: number
}

const PRIMARY_TERM = 1

function unsupported(feature: string): UnsupportedOperationException {
    return new UnsupportedOperationException(feature, BACKEND)
}

// :: Conditions — Orama's `where`, with every document and no document apart (Orama has no literal for them)

type Where = { readonly [key: string]: unknown }
type Cond = true | false | Where

function and(conds: readonly Cond[]): Cond {
    if (conds.includes(false)) return false
    const useful = conds.filter((c): c is Where => c !== true)
    return useful.length === 0 ? true : useful.length === 1 ? useful[0]! : { and: useful }
}

function or(conds: readonly Cond[]): Cond {
    if (conds.includes(true)) return true
    const useful = conds.filter((c): c is Where => c !== false)
    return useful.length === 0 ? false : useful.length === 1 ? useful[0]! : { or: useful }
}

function not(cond: Cond): Cond {
    return cond === true ? false : cond === false ? true : { not: cond }
}

type Obj = { readonly [key: string]: unknown }

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value])

/** The single field and its parameters of a clause such as `{ term: { field: value } }`. */
function single(body: unknown, clause: string): [string, unknown] {
    const entries = Object.entries((body ?? {}) as Obj)
    if (entries.length !== 1) throw new InvalidRequestException(`${clause} takes one field`)
    return entries[0]!
}

/** Translates the clauses the library sends into Orama's conditions; the word searches run on the way. */
class Translator {
    constructor(private readonly index: OramaIndex) {}

    #field(path: string): IndexedField | undefined {
        return this.index.field(path)
    }

    /** The condition of a value of a field: equal to it, as `term` compares. */
    #equal(field: IndexedField, value: unknown): Cond {
        switch (field.kind) {
            case 'keyword':
                return {
                    [field.prop!]: { containsAny: [textOf(value)] }
                }
            case 'number': {
                const n = Number(value)
                return Number.isFinite(n) ? { [field.prop!]: { eq: n } } : false
            }
            case 'date':
                return { [field.prop!]: { eq: parseDate(value, field.format, field.path) } }
            case 'boolean':
                return { [field.prop!]: value === true || value === 'true' }
            default:
                throw unsupported(`term on the ${field.kind} field ${field.path}`)
        }
    }

    #values(path: string, values: readonly unknown[]): Cond {
        if (path === '_id') return { [KEY]: { in: values.map(String) } }
        const field = this.#field(path)
        // a field the index does not map matches nothing, as in Elasticsearch
        if (field === undefined) return false
        if (field.kind === 'keyword') {
            return values.length === 0 ? false : { [field.prop!]: { containsAny: values.map(textOf) } }
        }
        return or(values.map((v) => this.#equal(field, v)))
    }

    #range(path: string, bounds: Obj): Cond {
        const field = this.#field(path)
        if (field === undefined) return false
        if (field.kind !== 'number' && field.kind !== 'date')
            throw unsupported(`range over the ${field.kind} field ${path}`)
        const format = typeof bounds['format'] === 'string' ? bounds['format'] : field.format
        const conds: Cond[] = []
        for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
            const bound = bounds[op]
            if (bound === undefined || bound === null) continue
            const n = field.kind === 'date' ? parseDate(bound, format, path) : Number(bound)
            conds.push({ [field.prop!]: { [op]: n } })
        }
        return and(conds)
    }

    /**
     * The documents whose folded value (a keyword subfield with the `wdc_sort` normalizer) passes the test: a prefix, or
     * a `*text*` wildcard, over the values the documents hold, folded as the normalizer folds them.
     */
    #folded(path: string, kind: string, test: (folded: string) => boolean): Cond {
        const field = this.#field(path)
        if (field === undefined) return false
        if (field.kind !== 'sort') throw unsupported(`${kind} on the ${field.kind} field ${path}`)
        const ids: string[] = []
        for (const [id, stored] of this.index.docs) {
            const raw = valueAt(stored.source, field.source)
            const values = Array.isArray(raw) ? raw : [raw]
            if (values.some((v) => present(v) && test(Words.fold(textOf(v))))) ids.push(id)
        }
        return ids.length === 0 ? false : { [KEY]: { in: ids } }
    }

    /** The documents whose words start with each word asked (`operator: and`) or with one of them (`or`). */
    async #words(path: string, body: unknown): Promise<Cond> {
        const field = this.#field(path)
        if (field === undefined) return false
        if (field.kind !== 'words') throw unsupported(`match on the ${field.kind} field ${path}`)
        const params = (typeof body === 'string' ? { query: body } : body) as { query?: unknown; operator?: string }
        const words = Words.split(textOf(params.query ?? ''))
        if (words.length === 0) return false
        const limit = Math.max(this.index.docs.size, 1)
        const sets: Set<string>[] = []
        // one search a word: Orama's own search of several words drops documents for a word of one letter
        for (const word of words) {
            const found = await oramaSearch(await this.index.database(), {
                term: word,
                properties: [field.prop!],
                limit,
                tolerance: 0
            })
            sets.push(new Set(found.hits.map((h) => h.id)))
        }
        const all = (params.operator ?? 'or').toLowerCase() === 'and'
        const ids = all
            ? [...sets[0]!].filter((id) => sets.every((s) => s.has(id)))
            : [...new Set(sets.flatMap((s) => [...s]))]
        return ids.length === 0 ? false : { [KEY]: { in: ids } }
    }

    async translate(query: EsQuery | undefined): Promise<Cond> {
        if (query === undefined) return true
        const entries = Object.entries(query as Obj)
        if (entries.length !== 1) throw new InvalidRequestException('a query clause takes one kind')
        const [kind, body] = entries[0]!
        switch (kind) {
            case 'match_all':
                return true
            case 'match_none':
                return false
            case 'bool':
                return this.#bool(body as Obj)
            case 'term': {
                const [path, value] = single(body, 'term')
                const params = typeof value === 'object' && value !== null ? (value as Obj) : { value }
                if (params['case_insensitive'] === true) throw unsupported('term with case_insensitive')
                return this.#values(path, [params['value']])
            }
            case 'terms': {
                const [path, values] = single(body, 'terms')
                return this.#values(path, asList(values))
            }
            case 'ids':
                return { [KEY]: { in: asList((body as Obj)['values']).map(String) } }
            case 'range': {
                const [path, bounds] = single(body, 'range')
                return this.#range(path, bounds as Obj)
            }
            case 'exists': {
                const path = String((body as Obj)['field'])
                if (path === '_id') return true
                const field = this.#field(path)
                return field?.has === undefined ? false : { [field.has]: true }
            }
            case 'match': {
                const [path, params] = single(body, 'match')
                return this.#words(path, params)
            }
            case 'prefix': {
                const [path, params] = single(body, 'prefix')
                const asked = textOf(clauseValue(params, 'prefix'))
                return this.#folded(path, 'prefix', (folded) => folded.startsWith(asked))
            }
            case 'wildcard': {
                const [path, params] = single(body, 'wildcard')
                const inner = containsPattern(textOf(clauseValue(params, 'wildcard')))
                if (inner === undefined) throw unsupported('a wildcard other than *text*')
                return this.#folded(path, 'wildcard', (folded) => folded.includes(inner))
            }
            default:
                // regexp, fuzzy, nested, has_child, has_parent, geo…: no index of Orama answers them
                throw unsupported(kind)
        }
    }

    async #bool(body: Obj): Promise<Cond> {
        const list = (name: string) => (body[name] === undefined ? [] : (asList(body[name]) as EsQuery[]))
        const must = await Promise.all([...list('must'), ...list('filter')].map((c) => this.translate(c)))
        const should = await Promise.all(list('should').map((c) => this.translate(c)))
        const mustNot = await Promise.all(list('must_not').map((c) => this.translate(c)))
        // as Elasticsearch: with a must or a filter, the should clauses are optional; alone, one of them is needed
        const msm = body['minimum_should_match'] ?? (must.length > 0 ? 0 : 1)
        if (msm !== 0 && msm !== 1 && msm !== '0' && msm !== '1')
            throw unsupported(`minimum_should_match ${textOf(msm)}`)
        const shouldCond = should.length === 0 || Number(msm) === 0 ? true : or(should)
        return and([...must, shouldCond, ...mustNot.map(not)])
    }
}

// :: Order — the clauses of a `sort`, as Elasticsearch orders and reports them

interface SortKey {
    readonly field: IndexedField
    readonly desc: boolean
    readonly missing: unknown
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

function compareValues(a: unknown, b: unknown): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b
    return compareText(String(a), String(b))
}

class Order {
    readonly keys: readonly SortKey[]

    constructor(index: OramaIndex, sort: readonly EsSortClause[] | undefined) {
        this.keys = (sort ?? []).map((clause) => {
            const [path, params] = Object.entries(clause)[0]!
            if (path.startsWith('_')) throw unsupported(`ordering by ${path}`)
            const field = index.field(path)
            if (
                field === undefined ||
                field.kind === 'text' ||
                field.kind === 'nested' ||
                field.kind === 'other' ||
                field.kind === 'words'
            ) {
                throw new InvalidRequestException(`no field ${path} to order by in ${index.name}`)
            }
            return { field, desc: params.order === 'desc', missing: params.missing ?? '_last' }
        })
    }

    /** The value a key orders a document by: the least of many ascending, the greatest descending; `null` for none. */
    #value(key: SortKey, source: unknown): number | string | null {
        const values = asList(valueAt(source, key.field.source)).filter((v) => v !== null && v !== undefined)
        if (values.length === 0) return null
        const read = values.map((v): number | string => {
            switch (key.field.kind) {
                case 'number':
                    return Number(v)
                case 'date':
                    return parseDate(v, key.field.format, key.field.path)
                case 'boolean':
                    return v === true || v === 'true' ? 1 : 0
                case 'sort':
                    // the normalizer of the library's orders: case and accents aside
                    return Words.fold(textOf(v))
                default:
                    return textOf(v)
            }
        })
        return read.reduce((best, v) => (compareValues(v, best) < 0 !== key.desc ? v : best))
    }

    /** The values of the hit's `sort`: a missing value as the clause asked it placed, or `null`. */
    values(source: unknown): (number | string | null)[] {
        return this.keys.map((key) => {
            const v = this.#value(key, source)
            return v === null && key.missing !== '_last' && key.missing !== '_first' ? (key.missing as number) : v
        })
    }

    #compareKey(key: SortKey, a: number | string | null, b: number | string | null): number {
        if (a === null || b === null) {
            if (a === b) return 0
            // `_last` after every value in the key's direction, `_first` before
            const last = key.missing !== '_first'
            return (a === null) === last ? 1 : -1
        }
        const d = compareValues(a, b)
        return key.desc ? -d : d
    }

    compare(a: readonly (number | string | null)[], b: readonly unknown[]): number {
        for (let i = 0; i < this.keys.length; i++) {
            const d = this.#compareKey(this.keys[i]!, a[i] ?? null, (b[i] ?? null) as number | string | null)
            if (d !== 0) return d
        }
        return 0
    }
}

// :: Responses

/** The paths of `_source` asked, out of a source: a path through a list keeps the path in each of its objects. */
function pick(source: unknown, paths: readonly string[]): unknown {
    if (Array.isArray(source)) return source.map((item) => pick(item, paths))
    if (typeof source !== 'object' || source === null) return source
    const record = source as { [key: string]: unknown }
    const out: { [key: string]: unknown } = {}
    for (const path of paths) {
        if (path in record) {
            out[path] = record[path]
            continue
        }
        const dot = path.indexOf('.')
        if (dot < 0) continue
        const head = path.slice(0, dot)
        if (!(head in record)) continue
        const inner = pick(record[head], [path.slice(dot + 1)])
        const current = out[head]
        out[head] =
            current === undefined
                ? inner
                : Array.isArray(current) && Array.isArray(inner)
                  ? current.map((c, i) => ({ ...(c as object), ...(inner[i] as object) }))
                  : { ...(current as object), ...(inner as object) }
    }
    return out
}

function sourceOf(stored: Stored, asked: EsSearchRequest['_source']): unknown {
    if (asked === false) return undefined
    return asked === undefined || asked === true ? stored.source : pick(stored.source, asked)
}

/** An object merged into another, as a partial update merges its `doc`: objects key by key, the rest replaced. */
function merge(
    base: { readonly [key: string]: unknown },
    change: { readonly [key: string]: unknown }
): { [key: string]: unknown } {
    const out: { [key: string]: unknown } = { ...base }
    for (const [key, value] of Object.entries(change)) {
        const current = out[key]
        const objects = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)
        out[key] = objects(current) && objects(value) ? merge(current as Obj, value as Obj) : value
    }
    return out
}

/** The value of a `prefix` or `wildcard` clause, refused case-insensitive (the folded subfield is the way). */
function clauseValue(params: unknown, clause: string): unknown {
    if (typeof params !== 'object' || params === null) return params
    const p = params as Obj
    if (p['case_insensitive'] === true) throw unsupported(`${clause} with case_insensitive`)
    return p['value'] ?? p['wildcard']
}

/** The literal of a `*literal*` wildcard, its escapes undone; `undefined` for any other pattern. */
function containsPattern(pattern: string): string | undefined {
    if (pattern.length < 2 || !pattern.startsWith('*') || !pattern.endsWith('*')) return undefined
    const body = pattern.slice(1, -1)
    let out = ''
    for (let i = 0; i < body.length; i++) {
        const ch = body[i]!
        if (ch === '\\') {
            const next = body[i + 1]
            if (next === undefined) return undefined
            out += next
            i++
        } else if (ch === '*' || ch === '?') {
            return undefined
        } else {
            out += ch
        }
    }
    return out
}

/** An aggregation the executor computes: the values of a field (`terms`), or the documents without it (`missing`). */
type AggregationPlan =
    | {
          readonly name: string
          readonly kind: 'terms'
          readonly field: IndexedField
          readonly size: number
          readonly byKey?: 'asc' | 'desc'
          readonly sub?: AggregationPlan
      }
    | {
          readonly name: string
          readonly kind: 'missing'
          readonly field: IndexedField | undefined
          readonly sub?: AggregationPlan
      }

const TERMS_KINDS = new Set(['keyword', 'number', 'date', 'boolean'])

function planAggregation(index: OramaIndex, name: string, agg: unknown, nested = false): AggregationPlan {
    // one terms below a terms or a missing: the values of each label of `distinctValues`
    const { aggs, ...rest } = agg as Obj & { aggs?: Obj }
    const entries = Object.entries(rest)
    const [kind, body] = entries[0] ?? []
    const subs = aggs === undefined ? [] : Object.entries(aggs)
    if (entries.length !== 1 || subs.length > 1 || (subs.length === 1 && nested))
        throw unsupported(`the aggregation ${name}, with sub-aggregations`)
    const sub = subs.length === 1 ? planAggregation(index, subs[0]![0], subs[0]![1], true) : undefined
    if (sub !== undefined && sub.kind !== 'terms') throw unsupported(`the aggregation ${name}, with sub-aggregations`)
    const params = body as { field?: unknown; size?: unknown; order?: unknown }
    if (kind === 'missing') return { name, kind, field: index.field(String(params.field)), ...(sub ? { sub } : {}) }
    if (kind !== 'terms') throw unsupported(`the ${kind} aggregation (${name})`)
    const field = index.field(String(params.field))
    if (field === undefined || !TERMS_KINDS.has(field.kind))
        throw unsupported(`a terms aggregation over the ${field?.kind ?? 'unmapped'} field ${String(params.field)}`)
    const order = params.order as { _key?: unknown } | undefined
    if (order !== undefined && (Object.keys(order).length !== 1 || (order._key !== 'asc' && order._key !== 'desc')))
        throw unsupported('a terms order other than by _key')
    return {
        name,
        kind,
        field,
        size: typeof params.size === 'number' ? params.size : 10,
        ...(order === undefined ? {} : { byKey: order._key as 'asc' | 'desc' }),
        ...(sub ? { sub } : {})
    }
}

type BucketOut = { key: string | number; key_as_string?: string; doc_count: number }

/** A value as a bucket's key, as Elasticsearch gives it for the field's kind. */
function bucketKey(field: IndexedField, value: unknown): Omit<BucketOut, 'doc_count'> {
    switch (field.kind) {
        case 'number':
            return { key: Number(value) }
        case 'boolean': {
            const yes = value === true || value === 'true'
            return { key: yes ? 1 : 0, key_as_string: String(yes) }
        }
        case 'date':
            return { key: textOf(value), key_as_string: textOf(value) }
        default:
            return { key: textOf(value) }
    }
}

function compareKeys(a: string | number, b: string | number): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b
    const x = String(a)
    const y = String(b)
    return x === y ? 0 : x < y ? -1 : 1
}

/** An aggregation over the documents that matched, as Elasticsearch answers it. */
function aggregate(index: OramaIndex, plan: AggregationPlan, matched: readonly string[]): object {
    if (plan.kind === 'missing') {
        const field = plan.field
        const without = matched.filter(
            (id) => field === undefined || !present(valueAt(index.docs.get(id)!.source, field.source))
        )
        return {
            doc_count: without.length,
            ...(plan.sub ? { [plan.sub.name]: aggregate(index, plan.sub, without) } : {})
        }
    }
    const counts = new Map<string, BucketOut>()
    const members = new Map<string, string[]>()
    for (const id of matched) {
        const raw = valueAt(index.docs.get(id)!.source, plan.field.source)
        const seen = new Set<string>()
        for (const value of Array.isArray(raw) ? raw : [raw]) {
            if (!present(value)) continue
            const key = bucketKey(plan.field, value)
            const name = String(key.key)
            if (seen.has(name)) continue
            seen.add(name)
            const bucket = counts.get(name)
            if (bucket === undefined) counts.set(name, { ...key, doc_count: 1 })
            else bucket.doc_count++
            if (plan.sub) {
                const ids = members.get(name)
                if (ids === undefined) members.set(name, [id])
                else ids.push(id)
            }
        }
    }
    const sorted = [...counts.values()].sort((a, b) =>
        plan.byKey === undefined
            ? b.doc_count - a.doc_count || compareKeys(a.key, b.key)
            : plan.byKey === 'asc'
              ? compareKeys(a.key, b.key)
              : compareKeys(b.key, a.key)
    )
    const sub = plan.sub
    const kept = sorted
        .slice(0, plan.size)
        .map((b) =>
            sub === undefined ? b : { ...b, [sub.name]: aggregate(index, sub, members.get(String(b.key)) ?? []) }
        )
    const other = sorted.slice(plan.size).reduce((sum, b) => sum + b.doc_count, 0)
    return { doc_count_error_upper_bound: 0, sum_other_doc_count: other, buckets: kept }
}

// :: The executor

/**
 * An executor of `wdc-persistence-elastic` over Orama, for a page with no server: the mappings, criteria, projections,
 * cursors and writes of a `DocQuery` work as they do over Elasticsearch, answered from Orama indices in memory. Orama
 * filters (equality, lists, number and date ranges, presence, `and`/`or`/`not`), finds the words (`matchingWords`),
 * orders and counts; what it has no index for is refused with `UnsupportedOperationException`, never answered
 * otherwise: patterns (`like`, `startingWith`), ranges over texts, `nested`, the relations of a join, and the
 * aggregations but the values of a field (`terms`, the semi-join).
 *
 * `createIndex` creates an index from the definition `toIndexMapping()` gives. Every write is seen by the next search
 * (no refresh). A point in time does not keep the index as it was: a write meanwhile refuses the next step of the
 * reading (`ConcurrentUpdateException`).
 */
export function oramaExecutor(options: OramaExecutorOptions = {}): EsExecutor {
    const maxDocuments = options.maxDocuments ?? 5000
    const indices = new Map<string, OramaIndex>()
    const pits = new Map<string, { readonly index: string; readonly writes: number }>()
    let nextPit = 1

    const indexNamed = (name: string): OramaIndex => {
        const index = indices.get(name)
        if (index === undefined) throw new InvalidRequestException(`no index ${name} (createIndex first)`)
        return index
    }

    const versionOf = (stored: Stored): EsVersion => ({ seqNo: stored.seqNo, primaryTerm: PRIMARY_TERM })

    const checkVersion = (stored: Stored | undefined, expected: EsVersion | undefined, id: string) => {
        if (expected === undefined) return
        if (stored === undefined || stored.seqNo !== expected.seqNo || expected.primaryTerm !== PRIMARY_TERM) {
            throw new ConcurrentUpdateException(`[${id}]: version conflict, the document changed since it was read`)
        }
    }

    async function search(request: EsSearchRequest): Promise<EsSearchResponse> {
        let name = request.index
        if (request.pit !== undefined) {
            const pit = pits.get(request.pit.id)
            if (pit === undefined) throw new InvalidRequestException('no such point in time (closed, or never opened)')
            if (indexNamed(pit.index).writes !== pit.writes) {
                throw new ConcurrentUpdateException(
                    'the index changed during the reading (Orama keeps no point in time)'
                )
            }
            name = pit.index
        }
        const index = indexNamed(name)
        const cond = await new Translator(index).translate(request.query)
        const order = new Order(index, request.sort)
        const from = request.from ?? 0
        const size = request.size ?? 10
        const aggs = Object.entries(request.aggs ?? {}).map(([aggName, agg]) => planAggregation(index, aggName, agg))
        const answer = (hits: EsHit[], total: number, matched: readonly string[]) => {
            const aggregations = Object.fromEntries(aggs.map((plan) => [plan.name, aggregate(index, plan, matched)]))
            return {
                hits: { total: { value: total, relation: 'eq' }, hits },
                ...(aggs.length === 0 ? {} : { aggregations }),
                ...(request.pit === undefined ? {} : { pit_id: request.pit.id })
            }
        }
        if (cond === false) return answer([], 0, [])
        const after = request.search_after
        const all = Math.max(index.docs.size, 1)
        const found = await oramaSearch(await index.database(), {
            ...(cond === true ? {} : { where: cond as never }),
            ...(order.keys.length === 0
                ? {}
                : {
                      sortBy: ((a: [string, number, { src: unknown }], b: [string, number, { src: unknown }]) =>
                          order.compare(order.values(a[2].src), order.values(b[2].src))) as never
                  }),
            // a cursor is found among all the documents in the order; a slice is Orama's
            limit: after === undefined ? size : all,
            offset: after === undefined ? from : 0
        })
        let ordered = found.hits.map((h) => h.id)
        if (after !== undefined) {
            const position = ordered.findIndex(
                (id) => order.compare(order.values(index.docs.get(id)!.source), after) > 0
            )
            ordered = position < 0 ? [] : ordered.slice(position, position + size)
        }
        const hits = ordered.map((id): EsHit => {
            const stored = index.docs.get(id)!
            return {
                _id: id,
                _source: sourceOf(stored, request._source),
                ...(order.keys.length === 0 ? {} : { sort: order.values(stored.source) }),
                ...(request.seq_no_primary_term === true ? { _seq_no: stored.seqNo, _primary_term: PRIMARY_TERM } : {})
            }
        })
        // the aggregations read every document that matched, not the slice
        const matched =
            aggs.length === 0
                ? []
                : (
                      await oramaSearch(await index.database(), {
                          ...(cond === true ? {} : { where: cond as never }),
                          limit: all,
                          offset: 0
                      })
                  ).hits.map((h) => h.id)
        return answer(hits, found.count, matched)
    }

    async function writeWhole(request: {
        index: string
        id: string
        document: object
        opType: 'create' | 'index'
        ifVersion?: EsVersion
    }): Promise<EsWriteResult> {
        const index = indexNamed(request.index)
        const existing = index.docs.get(request.id)
        if (request.opType === 'create' && existing !== undefined) {
            throw new ConstraintViolationException('a document with this id exists already')
        }
        checkVersion(existing, request.ifVersion, request.id)
        const stored = await index.put(request.id, request.document as Obj)
        return { result: existing === undefined ? 'created' : 'updated', version: versionOf(stored) }
    }

    async function writeSome(request: {
        index: string
        id: string
        doc: object
        ifVersion?: EsVersion
    }): Promise<EsWriteResult> {
        const index = indexNamed(request.index)
        const existing = index.docs.get(request.id)
        if (existing === undefined) return { result: 'not_found' }
        checkVersion(existing, request.ifVersion, request.id)
        const merged = merge(existing.source, request.doc as Obj)
        if (JSON.stringify(merged) === JSON.stringify(existing.source)) {
            return { result: 'noop', version: versionOf(existing) }
        }
        const stored = await index.put(request.id, merged)
        return { result: 'updated', version: versionOf(stored) }
    }

    async function deleteOne(request: { index: string; id: string; ifVersion?: EsVersion }): Promise<EsWriteResult> {
        const index = indexNamed(request.index)
        const existing = index.docs.get(request.id)
        if (existing === undefined) return { result: 'not_found' }
        checkVersion(existing, request.ifVersion, request.id)
        await index.delete(request.id)
        return { result: 'deleted' }
    }

    const routed = (routing: string | undefined) => {
        // the documents of a join live in their parent's shard: Orama has no join to put them in
        if (routing !== undefined) throw unsupported('the documents of a parent-child join')
    }

    return {
        search,
        async openPointInTime(index) {
            const id = `orama-pit-${nextPit++}`
            pits.set(id, { index, writes: indexNamed(index).writes })
            return id
        },
        async closePointInTime(id) {
            pits.delete(id)
        },
        async index(request) {
            routed(request.routing)
            return writeWhole(request)
        },
        async update(request) {
            routed(request.routing)
            return writeSome(request)
        },
        async delete(request) {
            routed(request.routing)
            return deleteOne(request)
        },
        async deleteByQuery(request) {
            const index = indexNamed(request.index)
            const found = await search({
                index: request.index,
                query: request.query,
                size: Math.max(index.docs.size, 1),
                _source: false
            })
            for (const hit of found.hits.hits) await index.delete(hit._id!)
            return found.hits.hits.length
        },
        async bulk(operations) {
            const items: EsBulkItem[] = []
            for (const op of operations) {
                try {
                    routed(op.routing)
                    const result =
                        op.action === 'delete'
                            ? await deleteOne(op)
                            : op.action === 'update'
                              ? await writeSome({ ...op, doc: op.document ?? {} })
                              : await writeWhole({ ...op, document: op.document ?? {}, opType: op.action })
                    items.push({ id: op.id, ...result })
                } catch (error) {
                    items.push({ id: op.id, error })
                }
            }
            return items
        },
        async createIndex(request) {
            if (indices.has(request.index)) return false
            const mappings = request.mappings as Obj
            if (JSON.stringify(mappings).includes('"type":"join"')) throw unsupported('a parent-child join')
            indices.set(request.index, new OramaIndex(request.index, mappings, maxDocuments))
            return true
        },
        async getMapping(name) {
            return indices.get(name)?.mappings ?? null
        }
    }
}
