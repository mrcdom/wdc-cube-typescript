import { describe, expect, it } from 'vitest'

import { InvalidRequestException } from '../exception/BusinessException.js'
import type { Criteria } from './Criteria.js'
import { ComparableCriterion, Criterion, TextCriterion } from './Criterion.js'
import {
    CriterionCodec,
    type JsonObject,
    type JsonValue,
    type ValueReader,
    type ValueWriter
} from './CriterionCodec.js'

function roundTrip<T>(
    source: Criterion<unknown, T>,
    target: Criterion<unknown, T>,
    w: ValueWriter<T>,
    r: ValueReader<T>
) {
    const out: JsonObject = {}
    CriterionCodec.write(out, source.name(), source, w)
    const wire = JSON.stringify(out)
    CriterionCodec.read((JSON.parse(wire) as JsonObject)[target.name()], target, r)
    return wire
}

describe('CriterionCodec — wire format', () => {
    it('writes exactly the Java shape', () => {
        const price = new ComparableCriterion<unknown, number>(null, 'price')
        price.or().ge(10.5)
        price.isNull()
        const out: JsonObject = {}
        CriterionCodec.write(out, 'price', price, CriterionCodec.DOUBLE_OUT)
        expect(JSON.stringify(out)).toBe('{"price":{"or":true,"p":[{"o":"GE","v":[10.5]},{"o":"IS_NULL"}]}}')
    })

    it('omits "or" when conjunctive, writes null operands as JSON null and keeps IN [] with its empty array', () => {
        const id = new ComparableCriterion<unknown, number>(null, 'id')
        id.restore('EQ', [null])
        id.in([1, null, 3])
        id.between(1, 2)
        id.restore('IN', [])
        expect(JSON.stringify(CriterionCodec.encode(id, CriterionCodec.LONG_OUT))).toBe(
            '{"p":[{"o":"EQ","v":[null]},{"o":"IN","v":[1,null,3]},{"o":"BETWEEN","v":[1,2]},{"o":"IN"}]}'
        )
    })

    it('writes nothing for a field that is not set', () => {
        const out: JsonObject = {}
        CriterionCodec.write(out, 'id', new Criterion<unknown, number>(null, 'id'), CriterionCodec.LONG_OUT)
        CriterionCodec.write(out, 'x', null, CriterionCodec.LONG_OUT)
        expect(out).toEqual({})
    })

    it('writes dates as ISO-8601 with offset', () => {
        const when = new ComparableCriterion<unknown, Date>(null, 'when')
        when.ge(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)))
        expect(CriterionCodec.encode(when, CriterionCodec.ODT_OUT)).toEqual({
            p: [{ o: 'GE', v: ['2026-01-02T03:04:05.000Z'] }]
        })
    })
})

describe('CriterionCodec — round trip', () => {
    it('numbers, disjunction, nulls', () => {
        const a = new ComparableCriterion<unknown, number>(null, 'id')
        a.or().eq(1)
        a.in([2, null])
        a.isNotNull()
        const b = new ComparableCriterion<unknown, number>(null, 'id')
        roundTrip(a, b, CriterionCodec.LONG_OUT, CriterionCodec.LONG_IN)
        expect(String(b)).toBe(String(a))
        expect(b.disjunctive()).toBe(true)
    })

    it('text, with the pattern kept', () => {
        const a = new TextCriterion<unknown>(null, 'name')
        a.containing('50%')
        a.ge('M')
        const b = new TextCriterion<unknown>(null, 'name')
        roundTrip(a, b, CriterionCodec.STRING_OUT, CriterionCodec.STRING_IN)
        expect(b.predicates().map((p) => [p.operator, p.values])).toEqual([
            ['ILIKE', ['%50\\%%']],
            ['GE', ['M']]
        ])
    })

    it('booleans and dates', () => {
        const a = new Criterion<unknown, boolean>(null, 'active')
        a.eq(false)
        const b = new Criterion<unknown, boolean>(null, 'active')
        roundTrip(a, b, CriterionCodec.BOOL_OUT, CriterionCodec.BOOL_IN)
        expect(b.predicates()[0]!.value()).toBe(false)

        const d1 = new ComparableCriterion<unknown, Date>(null, 'when')
        d1.between(new Date(0), new Date(86_400_000))
        const d2 = new ComparableCriterion<unknown, Date>(null, 'when')
        roundTrip(d1, d2, CriterionCodec.ODT_OUT, CriterionCodec.ODT_IN)
        expect(d2.predicates()[0]!.values.map((d) => d!.getTime())).toEqual([0, 86_400_000])
    })
})

