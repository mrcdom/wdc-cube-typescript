import { describe, expect, it } from 'vitest'
import {
    ComparableCriterion,
    InvalidRequestException,
    ProjectionSet,
    ProjectionValues,
    RowCap,
    type Criteria,
    type Criterion
} from 'wdc-framework-domain'

import { MemoryTable } from '../table/MemoryTable.js'
import { MemoryOrder } from './MemoryOrder.js'
import type { MemoryQuery } from './MemoryQuery.js'
import { MemoryQueryBuilder } from './MemoryQueryBuilder.js'

const PV = ProjectionValues.INSTANCE

interface Tag {
    id?: number
    label?: string
}
interface Note {
    id?: number
    title?: string
    tags?: Set<Tag>
    owner?: Tag
}
interface TagRow {
    id: number
    noteId: number
    label: string
}
interface NoteRow {
    id: number
    title: string | null
    ownerId: number | null
}

class IdCriteria implements Criteria {
    readonly id = new ComparableCriterion<IdCriteria, number>(this, 'id')
    readonly other = new ComparableCriterion<IdCriteria, number>(this, 'other')
    groups: IdCriteria[] = []
    criterions() {
        return [this.id, this.other] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return this.groups
    }
}

function fixture() {
    const notes = new MemoryTable<NoteRow>({ name: 'note', key: (r) => r.id })
    const tags = new MemoryTable<TagRow>({ name: 'tag', key: (r) => r.id })
    notes.insert({ id: 1, title: 'one', ownerId: 10 })
    notes.insert({ id: 2, title: null, ownerId: null })
    for (const [id, noteId, label] of [
        [10, 1, 'b'],
        [11, 1, 'a'],
        [12, 1, 'c'],
        [13, 2, 'z']
    ] as const)
        tags.insert({ id, noteId, label })
    const TAG = new MemoryQueryBuilder<Tag, TagRow>()
        .setTable(tags)
        .setOrdering(() => [MemoryOrder.asc((r) => r.label)])
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'label',
            (b) => b.label,
            (b, v) => (b.label = v),
            (r) => r.label
        )
        .addCriterion('id', (r) => r.id)
        .build()
    let lazyRuns = 0
    const NOTE = new MemoryQueryBuilder<Note, NoteRow>()
        .setTable(notes)
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'title',
            (b) => b.title,
            (b, v) => (b.title = v),
            (r) => r.title
        )
        .addCriterion('id', (r) => r.id)
        .lazy((qb) => {
            lazyRuns++
            qb.addBeanSetField(
                'tags',
                (b) => b.tags,
                (b, v) => (b.tags = v),
                TAG,
                (note, tag) => tag.noteId === note.id,
                TAG.applyConditions
            )
            qb.addBeanField(
                'owner',
                (b) => b.owner,
                (b, v) => (b.owner = v),
                TAG,
                (note, tag) => tag.id === note.ownerId,
                TAG.applyConditions,
                (key) => key.addI64('id', (r) => r.ownerId)
            )
        })
        .build()
    return { notes, tags, NOTE, TAG, lazyRuns: () => lazyRuns }
}

