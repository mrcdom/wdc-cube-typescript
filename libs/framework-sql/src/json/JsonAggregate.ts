/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { sql, type Condition, type Field } from '../sql/Field.js'
import type { WhereClause } from './JsonQuery.js'
import type { QueryContext } from './QueryContext.js'
import { JsonValueKinds, type JsonValueKind, type JsonValueKindName } from './JsonValueKind.js'

/** The aggregate functions of a {@link Measure}. */
export type AggregateFunction = 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max'

/** An expression of the mapping's table, for a measure over something that is not a field of the mapping. */
export type MeasureExpression<T> = (table: T, ctx: QueryContext) => Field<unknown>

/**
 * One value computed per group of an aggregate: a function over a field of the mapping (by its name, as declared in the
 * builder: `'price'`) or over an expression of its table.
 */
export interface Measure<T> {
    readonly fn: AggregateFunction
    /** The field (by name) or the expression; absent for `count()`. */
    readonly over?: string | MeasureExpression<T>
    /** The kind the expression reads as (for `min`/`max` of an expression; the field's own kind otherwise). */
    readonly kind?: JsonValueKindName
}

/** The measures of an aggregate. */
export const Measure = {
    /** `count(*)`: the rows of the group. */
    count<T = never>(): Measure<T> {
        return { fn: 'count' }
    },
    /** `count(DISTINCT x)`: the distinct non-null values of a field in the group. */
    countDistinct<T>(over: string | MeasureExpression<T>): Measure<T> {
        return { fn: 'countDistinct', over }
    },
    /** `sum(x)`: a number, or the exact text for a decimal field (`addDec`). `null` over no row. */
    sum<T>(over: string | MeasureExpression<T>, kind?: JsonValueKindName): Measure<T> {
        return { fn: 'sum', over, kind }
    },
    /** `avg(x)`: a number, or the exact text for a decimal field. */
    avg<T>(over: string | MeasureExpression<T>, kind?: JsonValueKindName): Measure<T> {
        return { fn: 'avg', over, kind }
    },
    /** `min(x)`, read as the field reads (a date stays a `Date`). */
    min<T>(over: string | MeasureExpression<T>, kind?: JsonValueKindName): Measure<T> {
        return { fn: 'min', over, kind }
    },
    /** `max(x)`, read as the field reads. */
    max<T>(over: string | MeasureExpression<T>, kind?: JsonValueKindName): Measure<T> {
        return { fn: 'max', over, kind }
    }
} as const

/** One key of the order of an aggregate: a group field or a measure, by name. */
export interface AggregateOrder {
    readonly by: string
    readonly desc?: boolean
}

/**
 * What to aggregate over a mapping (`JsonQuery.aggregate`): the rows its conditions select, grouped by fields of the
 * mapping, with one value per measure.
 *
 * @typeParam B the mapping's bean: the group keys are read into one, as a fetch would read those fields
 * @typeParam T the mapping's table
 * @typeParam M the names of the measures
 */
export interface AggregateSpec<B, T, M extends string> {
    /** The fields of the mapping (by name) whose values make a group; none: one group of every row. */
    readonly groupBy?: readonly string[]
    /** The values computed per group, by name. */
    readonly measures: { readonly [K in M]: Measure<T> }
    /** The conditions of the rows: typically the repository's translation of its criteria. */
    readonly where?: WhereClause<T>
    /** A projection whose filtered relations (`ProjectionValues.filtered`) restrict the rows, as a fetch would. */
    readonly projection?: B | null
    /** `HAVING`, over the measures' expressions. */
    readonly having?: (measures: { readonly [K in M]: Field<unknown> }) => Condition | null | undefined
    /** The order of the groups; by default, by the group fields in their order, ascending. */
    readonly orderBy?: readonly AggregateOrder[]
}

/** A value of a measure. */
export type AggregateValue = number | string | boolean | Date | null

/** A group of an aggregate: its keys (read into a bean) and its measures. */
export interface AggregateRow<B, M extends string> {
    readonly group: B
    readonly values: { readonly [K in M]: AggregateValue }
}

/** @internal The SQL of a measure and how its value reads, given the field's own expression and kind. */
export function measureSql(
    measure: Measure<unknown>,
    field: Field<unknown> | undefined,
    fieldKind: JsonValueKind<unknown> | undefined
): { expr: Field<unknown>; kind: JsonValueKind<unknown> } {
    const need = (): Field<unknown> => {
        if (field === undefined) throw new Error(`aggregate: ${measure.fn} needs a field or an expression`)
        return field
    }
    const numeric = (): JsonValueKind<unknown> =>
        fieldKind?.exact === true ? JsonValueKinds.dec : (fieldKind ?? JsonValueKinds.f64)
    switch (measure.fn) {
        case 'count':
            return { expr: sql`count(*)`, kind: JsonValueKinds.i64 }
        case 'countDistinct':
            return { expr: sql`count(DISTINCT ${need()})`, kind: JsonValueKinds.i64 }
        case 'sum':
            return { expr: sql`sum(${need()})`, kind: numeric() }
        case 'avg':
            return {
                expr: sql`avg(${need()})`,
                kind: fieldKind?.exact === true ? JsonValueKinds.dec : JsonValueKinds.f64
            }
        case 'min':
            return { expr: sql`min(${need()})`, kind: fieldKind ?? JsonValueKinds.f64 }
        case 'max':
            return { expr: sql`max(${need()})`, kind: fieldKind ?? JsonValueKinds.f64 }
    }
}
