/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { beforeAll, describe, expect, it } from 'vitest'
import { InvalidRequestException, ProjectionValues, UnsupportedOperationException } from 'wdc-persistence-domain'
import {
    DocElementBuilder,
    DocMappingBuilder,
    EsCriterionTranslator as T,
    type DocQuery,
    type DocSort,
    type EsExecutor,
    type EsQuery
} from 'wdc-persistence-elastic'

import { oramaExecutor } from './OramaExecutor.js'

// The criteria and the order over a nested list, over Orama: an element must match the whole clause (the conditions
// on one element, not across elements), and the order reads the elements that match, by a mode. Every answer is
// checked against the same computation in JavaScript. Synthetic domain: products with their stock level per unit.

const PV = ProjectionValues.INSTANCE

interface Level {
    unitId?: number
    quantity?: number
    minimum?: number
    status?: string
    note?: string
}

interface Item {
    id?: string
    name?: string
    levels?: Level[]
}

// prettier-ignore
const LEVEL = new DocElementBuilder<Level>()
    .setBeanFactory(() => ({}))
    .addI32('unitId',   'unit_id')
    .addI32('quantity')
    .addI32('minimum')
    .addStr('status')
    .addStr('note',     'note', { words: 'note.words', sort: 'note.sort' })
    .build()

function itemDocs(executor: EsExecutor): DocQuery<Item> {
    // prettier-ignore
    return new DocMappingBuilder<Item>()
        .setIndex('items')
        .setBeanFactory(() => ({}))
        .setExecutor(() => executor)
        .setId('id')
        .addStr       ('id')
        .addStr       ('name')
        .addNestedList('levels', LEVEL)
        .build()
}

const STATUSES = ['OK', 'LOW', 'OUT']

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

/** `count` items with up to `units` levels, one per unit, some units without one, some items with none. */
function makeItems(count: number, units: number): Item[] {
    const next = random(7)
    return Array.from({ length: count }, (_, i) => {
        const levels: Level[] = []
        for (let u = 1; u <= units; u++) {
            if (i % 9 === 0 || next() < 0.15) continue
            levels.push({
                unitId: u,
                quantity: Math.floor(next() * 20),
                minimum: Math.floor(next() * 8),
                status: STATUSES[Math.floor(next() * STATUSES.length)]!,
                note: next() < 0.3 ? 'Prateleira São José' : 'depósito'
            })
        }
        return { id: `p${String(i).padStart(5, '0')}`, name: `Item ${i}`, levels }
    })
}

type Mode = 'min' | 'max' | 'sum' | 'avg'

function reduce(values: number[], mode: Mode): number | null {
    if (values.length === 0) return null
    const sum = values.reduce((a, b) => a + b, 0)
    return mode === 'min'
        ? Math.min(...values)
        : mode === 'max'
          ? Math.max(...values)
          : mode === 'sum'
            ? sum
            : sum / values.length
}

/** The ids in SQL's order of `(SELECT agg(field) … WHERE unit = u)`, its NULLs placed (or COALESCE), then the id. */
function expectedOrder(
    items: readonly Item[],
    field: 'quantity' | 'minimum',
    unit: number,
    desc: boolean,
    mode: Mode,
    missing?: number,
    nulls?: 'first' | 'last'
): string[] {
    const last = (nulls ?? (desc ? 'first' : 'last')) === 'last'
    return items
        .map((item) => ({
            id: item.id!,
            key:
                reduce(
                    (item.levels ?? []).filter((l) => l.unitId === unit).map((l) => l[field]!),
                    mode
                ) ??
                missing ??
                null
        }))
        .sort((a, b) => {
            if (a.key === null || b.key === null) {
                if (a.key !== b.key) return (a.key === null) === last ? 1 : -1
            } else if (a.key !== b.key) {
                return desc ? b.key - a.key : a.key - b.key
            }
            return a.id < b.id ? -1 : 1
        })
        .map((k) => k.id)
}

async function walk(DOCS: DocQuery<Item>, where: EsQuery | null, orderBy: DocSort[], limit: number) {
    const seen: (string | undefined)[] = []
    let after: string | null = null
    do {
        const step: Awaited<ReturnType<typeof DOCS.fetchAfter>> = await DOCS.fetchAfter({ id: PV.str }, where, {
            orderBy,
            after,
            limit
        })
        seen.push(...step.items.map((i) => i.id))
        after = step.next
    } while (after !== null)
    return seen
}

