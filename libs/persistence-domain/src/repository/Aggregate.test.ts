/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { describe, expect, it } from 'vitest'

import { InvalidRequestException } from '../exception/BusinessException.js'
import { Aggregates, Group, Measure } from './Aggregate.js'

describe('Aggregates', () => {
    it('ranges: in their declared order, checked for a bound, an order, one kind and no overlap', () => {
        expect(
            Aggregates.ranges(Group.ranges('price', { high: { from: 10 }, low: { to: 5 }, mid: { from: 5, to: 10 } }))
        ).toEqual([
            { name: 'high', from: 10, to: undefined },
            { name: 'low', from: undefined, to: 5 },
            { name: 'mid', from: 5, to: 10 }
        ])
        expect(Aggregates.ranges(Group.ranges('day', { q1: { from: '2024-01-01', to: '2024-04-01' } }))).toHaveLength(1)
        const refused = (ranges: Parameters<typeof Group.ranges>[1]) =>
            expect(() => Aggregates.ranges(Group.ranges('price', ranges))).toThrow(InvalidRequestException)
        refused({})
        refused({ a: {} })
        refused({ a: { from: 5, to: 5 } })
        refused({ a: { from: 6, to: 5 } })
        refused({ a: { to: 5 }, b: { from: '2024-01-01' } })
        refused({ a: { to: 6 }, b: { from: 5 } })
        refused({ a: { from: 1, to: 10 }, b: { from: 3, to: 4 } })
        refused({ a: { from: 1 }, b: { from: 100 } })
        refused({ a: { from: Number.NaN } })
        // touching ranges do not overlap: the end is left out
        expect(Aggregates.ranges(Group.ranges('price', { a: { to: 5 }, b: { from: 5 } }))).toHaveLength(2)
    })

    it('per: with a limit, group keys only, never all of them', () => {
        const groupBy = { region: 'region', customer: 'customer' }
        expect(Aggregates.per({ groupBy, limit: 3, per: ['region'] })).toEqual(['region'])
        expect(Aggregates.per({ groupBy, limit: 3 })).toEqual([])
        expect(() => Aggregates.per({ groupBy, per: ['region'] })).toThrow(InvalidRequestException)
        expect(() => Aggregates.per({ groupBy, limit: 3, per: ['day' as 'region'] })).toThrow(InvalidRequestException)
        expect(() => Aggregates.per({ groupBy, limit: 3, per: ['region', 'region'] })).toThrow(InvalidRequestException)
        expect(() => Aggregates.per({ groupBy, limit: 3, per: ['region', 'customer'] })).toThrow(
            InvalidRequestException
        )
    })

    it('mapWhere translates the conditions of the filtered measures and of the case keys, and nothing else', () => {
        const spec = {
            groupBy: { kind: Group.cases({ big: 'price > 10', small: 'price <= 10' }), month: Group.month('day') },
            measures: { n: Measure.count(), big: Measure.filtered(Measure.count(), 'price > 10') }
        }
        expect(Aggregates.mapWhere(spec, (w) => `[${w}]`)).toEqual({
            groupBy: {
                kind: { cases: { big: '[price > 10]', small: '[price <= 10]' } },
                month: { field: 'day', by: 'month' }
            },
            measures: { n: { fn: 'count' }, big: { fn: 'count', where: '[price > 10]' } }
        })
        expect(Measure.first('name', 'price')).toEqual({ fn: 'first', over: 'name', by: 'price' })
        expect(Aggregates.isTile(Group.tile('point', 5))).toBe(true)
        expect(Aggregates.isCases(Group.month('day'))).toBe(false)
    })
})
