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
    ConcurrentUpdateException,
    ConstraintViolationException,
    InvalidRequestException,
    TextCriterion
} from 'wdc-persistence-domain'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { DocElementBuilder } from './DocRelation.js'
import { BulkWriteException } from './DocWrite.js'
import { EsCriterionTranslator as T } from './EsCriterionTranslator.js'
import {
    elasticExecutor,
    EsErrors,
    type EsBulkOperation,
    type EsExecutor,
    type EsSearchRequest,
    type EsSearchResponse
} from './EsExecutor.js'

// The writes of a DocQuery: the requests they send (with no server), then over a real Elasticsearch (WDC_ES_URL).
// Synthetic domain: articles with an author (an inner object), tags, a price, revisions (a nested list); quotes kept by
// their _id alone, as a cache; topics and their posts in a parent-child join.
const ES_URL = process.env.WDC_ES_URL

interface Revision {
    at?: string
    note?: string
}

interface Article {
    id?: string
    title?: string
    authorName?: string
    tags?: string[]
    price?: string
    words?: number
    publishedAt?: Date
    draft?: boolean
    revisions?: Revision[]
}

interface Quote {
    key?: string
    text?: string
    savedAt?: Date
}

interface Topic {
    id?: string
    title?: string
    posts?: Post[]
}

interface Post {
    id?: string
    body?: string
    topic?: Topic
}

// prettier-ignore
const REVISION = new DocElementBuilder<Revision>()
    .setBeanFactory(() => ({}))
    .addDate('at', 'at', { format: 'yyyy-MM-dd' })
    .addStr ('note')
    .build()

function articleDocs(index: string, executor: EsExecutor, versioned = false): DocQuery<Article> {
    const builder = new DocMappingBuilder<Article>()
    if (versioned) builder.setVersioned()
    // prettier-ignore
    return builder
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setDiscriminator('kind', 'article')
        .setId('id')
        .addStr       ('id')
        .addStr       ('title',       'title', { exact: 'title.keyword', words: 'title.words' })
        .addStr       ('authorName',  'author.name')
        .addStrList   ('tags')
        .addDec       ('price',       'price', { scale: 2 })
        .addI32       ('words')
        .addOdt       ('publishedAt', 'published_at')
        .addBit       ('draft')
        .addNestedList('revisions',   REVISION)
        .build()
}

function quoteDocs(index: string, executor: EsExecutor): DocQuery<Quote> {
    // prettier-ignore
    return new DocMappingBuilder<Quote>()
        .setIndex(index)
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('key')
        .addStr('key',     '_id')
        .addStr('text',    'text', { analyzer: 'standard' })
        .addOdt('savedAt', 'saved_at')
        .build()
}

function forumDocs(index: string, executor: EsExecutor): { topics: DocQuery<Topic>; posts: DocQuery<Post> } {
    // prettier-ignore
    const topics: DocQuery<Topic> = new DocMappingBuilder<Topic>()
        .setIndex(index)
        .setJoin('relation', 'topic')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr      ('id')
        .addStr      ('title')
        .addChildList('posts', () => posts)
        .build()
    // prettier-ignore
    const posts: DocQuery<Post> = new DocMappingBuilder<Post>()
        .setIndex(index)
        .setJoin('relation', 'post')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr   ('id')
        .addStr   ('body')
        .addParent('topic', () => topics)
        .build()
    return { topics, posts }
}