describe('Orama: nested lists', () => {
    const items = makeItems(120, 4)
    let DOCS: DocQuery<Item>
    beforeAll(async () => {
        DOCS = itemDocs(oramaExecutor())
        await DOCS.createIndex()
        await DOCS.bulk(items.map((i) => ({ insert: i })))
    })
    const levels = () => DOCS.nested('levels')
    const ofUnit = (unit: number) => ({ term: { 'levels.unit_id': unit } })
    const ids = (found: readonly Item[]) => found.map((i) => i.id)
    const all = { limit: 1000 }
    const having = (test: (l: Level) => boolean) => items.filter((i) => (i.levels ?? []).some(test)).map((i) => i.id)

    it('a criterion matches by one element, not across elements', async () => {
        const where = levels().where(T.and([ofUnit(2), { term: { 'levels.status': 'LOW' } }]))
        const want = having((l) => l.unitId === 2 && l.status === 'LOW')
        expect(ids(await DOCS.fetch({ id: PV.str }, where, all))).toEqual(want)
        // across elements, more would match: a level of unit 2, and another one LOW
        const across = items.filter(
            (i) => (i.levels ?? []).some((l) => l.unitId === 2) && (i.levels ?? []).some((l) => l.status === 'LOW')
        )
        expect(across.length).toBeGreaterThan(want.length)
        // ranges, lists, presence and words inside the element
        const many = levels().where(
            T.and([
                { terms: { 'levels.unit_id': [1, 3] } },
                { range: { 'levels.quantity': { gte: 5, lt: 15 } } },
                { exists: { field: 'levels.minimum' } },
                { match: { 'levels.note.words': { query: 'sao jos', operator: 'and' } } }
            ])
        )
        expect(ids(await DOCS.fetch({ id: PV.str }, many, all))).toEqual(
            having(
                (l) =>
                    (l.unitId === 1 || l.unitId === 3) &&
                    l.quantity! >= 5 &&
                    l.quantity! < 15 &&
                    l.note === 'Prateleira São José'
            )
        )
        // a folded prefix on the element's folded subfield
        const prefix = levels().where({ prefix: { 'levels.note.sort': { value: 'prat' } } })
        expect(ids(await DOCS.fetch({ id: PV.str }, prefix, all))).toEqual(having((l) => l.note!.startsWith('Prat')))
        expect(await DOCS.fetchCount(levels().any())).toBe(items.filter((i) => (i.levels ?? []).length > 0).length)
    })

    it('inside a bool: must, should and must_not, each over its own element', async () => {
        const low = levels().where(T.and([ofUnit(1), { term: { 'levels.status': 'LOW' } }]))!
        const out = levels().where(T.and([ofUnit(2), { term: { 'levels.status': 'OUT' } }]))!
        const has = (i: Item, unit: number, status: string) =>
            (i.levels ?? []).some((l) => l.unitId === unit && l.status === status)
        const pick = (test: (i: Item) => boolean) => items.filter(test).map((i) => i.id)
        expect(ids(await DOCS.fetch({ id: PV.str }, { bool: { should: [low, out] } }, all))).toEqual(
            pick((i) => has(i, 1, 'LOW') || has(i, 2, 'OUT'))
        )
        expect(ids(await DOCS.fetch({ id: PV.str }, { bool: { filter: [low], must_not: [out] } }, all))).toEqual(
            pick((i) => has(i, 1, 'LOW') && !has(i, 2, 'OUT'))
        )
        // a must_not inside the element: a level of unit 3 that is not OK
        const notOk = levels().where({ bool: { filter: [ofUnit(3)], must_not: [{ term: { 'levels.status': 'OK' } }] } })
        expect(ids(await DOCS.fetch({ id: PV.str }, notOk, all))).toEqual(
            pick((i) => (i.levels ?? []).some((l) => l.unitId === 3 && l.status !== 'OK'))
        )
        // a field of the elements outside a nested matches nothing, as in Elasticsearch
        expect(await DOCS.fetchCount({ term: { 'levels.status': 'LOW' } })).toBe(0)
    })

    it('the order by a field of the elements that match: every mode, the missing, both directions, the cursor', async () => {
        let cases = 0
        for (const desc of [false, true]) {
            for (const mode of ['min', 'max', 'sum', 'avg'] as const) {
                for (const variant of [{}, { missing: 0 }, { nulls: 'first' as const }, { nulls: 'last' as const }]) {
                    const missing = 'missing' in variant ? variant.missing : undefined
                    const nulls = 'nulls' in variant ? variant.nulls : undefined
                    let sort = (desc ? levels().desc : levels().asc)('quantity', { where: ofUnit(2), mode, missing })
                    if (nulls === 'first') sort = sort.nullsFirst()
                    if (nulls === 'last') sort = sort.nullsLast()
                    const want = expectedOrder(items, 'quantity', 2, desc, mode, missing, nulls)
                    const what = `${desc ? 'desc' : 'asc'} ${mode} ${JSON.stringify(variant)}`
                    expect(ids(await DOCS.fetch({ id: PV.str }, null, { ...all, orderBy: [sort] })), what).toEqual(want)
                    expect(await walk(DOCS, null, [sort], 7), `${what}, by the cursor`).toEqual(want)
                    cases++
                }
            }
        }
        expect(cases).toBe(32)
        // two keys over the same unit, with the stock filtered by the unit's status
        const where = levels().where(T.and([ofUnit(1), { terms: { 'levels.status': ['LOW', 'OUT'] } }]))
        const orderBy = [
            levels().asc('quantity', { where: ofUnit(1), mode: 'sum', missing: 0 }),
            levels().desc('minimum', { where: ofUnit(1) })
        ]
        const chosen = new Set(having((l) => l.unitId === 1 && (l.status === 'LOW' || l.status === 'OUT')))
        const level1 = (i: Item) => (i.levels ?? []).find((l) => l.unitId === 1)
        const want = items
            .filter((i) => chosen.has(i.id))
            .sort(
                (a, b) =>
                    level1(a)!.quantity! - level1(b)!.quantity! ||
                    level1(b)!.minimum! - level1(a)!.minimum! ||
                    (a.id! < b.id! ? -1 : 1)
            )
            .map((i) => i.id)
        expect(await walk(DOCS, where, orderBy, 5)).toEqual(want)
        // a stream, in the same order
        const streamed: (string | undefined)[] = []
        for await (const i of DOCS.stream({ id: PV.str }, where, { max: 1000, batch: 4, orderBy })) streamed.push(i.id)
        expect(streamed).toEqual(want)
    })

    it('refused by name: the elements read by criteria (inner_hits), an order that does not name its list', async () => {
        const executor = oramaExecutor()
        const docs = itemDocs(executor)
        await docs.createIndex()
        await expect(
            executor.search({
                index: 'items',
                query: { nested: { path: 'levels', query: { match_all: {} }, inner_hits: { size: 2 } } }
            })
        ).rejects.toThrow(UnsupportedOperationException)
        await expect(
            executor.search({ index: 'items', sort: [{ 'levels.quantity': { order: 'asc' } }] })
        ).rejects.toThrow(InvalidRequestException)
        await expect(
            executor.search({
                index: 'items',
                sort: [{ 'levels.quantity': { order: 'asc', nested: { path: 'levels', max_children: 2 } as never } }]
            })
        ).rejects.toThrow(/max_children/)
        await expect(
            executor.search({ index: 'items', query: { nested: { path: 'name', query: { match_all: {} } } } })
        ).rejects.toThrow(InvalidRequestException)
        await expect(
            executor.search({
                index: 'items',
                query: { nested: { path: 'levels', query: { ids: { values: ['x'] } } } }
            })
        ).rejects.toThrow(/ids inside the nested list levels/)
    })
})

