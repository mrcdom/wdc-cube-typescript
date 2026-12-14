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
 * @typeParam W the condition of a filtered measure ({@link Measure.filtered}): a repository's criteria, or a backend's
 *              own condition
 */
export interface Measure<O = string, W = unknown> {
    readonly fn: AggregateFunction
    /** The field; absent for `count()`. */
    readonly over?: O
    /** The decimal places a `sum`/`avg` is rounded to. */
    readonly scale?: number
    /**
     * Only the rows of the group that also meet this condition count for the measure (SQL's `FILTER (WHERE …)`, the
     * `CALCULATE` of a DAX measure); the group itself is the same. Absent: every row of the group.
     */
    readonly where?: W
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
    count<O = never>(): Measure<O, never> {
        return { fn: 'count' }
    },
    countDistinct<O = string>(over: O): Measure<O, never> {
        return { fn: 'countDistinct', over }
    },
    sum<O = string>(over: O, options?: MeasureOptions): Measure<O, never> {
        return { fn: 'sum', over, scale: options?.scale }
    },
    avg<O = string>(over: O, options?: MeasureOptions): Measure<O, never> {
        return { fn: 'avg', over, scale: options?.scale }
    },
    min<O = string>(over: O): Measure<O, never> {
        return { fn: 'min', over }
    },
    max<O = string>(over: O): Measure<O, never> {
        return { fn: 'max', over }
    },
    /**
     * The measure over the rows of its group that also meet `where`; the groups are the same. A group none of whose
     * rows meet it answers as over no row: `count` and `countDistinct` 0, the others `null`.
     */
    filtered<O, W>(measure: Measure<O, unknown>, where: W): Measure<O, W> {
        return { ...measure, where }
    }
} as const

/** The period a {@link TimeGroup} groups by. */
export type TimeUnit = 'day' | 'month' | 'year'

/**
 * A group key over a date field: its value is the first day of its period (`2024-03-01` for any day of March 2024),
 * read as the field reads. A row with no date is a group of its own, as a null key.
 */
export interface TimeGroup<F = string> {
    readonly field: F
    readonly by: TimeUnit
}

/** The group keys over a date field: by day, month or year. */
export const Group = {
    day<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'day' }
    },
    month<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'month' }
    },
    year<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'year' }
    }
} as const

/** A group key of the domain: a field of the bean by name, or a period of a date field. */
export type GroupKey = string | TimeGroup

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
 * @typeParam W the condition of the filtered measures: for a repository, its criteria
 */
export interface AggregateSpec<G extends string = never, M extends string = never, W = unknown> {
    /**
     * The fields that make a group (by name, each read as the field reads, or a period of a date field:
     * {@link Group}); none: one group of every row.
     */
    readonly groupBy?: { readonly [K in G]: GroupKey }
    /** The values computed per group, by name. */
    readonly measures?: { readonly [K in M]: Measure<string, W> }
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
        spec: AggregateSpec<G, M, C>
    ): Promise<AggregateRow<G | M>[]>
}

/** Helpers of an {@link AggregateSpec}. */
export const Aggregates = {
    /**
     * The spec with the condition of each filtered measure translated — a repository's criteria into its backend's
     * condition, as the repository translates its own criteria.
     */
    mapWhere<G extends string, M extends string, W, X>(
        spec: AggregateSpec<G, M, W>,
        translate: (where: W) => X
    ): AggregateSpec<G, M, X> {
        const measures = spec.measures as { readonly [name: string]: Measure<string, W> } | undefined
        if (measures === undefined) {
            return spec as unknown as AggregateSpec<G, M, X>
        }
        const mapped: { [name: string]: Measure<string, X> } = {}
        for (const [name, measure] of Object.entries(measures)) {
            const { where, ...rest } = measure
            mapped[name] = where === undefined ? rest : { ...rest, where: translate(where) }
        }
        return { ...spec, measures: mapped } as AggregateSpec<G, M, X>
    }
} as const
