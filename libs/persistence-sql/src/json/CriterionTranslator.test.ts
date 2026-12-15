import { describe, expect, it } from 'vitest'
import { Criterion, InvalidRequestException, TextCriterion, type Criteria, type Operator } from 'wdc-persistence-domain'

import { EN_PRODUCT, EN_USER } from '../test-fixtures/schema.js'
import { or, type Condition } from '../sql/Field.js'
import { renderSql } from '../sql/Sql.js'
import { CriterionTranslator } from './CriterionTranslator.js'

class Search implements Criteria {
    readonly term = new TextCriterion<Search>(this, 'term')
    groups: Search[] = []

    criterions() {
        return [this.term] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return this.groups
    }
}

const name = EN_USER.NAME
const login = EN_USER.USERNAME

function text(c: Condition | null): string | null {
    if (c === null) return null
    const { sql, params } = renderSql(c)
    return sql.replace(/\$(\d+)/g, (_, n: string) => JSON.stringify(params[Number(n) - 1]))
}

/** A criterion with a request added as is, past the rules of the fluent methods and of `restore`. */
function raw<T>(criterionName: string, operator: Operator, ...values: T[]): Criterion<Search, T> {
    return new (class extends Criterion<Search, T> {
        constructor() {
            super(null, criterionName)
            this.add(operator, ...values)
        }
    })()
}

function restored(op: Operator, ...values: (string | null)[]): Search {
    const search = new Search()
    search.term.restore(op, values)
    return search
}