describe('Orama: nested lists, the size of a unit', () => {
    it('5000 products with 4 levels: a unit filtered by status, ordered by its stock, a step of the cursor', async () => {
        const items = makeItems(5000, 4)
        const DOCS = itemDocs(oramaExecutor({ maxDocuments: 5000 }))
        await DOCS.createIndex()
        const heap = process.memoryUsage().heapUsed
        let t = performance.now()
        await DOCS.bulk(items.map((i) => ({ insert: i })))
        const indexed = performance.now() - t
        const levels = DOCS.nested('levels')
        const unit = { term: { 'levels.unit_id': 3 } }
        const where = levels.where(T.and([unit, { term: { 'levels.status': 'LOW' } }]))
        const orderBy = [levels.asc('quantity', { where: unit, mode: 'sum', missing: 0 })]
        t = performance.now()
        const first = await DOCS.fetchAfter({ id: PV.str }, where, { orderBy, limit: 50 })
        const step = performance.now() - t
        t = performance.now()
        const page = await DOCS.fetch({ id: PV.str }, null, { orderBy, limit: 50 })
        const ordered = performance.now() - t
        const used = (process.memoryUsage().heapUsed - heap) / 2 ** 20
        const chosen = new Set(
            items.filter((i) => (i.levels ?? []).some((l) => l.unitId === 3 && l.status === 'LOW')).map((i) => i.id)
        )
        expect(first.items.map((i) => i.id)).toEqual(
            expectedOrder(items, 'quantity', 3, false, 'sum', 0)
                .filter((id) => chosen.has(id))
                .slice(0, 50)
        )
        expect(page.map((i) => i.id)).toEqual(expectedOrder(items, 'quantity', 3, false, 'sum', 0).slice(0, 50))
        console.info(
            `orama nested, 5000 × 4: indexed in ${indexed.toFixed(0)} ms, ~${used.toFixed(0)} MB of heap; ` +
                `a filtered step of 50 in ${step.toFixed(0)} ms, a page of the whole order in ${ordered.toFixed(0)} ms`
        )
        // loose bounds: a regression by an order of magnitude fails, a slow machine does not
        expect(step).toBeLessThan(2000)
        expect(ordered).toBeLessThan(2000)
    }, 60_000)
})