describe('MemoryQueryBuilder', () => {
    it('runs lazy registrations once, on first use', () => {
        const f = fixture()
        expect(f.lazyRuns()).toBe(0)
        f.NOTE.fetch(null)
        f.NOTE.count(null)
        expect(f.lazyRuns()).toBe(1)
    })

    it('fills a projection bean with every scalar field', () => {
        const { NOTE } = fixture()
        expect(NOTE.newProjectionBean()).toEqual({ id: PV.i64, title: PV.str })
        expect(NOTE.newProjectionBean((b) => delete b.title)).toEqual({ id: PV.i64 })
    })

    it('a set relation, ordered by the child mapping, sliced, filtered by the carried criteria', () => {
        const { NOTE } = fixture()
        const criteria = new IdCriteria()
        criteria.id.ne(10)
        const tags = new ProjectionSet<Tag>({ label: PV.str }, criteria).withLimit(1).withOffset(1)
        const [note] = NOTE.fetch(new IdCriteria().id.eq(1), { id: PV.i64, tags })
        expect(note.tags).toBeInstanceOf(Set)
        expect([...note.tags!]).toEqual([{ label: 'c' }])
    })

    it('a relation without conditions applies none of the related criteria (ordering and slice still apply)', () => {
        const { notes, TAG } = fixture()
        // prettier-ignore
        const N = new MemoryQueryBuilder<Note, NoteRow>()
            .setTable(notes)
            .addI64('id', (r) => r.id)
            .addBeanSetField('tags',  TAG, { parent: (r) => r.id,      child: (r) => r.noteId })
            .addBeanField   ('owner', TAG, { parent: (r) => r.ownerId, child: (r) => r.id })
            .build()
        const criteria = new IdCriteria()
        criteria.id.ne(10)
        const [note] = N.fetch(null, {
            id: PV.i64,
            tags: new ProjectionSet<Tag>({ label: PV.str }, criteria).withLimit(2),
            owner: PV.filtered({ label: PV.str }, criteria)
        })
        expect([...note.tags!]).toEqual([{ label: 'a' }, { label: 'b' }])
        expect(note.owner).toEqual({ label: 'b' })
    })

    it('a 1:1 relation by key shortcut builds the child, none with a null key; beyond it, looks it up', () => {
        const { NOTE } = fixture()
        const byKey = NOTE.fetch(null, { id: PV.i64, owner: { id: PV.i64 } })
        expect(byKey.map((n) => n.owner)).toEqual([{ id: 10 }, undefined])
        const looked = NOTE.fetch(null, { id: PV.i64, owner: { label: PV.str } })
        expect(looked.map((n) => n.owner)).toEqual([{ label: 'b' }, undefined])
    })

    it('refuses a set criterion without mapping, and translates anyOf groups', () => {
        const { NOTE } = fixture()
        const c = new IdCriteria()
        c.other.eq(1)
        expect(() => NOTE.count(c)).toThrow(/criterion 'other' has no mapping/)
        const alt = new IdCriteria()
        alt.groups = [new IdCriteria().id.eq(2), new IdCriteria().id.eq(1)]
        expect(NOTE.count(alt)).toBe(2)
        expect(NOTE.count({ not: 'a criteria' })).toBe(2)
    })

    it('applies the row cap', () => {
        const big = new MemoryTable<{ id: number }>({ name: 'big', key: (r) => r.id })
        for (let id = 1; id <= RowCap.MAX_ROWS + 1; id++) big.insert({ id })
        const Q = new MemoryQueryBuilder<{ id?: number }, { id: number }>()
            .setTable(big)
            .addI64(
                'id',
                (b) => b.id,
                (b, v) => (b.id = v),
                (r) => r.id
            )
            .build()
        expect(() => Q.fetch(null)).toThrow(InvalidRequestException)
        expect(Q.fetch(null, null, 1000, 5)).toEqual([{ id: 1001 }])
        expect(Q.fetchOne(null)).toEqual({ id: 1 })
        expect(() => Q.fetch(null, null, 0, RowCap.MAX_ROWS + 1)).toThrow(InvalidRequestException)
    })

    it('a join by key uses the index of a table, and the predicate form scans', () => {
        const { notes, tags } = fixture()
        const TAG = new MemoryQueryBuilder<Tag, TagRow>()
            .setTable(tags)
            .addStr(
                'label',
                (b) => b.label,
                (b, v) => (b.label = v),
                (r) => r.label
            )
            .build()
        const N = new MemoryQueryBuilder<Note, NoteRow>()
            .setTable(notes)
            .addI64(
                'id',
                (b) => b.id,
                (b, v) => (b.id = v),
                (r) => r.id
            )
            .addBeanSetField(
                'tags',
                (b) => b.tags,
                (b, v) => (b.tags = v),
                TAG,
                {
                    parent: (r) => r.id,
                    child: (r) => r.noteId
                },
                TAG.applyConditions
            )
            .build()
        const prj: Note = { id: PV.i64, tags: new ProjectionSet<Tag>({ label: PV.str }) }
        expect(N.fetch(null, prj).map((n) => [...n.tags!].map((t) => t.label))).toEqual([['b', 'a', 'c'], ['z']])
        tags.insert({ id: 20, noteId: 2, label: 'y' })
        expect(N.fetch(null, prj)[1].tags?.size).toBe(2)
        expect(N.fetch(null, { id: PV.i64, tags: new Set() })[0].tags).toBeUndefined()
    })

    it('needs a table', () => {
        const Q = new MemoryQueryBuilder<object, object>().build()
        expect(() => Q.fetch(null)).toThrow(/setTable/)
    })
})

