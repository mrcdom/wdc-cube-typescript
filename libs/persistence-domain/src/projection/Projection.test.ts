import { describe, expect, it } from 'vitest'

import { ComparableCriterion } from '../criteria/Criterion.js'
import { CriterionCodec, type JsonObject, type JsonValue } from '../criteria/CriterionCodec.js'
import { InvalidRequestException } from '../exception/BusinessException.js'
import { criteriaOf as criteriaOfBean } from './FilteredBean.js'
import { hasCriteria, hasSlice } from './HasSlice.js'
import { ProjectionCollectionCodec } from './ProjectionCollectionCodec.js'
import { ProjectionList, ProjectionSet } from './ProjectionList.js'
import { ProjectionValues } from './ProjectionValues.js'

const PV = ProjectionValues.INSTANCE

interface Item {
    id?: number
    name?: string
}

describe('ProjectionValues', () => {
    it('gives a non-undefined sentinel per kind', () => {
        for (const key of [
            'bool',
            'i8',
            'i16',
            'i32',
            'i64',
            'f32',
            'f64',
            'chr',
            'str',
            'bin',
            'bInt',
            'bDec'
        ] as const) {
            expect(PV[key], key).not.toBeUndefined()
            expect(PV[key], key).not.toBeNull()
        }
        expect(typeof PV.i64).toBe('number')
        expect(typeof PV.bDec).toBe('string')
        expect(PV.bin).toBeInstanceOf(Uint8Array)
        expect(PV.date).toBeInstanceOf(Date)
        expect(Object.isFrozen(PV)).toBe(true)
    })

    it('builds projected collections', () => {
        const list = PV.singletonList<Item>({ id: PV.i64 }, 'criteria')
        expect(list).toBeInstanceOf(ProjectionList)
        expect(list).toHaveLength(1)
        expect(list.criteria).toBe('criteria')
        const set = PV.singletonSet<Item>({ id: PV.i64 }, null)
        expect(set).toBeInstanceOf(ProjectionSet)
        expect(set.size).toBe(1)
        expect(set.criteria).toBeNull()
    })
})

describe('ProjectionList / ProjectionSet', () => {
    it('carry a slice, refusing a negative one', () => {
        const list = new ProjectionList<Item>({ id: 1 }).withLimit(5).withOffset(10)
        expect([list.limit, list.offset]).toEqual([5, 10])
        expect(hasSlice(list) && hasCriteria(list)).toBe(true)
        expect(() => list.withLimit(-1)).toThrow(InvalidRequestException)
        expect(() => new ProjectionSet<Item>({}).withOffset(-1)).toThrow(InvalidRequestException)
        expect(list.withLimit(null).limit).toBeUndefined()
    })

    it('is a real array whose derived arrays are plain', () => {
        const list = new ProjectionList<Item>({ id: 1 })
        expect(Array.isArray(list)).toBe(true)
        const mapped = list.map((x) => x.id)
        expect(mapped).not.toBeInstanceOf(ProjectionList)
        expect(mapped).toEqual([1])
        expect(JSON.stringify(list)).toBe('[{"id":1}]')
        expect(hasSlice([])).toBe(false)
    })
})

describe('ProjectionCollectionCodec', () => {
    const criteriaWriter = (criteria: unknown): JsonValue => {
        const out: JsonObject = {}
        CriterionCodec.write(out, 'id', criteria as ComparableCriterion<unknown, number>, CriterionCodec.LONG_OUT)
        return out
    }
    const criteriaReader = (json: JsonValue) => {
        const c = new ComparableCriterion<unknown, number>(null, 'id')
        CriterionCodec.read((json as JsonObject).id, c, CriterionCodec.LONG_IN)
        return c
    }

    it('writes the envelope in the Java wire shape', () => {
        const where = new ComparableCriterion<unknown, number>(null, 'id')
        where.gt(3)
        const list = new ProjectionList<Item>({ id: 1, name: '~' }, where).withLimit(5).withOffset(0)
        const out: JsonObject = {}
        ProjectionCollectionCodec.write(out, 'items', list, (item) => ({ ...item }) as JsonValue, criteriaWriter)
        expect(JSON.stringify(out)).toBe(
            '{"items":{"shape":{"id":1,"name":"~"},"where":{"id":{"p":[{"o":"GT","v":[3]}]}},"limit":5,"offset":0}}'
        )
    })

    it('writes only the shape when there is nothing else; a plain array works too', () => {
        expect(ProjectionCollectionCodec.encode([{ id: 1 }], (i) => i as JsonValue)).toEqual({ shape: { id: 1 } })
        expect(() => ProjectionCollectionCodec.encode([], (i) => i as JsonValue)).toThrow(InvalidRequestException)
    })

    it('reads it back', () => {
        const json = JSON.parse(
            '{"shape":{"id":1},"where":{"id":{"p":[{"o":"GT","v":[3]}]}},"limit":5,"offset":2,"x":0}'
        ) as JsonValue
        const list = ProjectionCollectionCodec.read(json, (s) => s as Item, criteriaReader)
        expect(list).toBeInstanceOf(ProjectionList)
        expect([...list]).toEqual([{ id: 1 }])
        expect([list.limit, list.offset]).toEqual([5, 2])
        expect(String(list.criteria)).toBe('id all of [GT [3]]')
    })

    it('tells an envelope from a result', () => {
        expect(ProjectionCollectionCodec.isProjectionEnvelope({ shape: {} })).toBe(true)
        expect(ProjectionCollectionCodec.isProjectionEnvelope([{}])).toBe(false)
        expect(ProjectionCollectionCodec.isProjectionEnvelope(null)).toBe(false)
    })

    it('refuses a bad slice or a missing shape', () => {
        const read = (json: JsonValue) => ProjectionCollectionCodec.read(json, (s) => s, criteriaReader)
        expect(() => read({ shape: {}, limit: -1 })).toThrow(InvalidRequestException)
        expect(() => read({ shape: {}, offset: '1' })).toThrow(InvalidRequestException)
        expect(() => read({ where: {} })).toThrow(InvalidRequestException)
        expect(() => read([])).toThrow(InvalidRequestException)
    })
})

describe('filtered bean', () => {
    it('keeps the bean unchanged and the criteria aside', () => {
        const bean = { id: 1 }
        const criteria = { kind: 'c' }
        expect(PV.filtered(bean, criteria)).toBe(bean)
        expect(Object.keys(bean)).toEqual(['id'])
        expect(criteriaOfBean(bean)).toBe(criteria)
        expect(criteriaOfBean({ id: 2 })).toBeUndefined()
        expect(criteriaOfBean(undefined)).toBeUndefined()
    })
})
