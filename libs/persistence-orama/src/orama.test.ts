/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { beforeEach, describe, expect, it } from 'vitest'
import {
    ConcurrentUpdateException,
    ConstraintViolationException,
    InvalidRequestException,
    Measure,
    ProjectionList,
    ProjectionValues,
    TextCriterion,
    UnsupportedOperationException
} from 'wdc-persistence-domain'
import {
    BulkWriteException,
    DocElementBuilder,
    DocMappingBuilder,
    EsCriterionTranslator as T,
    type DocQuery,
    type DocSort,
    type EsExecutor
} from 'wdc-persistence-elastic'

import { oramaExecutor } from './OramaExecutor.js'

// A DocQuery over Orama, beyond the catalog suite: what that suite reaches only through a pattern (an OR across
// fields, a slice with its total), the word search, the order of every kind with ties and blanks, a cursor, dates,
// the semi-join, a stream, the writes, and what is refused. Synthetic domain: books.

interface Book {
    id?: string
    title?: string
    author?: string
    year?: number
    price?: number
    published?: string
    addedAt?: Date
    available?: boolean
    tags?: string[]
    notes?: { text?: string }[]
}

// prettier-ignore
const NOTE = new DocElementBuilder<{ text?: string }>()
    .setBeanFactory(() => ({}))
    .addStr('text')
    .build()

function bookDocs(executor: EsExecutor, versioned = false): DocQuery<Book> {
    const builder = new DocMappingBuilder<Book>()
    if (versioned) builder.setVersioned()
    // prettier-ignore
    return builder
        .setIndex('books')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr       ('id')
        .addStr       ('title',     'title', { exact: 'title.keyword', words: 'title.words', sort: 'title.sort' })
        .addStr       ('author')
        .addI32       ('year')
        .addF64       ('price')
        .addDate      ('published', 'published', { format: 'yyyy-MM-dd' })
        .addOdt       ('addedAt',   'added_at')
        .addBit       ('available')
        .addStrList   ('tags')
        .addNestedList('notes',     NOTE)
        .build()
}

const BOOKS: Book[] = [
    {
        id: 'b1',
        title: 'Água de Março',
        author: 'Ana',
        year: 2001,
        price: 30,
        published: '2001-03-15',
        available: true,
        tags: ['poem']
    },
    {
        id: 'b2',
        title: 'agua viva',
        author: 'Bia',
        year: 1973,
        price: 25,
        published: '1973-06-01',
        available: false,
        tags: ['novel']
    },
    { id: 'b3', title: 'Ébano S.A.', author: 'Ana', year: 2001, published: '2001-01-02', tags: ['novel', 'essay'] },
    { id: 'b4', title: 'Zebra', author: 'Caio', year: 1999, price: 10, available: true },
    { id: 'b5', title: 'Árvore', year: 2010, price: 30, published: '2010-12-31', tags: [] }
]

const PV = ProjectionValues.INSTANCE
const ids = (books: readonly Book[]) => books.map((b) => b.id)
const words = (text: string) => {
    const c = new TextCriterion<object>({}, 'title')
    c.matchingWords(text)
    return c
}

