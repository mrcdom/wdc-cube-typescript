/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { InvalidRequestException } from '../exception/BusinessException.js'

/** The functions a {@link Measure} computes over the rows of a group. */
export type AggregateFunction = 'count' | 'countDistinct' | 'sum' | 'sumOf' | 'avg' | 'min' | 'max' | 'first' | 'last'

/** How a measure answers. */
export interface MeasureOptions {
    /** Rounds a `sum`, `sumOf` or `avg` to this many decimal places. */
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
    /** The field; absent for `count()` and `sumOf`. */
    readonly over?: O
    /** The fields a `sumOf` adds up. */
    readonly of?: readonly O[]
    /** The decimal places a `sum`/`avg` is rounded to. */
    readonly scale?: number
    /**
     * Only the rows of the group that also meet this condition count for the measure (SQL's `FILTER (WHERE …)`, the
     * `CALCULATE` of a DAX measure); the group itself is the same. Absent: every row of the group.
     */
    readonly where?: W
    /** The field that orders the rows of a `first`/`last`: the value is that of the row with the lowest/highest one. */
    readonly by?: O
}

/**
 * The measures of an aggregate. Every backend answers them alike:
 *
 * - `count()`: the rows of the group;
 * - `countDistinct(f)`: the distinct values of `f` in the group, nulls aside;
 * - `sum(f)`, `avg(f)`, `min(f)`, `max(f)`: over the values of `f`, nulls aside, and `null` when there is none.
 * - `sumOf([f, g])`: the sum of the fields of each row, a field without a value counting 0 — the sum of `sum(f)` and
 *   `sum(g)`, as one measure that orders the groups; `null` when no row has a value in any of them.
 *   `avg` is a number; `sum` of a decimal field keeps the exact text; `min`/`max` read as the field reads;
 * - `first(f, by)`, `last(f, by)`: the value of `f` in the row with the lowest (highest) `by` — the rows with no `by`
 *   aside, `null` when none has one. A tie on `by` answers the value of any of the tied rows.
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
    /** The sum of several fields of each row, as one measure; see {@link Measure}. */
    sumOf<O = string>(of: readonly O[], options?: MeasureOptions): Measure<O, never> {
        if (of.length === 0) throw new InvalidRequestException('aggregate: sumOf needs at least one field')
        return { fn: 'sumOf', of: [...of], scale: options?.scale }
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
    /** The value of `over` in the row with the lowest `by` (the first in that order), as the field reads. */
    first<O = string>(over: O, by: O): Measure<O, never> {
        return { fn: 'first', over, by }
    },
    /** The value of `over` in the row with the highest `by` (the last in that order), as the field reads. */
    last<O = string>(over: O, by: O): Measure<O, never> {
        return { fn: 'last', over, by }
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

/**
 * One range of a {@link RangeGroup}: from `from`, included, to `to`, left out; an absent bound is open. A bound is a
 * number, or the text of a date (`2024-03-01`) for a date field.
 */
export interface Range {
    readonly from?: number | string
    readonly to?: number | string
}

/**
 * A group key by ranges of a field's value: its value is the name of the range the row falls in. A row with no value,
 * or with one in no range, is the null group. The ranges may not overlap. The groups order as the ranges are declared.
 */
export interface RangeGroup<F = string> {
    readonly field: F
    readonly ranges: { readonly [name: string]: Range }
}

/**
 * A group key by named conditions: its value is the name of the first condition the row meets, in their declared order
 * (SQL's `CASE WHEN … THEN 'name'`); a row that meets none is the null group. The groups order as declared.
 *
 * @typeParam W the condition: for a repository, its criteria
 */
export interface CaseGroup<W = unknown> {
    readonly cases: { readonly [name: string]: W }
}

/**
 * A group key by the map tile a point field falls in, at a zoom from 0 to 29: its value is the tile as `zoom/x/y` (the
 * web map tiles). A row with no point is the null group. Only a backend with points has it (Elasticsearch).
 */
export interface TileGroup<F = string> {
    readonly field: F
    readonly tile: number
}

/**
 * The group keys beyond a field: a period of a date field (day, month or year), ranges of a value, named conditions,
 * and the tile of a point.
 */
export const Group = {
    day<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'day' }
    },
    month<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'month' }
    },
    year<F = string>(field: F): TimeGroup<F> {
        return { field, by: 'year' }
    },
    ranges<F = string>(field: F, ranges: { readonly [name: string]: Range }): RangeGroup<F> {
        return { field, ranges }
    },
    cases<W>(cases: { readonly [name: string]: W }): CaseGroup<W> {
        return { cases }
    },
    tile<F = string>(field: F, zoom: number): TileGroup<F> {
        return { field, tile: zoom }
    }
} as const

/**
 * A group key of the domain: a field of the bean by name, a period of a date field, ranges of a value, named
 * conditions, or the tile of a point.
 *
 * @typeParam W the condition of a {@link CaseGroup}
 */