describe('CriterionCodec — read', () => {
    const id = () => new ComparableCriterion<unknown, number>(null, 'id')

    it('reads a bare value as equality', () => {
        const c = id()
        CriterionCodec.read(10, c, CriterionCodec.LONG_IN)
        expect(c.predicates().map(String)).toEqual(['EQ [10]'])
    })

    it('reads what Java wrote (offset date-times with any offset)', () => {
        const c = new ComparableCriterion<unknown, Date>(null, 'when')
        CriterionCodec.read(
            { p: [{ o: 'BETWEEN', v: ['2026-01-02T03:04:05-03:00', '2026-01-02T03:04Z'] }] },
            c,
            CriterionCodec.ODT_IN
        )
        expect(c.predicates()[0]!.values.map((d) => d!.toISOString())).toEqual([
            '2026-01-02T06:04:05.000Z',
            '2026-01-02T03:04:00.000Z'
        ])
        expect(() => CriterionCodec.read('2026-01-02', c, CriterionCodec.ODT_IN)).toThrow(InvalidRequestException)
    })

    it('discards an unknown operator and skips unknown keys', () => {
        const c = id()
        CriterionCodec.read(
            {
                x: 1,
                p: [
                    { o: 'SOUNDS_LIKE', v: [1] },
                    { o: 'EQ', v: [2], extra: true }
                ]
            },
            c,
            CriterionCodec.LONG_IN
        )
        expect(c.predicates().map(String)).toEqual(['EQ [2]'])
    })

    it('coerces leniently what Java coerces', () => {
        const c = id()
        CriterionCodec.read({ or: 'true', p: [{ o: 'IN', v: ['12', true, 3] }] }, c, CriterionCodec.LONG_IN)
        expect(c.disjunctive()).toBe(true)
        expect(c.predicates()[0]!.values).toEqual([12, 1, 3])
    })

    it('refuses fractions for integers and out-of-range ints', () => {
        expect(() => CriterionCodec.read(2.5, id(), CriterionCodec.LONG_IN)).toThrow(InvalidRequestException)
        expect(() => CriterionCodec.read(2 ** 31, id(), CriterionCodec.INT_IN)).toThrow(InvalidRequestException)
        expect(() => CriterionCodec.read({ p: [{ o: 'EQ', v: [{}] }] }, id(), CriterionCodec.LONG_IN)).toThrow(
            InvalidRequestException
        )
        expect(() => CriterionCodec.read({ p: 1 } as JsonValue, id(), CriterionCodec.LONG_IN)).toThrow(
            InvalidRequestException
        )
    })

    it('doubles and booleans', () => {
        const p = new ComparableCriterion<unknown, number>(null, 'price')
        CriterionCodec.read({ p: [{ o: 'GT', v: ['1.5'] }] }, p, CriterionCodec.DOUBLE_IN)
        expect(p.predicates()[0]!.value()).toBe(1.5)
        expect(() => CriterionCodec.read('abc', p, CriterionCodec.DOUBLE_IN)).toThrow(InvalidRequestException)
        const b = new Criterion<unknown, boolean>(null, 'active')
        expect(() => CriterionCodec.read('maybe', b, CriterionCodec.BOOL_IN)).toThrow(InvalidRequestException)
        CriterionCodec.read('S', b, CriterionCodec.BOOL_IN)
        expect(b.predicates()[0]!.value()).toBe(true)
    })
})

describe('CriterionCodec — ordering and anyOf', () => {
    const ORDERS = ['NAME', 'PRICE_DESC'] as const

    it('readOrderBy accepts only the provisioned names', () => {
        expect(CriterionCodec.readOrderBy('NAME', ORDERS)).toBe('NAME')
        expect(CriterionCodec.readOrderBy(null, ORDERS)).toBeNull()
        expect(() => CriterionCodec.readOrderBy('random()', ORDERS)).toThrow(
            "unknown ordering: 'random()' — accepted: NAME, PRICE_DESC"
        )
    })

    it('refuses alternative groups on the wire', () => {
        const withGroups: Criteria = { criterions: () => [], anyOf: () => [{ criterions: () => [], anyOf: () => [] }] }
        const without: Criteria = { criterions: () => [], anyOf: () => [] }
        expect(() => CriterionCodec.refuseAnyOf(withGroups)).toThrow(InvalidRequestException)
        expect(() => CriterionCodec.refuseAnyOf(without)).not.toThrow()
        expect(() => CriterionCodec.refuseAnyOf(null)).not.toThrow()
        expect(CriterionCodec.ANY_OF).toBe('anyOf')
        expect(CriterionCodec.anyOfDoesNotTravel().message).toContain('do not travel')
    })
})

describe('CriterionCodec — either and not', () => {
    it('writes the marked requests under keys of their own', () => {
        const name = new TextCriterion<unknown>(null, 'name')
        name.containing('a')
        name.either().eq('x')
        name.not().startingWith('z')
        expect(JSON.stringify(CriterionCodec.encode(name, CriterionCodec.STRING_OUT))).toBe(
            '{"p":[{"o":"ILIKE","v":["%a%"]}],"either":[{"o":"EQ","v":["x"]}],"not":[{"o":"ILIKE","v":["z%"]}]}'
        )
    })

    it('round-trips the sets', () => {
        const source = new TextCriterion<unknown>(null, 'name')
        source.containingFolded('são')
        source.either().eq('a')
        source.either().eq('b')
        source.not().isNull()
        const target = new TextCriterion<unknown>(null, 'name')
        roundTrip(source, target, CriterionCodec.STRING_OUT, CriterionCodec.STRING_IN)
        expect(target.sets()).toEqual(source.sets())
    })

    it('refuses a set that is not an array', () => {
        const target = new TextCriterion<unknown>(null, 'name')
        expect(() => CriterionCodec.read({ not: {} }, target, CriterionCodec.STRING_IN)).toThrow(
            InvalidRequestException
        )
    })
})
