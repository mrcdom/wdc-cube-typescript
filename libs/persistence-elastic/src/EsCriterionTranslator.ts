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

import { queryValue, type DocField } from './DocField.js'
import type { EsQuery } from './EsExecutor.js'

type AnyCriterion<V> = Criterion<unknown, V> | Criterion<never, V>

/** Converts the value of a criterion to the value the field holds. */
export type EsConverter<A> = (value: A) => unknown

const MATCH_NONE: EsQuery = { match_none: {} }

function filter(...clauses: EsQuery[]): EsQuery {
    return { bool: { filter: clauses } }
}

function should(...clauses: EsQuery[]): EsQuery {
    return { bool: { should: clauses, minimum_should_match: 1 } }
}

function not(clause: EsQuery): EsQuery {
    return { bool: { must_not: [clause] } }
}

/** The field holds a value: present, and not `''` when the blank counts it. */
function present(field: DocField): EsQuery {
    const exists: EsQuery = { exists: { field: field.exact } }
    return field.blank === 'absentOrEmpty'
        ? { bool: { filter: [exists], must_not: [{ term: { [field.exact]: '' } }] } }
        : exists
}

/** `ILIKE`'s and `LIKE`'s pattern (`%`, `_`, `\` to escape) as a `wildcard` pattern (`*`, `?`, `\`). */
function wildcard(op: Operator, value: unknown): string {
    if (typeof value !== 'string') {
        throw new InvalidRequestException(`criterion: ${op} only applies to text`)
    }
    let out = ''
    for (let i = 0; i < value.length; i++) {
        const c = value[i]!
        if (c === TextCriterion.ESCAPE) {
            const next = value[i + 1]
            if (next === undefined) {
                throw new InvalidRequestException(`criterion: ${op} pattern ends in an escape that escapes nothing`)
            }
            out += /[*?\\]/.test(next) ? '\\' + next : next
            i++
        } else if (c === '%') {
            out += '*'
        } else if (c === '_') {
            out += '?'
        } else {
            out += /[*?\\]/.test(c) ? '\\' + c : c
        }
    }
    return out
}

function compared(op: Operator, value: unknown): unknown {
    if (value == null) {
        throw new InvalidRequestException(`criterion: ${op} needs a value`)
    }
    return queryValue(value)
}

function range(field: DocField, bounds: { [bound: string]: unknown }): EsQuery {
    return { range: { [field.exact]: field.format === undefined ? bounds : { ...bounds, format: field.format } } }
}

function equal(field: DocField, value: unknown): EsQuery {
    return { term: { [field.exact]: queryValue(value) } }
}

function inList(field: DocField, values: readonly unknown[]): EsQuery {
    if (values.length === 0) {
        return MATCH_NONE
    }
    const given = values.filter((v) => v != null).map(queryValue)
    const terms: EsQuery =
        given.length === 1 ? { term: { [field.exact]: given[0] } } : { terms: { [field.exact]: given } }
    if (given.length === values.length) {
        return terms
    }
    return given.length === 0
        ? EsCriterionTranslator.isBlank(field)
        : should(terms, EsCriterionTranslator.isBlank(field))
}

function clause<A>(field: DocField, predicate: Predicate<A>, converter: EsConverter<A> | undefined): EsQuery | null {
    const op = predicate.operator

    if (op === 'IS_NULL') {
        return EsCriterionTranslator.isBlank(field)
    }
    if (op === 'IS_NOT_NULL') {
        return present(field)
    }
    if (field.kind === 'geo') {
        throw new InvalidRequestException(`criterion: ${field.name} is a point, compared by nothing but its absence`)
    }

    const values = predicate.values.map((v) => (converter === undefined || v == null ? v : converter(v)))
    if (!Operator.accepts(op, values.length)) {
        // refused, not dropped — as in SQL: a field set with no condition behind it would widen the search in silence
        throw new RangeError(`criterion: ${op} doesn't accept ${values.length} value(s)`)
    }

    const first = values[0]
    switch (op) {
        // equal to nothing is blank, as the criterion promises
        case 'EQ':
            return first == null ? EsCriterionTranslator.isBlank(field) : equal(field, first)
        // as in SQL, "different" leaves out the documents without the field
        case 'NE':
            return first == null
                ? present(field)
                : { bool: { filter: [present(field)], must_not: [equal(field, first)] } }
        case 'GT':
            return range(field, { gt: compared(op, first) })
        case 'GE':
            return range(field, { gte: compared(op, first) })
        case 'LT':
            return range(field, { lt: compared(op, first) })
        case 'LE':
            return range(field, { lte: compared(op, first) })
        case 'BETWEEN':
            return range(field, { gte: compared(op, first), lte: compared(op, values[1]) })
        case 'IN':
            return inList(field, values)
        // the keyword compared with the pattern: case kept (LIKE) or aside (ILIKE), accents kept — as PostgreSQL does
        case 'LIKE':
            return { wildcard: { [field.exact]: { value: wildcard(op, first) } } }
        case 'ILIKE':
            return { wildcard: { [field.exact]: { value: wildcard(op, first), case_insensitive: true } } }
        // the words folded and cut by the domain's rule, against the subfield that indexes their beginnings
        case 'WORDS': {
            if (field.words === undefined) {
                throw new InvalidRequestException(`criterion: ${field.name} has no word search`)
            }
            const words = typeof first === 'string' ? Words.split(Words.fold(first)) : []
            if (words.length === 0) {
                throw new InvalidRequestException('criterion: WORDS needs a text with a word in it')
            }
            return { match: { [field.words]: { query: words.join(' '), operator: 'and' } } }
        }
        default:
            return null
    }
}

