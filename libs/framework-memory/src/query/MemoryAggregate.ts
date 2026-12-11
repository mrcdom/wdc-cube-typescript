/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Criteria } from 'wdc-framework-domain'

import { cloneValue, compareValues, roundDecimal, valueKey } from '../util/values.js'
import type { RowCondition } from './MemoryCriterionTranslator.js'
import type { MemoryQuery } from './MemoryQuery.js'
import { MemoryQueryContext } from './MemoryQueryContext.js'
import type { RowColumn } from './MemoryRelationKey.js'
import type { ValueKindName } from './ValueKind.js'

/** The aggregate functions of a {@link Measure} — the same as the SQL ones. */
export type AggregateFunction = 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max'

/** An expression of the row, for a group key or a measure over something that is not a field of the mapping. */
export type MeasureExpression<Row> = RowColumn<Row, unknown>

/** How a measure answers. */
export interface MeasureOptions {
    /**
     * The kind the value reads as. In memory only `'dec'` changes something: a sum answers the exact decimal text,
     * as SQL reads a `NUMERIC` (a sum over an `addDec` field does so by itself).
     */
    readonly kind?: ValueKindName
    /**
     * Rounds a `sum`/`avg` to this many decimal places (SQL: `round(…, scale)`), so that a sum of decimals held as
     * numbers is what SQL's exact sum gives (`0.1 + 0.2` is `0.3`).
     */
    readonly scale?: number
}

/**
 * One value computed per group: a function over a field of the mapping (by its name: `'price'`) or over an
 * expression of the row (`(r) => r.price * r.amount`).
 */
export interface Measure<X> {
    readonly fn: AggregateFunction
    /** The field (by name) or the expression; absent for `count()`. */
    readonly over?: string | X
    readonly kind?: ValueKindName
    readonly scale?: number
}

/** The measures of an aggregate — the same names, arguments and answers as the SQL `Measure`. */
export const Measure = {
    /** `count(*)`: the rows of the group. */
    count<X = never>(): Measure<X> {
        return { fn: 'count' }
    },
    /** `count(DISTINCT x)`: the distinct non-null values in the group. */
    countDistinct<X = never>(over: string | NoInfer<X>): Measure<X> {
        return { fn: 'countDistinct', over }
    },
    /** `sum(x)` of the non-null values: a number, or the exact text for a decimal. `null` over none. */
    sum<X = never>(over: string | NoInfer<X>, options?: MeasureOptions): Measure<X> {
        return { fn: 'sum', over, kind: options?.kind, scale: options?.scale }
    },
    /** `avg(x)` of the non-null values, as a number. `null` over none. */
    avg<X = never>(over: string | NoInfer<X>, options?: MeasureOptions): Measure<X> {
        return { fn: 'avg', over, kind: options?.kind, scale: options?.scale }
    },
    /** `min(x)` of the non-null values, read as the field reads (a date stays a `Date`). `null` over none. */
    min<X = never>(over: string | NoInfer<X>, options?: MeasureOptions): Measure<X> {
        return { fn: 'min', over, kind: options?.kind }
    },
    /** `max(x)` of the non-null values. `null` over none. */
    max<X = never>(over: string | NoInfer<X>, options?: MeasureOptions): Measure<X> {
        return { fn: 'max', over, kind: options?.kind }
    }
} as const

/** A group key: a field of the mapping (by name), an expression, or either with the kind it reads as. */
export type GroupKey<X> = string | X | { readonly over: string | X; readonly kind?: ValueKindName }

/** One key of the order of an aggregate: a group key or a measure, by name. */
export interface AggregateOrder<N extends string = string> {
    readonly by: N
    readonly desc?: boolean
}

/** A value of an aggregate. */
export type AggregateValue = number | string | boolean | Date | Uint8Array | null

/** One result of an aggregate: the group keys and the measures, by name. */
export type AggregateRow<K extends string> = { readonly [P in K]: AggregateValue }

/**
 * What to aggregate over a mapping ({@link MemoryQuery.aggregate}) — the shape of the SQL `AggregateSpec`.
 *
 * @typeParam G the names of the group keys
 * @typeParam M the names of the measures
 */
