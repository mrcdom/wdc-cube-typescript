import { describe, expect, it } from 'vitest'

import { InvalidRequestException } from '../exception/BusinessException.js'
import type { Criteria } from './Criteria.js'
import { ComparableCriterion, Criterion, TextCriterion } from './Criterion.js'
import { CriterionCodec, type JsonValue, type ValueReader } from './CriterionCodec.js'
import { Operator } from './Operator.js'

const id = () => new ComparableCriterion<unknown, number>(null, 'id')
const name = () => new TextCriterion<unknown>(null, 'name')

function read<T>(json: string, criterion: Criterion<unknown, T>, reader: ValueReader<T>) {
    CriterionCodec.read(JSON.parse(json) as JsonValue, criterion, reader)
}

class ProductCriteria implements Criteria {
    #name?: TextCriterion<ProductCriteria>
    #price?: ComparableCriterion<ProductCriteria, number>
    #active?: Criterion<ProductCriteria, boolean>
    readonly groups: ProductCriteria[] = []

    name() {
        return (this.#name ??= new TextCriterion(this, 'name'))
    }
    price() {
        return (this.#price ??= new ComparableCriterion(this, 'price'))
    }
    active() {
        return (this.#active ??= new Criterion(this, 'active'))
    }
    criterions() {
        return [this.#name, this.#price, this.#active].filter((c) => c !== undefined) as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return this.groups
    }
}

describe('Operator', () => {
    it('knows its arity', () => {
        expect(Operator.arity('EQ')).toBe(1)
        expect(Operator.arity('BETWEEN')).toBe(2)
        expect(Operator.arity('IN')).toBe(-1)
        expect(Operator.arity('IS_NULL')).toBe(0)
        expect(Operator.accepts('IN', 0)).toBe(true)
        expect(Operator.accepts('IN', 7)).toBe(true)
        expect(Operator.accepts('BETWEEN', 1)).toBe(false)
    })

    it('says where null compares', () => {
        expect(Operator.values().filter((o) => Operator.comparesWithNull(o))).toEqual(['EQ', 'NE', 'IN'])
    })

    it('parses names only', () => {
        expect(Operator.parse('GE')).toBe('GE')
        expect(Operator.parse('ge')).toBeNull()
        expect(Operator.parse('toString')).toBeNull()
        expect(Operator.parse(1)).toBeNull()
        expect(Operator.values()).toHaveLength(14)
    })
})

describe('Criterion — fluent API', () => {
    it('chains back to the owner and accumulates with AND', () => {
        const c = new ProductCriteria()
        expect(c.price().ge(10)).toBe(c)
        c.price().le(20)
        expect(c.price().disjunctive()).toBe(false)
        expect(c.price().predicates().map(String)).toEqual(['GE [10]', 'LE [20]'])
        expect(String(c.price())).toBe('price all of [GE [10], LE [20]]')
    })

    it('or() marks the whole field and keeps the subclass API', () => {
        const c = new ProductCriteria()
        c.name().or().startingWith('CA')
        c.name().startingWith('CHA')
        expect(c.name().disjunctive()).toBe(true)
        expect(
            c
                .name()
                .predicates()
                .map((p) => p.value())
        ).toEqual(['CA%', 'CHA%'])
        c.name().and()
        expect(c.name().disjunctive()).toBe(false)
    })

    it('null and undefined add no request', () => {
        const c = new ProductCriteria()
        c.price().eq(null).price().ne(undefined).price().gt(null).price().between(null, undefined)
        c.name().like('').name().ilike(null).name().containing(undefined).name().startingWith('')
        c.active().in(null)
        expect(c.price().isSet()).toBe(false)
        expect(c.name().isSet()).toBe(false)
        expect(c.active().isSet()).toBe(false)
        expect(String(c.price())).toBe('price (not set)')
    })

    it('between accepts an open bound', () => {
        const c = new ProductCriteria()
        c.price().between(1, null)
        c.price().between(null, 9)
        c.price().between(1, 9)
        expect(c.price().predicates().map(String)).toEqual(['GE [1]', 'LE [9]', 'BETWEEN [1, 9]'])
    })

    it('in takes iterables, empty included, and refuses a bare string', () => {
        const c = new ProductCriteria()
        c.price().in([1, 2])
        c.price().in(new Set([3]))
        c.price().in([])
        expect(
            c
                .price()
                .predicates()
                .map((p) => p.values)
        ).toEqual([[1, 2], [3], []])
        expect(() => c.name().in('abc' as unknown as string[])).toThrow(TypeError)
    })

    it('isNull / isNotNull / clear', () => {
        const c = new ProductCriteria()
        c.active().isNull()
        c.active().isNotNull()
        expect(
            c
                .active()
                .predicates()
                .map((p) => p.operator)
        ).toEqual(['IS_NULL', 'IS_NOT_NULL'])
        c.active().or()
        expect(c.active().clear()).toBe(c)
        expect(c.active().isSet()).toBe(false)
        expect(c.active().disjunctive()).toBe(true)
    })

    it('predicates() is a snapshot and predicate values are frozen', () => {
        const c = new ProductCriteria()
        c.price().in([1])
        const list = c.price().predicates() as unknown[]
        list.length = 0
        expect(c.price().isSet()).toBe(true)
        expect(Object.isFrozen(c.price().predicates()[0]!.values)).toBe(true)
    })

    it('rebind gives the owner back', () => {
        const criterion = new ComparableCriterion<ProductCriteria, number>(null, 'price')
        expect(criterion.detached()).toBe(true)
        expect(criterion.eq(1)).toBeUndefined()
        const owner = new ProductCriteria()
        criterion.rebind(owner)
        expect(criterion.detached()).toBe(false)
        expect(criterion.eq(2)).toBe(owner)
    })

    it('criterions() lists the touched fields in declaration order; anyOf groups', () => {
        const c = new ProductCriteria()
        c.active()
        c.name().eq('x')
        expect(c.criterions().map((f) => f.name())).toEqual(['name', 'active'])
        expect(c.criterions().filter((f) => f.isSet())).toHaveLength(1)
        const group = new ProductCriteria().price().eq(1)
        c.groups.push(group)
        expect(c.anyOf()).toEqual([group])
    })
})

// :: Port of CriterionWireTest

describe('restore', () => {
    it('refuses an operator with the wrong number of values', () => {
        expect(() => id().restore('EQ', [])).toThrow(InvalidRequestException)
        expect(() => id().restore('EQ', null)).toThrow(InvalidRequestException)
        expect(() => id().restore('EQ', [1, 2])).toThrow(InvalidRequestException)
        expect(() => id().restore('BETWEEN', [1])).toThrow(InvalidRequestException)
        expect(() => id().restore('IS_NULL', [1])).toThrow(InvalidRequestException)
    })

    it('refuses null where null never compares', () => {
        expect(() => id().restore('GT', [null])).toThrow(InvalidRequestException)
        expect(() => id().restore('BETWEEN', [1, null])).toThrow(InvalidRequestException)
        expect(() => id().restore('BETWEEN', [1, undefined])).toThrow(InvalidRequestException)
        expect(() => name().restore('ILIKE', [null])).toThrow(InvalidRequestException)
    })

    it('keeps equality with null, which is IS NULL', () => {
        const criterion = id()
        criterion.restore('EQ', [null])
        criterion.restore('NE', [null])
        criterion.restore('IN', [])
        expect(criterion.predicates()).toHaveLength(3)
    })

    it('refuses a pattern search on a field that is not text', () => {
        expect(() => id().restore('LIKE', [1])).toThrow(/'id'/)
        const text = name()
        text.restore('LIKE', ['a%'])
        expect(text.isSet()).toBe(true)
    })

    it('refuses an unknown operator', () => {
        expect(() => id().restore('XX' as Operator, [1])).toThrow(InvalidRequestException)
    })

    it('restoreDisjunctive sets the flag', () => {
        const criterion = id()
        criterion.restoreDisjunctive(true)
        expect(criterion.disjunctive()).toBe(true)
    })
})

describe('read (wire rules)', () => {
    it('refuses a value that does not read', () => {
        expect(() => read('{"p":[{"o":"NE","v":[""]}]}', id(), CriterionCodec.LONG_IN)).toThrow(InvalidRequestException)
        expect(() => read('""', id(), CriterionCodec.LONG_IN)).toThrow(InvalidRequestException)
        expect(() => read('{"p":[{"o":"EQ","v":["one"]}]}', id(), CriterionCodec.LONG_IN)).toThrow(
            InvalidRequestException
        )
        expect(() =>
            read(
                '{"p":[{"o":"GE","v":["yesterday"]}]}',
                new ComparableCriterion<unknown, Date>(null, 'when'),
                CriterionCodec.ODT_IN
            )
        ).toThrow(InvalidRequestException)
    })

    it('takes the JSON null as a null operand', () => {
        const criterion = id()
        read('{"p":[{"o":"EQ","v":[null]}]}', criterion, CriterionCodec.LONG_IN)
        expect(criterion.predicates()).toHaveLength(1)
        expect(criterion.predicates()[0]!.value()).toBeNull()
    })

    it('a bare null adds no request', () => {
        const criterion = id()
        read('null', criterion, CriterionCodec.LONG_IN)
        expect(criterion.isSet()).toBe(false)
    })

    it('refuses a request that does not hold together', () => {
        expect(() => read('{"p":[{"o":"EQ"}]}', id(), CriterionCodec.LONG_IN)).toThrow(InvalidRequestException)
        expect(() => read('{"p":[{"o":"LIKE","v":[1]}]}', id(), CriterionCodec.LONG_IN)).toThrow(
            InvalidRequestException
        )
    })
})

describe('readSliceNumber', () => {
    const slice = (json: string) => CriterionCodec.readSliceNumber(JSON.parse(json) as JsonValue, 'limit')

    it('takes a non-negative JSON integer', () => {
        expect(slice('0')).toBe(0)
        expect(slice('25')).toBe(25)
    })

    it('refuses what is not one', () => {
        for (const json of ['null', '"10"', 'true', '2.5', '-1', '{}', '[]', '3000000000']) {
            expect(() => slice(json), json).toThrow(InvalidRequestException)
        }
        expect(() => CriterionCodec.readSliceNumber(undefined, 'limit')).toThrow(InvalidRequestException)
    })
})

describe('literal text searches', () => {
    it('containing and startingWith take the text literally', () => {
        const contains = name()
        contains.containing('50%_off\\')
        expect(contains.predicates()[0]!.value()).toBe('%50\\%\\_off\\\\%')

        const starts = name()
        starts.startingWith('a_b')
        expect(starts.predicates()[0]!.value()).toBe('a\\_b%')

        const pattern = name()
        pattern.like('a_b%')
        expect(pattern.predicates()[0]!.value(), 'like keeps its wildcards').toBe('a_b%')
        expect(TextCriterion.ESCAPE).toBe('\\')
    })
})

describe('Criterion — either and not', () => {
    it('marks only the next request, and sorts the requests into their sets', () => {
        const c = new TextCriterion<unknown>(null, 'name')
        c.containing('ana')
        c.either().eq('Ana Maria')
        c.either().eq('Mariana')
        c.not().startingWith('Z')
        c.ne('Bia')
        const sets = c.sets()
        expect(sets.all.map(String)).toEqual(['ILIKE [%ana%]', 'NE [Bia]'])
        expect(sets.any.map(String)).toEqual(['either EQ [Ana Maria]', 'either EQ [Mariana]'])
        expect(sets.none.map(String)).toEqual(['not ILIKE [Z%]'])
    })

    it('spends the mark on a request that adds nothing, so it never reaches a later one', () => {
        const c = new ComparableCriterion<unknown, number>(null, 'price')
        c.not().eq(null)
        c.eq(3)
        c.either().between(null, null)
        c.ge(1)
        c.not().in([1, 2])
        expect(c.predicates().map(String)).toEqual(['EQ [3]', 'GE [1]', 'not IN [1, 2]'])
    })

    it('puts the unmarked requests of a disjunctive field among the alternatives', () => {
        const c = new ComparableCriterion<unknown, number>(null, 'price').or()
        c.eq(1)
        c.not().eq(2)
        const sets = c.sets()
        expect(sets.all).toEqual([])
        expect(sets.any.map(String)).toEqual(['EQ [1]'])
        expect(sets.none.map(String)).toEqual(['not EQ [2]'])
    })

    it('restores the mark, refusing one it does not know', () => {
        const c = new ComparableCriterion<unknown, number>(null, 'price')
        c.restore('EQ', [1], 'not')
        expect(c.sets().none.map(String)).toEqual(['not EQ [1]'])
        expect(() => c.restore('EQ', [1], 'maybe' as never)).toThrow(InvalidRequestException)
    })
})

describe('TextCriterion — folded patterns', () => {
    it('writes FLIKE with the text literal', () => {
        const c = new TextCriterion<unknown>(null, 'city')
        c.containingFolded('são_1')
        c.startingWithFolded('SAO')
        c.flike('s%o')
        c.containingFolded('')
        expect(c.predicates().map(String)).toEqual(['FLIKE [%são\\_1%]', 'FLIKE [SAO%]', 'FLIKE [s%o]'])
    })

    it('refuses FLIKE on a field that is not text', () => {
        expect(() => id().restore('FLIKE', ['%1%'])).toThrow(InvalidRequestException)
    })
})
