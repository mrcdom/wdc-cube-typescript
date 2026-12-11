/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { cloneValue, compareValues, roundDecimal } from '../util/values.js'
import type { MemoryQuery } from './MemoryQuery.js'
import { MemoryQueryContext } from './MemoryQueryContext.js'
import type { RowColumn } from './MemoryRelationKey.js'

/** What an aggregate reads: the name of a scalar field of the mapping, or a column (any expression of the row). */
export type AggregateSource<Row, V, Ctx = unknown> = string | RowColumn<Row, V, Ctx>

/** Options of a sum. */
export interface SumOptions {
    /**
     * The scale of a `NUMERIC` column: the sum is rounded to it (as `roundDecimal`), so that a sum of decimals is what
     * SQL's exact sum gives (`0.1 + 0.2` is `0.3`, not `0.30000000000000004`).
     */
    readonly scale?: number
}

type Kind = 'group' | 'count' | 'sum' | 'min' | 'max'

interface Column<Row> {
    readonly alias: string
    readonly kind: Kind
    readonly source?: AggregateSource<Row, unknown, never>
    readonly scale?: number
}

type Empty = Record<never, never>

/** The key of a group: its values, compared by content. */
function groupKey(values: readonly unknown[]): string {
    let key = ''
    for (const v of values) {
        if (v == null) key += '\u0000z'
        else if (v instanceof Date) key += `\u0000d${v.getTime()}`
        else if (v instanceof Uint8Array) key += `\u0000b${[...v].join(',')}`
        else if (typeof v === 'string') key += `\u0000s${v}`
        else if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') {
            key += `\u0000${typeof v}${String(v)}`
        } else key += `\u0000j${JSON.stringify(v)}`
    }
    return key
}

/** Ascending, nulls last — PostgreSQL's `ORDER BY` of the group keys. */
function compareGroups(a: readonly unknown[], b: readonly unknown[]): number {
    for (let i = 0; i < a.length; i++) {
        const x = a[i]
        const y = b[i]
        if (x == null || y == null) {
            if (x == null && y == null) continue
            return x == null ? 1 : -1
        }
        const c = compareValues(x, y)
        if (c !== 0) return c
    }
    return 0
}

/**
 * Declares an aggregate over a mapping — the in-memory `SELECT keys, count(*), sum(…) … WHERE <criteria> GROUP BY keys
 * ORDER BY keys`. Created by {@link MemoryQuery.aggregate}; each declaration names the result's property (`alias`) and
 * what it reads: a scalar field of the mapping by name, or a column of the row (any expression: `(r) => r.price *
 * r.amount`, a foreign key that is not a field).
 *
 * The SQL rules:
 *
 * - The rows are those of the criteria's conditions (the mapping's criteria, `anyOf` included).
 * - `count(alias)` counts the rows (`count(*)`); `count(alias, column)` the rows where the column is not null.
 * - `sum`, `min` and `max` ignore nulls; over no value they are `null`.
 * - With group keys, one result per group (a null key is a group of its own), ordered by the keys, ascending, nulls
 *   last; no row, no result. Without group keys, one result, also over no row (`count` 0, the others `null`).
 *
 * ```ts
 * const TOTALS = ITEM_QUERY.aggregate()
 *     .groupBy('productId', (r) => r.productId)
 *     .count('items')
 *     .sum('amount', 'amount')
 *     .sum('total', (r) => r.price * r.amount, { scale: 2 })
 *     .build()
 * TOTALS.fetch(criteria) // [{ productId: 1, items: 2, amount: 3, total: 31.5 }, …]
 * ```
 */
export class MemoryAggregateBuilder<Row extends object, Ctx = unknown, Out extends object = Empty> {
    readonly #query: MemoryQuery<object, Row, Ctx>
    readonly #columns: Column<Row>[]
    readonly #having: ((result: Out) => boolean) | null

    /** @internal Created by {@link MemoryQuery.aggregate}. */
    constructor(
        query: MemoryQuery<object, Row, Ctx>,
        columns: Column<Row>[] = [],
        having: ((result: Out) => boolean) | null = null
    ) {
        this.#query = query
        this.#columns = columns
        this.#having = having
    }

    #with<O extends object>(column: Column<Row>): MemoryAggregateBuilder<Row, Ctx, O> {
        if (this.#columns.some((c) => c.alias === column.alias)) {
            throw new Error(`MemoryAggregate: '${column.alias}' is declared twice`)
        }
        return new MemoryAggregateBuilder<Row, Ctx, O>(this.#query, [...this.#columns, column])
    }

    /** A group key. */
    groupBy<K extends string, V = unknown>(
        alias: K,
        source: AggregateSource<Row, V, Ctx>
    ): MemoryAggregateBuilder<Row, Ctx, Out & { [P in K]: V | null }> {
        return this.#with({ alias, kind: 'group', source: source as AggregateSource<Row, unknown, never> })
    }

    /** `count(*)`, or — with a column — the count of its non-null values. */
    count<K extends string>(
        alias: K,
        source?: AggregateSource<Row, unknown, Ctx>
    ): MemoryAggregateBuilder<Row, Ctx, Out & { [P in K]: number }> {
        return this.#with({ alias, kind: 'count', source: source as AggregateSource<Row, unknown, never> })
    }

