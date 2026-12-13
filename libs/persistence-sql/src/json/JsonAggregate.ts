/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    InvalidRequestException,
    type AggregateOrder,
    type Measure as DomainMeasure,
    type MeasureOptions as DomainMeasureOptions
} from 'wdc-persistence-domain'
import { inline, sql, type Condition, type Field } from '../sql/Field.js'
import type { WhereClause } from './JsonQuery.js'
import type { QueryContext } from './QueryContext.js'
import { JsonValueKinds, type JsonValueKind, type JsonValueKindName } from './JsonValueKind.js'

export type { AggregateFunction, AggregateOrder, AggregateRow, AggregateValue } from 'wdc-persistence-domain'

/** An expression of the mapping's table, for a group key or a measure over something that is not a field. */
export type MeasureExpression<T> = (table: T, ctx: QueryContext) => Field<unknown>

/** How a measure answers: the domain's options (`scale`, `round(…, scale)`) and the kind it reads as. */
export interface MeasureOptions extends DomainMeasureOptions {
    /** The kind the value reads as (`'dec'`: the exact text); a field's own kind by default, a number otherwise. */
    readonly kind?: JsonValueKindName
}

/**
 * The domain's {@link DomainMeasure | Measure} over a field of the mapping (by its name, as declared in the builder:
 * `'price'`) or over an expression of its table, and the kind its value reads as. A measure built by the domain's
 * `Measure` is one of these.
 */
export interface Measure<T> extends DomainMeasure<
    string | { bivariance(table: T, ctx: QueryContext): Field<unknown> }['bivariance']
> {
    /** The kind the value reads as. */
    readonly kind?: JsonValueKindName
}

/**
 * The measures of an aggregate: the domain's `Measure`, over an expression of the table as well, and with the kind the
 * value reads as.
 */
export const Measure = {
    /** `count(*)`: the rows of the group. */
    count<T = never>(): Measure<T> {
        return { fn: 'count' }
    },
    /** `count(DISTINCT x)`: the distinct non-null values of a field in the group. */
    countDistinct<T = never>(over: string | NoInfer<MeasureExpression<T>>): Measure<T> {
        return { fn: 'countDistinct', over }
    },
    /** `sum(x)`: a number, or the exact text for a decimal field (`addDec`) or kind `'dec'`. `null` over no row. */
    sum<T = never>(over: string | NoInfer<MeasureExpression<T>>, options?: MeasureOptions): Measure<T> {
        return { fn: 'sum', over, kind: options?.kind, scale: options?.scale }
    },
    /** `avg(x)`, as a number. `null` over no row. */
    avg<T = never>(over: string | NoInfer<MeasureExpression<T>>, options?: MeasureOptions): Measure<T> {
        return { fn: 'avg', over, scale: options?.scale }
    },
    /** `min(x)`, read as the field reads (a date stays a `Date`). `null` over no row. */
    min<T = never>(over: string | NoInfer<MeasureExpression<T>>, options?: MeasureOptions): Measure<T> {
        return { fn: 'min', over, kind: options?.kind }
    },
    /** `max(x)`, read as the field reads. `null` over no row. */
    max<T = never>(over: string | NoInfer<MeasureExpression<T>>, options?: MeasureOptions): Measure<T> {
        return { fn: 'max', over, kind: options?.kind }
    }
} as const

/**
 * A group key: a field of the mapping (by name, read as the field reads), an expression of the table (read as the
 * plain JSON value), or either with the kind it reads as.
 */
export type GroupKey<T> =
    string | MeasureExpression<T> | { readonly over: string | MeasureExpression<T>; readonly kind?: JsonValueKindName }

/**
 * What to aggregate over a mapping (`JsonQuery.aggregate`): the rows its conditions select, grouped by keys, with one
 * value per measure. The domain's `AggregateSpec` is one of these (a repository passes it on, with its `where`); this
 * one also takes expressions, the conditions, a projection and `HAVING`.
 *
 * @typeParam B the mapping's bean
 * @typeParam T the mapping's table
 * @typeParam G the names of the group keys
 * @typeParam M the names of the measures
 */
export interface AggregateSpec<B, T, G extends string, M extends string> {
    /** The values that make a group, by name; none: one group of every row (also over no row). */
    readonly groupBy?: { readonly [K in G]: GroupKey<T> }
    /** The values computed per group, by name. */
    readonly measures?: { readonly [K in M]: Measure<T> }
    /** The conditions of the rows: typically the repository's translation of its criteria. */
    readonly where?: WhereClause<T>
    /** A projection whose filtered relations (`ProjectionValues.filtered`) restrict the rows, as a fetch would. */
    readonly projection?: B | null
    /** `HAVING`, over the expressions of the group keys and measures. */
    readonly having?: (values: { readonly [K in NoInfer<G | M>]: Field<unknown> }) => Condition | null | undefined
    /** The order of the results; by default, by the group keys in their order, ascending (nulls last). */
    readonly orderBy?: readonly AggregateOrder<NoInfer<G | M>>[]
    /** The first groups only, in that order (`LIMIT`); none: every group. */
    readonly limit?: number
}

/** @internal The SQL of a measure and how its value reads, given the field's own expression and kind. */
export function measureSql(
    measure: Measure<unknown>,
    field: Field<unknown> | undefined,
    fieldKind: JsonValueKind<unknown> | undefined
): { expr: Field<unknown>; kind: JsonValueKind<unknown> } {
    const need = (): Field<unknown> => {
        if (field === undefined)
            throw new InvalidRequestException(`aggregate: ${measure.fn} needs a field or an expression`)
        return field
    }
    const own = measure.kind === undefined ? fieldKind : JsonValueKinds[measure.kind]
    const numeric = (): JsonValueKind<unknown> =>
        own?.exact === true
            ? JsonValueKinds.dec
            : own === JsonValueKinds.i32
              ? JsonValueKinds.i64
              : (own ?? JsonValueKinds.f64)
    const rounded = (expr: Field<unknown>): Field<unknown> =>
        measure.scale === undefined
            ? expr
            : sql`round((${expr})::numeric, ${inline(String(Math.trunc(measure.scale)))})`
    switch (measure.fn) {
        case 'count':
            return { expr: sql`count(*)`, kind: JsonValueKinds.i64 }
        case 'countDistinct':
            return { expr: sql`count(DISTINCT ${need()})`, kind: JsonValueKinds.i64 }
        case 'sum':
            return { expr: rounded(sql`sum(${need()})`), kind: numeric() }
        case 'avg':
            return { expr: rounded(sql`avg(${need()})`), kind: JsonValueKinds.f64 }
        case 'min':
            return { expr: sql`min(${need()})`, kind: own ?? JsonValueKinds.f64 }
        case 'max':
            return { expr: sql`max(${need()})`, kind: own ?? JsonValueKinds.f64 }
    }
}