describe('Orama: reading', () => {
    let DOCS: DocQuery<Book>
    beforeEach(async () => {
        DOCS = bookDocs(oramaExecutor())
        await DOCS.createIndex()
        await DOCS.bulk(BOOKS.map((b) => ({ insert: b })))
    })
    const f = (name: keyof Book) => DOCS.field(name)

    it('distinct values: a list counts each document once per value; a number, a boolean; by a folded text', async () => {
        expect(await DOCS.distinctValues('tags', null, { limit: 10 })).toEqual({
            values: [
                { value: null, count: 2 },
                { value: 'essay', count: 1 },
                { value: 'novel', count: 2 },
                { value: 'poem', count: 1 }
            ],
            more: false
        })
        expect((await DOCS.distinctValues('year', null, { limit: 10 })).values.map((v) => v.value)).toEqual([
            1973, 1999, 2001, 2010
        ])
        expect((await DOCS.distinctValues('available', null, { limit: 10 })).values).toEqual([
            { value: null, count: 2 },
            { value: false, count: 1 },
            { value: true, count: 2 }
        ])
        const titles = await DOCS.distinctValues('title', null, { limit: 10, text: 'AGUA' })
        expect(titles.values.map((v) => v.value)).toEqual(['Água de Março', 'agua viva'])
        expect(
            (await DOCS.distinctValues('title', null, { limit: 10, text: 'ar' })).values.map((v) => v.value)
        ).toEqual(['Árvore', 'Água de Março'])
    })

    it('refuses a wildcard other than *text*, and a prefix on a field that is not folded', async () => {
        await expect(DOCS.fetch(null, { wildcard: { 'title.sort': { value: 'a*b' } } })).rejects.toThrow(
            UnsupportedOperationException
        )
        await expect(DOCS.fetch(null, { prefix: { author: { value: 'a' } } })).rejects.toThrow(
            UnsupportedOperationException
        )
    })

    it('or across fields, a nested not, and a slice with its total', async () => {
        const where = T.or([
            T.inValues(f('author'), ['Caio']),
            T.and([T.inValues(f('year'), [2001]), T.not(T.inValues(f('author'), ['Ana']))])
        ])
        expect(ids(await DOCS.fetch(null, where, { orderBy: [f('id').asc()] }))).toEqual(['b4'])
        const either = T.or([T.inValues(f('author'), ['Caio']), T.inValues(f('year'), [1973])])
        expect(ids(await DOCS.fetch(null, either, { orderBy: [f('id').asc()] }))).toEqual(['b2', 'b4'])
        const counted = await DOCS.fetchAndCount(null, null, { orderBy: [f('id').asc()], offset: 1, limit: 2 })
        expect({ items: ids(counted.items), total: counted.totalItems }).toEqual({ items: ['b2', 'b3'], total: 5 })
        expect(await DOCS.fetchCount(T.isBlank(f('author')))).toBe(1)
        expect(await DOCS.fetchCount(T.isBlank(f('tags')))).toBe(2)
    })

    it('the words: each starts some word, accents and case aside, one letter too', async () => {
        const find = async (text: string) =>
            ids(await DOCS.fetch(null, T.translate(f('title'), words(text)), { orderBy: [f('id').asc()] }))
        expect(await find('agua')).toEqual(['b1', 'b2'])
        expect(await find('ÁGUA mar')).toEqual(['b1'])
        expect(await find('s a ebano')).toEqual(['b3'])
        expect(await find('arv')).toEqual(['b5'])
        expect(await find('agua zebra')).toEqual([])
    })

    it('the order: a keyword by code point, a text folded, blanks last ascending and first descending, ties by id', async () => {
        const by = async (...orderBy: DocSort[]) => ids(await DOCS.fetch(null, null, { orderBy }))
        // the sort subfield folds case and accents: 'agua de marco' < 'agua viva' < 'arvore' < 'ebano' < 'zebra'
        expect(await by(f('title').asc())).toEqual(['b1', 'b2', 'b5', 'b3', 'b4'])
        expect(await by(f('author').asc())).toEqual(['b1', 'b3', 'b2', 'b4', 'b5'])
        expect(await by(f('author').desc())).toEqual(['b5', 'b4', 'b2', 'b1', 'b3'])
        expect(await by(f('price').asc())).toEqual(['b4', 'b2', 'b1', 'b5', 'b3'])
        expect(await by(f('price').desc())).toEqual(['b3', 'b1', 'b5', 'b2', 'b4'])
        expect(await by(f('price').asc().nullsFirst())).toEqual(['b3', 'b4', 'b2', 'b1', 'b5'])
        expect(await by(f('published').desc())).toEqual(['b4', 'b5', 'b1', 'b3', 'b2'])
    })

    it('a keyword orders by code point: a code point past U+FFFF after U+E000–U+FFFF, though its units are below', async () => {
        const executor = oramaExecutor()
        const docs = bookDocs(executor)
        await docs.createIndex()
        const authors = ['\u{1F600}', '\uFFFF', 'z', '\u00E9', '\uE000', 'zz', '\u{1D538}', '']
        await docs.bulk(authors.map((author, i) => ({ insert: { id: `a${i}`, author } })))
        const ordered = await docs.fetch(null, null, { orderBy: [docs.field('author').asc()] })
        expect(ordered.map((b) => b.author)).toEqual([
            '',
            'z',
            'zz',
            '\u00E9',
            '\uE000',
            '\uFFFF',
            '\u{1D538}',
            '\u{1F600}'
        ])
    })

    it('a cursor walks every order step by step, ties and blanks included, and stops', async () => {
        for (const orderBy of [[f('year').asc()], [f('price').desc()], [f('author').asc()], [f('published').asc()]]) {
            const all = ids(await DOCS.fetch(null, null, { orderBy }))
            const walked: (string | undefined)[] = []
            let after: string | null = null
            do {
                const step = await DOCS.fetchAfter(null, null, { orderBy, limit: 2, after })
                walked.push(...ids(step.items))
                after = step.next
            } while (after !== null)
            expect(walked).toEqual(all)
        }
    })

    it('dates in their format, a date-time, and the values of a field for a semi-join', async () => {
        const after2000 = { range: { published: { gte: '2001-01-02', format: 'yyyy-MM-dd' } } }
        expect(ids(await DOCS.fetch(null, after2000, { orderBy: [f('id').asc()] }))).toEqual(['b1', 'b3', 'b5'])
        await DOCS.update({ id: 'b2', addedAt: new Date('2025-01-01T12:00:00Z') })
        const recent = { range: { added_at: { gt: '2024-12-31T00:00:00.000Z' } } }
        expect(ids(await DOCS.fetch(null, recent))).toEqual(['b2'])
        expect((await DOCS.values('author', null, { max: 10 })).map(String).sort((a, b) => a.localeCompare(b))).toEqual(
            ['Ana', 'Bia', 'Caio']
        )
        await expect(DOCS.values('author', null, { max: 2 })).rejects.toThrow(/more than 2/)
    })

    it('a stream reads every document over a point in time; a write meanwhile refuses the next step', async () => {
        const read: (string | undefined)[] = []
        for await (const b of DOCS.stream(null, null, { max: 10, batch: 2, orderBy: [f('id').asc()] })) read.push(b.id)
        expect(read).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
        const reading = DOCS.stream(null, null, { max: 10, batch: 2, orderBy: [f('id').asc()] })
        await reading.next()
        await DOCS.deleteById('b5')
        await reading.next()
        await expect(reading.next()).rejects.toThrow(ConcurrentUpdateException)
        // the order of the index is the _shard_doc of Elasticsearch, which Orama does not keep
        await expect(DOCS.stream(null, null, { max: 10, order: 'index' }).next()).rejects.toThrow(
            UnsupportedOperationException
        )
    })

    it('refused by name: a pattern, a range over text, a nested list read by criteria, a label from a document', async () => {
        await expect(DOCS.fetch(null, { wildcard: { 'title.keyword': { value: 'A*' } } })).rejects.toThrow(
            UnsupportedOperationException
        )
        await expect(DOCS.fetch(null, { range: { author: { gt: 'A' } } })).rejects.toThrow(
            /range over the keyword field author/
        )
        // a nested criterion is answered (nested.test.ts); the elements read by criteria or a slice (inner_hits) are not
        await expect(
            DOCS.fetch({ id: PV.str, notes: new ProjectionList({ text: PV.str }).withLimit(1) }, null)
        ).rejects.toThrow(/inner_hits/)
        // an aggregate is answered (aggregate.test.ts); a label read from a document is a top_hits of the _source
        expect(await DOCS.aggregate({ groupBy: { author: 'author' }, measures: { n: Measure.count() } })).toEqual([
            { author: 'Ana', n: 2 },
            { author: 'Bia', n: 1 },
            { author: 'Caio', n: 1 },
            { author: null, n: 1 }
        ])
        await expect(
            DOCS.distinctValues('author', null, { limit: 5, label: 'title', labelFrom: 'document' })
        ).rejects.toThrow(/top_hits that reads the _source/)
    })
})

