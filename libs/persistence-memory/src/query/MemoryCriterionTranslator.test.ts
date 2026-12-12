import { describe, expect, it } from 'vitest'
import { ComparableCriterion, Criterion, InvalidRequestException, TextCriterion } from 'wdc-persistence-domain'

import { likePattern, MemoryCriterionTranslator as T } from './MemoryCriterionTranslator.js'

interface Row {
    v: unknown
}
const col = (r: Readonly<Row>) => r.v
const rows: Row[] = [{ v: 1 }, { v: 2 }, { v: 3 }, { v: null }]

function pick(criterion: Criterion<unknown, unknown>): unknown[] {
    const c = T.translate<Row, unknown>(col, criterion)
    return c == null ? rows.map((r) => r.v) : rows.filter(c).map((r) => r.v)
}
const num = () => new ComparableCriterion<unknown, number>(null, 'v') as unknown as ComparableCriterion<unknown, number>

describe('MemoryCriterionTranslator', () => {
    it('a field not set is no condition', () => {
        expect(T.translate(col, num())).toBeNull()
        expect(T.translate(col, null)).toBeNull()
        expect(T.and([null, undefined])).toBeNull()
    })

    it('comparisons leave out null columns', () => {
        const c = num()
        c.ne(2)
        expect(pick(c as never)).toEqual([1, 3])
        const g = num()
        g.gt(1)
        expect(pick(g as never)).toEqual([2, 3])
    })

    it('EQ/NE null are IS NULL / IS NOT NULL; IN handles null and empty', () => {
        const eq = num()
        eq.restore('EQ', [null])
        expect(pick(eq as never)).toEqual([null])
        const ne = num()
        ne.restore('NE', [null])
        expect(pick(ne as never)).toEqual([1, 2, 3])
        const inNull = num()
        inNull.restore('IN', [3, null])
        expect(pick(inNull as never)).toEqual([3, null])
        const none = num()
        none.in([])
        expect(pick(none as never)).toEqual([])
    })

    it('IN looks values up by content, keeps the mixed-kind rules', () => {
        const at = (v: unknown) => ({ v })
        const isIn = (values: unknown[]) => {
            const c = num()
            c.restore('IN', values as number[])
            return T.translate<Row, unknown>(col, c as never)!
        }
        expect(isIn([new Date(5), new Date(7)])(at(new Date(7)))).toBe(true)
        expect(isIn([new Date(5)])(at(new Date(6)))).toBe(false)
        expect(isIn([new Uint8Array([1, 2])])(at(new Uint8Array([1, 2])))).toBe(true)
        expect(isIn(['a', 'b'])(at('b'))).toBe(true)
        expect(isIn([1n, 2n])(at(2))).toBe(true)
        expect(isIn([1, 2n])(at(2))).toBe(true)
        expect(isIn([1, 2])(at(2n))).toBe(true)
        expect(() => isIn([1, 2])(at('2'))).toThrow(TypeError)
        expect(isIn([false])(at(false))).toBe(true)
    })

    it('refuses an ordered comparison with null, or a wrong value count', () => {
        const c = num()
        // bypass restore's checks through a subclass, as a buggy transport could
        class Raw extends ComparableCriterion<unknown, number> {
            push(op: 'GT' | 'BETWEEN', ...v: number[]) {
                return this.add(op, ...v)
            }
        }
        const raw = new Raw(null, 'v')
        raw.push('GT', null as unknown as number)
        expect(() => T.translate(col, raw as never)).toThrow(InvalidRequestException)
        const bad = new Raw(null, 'v')
        bad.push('BETWEEN', 1)
        expect(() => T.translate(col, bad as never)).toThrow(/doesn't accept 1/)
        expect(c.isSet()).toBe(false)
    })

    it('disjunctive fields, several columns, alternative groups', () => {
        const c = num()
        c.or().eq(1)
        c.eq(3)
        expect(pick(c as never)).toEqual([1, 3])
        const any = T.translateAny<{ a: number; b: number }, number>([(r) => r.a, (r) => r.b], c as never)
        expect(
            [
                { a: 1, b: 0 },
                { a: 0, b: 3 },
                { a: 0, b: 0 }
            ].filter(any!)
        ).toHaveLength(2)
        expect(T.anyOf([], () => null)).toBeNull()
        expect(T.anyOf([1, 2], (g) => (g === 1 ? () => true : null))).toBeNull()
        const alt = T.anyOf<Row, number>([1, 2], (g) => (r) => r.v === g)!
        expect(rows.filter(alt).map((r) => r.v)).toEqual([1, 2])
    })

    it('LIKE patterns: wildcards, escapes, regex characters, newlines', () => {
        expect(likePattern('a%', false).test('abc')).toBe(true)
        expect(likePattern('a%', false).test('Abc')).toBe(false)
        expect(likePattern('a%', true).test('Abc')).toBe(true)
        expect(likePattern('a_c', false).test('abc')).toBe(true)
        expect(likePattern('a_c', false).test('abbc')).toBe(false)
        expect(likePattern('100\\%', false).test('100%')).toBe(true)
        expect(likePattern('100\\%', false).test('1000')).toBe(false)
        expect(likePattern('a\\\\', false).test('a\\')).toBe(true)
        expect(likePattern('(a.b)*[x]-', false).test('(a.b)*[x]-')).toBe(true)
        expect(likePattern('%', false).test('line\nbreak')).toBe(true)
        expect(likePattern('_', false).test('😀')).toBe(true)
        expect(() => likePattern('abc\\', false)).toThrow(InvalidRequestException)
    })

    it('LIKE on a text criterion; non-text columns do not match', () => {
        const t = new TextCriterion<unknown>(null, 'v')
        t.containing('b')
        const c = T.translate<{ v: unknown }, string>((r) => r.v as string, t as never)!
        expect([{ v: 'abc' }, { v: 5 }, { v: null }].filter(c)).toEqual([{ v: 'abc' }])
    })

    it('compares dates by instant and refuses mixed kinds', () => {
        const d = new ComparableCriterion<unknown, Date>(null, 'v')
        d.eq(new Date(5))
        const c = T.translate<{ v: Date }, Date>((r) => r.v, d as never)!
        expect(c({ v: new Date(5) })).toBe(true)
        const n = num()
        n.eq(1)
        const mixed = T.translate<{ v: unknown }, unknown>((r) => r.v, n as never)!
        expect(() => mixed({ v: 'x' })).toThrow(TypeError)
    })

    it('converts the value before comparing', () => {
        const c = num()
        c.eq(2)
        const cond = T.translate<{ v: string }, number, string>(
            (r) => r.v,
            c as never,
            (v) => String(v)
        )!
        expect(cond({ v: '2' })).toBe(true)
    })
})
