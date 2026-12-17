/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { describe, expect, it } from 'vitest'
import {
    ComparableCriterion,
    Group,
    InvalidRequestException,
    Measure,
    OfflineException,
    ProjectionValues,
    ResultTooLargeException,
    RowCap,
    TextCriterion,
    TooManyRequestsException
} from 'wdc-persistence-domain'

import { DocMappingBuilder } from './DocQuery.js'
import { DocElementBuilder } from './DocRelation.js'
import { EsCriterionTranslator as T } from './EsCriterionTranslator.js'
import {
    EsErrors,
    elasticExecutor,
    type EsExecutor,
    type EsSearchRequest,
    type EsSearchResponse
} from './EsExecutor.js'
import { schoolDocs } from './test-fixtures/esSchools.js'

// The shape of what the library sends, over an executor that records the requests. The meaning of the criteria
// against a real index is the catalog suite's (catalog.test.ts).

interface News {
    id?: string
    title?: string
    date?: string
    views?: number
    tags?: string[]
}

function recorder(hits: EsSearchResponse['hits']['hits'] = [], total = hits.length) {
    const sent: EsSearchRequest[] = []
    return {
        sent,
        executor: {
            search(request: EsSearchRequest): Promise<EsSearchResponse> {
                sent.push(request)
                return Promise.resolve({ hits: { total: { value: total, relation: 'eq' }, hits } })
            }
        }
    }
}

function newsDocs(executor = recorder().executor) {
    // prettier-ignore
    return new DocMappingBuilder<News>()
        .setIndex('news')
        .setDiscriminator('kind', 'news')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr ('id')
        .addStr ('title', 'title', { exact: 'title.keyword', words: 'title.words', sort: 'title.sort' })
        .addDate('date',  'date',  { format: 'yyyy-MM-dd HH:mm:ss' })
        .addI32 ('views', 'stats.views')
        .addStrList('tags', 'tags', { blank: 'absentOrEmpty' })
        .build()
}

const owner = {}
/** A text criterion of a field, with the requests `apply` makes. */
function text(apply: (c: TextCriterion<typeof owner>) => unknown) {
    const c = new TextCriterion<typeof owner>(owner, 'f')
    apply(c)
    return c
}
function number(apply: (c: ComparableCriterion<typeof owner, number>) => unknown) {
    const c = new ComparableCriterion<typeof owner, number>(owner, 'f')
    apply(c)
    return c
}

describe('DocQuery: the search of a fetch', () => {
    it('filters by the discriminator and the where clause, ties by the id, asks only the projected paths', () => {
        const docs = newsDocs()
        const request = docs.searchRequest(
            { title: 'x' },
            { term: { 'title.keyword': 'A' } },
            {
                orderBy: [docs.field('date').desc()],
                offset: 20,
                limit: 10
            }
        )
        expect(request).toEqual({
            index: 'news',
            query: { bool: { filter: [{ term: { kind: 'news' } }, { term: { 'title.keyword': 'A' } }] } },
            from: 20,
            size: 10,
            sort: [{ date: { order: 'desc', missing: 253402300799999 } }, { id: { order: 'asc', missing: '_last' } }],
            _source: ['id', 'title']
        })
    })

    it('without a limit asks one past the cap, so passing it is refused, not cut', async () => {
        const hits = Array.from({ length: RowCap.MAX_ROWS + 1 }, (_, i) => ({ _source: { id: String(i) } }))
        const { sent, executor } = recorder(hits)
        const docs = newsDocs(executor)
        await expect(docs.fetch(null, null)).rejects.toBeInstanceOf(InvalidRequestException)
        expect(sent[0]?.size).toBe(RowCap.MAX_ROWS + 1)
    })

    it('refuses a slice past the window before sending it', () => {
        const docs = newsDocs()
        expect(() => docs.searchRequest(null, null, { offset: 9995, limit: 10 })).toThrow(/fetchAfter/)
        expect(() => docs.searchRequest(null, null, { offset: -1, limit: 10 })).toThrow(InvalidRequestException)
    })

    it('reads the beans from _source: dotted paths, inner objects, the kinds', async () => {
        const { executor } = recorder([
            { _source: { id: 'n1', title: 'Hello', 'stats.views': '12', tags: 'one' } },
            { _source: { id: 'n2', date: '2024-01-10 12:00:00', stats: { views: 3.9 }, tags: ['a', 'b'] } }
        ])
        const beans = await newsDocs(executor).fetch(null, null, { limit: 10 })
        expect(beans).toEqual([
            { id: 'n1', title: 'Hello', views: 12, tags: ['one'] },
            { id: 'n2', date: '2024-01-10 12:00:00', views: 3, tags: ['a', 'b'] }
        ])
    })

    it('counts with size 0 and the exact total; fetchAndCount asks the total along', async () => {
        const { sent, executor } = recorder([], 42)
        const docs = newsDocs(executor)
        expect(await docs.fetchCount(null)).toBe(42)
        expect(sent[0]).toEqual({
            index: 'news',
            query: { bool: { filter: [{ term: { kind: 'news' } }] } },
            size: 0,
            track_total_hits: true
        })
        expect((await docs.fetchAndCount(null, null, { limit: 5 })).totalItems).toBe(42)
        expect(sent[1]?.track_total_hits).toBe(true)
    })
})

describe('DocQuery: the rest of a document', () => {
    interface Kept {
        key?: string
        meta?: unknown
        rest?: { [key: string]: unknown }
    }
    function kept(executor = recorder().executor) {
        // prettier-ignore
        return new DocMappingBuilder<Kept>()
            .setIndex('kept')
            .setDiscriminator('kind', 'kept')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('key')
            .addStr ('key')
            .addJson('meta', 'info.meta', { mapping: { type: 'nested', properties: { a: { type: 'keyword' } } } })
            .addRest('rest', { mapping: { properties: { more: { type: 'nested' } } } })
            .build()
    }

    it('reads the whole _source when asked, and the keys no field, list or kind holds', async () => {
        const { sent, executor } = recorder([
            { _source: { kind: 'kept', key: 'a', info: { meta: [], other: 1 }, x: 1, y: { z: [2] } } }
        ])
        const docs = kept(executor)
        expect(await docs.fetch(null, null)).toEqual([{ key: 'a', meta: [], rest: { x: 1, y: { z: [2] } } }])
        expect(sent[0]?._source).toBe(true)
        await docs.fetch({ key: 'k' }, null)
        expect(sent[1]?._source).toEqual(['key'])
    })

    it('writes the rest at the top of the document; a key the mapping declares is refused', async () => {
        const written: { [key: string]: unknown }[] = []
        const executor: EsExecutor = {
            ...recorder().executor,
            index(request) {
                written.push(request as never)
                return Promise.resolve({ result: 'created', version: { seqNo: 1, primaryTerm: 1 } })
            },
            update(request) {
                written.push(request as never)
                return Promise.resolve({ result: 'updated', version: { seqNo: 2, primaryTerm: 1 } })
            }
        }
        const docs = kept(executor)
        const mapping = docs.toIndexMapping().mappings['properties'] as { [key: string]: unknown }
        expect(mapping['more']).toEqual({ type: 'nested' })
        expect(mapping['info']).toEqual({
            properties: { meta: { type: 'nested', properties: { a: { type: 'keyword' } } } }
        })
        await docs.save({ key: 'a', rest: { x: 1, y: [2] } })
        expect(written[0]?.['document']).toEqual({ key: 'a', x: 1, y: [2], kind: 'kept' })
        for (const key of ['key', 'info', 'kind']) {
            await expect(docs.save({ key: 'a', rest: { [key]: 1 } })).rejects.toBeInstanceOf(InvalidRequestException)
        }
        await docs.update({ key: 'a', rest: { x: 2, y: [2] } }, { key: 'a', rest: { x: 1, y: [2], z: 3 } })
        expect(written.at(-1)?.['doc']).toEqual({ x: 2, z: null })
        expect(() =>
            new DocMappingBuilder<Kept>()
                .setIndex('kept')
                .setBeanFactory(() => ({}))
                .setId('key')
                .addStr('key')
                .addRest('rest', { mapping: { properties: { key: { type: 'keyword' } } } })
                .build()
                .toIndexMapping()
        ).toThrow(/declared by the mapping/)
    })
})