describe('Orama: writing', () => {
    let executor: EsExecutor
    let DOCS: DocQuery<Book>
    beforeEach(async () => {
        executor = oramaExecutor({ maxDocuments: 6 })
        DOCS = bookDocs(executor, true)
        expect(await DOCS.createIndex()).toBe(true)
        expect(await DOCS.createIndex()).toBe(false)
        await DOCS.bulk(BOOKS.map((b) => ({ insert: b })))
    })

    it('insert, update of the changed fields, the versions, and the deletes', async () => {
        await expect(DOCS.insert({ id: 'b1' })).rejects.toThrow(ConstraintViolationException)
        const first = (await DOCS.fetchById('b1'))!
        const second = (await DOCS.fetchById('b1'))!
        expect(await DOCS.update({ ...second, price: 31, author: undefined }, second)).toBe(true)
        expect(await DOCS.fetchById('b1')).toMatchObject({ price: 31, title: 'Água de Março' })
        expect((await DOCS.fetchById('b1'))!.author).toBeUndefined()
        await expect(DOCS.update({ ...first, price: 99 }, first)).rejects.toThrow(ConcurrentUpdateException)
        expect(await DOCS.update({ id: 'none', price: 1 })).toBe(false)
        expect(await DOCS.deleteWhere(T.inValues(DOCS.field('year'), [2001]))).toBe(2)
        expect(await DOCS.fetchCount(null)).toBe(3)
        expect(await DOCS.verifyIndexMapping()).toEqual([])
    })

    it('every document written again is still found by its numbers (Orama loses them if removed and inserted)', async () => {
        const many = oramaExecutor()
        const docs = bookDocs(many)
        await docs.createIndex()
        const books = Array.from({ length: 120 }, (_, i) => ({ id: `n${i}`, year: 1900 + i, price: i }))
        await docs.bulk(books.map((b) => ({ save: b })))
        await docs.bulk(books.map((b) => ({ save: { ...b, title: 'again' } })))
        await docs.update({ id: 'n7', price: 700 })
        expect(await docs.fetchCount(T.inValues(docs.field('year'), [1902]))).toBe(1)
        expect(await docs.fetchCount({ range: { year: { gte: 1900, lte: 2019 } } })).toBe(120)
        expect((await docs.fetchById('n7'))!.price).toBe(700)
        expect(await docs.deleteById('n3')).toBe(true)
        expect(await docs.fetchCount({ range: { price: { gte: 0 } } })).toBe(119)
    })

    it('the documents of the index are capped; a bulk tells which failed', async () => {
        await DOCS.insert({ id: 'b6' })
        await expect(DOCS.insert({ id: 'b7' })).rejects.toThrow(InvalidRequestException)
        const error = await DOCS.bulk([{ save: { id: 'b1', title: 'again' } }, { insert: { id: 'b8' } }]).catch(
            (e: unknown) => e
        )
        expect(error).toBeInstanceOf(BulkWriteException)
        expect((error as BulkWriteException).items.map((i) => i.result ?? 'error')).toEqual(['updated', 'error'])
    })

    it('a parent-child join is refused when its index is created', async () => {
        // prettier-ignore
        const topics: DocQuery<{ id?: string }> = new DocMappingBuilder<{ id?: string; posts?: { id?: string }[] }>()
            .setIndex('forum').setJoin('relation', 'topic').setBeanFactory(() => ({})).setExecutor(() => executor)
            .setId('id').addStr('id').addChildList('posts', () => posts).build()
        // prettier-ignore
        const posts: DocQuery<{ id?: string }> = new DocMappingBuilder<{ id?: string; topic?: { id?: string } }>()
            .setIndex('forum').setJoin('relation', 'post').setBeanFactory(() => ({})).setExecutor(() => executor)
            .setId('id').addStr('id').addParent('topic', () => topics).build()
        await expect(topics.createIndex()).rejects.toThrow(/parent-child join/)
    })
})