/** An executor that keeps what it is asked and answers what the test says. */
function recorder(answers: { search?: EsSearchResponse; bulk?: (ops: readonly EsBulkOperation[]) => unknown[] } = {}) {
    const calls: { method: string; request: unknown }[] = []
    const executor: EsExecutor = {
        async search(request) {
            calls.push({ method: 'search', request })
            return answers.search ?? { hits: { hits: [] } }
        },
        async index(request) {
            calls.push({ method: 'index', request })
            return { result: 'created', version: { seqNo: 1, primaryTerm: 1 } }
        },
        async update(request) {
            calls.push({ method: 'update', request })
            return { result: 'updated', version: { seqNo: 2, primaryTerm: 1 } }
        },
        async delete(request) {
            calls.push({ method: 'delete', request })
            return { result: 'deleted' }
        },
        async deleteByQuery(request) {
            calls.push({ method: 'deleteByQuery', request })
            return 3
        },
        async bulk(operations, refresh) {
            calls.push({ method: 'bulk', request: { operations, refresh } })
            return (answers.bulk?.(operations) ?? operations.map((op) => ({ id: op.id, result: 'created' }))) as never
        },
        async createIndex(request) {
            calls.push({ method: 'createIndex', request })
            return true
        },
        async getMapping() {
            return null
        }
    }
    return { executor, calls }
}

