/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Client } from '@elastic/elasticsearch'
import { esTestClient } from './test-fixtures/esClient.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    InvalidRequestException,
    ProjectionList,
    ProjectionValues,
    ResultTooLargeException
} from 'wdc-persistence-domain'

import type { DocValuesMemo } from './DocQuery.js'
import { EsCriterionTranslator as T } from './EsCriterionTranslator.js'
import { elasticExecutor, type EsExecutor, type EsSearchRequest } from './EsExecutor.js'
import {
    createSchools,
    makeSeed,
    schoolDocs,
    type IndexingClient,
    type PeopleCriteria,
    type RoomCriteria,
    type School,
    type Schools,
    type Teacher
} from './test-fixtures/esSchools.js'

// The relations of a mapping — nested lists, the parent and children of a join, references and semi-joins — over a
// real Elasticsearch: WDC_ES_URL=http://localhost:9200 (security off). Every answer is checked against the same
// computation over the seed, in JavaScript. Without WDC_ES_URL, the suite is skipped.
const ES_URL = process.env.WDC_ES_URL
const PV = ProjectionValues.INSTANCE

/** The executor, counting the searches it sends. */
function counting(executor: EsExecutor): EsExecutor & { readonly sent: EsSearchRequest[] } {
    const sent: EsSearchRequest[] = []
    return {
        sent,
        search(request) {
            sent.push(request)
            return executor.search(request)
        },
        openPointInTime: executor.openPointInTime?.bind(executor),
        closePointInTime: executor.closePointInTime?.bind(executor)
    }
}

const byId = <T extends { id?: string }>(a: T, b: T) => (a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0)