describe('DocQuery: the cursor', () => {
    it('sends search_after with the values of the last hit, and refuses a cursor of another order', async () => {
        const { sent, executor } = recorder([
            { _source: { id: 'a' }, sort: ['2024-01-02 00:00:00', 'a'] },
            { _source: { id: 'b' }, sort: ['2024-01-01 00:00:00', 'b'] }
        ])
        const docs = newsDocs(executor)
        const byDate = [docs.field('date').desc()]
        const first = await docs.fetchAfter(null, null, { orderBy: byDate, limit: 1 })
        expect(first.items).toEqual([{ id: 'a' }])
        expect(first.next).not.toBeNull()
        expect(sent[0]?.size).toBe(2)
        await docs.fetchAfter(null, null, { orderBy: byDate, limit: 1, after: first.next })
        expect(sent[1]?.search_after).toEqual(['2024-01-02 00:00:00', 'a'])
        await expect(
            docs.fetchAfter(null, null, { orderBy: [docs.field('title').asc()], limit: 1, after: first.next })
        ).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(docs.fetchAfter(null, null, { limit: 0 })).rejects.toBeInstanceOf(InvalidRequestException)
    })

    it('largeStep: a step up to the window in one search, and a full step of the window answers a next', async () => {
        const hits = (n: number) => Array.from({ length: n }, (_, i) => ({ _source: { id: `d${i}` }, sort: [`d${i}`] }))
        await expect(newsDocs().fetchAfter(null, null, { limit: 1001 })).rejects.toThrow(/1 to 1000 rows/)
        await expect(newsDocs().fetchAfter(null, null, { limit: 10_001, largeStep: true })).rejects.toThrow(
            /1 to 10000 rows/
        )
        const some = recorder(hits(5001))
        const five = await newsDocs(some.executor).fetchAfter(null, null, { limit: 5000, largeStep: true })
        expect(some.sent[0]?.size).toBe(5001)
        expect(five.items).toHaveLength(5000)
        expect(five.next).not.toBeNull()
        // the whole window: no room for the document past it, so a full step answers the cursor of its last hit
        const full = recorder(hits(10_000))
        const all = await newsDocs(full.executor).fetchAfter(null, null, { limit: 10_000, largeStep: true })
        expect(full.sent[0]?.size).toBe(10_000)
        expect(all.items).toHaveLength(10_000)
        expect(all.next).not.toBeNull()
        const short = await newsDocs(recorder(hits(9999)).executor).fetchAfter(null, null, {
            limit: 10_000,
            largeStep: true
        })
        expect(short.next).toBeNull()
    })

    it('fetchAfterAndCount asks the total along, in the same search', async () => {
        const { sent, executor } = recorder([{ _source: { id: 'a' }, sort: ['a'] }], 7)
        const slice = await newsDocs(executor).fetchAfterAndCount(null, null, { limit: 5 })
        expect(slice).toEqual({ items: [{ id: 'a' }], next: null, totalItems: 7 })
        expect(sent).toHaveLength(1)
        expect(sent[0]?.track_total_hits).toBe(true)
    })

    it('does not repeat the id when the order already reads it', () => {
        const docs = newsDocs()
        expect(docs.searchRequest(null, null, { orderBy: [docs.field('id').desc()], limit: 1 }).sort).toEqual([
            { id: { order: 'desc', missing: '_first' } }
        ])
    })
})

describe('DocSort: where the missing values go', () => {
    it('as PostgreSQL by default — last ascending, first descending — with values inside the kind', () => {
        const docs = newsDocs()
        expect(docs.field('views').asc().clause()).toEqual({ 'stats.views': { order: 'asc', missing: 2147483647 } })
        expect(docs.field('views').desc().clause()).toEqual({ 'stats.views': { order: 'desc', missing: 2147483647 } })
        expect(docs.field('views').asc().nullsFirst().clause()).toEqual({
            'stats.views': { order: 'asc', missing: -2147483648 }
        })
        expect(docs.field('title').asc().clause()).toEqual({ 'title.sort': { order: 'asc', missing: '_last' } })
        expect(docs.field('title').desc().clause()).toEqual({ 'title.sort': { order: 'desc', missing: '_first' } })
    })
})

describe('EsCriterionTranslator', () => {
    const docs = newsDocs()
    const title = docs.field('title')
    const tags = docs.field('tags')

    it('EQ and IS NULL: a blank that counts the empty text', () => {
        expect(
            T.translate(
                tags,
                text((c) => c.isNull())
            )
        ).toEqual({
            bool: {
                should: [{ bool: { must_not: [{ exists: { field: 'tags' } }] } }, { term: { tags: '' } }],
                minimum_should_match: 1
            }
        })
        expect(
            T.translate(
                title,
                text((c) => c.eq('A'))
            )
        ).toEqual({ term: { 'title.keyword': 'A' } })
    })

    it('NE leaves out the blank ones; IN with a null takes them; an empty IN matches none', () => {
        expect(
            T.translate(
                title,
                text((c) => c.ne('A'))
            )
        ).toEqual({
            bool: { filter: [{ exists: { field: 'title.keyword' } }], must_not: [{ term: { 'title.keyword': 'A' } }] }
        })
        expect(
            T.translate(
                title,
                text((c) => c.restore('IN', ['A', null]))
            )
        ).toEqual({
            bool: {
                should: [
                    { term: { 'title.keyword': 'A' } },
                    { bool: { must_not: [{ exists: { field: 'title.keyword' } }] } }
                ],
                minimum_should_match: 1
            }
        })
        expect(
            T.translate(
                title,
                text((c) => c.in([]))
            )
        ).toEqual({ match_none: {} })
    })

    it('ranges carry the date format; patterns become wildcards; words go to their subfield', () => {
        const date = docs.field('date')
        expect(
            T.translate(
                date,
                text((c) => c.ge('2024-01-01 00:00:00'))
            )
        ).toEqual({
            range: { date: { gte: '2024-01-01 00:00:00', format: 'yyyy-MM-dd HH:mm:ss' } }
        })
        expect(
            T.translate(
                title,
                text((c) => c.ilike('a\\_b%'))
            )
        ).toEqual({
            wildcard: { 'title.keyword': { value: 'a_b*', case_insensitive: true } }
        })
        expect(
            T.translate(
                title,
                text((c) => c.like('*?'))
            )
        ).toEqual({
            wildcard: { 'title.keyword': { value: '\\*\\?' } }
        })
        expect(
            T.translate(
                title,
                text((c) => c.matchingWords('Farmácia São-Paulo'))
            )
        ).toEqual({
            match: { 'title.words': { query: 'farmacia sao paulo', operator: 'and' } }
        })
    })

    it('refuses what the field cannot answer', () => {
        expect(() =>
            T.translate(
                tags,
                text((c) => c.matchingWords('x'))
            )
        ).toThrow(InvalidRequestException)
        expect(() =>
            T.translate(
                title,
                text((c) => c.like('a\\'))
            )
        ).toThrow(InvalidRequestException)
    })

    it('joins: AND by default, OR when disjunctive; no condition is null', () => {
        const views = docs.field('views')
        expect(
            T.translate(
                views,
                number((c) => {
                    c.ge(1)
                    c.le(9)
                })
            )
        ).toEqual({
            bool: { filter: [{ range: { 'stats.views': { gte: 1 } } }, { range: { 'stats.views': { lte: 9 } } }] }
        })
        expect(
            T.translate(
                views,
                number((c) => {
                    c.or().eq(1)
                    c.eq(2)
                })
            )
        ).toEqual({
            bool: {
                should: [{ term: { 'stats.views': 1 } }, { term: { 'stats.views': 2 } }],
                minimum_should_match: 1
            }
        })
        expect(
            T.translate(
                views,
                number(() => null)
            )
        ).toBeNull()
        expect(T.and([null, undefined])).toBeNull()
        expect(T.or([{ term: { a: 1 } }, null])).toBeNull()
    })

    it('mixed: the required ones filter, one alternative at least, the excluded ones as must_not', () => {
        expect(
            T.translate(
                title,
                text((c) => {
                    c.containing('x')
                    c.either().eq('a')
                    c.either().eq('b')
                    c.not().startingWith('z')
                })
            )
        ).toEqual({
            bool: {
                filter: [{ wildcard: { 'title.keyword': { value: '*x*', case_insensitive: true } } }],
                should: [{ term: { 'title.keyword': 'a' } }, { term: { 'title.keyword': 'b' } }],
                minimum_should_match: 1,
                must_not: [{ wildcard: { 'title.keyword': { value: 'z*', case_insensitive: true } } }]
            }
        })
        expect(
            T.translate(
                title,
                text((c) => c.not().containing('fever'))
            )
        ).toEqual({
            bool: { must_not: [{ wildcard: { 'title.keyword': { value: '*fever*', case_insensitive: true } } }] }
        })
    })

    it('a folded pattern: on the folded subfield, the pattern folded — a prefix, or a wildcard', () => {
        expect(
            T.translate(
                title,
                text((c) => c.startingWithFolded('São'))
            )
        ).toEqual({ prefix: { 'title.sort': { value: 'sao' } } })
        expect(
            T.translate(
                title,
                text((c) => c.containingFolded('SÃO*'))
            )
        ).toEqual({ wildcard: { 'title.sort': { value: '*sao\\**' } } })
    })

    it('a folded pattern without a folded subfield: a regexp of the forms of each letter', () => {
        const query = T.translate(
            tags,
            text((c) => c.startingWithFolded('São Paulo'))
        ) as { regexp: { tags: { value: string } } }
        const value = query.regexp.tags.value
        expect(value).toMatch(/^\[Ss[^\]]*\]\[Aa[^\]]*\]/)
        expect(value.endsWith('.*')).toBe(true)
        // the same pattern in JavaScript: a Lucene escape of a character that is not syntax is the character itself
        const js = new RegExp(
            '^' + value.replace(/\\(.)/gu, (_, c: string) => (/[\^$\\.*+?()[\]{}|/]/.test(c) ? '\\' + c : c)) + '$',
            'u'
        )
        for (const yes of ['SÃO PAULO', 'são paulo e região', 'Sao Paulo', 'SÃO PÄULO'])
            expect(js.test(yes), yes).toBe(true)
        for (const no of ['SÃO PAULA', 'Santo André', 'XSÃO PAULO']) expect(js.test(no), no).toBe(false)
    })

    it('a folded pattern past the length of a regexp: the forms of the text, case-insensitive, one of them', () => {
        const long = 'são '.repeat(30)
        const query = T.translate(
            tags,
            text((c) => c.containingFolded(long))
        ) as { bool: { should: { wildcard: { tags: { value: string; case_insensitive: boolean } } }[] } }
        expect(query.bool.should.map((w) => w.wildcard.tags.value)).toEqual([
            `*${long}*`,
            `*${long.toUpperCase()}*`,
            `*${long.replaceAll('ã', 'a')}*`,
            `*${long.replaceAll('ã', 'a').toUpperCase()}*`
        ])
        expect(query.bool.should.every((w) => w.wildcard.tags.case_insensitive)).toBe(true)
    })
})