describe('writes: the requests', () => {
    it('insert: the whole document, with the kind, inner objects, a nested list and every value as it is kept', async () => {
        const { executor, calls } = recorder()
        const docs = articleDocs('articles', executor)
        const bean: Article = {
            id: 'a1',
            title: 'Água',
            authorName: 'Ana',
            tags: ['x', 'y'],
            price: '12.50',
            words: 300,
            publishedAt: new Date('2025-03-01T10:00:00Z'),
            draft: false,
            revisions: [{ at: '2025-03-02', note: 'typo' }]
        }
        expect(await docs.insert(bean, { refresh: 'wait_for' })).toBe(true)
        expect(calls).toEqual([
            {
                method: 'index',
                request: {
                    index: 'articles',
                    id: 'a1',
                    opType: 'create',
                    refresh: 'wait_for',
                    document: {
                        kind: 'article',
                        id: 'a1',
                        title: 'Água',
                        author: { name: 'Ana' },
                        tags: ['x', 'y'],
                        price: '12.50',
                        words: 300,
                        published_at: '2025-03-01T10:00:00.000Z',
                        draft: false,
                        revisions: [{ at: '2025-03-02', note: 'typo' }]
                    }
                }
            }
        ])
        expect(docs.versionOf(bean)).toEqual({ seqNo: 1, primaryTerm: 1 })
    })

    it('insert and save: a value the kind cannot hold, and a bean without its id, are refused before any request', async () => {
        const { executor, calls } = recorder()
        const docs = articleDocs('articles', executor)
        await expect(docs.insert({ id: 'a', words: 1.5 })).rejects.toThrow(InvalidRequestException)
        await expect(docs.insert({ id: 'a', words: 2 ** 31 })).rejects.toThrow(/32-bit/)
        await expect(docs.insert({ id: 'a', price: '1,5' })).rejects.toThrow(/decimal/)
        await expect(docs.save({ id: 'a', publishedAt: new Date(NaN) })).rejects.toThrow(/valid date/)
        await expect(docs.save({ title: 'no id' })).rejects.toThrow(/without the id/)
        expect(calls).toEqual([])
    })

    it('update: the fields that changed, a null that clears, the id never; nothing to write sends nothing', async () => {
        const { executor, calls } = recorder()
        const docs = articleDocs('articles', executor)
        const old: Article = { id: 'a1', title: 'Old', authorName: 'Ana', tags: ['x'], words: 10 }
        const changed: Article = { ...old, title: 'New', authorName: undefined, tags: ['x'] }
        expect(await docs.update(changed, old)).toBe(true)
        // with no projection and no old bean, only the fields with a value
        expect(await docs.update({ id: 'a1', words: 20, title: undefined })).toBe(true)
        // a projection marks what is written, a null included
        expect(await docs.update({ id: 'a1', draft: null as never }, null, { draft: true } as Article)).toBe(true)
        expect(await docs.update({ ...old }, old)).toBe(false)
        expect(calls.map((c) => (c.request as { doc: unknown }).doc)).toEqual([
            { title: 'New', author: { name: null } },
            { words: 20 },
            { draft: null }
        ])
    })

    it('a child of a join: its join field and its shard come from the parent option, which it needs', async () => {
        const { executor, calls } = recorder()
        const { topics, posts } = forumDocs('forum', executor)
        await topics.insert({ id: 't1', title: 'Hello' })
        await posts.insert({ id: 'p1', body: 'first' }, { parent: 't1' })
        await expect(posts.insert({ id: 'p2', body: 'lost' })).rejects.toThrow(/parent/)
        await expect(posts.deleteById('p1')).rejects.toThrow(/parent/)
        expect(calls.map((c) => c.request)).toEqual([
            {
                index: 'forum',
                id: 't1',
                opType: 'create',
                document: { id: 't1', title: 'Hello', relation: 'topic' }
            },
            {
                index: 'forum',
                id: 'p1',
                opType: 'create',
                routing: 't1',
                document: { id: 'p1', body: 'first', relation: { name: 'post', parent: 't1' } }
            }
        ])
    })

    it('an id that is the _id alone: not in the document, read from the hit, no tie-break, no cursor', async () => {
        const { executor, calls } = recorder({
            search: { hits: { hits: [{ _id: 'pf-1', _source: { text: 'hi', saved_at: '2025-01-01T00:00:00Z' } }] } }
        })
        const quotes = quoteDocs('quotes', executor)
        await quotes.save({ key: 'pf-1', text: 'hi' })
        expect(calls[0]!.request).toMatchObject({ id: 'pf-1', document: { text: 'hi' } })
        expect(await quotes.fetchById('pf-1')).toEqual({
            key: 'pf-1',
            text: 'hi',
            savedAt: new Date('2025-01-01T00:00:00Z')
        })
        const search = calls[1]!.request as EsSearchRequest
        expect(search.query).toEqual({ bool: { filter: [{ term: { _id: 'pf-1' } }] } })
        expect(search.sort).toEqual([])
        expect(search._source).toEqual(['text', 'saved_at'])
        await expect(quotes.fetchAfter(null, null, { limit: 5 })).rejects.toThrow(/only the _id/)
        expect(() => quotes.searchRequest(null, null, { orderBy: [quotes.field('key').asc()] })).toThrow(/_id/)
        expect(quotes.toIndexMapping().mappings).toEqual({
            properties: { text: { type: 'text', analyzer: 'standard' }, saved_at: { type: 'date' } }
        })
    })

    it('versioned: the search asks for the versions, and the update and the delete send the one the bean was read with', async () => {
        const { executor, calls } = recorder({
            search: { hits: { hits: [{ _id: 'a1', _seq_no: 7, _primary_term: 2, _source: { id: 'a1', title: 'T' } }] } }
        })
        const docs = articleDocs('articles', executor, true)
        const read = (await docs.fetchById('a1'))!
        expect((calls[0]!.request as EsSearchRequest).seq_no_primary_term).toBe(true)
        expect(docs.versionOf(read)).toEqual({ seqNo: 7, primaryTerm: 2 })
        const next = { ...read, title: 'U' }
        await docs.update(next, read)
        expect(calls[1]!.request).toMatchObject({
            id: 'a1',
            doc: { title: 'U' },
            ifVersion: { seqNo: 7, primaryTerm: 2 }
        })
        // the bean written carries the version the write answered
        expect(docs.versionOf(next)).toEqual({ seqNo: 2, primaryTerm: 1 })
        await docs.deleteById('a1', { expected: read })
        expect(calls[2]!.request).toMatchObject({ id: 'a1', ifVersion: { seqNo: 7, primaryTerm: 2 } })
    })

    it('deleteWhere: the condition with the kind; bulk: an update with nothing to write is answered without a request', async () => {
        const { executor, calls } = recorder()
        const docs = articleDocs('articles', executor)
        expect(await docs.deleteWhere({ term: { draft: true } }, { refresh: true })).toBe(3)
        expect(calls[0]!.request).toEqual({
            index: 'articles',
            query: { bool: { filter: [{ term: { kind: 'article' } }, { term: { draft: true } }] } },
            refresh: true
        })
        const old: Article = { id: 'a2', title: 'Same' }
        const items = await docs.bulk([
            { insert: { id: 'a1', title: 'One' } },
            { update: { ...old }, old },
            { delete: 'a3' }
        ])
        expect(items).toEqual([
            { id: 'a1', result: 'created' },
            { id: 'a2', result: 'noop' },
            { id: 'a3', result: 'created' }
        ])
        expect(
            (calls[1]!.request as { operations: EsBulkOperation[] }).operations.map((o) => [o.action, o.id])
        ).toEqual([
            ['create', 'a1'],
            ['delete', 'a3']
        ])
    })

    it('bulk: a failed item makes a BulkWriteException with every result; more than a batch is refused', async () => {
        const { executor } = recorder({
            bulk: (ops) =>
                ops.map((op, i) =>
                    i === 1
                        ? { id: op.id, error: new ConstraintViolationException('exists') }
                        : { id: op.id, result: 'created' }
                )
        })
        const docs = articleDocs('articles', executor)
        const error = await docs
            .bulk([{ insert: { id: 'a1' } }, { insert: { id: 'a2' } }, { insert: { id: 'a3' } }])
            .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(BulkWriteException)
        const bulk = error as BulkWriteException
        expect(bulk.failed).toBe(1)
        expect(bulk.items.map((i) => i.result ?? 'error')).toEqual(['created', 'error', 'created'])
        expect(bulk.message).toMatch(/1 of 3 writes failed; the first, a2: exists/)
        const many = Array.from({ length: 10_001 }, (_, i) => ({ delete: `x${i}` }))
        await expect(docs.bulk(many)).rejects.toThrow(/up to 10000/)
    })

    it('the index records the partition count of each partition field, nested ones by their whole path', async () => {
        const live: { mapping: { [key: string]: unknown } | null } = { mapping: null }
        const { executor, calls } = recorder()
        const verifying: EsExecutor = { ...executor, getMapping: async () => live.mapping }
        // prettier-ignore
        const LINE = new DocElementBuilder<{ sku?: string }>()
            .setBeanFactory(() => ({}))
            .addStr('sku', 'sku', { partitions: { path: 'sku_part', count: 4 } })
            .build()
        // prettier-ignore
        const docs = new DocMappingBuilder<{ id?: string; customer?: string; lines?: { sku?: string }[] }>()
            .setIndex('sales')
            .setBeanFactory(() => ({}))
            .setExecutor(() => verifying)
            .setId('id')
            .addStr       ('id')
            .addStr       ('customer', 'customer', { partitions: { path: 'customer_part', count: 16 } })
            .addNestedList('lines', { QUERY: LINE, conditions: () => null })
            .build()
        const declared = { customer_part: 16, 'lines.sku_part': 4 }
        expect(docs.toIndexMapping().mappings['_meta']).toEqual({ wdc: { partitions: declared } })
        await docs.createIndex()
        expect((calls[0]!.request as { mappings: { _meta: unknown } }).mappings._meta).toEqual({
            wdc: { partitions: declared }
        })
        const properties = docs.toIndexMapping().mappings['properties']
        live.mapping = { _meta: { wdc: { partitions: declared } }, properties }
        expect(await docs.verifyIndexMapping()).toEqual([])
        live.mapping = { _meta: { wdc: { partitions: { customer_part: 32 } } }, properties }
        expect(await docs.verifyIndexMapping()).toEqual([
            'customer_part: 32 partitions in the index, 16 declared',
            'lines.sku_part: the index does not record its partitions (_meta.wdc.partitions), 4 declared'
        ])
        // a mapping with no partition field records none
        expect(articleDocs('articles', executor).toIndexMapping().mappings['_meta']).toBeUndefined()
    })

    it('createIndex: the application settings over the declared ones', async () => {
        const { executor, calls } = recorder()
        const docs = articleDocs('articles', executor)
        await docs.createIndex({
            settings: { number_of_shards: 1, analysis: { analyzer: { mine: { type: 'standard' } } } }
        })
        const request = calls[0]!.request as { settings: { number_of_shards: number; analysis: { analyzer: object } } }
        expect(request.settings.number_of_shards).toBe(1)
        expect(Object.keys(request.settings.analysis.analyzer).sort()).toEqual([
            'mine',
            'wdc_words_index',
            'wdc_words_search'
        ])
    })

    it('the errors of a write: a create over an id that exists, and a write over a changed version', () => {
        const conflict = (reason: string) => ({
            meta: { statusCode: 409, body: { error: { type: 'version_conflict_engine_exception', reason } } }
        })
        expect(
            EsErrors.translate(conflict('[a1]: version conflict, document already exists (current version [1])'))
        ).toBeInstanceOf(ConstraintViolationException)
        expect(
            EsErrors.translate(
                conflict('[a1]: version conflict, required seqNo [7], primary term [2]. current document has seqNo [8]')
            )
        ).toBeInstanceOf(ConcurrentUpdateException)
    })
})