export interface MemoryAggregateSpec<Bean, Row, G extends string, M extends string> {
    /** The values that make a group, by name; none: one group of every row (also over no row). */
    readonly groupBy?: { readonly [K in G]: GroupKey<MeasureExpression<Row>> }
    /** The values computed per group, by name. */
    readonly measures?: { readonly [K in M]: Measure<MeasureExpression<Row>> }
    /** The rows: the criteria (translated by the mapping, as a fetch does) or a condition of the row. */
    readonly where?: Criteria | RowCondition<Row> | null
    /** A projection whose filtered relations (`ProjectionValues.filtered`) restrict the rows, as a fetch would. */
    readonly projection?: Bean | null
    /** SQL's `HAVING`: keeps the results that satisfy it. */
    readonly having?: (result: AggregateRow<NoInfer<G | M>>) => boolean
    /** The order of the results; by default, by the group keys in their order, ascending (nulls last). */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
}

interface Reader {
    readonly read: (row: Readonly<object>) => unknown
    readonly decimal: boolean
}

interface Accumulator {
    count: number
    value: unknown
    distinct?: Set<unknown>
}

/** Compares two values as SQL orders them: decimals (text) by number. */
function compareAggregate(a: unknown, b: unknown, decimal: boolean): number {
    return decimal ? Number(a) - Number(b) : compareValues(a, b)
}

/** The number of decimal places of a decimal text. */
function scaleOf(text: string): number {
    const dot = text.indexOf('.')
    return dot < 0 ? 0 : text.length - dot - 1
}

/** `a + b`, exact, for decimal texts (and numbers): the scale is the larger one, as SQL's `NUMERIC` sum. */
function addDecimal(a: string, b: unknown): string {
    const bText = typeof b === 'string' ? b : String(b)
    const scale = Math.max(scaleOf(a), scaleOf(bText))
    const units = (text: string) => {
        const negative = text.startsWith('-')
        const [int, frac = ''] = (negative ? text.slice(1) : text).split('.')
        const n = BigInt(int + frac.padEnd(scale, '0'))
        return negative ? -n : n
    }
    const sum = units(a) + units(bText)
    const negative = sum < 0n
    const digits = (negative ? -sum : sum).toString().padStart(scale + 1, '0')
    const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
    return negative ? `-${text}` : text
}

