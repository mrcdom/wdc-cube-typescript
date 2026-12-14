/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The relations of an index, over a small synthetic domain: schools (the parents of a join) hold their rooms in a
// nested list; teachers are the children of their school; subjects live in an index of their own, which a teacher
// references by code. The seed is deterministic, with schools without rooms and without teachers.

import { DocMappingBuilder, type DocQuery } from '../DocQuery.js'
import { DocElementBuilder, type RelationTarget, type DocElement } from '../DocRelation.js'
import { EsCriterionTranslator as T } from '../EsCriterionTranslator.js'
import type { EsExecutor } from '../EsExecutor.js'

export interface Room {
    code?: string
    seats?: number
    floor?: number
}

export interface Subject {
    code?: string
    title?: string
    area?: string
}

export interface Teacher {
    id?: string
    name?: string
    years?: number
    subjectCode?: string
    school?: School
    subject?: Subject
}

export interface School {
    id?: string
    name?: string
    city?: string
    rooms?: Room[]
    teachers?: Teacher[]
}

/** The criteria a projection of rooms carries: a floor, the least seats, and the order. */
export interface RoomCriteria {
    readonly floor?: number
    readonly minSeats?: number
    readonly largestFirst?: boolean
}

/** The criteria a projection of teachers (or of a teacher's school) carries. */
export interface PeopleCriteria {
    readonly minYears?: number
    readonly city?: string
    readonly seniorFirst?: boolean
}

export interface Schools {
    readonly SCHOOLS: DocQuery<School>
    readonly TEACHERS: DocQuery<Teacher>
    readonly SUBJECTS: DocQuery<Subject>
    readonly rooms: RelationTarget<Room, DocElement<Room>>
}

export function schoolDocs(index: string, subjectsIndex: string, executor: EsExecutor, innerWindow = 100): Schools {
    // prettier-ignore
    const ROOM = new DocElementBuilder<Room>()
        .setBeanFactory(() => ({}))
        .addStr('code')
        .addI32('seats')
        .addI32('floor')
        .build()

    const rooms: RelationTarget<Room, DocElement<Room>> = {
        QUERY: ROOM,
        conditions: (criteria, scope) => {
            const c = criteria as RoomCriteria
            return T.and([
                c.floor === undefined ? null : { term: { [scope.field('floor').exact]: c.floor } },
                c.minSeats === undefined ? null : { range: { [scope.field('seats').exact]: { gte: c.minSeats } } }
            ])
        },
        order: (criteria, scope) =>
            (criteria as RoomCriteria).largestFirst ? [scope.field('seats').desc(), scope.field('code').asc()] : []
    }

    const teachers: RelationTarget<Teacher, DocQuery<Teacher>> = {
        get QUERY() {
            return TEACHERS
        },
        conditions: (criteria, scope) => {
            const c = criteria as PeopleCriteria
            return c.minYears === undefined ? null : { range: { [scope.field('years').exact]: { gte: c.minYears } } }
        },
        order: (criteria, scope) => ((criteria as PeopleCriteria).seniorFirst ? [scope.field('years').desc()] : [])
    }

    const school: RelationTarget<School, DocQuery<School>> = {
        get QUERY() {
            return SCHOOLS
        },
        conditions: (criteria, scope) => {
            const c = criteria as PeopleCriteria
            return c.city === undefined ? null : { term: { [scope.field('city').exact]: c.city } }
        }
    }

    // prettier-ignore
    const SUBJECTS: DocQuery<Subject> = new DocMappingBuilder<Subject>()
        .setIndex(subjectsIndex)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('code')
        .addStr('code')
        .addStr('title', 'title', { exact: 'title.keyword', words: 'title.words' })
        .addStr('area')
        .build()

    // prettier-ignore
    const TEACHERS: DocQuery<Teacher> = new DocMappingBuilder<Teacher>()
        .setIndex(index)
        .setJoin('kind', 'teacher')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr      ('id')
        .addStr      ('name')
        .addI32      ('years')
        .addStr      ('subjectCode', 'subject_code')
        .addParent   ('school',  school)
        .addReference('subject', SUBJECTS, 'subject_code')
        .build()

    // prettier-ignore
    const SCHOOLS: DocQuery<School> = new DocMappingBuilder<School>()
        .setIndex(index)
        .setJoin('kind', 'school')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setMaxInnerResultWindow(innerWindow)
        .setId('id')
        .addStr       ('id')
        .addStr       ('name')
        .addStr       ('city')
        .addNestedList('rooms',    rooms)
        .addChildList ('teachers', teachers)
        .build()

    return { SCHOOLS, TEACHERS, SUBJECTS, rooms }
}