describe('toIndexMapping', () => {
    it('declares the fields, their subfields and the analysis of the words and the sort', () => {
        const { settings, mappings } = newsDocs().toIndexMapping()
        expect(mappings).toEqual({
            properties: {
                kind: { type: 'keyword' },
                id: { type: 'keyword' },
                title: {
                    type: 'text',
                    fields: {
                        keyword: { type: 'keyword' },
                        words: { type: 'text', analyzer: 'wdc_words_index', search_analyzer: 'wdc_words_search' },
                        sort: { type: 'keyword', normalizer: 'wdc_sort' }
                    }
                },
                date: { type: 'date', format: 'yyyy-MM-dd HH:mm:ss' },
                stats: { properties: { views: { type: 'integer' } } },
                tags: { type: 'keyword' }
            }
        })
        expect(Object.keys((settings as { analysis: object }).analysis)).toEqual([
            'tokenizer',
            'filter',
            'analyzer',
            'normalizer'
        ])
    })
})

describe('the executor over the client', () => {
    it('resolves the index and sends the request cache', async () => {
        const calls: unknown[] = []
        const client = {
            search(request: never) {
                calls.push(request)
                return Promise.resolve({ hits: { hits: [] } })
            }
        }
        await elasticExecutor(client, { resolveIndex: (k) => `${k}-v3`, requestCache: true }).search({ index: 'news' })
        expect(calls).toEqual([{ index: 'news-v3', request_cache: true }])
    })

    it('shows each search as it is sent', async () => {
        const client = { search: () => Promise.resolve({ hits: { hits: [] } }) }
        const seen: object[] = []
        const executor = elasticExecutor(client, { resolveIndex: (k) => `${k}-v3`, onSearch: (r) => seen.push(r) })
        await executor.search({ index: 'news', size: 0, aggs: { n: { missing: { field: 'x' } } } })
        expect(seen).toEqual([{ index: 'news-v3', size: 0, aggs: { n: { missing: { field: 'x' } } } }])
    })

    it("turns the client's errors into the domain's exceptions", () => {
        const error = (statusCode: number, reason: string, headers = {}) => ({
            name: 'ResponseError',
            meta: { statusCode, headers, body: { error: { type: 'x', reason, root_cause: [{ reason }] } } }
        })
        expect(EsErrors.translate({ name: 'ConnectionError' })).toBeInstanceOf(OfflineException)
        const busy = EsErrors.translate(error(429, 'rejected', { 'retry-after': '3' }))
        expect(busy).toBeInstanceOf(TooManyRequestsException)
        expect(EsErrors.translate(error(400, 'Result window is too large, from + size must be…'))).toBeInstanceOf(
            ResultTooLargeException
        )
        const bad = EsErrors.translate(error(400, 'failed to parse date field'))
        expect(bad).toBeInstanceOf(InvalidRequestException)
        expect((bad as Error).message).toContain('failed to parse date field')
        const other = error(500, 'boom')
        expect(EsErrors.translate(other)).toBe(other)
    })
})

describe('relations: the shape of the request', () => {
    const PV = ProjectionValues.INSTANCE
    const docs = () => {
        const rec = recorder()
        return { rec, ...schoolDocs('schools', 'subjects', rec.executor) }
    }

    it('the criterion of a nested list names its fields by the full path', () => {
        const { SCHOOLS } = docs()
        const rooms = SCHOOLS.nested('rooms')
        expect(rooms.field('code').exact).toBe('rooms.code')
        expect(rooms.where({ term: { [rooms.field('floor').exact]: 1 } })).toEqual({
            nested: { path: 'rooms', query: { term: { 'rooms.floor': 1 } } }
        })
        expect(rooms.where(null)).toBeNull()
    })

    it('the order by a field of a nested list: its elements filtered, a mode, the missing placed or given', async () => {
        const { SCHOOLS, rec } = docs()
        const rooms = SCHOOLS.nested('rooms')
        const floor2 = { term: { 'rooms.floor': 2 } }
        expect(rooms.asc('seats', { where: floor2 }).clause()).toEqual({
            'rooms.seats': {
                order: 'asc',
                mode: 'min',
                nested: { path: 'rooms', filter: floor2 },
                missing: 2147483647
            }
        })
        // descending: the greatest by default, a school with no room first, unless nullsLast
        expect(rooms.desc('seats').clause()).toEqual({
            'rooms.seats': { order: 'desc', mode: 'max', nested: { path: 'rooms' }, missing: 2147483647 }
        })
        expect(rooms.desc('seats').nullsLast().clause()['rooms.seats']!.missing).toBe(-2147483648)
        // a sum, a school with no room on the floor counted as 0
        expect(rooms.desc('seats', { where: floor2, mode: 'sum', missing: 0 }).clause()).toEqual({
            'rooms.seats': { order: 'desc', mode: 'sum', nested: { path: 'rooms', filter: floor2 }, missing: 0 }
        })
        expect(rooms.asc('code').clause()).toEqual({
            'rooms.code': { order: 'asc', mode: 'min', nested: { path: 'rooms' }, missing: '_last' }
        })
        // the id after it, and the cursor over both values
        await SCHOOLS.fetchAfter({ id: PV.str }, null, { orderBy: [rooms.desc('seats', { mode: 'sum' })], limit: 2 })
        expect(rec.sent[0]!.sort).toEqual([
            { 'rooms.seats': { order: 'desc', mode: 'sum', nested: { path: 'rooms' }, missing: 2147483647 } },
            { id: { order: 'asc', missing: '_last' } }
        ])
        expect(() => rooms.asc('code', { mode: 'sum' })).toThrow(InvalidRequestException)
        expect(() => rooms.asc('seats', { missing: 'none' })).toThrow(InvalidRequestException)
        expect(() => rooms.asc('code', { missing: 0 })).toThrow(InvalidRequestException)
        expect(() => rooms.asc('seats', { mode: 'median' as never })).toThrow(InvalidRequestException)
    })

    it('has_child and has_parent restrict the other side by its kind, and count the children', () => {
        const { SCHOOLS, TEACHERS } = docs()
        expect(SCHOOLS.children('teachers').where(null, { min: 3 })).toEqual({
            has_child: {
                type: 'teacher',
                query: { bool: { filter: [{ term: { kind: 'teacher' } }] } },
                min_children: 3
            }
        })
        expect(TEACHERS.parent('school').where({ term: { city: 'north' } })).toEqual({
            has_parent: {
                parent_type: 'school',
                query: {
                    bool: {
                        filter: [{ bool: { filter: [{ term: { kind: 'school' } }] } }, { term: { city: 'north' } }]
                    }
                }
            }
        })
    })

    it('a projected relation is an optional clause; a filtered parent is a filter', () => {
        const { TEACHERS } = docs()
        const optional = TEACHERS.searchRequest({ id: PV.str, school: { name: PV.str } }, null, { limit: 5 })
        const bool = (
            optional.query as { bool: { filter: unknown[]; should: unknown[]; minimum_should_match: number } }
        ).bool
        expect(bool.minimum_should_match).toBe(0)
        expect(bool.should).toHaveLength(1)
        expect(bool.filter).toEqual([{ term: { kind: 'teacher' } }])
        const filtered = TEACHERS.searchRequest(
            { id: PV.str, school: PV.filtered({ name: PV.str }, { city: 'north' }) },
            null,
            { limit: 5 }
        )
        const fbool = (filtered.query as { bool: { filter: unknown[]; should?: unknown[] } }).bool
        expect(fbool.should).toBeUndefined()
        expect(JSON.stringify(fbool.filter[1])).toContain('"inner_hits"')
        // the reference adds its local field to _source, not the other index's fields
        const ref = TEACHERS.searchRequest({ id: PV.str, subject: { title: PV.str } }, null, { limit: 5 })
        expect(ref._source).toEqual(['id', 'subject_code'])
    })

    it('a reference refuses criteria; a relation of a relation is refused', () => {
        const { TEACHERS, SCHOOLS } = docs()
        expect(() =>
            TEACHERS.searchRequest({ id: PV.str, subject: PV.filtered({ title: PV.str }, {}) }, null, { limit: 5 })
        ).toThrow(InvalidRequestException)
        expect(() =>
            SCHOOLS.searchRequest({ id: PV.str, teachers: [{ id: PV.str, school: { id: PV.str } }] }, null, {
                limit: 5
            })
        ).toThrow(InvalidRequestException)
    })

    it('the index of the join: the parent declares the children, the nested list, and the relations', () => {
        const { SCHOOLS, TEACHERS } = docs()
        const mapping = SCHOOLS.toIndexMapping().mappings as { properties: { [k: string]: { [k: string]: unknown } } }
        expect(mapping.properties['kind']).toEqual({ type: 'join', relations: { school: ['teacher'] } })
        expect(mapping.properties['rooms']!['type']).toBe('nested')
        expect(mapping.properties['years']).toEqual({ type: 'integer' })
        expect(TEACHERS.toIndexMapping()).toEqual(SCHOOLS.toIndexMapping())
    })

    it('the values of a semi-join: a terms aggregation, one bucket past the cap', async () => {
        const { SUBJECTS, rec } = docs()
        await SUBJECTS.values('code', null, { max: 10 })
        expect(rec.sent[0]).toMatchObject({ size: 0, aggs: { values: { terms: { field: 'code', size: 11 } } } })
        expect(() => SUBJECTS.values('code', null, { max: 0 })).toThrow(InvalidRequestException)
        expect(T.inValues(SUBJECTS.field('code'), [])).toEqual({ match_none: {} })
    })
})

