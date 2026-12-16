/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Words } from '../criteria/Words.js'
import { InvalidRequestException } from '../exception/BusinessException.js'

/** A value of the field, and how many rows hold it. `null` is the blank: the rows with no value. */
export interface DistinctValue {
    readonly value: string | number | boolean | null
    readonly count: number
    /**
     * The value's label, when {@link DistinctValuesOptions.label} names the field that holds it: `null` for the rows
     * with a value and no label, and for the blank.
     */
    readonly label?: string | null
}

/** How {@link DistinctValuesRepository.distinctValues} reads. */
export interface DistinctValuesOptions {
    /**
     * How many values come back, 1 to {@link DistinctValuesRule.MAX_LIMIT}: more than a page of rows, so that a whole
     * domain (the cities of a country) comes in one call. More are not an error: {@link DistinctValues.more}.
     */
    readonly limit: number
    /**
     * Only the values whose text has this one, accents and case aside: the exact one first, then those that start with
     * it, then those that have it elsewhere. For an autocomplete. A text field only; a text with nothing but spaces
     * finds nothing.
     */
    readonly text?: string
    /**
     * Whether the blank comes, first, when some row has no value: the "(Blank)" of a filter. Default `true`. Never
     * with `text`.
     */
    readonly blank?: boolean
    /**
     * Another field of the bean, a text, that labels each value: a code and its name (`'3550308'`, `'São Paulo - SP'`).
     * The values then come in the order of their labels, and a {@link text} is looked for in the label. A value with two
     * labels comes once for each; one with none comes after the labelled ones.
     */
    readonly label?: string
}

/** The values of a field, in the order of {@link DistinctValuesOptions}. */
export interface DistinctValues {
    readonly values: readonly DistinctValue[]
    /** `true` when the rows hold more values than came back: the list is not the whole domain. Never cut in silence. */
    readonly more: boolean
}

/**
 * The domain of a field under a criteria: the values its rows hold, with their counts. It is what a filter panel
 * offers for each field, and what an autocomplete suggests. The slice of a panel's field leaves the field's own
 * filter out: `Criteria.without(criteria, 'state')`.
 */
export interface DistinctValuesRepository<C> {
    /**
     * @param field the bean field, as the mapping names it
     * @throws InvalidRequestException if the options do not hold together, or the field cannot be read this way
     */
    distinctValues(
        field: string,
        criteria: C | null | undefined,
        options: DistinctValuesOptions
    ): Promise<DistinctValues>
}

/** 0 the text itself, 1 starts with it, 2 has it, 3 does not have it; both folded. */
function rankOf(folded: string, asked: string): number {
    if (folded === asked) return 0
    const at = folded.indexOf(asked)
    return at === 0 ? 1 : at > 0 ? 2 : 3
}

function compareValues(a: DistinctValue['value'], b: DistinctValue['value']): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b
    const fa = Words.fold(String(a))
    const fb = Words.fold(String(b))
    if (fa !== fb) return fa < fb ? -1 : 1
    const ra = String(a)
    const rb = String(b)
    return ra === rb ? 0 : ra < rb ? -1 : 1
}

/** The rules every backend reads the values by, so that each gives the same answer. */
export const DistinctValuesRule = {
    /**
     * The candidates a backend reads before it orders them: an engine reads values in an order of its own (the bytes,
     * a collation), and the exact one or the shortest may lie beyond the first ones.
     */
    CANDIDATES: 300,

    /**
     * The most values a call returns: above the cap of a page of rows (`RowCap.MAX_ROWS`), because a value is small
     * and a filter of a list may offer a whole domain at once.
     */
    MAX_LIMIT: 10_000,

    /**
     * The options, checked: the limit, and the text folded (`''` when it has nothing but spaces: no value matches).
     *
     * @throws InvalidRequestException if the limit is out of range, or the blank is asked for with a text
     */
    check(options: DistinctValuesOptions): { limit: number; text: string | undefined; blank: boolean } {
        if (options.label !== undefined && options.label.length === 0) {
            throw new InvalidRequestException('distinct values take the name of a label field, not an empty one')
        }
        const limit = options.limit
        if (!Number.isInteger(limit) || limit < 1 || limit > DistinctValuesRule.MAX_LIMIT) {
            throw new InvalidRequestException(
                `distinct values take a limit of 1 to ${DistinctValuesRule.MAX_LIMIT}, not ${String(limit)}`
            )
        }
        if (options.text === undefined) return { limit, text: undefined, blank: options.blank !== false }
        if (options.blank === true) throw new InvalidRequestException('distinct values with a text take no blank')
        return { limit, text: Words.fold(options.text.trim()), blank: false }
    },

    /** How many candidates to read for a limit: {@link CANDIDATES}, or one more than the limit if that is more. */
    candidates(limit: number): number {
        return Math.max(DistinctValuesRule.CANDIDATES, limit + 1)
    },

    /**
     * The answer from the candidates a backend read: in the order of the rule, cut to the limit.
     *
     * Without a text, the blank first and then the values, by their folded text (numbers by value). With a text, the
     * values that have it (folded), the exact one first, then those that start with it, then the rest, each group by
     * its folded text.
     *
     * @param more whether the backend left values out of the candidates
     * @param labelled whether the candidates carry labels ({@link DistinctValuesOptions.label}): they order, and a text
     *   is looked for in them
     * @param searched the text of a candidate a text is looked for in, when it is not the whole label: the first part
     *   of a label made of several fields
     */
    answer(
        candidates: readonly DistinctValue[],
        checked: { limit: number; text: string | undefined },
        more: boolean,
        labelled = false,
        searched?: (candidate: DistinctValue) => string
    ): DistinctValues {
        if (checked.text === '') return { values: [], more: false }
        // by the label, when there is one: a value with none after the labelled ones; then by the value
        const compare = (a: DistinctValue, b: DistinctValue): number => {
            if (labelled && a.label !== b.label) {
                if (a.label == null) return 1
                if (b.label == null) return -1
                const byLabel = compareValues(a.label, b.label)
                if (byLabel !== 0) return byLabel
            }
            return compareValues(a.value, b.value)
        }
        let values: DistinctValue[]
        if (checked.text === undefined) {
            values = [...candidates].sort((a, b) => (a.value === null ? -1 : b.value === null ? 1 : compare(a, b)))
        } else {
            const asked = checked.text
            values = candidates
                .filter((v) => v.value !== null && (!labelled || v.label != null))
                .map((v) => {
                    const text = searched !== undefined ? searched(v) : String(labelled ? v.label : v.value)
                    return { v, rank: rankOf(Words.fold(text), asked) }
                })
                .filter((r) => r.rank < 3)
                .sort((a, b) => a.rank - b.rank || compare(a.v, b.v))
                .map((r) => r.v)
        }
        return { values: values.slice(0, checked.limit), more: more || values.length > checked.limit }
    }
}
