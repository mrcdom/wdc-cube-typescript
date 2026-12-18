/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { create, insert, remove, search } from '@orama/orama'
import { describe, expect, it } from 'vitest'
import { Words } from 'wdc-persistence-domain'
import { DocMappingBuilder, type DocQuery } from 'wdc-persistence-elastic'

import { oramaExecutor } from './OramaExecutor.js'
import { OramaIndex } from './OramaIndex.js'

// The writes over a database that only grows: a document written again or deleted stays in Orama, left out of every
// search, until the database is built again past a share of them. Checked against the documents held in JavaScript
// while overwrites, deletes and inserts alternate with the searches — the way Orama 3.1 loses documents from its index
// of numbers when it removes them.

interface Item {
    id?: string
    n?: number
    tag?: string
    name?: string
}

function random(seed: number): () => number {
    let s = seed
    return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648
}

const TAGS = ['red', 'green', 'blue']
const NAMES = ['Água viva', 'ração', 'gato preto', 'cão', 'Zebra']

describe('Orama: the writes over a database that only grows', () => {
    it('why: Orama 3.1 loses documents from its index of numbers when it removes and inserts them', async () => {
        // should Orama answer right here, the executor could remove the documents it replaces again
        const db = create({ schema: { n: 'number' } })
        for (let i = 0; i < 10; i++) await insert(db, { id: `d${i}`, n: 1900 + i })
        for (let round = 0; round < 2; round++) {
            for (let i = 0; i < 10; i++) {
                await remove(db, `d${i}`)
                await insert(db, { id: `d${i}`, n: 1900 + i })
            }
        }
        const all = await search(db, { where: { and: [{ n: { gte: 1900 } }, { n: { lte: 1909 } }] }, limit: 20 })
        expect(all.count).toBeLessThan(10)
    })

    it('overwrites, deletes and inserts alternating with the searches: the same answers as the documents held', async () => {
        const executor = oramaExecutor()
        // prettier-ignore
        const DOCS: DocQuery<Item> = new DocMappingBuilder<Item>()
            .setIndex('items')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addI32('n')
            .addStr('tag')
            .addStr('name', 'name', { words: 'name.words', sort: 'name.sort' })
            .build()
        await DOCS.createIndex()
        const next = random(5)
        const held = new Map<string, Item>()
        const item = (i: number): Item => ({
            id: `i${i}`,
            n: Math.floor(next() * 20),
            tag: TAGS[Math.floor(next() * TAGS.length)]!,
            name: NAMES[Math.floor(next() * NAMES.length)]!
        })
        const all = () => [...held.values()]
        const ids = (items: readonly Item[]) => items.map((i) => i.id!).sort()
        const check = async () => {
            const f = (name: keyof Item) => DOCS.field(name)
            expect(await DOCS.fetchCount(null)).toBe(held.size)
            for (const n of [0, 7, 19]) {
                const equal = all().filter((i) => i.n === n)
                expect(ids(await DOCS.fetch(null, { term: { n } }, { limit: 1000 }))).toEqual(ids(equal))
            }
            const ranged = all().filter((i) => i.n! >= 5 && i.n! < 15)
            expect(await DOCS.fetchCount({ range: { n: { gte: 5, lt: 15 } } })).toBe(ranged.length)
            const blue = all().filter((i) => i.tag === 'blue')
            expect(ids(await DOCS.fetch(null, { term: { tag: 'blue' } }, { limit: 1000 }))).toEqual(ids(blue))
            const gato = all().filter((i) => i.name!.includes('gato'))
            expect(ids(await DOCS.fetch(null, { match: { 'name.words': 'gat' } }, { limit: 1000 }))).toEqual(ids(gato))
            const racao = all().filter((i) => Words.fold(i.name!).includes('aca'))
            const folded = { wildcard: { 'name.sort': { value: '*aca*' } } }
            expect(ids(await DOCS.fetch(null, folded, { limit: 1000 }))).toEqual(ids(racao))
            // a slice of the order, and its total, over the documents held only
            const order = [f('n').desc(), f('id').asc()]
            const sorted = all().sort((a, b) => b.n! - a.n! || (a.id! < b.id! ? -1 : 1))
            const page = await DOCS.fetchAndCount(
                null,
                { term: { tag: 'red' } },
                { orderBy: order, offset: 3, limit: 5 }
            )
            const red = sorted.filter((i) => i.tag === 'red')
            expect(page.totalItems).toBe(red.length)
            expect(page.items.map((i) => i.id)).toEqual(red.slice(3, 8).map((i) => i.id))
            expect(await DOCS.aggregate({ groupBy: { tag: 'tag' }, measures: {} })).toEqual(
                TAGS.filter((t) => all().some((i) => i.tag === t))
                    .sort()
                    .map((tag) => ({ tag }))
            )
        }
        const first = Array.from({ length: 150 }, (_, i) => item(i))
        await DOCS.bulk(first.map((i) => ({ insert: i })))
        for (const i of first) held.set(i.id!, i)
        await check()
        for (let round = 0; round < 12; round++) {
            for (let k = 0; k < 15; k++) {
                const at = Math.floor(next() * 200)
                const roll = next()
                if (roll < 0.25) {
                    await DOCS.deleteById(`i${at}`)
                    held.delete(`i${at}`)
                } else if (roll < 0.4) {
                    await DOCS.update({ id: `i${at}`, n: 19 })
                    const was = held.get(`i${at}`)
                    if (was !== undefined) held.set(`i${at}`, { ...was, n: 19 })
                } else {
                    const written = item(at)
                    await DOCS.save(written)
                    held.set(written.id!, written)
                }
                // a search between writes, now and then
                if (k % 4 === 0)
                    expect(await DOCS.fetchCount({ term: { n: 19 } })).toBe(all().filter((i) => i.n === 19).length)
            }
            await check()
        }
    })

    it('a document written again moves to the end of the order of the index: searched, aggregated, built again', async () => {
        const executor = oramaExecutor()
        // prettier-ignore
        const DOCS: DocQuery<Item> = new DocMappingBuilder<Item>()
            .setIndex('order')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr('id')
            .addI32('n')
            .build()
        await DOCS.createIndex()
        await DOCS.bulk(Array.from({ length: 6 }, (_, i) => ({ insert: { id: `d${i}`, n: i } })))
        await DOCS.save({ id: 'd1', n: 10 })
        await DOCS.save({ id: 'd3', n: 30 })
        const want = ['d0', 'd2', 'd4', 'd5', 'd1', 'd3']
        const searched = async () =>
            ((await executor.search({ index: 'order', size: 10 })).hits.hits as { _id: string }[]).map((h) => h._id)
        const topHits = async (query?: object) => {
            const found = await executor.search({
                index: 'order',
                ...(query === undefined ? {} : { query }),
                size: 0,
                aggs: { top: { top_hits: { size: 10, _source: false, docvalue_fields: ['n'] } } }
            } as never)
            const top = (found.aggregations as { top: { hits: { hits: { _id: string }[] } } }).top
            return top.hits.hits.map((h) => h._id)
        }
        expect(await searched()).toEqual(want)
        // the rows of an aggregate: every document with no query, Orama's filter with one
        expect(await topHits()).toEqual(want)
        expect(await topHits({ range: { n: { gte: 0 } } })).toEqual(want)
        // the database built again keeps the order: 70 written again, past the floor (64), built at the next search
        const index = new OramaIndex('t', { properties: { n: { type: 'integer' } } }, 1000)
        for (let i = 0; i < 200; i++) index.put(`d${i}`, { n: i })
        const again = Array.from({ length: 70 }, (_, i) => i * 2)
        for (const i of again) index.put(`d${i}`, { n: i })
        const kept = Array.from({ length: 200 }, (_, i) => i).filter((i) => !again.includes(i))
        const order = [...kept, ...again].map((i) => `d${i}`)
        expect([...index.docs.keys()]).toEqual(order)
        expect(index.left).toBe(70)
        expect((await index.search({})).ids).toEqual(order)
        expect(index.left).toBe(0)
    })

    it('leaves out what it replaces, builds the database again past a share of it, and never past the documents', async () => {
        const index = new OramaIndex('t', { properties: { n: { type: 'integer' } } }, 1000)
        for (let i = 0; i < 400; i++) index.put(`d${i}`, { n: i })
        const count = async (n: number) => (await index.search({ where: { p0: { eq: n } } })).count
        // under the floor (64) of the documents an eighth (50), the search leaves them out
        for (let i = 0; i < 60; i++) index.put(`d${i}`, { n: i + 1000 })
        expect(index.left).toBe(60)
        expect(await count(5)).toBe(0)
        expect(await count(1005)).toBe(1)
        expect((await index.search({})).count).toBe(400)
        expect(index.left).toBe(60)
        index.delete('d399')
        for (let i = 60; i < 64; i++) index.put(`d${i}`, { n: i + 1000 })
        expect(index.left).toBe(65)
        // past the floor and an eighth: the next search builds the database of the documents as they are
        expect((await index.search({})).count).toBe(399)
        expect(index.left).toBe(0)
        expect(await count(399)).toBe(0)
        expect(await count(1063)).toBe(1)
        // with no search, a write builds it once the replaced pass the documents
        for (let round = 0; round < 3; round++) {
            for (let i = 0; i < 399; i++) index.put(`d${i}`, { n: i + round })
            expect(index.left).toBeLessThanOrEqual(399)
        }
        expect((await index.search({ where: { and: [{ p0: { gte: 2 } }, { p0: { lte: 400 } }] } })).count).toBe(399)
    })
})