/** An index of `size` news over a point in time: it serves the steps in id order and records the points. */
function pointInTime(size: number) {
    const sent: EsSearchRequest[] = []
    const opened: string[] = []
    const closed: string[] = []
    const docs = Array.from({ length: size }, (_, i) => ({ id: `n${String(i).padStart(3, '0')}` }))
    let points = 0
    const executor: EsExecutor = {
        search(request) {
            sent.push(request)
            const after = request.search_after?.[0] as string | undefined
            const rest = docs.filter((d) => after === undefined || d.id > after)
            const hits = rest.slice(0, request.size).map((d) => ({ _source: d, sort: [d.id] }))
            // the server may hand a new id for the point with each step
            return Promise.resolve({
                pit_id: `${request.pit!.id}+`,
                hits: { total: { value: size, relation: 'eq' }, hits }
            })
        },
        openPointInTime(index) {
            const id = `pit-${index}-${++points}`
            opened.push(id)
            return Promise.resolve(id)
        },
        closePointInTime(id) {
            closed.push(id)
            return Promise.resolve()
        }
    }
    return { sent, opened, closed, executor }
}

async function ids(items: AsyncIterable<News>): Promise<(string | undefined)[]> {
    const out: (string | undefined)[] = []
    for await (const item of items) out.push(item.id)
    return out
}

describe('stream over a point in time', () => {
    const PV = ProjectionValues.INSTANCE
    const prj: News = { id: PV.str }

    it('every step reads from the point, after the last hit; the total comes with the first; the point is closed', async () => {
        const pit = pointInTime(5)
        const docs = newsDocs(pit.executor)
        expect(await ids(docs.stream(prj, null, { max: 5, batch: 2 }))).toEqual([
            'n000',
            'n001',
            'n002',
            'n003',
            'n004'
        ])
        expect(pit.sent.map((r) => [r.size, r.search_after?.[0], r.track_total_hits, r.pit?.id])).toEqual([
            [2, undefined, true, 'pit-news-1'],
            [2, 'n001', undefined, 'pit-news-1+'],
            [2, 'n003', undefined, 'pit-news-1++']
        ])
        expect(pit.sent[0]!.pit!.keep_alive).toBe('1m')
        expect(pit.closed).toEqual(['pit-news-1+++'])
    })

    it('max: more documents than it refuse before any; first: only the first, with no total', async () => {
        const pit = pointInTime(5)
        const docs = newsDocs(pit.executor)
        await expect(ids(docs.stream(prj, null, { max: 4 }))).rejects.toBeInstanceOf(ResultTooLargeException)
        expect(pit.closed).toHaveLength(1)
        pit.sent.length = 0
        expect(await ids(docs.stream(prj, null, { first: 3, batch: 2 }))).toEqual(['n000', 'n001', 'n002'])
        expect(pit.sent.map((r) => [r.size, r.track_total_hits])).toEqual([
            [2, undefined],
            [1, undefined]
        ])
        expect(pit.closed).toHaveLength(2)
    })

    it('a batch up to the cap of a batch, within the window; leaving the loop early closes the point', async () => {
        const pit = pointInTime(20)
        const docs = newsDocs(pit.executor)
        const read: (string | undefined)[] = []
        for await (const n of docs.stream(prj, null, { max: 20, batch: RowCap.MAX_BATCH })) {
            read.push(n.id)
            if (read.length === 2) break
        }
        expect(read).toEqual(['n000', 'n001'])
        expect(pit.closed).toHaveLength(1)
        expect(pit.sent[0]!.size).toBe(21)
        await expect(ids(docs.stream(prj, null, { max: 5, batch: RowCap.MAX_BATCH + 1 }))).rejects.toBeInstanceOf(
            InvalidRequestException
        )
        expect(await ids(docs.stream(prj, null, { max: 20 }))).toHaveLength(20)
        const plain = newsDocs(recorder().executor)
        await expect(ids(plain.stream(prj, null, { max: 5 }))).rejects.toThrow(/point in time/)
    })

    it("order 'index': _shard_doc over the point, no field of the document, no _source for the _id alone", async () => {
        const sent: EsSearchRequest[] = []
        const closed: string[] = []
        const all = Array.from({ length: 5 }, (_, i) => ({ _id: `q${i}`, _source: {}, sort: [i] }))
        const executor: EsExecutor = {
            search(request) {
                sent.push(request)
                const after = (request.search_after?.[0] as number | undefined) ?? -1
                const hits = all.filter((h) => h.sort[0]! > after).slice(0, request.size)
                return Promise.resolve({ hits: { total: { value: all.length, relation: 'eq' }, hits } })
            },
            openPointInTime: () => Promise.resolve('P'),
            closePointInTime(id) {
                closed.push(id)
                return Promise.resolve()
            }
        }
        // prettier-ignore
        const quotes = new DocMappingBuilder<{ key?: string; text?: string }>()
            .setIndex('quotes')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('key')
            .addStr('key',  '_id')
            .addStr('text', 'text')
            .build()
        const keys: (string | undefined)[] = []
        for await (const q of quotes.stream({ key: PV.str }, null, { order: 'index', first: 4, batch: 2 })) {
            keys.push(q.key)
        }
        expect(keys).toEqual(['q0', 'q1', 'q2', 'q3'])
        expect(sent.map((r) => [r.size, r.search_after?.[0]])).toEqual([
            [2, undefined],
            [2, 1]
        ])
        expect(sent[0]!.sort).toEqual([{ _shard_doc: { order: 'asc' } }])
        expect(sent[0]!._source).toBe(false)
        expect(closed).toEqual(['P'])
        sent.length = 0
        for await (const _ of quotes.stream({ key: PV.str, text: PV.str }, null, { order: 'index', max: 5 })) break
        expect(sent[0]!._source).toEqual(['text'])
        expect(closed).toHaveLength(2)
        // without it, the _id alone gives no order; with it, no orderBy
        const drain = async (items: AsyncIterable<unknown>) => {
            for await (const _ of items);
        }
        await expect(drain(quotes.stream(null, null, { max: 5 }))).rejects.toThrow(/only the _id/)
        await expect(drain(quotes.stream(null, null, { order: 'index', orderBy: [], max: 5 }))).rejects.toThrow(
            /no orderBy/
        )
    })

    it('the executor over the client: a search over a point names no index and is not cached', async () => {
        const calls: { [k: string]: unknown }[] = []
        const client = {
            search(request: never) {
                calls.push({ search: request })
                return Promise.resolve({ hits: { hits: [] } })
            },
            openPointInTime(request: never) {
                calls.push({ open: request })
                return Promise.resolve({ id: 'P' })
            },
            closePointInTime(request: never) {
                calls.push({ close: request })
                return Promise.resolve({})
            }
        }
        const executor = elasticExecutor(client, { resolveIndex: (k) => `${k}-v2`, requestCache: true })
        expect(await executor.openPointInTime!('news', '30s')).toBe('P')
        await executor.search({ index: 'news', pit: { id: 'P', keep_alive: '30s' }, size: 1 })
        await executor.closePointInTime!('P')
        expect(calls).toEqual([
            { open: { index: 'news-v2', keep_alive: '30s' } },
            { search: { pit: { id: 'P', keep_alive: '30s' }, size: 1 } },
            { close: { id: 'P' } }
        ])
    })
})