describe('MemoryQueryBuilder short forms', () => {
    interface Doc {
        id?: number
        title?: string
        status?: 'DRAFT' | 'DONE'
        meta?: { pages?: number }
        tagIds?: number[]
        parent?: Doc
        children?: Doc[]
    }
    interface DocRow {
        id: number
        title: string
        status: string
        meta: { pages?: number } | null
        parentId: number | null
    }
    const docs = new MemoryTable<DocRow>({ name: 'doc', key: (r) => r.id })
    docs.insertAll([
        { id: 1, title: 'a', status: 'DONE', meta: { pages: 3 }, parentId: null },
        { id: 2, title: 'b', status: 'DRAFT', meta: null, parentId: 1 }
    ])
    // prettier-ignore
    const DOC: MemoryQuery<Doc, DocRow> = new MemoryQueryBuilder<Doc, DocRow>()
        .setTable(docs)
        .setOrdering(() => [MemoryOrder.asc((r) => r.id)])
        .addI64 ('id',     (r) => r.id)
        .addStr ('title',  (r) => r.title)
        .addEnm ('status', ['DRAFT', 'DONE'], (r) => r.status as 'DRAFT' | 'DONE')
        .addJson('meta',   (r) => r.meta)
        .addValueListField('tagIds', { table: docs, value: (r) => r.id, where: { parent: (r) => r.id, child: (r) => r.parentId } })
        .lazy((qb) => qb
            .addBeanField    ('parent',   DOC, { parent: (r) => r.parentId, child: (r) => r.id }, DOC.applyConditions, (k) => k.addI64('id', (r) => r.parentId))
            .addBeanListField('children', DOC, { parent: (r) => r.id,       child: (r) => r.parentId }))
        .build()

    it('read and write the bean property of the same name; relations take the related query, and its conditions when given', () => {
        expect(DOC.newProjectionBean()).toEqual({ id: PV.i64, title: PV.str, status: 'DRAFT', meta: {} })
        const found = DOC.fetch(null, {
            id: PV.i64,
            status: 'DRAFT',
            meta: {},
            tagIds: [PV.i64],
            parent: { id: PV.i64, title: PV.str },
            children: [{ title: PV.str }]
        })
        expect(found).toEqual([
            { id: 1, status: 'DONE', meta: { pages: 3 }, tagIds: [2], children: [{ title: 'b' }] },
            { id: 2, status: 'DRAFT', tagIds: [], parent: { id: 1, title: 'a' }, children: [] }
        ])
    })

    it('type-check the property against the kind of the field', () => {
        const qb = new MemoryQueryBuilder<Doc, DocRow>()
        // @ts-expect-error -- 'title' holds a string, not a number
        qb.addI64('title', (r) => r.id)
        // @ts-expect-error -- no such property
        qb.addStr('nope', (r) => r.title)
        // @ts-expect-error -- not one of the enum's values
        qb.addEnm('status', ['DRAFT', 'GONE'], (r) => r.status as 'DRAFT')
        expect(qb).toBeDefined()
    })
})
