/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    InvalidRequestException,
    Operator,
    TextCriterion,
    Words,
    type Criterion,
    type Predicate
} from 'wdc-persistence-domain'

import {
    and as andAll,
    condition as sqlCondition,
    falseCondition,
    fieldOf,
    isNoCondition,
    noCondition,
    or,
    val,
    type Condition,
    type Field
} from '../sql/Field.js'
import type { Column, Table } from '../sql/Table.js'

/** Converts a criterion value from the domain type to the column's. */
export type Converter<A, B> = (value: A) => B | null | undefined

type AnyCriterion<V> = Criterion<unknown, V> | Criterion<never, V>

/**
 * The pattern of a `LIKE`: text, or a refusal (400). `Criterion.restore` refuses first. A pattern that ends in an
 * escape left alone escapes nothing: some databases refuse it (PostgreSQL), others match nothing (H2) — it is refused
 * here, the same everywhere.
 */
function pattern(op: Operator, value: unknown): string {
    if (typeof value !== 'string') {
        throw new InvalidRequestException(`criterion: ${op} only applies to text`)
    }
    let escapes = 0
    for (let i = value.length - 1; i >= 0 && value[i] === TextCriterion.ESCAPE; i--) {
        escapes++
    }
    if (escapes % 2 !== 0) {
        throw new InvalidRequestException(`criterion: ${op} pattern ends in an escape that escapes nothing`)
    }
    return value
}

/** A value compared by order: nothing is not before or after anything — refused (400) rather than matching no row. */
function words(value: unknown): string {
    if (typeof value !== 'string') {
        throw new InvalidRequestException('criterion: WORDS only applies to text')
    }
    if (Words.split(value).length === 0) {
        throw new InvalidRequestException('criterion: WORDS needs a text with a word in it')
    }
    return value
}

function compared<B>(op: Operator, value: B | null | undefined): B {
    if (value == null) {
        throw new InvalidRequestException(`criterion: ${op} needs a value`)
    }
    return value
}

/**
 * The text without accents and in lower case, by `wdc_fold` (the words DDL): what `FLIKE` compares on both sides. The
 * column side is the expression of `foldIndex`, so a trigram index answers the condition.
 */
function folded(field: Field<unknown>): Field<string> {
    return fieldOf<string>({ render: (ctx) => `wdc_fold(${field.render(ctx)})` })
}

/**
 * The rows that do not match the condition, the rows without the field among them: `(c) IS NOT TRUE` holds when `c`
 * is false and when it is unknown (`NULL`), where `NOT (c)` would leave the second out.
 */
function excluded(c: Condition): Condition {
    return sqlCondition`(${c}) IS NOT TRUE`
}

/** In a list that may hold nothing (`null`): the values given, or no value. An empty list matches no row. */
function inList<B>(column: Field<B>, values: readonly (B | null | undefined)[]): Condition {
    if (values.length === 0) {
        return falseCondition()
    }
    const given = values.filter((v): v is B => v != null)
    if (given.length === values.length) {
        return column.in(given)
    }
    return given.length === 0 ? column.isNull() : column.in(given).or(column.isNull())
}

function condition<A, B>(
    column: Field<B>,
    predicate: Predicate<A>,
    converter: Converter<A, B> | undefined
): Condition | null {
    const op = predicate.operator

    if (op === 'IS_NULL') {
        return column.isNull()
    }
    if (op === 'IS_NOT_NULL') {
        return column.isNotNull()
    }

    const values = predicate.values.map((v) =>
        converter === undefined || v == null ? (v as unknown as B | null) : (converter(v) ?? null)
    )
    if (!Operator.accepts(op, values.length)) {
        // Refused, not dropped: dropping it would leave the field set with no condition behind it, and a delete
        // guarded by "the key is set" would go out without a WHERE. From the wire, Criterion.restore refuses first.
        throw new RangeError(`criterion: ${op} doesn't accept ${values.length} value(s)`)
    }

    const first = values[0]
    switch (op) {
        // equal to nothing is IS NULL, as the criterion promises: "= NULL" would match no row, in silence
        case 'EQ':
            return first == null ? column.isNull() : column.eq(first)
        case 'NE':
            return first == null ? column.isNotNull() : column.ne(first)
        case 'GT':
            return column.gt(compared(op, first))
        case 'GE':
            return column.ge(compared(op, first))
        case 'LT':
            return column.lt(compared(op, first))
        case 'LE':
            return column.le(compared(op, first))
        // the escape is declared: it is what containing/startingWith use, and not every database has a default one
        case 'LIKE':
            return column.like(pattern(op, first), TextCriterion.ESCAPE)
        case 'ILIKE':
            return column.likeIgnoreCase(pattern(op, first), TextCriterion.ESCAPE)
        // both sides folded by the function that folds for distinctValues, so the accents of either one do not count
        case 'FLIKE':
            return folded(column).like(folded(val(pattern(op, first))), TextCriterion.ESCAPE)
        // the words are cut and folded in the database, by the same functions that build the index (wordsDdl)
        case 'WORDS':
            return (column as unknown as Field<string>).matchesWords(words(first))
        case 'BETWEEN':
            return column.between(compared(op, first), compared(op, values[1]))
        case 'IN':
            return inList(column, values)
        default:
            return null
    }
}