describe('aggregate: the requests', () => {
    /** Serves a composite aggregation of `keys` in pages, and records the requests. */
    function composite(keys: readonly { [name: string]: unknown }[]) {
        const sent: EsSearchRequest[] = []
        const executor: EsExecutor = {
            search(request) {
                sent.push(request)
                // no condition of a reading: the composite aggregation, or the measures, at the top of the search
                const groups = (
                    request.aggs as { groups?: { composite: { size: number; after?: object } } } | undefined
                )?.groups
                if (groups === undefined) {
                    return Promise.resolve({ hits: { hits: [], total: { value: 4, relation: 'eq' } } })
                }
                const { size, after } = groups.composite
                const from =
                    after === undefined ? 0 : keys.findIndex((k) => JSON.stringify(k) === JSON.stringify(after)) + 1
                const page = keys.slice(from, from + size)
                const buckets = page.map((key) => ({ key, doc_count: 1, s0: { count: 1, sum: 2 } }))
                return Promise.resolve({
                    hits: { hits: [] },
                    aggregations: { groups: { buckets, ...(page.length > 0 ? { after_key: page.at(-1) } : {}) } }
                })
            }
        }
        return { sent, executor }
    }

    it('a sum is a stats; a filtered measure goes inside a filter; the keys missing too', async () => {
        const { sent, executor } = composite([{ g0: 'a' }, { g0: null }])
        const docs = newsDocs(executor)
        const rows = await docs.aggregate({
            groupBy: { title: 'title' },
            measures: {
                views: Measure.sum('views'),
                hot: Measure.filtered(Measure.count(), { range: { views: { gte: 10 } } })
            }
        })
        expect(sent[0]!.aggs).toEqual({
            groups: {
                composite: {
                    size: 10000,
                    sources: [{ g0: { terms: { field: 'title.keyword', missing_bucket: true } } }]
                },
                aggs: {
                    s0: { stats: { field: 'stats.views' } },
                    f1: { filter: { range: { views: { gte: 10 } } }, aggs: {} }
                }
            }
        })
        expect(sent[0]!.query).toEqual({ bool: { filter: [{ term: { kind: 'news' } }] } })
        expect(rows).toEqual([
            { title: 'a', views: 2, hot: 0 },
            { title: null, views: 2, hot: 0 }
        ])
    })

    it('the pages follow the after key to the end; a date groups by a histogram, in its format', async () => {
        const keys = Array.from({ length: 5 }, (_, i) => ({ g0: `2024-0${i + 1}-01 00:00:00`, g1: 'a' }))
        const { sent, executor } = composite(keys)
        // a field without a bound on its groups: the composite aggregation, the month a source of it
        const rows = await newsDocs(executor).aggregate(
            { groupBy: { month: Group.month('date'), title: 'title' }, measures: { n: Measure.count() } },
            { pageSize: 2 }
        )
        expect(rows.map((r) => r.month)).toEqual(keys.map((k) => k.g0))
        expect(sent).toHaveLength(3)
        const source = (sent[0]!.aggs as { groups: { composite: { sources: object[] } } }).groups.composite.sources[0]
        expect(source).toEqual({
            g0: {
                date_histogram: {
                    field: 'date',
                    calendar_interval: 'month',
                    format: 'yyyy-MM-dd HH:mm:ss',
                    missing_bucket: true
                }
            }
        })
    })

    /** Answers each search with the next of `answers` (its aggregations; `total`, its hits'), recording it. */
    function answering(...answers: object[]) {
        const sent: EsSearchRequest[] = []
        const executor: EsExecutor = {
            search(request) {
                sent.push(request)
                const { total, ...aggregations } = (answers[sent.length - 1] ?? {}) as { total?: number }
                return Promise.resolve({
                    hits: { hits: [], total: { value: total ?? 9, relation: 'eq' } },
                    aggregations
                })
            }
        }
        return { sent, executor, docs: newsDocs(executor) }
    }

    it('a period of a date: a date_histogram and a missing beside it, the measures in each, no composite', async () => {
        const { sent, docs } = answering({
            g0: {
                buckets: [
                    {
                        key: 1704067200000,
                        key_as_string: '2024-01-01 00:00:00',
                        doc_count: 3,
                        s0: { count: 2, sum: 5 }
                    },
                    { key: 1706745600000, key_as_string: '2024-02-01 00:00:00', doc_count: 1, s0: { count: 0, sum: 0 } }
                ]
            },
            m0: { doc_count: 2, s0: { count: 1, sum: 4 } }
        })
        const rows = await docs.aggregate({
            groupBy: { month: Group.month('date') },
            measures: { views: Measure.sum('views') },
            orderBy: [{ by: 'views', desc: true }]
        })
        expect(sent).toHaveLength(1)
        expect(sent[0]!.aggs).toEqual({
            g0: {
                date_histogram: {
                    field: 'date',
                    calendar_interval: 'month',
                    format: 'yyyy-MM-dd HH:mm:ss',
                    min_doc_count: 1
                },
                aggs: { s0: { stats: { field: 'stats.views' } } }
            },
            m0: { missing: { field: 'date' }, aggs: { s0: { stats: { field: 'stats.views' } } } }
        })
        // ordered here, as SQL: a descending order puts the null first
        expect(rows).toEqual([
            { month: '2024-02-01 00:00:00', views: null },
            { month: '2024-01-01 00:00:00', views: 5 },
            { month: null, views: 4 }
        ])
    })

    it('more buckets than the server holds (a period over many years): the composite reads them', async () => {
        const sent: EsSearchRequest[] = []
        const executor: EsExecutor = {
            search(request) {
                sent.push(request)
                if (sent.length === 1) {
                    // as EsErrors.translate gives Elasticsearch's 400 too_many_buckets_exception
                    return Promise.reject(
                        new InvalidRequestException(
                            'Trying to create too many buckets. Must be less than or equal to: [65536]'
                        )
                    )
                }
                return Promise.resolve({
                    hits: { hits: [] },
                    aggregations: { groups: { buckets: [{ key: { g0: '2024-01-01 00:00:00' }, doc_count: 1 }] } }
                })
            }
        }
        const rows = await newsDocs(executor).aggregate({
            groupBy: { day: Group.day('date') },
            measures: { n: Measure.count() }
        })
        expect(rows).toEqual([{ day: '2024-01-01 00:00:00', n: 1 }])
        expect(JSON.stringify(sent[1]!.aggs)).toContain('"composite"')
        await expect(
            newsDocs({ search: () => Promise.reject(new InvalidRequestException('no such field')) }).aggregate({
                groupBy: { day: Group.day('date') }
            })
        ).rejects.toThrow('no such field')
    })

    it('bounded fields: terms nested key by key; past the bound, the composite reads them', async () => {
        const { sent, docs } = answering({
            g0: {
                sum_other_doc_count: 0,
                buckets: [
                    {
                        key: 'a',
                        doc_count: 2,
                        g1: { sum_other_doc_count: 0, buckets: [{ key: 1, doc_count: 2 }] },
                        m1: {}
                    }
                ]
            },
            m0: { doc_count: 1, g1: { sum_other_doc_count: 0, buckets: [] }, m1: { doc_count: 1 } }
        })
        const rows = await docs.aggregate(
            { groupBy: { title: 'title', views: 'views' }, measures: { n: Measure.count() } },
            { groupsPerKey: { title: 5, views: 3 } }
        )
        expect(sent).toHaveLength(1)
        const terms = (field: string, size: number) => ({ terms: { field, size, shard_size: size } })
        expect(sent[0]!.aggs).toEqual({
            g0: {
                ...terms('title.keyword', 5),
                aggs: { g1: terms('stats.views', 3), m1: { missing: { field: 'stats.views' } } }
            },
            m0: {
                missing: { field: 'title.keyword' },
                aggs: { g1: terms('stats.views', 3), m1: { missing: { field: 'stats.views' } } }
            }
        })
        expect(rows).toEqual([
            { title: 'a', views: 1, n: 2 },
            { title: null, views: null, n: 1 }
        ])

        // more groups than the bound: read again by the composite aggregation, the same answer as without a bound
        const over = answering({ g0: { sum_other_doc_count: 4, buckets: [] } }, { groups: { buckets: [] } })
        expect(
            await over.docs.aggregate(
                { groupBy: { title: 'title' }, measures: { n: Measure.count() } },
                { groupsPerKey: 1 }
            )
        ).toEqual([])
        expect(over.sent).toHaveLength(2)
        expect(JSON.stringify(over.sent[1]!.aggs)).toContain('"composite"')
        await expect(docs.aggregate({ groupBy: { title: 'title' } }, { groupsPerKey: 0 })).rejects.toBeInstanceOf(
            InvalidRequestException
        )
    })

    it('fields in every document: the body written by hand — a sum, no missing, no filter', async () => {
        /** The news, with the date and the views in every document. */
        const required = (executor: EsExecutor) =>
            // prettier-ignore
            new DocMappingBuilder<News>()
                .setIndex('news')
                .setBeanFactory(() => ({}))
                .setExecutor(() => executor)
                .setId('id')
                .addStr ('id')
                .addDate('date',  'date',        { format: 'yyyy-MM-dd', required: true })
                .addI32 ('views', 'stats.views', { required: true })
                .build()

        const byMonth = answering({
            g0: {
                buckets: [
                    { key: 1, key_as_string: '2024-01-01', doc_count: 3, s0: { value: 5 } },
                    { key: 2, key_as_string: '2024-02-01', doc_count: 1, s0: { value: 0 } }
                ]
            }
        })
        const months = await required(byMonth.executor).aggregate({
            groupBy: { month: Group.month('date') },
            measures: { views: Measure.sum('views') }
        })
        const histogram = { field: 'date', calendar_interval: 'month', format: 'yyyy-MM-dd', min_doc_count: 1 }
        expect(byMonth.sent[0]).toEqual({
            index: 'news',
            query: { match_all: {} },
            size: 0,
            aggs: { g0: { date_histogram: histogram, aggs: { s0: { sum: { field: 'stats.views' } } } } }
        })
        expect(months).toEqual([
            { month: '2024-01-01', views: 5 },
            { month: '2024-02-01', views: 0 }
        ])

        // no group: the sum alone, its null when no document is selected; a count reads the hits counted exactly
        const none = answering({ total: 0, s0: { value: 0 } }, { total: 7, s1: { value: 12 } })
        const docs = required(none.executor)
        expect(await docs.aggregate({ measures: { views: Measure.sum('views') } })).toEqual([{ views: null }])
        expect(none.sent[0]).toEqual({
            index: 'news',
            query: { match_all: {} },
            size: 0,
            aggs: { s0: { sum: { field: 'stats.views' } } }
        })
        expect(await docs.aggregate({ measures: { n: Measure.count(), views: Measure.sum('views') } })).toEqual([
            { n: 7, views: 12 }
        ])
        expect(none.sent[1]!.track_total_hits).toBe(true)
    })

    it('measures filtered by the same condition share one filter; a filtered count is its documents', async () => {
        const hot = { range: { views: { gte: 10 } } }
        const { sent, docs } = answering({ f1: { doc_count: 3, s1: { count: 2, sum: 40 }, s2: { value: 13 } } })
        const [row] = await docs.aggregate({
            measures: {
                n: Measure.count(),
                views: Measure.filtered(Measure.sum('views'), hot),
                mean: Measure.filtered(Measure.avg('views'), { range: { views: { gte: 10 } } }),
                hits: Measure.filtered(Measure.count(), hot),
                cold: Measure.filtered(Measure.count(), { range: { views: { lt: 10 } } })
            }
        })
        expect(sent[0]!.aggs).toEqual({
            f1: {
                filter: hot,
                aggs: { s1: { stats: { field: 'stats.views' } }, s2: { avg: { field: 'stats.views' } } }
            },
            f4: { filter: { range: { views: { lt: 10 } } }, aggs: {} }
        })
        expect(row).toEqual({ n: 9, views: 40, mean: 13, hits: 3, cold: 0 })
    })

    it('refuses nothing to select, a name twice, an unknown field, and a limit that is not positive', async () => {
        const docs = newsDocs(composite([]).executor)
        await expect(docs.aggregate({})).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(
            docs.aggregate({ groupBy: { n: 'title' }, measures: { n: Measure.count() } } as never)
        ).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(docs.aggregate({ groupBy: { x: 'nothing' } })).rejects.toBeInstanceOf(InvalidRequestException)
        await expect(docs.aggregate({ measures: { n: Measure.count() }, limit: 0 })).rejects.toBeInstanceOf(
            InvalidRequestException
        )
        expect(await docs.aggregate({ measures: { n: Measure.count() } })).toEqual([{ n: 4 }])
    })

    it('sumOf: a stats of a script that adds up the fields, none with a value no value; read as a sum', async () => {
        const { sent, docs } = answering(
            { s0: { count: 2, sum: 9 }, f1: { doc_count: 1, s1: { count: 0, sum: 0 } } },
            { s0: { count: 0, sum: 0 } }
        )
        const where = { term: { title: 'a' } }
        const measures = {
            v: Measure.sumOf(['views', 'views']),
            w: Measure.filtered(Measure.sumOf(['views']), where)
        }
        expect(await docs.aggregate({ measures })).toEqual([{ v: 9, w: null }])
        const script = {
            source: expect.stringContaining('return any ? t : null'),
            params: { fields: ['stats.views', 'stats.views'] }
        }
        expect(sent[0]!.aggs).toEqual({
            s0: { stats: { script } },
            f1: {
                filter: where,
                aggs: { s1: { stats: { script: { ...script, params: { fields: ['stats.views'] } } } } }
            }
        })
        expect(await docs.aggregate({ measures: { v: measures.v } })).toEqual([{ v: null }])
        await expect(docs.aggregate({ measures: { v: Measure.sumOf(['views', 'title']) } })).rejects.toThrow(
            'sumOf adds up numbers, and title is a field of kind str'
        )
        expect(() => Measure.sumOf([])).toThrow(InvalidRequestException)
    })

    it('approximate with per: a terms per key, nested, ordered by the measure, the outer by its limit', async () => {
        const { sent, docs } = answering({
            t0: {
                buckets: [
                    {
                        key: 'a',
                        doc_count: 3,
                        s0: { count: 3, sum: 10 },
                        t1: {
                            buckets: [
                                { key: 1, doc_count: 2, s0: { count: 2, sum: 6 } },
                                { key: 2, doc_count: 1, s0: { count: 1, sum: 4 } }
                            ]
                        },
                        m1: { doc_count: 0 }
                    }
                ]
            },
            m0: { doc_count: 1, s0: { count: 0, sum: 0 }, t1: { buckets: [] }, m1: { doc_count: 1, s0: { count: 0 } } }
        })
        const spec = {
            groupBy: { title: 'title', views: 'views' },
            measures: { m: Measure.sum('views') },
            orderBy: [{ by: 'm', desc: true }],
            limit: 200,
            per: ['title']
        } as const
        const rows = await docs.aggregate(spec, { approximate: { limits: { title: 15 } } })
        const order = [{ 's0.sum': 'desc' }, { _key: 'asc' }]
        const sum = { s0: { stats: { field: 'stats.views' } } }
        const inner = {
            ...sum,
            t1: { terms: { field: 'stats.views', size: 200, shard_size: 310, order }, aggs: sum },
            m1: { missing: { field: 'stats.views' }, aggs: sum }
        }
        expect(sent[0]!.aggs).toEqual({
            t0: { terms: { field: 'title.keyword', size: 15, shard_size: 33, order }, aggs: inner },
            m0: { missing: { field: 'title.keyword' }, aggs: inner }
        })
        // descending, the null measure first, as in SQL
        expect(rows).toEqual([
            { title: null, views: null, m: null },
            { title: 'a', views: 1, m: 6 },
            { title: 'a', views: 2, m: 4 }
        ])
        // the outer key by its bound, when it has no limit
        await docs.aggregate(spec, { approximate: true, groupsPerKey: { title: 40 } })
        expect((sent[1]!.aggs!['t0'] as { terms: { size: number } }).terms.size).toBe(40)
        // refused: no size for the key of per, a limit of another key, a per that is not every key but the last
        await expect(docs.aggregate(spec, { approximate: true })).rejects.toThrow('approximate.limits or groupsPerKey')
        await expect(docs.aggregate(spec, { approximate: { limits: { views: 3 } } })).rejects.toThrow(
            'which is not a key of per'
        )
        await expect(
            docs.aggregate({ ...spec, per: ['views'] }, { approximate: { limits: { views: 3 } } })
        ).rejects.toThrow('per every key but the last')
        await expect(docs.aggregate({ ...spec, per: [] }, { approximate: true })).rejects.toThrow(
            'per every key but the last'
        )
        expect(sent).toHaveLength(2)
    })

    it('a bound past a response: the first key in partitions, in parallel; past a partition, composite', async () => {
        const part = (key: string) => ({ g0: { sum_other_doc_count: 0, buckets: [{ key, doc_count: 2 }] } })
        const { sent, docs } = answering({ ...part('a'), m0: { doc_count: 1 } }, part('b'), part('c'), {
            g0: { sum_other_doc_count: 0, buckets: [] }
        })
        const spec = { groupBy: { title: 'title' }, measures: { n: Measure.count() } }
        const rows = await docs.aggregate(spec, { groupsPerKey: 160_000 })
        // 65 534 groups a partition, with room for half again: 160 000 / 43 689, 4 partitions
        expect(sent).toHaveLength(4)
        sent.forEach((request, p) =>
            expect(request.aggs).toEqual({
                g0: {
                    terms: {
                        field: 'title.keyword',
                        size: 65_534,
                        shard_size: 65_534,
                        include: { partition: p, num_partitions: 4 }
                    }
                },
                // the null group in the first partition only
                ...(p === 0 ? { m0: { missing: { field: 'title.keyword' } } } : {})
            })
        )
        expect(rows).toEqual([
            { title: 'a', n: 2 },
            { title: 'b', n: 2 },
            { title: 'c', n: 2 },
            { title: null, n: 1 }
        ])
        // a partition with more than its size: read again by the composite aggregation
        const over = answering(part('a'), { g0: { sum_other_doc_count: 3, buckets: [] } }, part('c'), part('d'), {
            groups: { buckets: [] }
        })
        expect(await over.docs.aggregate(spec, { groupsPerKey: 160_000 })).toEqual([])
        expect(over.sent).toHaveLength(5)
        expect(JSON.stringify(over.sent[4]!.aggs)).toContain('"composite"')
        // past 64 partitions: the composite aggregation
        const many = answering({ groups: { buckets: [] } })
        await many.docs.aggregate(spec, { groupsPerKey: 64 * 43_689 + 1 })
        expect(many.sent).toHaveLength(1)
        expect(JSON.stringify(many.sent[0]!.aggs)).toContain('"composite"')
    })
})