/**
 * Translates the criteria of a repository into the Query DSL, with the meaning they have in SQL: `EQ null` and
 * `IS_NULL` match the blank documents (absent, or `''` for a field whose blank counts it), `NE` leaves them out, `IN`
 * with a `null` matches them too, ranges and patterns never do. Every clause is a filter (no score), which the
 * request cache can keep.
 *
 * `null` is "no condition" (every document); {@link EsCriterionTranslator.none} matches none.
 */
export const EsCriterionTranslator = {
    /** The condition of one field's criterion; `null` when it is not set. */
    translate<A>(
        field: DocField,
        criterion: AnyCriterion<A> | null | undefined,
        converter?: EsConverter<A>
    ): EsQuery | null {
        if (criterion == null || !criterion.isSet()) {
            return null
        }
        const ofField: EsQuery[] = []
        for (const predicate of criterion.predicates()) {
            const c = clause(field, predicate, converter)
            if (c !== null) ofField.push(c)
        }
        if (ofField.length === 0) {
            return null
        }
        if (ofField.length === 1) {
            return ofField[0]!
        }
        // AND by default, OR only when the field was marked with or() — as in SQL
        return criterion.disjunctive() ? should(...ofField) : filter(...ofField)
    },

    /**
     * The field holds one of the values — the second half of a semi-join (`DocQuery.values`): no value is no
     * document, a `null` among them matches the blank ones too.
     */
    inValues(field: DocField, values: readonly unknown[]): EsQuery {
        return inList(field, values)
    },

    /** The groups of `anyOf`: one of them; a group with no condition matches every document. */
    anyOf<C>(groups: readonly C[] | null | undefined, apply: (group: C) => EsQuery | null | undefined): EsQuery | null {
        if (groups == null || groups.length === 0) {
            return null
        }
        const alternatives: EsQuery[] = []
        for (const group of groups) {
            const c = apply(group)
            if (c == null) return null
            alternatives.push(c)
        }
        return alternatives.length === 1 ? alternatives[0]! : should(...alternatives)
    },

    /** Every condition; `null` (every document) when there is none. */
    and(clauses: readonly (EsQuery | null | undefined)[]): EsQuery | null {
        const useful = clauses.filter((c): c is EsQuery => c != null)
        return useful.length === 0 ? null : useful.length === 1 ? useful[0]! : filter(...useful)
    },

    /** One of the conditions; one that is `null` matches every document. */
    or(clauses: readonly (EsQuery | null | undefined)[]): EsQuery | null {
        if (clauses.length === 0 || clauses.some((c) => c == null)) return null
        return clauses.length === 1 ? clauses[0]! : should(...(clauses as EsQuery[]))
    },

    /** The documents the condition does not match. */
    not(clause: EsQuery | null | undefined): EsQuery {
        return clause == null ? MATCH_NONE : not(clause)
    },

    /** No document. */
    none(): EsQuery {
        return MATCH_NONE
    },

    /** The field is blank: absent, or `''` when the field's blank counts it. */
    isBlank(field: DocField): EsQuery {
        const absent = not({ exists: { field: field.exact } })
        return field.blank === 'absentOrEmpty' ? should(absent, { term: { [field.exact]: '' } }) : absent
    }
} as const
