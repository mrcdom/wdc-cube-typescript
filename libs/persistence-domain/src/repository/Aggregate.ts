/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** The functions a {@link Measure} computes over the rows of a group. */
export type AggregateFunction = 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max'

/** How a measure answers. */
export interface MeasureOptions {
    /** Rounds a `sum`/`avg` to this many decimal places. */
    readonly scale?: number
}

/**
 * One value computed per group of an aggregate: a function over a field of the bean, by its name (`'price'`).
 *
 * A backend may take more than a name in `over` (the SQL one takes an expression of its table): `O` is what it takes.
 *
 * @typeParam O what the measure is over — a field name here
 */
export interface Measure<O = string> {
    readonly fn: AggregateFunction
    /** The field; absent for `count()`. */
    readonly over?: O
    /** The decimal places a `sum`/`avg` is rounded to. */
    readonly scale?: number
}

/**
 * The measures of an aggregate. Every backend answers them alike:
 *
 * - `count()`: the rows of the group;
 * - `countDistinct(f)`: the distinct values of `f` in the group, nulls aside;
 * - `sum(f)`, `avg(f)`, `min(f)`, `max(f)`: over the values of `f`, nulls aside, and `null` when there is none.
 *   `avg` is a number; `sum` of a decimal field keeps the exact text; `min`/`max` read as the field reads.
 */
export const Measure = {
    count<O = never>(): Measure<O> {
        return { fn: 'count' }
    },
    countDistinct<O = string>(over: O): Measure<O> {
        return { fn: 'countDistinct', over }
    },
    sum<O = string>(over: O, options?: MeasureOptions): Measure<O> {
        return { fn: 'sum', over, scale: options?.scale }
    },
    avg<O = string>(over: O, options?: MeasureOptions): Measure<O> {
        return { fn: 'avg', over, scale: options?.scale }
    },
    min<O = string>(over: O): Measure<O> {
        return { fn: 'min', over }
    },
    max<O = string>(over: O): Measure<O> {
        return { fn: 'max', over }
    }
} as const

/** One key of the order of an aggregate: a group key or a measure, by name. */
export interface AggregateOrder<N extends string = string> {
    readonly by: N
    readonly desc?: boolean
}

/**
 * What to aggregate over the rows a repository's criteria select: grouped by fields of the bean, with one value per
 * measure.
 *
 * @typeParam G the names of the group keys
 * @typeParam M the names of the measures
 */
export interface AggregateSpec<G extends string = never, M extends string = never> {
    /** The fields that make a group (by name, each read as the field reads); none: one group of every row. */
    readonly groupBy?: { readonly [K in G]: string }
    /** The values computed per group, by name. */
    readonly measures?: { readonly [K in M]: Measure }
    /** The order of the results; by default by the group keys in their order, ascending, nulls last. */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
    /** The first groups only, in that order (a top-N); none: every group. */
    readonly limit?: number
}

/** A value of an aggregate. */
export type AggregateValue = number | string | boolean | Date | Uint8Array | null

/** One result of an aggregate: the group keys and the measures, by name. */
export type AggregateRow<K extends string> = { readonly [P in K]: AggregateValue }

/**
 * A repository that aggregates the rows its criteria select. It is a capability of its own, apart from
 * `ReadOnlyRepository`: a repository says it can by implementing it.
 *
 * With group keys, one result per group (a null key is a group of its own), none over no row; without, one result,
 * also over no row. A name of `groupBy` or `measures` that is not a field the repository can aggregate over, a name
 * declared twice, an order by a name that is neither, or a `limit` that is not a positive integer is refused.
 *
 * @typeParam C search criteria type
 */
export interface AggregatingRepository<C> {
    aggregate<G extends string = never, M extends string = never>(
        criteria: C,
        spec: AggregateSpec<G, M>
    ): Promise<AggregateRow<G | M>[]>
}