describe('DocQuery — distinctValues', () => {
    /** An executor that answers every search with these aggregations, and records the requests. */
    function answering(aggregations: object) {
        const sent: EsSearchRequest[] = []
        const executor = {
            search(request: EsSearchRequest): Promise<EsSearchResponse> {
                sent.push(request)
                return Promise.resolve({ hits: { total: { value: 0, relation: 'eq' }, hits: [] }, aggregations })
            }
        }
        return { sent, docs: newsDocs(executor) }
    }

    it('a domain: the terms by key, one more than the candidates, and the missing ones as the blank', async () => {
        const { sent, docs } = answering({
            values: {
                sum_other_doc_count: 0,
                buckets: [
                    { key: '', doc_count: 2 },
                    { key: 'b', doc_count: 1 },
                    { key: 'A', doc_count: 3 }
                ]
            },
            blank: { doc_count: 1 }
        })
        const answer = await docs.distinctValues('tags', { term: { 'stats.views': 1 } }, { limit: 10 })
        expect(sent[0]).toEqual({
            index: 'news',
            query: { bool: { filter: [{ term: { kind: 'news' } }, { term: { 'stats.views': 1 } }] } },
            size: 0,
            aggs: {
                values: { terms: { field: 'tags', size: 300, order: { _key: 'asc' } } },
                blank: { missing: { field: 'tags' } }
            }
        })
        // a tag written '' counts as blank (absentOrEmpty), with the documents without one
        expect(answer).toEqual({
            values: [
                { value: null, count: 3 },
                { value: 'A', count: 3 },
                { value: 'b', count: 1 }
            ],
            more: false
        })
    })

    it('a text: those that start with it on the folded field, then those that have it, the first left out', async () => {
        const { sent, docs } = answering({ values: { buckets: [] } })
        await docs.distinctValues('title', null, { limit: 5, text: ' São*? ' })
        expect(sent.map((r) => r.query)).toEqual([
            { bool: { filter: [{ term: { kind: 'news' } }, { prefix: { 'title.sort': { value: 'sao*?' } } }] } },
            {
                bool: {
                    filter: [{ term: { kind: 'news' } }, { wildcard: { 'title.sort': { value: '*sao\\*\\?*' } } }],
                    must_not: [{ prefix: { 'title.sort': { value: 'sao*?' } } }]
                }
            }
        ])
        expect(sent[0]!.aggs).toEqual({
            values: { terms: { field: 'title.keyword', size: 300, order: { _key: 'asc' } } }
        })
    })

    it('a text on a field with no folded subfield: a regexp of every form of each letter, as FLIKE', async () => {
        const { sent, docs } = answering({ values: { buckets: [] } })
        await docs.distinctValues('id', null, { limit: 5, text: 'Sã' })
        const [starts, rest] = sent.map((r) => r.query as { bool: { filter: object[]; must_not?: object[] } })
        const s = (starts!.bool.filter[1] as { regexp: { id: { value: string } } }).regexp.id.value
        const c = (rest!.bool.filter[1] as { regexp: { id: { value: string } } }).regexp.id.value
        expect(s.endsWith('.*') && !s.startsWith('.*')).toBe(true)
        expect(c.startsWith('.*') && c.endsWith('.*')).toBe(true)
        expect(new RegExp(`^${s}$`, 'u').test('SÃO PAULO')).toBe(true)
        expect(new RegExp(`^${c}$`, 'u').test('Lagoa São João')).toBe(true)
        expect(rest!.bool.must_not).toEqual([starts!.bool.filter[1]])
    })

    it('refuses a text on a field of another kind; a blank text asks nothing', async () => {
        const { sent, docs } = answering({})
        await expect(docs.distinctValues('views', null, { limit: 5, text: '1' })).rejects.toThrow(
            InvalidRequestException
        )
        expect(await docs.distinctValues('title', null, { limit: 5, text: '   ' })).toEqual({ values: [], more: false })
        expect(sent).toEqual([])
    })

    it('a value found by both reads of a text, in documents apart, comes once with the counts summed', async () => {
        let n = 0
        const executor = {
            search(): Promise<EsSearchResponse> {
                n++
                const buckets =
                    n === 1
                        ? [
                              { key: 'São Paulo', doc_count: 2 },
                              { key: 'Lagoa São', doc_count: 1 }
                          ]
                        : [{ key: 'Lagoa São', doc_count: 3 }]
                return Promise.resolve({
                    hits: { total: { value: 0, relation: 'eq' }, hits: [] },
                    aggregations: { values: { buckets } }
                })
            }
        }
        const answer = await newsDocs(executor).distinctValues('tags', null, { limit: 5, text: 'sao' })
        expect(answer.values).toEqual([
            { value: 'São Paulo', count: 2 },
            { value: 'Lagoa São', count: 4 }
        ])
    })
})

