/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The aggregate of a mapping, with the meaning it has in SQL: one result per group (a missing value is a group of its
// own, as a null key), none over no document, or one result without group keys, also over no document. The groups are
// read whole, then ordered and cut here — so the order, the ties and the top-N are exact, as SQL's, whatever the
// shards. They are read by the aggregation Elasticsearch has for the key where it answers every group: a period of a
// date by `date_histogram`, a field whose groups the caller bounds (`groupsPerKey`) by `terms`, nested key by key, with
// a `missing` beside each for the null group, the first key by partitions of its `terms` when the bounds pass the
// buckets of a response; any other key, by a composite aggregation, page after page. A distinct
// count is exact: the distinct values of each group are read by a composite aggregation, as pairs of the group and
// the value — or, over a field the index partitions, counted partition by partition in the same reading.
//
// A range or case key has no source in the composite aggregation: each of its groups is read apart, with its condition
// (a case's, without those before it), and one more reading for the null group. Over the fields of a nested list, the
// aggregate runs over the elements of the documents selected, inside a `nested` aggregation, and the criteria over that
// list are said again inside it: only the elements that meet them count.

import {
    Aggregates,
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
 * value per measure. The domain's `AggregateSpec` is one of these, with each condition — of a filtered measure, of a
 * case key — translated into a query (`Aggregates.mapWhere`).
 *
 * A name is a field of the mapping, or `list.field`: a field of the elements of a nested list (`addNestedList`). Over
 * such fields, the aggregate runs over the elements of the documents selected — its groups, its counts and its
 * measures are of elements — and the conditions of `where` over that list (a `nested` clause it requires) select the
 * elements as well. Every field of one aggregate is of the documents, or of the elements of the same list.
 */
export interface DocAggregateSpec<G extends string = never, M extends string = never> {
    /** The keys that make a group, by name: a field, a period of a date, ranges, named conditions, a map tile. */
    readonly groupBy?: { readonly [K in G]: GroupKey<EsQuery> }
    /** The values computed per group, by name; a filtered measure's condition is a query. */
    readonly measures?: { readonly [K in M]: Measure<string, EsQuery> }
    /** The documents to aggregate: typically the repository's translation of its criteria. */
    readonly where?: EsQuery | null
    /** The order; by default by the group keys in their order. Ascending puts nulls last, descending first. */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
    /** The first groups only, in that order (a top-N); none: every group. */
    readonly limit?: number
    /** Group keys the `limit` counts within: the first `limit` groups of each of their values. */
    readonly per?: readonly NoInfer<G>[]
}

/** The options of an aggregate. */
export interface DocAggregateOptions {
    /** The most groups an aggregate reads; more is refused (`ResultTooLargeException`), never cut. 65 536 by default. */
    readonly maxGroups?: number
    /**
     * The most pairs of a group and a value a distinct count reads; more is refused. 1 000 000 by default. A distinct
     * count over a field with millions of values per group reads them all: it is exact, as SQL's. A field the index
     * partitions (`partitions`) is counted without them.
     */
    readonly maxDistinct?: number
    /** How many buckets one page of the composite aggregation reads; up to 10 000, and what the buckets allow. */
    readonly pageSize?: number
    /**
     * The most groups a key over a field holds, as the caller knows them (the states of a country, the kinds of a
     * catalog): one number for every key over a field, or one per key name. With it, the groups are read as a query
     * written by hand reads them — a `terms` aggregation per key, nested in the order of the keys, sized to the bound —
     * instead of the composite aggregation, which is slower (about three times, over hundreds of millions of
     * documents). The answer is the same: when a key holds more groups than its bound (`sum_other_doc_count`), the
     * aggregate reads them again by the composite aggregation. A key it does not name is read by the composite one.
     *
     * When the bounds hold more buckets than one response (`search.max_buckets`), the first key is read by partitions
     * of its `terms` (`include: { partition, num_partitions }`), in parallel searches, each partition sized to what a
     * response holds — rather than by the composite aggregation, page after page. A partition that holds more than
     * its size reads the groups again by the composite aggregation, so the answer stays the same.
     */
    readonly groupsPerKey?: number | { readonly [key: string]: number }
    /**
     * A top-N by a measure in one `terms` aggregation, instead of reading every group: faster over many groups, and
     * approximate — each shard sends its own first groups, so a group may be missing or its measure short, as
     * Elasticsearch's `terms` warns. For keys over fields, a `limit`, and an order whose first key is a `count`, `sum`,
     * `sumOf`, `avg`, `min` or `max`; otherwise refused. The null group of each key is read beside its groups, by
     * `missing`; a group whose measure is null ranks where the `terms` puts it (a sum as 0).
     *
     * With several keys, `per` names every key but the last: a top-N within a top-N, a `terms` per key nested in the
     * order of the keys, each ordered by that measure (then by the key), the last sized to the `limit`. A key of `per`
     * is sized by {@link DocApproximate.limits} — its own first groups by the same measure — or else by its bound in
     * {@link groupsPerKey}, every group of it.
     */
    readonly approximate?: boolean | DocApproximate
}

/** The approximate top-N of {@link DocAggregateOptions.approximate}, with the sizes of the keys of `per`. */
export interface DocApproximate {
    /** The first groups of a key of `per`, by the order's measure: `{ category: 15 }`. */
    readonly limits?: { readonly [key: string]: number }
}

/** @internal What the aggregate needs of its `DocQuery`. */
export interface AggregateTarget {
    readonly index: string
    field(name: string): DocField
    /** The field of the elements of a nested list, and the list's path; `undefined` when `list` is not one. */
    nested(list: string, name: string): { readonly path: string; readonly field: DocField } | undefined
    query(where: EsQuery | null | undefined): EsQuery
    readonly executor: EsExecutor
}

/** The most buckets one response holds (`search.max_buckets`, by default). */
const MAX_BUCKETS = 65536
const MAX_PAGE = 10000
/** The most readings the groups of range and case keys take: the product of their groups, each with its null one. */
const MAX_VARIANTS = 256
/** The most partitions a key is read in, one search each; past it, the composite aggregation reads it. */
const MAX_PARTITIONS = 64
/** The room a partition keeps over its share of the bound: the values do not split evenly by their hash. */
const PARTITION_ROOM = 1.5
/** Up to this many distinct values, `cardinality` counts by a set of hashes: exactly, short of a collision. */
const PRECISION = 40000

type Bucket = {
    readonly key?: { readonly [name: string]: unknown } | string | number
    readonly doc_count?: number
    readonly [agg: string]: unknown
}
type Metric = { readonly value?: number | null; readonly value_as_string?: string }
type Composite = { readonly buckets?: readonly Bucket[]; readonly after_key?: { readonly [name: string]: unknown } }
type Hits = { readonly hits?: { readonly hits?: readonly { readonly fields?: { readonly [f: string]: unknown[] } }[] } }
type Terms = { readonly buckets?: readonly Bucket[]; readonly sum_other_doc_count?: number }
type Stats = { readonly count?: number; readonly sum?: number | null }

/** Where the aggregate runs: over the documents, or over the elements of the nested list at `path`. */
type Scope = string | undefined

interface Group {
    readonly name: string
    readonly field?: DocField
    readonly time?: TimeGroup
    readonly zoom?: number
    /** A range or case key: its labels, in order, and the condition of each — none of those before it. */
    readonly labels?: readonly string[]
    readonly conditions?: readonly EsQuery[]
    /** The condition of the null group of a range or case key: none of the others. */
    readonly none?: EsQuery
}

interface Plan {
    readonly name: string
    readonly measure: Measure<string, EsQuery>
    readonly field?: DocField
    readonly by?: DocField
    /** The fields a `sumOf` adds up; its `field` is the one its value reads as (a decimal, the largest scale). */
    readonly fields?: readonly DocField[]
    readonly index: number
}

/**
 * @internal The script of `Measure.sumOf`: the sum of the fields of a document (`params.fields`), those without a value
 * aside; none with a value, no value (a document the `stats` does not count). An executor that runs no Painless (Orama)
 * recognises it by this source and computes the same.
 */
export const SUM_OF_SCRIPT =
    'double t = 0; boolean any = false; for (String f : params.fields) { if (doc.containsKey(f)) { def v = doc[f]; ' +
    'for (int i = 0; i < v.size(); ++i) { t += v.get(i); any = true; } } } return any ? t : null;'

/** Whether a measure's sum is read from a `stats` (its count tells none from zero), not a `sum`. */
function statsOf(p: Plan): boolean {
    if (p.measure.fn === 'sum') return p.field!.required !== true
    if (p.measure.fn === 'sumOf') return p.fields!.some((f) => f.required !== true)
    return false
}

/** One reading of the range and case keys: the conditions it adds, and the label it gives each key. */
interface Variant {
    readonly conditions: readonly EsQuery[]
    readonly keys: { readonly [name: string]: string | null }
}

export async function runAggregate<G extends string, M extends string>(
    target: AggregateTarget,
    spec: DocAggregateSpec<G, M>,
    options: DocAggregateOptions = {}
): Promise<AggregateRow<G | M>[]> {
    const scopes = new Set<Scope>()
    const resolve = (name: string): DocField => {
        const { field, scope } = fieldOf(target, name)
        scopes.add(scope)
        return field
    }
    const declared = groupsOf(spec, resolve)
    const named = plansOf(spec, resolve)
    if (declared.length === 0 && named.length === 0) {
        throw new InvalidRequestException('aggregate: nothing to select')
    }
    if (scopes.size > 1) {
        throw new InvalidRequestException(
            'aggregate: its fields are of the documents or of the elements of one nested list, never of both'
        )
    }
    const scope: Scope = [...scopes][0]
    // over a nested list, the conditions of a case key and of a filtered measure are over its elements: read inside
    // the list, unwrapped (a `nested` query there would ask for elements of the element)
    const groups =
        scope === undefined
            ? declared
            : declared.map((g) =>
                  g.labels === undefined || g.field !== undefined
                      ? g
                      : {
                            ...g,
                            conditions: g.conditions!.map((c) => overElements(c, scope, `the case key ${g.name}`)),
                            none: overElements(g.none!, scope, `the case key ${g.name}`)
                        }
              )
    const plans =
        scope === undefined
            ? named
            : named.map((p) =>
                  p.measure.where === undefined
                      ? p
                      : {
                            ...p,
                            measure: {
                                ...p.measure,
                                where: overElements(p.measure.where, scope, `the filtered measure ${p.name}`)
                            }
                        }
              )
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
    const per = Aggregates.per(spec as unknown as Parameters<typeof Aggregates.per>[0])

    const query = target.query(spec.where)
    const elements = scope === undefined ? [] : elementConditions(query, scope)
    const reading: Reading = {
        target,
        query,
        scope,
        elements,
        pageSize: options.pageSize
    }

    const rows =
        options.approximate !== undefined && options.approximate !== false
            ? await approximateRows(reading, groups, plans, order, spec.limit, per, options)
            : await exactRows(reading, groups, plans, options)

    // the order: a range or case key by the position of its label; then the group keys, a total order
    const position = new Map<string, Map<string | null, number>>()
    for (const g of groups) {
        if (g.labels !== undefined) position.set(g.name, new Map(g.labels.map((l, i) => [l, i])))
    }
    const valueFor = (row: { [name: string]: AggregateValue }, name: string): AggregateValue => {
        const value = row[name] ?? null
        const labels = position.get(name)
        return labels === undefined || value === null ? value : (labels.get(value as string) ?? null)
    }
    const keys: readonly AggregateOrder[] = [...order, ...groups.map((g) => ({ by: g.name }))]
    const ordered = [...rows]
    if (groups.length > 0) {
        ordered.sort((a, b) => {
            for (const o of keys) {
                const c = compare(valueFor(a, o.by), valueFor(b, o.by), o.desc === true)
                if (c !== 0) return c
            }
            return 0
        })
    }
    let kept = ordered
    if (spec.limit !== undefined) {
        if (per.length === 0) {
            kept = ordered.slice(0, spec.limit)
        } else {
            // the first `limit` of each value of the `per` keys, in the same order
            const seen = new Map<string, number>()
            kept = ordered.filter((row) => {
                const key = JSON.stringify(per.map((p) => valueOf(row[p] ?? null)))
                const n = (seen.get(key) ?? 0) + 1
                seen.set(key, n)
                return n <= spec.limit!
            })
        }
    }
    return kept.map((row) => {
        const result: { [name: string]: AggregateValue } = {}
        for (const name of names) result[name] = row[name] ?? null
        return result as AggregateRow<G | M>
    })
}

type Obj = { [key: string]: unknown }

/** @internal What every reading of one aggregate shares. */
interface Reading {
    readonly target: AggregateTarget
    readonly query: EsQuery
    readonly scope: Scope
    /** Over a nested list, the conditions over its elements that `where` requires. */
    readonly elements: readonly EsQuery[]
    readonly pageSize: number | undefined
}

/** Every group read exactly: by the composite aggregation, once per reading of the range and case keys. */
async function exactRows(
    reading: Reading,
    groups: readonly Group[],
    plans: readonly Plan[],
    options: DocAggregateOptions
): Promise<{ [name: string]: AggregateValue }[]> {
    const maxGroups = options.maxGroups ?? MAX_BUCKETS
    const maxDistinct = options.maxDistinct ?? 1_000_000
    const sourced = groups.filter((g) => g.labels === undefined)
    const sources = sourcesOf(sourced)
    // a distinct count is read in the same reading when the index partitions its field; otherwise apart, as pairs
    const metrics = plans.filter((p) => p.measure.fn !== 'countDistinct' || p.field?.partitions !== undefined)
    const distinct = plans.filter((p) => p.measure.fn === 'countDistinct' && p.field?.partitions === undefined)
    const aggs = metricAggs(metrics)

    const rows = new Map<string, { [name: string]: AggregateValue }>()
    const rowKey = (keys: { readonly [name: string]: AggregateValue }) =>
        JSON.stringify(groups.map((g) => valueOf(keys[g.name] ?? null)))
    const levels = nativeLevels(sourced, metrics, options)
    let read = 0
    for (const variant of variantsOf(groups)) {
        const native = levels === undefined ? undefined : await readNative(reading, variant.conditions, levels, aggs)
        if (native !== undefined) {
            for (const { keys: own, bucket } of native) {
                if (++read > maxGroups) throw tooMany(maxGroups)
                const keys = { ...variant.keys, ...own }
                rows.set(rowKey(keys), { ...keys, ...readMetrics(metrics, bucket) })
            }
        } else if (sources.length === 0) {
            const counted = metrics.some((p) => p.measure.fn === 'count' && p.measure.where === undefined)
            const node = await readOnce(reading, variant.conditions, aggs, counted)
            // over no document: one result without keys, none with
            if (groups.length > 0 && (node?.doc_count ?? 0) === 0) continue
            if (++read > maxGroups) throw tooMany(maxGroups)
            rows.set(rowKey(variant.keys), { ...variant.keys, ...readMetrics(metrics, node ?? { doc_count: 0 }) })
        } else {
            await drain(reading, variant.conditions, sources, aggs, (bucket) => {
                if (++read > maxGroups) throw tooMany(maxGroups)
                const keys = { ...variant.keys, ...keysOf(sourced, bucket) }
                rows.set(rowKey(keys), { ...keys, ...readMetrics(metrics, bucket) })
            })
        }

        // each field of a distinct count: the pairs of a group and a value, counted per group
        for (const ofField of byField(distinct).values()) {
            const field = ofField[0]!.field!
            const counts = new Map<string, number[]>()
            const pairs = [
                ...sources,
                { _d: { terms: { field: field.exact } } } // no missing_bucket: a null value is no value
            ]
            const filters: { [name: string]: object } = {}
            const named = filterNames(ofField)
            for (const p of ofField) {
                if (p.measure.where !== undefined) filters[named.get(p.index)!] = { filter: p.measure.where }
            }
            let readPairs = 0
            await drain(reading, variant.conditions, pairs, filters, (bucket) => {
                if (++readPairs > maxDistinct) {
                    throw new ResultTooLargeException(`aggregate: more than the ${maxDistinct} pairs it may read`)
                }
                const key = rowKey({ ...variant.keys, ...keysOf(sourced, bucket) })
                const tally = counts.get(key) ?? ofField.map(() => 0)
                ofField.forEach((p, i) => {
                    const node =
                        p.measure.where === undefined ? bucket : (bucket[named.get(p.index)!] as Bucket | undefined)
                    if ((node?.doc_count ?? 0) > 0) tally[i]!++
                })
                counts.set(key, tally)
            })
            for (const [key, row] of rows) {
                if (!Object.entries(variant.keys).every(([k, v]) => row[k] === v)) continue
                const tally = counts.get(key)
                ofField.forEach((p, i) => (row[p.name] = tally?.[i] ?? 0))
            }
        }
    }
    return [...rows.values()]
}

/**
 * The first groups by a measure, in one `terms` aggregation per key, nested in the order of the keys (each shard's
 * first, merged: approximate), with the null group of each key by a `missing` beside it; ordered and cut here as the
 * exact ones.
 */
async function approximateRows(
    reading: Reading,
    groups: readonly Group[],
    plans: readonly Plan[],
    order: readonly AggregateOrder[],
    limit: number | undefined,
    per: readonly string[],
    options: DocAggregateOptions
): Promise<{ [name: string]: AggregateValue }[]> {
    const first = order[0]
    const plan = plans.find((p) => p.name === first?.by)
    const outer = groups.slice(0, -1)
    const eligible =
        groups.length > 0 &&
        groups.every(
            (g) =>
                g.field !== undefined &&
                g.labels === undefined &&
                g.time === undefined &&
                g.zoom === undefined &&
                g.field.kind !== 'date'
        ) &&
        limit !== undefined &&
        per.length === outer.length &&
        outer.every((g) => per.includes(g.name)) &&
        plan !== undefined &&
        ['count', 'sum', 'sumOf', 'avg', 'min', 'max'].includes(plan.measure.fn) &&
        plans.every((p) => p.measure.fn !== 'countDistinct' || p.field?.partitions !== undefined)
    if (!eligible) {
        throw new InvalidRequestException(
            'aggregate: approximate takes keys over fields, a limit, per every key but the last, and an order first ' +
                'by a count, sum, sumOf, avg, min or max'
        )
    }
    const limits = typeof options.approximate === 'object' ? (options.approximate.limits ?? {}) : {}
    for (const name of Object.keys(limits)) {
        if (!outer.some((g) => g.name === name)) {
            throw new InvalidRequestException(`aggregate: approximate limits ${name}, which is not a key of per`)
        }
    }
    const declared = options.groupsPerKey
    const sizes = groups.map((g, i) => {
        if (i === outer.length) return limit!
        const size = limits[g.name] ?? (typeof declared === 'number' ? declared : declared?.[g.name])
        if (size === undefined) {
            throw new InvalidRequestException(
                `aggregate: approximate reads ${g.name}, a key of per, up to a size: approximate.limits or groupsPerKey`
            )
        }
        if (!Number.isInteger(size) || size < 1) {
            throw new InvalidRequestException(
                `aggregate: approximate reads ${g.name} up to a positive integer, not ${String(size)}`
            )
        }
        return size
    })
    const aggs = metricAggs(plans)
    const filter = filterNames(plans).get(plan.index)
    const metric =
        plan.measure.fn === 'count'
            ? filter === undefined
                ? '_count'
                : `${filter}>_count`
            : `${filter === undefined ? '' : `${filter}>`}s${plan.index}${statsOf(plan) ? '.sum' : ''}`
    const direction = first!.desc === true ? 'desc' : 'asc'
    // each key's buckets hold the measures, which order them, and the next key
    const level = (i: number): { [name: string]: object } => {
        const inner = i === outer.length ? aggs : { ...aggs, ...level(i + 1) }
        const sub = Object.keys(inner).length > 0 ? { aggs: inner } : {}
        const field = groups[i]!.field!
        const size = sizes[i]!
        return {
            [`t${i}`]: {
                terms: {
                    field: field.exact,
                    size,
                    shard_size: Math.ceil(size * 1.5) + 10,
                    order: [{ [metric]: direction }, { _key: 'asc' }]
                },
                ...sub
            },
            ...(field.required === true ? {} : { [`m${i}`]: { missing: { field: field.exact }, ...sub } })
        }
    }
    const node = await readOnce(reading, [], level(0))
    const rows: { [name: string]: AggregateValue }[] = []
    const walk = (bucket: Bucket, i: number, keys: { [name: string]: AggregateValue }) => {
        if (i === groups.length) {
            rows.push({ ...keys, ...readMetrics(plans, bucket) })
            return
        }
        const group = groups[i]!
        for (const b of (bucket[`t${i}`] as Terms | undefined)?.buckets ?? []) {
            walk(b, i + 1, {
                ...keys,
                [group.name]: (readValue(group.field!.kind, b.key) as AggregateValue | undefined) ?? null
            })
        }
        const missing = bucket[`m${i}`] as Bucket | undefined
        if ((missing?.doc_count ?? 0) > 0) walk(missing!, i + 1, { ...keys, [group.name]: null })
    }
    if (node !== undefined) walk(node, 0, {})
    return rows
}

function tooMany(max: number): ResultTooLargeException {
    return new ResultTooLargeException(`aggregate: more than the ${max} groups it may read`)
}

/** A key's value as it compares in a map key: a date by its instant. */
function valueOf(value: AggregateValue): unknown {
    return value instanceof Date ? value.getTime() : value
}

/** A name of the spec: a field of the mapping, or `list.field`, of the elements of a nested list. */
function fieldOf(target: AggregateTarget, name: string): { field: DocField; scope: Scope } {
    try {
        return { field: target.field(name), scope: undefined }
    } catch {
        const dot = name.indexOf('.')
        const nested = dot < 0 ? undefined : target.nested(name.slice(0, dot), name.slice(dot + 1))
        if (nested !== undefined) return { field: nested.field, scope: nested.path }
        throw new InvalidRequestException(`aggregate: ${name} is not a field of the mapping ${target.index}`)
    }
}

function groupsOf(spec: DocAggregateSpec<string, string>, resolve: (name: string) => DocField): Group[] {
    return Object.entries(spec.groupBy ?? {}).map(([name, key]): Group => {
        if (typeof key === 'string') {
            const field = resolve(key)
            if (field.kind === 'json' || field.kind === 'geo') {
                throw new InvalidRequestException(`aggregate: cannot group by ${key}, a field of kind ${field.kind}`)
            }
            return { name, field }
        }
        if (Aggregates.isTime(key)) {
            const field = resolve(key.field)
            if (key.by !== 'day' && key.by !== 'month' && key.by !== 'year') {
                throw new InvalidRequestException(`aggregate: no period ${String(key.by)}: day, month or year`)
            }
            if (field.kind !== 'date') {
                throw new InvalidRequestException(
                    `aggregate: a ${key.by} groups a date field (addDate), and ${key.field} is not one`
                )
            }
            return { name, field, time: key }
        }
        if (Aggregates.isTile(key)) {
            const field = resolve(key.field)
            if (field.kind !== 'geo') {
                throw new InvalidRequestException(
                    `aggregate: a map tile groups a point field (addGeoPoint), and ${key.field} is not one`
                )
            }
            if (!Number.isInteger(key.tile) || key.tile < 0 || key.tile > 29) {
                throw new InvalidRequestException(`aggregate: a tile's zoom is from 0 to 29, not ${String(key.tile)}`)
            }
            return { name, field, zoom: key.tile }
        }
        if (Aggregates.isRanges(key)) {
            const field = resolve(key.field)
            if (!['i32', 'i64', 'f64', 'dec', 'date', 'odt'].includes(field.kind)) {
                throw new InvalidRequestException(
                    `aggregate: ranges group a number or a date, and ${key.field} is of kind ${field.kind}`
                )
            }
            const ranges = Aggregates.ranges(key)
            const conditions = ranges.map((r): EsQuery => ({
                range: {
                    [field.exact]: {
                        ...(r.from === undefined ? {} : { gte: r.from }),
                        ...(r.to === undefined ? {} : { lt: r.to }),
                        ...(field.kind === 'date' && field.format !== undefined ? { format: field.format } : {})
                    }
                }
            }))
            return {
                name,
                field,
                labels: ranges.map((r) => r.name),
                conditions,
                none: { bool: { must_not: [...conditions] } }
            }
        }
        if (Aggregates.isCases(key)) {
            const labels = Object.keys(key.cases)
            if (labels.length === 0) {
                throw new InvalidRequestException('aggregate: a case group needs at least one case')
            }
            const raw = labels.map((l) => key.cases[l] ?? { match_all: {} })
            // the first a document meets: each case without those before it
            const conditions = raw.map((c, i) => (i === 0 ? c : { bool: { filter: [c], must_not: raw.slice(0, i) } }))
            return { name, labels, conditions, none: { bool: { must_not: raw } } }
        }
        throw new InvalidRequestException(`aggregate: ${name} is not a group key`)
    })
}

function plansOf(spec: DocAggregateSpec<string, string>, resolve: (name: string) => DocField): Plan[] {
    return Object.entries(spec.measures ?? {}).map(([name, measure], index): Plan => {
        if (measure.fn === 'count') {
            return { name, measure, index }
        }
        if (measure.fn === 'sumOf') {
            const fields = (measure.of ?? []).map(resolve)
            if (fields.length === 0) throw new InvalidRequestException('aggregate: sumOf needs at least one field')
            for (const f of fields) {
                if (f.kind !== 'i32' && f.kind !== 'i64' && f.kind !== 'f64' && f.kind !== 'dec') {
                    throw new InvalidRequestException(
                        `aggregate: sumOf adds up numbers, and ${f.name} is a field of kind ${f.kind}`
                    )
                }
            }
            const decimals = fields.filter((f) => f.kind === 'dec')
            const field = decimals.reduce<DocField | undefined>(
                (a, f) => (a === undefined || (f.scale ?? 2) > (a.scale ?? 2) ? f : a),
                undefined
            )
            return { name, measure, field: field ?? fields[0]!, fields, index }
        }
        if (measure.over === undefined) {
            throw new InvalidRequestException(`aggregate: ${measure.fn} needs a field`)
        }
        const field = resolve(measure.over)
        if (measure.fn === 'first' || measure.fn === 'last') {
            if (measure.by === undefined) {
                throw new InvalidRequestException(`aggregate: ${measure.fn} needs a field to order by`)
            }
            const by = resolve(measure.by)
            for (const f of [field, by]) {
                if (f.kind === 'strList' || f.kind === 'json' || f.kind === 'geo') {
                    throw new InvalidRequestException(
                        `aggregate: ${measure.fn} reads one value, and ${f.name} is a field of kind ${f.kind}`
                    )
                }
            }
            return { name, measure, field, by, index }
        }
        return { name, measure, field, index }
    })
}

/** The readings of the range and case keys: every combination of their groups, a null group each. */
function variantsOf(groups: readonly Group[]): Variant[] {
    let variants: Variant[] = [{ conditions: [], keys: {} }]
    for (const g of groups) {
        if (g.labels === undefined) continue
        const next: Variant[] = []
        for (const v of variants) {
            g.labels.forEach((label, i) =>
                next.push({ conditions: [...v.conditions, g.conditions![i]!], keys: { ...v.keys, [g.name]: label } })
            )
            next.push({ conditions: [...v.conditions, g.none!], keys: { ...v.keys, [g.name]: null } })
        }
        if (next.length > MAX_VARIANTS) {
            throw new InvalidRequestException(
                `aggregate: the range and case keys make more than ${MAX_VARIANTS} combinations of groups`
            )
        }
        variants = next
    }
    return variants
}

/**
 * The conditions over the elements of the nested list at `path` that a query requires: its `nested` clauses on that
 * path, at its top or in the clauses it ANDs (`filter`, `must`). One under an OR or a NOT selects documents only.
 */
export function elementConditions(query: EsQuery, path: string): EsQuery[] {
    const q = query as {
        nested?: { path?: string; query?: EsQuery }
        bool?: { filter?: EsQuery | EsQuery[]; must?: EsQuery | EsQuery[] }
    }
    if (q.nested?.path === path && q.nested.query !== undefined) return [q.nested.query]
    if (q.bool === undefined) return []
    const list = (c: EsQuery | EsQuery[] | undefined) => (c === undefined ? [] : Array.isArray(c) ? c : [c])
    return [...list(q.bool.filter), ...list(q.bool.must)].flatMap((c) => elementConditions(c, path))
}

/**
 * A condition of a case or of a filtered measure (`of`, which one) read inside the nested list at `path`: its `nested`
 * clauses on that path unwrapped, since inside the list a clause is over the element. Every field it names must be the
 * element's (`path.field`).
 *
 * @throws InvalidRequestException if it names a field of the document, or another list
 */
export function overElements(query: EsQuery, path: string, of: string): EsQuery {
    const refuse = (what: string): never => {
        throw new InvalidRequestException(
            `aggregate: ${of}, over the elements of ${path}, takes conditions over them, not ${what}`
        )
    }
    const walk = (q: EsQuery): EsQuery => {
        const [kind, body] = Object.entries(q as Obj)[0] ?? []
        if (kind === undefined || kind === 'match_all' || kind === 'match_none') return q
        if (kind === 'nested') {
            const n = body as { path?: string; query?: EsQuery }
            if (n.path !== path || n.query === undefined) return refuse(`another list (${String(n.path)})`)
            return walk(n.query)
        }
        if (kind === 'bool') {
            const out: Obj = {}
            for (const [clause, value] of Object.entries(body as Obj)) {
                out[clause] =
                    clause === 'filter' || clause === 'must' || clause === 'should' || clause === 'must_not'
                        ? Array.isArray(value)
                            ? (value as EsQuery[]).map(walk)
                            : walk(value as EsQuery)
                        : value
            }
            return { bool: out }
        }
        const fields = kind === 'exists' ? [String((body as { field?: unknown }).field)] : Object.keys(body as Obj)
        if (kind === 'ids') return refuse('the ids of the documents')
        for (const f of fields) if (!f.startsWith(`${path}.`)) refuse(`the field ${f}`)
        return q
    }
    return walk(query)
}

function all(conditions: readonly EsQuery[]): EsQuery {
    return conditions.length === 0
        ? { match_all: {} }
        : conditions.length === 1
          ? conditions[0]!
          : { bool: { filter: [...conditions] } }
}

/**
 * The aggregations of a reading, under the scope: a `filter` of the reading's conditions (over a nested list, inside
 * its `nested` aggregation, with the element conditions too) holding `inner`; and the node that answers them.
 */
function scoped(
    reading: Reading,
    conditions: readonly EsQuery[],
    inner: { readonly [name: string]: object }
): {
    aggs: { [name: string]: object }
    node: (aggregations: { readonly [name: string]: unknown } | undefined) => Bucket | undefined
    /** No scope and no condition: the aggregations at the top of the search, where Elasticsearch optimizes them. */
    top: boolean
} {
    if (reading.scope === undefined && conditions.length === 0) {
        return { aggs: { ...inner }, node: (a) => (a ?? {}) as Bucket, top: true }
    }
    const filter = {
        filter: all([...reading.elements, ...conditions]),
        ...(Object.keys(inner).length > 0 ? { aggs: inner } : {})
    }
    if (reading.scope === undefined) {
        return { aggs: { e: filter }, node: (a) => a?.['e'] as Bucket | undefined, top: false }
    }
    return {
        aggs: { s: { nested: { path: reading.scope }, aggs: { e: filter } } },
        node: (a) => (a?.['s'] as Bucket | undefined)?.['e'] as Bucket | undefined,
        top: false
    }
}

/**
 * One search, no groups: the node with the reading's documents (or elements) and the measures. At the top of the
 * search, its `doc_count` is the hits' total: exact when `exact` (a count reads it), otherwise up to the server's
 * default (10 000) — enough to tell no document from some.
 */
async function readOnce(
    reading: Reading,
    conditions: readonly EsQuery[],
    inner: { readonly [name: string]: object },
    exact = false
): Promise<Bucket | undefined> {
    const { aggs, node, top } = scoped(reading, conditions, inner)
    const response = await reading.target.executor.search({
        index: reading.target.index,
        query: reading.query,
        size: 0,
        // at the top, the documents of the reading are the hits: counted exactly
        ...(top && exact ? { track_total_hits: true } : {}),
        ...(Object.keys(aggs).length > 0 ? { aggs } : {})
    })
    if (!top) return node(response.aggregations)
    const total = response.hits.total
    return { ...node(response.aggregations), doc_count: typeof total === 'number' ? total : (total?.value ?? 0) }
}

function sourcesOf(groups: readonly Group[]): object[] {
    return groups.map((g, i) => {
        const field = g.field!.exact
        if (g.time !== undefined) {
            const format = g.field!.format ?? 'yyyy-MM-dd'
            return {
                [`g${i}`]: {
                    date_histogram: { field, calendar_interval: g.time.by, format, missing_bucket: true }
                }
            }
        }
        if (g.zoom !== undefined) {
            return { [`g${i}`]: { geotile_grid: { field, precision: g.zoom, missing_bucket: true } } }
        }
        // a date groups by its own value, its key in the field's format: a histogram of one millisecond rounds nothing
        // (the source `terms` takes no format, and would key a date by its epoch milliseconds)
        if (g.field!.kind === 'date') {
            const format = g.field!.format ?? 'yyyy-MM-dd'
            return { [`g${i}`]: { date_histogram: { field, fixed_interval: '1ms', format, missing_bucket: true } } }
        }
        return { [`g${i}`]: { terms: { field, missing_bucket: true } } }
    })
}

function keysOf(groups: readonly Group[], bucket: Bucket): { [name: string]: AggregateValue } {
    const keys: { [name: string]: AggregateValue } = {}
    const key = bucket.key as { readonly [name: string]: unknown } | undefined
    groups.forEach((g, i) => {
        const raw = key?.[`g${i}`]
        if (raw == null) {
            keys[g.name] = null
        } else if (g.zoom !== undefined) {
            keys[g.name] = typeof raw === 'string' ? raw : JSON.stringify(raw)
        } else {
            keys[g.name] = (readValue(g.field!.kind, raw) as AggregateValue | undefined) ?? null
        }
    })
    return keys
}

/**
 * The `filter` of each filtered measure, by its index: one per condition (the same query, as JSON), named after the
 * first measure with it — so that a bucket tests a condition once, however many measures it filters.
 */
function filterNames(plans: readonly Plan[]): Map<number, string> {
    const byCondition = new Map<string, string>()
    const names = new Map<number, string>()
    for (const p of plans) {
        if (p.measure.where === undefined) continue
        const key = JSON.stringify(p.measure.where)
        const name = byCondition.get(key) ?? `f${p.index}`
        byCondition.set(key, name)
        names.set(p.index, name)
    }
    return names
}

/** The aggregations of the measures that a bucket computes; the filtered ones inside a `filter` per condition. */
function metricAggs(plans: readonly Plan[]): { [name: string]: object } {
    const aggs: { [name: string]: object } = {}
    const named = filterNames(plans)
    for (const p of plans) {
        const own: { [name: string]: object } = {}
        const field = p.field?.exact
        switch (p.measure.fn) {
            case 'count':
                break
            case 'sum':
                // the sum and the values it saw, in one aggregation: none is null, not zero, as in SQL; over a field
                // every document has, the documents of the bucket tell it
                own[`s${p.index}`] = p.field!.required === true ? { sum: { field } } : { stats: { field } }
                break
            case 'sumOf': {
                // the fields of each document added up by a script, a `stats` of it as of one field
                const script = { source: SUM_OF_SCRIPT, params: { fields: p.fields!.map((f) => f.exact) } }
                own[`s${p.index}`] = statsOf(p) ? { stats: { script } } : { sum: { script } }
                break
            }
            case 'avg':
                own[`s${p.index}`] = { avg: { field } }
                break
            case 'min':
                own[`s${p.index}`] = { min: { field } }
                break
            case 'max':
                own[`s${p.index}`] = { max: { field } }
                break
            case 'first':
            case 'last': {
                // the value of the document with the lowest (highest) `by`, among those that have one
                const value = p.field!
                own[`s${p.index}`] = {
                    filter: { exists: { field: p.by!.exact } },
                    aggs: {
                        t: {
                            top_hits: {
                                size: 1,
                                sort: [{ [p.by!.exact]: { order: p.measure.fn === 'first' ? 'asc' : 'desc' } }],
                                _source: false,
                                docvalue_fields: [
                                    value.kind === 'date' || value.kind === 'odt'
                                        ? { field: value.exact, format: value.format ?? 'strict_date_optional_time' }
                                        : value.exact
                                ]
                            }
                        }
                    }
                }
                break
            }
            case 'countDistinct': {
                // only a partitioned field gets here: each partition counted by `cardinality`, below its precision
                const partitions = p.field!.partitions!
                own[`s${p.index}`] = {
                    terms: { field: partitions.path, size: partitions.count },
                    aggs: { c: { cardinality: { field, precision_threshold: PRECISION } } }
                }
                break
            }
        }
        if (p.measure.where === undefined) {
            Object.assign(aggs, own)
        } else {
            // a filtered count is the `filter`'s documents: it adds nothing to it
            const name = named.get(p.index)!
            const filter = (aggs[name] ??= { filter: p.measure.where, aggs: {} }) as {
                aggs: { [name: string]: object }
            }
            Object.assign(filter.aggs, own)
        }
    }
    return aggs
}

function readMetrics(plans: readonly Plan[], bucket: Bucket): { [name: string]: AggregateValue } {
    const values: { [name: string]: AggregateValue } = {}
    const named = filterNames(plans)
    for (const p of plans) {
        const node = (p.measure.where === undefined ? bucket : bucket[named.get(p.index)!]) as Bucket | undefined
        values[p.name] = readMeasure(p, node)
    }
    return values
}

function readMeasure(p: Plan, node: Bucket | undefined): AggregateValue {
    if (p.measure.fn === 'count') {
        return node?.doc_count ?? 0
    }
    const field = p.field!
    if (p.measure.fn === 'first' || p.measure.fn === 'last') {
        const hit = ((node?.[`s${p.index}`] as Bucket | undefined)?.['t'] as Hits | undefined)?.hits?.hits?.[0]
        const raw = hit?.fields?.[field.exact]?.[0]
        return raw === undefined ? null : ((readValue(field.kind, raw) as AggregateValue | undefined) ?? null)
    }
    if (p.measure.fn === 'countDistinct') {
        const terms = node?.[`s${p.index}`] as Terms | undefined
        if ((terms?.sum_other_doc_count ?? 0) > 0) {
            throw new InvalidRequestException(
                `aggregate: ${field.name} has more partitions than the ${field.partitions!.count} its mapping declares`
            )
        }
        let total = 0
        for (const b of terms?.buckets ?? []) {
            const n = (b['c'] as Metric | undefined)?.value ?? 0
            if (n >= PRECISION) {
                throw new ResultTooLargeException(
                    `aggregate: a partition of ${field.name} holds ${PRECISION} values or more, past what counts ` +
                        'exactly: the index needs more partitions'
                )
            }
            total += n
        }
        return total
    }
    const metric = node?.[`s${p.index}`] as Metric | undefined
    let value = metric?.value
    if (p.measure.fn === 'sum' || p.measure.fn === 'sumOf') {
        if (!statsOf(p)) {
            if ((node?.doc_count ?? 0) === 0) return null
        } else {
            const stats = node?.[`s${p.index}`] as Stats | undefined
            if ((stats?.count ?? 0) === 0) return null
            value = stats?.sum
        }
    }
    if (value === null || value === undefined) return null
    if (p.measure.fn === 'min' || p.measure.fn === 'max') {
        // a date reads as the field reads, from the text in its format
        if (field.kind === 'date' || field.kind === 'odt') {
            return (readValue(field.kind, metric?.value_as_string ?? value) as AggregateValue | undefined) ?? null
        }
        return (readValue(field.kind, value) as AggregateValue | undefined) ?? null
    }
    const rounded = p.measure.scale === undefined ? value : round(value, p.measure.scale)
    // a sum of an exact decimal keeps its scale, as the text SQL answers
    if ((p.measure.fn === 'sum' || p.measure.fn === 'sumOf') && field.kind === 'dec') {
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
        const name = p.field!.path
        map.set(name, [...(map.get(name) ?? []), p])
    }
    return map
}

/** The buckets one bucket of these aggregations holds: a `filter` one, a `terms` its size, each with what it holds. */
function bucketsOf(aggs: { readonly [name: string]: object } | undefined): number {
    let n = 0
    for (const agg of Object.values(aggs ?? {})) {
        const a = agg as { filter?: unknown; terms?: { size?: number }; aggs?: { [name: string]: object } }
        if (a.filter !== undefined) n += 1 + bucketsOf(a.aggs)
        else if (a.terms !== undefined) n += (a.terms.size ?? 10) * (1 + bucketsOf(a.aggs))
    }
    return n
}

/** A key read by its own aggregation: a period of a date by `date_histogram`, a field by `terms` up to `bound`. */
interface Level {
    readonly group: Group
    readonly bound?: number
    /** The first key's partitions: `count` searches, each reading up to `size` groups of the key. */
    readonly partitions?: { readonly count: number; readonly size: number }
}

/**
 * The keys read by the aggregations Elasticsearch has for them, nested key by key, when each answers every group: a
 * period of a date (`date_histogram` keeps each period that has a document), a field the caller bounds
 * (`groupsPerKey`). When the bounds hold more buckets than a response, the first key is read by partitions, each
 * holding what a response does. `undefined` when a key needs the composite aggregation: a field without a bound, a map
 * tile, or bounds whose buckets would not fit in a response even by partitions.
 */
function nativeLevels(
    sourced: readonly Group[],
    metrics: readonly Plan[],
    options: DocAggregateOptions
): Level[] | undefined {
    if (sourced.length === 0) return undefined
    const levels: Level[] = []
    const measures = 1 + bucketsOf(metricAggs(metrics))
    for (const group of sourced) {
        if (group.time !== undefined) {
            levels.push({ group })
            continue
        }
        if (group.zoom !== undefined) return undefined
        const declared = options.groupsPerKey
        const bound = typeof declared === 'number' ? declared : declared?.[group.name]
        if (bound === undefined) return undefined
        if (!Number.isInteger(bound) || bound < 1) {
            throw new InvalidRequestException(
                `aggregate: the groups of ${group.name} are bounded by a positive integer, not ${String(bound)}`
            )
        }
        levels.push({ group, bound })
    }
    // the groups of each key and its null group, each holding the keys after it
    const holds = (from: number) => levels.slice(from).reduce((n, l) => n * ((l.bound ?? 0) + 1), measures)
    if (holds(0) <= MAX_BUCKETS) return levels
    const head = levels[0]!
    if (head.bound === undefined) return undefined
    // the first key in partitions, each with room over its share of the bound
    const size = Math.floor((MAX_BUCKETS - 2) / holds(1))
    const share = Math.floor(size / PARTITION_ROOM)
    if (share < 1) return undefined
    const count = Math.ceil(head.bound / share)
    if (count > MAX_PARTITIONS) return undefined
    levels[0] = { ...head, partitions: { count, size } }
    return levels
}

/**
 * The groups read by the nested aggregations of `levels`, with the measures in each, in one search: each group's keys
 * and the bucket holding its measures. `undefined` when the composite aggregation must read them instead: a key that
 * holds more groups than its bound, or more buckets than a response holds (a period of a date over many years).
 */
async function readNative(
    reading: Reading,
    conditions: readonly EsQuery[],
    levels: readonly Level[],
    aggs: { readonly [name: string]: object }
): Promise<{ keys: { [name: string]: AggregateValue }; bucket: Bucket }[] | undefined> {
    const level = (i: number, partition = 0): { [name: string]: object } => {
        if (i === levels.length) return { ...aggs }
        const { group, bound, partitions } = levels[i]!
        const field = group.field!
        const inner = level(i + 1)
        const sub = Object.keys(inner).length > 0 ? { aggs: inner } : {}
        const format = field.format ?? 'yyyy-MM-dd'
        const by =
            group.time !== undefined
                ? { date_histogram: { field: field.exact, calendar_interval: group.time.by, format, min_doc_count: 1 } }
                : {
                      terms: {
                          field: field.exact,
                          size: partitions?.size ?? bound,
                          // every shard sends every group it has, up to the bound: exact when no group is left over
                          shard_size: partitions?.size ?? bound,
                          ...(partitions === undefined
                              ? {}
                              : { include: { partition, num_partitions: partitions.count } }),
                          ...(field.kind === 'date' ? { format } : {})
                      }
                  }
        // the documents without the key: its null group, beside its groups — none where every document has the key;
        // of a key in partitions, in the first one only
        const missing = field.required !== true && partition === 0
        return {
            [`g${i}`]: { ...by, ...sub },
            ...(missing ? { [`m${i}`]: { missing: { field: field.exact }, ...sub } } : {})
        }
    }
    let nodes: (Bucket | undefined)[]
    try {
        // the partitions of the first key, in parallel
        const count = levels[0]!.partitions?.count ?? 1
        nodes = await Promise.all(Array.from({ length: count }, (_, p) => readOnce(reading, conditions, level(0, p))))
    } catch (error) {
        if (tooManyBuckets(error)) return undefined
        throw error
    }
    const out: { keys: { [name: string]: AggregateValue }; bucket: Bucket }[] = []
    const walk = (bucket: Bucket, i: number, keys: { [name: string]: AggregateValue }): boolean => {
        if (i === levels.length) {
            out.push({ keys, bucket })
            return true
        }
        const { group } = levels[i]!
        const kind = group.field!.kind
        const groups = bucket[`g${i}`] as Terms | undefined
        if ((groups?.sum_other_doc_count ?? 0) > 0) return false
        for (const b of groups?.buckets ?? []) {
            // a date and a boolean read from the text of their key (`terms` keys them by number)
            const raw = kind === 'date' || kind === 'bit' ? (b['key_as_string'] ?? b.key) : b.key
            const key = (readValue(kind, raw) as AggregateValue | undefined) ?? null
            if (!walk(b, i + 1, { ...keys, [group.name]: key })) return false
        }
        const missing = bucket[`m${i}`] as Bucket | undefined
        if ((missing?.doc_count ?? 0) > 0 && !walk(missing!, i + 1, { ...keys, [group.name]: null })) return false
        return true
    }
    return nodes.every((node) => node === undefined || walk(node, 0, {})) ? out : undefined
}

/** Whether Elasticsearch refused a search for the buckets it would create (`search.max_buckets`). */
function tooManyBuckets(error: unknown): boolean {
    const e = error as { message?: unknown; cause?: { message?: unknown } } | undefined
    return /too.many.buckets/i.test(`${String(e?.message)} ${String(e?.cause?.message)}`)
}

/** Reads a composite aggregation to its end, page after page, under the reading's scope. */
async function drain(
    reading: Reading,
    conditions: readonly EsQuery[],
    sources: readonly object[],
    aggs: { readonly [name: string]: object },
    each: (bucket: Bucket) => void
): Promise<void> {
    // what every group holds counts against the buckets of a response
    const perBucket = 1 + bucketsOf(aggs)
    const fits = Math.max(1, Math.min(MAX_PAGE, Math.floor((MAX_BUCKETS - 2) / perBucket)))
    const pageSize = reading.pageSize
    if (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) {
        throw new InvalidRequestException(`aggregate: a page takes a positive number of buckets, not ${pageSize}`)
    }
    const size = Math.min(pageSize ?? fits, fits)
    let after: { readonly [name: string]: unknown } | undefined
    for (;;) {
        const composite = {
            composite: { size, sources, ...(after === undefined ? {} : { after }) },
            ...(Object.keys(aggs).length > 0 ? { aggs } : {})
        }
        const { aggs: request, node } = scoped(reading, conditions, { groups: composite })
        const search: EsSearchRequest = { index: reading.target.index, query: reading.query, size: 0, aggs: request }
        const response = await reading.target.executor.search(search)
        const page = node(response.aggregations)?.['groups'] as Composite | undefined
        const buckets = page?.buckets ?? []
        for (const bucket of buckets) each(bucket)
        after = page?.after_key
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