    /** The sum of the non-null values (`null` over none). */
    sum<K extends string>(
        alias: K,
        source: AggregateSource<Row, number, Ctx>,
        options?: SumOptions
    ): MemoryAggregateBuilder<Row, Ctx, Out & { [P in K]: number | null }> {
        return this.#with({
            alias,
            kind: 'sum',
            source: source as AggregateSource<Row, unknown, never>,
            scale: options?.scale
        })
    }

    /** The smallest non-null value (`null` over none). */
    min<K extends string, V = unknown>(
        alias: K,
        source: AggregateSource<Row, V, Ctx>
    ): MemoryAggregateBuilder<Row, Ctx, Out & { [P in K]: V | null }> {
        return this.#with({ alias, kind: 'min', source: source as AggregateSource<Row, unknown, never> })
    }

    /** The largest non-null value (`null` over none). */
    max<K extends string, V = unknown>(
        alias: K,
        source: AggregateSource<Row, V, Ctx>
    ): MemoryAggregateBuilder<Row, Ctx, Out & { [P in K]: V | null }> {
        return this.#with({ alias, kind: 'max', source: source as AggregateSource<Row, unknown, never> })
    }

    /** Keeps the results that satisfy `predicate` — SQL's `HAVING`, over the aggregated values. */
    having(predicate: (result: Out) => boolean): MemoryAggregateBuilder<Row, Ctx, Out> {
        return new MemoryAggregateBuilder<Row, Ctx, Out>(this.#query, this.#columns, predicate)
    }

    /** The aggregate, ready to run. */
    build(): MemoryAggregate<Out, Ctx> {
        if (this.#columns.length === 0) {
            throw new Error('MemoryAggregate: nothing to select')
        }
        return new MemoryAggregate<Out, Ctx>(
            this.#query as unknown as MemoryQuery<object, object, Ctx>,
            this.#columns as unknown as Column<object>[],
            this.#having
        )
    }
}

interface Accumulator {
    count: number
    value: unknown
}

/** A built aggregate — see {@link MemoryAggregateBuilder}. */
export class MemoryAggregate<Out extends object, Ctx = unknown> {
    readonly #query: MemoryQuery<object, object, Ctx>
    readonly #columns: Column<object>[]
    readonly #having: ((result: Out) => boolean) | null
    readonly #context: Ctx | typeof MemoryQueryContext.INHERIT

    /** @internal Built by {@link MemoryAggregateBuilder.build}. */
    constructor(
        query: MemoryQuery<object, object, Ctx>,
        columns: Column<object>[],
        having: ((result: Out) => boolean) | null,
        context: Ctx | typeof MemoryQueryContext.INHERIT = MemoryQueryContext.INHERIT
    ) {
        this.#query = query
        this.#columns = columns
        this.#having = having
        this.#context = context
    }

    /** The same aggregate run with `context` (see {@link MemoryQuery.withContext}). */
    withContext(context: Ctx): MemoryAggregate<Out, Ctx> {
        return new MemoryAggregate<Out, Ctx>(this.#query, this.#columns, this.#having, context)
    }

    /** The results over the rows that match `criteria`, ordered by the group keys. */
    fetch(criteria: unknown): Out[] {
        return MemoryQueryContext.run(this.#context, () => {
            const query = this.#query
            const readers = this.#columns.map((column) => {
                const source = column.source
                if (source == null) return null
                if (typeof source === 'string') return query.fieldColumn(source)
                const read = source as RowColumn<object, unknown, Ctx>
                return (row: Readonly<object>) => read(row, MemoryQueryContext.current<Ctx>())
            })
            const groupAt = this.#columns.flatMap((c, i) => (c.kind === 'group' ? [i] : []))
            const groups = new Map<string, { keys: unknown[]; accumulators: Accumulator[] }>()
            const fresh = () => this.#columns.map((): Accumulator => ({ count: 0, value: null }))
            if (groupAt.length === 0) groups.set('', { keys: [], accumulators: fresh() })

            for (const row of query.unorderedRows(criteria)) {
                const keys = groupAt.map((i) => readers[i]!(row) ?? null)
                const id = groupKey(keys)
                let found = groups.get(id)
                if (found == null) groups.set(id, (found = { keys, accumulators: fresh() }))
                const group = found
                this.#columns.forEach((column, i) => {
                    const acc = group.accumulators[i]
                    const read = readers[i]
                    switch (column.kind) {
                        case 'group':
                            return
                        case 'count':
                            if (read == null || read(row) != null) acc.count++
                            return
                        case 'sum': {
                            const v = read!(row)
                            if (v == null) return
                            acc.value =
                                (acc.value as number | null) == null ? Number(v) : (acc.value as number) + Number(v)
                            return
                        }
                        case 'min':
                        case 'max': {
                            const v = read!(row)
                            if (v == null) return
                            if (acc.value == null) acc.value = v
                            else {
                                const c = compareValues(v, acc.value)
                                if (column.kind === 'min' ? c < 0 : c > 0) acc.value = v
                            }
                            return
                        }
                    }
                })
            }

            const ordered = [...groups.values()].sort((a, b) => compareGroups(a.keys, b.keys))
            const results: Out[] = []
            for (const group of ordered) {
                const result: Record<string, unknown> = {}
                let k = 0
                this.#columns.forEach((column, i) => {
                    const acc = group.accumulators[i]
                    switch (column.kind) {
                        case 'group':
                            result[column.alias] = cloneValue(group.keys[k++])
                            return
                        case 'count':
                            result[column.alias] = acc.count
                            return
                        case 'sum':
                            result[column.alias] =
                                column.scale == null
                                    ? acc.value
                                    : roundDecimal(acc.value as number | null, column.scale)
                            return
                        default:
                            result[column.alias] = cloneValue(acc.value)
                    }
                })
                if (this.#having == null || this.#having(result as Out)) results.push(result as Out)
            }
            return results
        })
    }
}
