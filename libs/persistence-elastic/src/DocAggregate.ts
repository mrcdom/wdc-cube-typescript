/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The aggregate of a mapping, with the meaning it has in SQL: one result per group (a missing value is a group of its
// own, as a null key), none over no document, or one result without group keys, also over no document. The groups
// are read whole by a composite aggregation, page after page, then ordered and cut here — so the order, the ties and
// the top-N are exact, as SQL's, whatever the shards. A distinct count is exact: the distinct values of each group are
// read the same way, as pairs of the group and the value.

import {
    InvalidRequestException,
    ResultTooLargeException,
    type AggregateOrder,
    type AggregateRow,
    type AggregateValue,
    type GroupKey,
    type Measure,
    type TimeGroup
} from 'wdc-persistence-domain'

import { readValue, type DocField } from './DocField.js'
import type { EsExecutor, EsQuery, EsSearchRequest } from './EsExecutor.js'

/**
 * What to aggregate over a mapping (`DocQuery.aggregate`): the documents `where` selects, grouped by keys, with one
 * value per measure. The domain's `AggregateSpec` is one of these, with the condition of each filtered measure
 * translated into a query (`Aggregates.mapWhere`).
 */
export interface DocAggregateSpec<G extends string = never, M extends string = never> {
    /** The fields that make a group, by name, or a period of a date field (`Group.month('date')`). */
    readonly groupBy?: { readonly [K in G]: GroupKey }
    /** The values computed per group, by name; a filtered measure's condition is a query. */
    readonly measures?: { readonly [K in M]: Measure<string, EsQuery> }
    /** The documents to aggregate: typically the repository's translation of its criteria. */
    readonly where?: EsQuery | null
    /** The order; by default by the group keys in their order. Ascending puts nulls last, descending first. */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
    /** The first groups only, in that order (a top-N); none: every group. */
    readonly limit?: number
}

/** The options of an aggregate. */
export interface DocAggregateOptions {
    /** The most groups an aggregate reads; more is refused (`ResultTooLargeException`), never cut. 65 536 by default. */
    readonly maxGroups?: number
    /**
     * The most pairs of a group and a value a distinct count reads; more is refused. 1 000 000 by default. A distinct
     * count over a field with millions of values per group reads them all: it is exact, as SQL's.
     */
    readonly maxDistinct?: number
    /** How many buckets one page of the composite aggregation reads; up to 10 000, and what the buckets allow. */
    readonly pageSize?: number
}

/** @internal What the aggregate needs of its `DocQuery`. */
export interface AggregateTarget {
    readonly index: string
    field(name: string): DocField
    query(where: EsQuery | null | undefined): EsQuery
    readonly executor: EsExecutor
}

/** The most buckets one response holds (`search.max_buckets`, by default). */
const MAX_BUCKETS = 65536
const MAX_PAGE = 10000

type Bucket = {
    readonly key?: { readonly [name: string]: unknown }
    readonly doc_count?: number
    readonly [agg: string]: unknown
}
type Metric = { readonly value?: number | null; readonly value_as_string?: string }
type Composite = { readonly buckets?: readonly Bucket[]; readonly after_key?: { readonly [name: string]: unknown } }

interface Group {
    readonly name: string
    readonly field: DocField
    readonly time?: TimeGroup
}

interface Plan {
    readonly name: string
    readonly measure: Measure<string, EsQuery>
    readonly field?: DocField
    readonly index: number
}

export async function runAggregate<G extends string, M extends string>(
    target: AggregateTarget,
    spec: DocAggregateSpec<G, M>,
    options: DocAggregateOptions = {}
): Promise<AggregateRow<G | M>[]> {
    const groups = groupsOf(target, spec)
    const plans = plansOf(target, spec)
    if (groups.length === 0 && plans.length === 0) {
        throw new InvalidRequestException('aggregate: nothing to select')
    }
    const names = [...groups.map((g) => g.name), ...plans.map((p) => p.name)]
    if (new Set(names).size !== names.length) {
        throw new InvalidRequestException('aggregate: a name is declared twice')
    }
    const order: readonly AggregateOrder[] = spec.orderBy ?? groups.map((g) => ({ by: g.name }))
    for (const o of order) {
        if (!names.includes(o.by)) {
            throw new InvalidRequestException(
                `aggregate: cannot order by ${o.by}, which is neither a group key nor a measure`
            )
        }
    }
    if (spec.limit !== undefined && (!Number.isInteger(spec.limit) || spec.limit < 1)) {
        throw new InvalidRequestException(`aggregate: the limit must be a positive integer, not ${String(spec.limit)}`)
    }
    const maxGroups = options.maxGroups ?? MAX_BUCKETS
    const maxDistinct = options.maxDistinct ?? 1_000_000

    const query = target.query(spec.where)
    const metrics = plans.filter((p) => p.measure.fn !== 'countDistinct')
    const distinct = plans.filter((p) => p.measure.fn === 'countDistinct')

    // the groups and the measures that a bucket computes
    const rows = new Map<string, { [name: string]: AggregateValue }>()
    if (groups.length === 0) {
        const response = await target.executor.search({
            index: target.index,
            query,
            size: 0,
            track_total_hits: true,
            ...(metrics.length > 0 ? { aggs: metricAggs(metrics) } : {})
        })
        const total = response.hits.total
        const count = typeof total === 'number' ? total : (total?.value ?? 0)
        rows.set('', readMetrics(metrics, { doc_count: count, ...(response.aggregations ?? {}) }))
    } else {
        await drain(target, query, sourcesOf(groups), metricAggs(metrics), maxGroups, options.pageSize, (bucket) => {
            const keys = keysOf(groups, bucket)
            rows.set(JSON.stringify(Object.values(keys)), { ...keys, ...readMetrics(metrics, bucket) })
        })
    }

    // each field of a distinct count: the pairs of a group and a value, counted per group
    for (const [fieldName, ofField] of byField(distinct)) {
        const field = target.field(fieldName)
        const counts = new Map<string, number[]>()
        const sources = [
            ...sourcesOf(groups),
            { _d: { terms: { field: field.exact } } } // no missing_bucket: a null value is no value
        ]
        const aggs: { [name: string]: object } = {}
        for (const p of ofField) {
            if (p.measure.where !== undefined) aggs[`f${p.index}`] = { filter: p.measure.where }
        }
        await drain(target, query, sources, aggs, maxDistinct, options.pageSize, (bucket) => {
            const key = groups.length === 0 ? '' : JSON.stringify(Object.values(keysOf(groups, bucket)))
            const tally = counts.get(key) ?? ofField.map(() => 0)
            ofField.forEach((p, i) => {
                const filtered = p.measure.where === undefined ? bucket : (bucket[`f${p.index}`] as Bucket | undefined)
                if ((filtered?.doc_count ?? 0) > 0) tally[i]!++
            })
            counts.set(key, tally)
        })
        for (const [key, row] of rows) {
            const tally = counts.get(key)
            ofField.forEach((p, i) => (row[p.name] = tally?.[i] ?? 0))
        }
    }

    const ordered = [...rows.values()]
    if (groups.length > 0) {
        const keys: readonly AggregateOrder[] = [...order, ...groups.map((g) => ({ by: g.name }))]
        ordered.sort((a, b) => {
            for (const o of keys) {
                const c = compare(a[o.by] ?? null, b[o.by] ?? null, o.desc === true)
                if (c !== 0) return c
            }
            return 0
        })
    }
    return (spec.limit === undefined ? ordered : ordered.slice(0, spec.limit)).map((row) => {
        const result: { [name: string]: AggregateValue } = {}
        for (const name of names) result[name] = row[name] ?? null
        return result as AggregateRow<G | M>
    })
}

function groupsOf(target: AggregateTarget, spec: DocAggregateSpec<string, string>): Group[] {
    return Object.entries(spec.groupBy ?? {}).map(([name, key]) => {
        if (typeof key === 'string') {
            return { name, field: fieldOf(target, key) }
        }
        const field = fieldOf(target, key.field)
        if (key.by !== 'day' && key.by !== 'month' && key.by !== 'year') {
            throw new InvalidRequestException(`aggregate: no period ${String(key.by)}: day, month or year`)
        }
        if (field.kind !== 'date') {
            throw new InvalidRequestException(
                `aggregate: a ${key.by} groups a date field (addDate), and ${key.field} is not one`
            )
        }
        return { name, field, time: key }
    })
}

function plansOf(target: AggregateTarget, spec: DocAggregateSpec<string, string>): Plan[] {
    return Object.entries(spec.measures ?? {}).map(([name, measure], index) => {
        if (measure.fn === 'count') {
            return { name, measure, index }
        }
        if (measure.over === undefined) {
            throw new InvalidRequestException(`aggregate: ${measure.fn} needs a field`)
        }
        return { name, measure, field: fieldOf(target, measure.over), index }
    })
}

function fieldOf(target: AggregateTarget, name: string): DocField {
    try {
        return target.field(name)
    } catch {
        throw new InvalidRequestException(`aggregate: ${name} is not a field of the mapping ${target.index}`)
    }
}

function sourcesOf(groups: readonly Group[]): object[] {
    return groups.map((g, i) => {
        const field = g.field.exact
        if (g.time !== undefined) {
            const format = g.field.format ?? 'yyyy-MM-dd'
            return {
                [`g${i}`]: {
                    date_histogram: { field, calendar_interval: g.time.by, format, missing_bucket: true }
                }
            }
        }
        // a date groups by its own value, its key in the field's format: a histogram of one millisecond rounds nothing
        // (the source `terms` takes no format, and would key a date by its epoch milliseconds)
        if (g.field.kind === 'date') {
            const format = g.field.format ?? 'yyyy-MM-dd'
            return { [`g${i}`]: { date_histogram: { field, fixed_interval: '1ms', format, missing_bucket: true } } }
        }
        return { [`g${i}`]: { terms: { field, missing_bucket: true } } }
    })
}

function keysOf(groups: readonly Group[], bucket: Bucket): { [name: string]: AggregateValue } {
    const keys: { [name: string]: AggregateValue } = {}
    groups.forEach((g, i) => {
        const raw = bucket.key?.[`g${i}`]
        keys[g.name] = raw == null ? null : ((readValue(g.field.kind, raw) as AggregateValue | undefined) ?? null)
    })
    return keys
}

/** The aggregations of the measures that a bucket computes; a filtered one inside a `filter`. */
function metricAggs(plans: readonly Plan[]): { [name: string]: object } {
    const aggs: { [name: string]: object } = {}
    for (const p of plans) {
        const own: { [name: string]: object } = {}
        const field = p.field?.exact
        switch (p.measure.fn) {
            case 'count':
                break
            case 'sum':
                own[`s${p.index}`] = { sum: { field } }
                // the values the sum saw: none is null, not zero, as in SQL
                own[`n${p.index}`] = { value_count: { field } }
                break
            case 'avg':
                own[`s${p.index}`] = { avg: { field } }
                break
            case 'min':
                own[`s${p.index}`] = { min: { field } }
                break
            case 'max':
                own[`s${p.index}`] = { max: { field } }
                break
            case 'countDistinct':
                break
        }
        if (p.measure.where === undefined) {
            Object.assign(aggs, own)
        } else {
            aggs[`f${p.index}`] = { filter: p.measure.where, aggs: own }
        }
    }
    return aggs
}

function readMetrics(plans: readonly Plan[], bucket: Bucket): { [name: string]: AggregateValue } {
    const values: { [name: string]: AggregateValue } = {}
    for (const p of plans) {
        const node = (p.measure.where === undefined ? bucket : bucket[`f${p.index}`]) as Bucket | undefined
        values[p.name] = readMeasure(p, node)
    }
    return values
}

function readMeasure(p: Plan, node: Bucket | undefined): AggregateValue {
    if (p.measure.fn === 'count') {
        return node?.doc_count ?? 0
    }
    const metric = node?.[`s${p.index}`] as Metric | undefined
    if (p.measure.fn === 'sum') {
        const seen = (node?.[`n${p.index}`] as Metric | undefined)?.value ?? 0
        if (seen === 0) return null
    }
    const value = metric?.value
    if (value === null || value === undefined) return null
    const field = p.field!
    if (p.measure.fn === 'min' || p.measure.fn === 'max') {
        // a date reads as the field reads, from the text in its format
        if (field.kind === 'date' || field.kind === 'odt') {
            return (readValue(field.kind, metric?.value_as_string ?? value) as AggregateValue | undefined) ?? null
        }
        return (readValue(field.kind, value) as AggregateValue | undefined) ?? null
    }
    const rounded = p.measure.scale === undefined ? value : round(value, p.measure.scale)
    // a sum of an exact decimal keeps its scale, as the text SQL answers
    if (p.measure.fn === 'sum' && field.kind === 'dec') {
        return rounded.toFixed(p.measure.scale ?? field.scale ?? 2)
    }
    return rounded
}

/** Rounded half away from zero, as SQL's `round(numeric, scale)`. */
function round(value: number, scale: number): number {
    const factor = 10 ** Math.trunc(scale)
    return (Math.sign(value) * Math.round(Math.abs(value) * factor)) / factor
}

function byField(plans: readonly Plan[]): Map<string, Plan[]> {
    const map = new Map<string, Plan[]>()
    for (const p of plans) {
        const name = p.field!.name
        map.set(name, [...(map.get(name) ?? []), p])
    }
    return map
}

/** Reads a composite aggregation to its end, page after page; more buckets than `max` is refused. */
async function drain(
    target: AggregateTarget,
    query: EsQuery,
    sources: readonly object[],
    aggs: { readonly [name: string]: object },
    max: number,
    pageSize: number | undefined,
    each: (bucket: Bucket) => void
): Promise<void> {
    // every sub-aggregation with buckets (a filter) counts against the buckets of a response
    const perBucket = 1 + Object.values(aggs).filter((a) => 'filter' in a).length
    const fits = Math.max(1, Math.min(MAX_PAGE, Math.floor(MAX_BUCKETS / perBucket)))
    if (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) {
        throw new InvalidRequestException(`aggregate: a page takes a positive number of buckets, not ${pageSize}`)
    }
    const size = Math.min(pageSize ?? fits, fits)
    let after: { readonly [name: string]: unknown } | undefined
    let read = 0
    for (;;) {
        const request: EsSearchRequest = {
            index: target.index,
            query,
            size: 0,
            aggs: {
                groups: {
                    composite: { size, sources, ...(after === undefined ? {} : { after }) },
                    ...(Object.keys(aggs).length > 0 ? { aggs } : {})
                }
            }
        }
        const response = await target.executor.search(request)
        const composite = response.aggregations?.['groups'] as Composite | undefined
        const buckets = composite?.buckets ?? []
        for (const bucket of buckets) {
            if (++read > max) {
                throw new ResultTooLargeException(`aggregate: more than the ${max} groups it may read`)
            }
            each(bucket)
        }
        after = composite?.after_key
        if (buckets.length < size || after === undefined) return
    }
}

/** SQL's order: ascending puts nulls last, descending first; text by code point, dates by instant. */
function compare(a: AggregateValue, b: AggregateValue, desc: boolean): number {
    if (a === null || b === null) {
        if (a === b) return 0
        // null is "high": last ascending, first descending
        return (a === null ? 1 : -1) * (desc ? -1 : 1)
    }
    const x = a instanceof Date ? a.getTime() : a
    const y = b instanceof Date ? b.getTime() : b
    const c = x < y ? -1 : x > y ? 1 : 0
    return desc ? -c : c
}