export type GroupKey<W = unknown> = string | TimeGroup | RangeGroup | CaseGroup<W> | TileGroup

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
    readonly groupBy?: { readonly [K in G]: GroupKey<W> }
    /** The values computed per group, by name. */
    readonly measures?: { readonly [K in M]: Measure<string, W> }
    /** The order of the results; by default by the group keys in their order, ascending, nulls last. */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
    /** The first groups only, in that order (a top-N); none: every group. */
    readonly limit?: number
    /**
     * Group keys the `limit` counts within: the first `limit` groups of each value of these keys (SQL's `row_number()
     * OVER (PARTITION BY …)`), in the order of `orderBy` — a top-N inside each group of an outer key. With no `limit`,
     * refused.
     */
    readonly per?: readonly NoInfer<G>[]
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
     * The spec with each condition translated — of a filtered measure and of a {@link CaseGroup} — a repository's
     * criteria into its backend's condition, as the repository translates its own criteria.
     */
    mapWhere<G extends string, M extends string, W, X>(
        spec: AggregateSpec<G, M, W>,
        translate: (where: W) => X
    ): AggregateSpec<G, M, X> {
        const measures = spec.measures as { readonly [name: string]: Measure<string, W> } | undefined
        const groups = spec.groupBy as { readonly [name: string]: GroupKey<W> } | undefined
        let mappedMeasures: { [name: string]: Measure<string, X> } | undefined
        if (measures !== undefined) {
            mappedMeasures = {}
            for (const [name, measure] of Object.entries(measures)) {
                const { where, ...rest } = measure
                mappedMeasures[name] = where === undefined ? rest : { ...rest, where: translate(where) }
            }
        }
        let mappedGroups: { [name: string]: GroupKey<X> } | undefined
        if (groups !== undefined) {
            mappedGroups = {}
            for (const [name, key] of Object.entries(groups)) {
                if (Aggregates.isCases(key)) {
                    const cases: { [name: string]: X } = {}
                    for (const [label, where] of Object.entries(key.cases)) cases[label] = translate(where)
                    mappedGroups[name] = { cases }
                } else {
                    mappedGroups[name] = key
                }
            }
        }
        return {
            ...spec,
            ...(mappedGroups === undefined ? {} : { groupBy: mappedGroups }),
            ...(mappedMeasures === undefined ? {} : { measures: mappedMeasures })
        } as AggregateSpec<G, M, X>
    },

    isTime(key: unknown): key is TimeGroup {
        return typeof key === 'object' && key !== null && 'by' in key
    },
    isRanges(key: unknown): key is RangeGroup {
        return typeof key === 'object' && key !== null && 'ranges' in key
    },
    isCases<W>(key: unknown): key is CaseGroup<W> {
        return typeof key === 'object' && key !== null && 'cases' in key
    },
    isTile(key: unknown): key is TileGroup {
        return typeof key === 'object' && key !== null && 'tile' in key
    },

    /**
     * The ranges of a {@link RangeGroup}, in their declared order, checked: at least one, each with a bound, `from`
     * below `to`, the bounds of one kind (numbers, or texts of dates), and no two that overlap. Refused with
     * `InvalidRequestException`.
     */
    ranges(
        group: RangeGroup<unknown>
    ): { readonly name: string; readonly from?: number | string; readonly to?: number | string }[] {
        const entries = Object.entries(group.ranges ?? {})
        if (entries.length === 0) {
            throw new InvalidRequestException('aggregate: a range group needs at least one range')
        }
        let kind: string | undefined
        const ranges = entries.map(([name, range]) => {
            const { from, to } = range ?? {}
            if (from === undefined && to === undefined) {
                throw new InvalidRequestException(`aggregate: the range ${name} has no bound`)
            }
            for (const bound of [from, to]) {
                if (bound === undefined) continue
                const k = typeof bound
                if ((k !== 'number' || !Number.isFinite(bound)) && k !== 'string') {
                    throw new InvalidRequestException(
                        `aggregate: the range ${name} has a bound that is not a number or a date`
                    )
                }
                if (kind !== undefined && k !== kind) {
                    throw new InvalidRequestException(
                        'aggregate: the bounds of a range group are all numbers or all dates'
                    )
                }
                kind = k
            }
            if (from !== undefined && to !== undefined && !(from < to)) {
                throw new InvalidRequestException(`aggregate: the range ${name} starts at or past its end`)
            }
            return { name, from, to }
        })
        const below = (a: number | string | undefined, b: number | string | undefined) =>
            a === undefined || b === undefined || a < b
        for (let i = 0; i < ranges.length; i++) {
            for (let j = i + 1; j < ranges.length; j++) {
                const a = ranges[i]!
                const b = ranges[j]!
                // two ranges overlap unless one ends at or before the other starts
                const apart =
                    (a.to !== undefined && b.from !== undefined && a.to <= b.from) ||
                    (b.to !== undefined && a.from !== undefined && b.to <= a.from)
                if (!apart && below(a.from, b.to) && below(b.from, a.to)) {
                    throw new InvalidRequestException(`aggregate: the ranges ${a.name} and ${b.name} overlap`)
                }
            }
        }
        return ranges
    },

    /**
     * The `per` keys of a spec, checked: with a `limit`, each a group key, and not every one of them. Refused with
     * `InvalidRequestException`; none: an empty list.
     */
    per(spec: AggregateSpec<string, string, unknown>): readonly string[] {
        const per = spec.per ?? []
        if (per.length === 0) return []
        if (spec.limit === undefined) {
            throw new InvalidRequestException('aggregate: per counts a limit within groups, and there is no limit')
        }
        const keys = Object.keys(spec.groupBy ?? {})
        for (const key of per) {
            if (!keys.includes(key)) {
                throw new InvalidRequestException(`aggregate: per names ${key}, which is not a group key`)
            }
        }
        if (new Set(per).size !== per.length) {
            throw new InvalidRequestException('aggregate: per names a key twice')
        }
        if (per.length >= keys.length) {
            throw new InvalidRequestException('aggregate: per names every group key, so each group would be its own')
        }
        return per
    }
} as const