/**
 * Translates a criteria field into a condition.
 *
 * Written once, here, instead of repeated per entity: a change in the way of filtering is not multiplied across every
 * repository, and adding a new operator means touching only this file.
 *
 * What stays per entity is only what it knows and the framework does not: which column matches each field and, when
 * the domain type differs from the column's, how to convert the value.
 *
 * <b>A field that is not set returns `null`</b> and stays out of the query; an entirely empty criteria results in
 * {@link noCondition} — never a false condition, which would turn "no filter" into "no results".
 */
export const CriterionTranslator = {
    /**
     * Condition of a field; with a converter, the value is converted before reaching the column.
     *
     * @typeParam A type of the value in the domain — the enum, `Date`, `number`
     * @typeParam B type of the column — `string`, the timestamp text, the decimal text
     */
    translate<A, B = A>(
        column: Field<B>,
        criterion: AnyCriterion<A> | null | undefined,
        converter?: Converter<A, B>
    ): Condition | null {
        if (criterion == null || !criterion.isSet()) {
            return null
        }
        const sets = criterion.sets()
        const of = (predicates: readonly Predicate<A>[]) =>
            predicates.map((p) => condition(column, p, converter)).filter((c): c is Condition => c !== null)
        // AND by default — that is what makes ge(start) with le(end) mean a range, and ne(1) with ne(2) exclude both.
        // The alternatives (or(), either()) join with OR among themselves, and the excluded ones (not()) let the rows
        // without the field through. All of it stays contained in the field.
        const ofField = of(sets.all)
        const any = of(sets.any)
        if (any.length > 0) {
            ofField.push(any.length === 1 ? any[0]! : or(...any))
        }
        for (const c of of(sets.none)) {
            ofField.push(excluded(c))
        }
        if (ofField.length === 0) {
            return null
        }
        return ofField.length === 1 ? ofField[0]! : andAll(...ofField)
    },

    /**
     * Condition of a field that applies to <b>several</b> columns: matches the row where any of them satisfies the
     * whole field — each column gets all of the field's requests, and the columns join with `OR`.
     *
     * It is the search for a term in several places — name, login, document — with a single criteria field. The
     * repository chooses the columns, so the disjunction stays a provisioned concept, like an ordering: the client asks
     * for the term, not for an `OR` over columns of its choice.
     *
     * @returns `null` when the field is not set, or there are no columns — as {@link translate}
     */
    translateAny<V>(columns: readonly Field<V>[], criterion: AnyCriterion<V> | null | undefined): Condition | null {
        const ofColumns: Condition[] = []
        for (const column of columns) {
            const c = CriterionTranslator.translate(column, criterion)
            if (c !== null) {
                ofColumns.push(c)
            }
        }
        if (ofColumns.length === 0) {
            return null
        }
        return ofColumns.length === 1 ? ofColumns[0] : or(...ofColumns)
    },

    /**
     * Condition of a field over the given table instance, not over the one that declared the column.
     *
     * Serves the correlated subselect, where the table instance has its own alias. The column goes in as a <b>name</b>:
     * the field that goes into the query is the one resolved in `t`, already qualified by its alias.
     */
    translateIn<A, B = A>(
        t: Table,
        column: Column<B>,
        criterion: AnyCriterion<A> | null | undefined,
        converter?: Converter<A, B>
    ): Condition | null {
        if (criterion == null || !criterion.isSet()) {
            return null
        }
        return CriterionTranslator.translate(CriterionTranslator.column(t, column), criterion, converter)
    },

    /**
     * The column, resolved in `t`.
     *
     * <b>Refuses when it does not exist, instead of ignoring the filter.</b> Returning {@link noCondition} there would
     * deliver the whole set as if the filter had been applied — a wrong answer, and a silent one.
     */
    column<V>(t: Table, column: Column<V>): Column<V> {
        const field = t.field(column)
        if (field === undefined) {
            throw new RangeError(`column ${column.name} does not exist in ${t.tableName}`)
        }
        return field
    },

    /**
     * Condition of the alternative groups (`Criteria.anyOf()`): at least one of them has to hold.
     *
     * Each group is translated by the same `apply` that translates the outer criteria, so a group has every operator,
     * and groups of its own. <b>A group that translates to no condition holds for every row</b>, and makes the whole
     * alternative hold: the result is then `null`, as for a field that is not set. Skipping that group instead would
     * turn "or anything" into "only the other groups".
     *
     * @returns `null` when there are no groups, or when one of them does not filter
     */
    anyOf<C>(
        groups: readonly C[] | null | undefined,
        apply: (group: C) => Condition | null | undefined
    ): Condition | null {
        if (groups == null || groups.length === 0) {
            return null
        }
        const alternatives: Condition[] = []
        for (const group of groups) {
            const c = apply(group)
            if (c == null || isNoCondition(c)) {
                return null
            }
            alternatives.push(c)
        }
        return alternatives.length === 1 ? alternatives[0] : or(...alternatives)
    },

    /** Joins the remaining conditions; an empty list returns {@link noCondition}. */
    and(conditions: readonly (Condition | null | undefined)[]): Condition {
        const useful = conditions.filter((c): c is Condition => c != null)
        return useful.length === 0 ? noCondition() : andAll(...useful)
    }
} as const