describe('DocQuery — distinctValues of nested lists, of several fields, labelled by several', () => {
    interface Visit {
        reason?: string
    }
    interface Place {
        id?: string
        code?: number
        city?: string
        state?: string
        visits?: Visit[]
    }
    function places(aggregations: object) {
        const sent: EsSearchRequest[] = []
        const executor = {
            search(request: EsSearchRequest): Promise<EsSearchResponse> {
                sent.push(request)
                return Promise.resolve({ hits: { total: { value: 0, relation: 'eq' }, hits: [] }, aggregations })
            }
        }
        // prettier-ignore
        const VISIT = new DocElementBuilder<Visit>()
            .setBeanFactory(() => ({}))
            .addStr('reason', 'reason', { blank: 'absentOrEmpty' })
            .build()
        // prettier-ignore
        const docs = new DocMappingBuilder<Place>()
            .setIndex('places')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr       ('id')
            .addI32       ('code')
            .addStr       ('city')
            .addStr       ('state')
            .addNestedList('visits', { QUERY: VISIT, conditions: () => null })
            .build()
        return { sent, docs }
    }

    it('a field of a nested list: its terms in a nested, documents counted, the blank by documents', async () => {
        const { sent, docs } = places({
            nested: {
                doc_count: 9,
                values: {
                    buckets: [
                        { key: '', doc_count: 2, docs: { doc_count: 2 } },
                        { key: 'febre', doc_count: 3, docs: { doc_count: 1 } },
                        { key: 'dor', doc_count: 1, docs: { doc_count: 1 } }
                    ]
                }
            },
            blank: { doc_count: 4 }
        })
        const answer = await docs.distinctValues('visits.reason', { term: { state: 'SP' } }, { limit: 10 })
        expect(sent[0]!.query).toEqual({ bool: { filter: [{ term: { state: 'SP' } }] } })
        expect(sent[0]!.aggs).toEqual({
            nested: {
                nested: { path: 'visits' },
                aggs: {
                    values: {
                        terms: { field: 'visits.reason', size: 300, order: { _key: 'asc' } },
                        aggs: { docs: { reverse_nested: {} } }
                    }
                }
            },
            blank: {
                filter: {
                    bool: {
                        must_not: [
                            {
                                nested: {
                                    path: 'visits',
                                    query: {
                                        bool: {
                                            filter: [{ exists: { field: 'visits.reason' } }],
                                            must_not: [{ term: { 'visits.reason': '' } }]
                                        }
                                    }
                                }
                            }
                        ]
                    }
                }
            }
        })
        // the '' of an element is no value: the blank is read whole by its filter
        expect(answer).toEqual({
            values: [
                { value: null, count: 4 },
                { value: 'dor', count: 1 },
                { value: 'febre', count: 1 }
            ],
            more: false
        })
    })

    it('a text on a field of a nested list: the clause inside a nested query', async () => {
        const { sent, docs } = places({ nested: { values: { buckets: [] } } })
        await docs.distinctValues('visits.reason', null, { limit: 5, text: 'fe' })
        const filter = (sent[0]!.query as { bool: { filter: object[] } }).bool.filter
        expect(filter).toEqual([{ nested: { path: 'visits', query: { regexp: expect.any(Object) as object } } }])
    })

    it('several fields: one search, the aggregations of each by a prefix, a list in one nested', async () => {
        const { sent, docs } = places({
            d0_values: { buckets: [{ key: 'SP', doc_count: 3 }] },
            d0_blank: { doc_count: 1 },
            n0_nested: {
                d1_values: { buckets: [{ key: 'tosse', doc_count: 2, docs: { doc_count: 2 } }] },
                d2_values: { buckets: [{ key: 'febre', doc_count: 1, docs: { doc_count: 1 } }] }
            },
            d1_blank: { doc_count: 0 }
        })
        const answer = await docs
            .distinctValuesOf(['state', 'visits.reason', { field: 'visits.reason' as never, blank: false }], null, {
                limit: 10
            })
            .catch((e: unknown) => e)
        // the same field twice is refused
        expect(answer).toBeInstanceOf(InvalidRequestException)
        const two = await docs.distinctValuesOf(['state', { field: 'visits.reason', limit: 1 }], null, { limit: 10 })
        expect(sent).toHaveLength(1)
        expect(Object.keys(sent[0]!.aggs!)).toEqual(['d0_values', 'd0_blank', 'n0_nested', 'd1_blank'])
        expect((sent[0]!.aggs!['n0_nested'] as { aggs: object }).aggs).toHaveProperty('d1_values')
        expect(two).toEqual({
            state: {
                values: [
                    { value: null, count: 1 },
                    { value: 'SP', count: 3 }
                ],
                more: false
            },
            'visits.reason': { values: [{ value: 'tosse', count: 2 }], more: false }
        })
        await expect(docs.distinctValuesOf(['state'], null, { limit: 5, text: 'a' } as never)).rejects.toThrow(
            InvalidRequestException
        )
    })

    it('a label of several fields: a multi_terms, the parts joined, a text ranked by the first part', async () => {
        const { sent, docs } = places({
            labels: {
                buckets: [
                    { key: ['', ''], doc_count: 1, values: { buckets: [{ key: 1, doc_count: 1 }] } },
                    { key: ['Manaus', ''], doc_count: 1, values: { buckets: [{ key: 1302603, doc_count: 1 }] } },
                    { key: ['São Paulo', 'SP'], doc_count: 2, values: { buckets: [{ key: 3550308, doc_count: 2 }] } },
                    {
                        key: ['São Paulo de Olivença', 'AM'],
                        doc_count: 1,
                        values: { buckets: [{ key: 1303908, doc_count: 1 }] }
                    }
                ]
            },
            unlabelled: { values: { buckets: [{ key: 9999999, doc_count: 1 }] } }
        })
        const options = { limit: 10, label: ['city', 'state'], labelSeparator: '/' }
        const all = await docs.distinctValues('code', null, { ...options, blank: false })
        expect(sent[0]!.aggs).toEqual({
            labels: {
                multi_terms: {
                    terms: [
                        { field: 'city', missing: '' },
                        { field: 'state', missing: '' }
                    ],
                    size: 300,
                    order: { _key: 'asc' }
                },
                aggs: { values: { terms: { field: 'code', size: 10 } } }
            },
            unlabelled: {
                filter: { bool: { must_not: [{ exists: { field: 'city' } }, { exists: { field: 'state' } }] } },
                aggs: { values: { terms: { field: 'code', size: 300, order: { _key: 'asc' } } } }
            }
        })
        expect(all.values).toEqual([
            { value: 1302603, count: 1, label: 'Manaus', labelParts: ['Manaus', null] },
            // by the whole label, folded: a space before the separator
            {
                value: 1303908,
                count: 1,
                label: 'São Paulo de Olivença/AM',
                labelParts: ['São Paulo de Olivença', 'AM']
            },
            { value: 3550308, count: 2, label: 'São Paulo/SP', labelParts: ['São Paulo', 'SP'] },
            { value: 9999999, count: 1, label: null, labelParts: [null, null] }
        ])
        // the text is looked for in the city: São Paulo is the exact one, before the one that starts with it
        const found = await docs.distinctValues('code', null, { ...options, text: 'sao paulo' })
        expect(found.values.map((v) => v.label)).toEqual(['São Paulo/SP', 'São Paulo de Olivença/AM'])
        expect((sent[1]!.query as { bool: { filter: object[] } }).bool.filter[0]).toHaveProperty('regexp.city')
    })

    it('refuses a label on a field of a nested list, and a label of no field or of the same one twice', async () => {
        const { sent, docs } = places({})
        await expect(docs.distinctValues('visits.reason', null, { limit: 5, label: 'city' })).rejects.toThrow(
            InvalidRequestException
        )
        await expect(docs.distinctValues('code', null, { limit: 5, label: [] })).rejects.toThrow(
            InvalidRequestException
        )
        await expect(docs.distinctValues('code', null, { limit: 5, label: ['city', 'city'] })).rejects.toThrow(
            InvalidRequestException
        )
        expect(sent).toEqual([])
    })

    it('a label from a document: a top_hits of one among the documents with a label, each value once', async () => {
        const { sent, docs } = places({
            values: {
                buckets: [
                    {
                        key: 1302603,
                        doc_count: 1,
                        labelled: { doc_count: 0, doc: { hits: { hits: [] } } }
                    },
                    {
                        key: 3550308,
                        doc_count: 3,
                        labelled: {
                            doc_count: 2,
                            doc: { hits: { hits: [{ _source: { code: 3550308, city: 'São Paulo', state: 'SP' } }] } }
                        }
                    }
                ]
            }
        })
        const answer = await docs.distinctValues('code', null, {
            limit: 10,
            blank: false,
            label: ['city', 'state'],
            labelFrom: 'document'
        })
        expect(sent[0]!.aggs).toEqual({
            values: {
                terms: { field: 'code', size: 300, order: { _key: 'asc' } },
                aggs: {
                    labelled: {
                        filter: {
                            bool: {
                                should: [{ exists: { field: 'city' } }, { exists: { field: 'state' } }],
                                minimum_should_match: 1
                            }
                        },
                        aggs: { doc: { top_hits: { size: 1, _source: { includes: ['code', 'city', 'state'] } } } }
                    }
                }
            }
        })
        expect(answer).toEqual({
            values: [
                { value: 3550308, count: 3, label: 'São Paulo - SP', labelParts: ['São Paulo', 'SP'] },
                { value: 1302603, count: 1, label: null, labelParts: [null, null] }
            ],
            more: false
        })
    })

    it('refuses a document label with none, another source, more buckets than one search holds', async () => {
        const { sent, docs } = places({})
        await expect(docs.distinctValues('code', null, { limit: 5, labelFrom: 'document' })).rejects.toThrow(
            'read a label from a document, but have none'
        )
        await expect(
            docs.distinctValues('code', null, { limit: 5, label: 'city', labelFrom: 'terms' as never })
        ).rejects.toThrow("read a label from 'field' or 'document'")
        await expect(
            // 10 001 candidates each, twice with a label: 70 007 buckets
            docs.distinctValuesOf(
                [{ field: 'id', label: 'city' }, { field: 'code', label: 'state' }, 'city', 'state', 'visits.reason'],
                null,
                { limit: 10_000, blank: false }
            )
        ).rejects.toThrow('more than the 65535 of one search')
        expect(sent).toEqual([])
        // a whole domain in one field fits
        await expect(docs.distinctValues('code', null, { limit: 10_000 })).resolves.toEqual({ values: [], more: false })
        expect(sent[0]!.aggs!['values']).toMatchObject({ terms: { size: 10_001 } })
    })
})