/** @internal Runs an aggregate over the rows of a query (in the running context). */
export function runAggregate<Bean extends object, Row extends object, G extends string, M extends string>(
    query: MemoryQuery<Bean, Row>,
    spec: MemoryAggregateSpec<Bean, Row, G, M>
): AggregateRow<G | M>[] {
    const readerOf = (over: unknown): Reader => {
        if (typeof over === 'string') {
            const field = query.scalarField(over)
            return { read: field.column as Reader['read'], decimal: field.decimal }
        }
        const expression = over as MeasureExpression<object>
        return { read: (row) => expression(row, MemoryQueryContext.running()), decimal: false }
    }
    const groups = (Object.keys(spec.groupBy ?? {}) as G[]).map((name) => {
        const key = (spec.groupBy as Record<string, GroupKey<unknown>>)[name]
        const over = typeof key === 'object' && key !== null && 'over' in key ? key.over : key
        return { name, reader: readerOf(over) }
    })
    const measures = (Object.keys(spec.measures ?? {}) as M[]).map((name) => {
        const measure = (spec.measures as Record<string, Measure<unknown>>)[name]
        if (measure.fn !== 'count' && measure.over === undefined) {
            throw new Error(`aggregate: ${measure.fn} needs a field or an expression`)
        }
        const reader = measure.over === undefined ? null : readerOf(measure.over)
        return { name, measure, reader, decimal: reader?.decimal === true || measure.kind === 'dec' }
    })
    if (groups.length === 0 && measures.length === 0) {
        throw new Error('aggregate: nothing to select')
    }
    const names = [...groups.map((g) => g.name), ...measures.map((m) => m.name)] as string[]
    if (new Set(names).size !== names.length) {
        throw new Error('aggregate: a name is declared twice')
    }

    const buckets = new Map<string, { keys: unknown[]; accumulators: Accumulator[] }>()
    const fresh = () =>
        measures.map((m): Accumulator => ({
            count: 0,
            value: null,
            distinct: m.measure.fn === 'countDistinct' ? new Set() : undefined
        }))
    if (groups.length === 0) buckets.set(JSON.stringify([]), { keys: [], accumulators: fresh() })

    for (const row of query.unorderedRows(spec.where, spec.projection)) {
        const keys = groups.map((g) => g.reader.read(row) ?? null)
        const id = JSON.stringify(keys.map((k) => valueKey(k)))
        let bucket = buckets.get(id)
        if (bucket == null) buckets.set(id, (bucket = { keys, accumulators: fresh() }))
        const accumulators = bucket.accumulators
        measures.forEach(({ measure, reader, decimal }, i) => {
            const acc = accumulators[i]
            if (reader == null) {
                acc.count++
                return
            }
            const v = reader.read(row)
            if (v == null) return
            acc.count++
            switch (measure.fn) {
                case 'count':
                    return
                case 'countDistinct':
                    acc.distinct!.add(valueKey(v))
                    return
                case 'sum':
                case 'avg':
                    if (decimal && measure.fn === 'sum') {
                        acc.value = addDecimal(acc.value == null ? '0' : (acc.value as string), v)
                    } else {
                        acc.value = ((acc.value as number | null) ?? 0) + Number(v)
                    }
                    return
                case 'min':
                case 'max': {
                    if (acc.value == null) acc.value = v
                    else {
                        const c = compareAggregate(v, acc.value, reader.decimal)
                        if (measure.fn === 'min' ? c < 0 : c > 0) acc.value = v
                    }
                    return
                }
            }
        })
    }

    const results: { keys: unknown[]; result: Record<string, AggregateValue> }[] = []
    for (const bucket of buckets.values()) {
        const result: Record<string, AggregateValue> = {}
        groups.forEach((g, i) => (result[g.name] = cloneValue(bucket.keys[i]) as AggregateValue))
        measures.forEach(({ name, measure, decimal }, i) => {
            const acc = bucket.accumulators[i]
            let value: unknown
            switch (measure.fn) {
                case 'count':
                    value = acc.count
                    break
                case 'countDistinct':
                    value = acc.distinct!.size
                    break
                case 'sum':
                    value = acc.value
                    if (value != null && measure.scale != null) {
                        const rounded = roundDecimal(Number(value), measure.scale)
                        value = decimal ? rounded!.toFixed(measure.scale) : rounded
                    } else if (value != null && decimal && typeof value !== 'string') {
                        value = String(value)
                    }
                    break
                case 'avg':
                    value = acc.count === 0 ? null : (acc.value as number) / acc.count
                    if (value != null && measure.scale != null) value = roundDecimal(value as number, measure.scale)
                    break
                default:
                    value = cloneValue(acc.value)
            }
            result[name] = value as AggregateValue
        })
        if (spec.having == null || spec.having(result as AggregateRow<G | M>)) {
            results.push({ keys: bucket.keys, result })
        }
    }

    const order: readonly AggregateOrder[] = spec.orderBy ?? groups.map((g) => ({ by: g.name }))
    const sort = order.map((o) => {
        const group = groups.find((g) => g.name === o.by)
        const measure = measures.find((m) => m.name === o.by)
        if (group == null && measure == null) {
            throw new Error(`aggregate: cannot order by ${o.by}, which is neither a group key nor a measure`)
        }
        const decimal = group != null ? group.reader.decimal : measure!.decimal
        return { name: o.by, desc: o.desc === true, decimal }
    })
    results.sort((a, b) => {
        for (const { name, desc, decimal } of sort) {
            const x = a.result[name]
            const y = b.result[name]
            let c: number
            // PostgreSQL: a null is larger than any value — last ascending, first descending
            if (x == null || y == null) {
                if (x == null && y == null) continue
                c = x == null ? 1 : -1
            } else {
                c = compareAggregate(x, y, decimal)
            }
            if (c !== 0) return desc ? -c : c
        }
        return 0
    })
    return results.map((r) => r.result as AggregateRow<G | M>)
}