describe.skipIf(!ES_URL)('writes — Elasticsearch (WDC_ES_URL)', () => {
    const suffix = `${process.pid}_${Date.now()}`
    const articles = `wdc_articles_${suffix}`
    const quotes = `wdc_quotes_${suffix}`
    const forum = `wdc_forum_${suffix}`
    const other = `wdc_other_${suffix}`
    let client: Client
    let executor: EsExecutor
    let ARTICLES: DocQuery<Article>
    let QUOTES: DocQuery<Quote>
    let FORUM: { topics: DocQuery<Topic>; posts: DocQuery<Post> }

    beforeAll(async () => {
        client = esTestClient(ES_URL)
        executor = elasticExecutor(client)
        ARTICLES = articleDocs(articles, executor, true)
        QUOTES = quoteDocs(quotes, executor)
        FORUM = forumDocs(forum, executor)
    })
    afterAll(async () => {
        await client?.indices.delete({ index: [articles, quotes, forum, other], ignore_unavailable: true })
        await client?.close()
    })

    it('createIndex: created once, then left as it is; the index holds what the mapping declares', async () => {
        expect(await ARTICLES.createIndex({ settings: { number_of_shards: 1 } })).toBe(true)
        expect(await ARTICLES.createIndex()).toBe(false)
        expect(await ARTICLES.verifyIndexMapping()).toEqual([])
        expect(await QUOTES.createIndex()).toBe(true)
        expect(await FORUM.posts.createIndex()).toBe(true)
        expect(await FORUM.topics.verifyIndexMapping()).toEqual([])
    })

    it('verifyIndexMapping: a missing index, and one made otherwise, are told field by field', async () => {
        const otherDocs = articleDocs(other, executor)
        expect(await otherDocs.verifyIndexMapping()).toEqual([`the index ${other} does not exist`])
        await client.indices.create({
            index: other,
            mappings: { properties: { id: { type: 'keyword' }, title: { type: 'keyword' }, words: { type: 'long' } } }
        })
        const differences = await otherDocs.verifyIndexMapping()
        expect(differences).toContain('title: keyword in the index, text declared')
        expect(differences).toContain('words: long in the index, integer declared')
        expect(differences).toContain('revisions: not in the index')
    })

    it('insert, then read back as written; the same id again is a ConstraintViolationException', async () => {
        const bean: Article = {
            id: 'a1',
            title: 'Água fria',
            authorName: 'Ana',
            tags: ['x', 'y'],
            price: '12.50',
            words: 300,
            publishedAt: new Date('2025-03-01T10:00:00Z'),
            draft: false,
            revisions: [{ at: '2025-03-02', note: 'typo' }]
        }
        await ARTICLES.insert(bean, { refresh: 'wait_for' })
        const read = await ARTICLES.fetchById('a1', { ...ARTICLES.newProjectionBean(), revisions: [true as never] })
        expect(read).toEqual(bean)
        await expect(ARTICLES.insert({ id: 'a1', title: 'again' })).rejects.toThrow(ConstraintViolationException)
        const words = new TextCriterion<object>({}, 'title')
        words.matchingWords('agua')
        const found = await ARTICLES.fetch(null, T.translate(ARTICLES.field('title'), words), { limit: 5 })
        expect(found.map((a) => a.id)).toEqual(['a1'])
    })

    it('update: only the changed fields; a null clears; no document with the id is false', async () => {
        const old = (await ARTICLES.fetchById('a1'))!
        expect(
            await ARTICLES.update({ ...old, title: 'Água quente', authorName: undefined }, old, null, {
                refresh: 'wait_for'
            })
        ).toBe(true)
        const read = (await ARTICLES.fetchById('a1'))!
        expect(read.title).toBe('Água quente')
        expect(read.authorName).toBeUndefined()
        expect(read.tags).toEqual(['x', 'y'])
        expect(await ARTICLES.update({ id: 'nope', title: 'x' })).toBe(false)
        expect(await ARTICLES.deleteById('nope')).toBe(false)
    })

    it('versioned: a bean read before another write is refused, the update and the delete alike', async () => {
        const first = (await ARTICLES.fetchById('a1'))!
        const second = (await ARTICLES.fetchById('a1'))!
        expect(await ARTICLES.update({ ...second, words: 301 }, second, null, { refresh: 'wait_for' })).toBe(true)
        await expect(ARTICLES.update({ ...first, words: 999 }, first)).rejects.toThrow(ConcurrentUpdateException)
        await expect(ARTICLES.deleteById('a1', { expected: first })).rejects.toThrow(ConcurrentUpdateException)
        expect((await ARTICLES.fetchById('a1'))!.words).toBe(301)
        // read again, it goes through
        const fresh = (await ARTICLES.fetchById('a1'))!
        expect(await ARTICLES.update({ ...fresh, words: 302 }, fresh)).toBe(true)
    })

    it('bulk: the failures in their positions, the others written; then deleteWhere', async () => {
        const error = await ARTICLES.bulk(
            [
                { insert: { id: 'b1', title: 'one', draft: true } },
                { insert: { id: 'a1', title: 'taken' } },
                { save: { id: 'b2', title: 'two', draft: true } },
                { update: { id: 'missing', title: 'x' } }
            ],
            { refresh: 'wait_for' }
        ).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(BulkWriteException)
        const items = (error as BulkWriteException).items
        expect(items.map((i) => i.result)).toEqual(['created', undefined, 'created', 'not_found'])
        expect(items[1]!.error).toBeInstanceOf(ConstraintViolationException)
        expect(await ARTICLES.fetchCount(null)).toBe(3)
        expect(await ARTICLES.deleteWhere({ term: { draft: true } }, { refresh: true })).toBe(2)
        expect(await ARTICLES.fetchCount(null)).toBe(1)
    })

    it('a cache by _id: saved again and again, read by id with a validity', async () => {
        await QUOTES.save({ key: 'pf-1', text: 'old', savedAt: new Date('2020-01-01T00:00:00Z') })
        await QUOTES.save({ key: 'pf-1', text: 'new', savedAt: new Date() }, { refresh: 'wait_for' })
        const valid = (key: string, days: number) =>
            QUOTES.fetchOne(null, {
                bool: {
                    filter: [
                        T.inValues(QUOTES.field('key'), [key]),
                        { range: { saved_at: { gte: new Date(Date.now() - days * 86400000).toISOString() } } }
                    ]
                }
            })
        expect((await valid('pf-1', 10))?.text).toBe('new')
        expect(await valid('pf-2', 10)).toBeNull()
    })

    it('a join: the child written in its parent shard is read with its parent, and deleted by its parent too', async () => {
        await FORUM.topics.insert({ id: 't1', title: 'Hello' })
        await FORUM.posts.insert({ id: 'p1', body: 'first' }, { parent: 't1', refresh: 'wait_for' })
        const topic = await FORUM.topics.fetchById('t1', {
            id: true,
            title: true,
            posts: [{ id: true, body: true }]
        } as never)
        expect(topic).toEqual({ id: 't1', title: 'Hello', posts: [{ id: 'p1', body: 'first' }] })
        expect(await FORUM.posts.deleteById('p1', { parent: 't1' })).toBe(true)
    })
})
