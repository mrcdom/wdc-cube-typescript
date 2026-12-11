import { describe, expect, it } from 'vitest'
import {
    ComparableCriterion,
    ProjectionList,
    ProjectionValues,
    TextCriterion,
    type Criterion
} from 'wdc-framework-domain'

import { MemoryTable } from '../table/MemoryTable.js'
import { jsonCopy } from '../util/values.js'
import { MemoryOrder } from './MemoryOrder.js'
import { MemoryQueryBuilder } from './MemoryQueryBuilder.js'

// The fields and relations added for the pet shop: JSON, value lists, relation criteria, null and missing relations.

const PV = ProjectionValues.INSTANCE

interface Owner {
    id?: number
    name?: string
}
interface Pet {
    id?: number
    name?: string
    hours?: { open: string; close: string; days?: number[] }
    tagIds?: number[]
    owner?: Owner
    vet?: Owner
}
interface OwnerRow {
    id: number
    name: string
}
interface PetRow {
    id: number
    name: string
    ownerId: number | null
    vetId: number | null
    hours: Pet['hours'] | null
}
interface TagRow {
    id: number
    petId: number
    tagId: number | null
    pos: number
}

class OwnerCriteria {
    readonly name = new TextCriterion<OwnerCriteria>(this, 'name')
    criterions() {
        return [this.name] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return []
    }
}
class PetCriteria {
    readonly petId = new ComparableCriterion<PetCriteria, number>(this, 'petId')
    criterions() {
        return [this.petId] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return []
    }
}

function fixture() {
    const owners = new MemoryTable<OwnerRow>({ name: 'owner', key: (r) => r.id })
    const pets = new MemoryTable<PetRow>({ name: 'pet', key: (r) => r.id })
    const tags = new MemoryTable<TagRow>({ name: 'tag', key: (r) => r.id })
    owners.insert({ id: 1, name: 'Ann' })
    owners.insert({ id: 2, name: 'Bob' })
    pets.insert({ id: 10, name: 'Rex', ownerId: 1, vetId: 2, hours: { open: '08:00', close: '18:00', days: [1, 2] } })
    pets.insert({ id: 11, name: 'Tom', ownerId: 2, vetId: null, hours: null })
    pets.insert({ id: 12, name: 'Kit', ownerId: null, vetId: 99, hours: null }) // 99: a loose reference
    tags.insert({ id: 1, petId: 10, tagId: 7, pos: 2 })
    tags.insert({ id: 2, petId: 10, tagId: 5, pos: 1 })
    tags.insert({ id: 3, petId: 10, tagId: null, pos: 3 })
    const OWNER = new MemoryQueryBuilder<Owner, OwnerRow>()
        .setTable(owners)
        .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (r) => r.name
        )
        .addCriterion('name', (r) => r.name)
        .build()
    const PET = new MemoryQueryBuilder<Pet, PetRow>()
        .setTable(pets)
        .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (r) => r.name
        )
        .addJson(
            'hours',
            (b) => b.hours,
            (b, v) => (b.hours = v),
            (r) => r.hours
        )
        .addValueListField(
            'tagIds',
            (b) => b.tagIds,
            (b, v) => (b.tagIds = v),
            {
                table: tags,
                value: (r) => r.tagId,
                kind: 'i64',
                where: { parent: (r) => r.id, child: (r) => r.petId },
                orderBy: (r) => r.pos
            }
        )
        .addBeanField(
            'owner',
            (b) => b.owner,
            (b, v) => (b.owner = v),
            OWNER,
            { parent: (r) => r.ownerId, child: (r) => r.id },
            OWNER.applyConditions,
            (key) => key.addI64('id', (r) => r.ownerId)
        )
        .addBeanField(
            'vet',
            (b) => b.vet,
            (b, v) => (b.vet = v),
            OWNER,
            { parent: (r) => r.vetId, child: (r) => r.id },
            OWNER.applyConditions,
            (key) => key.addI64('id', (r) => r.vetId)
        )
        .addKeyCriterion('petId', (r) => r.id)
        .build()
    return { owners, pets, tags, OWNER, PET }
}

const ownersNamed = (pattern: string) => {
    const c = new OwnerCriteria()
    c.name.like(pattern)
    return c
}

describe('JSON field', () => {
    it('reads a deep copy, normalized as jsonb', () => {
        const { PET, pets } = fixture()
        const [rex] = PET.fetch(new PetCriteria().petId.eq(10), { id: PV.i64, hours: {} as Pet['hours'] })
        expect(rex.hours).toEqual({ open: '08:00', close: '18:00', days: [1, 2] })
        rex.hours!.days!.push(3)
        expect(pets.get(10)?.hours?.days).toEqual([1, 2])
        expect(PET.fetch(new PetCriteria().petId.eq(11), { id: PV.i64, hours: {} as Pet['hours'] })[0].hours).toBe(
            undefined
        )
        expect(PET.newProjectionBean().hours).toEqual({})
        expect(jsonCopy({ at: new Date(0), gone: undefined, list: [undefined, Number.NaN] })).toEqual({
            at: '1970-01-01T00:00:00.000Z',
            list: [null, null]
        })
    })
})