describe.skipIf(!ES_URL)('relations — Elasticsearch (WDC_ES_URL)', () => {
    const suffix = `${process.pid}_${Date.now()}`
    const index = `wdc_schools_${suffix}`
    const subjects = `wdc_subjects_${suffix}`
    const seed = makeSeed()
    let client: Client
    let executor: ReturnType<typeof counting>
    let docs: Schools

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        executor = counting(elasticExecutor(client))
        docs = schoolDocs(index, subjects, executor, 4)
        await createSchools(client as unknown as IndexingClient, docs, seed)
    }, 120_000)
    afterAll(async () => {
        await client?.indices.delete({ index: [index, subjects], ignore_unavailable: true })
        await client?.close()
    })

    const ids = (items: readonly { id?: string }[]) => items.map((i) => i.id)
    const all = { limit: 1000 }

    // :: nested

    it('a criterion over a nested list matches by one element, with the full paths', async () => {
        const { SCHOOLS } = docs
        const rooms = SCHOOLS.nested('rooms')
        expect(rooms.field('seats').exact).toBe('rooms.seats')
        // a room on floor 2 with 40 seats or more — the same room, not one of each
        const where = rooms.where(
            T.and([
                { term: { [rooms.field('floor').exact]: 2 } },
                { range: { [rooms.field('seats').exact]: { gte: 40 } } }
            ])
        )
        const found = await SCHOOLS.fetch({ id: PV.str }, where, all)
        const expected = seed.schools
            .filter((s) => s.rooms.some((r) => r.floor === 2 && r.seats >= 40))
            .map((s) => s.id)
        expect(ids(found)).toEqual(expected)
        expect(expected.length).toBeGreaterThan(0)
        const any = await SCHOOLS.fetchCount(rooms.any())
        expect(any).toBe(seed.schools.filter((s) => s.rooms.length > 0).length)
    })

    it('an order by a field of a nested list, of the elements that match: every mode, the missing, the cursor', async () => {
        const { SCHOOLS } = docs
        const rooms = SCHOOLS.nested('rooms')
        const floor2 = { term: { [rooms.field('floor').exact]: 2 } }
        type Mode = 'min' | 'max' | 'sum' | 'avg'
        const reduce = (values: number[], mode: Mode) =>
            values.length === 0
                ? null
                : mode === 'min'
                  ? Math.min(...values)
                  : mode === 'max'
                    ? Math.max(...values)
                    : mode === 'sum'
                      ? values.reduce((a, b) => a + b, 0)
                      : values.reduce((a, b) => a + b, 0) / values.length
        /** The ids in the order SQL gives: `(SELECT agg(seats) … WHERE floor = 2)`, its NULLs placed, then the id. */
        const expected = (desc: boolean, mode: Mode, missing?: number, nulls?: 'first' | 'last') => {
            const nullsLast = (nulls ?? (desc ? 'first' : 'last')) === 'last'
            const keyed = seed.schools.map((s) => ({
                id: s.id,
                key:
                    reduce(
                        s.rooms.filter((r) => r.floor === 2).map((r) => r.seats),
                        mode
                    ) ??
                    missing ??
                    null
            }))
            return keyed
                .sort((a, b) => {
                    if (a.key === null || b.key === null) {
                        if (a.key !== b.key) return (a.key === null) === nullsLast ? 1 : -1
                    } else if (a.key !== b.key) {
                        return desc ? b.key - a.key : a.key - b.key
                    }
                    return a.id < b.id ? -1 : 1
                })
                .map((k) => k.id)
        }
        let cases = 0
        for (const desc of [false, true]) {
            for (const mode of ['min', 'max', 'sum', 'avg'] as const) {
                for (const variant of [{}, { missing: 0 }, { nulls: 'first' as const }, { nulls: 'last' as const }]) {
                    const missing = 'missing' in variant ? variant.missing : undefined
                    const nulls = 'nulls' in variant ? variant.nulls : undefined
                    let sort = (desc ? rooms.desc : rooms.asc)('seats', { where: floor2, mode, missing })
                    if (nulls === 'first') sort = sort.nullsFirst()
                    if (nulls === 'last') sort = sort.nullsLast()
                    const want = expected(desc, mode, missing, nulls)
                    const what = `${desc ? 'desc' : 'asc'} ${mode} ${JSON.stringify(variant)}`
                    expect(ids(await SCHOOLS.fetch({ id: PV.str }, null, { ...all, orderBy: [sort] })), what).toEqual(
                        want
                    )
                    // the cursor: the sort values of the nested sort and the id, step by step
                    const walked: (string | undefined)[] = []
                    let after: string | null = null
                    do {
                        const step: Awaited<ReturnType<typeof SCHOOLS.fetchAfter>> = await SCHOOLS.fetchAfter(
                            { id: PV.str },
                            null,
                            { orderBy: [sort], after, limit: 4 }
                        )
                        walked.push(...ids(step.items))
                        after = step.next
                    } while (after !== null)
                    expect(walked, `${what}, by the cursor`).toEqual(want)
                    cases++
                }
            }
        }
        expect(cases).toBe(32)
        // a stream over a point in time, in the same order
        const sort = rooms.desc('seats', { where: floor2, mode: 'sum', missing: 0 })
        const streamed: (string | undefined)[] = []
        for await (const s of SCHOOLS.stream({ id: PV.str }, null, { max: 100, batch: 7, orderBy: [sort] })) {
            streamed.push(s.id)
        }
        expect(streamed).toEqual(expected(true, 'sum', 0))
        // the order with the criterion on the same element: the schools with a room on floor 2, by those rooms
        const where = rooms.where(floor2)
        const some = await SCHOOLS.fetch({ id: PV.str }, where, {
            ...all,
            orderBy: [rooms.asc('seats', { where: floor2 })]
        })
        const withRoom = new Set(seed.schools.filter((s) => s.rooms.some((r) => r.floor === 2)).map((s) => s.id))
        expect(ids(some)).toEqual(expected(false, 'min').filter((id) => withRoom.has(id)))
    })

    it('a nested list asked whole comes from _source, in the order the document holds it', async () => {
        const { SCHOOLS } = docs
        executor.sent.length = 0
        const found = await SCHOOLS.fetch({ id: PV.str, rooms: [{ code: PV.str, seats: PV.i32 }] }, null, all)
        expect(executor.sent).toHaveLength(1)
        expect(JSON.stringify(executor.sent[0]!.query)).not.toContain('inner_hits')
        expect(found.map((s) => s.rooms)).toEqual(
            seed.schools.map((s) => s.rooms.map((r) => ({ code: r.code, seats: r.seats })))
        )
    })

    it('a nested list with criteria, an order and a slice comes by inner_hits, for every school', async () => {
        const { SCHOOLS } = docs
        const criteria: RoomCriteria = { minSeats: 25, largestFirst: true }
        const prj: School = {
            id: PV.str,
            rooms: new ProjectionList({ code: PV.str, seats: PV.i32 }, criteria).withLimit(2).withOffset(1)
        }
        const found = await SCHOOLS.fetch(prj, null, all)
        expect(found).toHaveLength(seed.schools.length) // the collection's criteria filter the rooms, not the schools
        for (const school of found) {
            const s = seed.schools.find((x) => x.id === school.id)!
            const expected = s.rooms
                .filter((r) => r.seats >= 25)
                .sort((a, b) => b.seats - a.seats || (a.code < b.code ? -1 : 1))
                .slice(1, 3)
                .map((r) => ({ code: r.code, seats: r.seats }))
            expect(school.rooms).toEqual(expected)
        }
    })

    it('a collection past max_inner_result_window is refused, never cut', async () => {
        const { SCHOOLS } = docs
        // the window of this mapping is 4; some schools have 5 or 6 rooms
        const prj: School = { id: PV.str, rooms: new ProjectionList({ code: PV.str }, { minSeats: 0 }) }
        await expect(SCHOOLS.fetch(prj, null, all)).rejects.toBeInstanceOf(ResultTooLargeException)
        const sliced: School = { id: PV.str, rooms: new ProjectionList({ code: PV.str }, {}).withLimit(5) }
        expect(() => SCHOOLS.searchRequest(sliced, null, all)).toThrow(InvalidRequestException)
    })

    // :: children

    it('a criterion over the children: has_child, and at least N of them', async () => {
        const { SCHOOLS } = docs
        const teachers = SCHOOLS.children('teachers')
        const senior = { range: { [teachers.field('years').exact]: { gte: 20 } } }
        const found = await SCHOOLS.fetch({ id: PV.str }, teachers.where(senior), all)
        const ofSchool = (id: string) => seed.teachers.filter((t) => t.school === id)
        expect(ids(found)).toEqual(
            seed.schools.filter((s) => ofSchool(s.id).some((t) => t.years >= 20)).map((s) => s.id)
        )
        const three = await SCHOOLS.fetch({ id: PV.str }, teachers.where(null, { min: 3 }), all)
        expect(ids(three)).toEqual(seed.schools.filter((s) => ofSchool(s.id).length >= 3).map((s) => s.id))
        expect(await SCHOOLS.fetchCount(teachers.any())).toBe(
            seed.schools.filter((s) => ofSchool(s.id).length > 0).length
        )
    })

    it('the children projected, with their criteria and order, in the same search; the schools without them too', async () => {
        const { SCHOOLS } = docs
        const criteria: PeopleCriteria = { minYears: 5, seniorFirst: true }
        const prj: School = {
            id: PV.str,
            teachers: new ProjectionList({ id: PV.str, years: PV.i32 }, criteria).withLimit(3)
        }
        executor.sent.length = 0
        const found = await SCHOOLS.fetch(prj, null, all)
        expect(executor.sent).toHaveLength(1)
        expect(found).toHaveLength(seed.schools.length)
        for (const school of found) {
            const expected = seed.teachers
                .filter((t) => t.school === school.id && t.years >= 5)
                .sort((a, b) => b.years - a.years || (a.id < b.id ? -1 : 1))
                .slice(0, 3)
                .map((t) => ({ id: t.id, years: t.years }))
            expect(school.teachers).toEqual(expected)
        }
    })

    // :: parent

    it('a criterion over the parent: has_parent', async () => {
        const { TEACHERS } = docs
        const school = TEACHERS.parent('school')
        const where = school.where({ term: { [school.field('city').exact]: 'harbor' } })
        const found = await TEACHERS.fetch({ id: PV.str }, where, all)
        const harbor = new Set(seed.schools.filter((s) => s.city === 'harbor').map((s) => s.id))
        expect(ids(found)).toEqual(
            seed.teachers
                .filter((t) => harbor.has(t.school))
                .map((t) => t.id)
                .sort()
        )
    })

    it('the parent projected in the same search; filtered, it also keeps only its documents', async () => {
        const { TEACHERS } = docs
        executor.sent.length = 0
        const found = await TEACHERS.fetch({ id: PV.str, school: { id: PV.str, name: PV.str } }, null, all)
        expect(executor.sent).toHaveLength(1)
        expect(found).toHaveLength(seed.teachers.length)
        const schoolOf = (t: Teacher) => seed.schools.find((s) => s.id === t.id!.slice(0, 4))!
        for (const t of found) {
            expect(t.school).toEqual({ id: schoolOf(t).id, name: schoolOf(t).name })
        }
        const filtered = await TEACHERS.fetch(
            { id: PV.str, school: PV.filtered({ city: PV.str }, { city: 'north' } as PeopleCriteria) },
            null,
            all
        )
        expect(filtered.length).toBeGreaterThan(0)
        expect(filtered.every((t) => t.school?.city === 'north')).toBe(true)
        expect(filtered).toHaveLength(seed.teachers.filter((t) => schoolOf({ id: t.id }).city === 'north').length)
    })

    // :: references

    it('a reference to another index: one more search for the whole page; none for the id only', async () => {
        const { TEACHERS } = docs
        executor.sent.length = 0
        const page = await TEACHERS.fetch({ id: PV.str, subject: { code: PV.str, title: PV.str } }, null, { limit: 40 })
        expect(executor.sent).toHaveLength(2)
        expect(executor.sent[1]!.index).toBe(subjects)
        const sorted = [...seed.teachers].sort(byId).slice(0, 40)
        expect(page.map((t) => t.subject)).toEqual(
            sorted.map((t) => {
                const s = seed.subjects.find((x) => x.code === t.subject_code)!
                return { code: s.code, title: s.title }
            })
        )
        executor.sent.length = 0
        const keys = await TEACHERS.fetch({ id: PV.str, subject: { code: PV.str } }, null, { limit: 40 })
        expect(executor.sent).toHaveLength(1)
        expect(keys.map((t) => t.subject)).toEqual(sorted.map((t) => ({ code: t.subject_code })))
    })

    // :: semi-joins

    it('a semi-join: the values of another index, read once a request, refused past the cap', async () => {
        const { TEACHERS, SUBJECTS } = docs
        const words = { match: { [SUBJECTS.field('title').words!]: { query: 'geo', operator: 'and' } } }
        const memo: DocValuesMemo = new Map()
        executor.sent.length = 0
        const codes = await SUBJECTS.values('code', words, { max: 50, memo })
        const again = await SUBJECTS.values('code', words, { max: 50, memo })
        expect(executor.sent).toHaveLength(1)
        expect(again).toEqual(codes)
        const geo = seed.subjects.filter((s) => /geo/i.test(s.title)).map((s) => s.code)
        expect(codes).toEqual(geo)
        const found = await TEACHERS.fetch({ id: PV.str }, T.inValues(TEACHERS.field('subjectCode'), codes), all)
        expect(ids(found)).toEqual(
            seed.teachers
                .filter((t) => geo.includes(t.subject_code))
                .map((t) => t.id)
                .sort()
        )

        const none = await SUBJECTS.values('code', { term: { area: 'nothing' } }, { max: 50 })
        expect(none).toEqual([])
        expect(await TEACHERS.fetchCount(T.inValues(TEACHERS.field('subjectCode'), none))).toBe(0)

        await expect(SUBJECTS.values('code', null, { max: 5 })).rejects.toBeInstanceOf(ResultTooLargeException)
    })

    // :: the relations and the cursor

    it('the cursor walks the parents with their children, no document repeated or lost', async () => {
        const { SCHOOLS } = docs
        const prj: School = { id: PV.str, teachers: new ProjectionList({ id: PV.str }, {}).withLimit(4) }
        const seen: School[] = []
        let after: string | null = null
        do {
            const step: Awaited<ReturnType<typeof SCHOOLS.fetchAfter>> = await SCHOOLS.fetchAfter(prj, null, {
                limit: 7,
                after,
                orderBy: [SCHOOLS.field('city').asc()]
            })
            seen.push(...step.items)
            after = step.next
        } while (after !== null)
        expect([...seen].sort(byId).map((s) => s.id)).toEqual(seed.schools.map((s) => s.id))
        for (const s of seen) {
            expect(s.teachers).toEqual(
                seed.teachers
                    .filter((t) => t.school === s.id)
                    .slice(0, 4)
                    .map((t) => ({ id: t.id }))
            )
        }
    })

    it('stream reads the parents with their children over a point in time: a school written meanwhile is not seen', async () => {
        const { SCHOOLS } = docs
        const prj: School = { id: PV.str, teachers: new ProjectionList({ id: PV.str }, {}).withLimit(4) }
        const seen: School[] = []
        executor.sent.length = 0
        for await (const school of SCHOOLS.stream(prj, null, {
            max: seed.schools.length,
            batch: 7,
            orderBy: [SCHOOLS.field('city').asc()]
        })) {
            if (seen.length === 0) {
                // the point in time was opened before this document: no step of the reading sees it
                await client.index({ index, id: 'late', document: { kind: 'school', id: 'late' }, refresh: true })
            }
            seen.push(school)
        }
        expect([...seen].sort(byId).map((s) => s.id)).toEqual(seed.schools.map((s) => s.id))
        expect(executor.sent).toHaveLength(Math.ceil((seed.schools.length + 1) / 7))
        expect(executor.sent.every((r) => r.pit !== undefined)).toBe(true)
        for (const s of seen) {
            expect(s.teachers).toEqual(
                seed.teachers
                    .filter((t) => t.school === s.id)
                    .slice(0, 4)
                    .map((t) => ({ id: t.id }))
            )
        }
        expect(await SCHOOLS.fetchCount(null)).toBe(seed.schools.length + 1)
        await client.delete({ index, id: 'late', refresh: true })
        const first = []
        for await (const s of SCHOOLS.stream({ id: PV.str }, null, { first: 3 })) first.push(s.id)
        expect(first).toEqual(seed.schools.slice(0, 3).map((s) => s.id))
        await expect(
            (async () => {
                for await (const s of SCHOOLS.stream({ id: PV.str }, null, { max: 5 })) seen.push(s)
            })()
        ).rejects.toBeInstanceOf(ResultTooLargeException)
    })
})