describe('CriterionTranslator', () => {
    it('translates each operator', () => {
        const s = new Search()
        const price = new Criterion<Search, number>(s, 'price')
        expect(text(CriterionTranslator.translate(EN_PRODUCT.PRICE, price))).toBeNull()
        const cases: [Operator, unknown[], string][] = [
            ['EQ', [1], '"EN_PRODUCT"."PRICE" = 1'],
            ['NE', [1], '"EN_PRODUCT"."PRICE" <> 1'],
            ['GT', [1], '"EN_PRODUCT"."PRICE" > 1'],
            ['GE', [1], '"EN_PRODUCT"."PRICE" >= 1'],
            ['LT', [1], '"EN_PRODUCT"."PRICE" < 1'],
            ['LE', [1], '"EN_PRODUCT"."PRICE" <= 1'],
            ['BETWEEN', [1, 2], '"EN_PRODUCT"."PRICE" BETWEEN 1 AND 2'],
            ['IN', [1, 2], '"EN_PRODUCT"."PRICE" = ANY([1,2])'],
            ['IS_NULL', [], '"EN_PRODUCT"."PRICE" IS NULL'],
            ['IS_NOT_NULL', [], '"EN_PRODUCT"."PRICE" IS NOT NULL']
        ]
        for (const [op, values, expected] of cases) {
            const c = new Criterion<Search, number>(s, 'price')
            c.restore(op, values as number[])
            expect(text(CriterionTranslator.translate(EN_PRODUCT.PRICE, c)), op).toBe(expected)
        }
    })

    it('joins the requests of a field with AND, or OR when marked', () => {
        const s = new Search()
        s.term.ge('a')
        s.term.le('m')
        expect(text(CriterionTranslator.translate(name, s.term))).toBe(
            '("EN_USER"."NAME" >= "a" AND "EN_USER"."NAME" <= "m")'
        )
        s.term.or()
        expect(text(CriterionTranslator.translate(name, s.term))).toBe(
            '("EN_USER"."NAME" >= "a" OR "EN_USER"."NAME" <= "m")'
        )
    })

    it('joins the required requests, at least one alternative, and excludes the negated ones', () => {
        const s = new Search()
        s.term.containing('x')
        s.term.either().eq('a')
        s.term.either().eq('b')
        s.term.not().startingWith('z')
        expect(text(CriterionTranslator.translate(name, s.term))).toBe(
            '("EN_USER"."NAME" ILIKE "%x%" ESCAPE \'\\\' AND ("EN_USER"."NAME" = "a" OR "EN_USER"."NAME" = "b") AND ' +
                '("EN_USER"."NAME" ILIKE "z%" ESCAPE \'\\\') IS NOT TRUE)'
        )
        const only = new Search()
        only.term.not().eq('a')
        expect(text(CriterionTranslator.translate(name, only.term))).toBe('("EN_USER"."NAME" = "a") IS NOT TRUE')
    })

    it('compares a folded pattern with both sides folded', () => {
        const s = new Search()
        s.term.containingFolded('São')
        expect(text(CriterionTranslator.translate(name, s.term))).toBe(
            'wdc_fold("EN_USER"."NAME") LIKE wdc_fold("%São%") ESCAPE \'\\\''
        )
    })

    it('converts the value before the column', () => {
        const s = new Search()
        const c = new Criterion<Search, number>(s, 'n')
        c.in([1, 2])
        expect(text(CriterionTranslator.translate(EN_USER.NAME, c, (v) => `#${v}`))).toBe(
            '"EN_USER"."NAME" = ANY(["#1","#2"])'
        )
    })

    // :: translateAny

    it('translateAny applies the field to each column, joined by OR', () => {
        const search = new Search().term.containing('ab')
        expect(text(CriterionTranslator.translateAny([name, login], search.term))).toBe(
            text(
                or(CriterionTranslator.translate(name, search.term), CriterionTranslator.translate(login, search.term))
            )
        )
    })

    it('translateAny keeps every request of the field inside each column', () => {
        const search = new Search().term.startingWith('a').term.containing('z')
        expect(text(CriterionTranslator.translateAny([name, login], search.term))).toBe(
            '(("EN_USER"."NAME" ILIKE "a%" ESCAPE \'\\\' AND "EN_USER"."NAME" ILIKE "%z%" ESCAPE \'\\\') OR ' +
                '("EN_USER"."USERNAME" ILIKE "a%" ESCAPE \'\\\' AND "EN_USER"."USERNAME" ILIKE "%z%" ESCAPE \'\\\'))'
        )
    })

    it('translateAny with one column is the same as translate; without request or columns, null', () => {
        const search = new Search().term.eq('x')
        expect(text(CriterionTranslator.translateAny([name], search.term))).toBe(
            text(CriterionTranslator.translate(name, search.term))
        )
        expect(CriterionTranslator.translateAny([name, login], new Search().term)).toBeNull()
        expect(CriterionTranslator.translateAny([], new Search().term.eq('x').term)).toBeNull()
    })

    // :: requests that do not hold together

    it('refuses a request with the wrong number of values, instead of dropping it', () => {
        expect(() => CriterionTranslator.translate(name, raw<string>('term', 'EQ'))).toThrow(RangeError)
    })

    it('refuses a pattern on a value that is not text', () => {
        expect(() => CriterionTranslator.translate(EN_PRODUCT.PRICE, raw<number>('amount', 'LIKE', 1))).toThrow(
            InvalidRequestException
        )
    })

    it('declares the escape of a pattern', () => {
        const search = new Search().term.containing('50%')
        expect(text(CriterionTranslator.translate(name, search.term))).toBe(
            '"EN_USER"."NAME" ILIKE "%50\\\\%%" ESCAPE \'\\\''
        )
    })

    it('refuses a pattern ending in a lone escape; an escaped escape is a literal one', () => {
        expect(() => CriterionTranslator.translate(name, new Search().term.like('ab\\').term)).toThrow(
            InvalidRequestException
        )
        expect(text(CriterionTranslator.translate(name, new Search().term.like('ab\\\\').term))).toBe(
            '"EN_USER"."NAME" LIKE "ab\\\\\\\\" ESCAPE \'\\\''
        )
    })

    it('refuses an order comparison with nothing', () => {
        const c = raw<number | null>('n', 'GT', null)
        expect(() => CriterionTranslator.translate(EN_PRODUCT.PRICE, c)).toThrow(InvalidRequestException)
    })

    // :: anyOf

    it('anyOf joins the groups with OR', () => {
        const a = new Search().term.eq('a')
        const b = new Search().term.eq('b')
        expect(text(CriterionTranslator.anyOf([a, b], (s) => CriterionTranslator.translate(name, s.term)))).toBe(
            '("EN_USER"."NAME" = "a" OR "EN_USER"."NAME" = "b")'
        )
    })

    it('anyOf: a group with no condition matches every row', () => {
        const a = new Search().term.eq('a')
        const empty = new Search()
        expect(
            CriterionTranslator.anyOf([a, empty], (s) =>
                CriterionTranslator.and([CriterionTranslator.translate(name, s.term)])
            )
        ).toBeNull()
        expect(CriterionTranslator.anyOf([], () => null)).toBeNull()
    })

    // :: nothing as a value

    it('equal to nothing is IS NULL, and not equal to nothing is IS NOT NULL', () => {
        expect(text(CriterionTranslator.translate(name, restored('EQ', null).term))).toBe('"EN_USER"."NAME" IS NULL')
        expect(text(CriterionTranslator.translate(name, restored('NE', null).term))).toBe(
            '"EN_USER"."NAME" IS NOT NULL'
        )
    })

    it('in a list holding nothing matches the values, or nothing', () => {
        expect(text(CriterionTranslator.translate(name, restored('IN', 'a', null).term))).toBe(
            '("EN_USER"."NAME" = ANY(["a"]) OR "EN_USER"."NAME" IS NULL)'
        )
        expect(text(CriterionTranslator.translate(name, restored('IN', null).term))).toBe('"EN_USER"."NAME" IS NULL')
        expect(text(CriterionTranslator.translate(name, restored('IN').term))).toBe('FALSE')
    })

    // :: columns of another instance

    it('resolves the column in the given table, refusing one it does not have', () => {
        const u = EN_USER.as('u9')
        const search = new Search().term.eq('x')
        expect(text(CriterionTranslator.translateIn(u, EN_USER.NAME, search.term))).toBe('"u9"."NAME" = "x"')
        expect(() => CriterionTranslator.column(u, EN_PRODUCT.PRICE)).toThrow(RangeError)
        expect(text(CriterionTranslator.and([null]))).toBe('TRUE')
    })
})
