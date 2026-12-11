/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { filteredBean } from './FilteredBean.js'
import { ProjectionList, ProjectionSet } from './ProjectionList.js'

/**
 * Sentinel values that mark a field as projected.
 *
 * A projection is a bean of the entity whose fields that are not `undefined` (nor `null`) are the ones to fetch, or to
 * write. These are the values to put in them, one per kind of field — what the value is does not matter, only that
 * there is one:
 *
 * ```ts
 * const projection: Product = { id: PV.i64, name: PV.str, items: PV.singletonList({ id: PV.i64 }, criteria) }
 * ```
 *
 * **Numeric kinds.** JavaScript has one number type, so every numeric kind (`i8` … `i64`, `f32`, `f64`, `bInt`) is a
 * `number`; a column wider than `Number.MAX_SAFE_INTEGER` is outside this framework's contract. Decimals (`bDec`,
 * Java's `BigDecimal`) are a `string` — exact text such as `'12.50'`, never a binary float. Dates: `date` and
 * `offsetDateTime` are `Date`s; `localDate` is an ISO `YYYY-MM-DD` string. Binary is a `Uint8Array`.
 */
export class ProjectionValues {
    static readonly INSTANCE: ProjectionValues = Object.freeze(new ProjectionValues())

    readonly bool: boolean = true
    readonly i8: number = 1
    readonly i16: number = 1
    readonly i32: number = 1
    readonly i64: number = 1
    readonly f32: number = 1
    readonly f64: number = 1
    readonly chr: string = 'A'
    readonly str: string = '~'
    readonly bin: Uint8Array = new Uint8Array(0)

    readonly bInt: number = 1
    readonly bDec: string = '1'
    readonly date: Date = new Date(115754400000)
    readonly localDate: string = '0001-01-01'
    readonly offsetDateTime: Date = new Date(-62135596800000)

    private constructor() {
        // Use INSTANCE.
    }

    /** A projected 1:N collection as a list: the item's projection plus the child criteria. */
    singletonList<T>(bean: T, criteria?: unknown): ProjectionList<T> {
        return new ProjectionList(bean, criteria)
    }

    /** A projected 1:N collection as a set: the item's projection plus the child criteria. */
    singletonSet<T>(bean: T, criteria?: unknown): ProjectionSet<T> {
        return new ProjectionSet(bean, criteria)
    }

    /** The projection of a to-one relation carrying the related entity's criteria (see {@link filteredBean}). */
    filtered<T extends object>(bean: T, criteria: unknown): T {
        return filteredBean(bean, criteria)
    }
}