// :: The seed

const CITIES = ['north', 'south', 'east', 'west', 'harbor']
const AREAS = ['science', 'arts', 'languages']
const TITLES = [
    'Álgebra Linear',
    'Geometria Analítica',
    'Física Básica',
    'Química Orgânica',
    'História da Arte',
    'Música Coral',
    'Desenho Técnico',
    'Língua Portuguesa',
    'Literatura Brasileira',
    'Inglês Instrumental',
    'Biologia Celular',
    'Teatro'
]

export interface SeedTeacher {
    readonly id: string
    readonly name: string
    readonly years: number
    readonly subject_code: string
    readonly school: string
}

export interface SeedSchool {
    readonly id: string
    readonly name: string
    readonly city: string
    readonly rooms: readonly { readonly code: string; readonly seats: number; readonly floor: number }[]
}

export interface Seed {
    readonly schools: readonly SeedSchool[]
    readonly teachers: readonly SeedTeacher[]
    readonly subjects: readonly { readonly code: string; readonly title: string; readonly area: string }[]
}

/** A small deterministic generator (mulberry32), so a failing check reproduces. */
function random(seed: number): () => number {
    let a = seed
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

export function makeSeed(): Seed {
    const next = random(42)
    const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!
    const subjects = TITLES.map((title, i) => ({
        code: `S${String(i + 1).padStart(2, '0')}`,
        title,
        area: AREAS[i % AREAS.length]!
    }))
    const schools: SeedSchool[] = []
    const teachers: SeedTeacher[] = []
    for (let s = 1; s <= 30; s++) {
        const id = `E${String(s).padStart(3, '0')}`
        // every fifth school has no rooms, every seventh no teachers
        const roomCount = s % 5 === 0 ? 0 : 1 + Math.floor(next() * 6)
        const rooms = Array.from({ length: roomCount }, (_, r) => ({
            code: `${id}-R${r + 1}`,
            seats: 10 + Math.floor(next() * 40),
            floor: Math.floor(next() * 3)
        }))
        schools.push({ id, name: `School ${s}`, city: pick(CITIES), rooms })
        const teacherCount = s % 7 === 0 ? 0 : 1 + Math.floor(next() * 7)
        for (let t = 1; t <= teacherCount; t++) {
            teachers.push({
                id: `${id}-T${t}`,
                name: `Teacher ${s}.${t}`,
                years: Math.floor(next() * 30),
                subject_code: pick(subjects).code,
                school: id
            })
        }
    }
    return { schools, teachers, subjects }
}

/** What the fixture needs of the official client, to create and fill the indices. */
export interface IndexingClient {
    indices: {
        create(request: object): Promise<unknown>
        delete(request: object): Promise<unknown>
    }
    bulk(request: object): Promise<{ errors?: boolean; items?: unknown[] }>
}

/** Creates both indices from the mappings' `toIndexMapping` and indexes the seed. */
export async function createSchools(client: IndexingClient, docs: Schools, seed: Seed): Promise<void> {
    for (const [index, query] of [
        [docs.SCHOOLS.index, docs.SCHOOLS],
        [docs.SUBJECTS.index, docs.SUBJECTS]
    ] as const) {
        await client.indices.delete({ index, ignore_unavailable: true })
        const { settings, mappings } = query.toIndexMapping()
        await client.indices.create({ index, settings, mappings })
    }
    const operations: object[] = []
    for (const s of seed.schools) {
        const { rooms, ...rest } = s
        operations.push({ index: { _index: docs.SCHOOLS.index, _id: s.id } })
        operations.push({ ...rest, ...(rooms.length === 0 ? {} : { rooms }), kind: 'school' })
    }
    for (const t of seed.teachers) {
        const { school, ...rest } = t
        operations.push({ index: { _index: docs.SCHOOLS.index, _id: t.id, routing: school } })
        operations.push({ ...rest, kind: { name: 'teacher', parent: school } })
    }
    for (const s of seed.subjects) {
        operations.push({ index: { _index: docs.SUBJECTS.index, _id: s.code } })
        operations.push(s)
    }
    const response = await client.bulk({ operations, refresh: true })
    if (response.errors) throw new Error(`createSchools: the bulk failed: ${JSON.stringify(response.items?.[0])}`)
}