describe('value list field', () => {
    it('lists the child values in the given order, nulls left out (as SQL); none is []; not in the default projection', () => {
        const { PET } = fixture()
        const found = PET.fetch(null, { id: PV.i64, tagIds: [PV.i64] })
        expect(found.map((p) => p.tagIds)).toEqual([[5, 7], [], []])
        expect(PET.fetch(null, { id: PV.i64, tagIds: [] })[0].tagIds).toBeUndefined()
        expect(PET.newProjectionBean().tagIds).toBeUndefined()
    })
})

describe('null and missing relations (RelationKey)', () => {
    it('a null key gives no bean, by key or beyond it', () => {
        const { PET } = fixture()
        expect(PET.fetch(null, { id: PV.i64, owner: { id: PV.i64 } }).map((p) => p.owner)).toEqual([
            { id: 1 },
            { id: 2 },
            undefined
        ])
        expect(PET.fetch(null, { id: PV.i64, owner: { name: PV.str } }).map((p) => p.owner)).toEqual([
            { name: 'Ann' },
            { name: 'Bob' },
            undefined
        ])
    })
    it('a key that points to no row keeps the key', () => {
        const { PET } = fixture()
        expect(PET.fetch(null, { id: PV.i64, vet: { id: PV.i64, name: PV.str } }).map((p) => p.vet)).toEqual([
            { id: 2, name: 'Bob' },
            undefined,
            { id: 99 }
        ])
    })
})

describe('relation criteria (ProjectionValues.filtered)', () => {
    it('keeps the rows whose related row matches, also asked only by its key', () => {
        const { PET } = fixture()
        const named = (projection: Owner) =>
            PET.fetch(null, { id: PV.i64, owner: PV.filtered(projection, ownersNamed('B%')) }).map((p) => [
                p.id,
                p.owner
            ])
        expect(named({ name: PV.str })).toEqual([[11, { name: 'Bob' }]])
        expect(named({ id: PV.i64 })).toEqual([[11, { id: 2 }]])
        expect(PET.count(null, { projection: { owner: PV.filtered({ id: PV.i64 }, ownersNamed('%')) } })).toBe(2)
        // An empty criteria still needs a related row; a loose reference has none.
        expect(PET.rows(null, { owner: PV.filtered({ id: PV.i64 }, new OwnerCriteria()) }).length).toBe(2)
        expect(PET.fetch(null, { id: PV.i64, vet: PV.filtered({ id: PV.i64 }, new OwnerCriteria()) }).length).toBe(1)
    })

    it('a filtered relation inside a collection filters its items', () => {
        const { owners, PET } = fixture()
        const WITH_PETS = new MemoryQueryBuilder<Owner & { pets?: Pet[] }, OwnerRow>()
            .setTable(owners)
            .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
            .addI64(
                'id',
                (b) => b.id,
                (b, v) => (b.id = v),
                (r) => r.id
            )
            .addBeanListField(
                'pets',
                (b) => b.pets,
                (b, v) => (b.pets = v),
                PET,
                { parent: (r) => r.id, child: (r) => r.ownerId },
                PET.applyConditions
            )
            .build()
        // The pets whose vet is named B…: Rex (vet Bob); Tom has no vet.
        const found = WITH_PETS.fetch(null, {
            id: PV.i64,
            pets: new ProjectionList<Pet>({ id: PV.i64, vet: PV.filtered({ name: PV.str }, ownersNamed('B%')) })
        })
        expect(found.map((o) => o.pets?.map((p) => [p.id, p.vet?.name]))).toEqual([[[10, 'Bob']], []])
    })
})

describe('key criterion', () => {
    it('an EQ or IN on the key looks the rows up, duplicates once, ordered and filtered as a scan', () => {
        const { PET } = fixture()
        const c = new PetCriteria()
        c.petId.in([12, 10, 12, 404])
        expect(PET.fetch(c, { id: PV.i64 }).map((p) => p.id)).toEqual([10, 12])
        expect(PET.count(c)).toBe(2)
        const both = new PetCriteria()
        both.petId.in([10, 11]).petId.ne(10)
        expect(PET.fetch(both, { id: PV.i64 }).map((p) => p.id)).toEqual([11])
        const or = new PetCriteria()
        or.petId.or().eq(10).petId.gt(10)
        expect(PET.count(or)).toBe(3)
    })
})
