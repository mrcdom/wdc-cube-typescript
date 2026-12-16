import { describe, expect, it } from 'vitest'

import { Criteria } from '../criteria/Criteria.js'
import { ComparableCriterion, TextCriterion } from '../criteria/Criterion.js'
import { InvalidRequestException } from '../exception/BusinessException.js'
import { DistinctValuesRule, type DistinctValue } from './DistinctValues.js'

class PlaceCriteria implements Criteria {
    orderBy?: string
    readonly groups: PlaceCriteria[] = []
    #state?: TextCriterion<PlaceCriteria>
    #city?: TextCriterion<PlaceCriteria>
    #people?: ComparableCriterion<PlaceCriteria, number>

    state() {
        return (this.#state ??= new TextCriterion(this, 'state'))
    }
    city() {
        return (this.#city ??= new TextCriterion(this, 'city'))
    }
    people() {
        return (this.#people ??= new ComparableCriterion(this, 'people'))
    }
    withOrderBy(orderBy: string): this {
        this.orderBy = orderBy
        return this
    }
    criterions() {
        return [this.#state, this.#city, this.#people].filter((c) => c !== undefined)
    }
    anyOf() {
        return this.groups
    }
}

describe('Criteria.without', () => {
    it('leaves the named fields out, and the criteria as it was', () => {
        const c = new PlaceCriteria()
        c.state().in(['SP', 'RJ']).state().ne('MG').city().startingWith('São').people().gt(1000)
        const view = Criteria.without(c, 'state')

        expect(view.state().isSet()).toBe(false)
        expect(view.state()).toBeInstanceOf(TextCriterion)
        expect(view.city().isSet()).toBe(true)
        expect(view.criterions().map((x) => x.name())).toEqual(['city', 'people'])
        // the criteria itself is untouched
        expect(
            c
                .state()
                .predicates()
                .map((p) => p.operator)
        ).toEqual(['IN', 'NE'])
        expect(c.criterions().map((x) => x.name())).toEqual(['state', 'city', 'people'])
    })

    it('reads the plain properties, chains through the view, and keeps the groups whole', () => {
        const c = new PlaceCriteria().withOrderBy('CITY')
        const group = new PlaceCriteria()
        group.state().eq('SP')
        c.groups.push(group)
        const view = Criteria.without(c, 'state', 'people')

        expect(view.orderBy).toBe('CITY')
        expect(view.withOrderBy('STATE')).toBe(view)
        expect(view.anyOf()[0]!.state().isSet()).toBe(true)
        expect(view.people().isSet()).toBe(false)
        // a blank is the same one at every call
        expect(view.state()).toBe(view.state())
    })

    it('is the criteria itself with no names', () => {
        const c = new PlaceCriteria()
        expect(Criteria.without(c)).toBe(c)
    })
})

const v = (value: DistinctValue['value'], count = 1): DistinctValue => ({ value, count })

describe('DistinctValuesRule', () => {
    it('checks the options', () => {
        expect(() => DistinctValuesRule.check({ limit: 0 })).toThrow(InvalidRequestException)
        expect(() => DistinctValuesRule.check({ limit: 10_001 })).toThrow(InvalidRequestException)
        expect(() => DistinctValuesRule.check({ limit: 5, text: 'a', blank: true })).toThrow(InvalidRequestException)
        expect(DistinctValuesRule.check({ limit: 5 })).toEqual({ limit: 5, text: undefined, blank: true })
        expect(DistinctValuesRule.check({ limit: 5, blank: false }).blank).toBe(false)
        expect(DistinctValuesRule.check({ limit: 5, text: '  São ' })).toEqual({ limit: 5, text: 'sao', blank: false })
        expect(DistinctValuesRule.candidates(10)).toBe(300)
        expect(DistinctValuesRule.candidates(500)).toBe(501)
        expect(DistinctValuesRule.check({ limit: 6000 }).limit).toBe(6000)
    })

    it('orders the blank first, then by the folded text, numbers by value', () => {
        const checked = DistinctValuesRule.check({ limit: 10 })
        const texts = DistinctValuesRule.answer(
            [v('Zona'), v('ácido'), v(null, 3), v('Beta'), v('abc')],
            checked,
            false
        )
        expect(texts.values.map((x) => x.value)).toEqual([null, 'abc', 'ácido', 'Beta', 'Zona'])
        const numbers = DistinctValuesRule.answer([v(10), v(9), v(100)], checked, false)
        expect(numbers.values.map((x) => x.value)).toEqual([9, 10, 100])
    })

    it('with a text: the exact one, those that start with it, those that have it', () => {
        const checked = DistinctValuesRule.check({ limit: 10, text: 'SAO' })
        const answer = DistinctValuesRule.answer(
            [v('Vila São Jorge'), v('São Paulo'), v('Sao'), v('Osasco'), v('São Carlos'), v(null)],
            checked,
            false
        )
        expect(answer.values.map((x) => x.value)).toEqual(['Sao', 'São Carlos', 'São Paulo', 'Vila São Jorge'])
    })

    it('cuts to the limit, and says so', () => {
        const checked = DistinctValuesRule.check({ limit: 2 })
        expect(DistinctValuesRule.answer([v('a'), v('b')], checked, false)).toEqual({
            values: [v('a'), v('b')],
            more: false
        })
        expect(DistinctValuesRule.answer([v('a'), v('b'), v('c')], checked, false).more).toBe(true)
        expect(DistinctValuesRule.answer([v('a')], checked, true).more).toBe(true)
        expect(DistinctValuesRule.answer([v('a')], DistinctValuesRule.check({ limit: 2, text: ' ' }), false)).toEqual({
            values: [],
            more: false
        })
    })
})
