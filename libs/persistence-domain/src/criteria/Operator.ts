/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Comparison operator of a `Criterion`, with the same semantics as SQL.
 *
 * It is deliberately **neutral**: it knows no SQL, it only names the comparison. The translation belongs to the
 * persistence layer; the REST client serializes the same name. Were it aware of SQL, the criteria could no longer be
 * built on the client side.
 *
 * The value is the name itself (`'EQ'`, `'IS_NULL'`…), which is also its form on the wire — the same as the Java
 * enum's `name()`.
 */
export type Operator =
    | 'EQ'
    | 'NE'
    | 'GT'
    | 'GE'
    | 'LT'
    | 'LE'
    | 'LIKE'
    | 'ILIKE'
    | 'FLIKE'
    | 'WORDS'
    | 'BETWEEN'
    | 'IN'
    | 'IS_NULL'
    | 'IS_NOT_NULL'

const ARITY: Readonly<Record<Operator, number>> = {
    EQ: 1,
    NE: 1,
    GT: 1,
    GE: 1,
    LT: 1,
    LE: 1,
    LIKE: 1,
    ILIKE: 1,
    FLIKE: 1,
    WORDS: 1,
    BETWEEN: 2,
    IN: -1,
    IS_NULL: 0,
    IS_NOT_NULL: 0
}

/** The operators and what they require. */
export const Operator = {
    /** `= ?` */
    EQ: 'EQ',
    /** `<> ?` */
    NE: 'NE',
    /** `> ?` */
    GT: 'GT',
    /** `>= ?` */
    GE: 'GE',
    /** `< ?` */
    LT: 'LT',
    /** `<= ?` */
    LE: 'LE',
    /** `LIKE ?` — case-sensitive; the wildcards are part of the value. */
    LIKE: 'LIKE',
    /** `ILIKE ?` — case-insensitive. */
    ILIKE: 'ILIKE',
    /**
     * `LIKE ?` over the folded text: accents and case aside on both sides (`Words.fold`), so `%sao%` matches
     * `SÃO PAULO`. Not a SQL operator: PostgreSQL folds with `wdc_fold` (the words DDL of `wdc-persistence-sql`),
     * Elasticsearch with a folded subfield, or a pattern that lists the accented forms of each letter. A side that does
     * not know it yet discards the request, as it does any unknown operator.
     */
    FLIKE: 'FLIKE',
    /**
     * Each word of the value starts some word of the field, accents and case aside (`Words`). Not a SQL operator:
     * each backend translates it with an index of words. A side that does not know it yet discards the request, as it
     * does any unknown operator.
     */
    WORDS: 'WORDS',
    /** `BETWEEN ? AND ?` */
    BETWEEN: 'BETWEEN',
    /** `IN (?, ?, …)` — any number of values; none matches no row. */
    IN: 'IN',
    /** `IS NULL` */
    IS_NULL: 'IS_NULL',
    /** `IS NOT NULL` */
    IS_NOT_NULL: 'IS_NOT_NULL',

    /** Every operator, in declaration order. */
    values(): readonly Operator[] {
        return Object.keys(ARITY) as Operator[]
    },

    /** Number of values the operator requires; `-1` when any number, none included (`IN`). */
    arity(operator: Operator): number {
        return ARITY[operator]
    },

    /** `true` when the given count of values satisfies the operator. */
    accepts(operator: Operator, count: number): boolean {
        const arity = ARITY[operator]
        return arity < 0 ? count >= 0 : count === arity
    },

    /**
     * `true` when a `null` value means something to the operator: `EQ`/`NE` null are `IS NULL`/`IS NOT NULL`, and `IN`
     * may list null. For the others a comparison with null is never true.
     */
    comparesWithNull(operator: Operator): boolean {
        return operator === 'EQ' || operator === 'NE' || operator === 'IN'
    },

    /** The operator of that name, or `null` when there is none (the Java `valueOf`, without the exception). */
    parse(name: unknown): Operator | null {
        return typeof name === 'string' && Object.hasOwn(ARITY, name) ? (name as Operator) : null
    }
} as const
