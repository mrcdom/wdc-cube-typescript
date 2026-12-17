/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { describe, expect, it } from 'vitest'
import { Words } from 'wdc-persistence-domain'
import { DocMappingBuilder, type DocQuery } from 'wdc-persistence-elastic'

import { FoldedIndex } from './FoldedIndex.js'
import { oramaExecutor } from './OramaExecutor.js'

// The folded patterns over the index of folded values, against the same test over every document in JavaScript, while
// the documents are written, written again and deleted.

interface Item {
    id?: string
    name?: string
    tags?: string[]
}

const PARTS = ['Água', 'agua', 'ração', 'RAÇÃO', 'gato', 'Gatão', 'ão', 'a', 'ab', 'ç', 'São Paulo', '', 'x', 'ñandú']

/** A pseudo-random sequence, the same at every run. */
function random(seed: number): () => number {
    let s = seed
    return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648
}

function itemsOf(next: () => number, n: number): Item[] {
    const pick = <T>(of: readonly T[]) => of[Math.floor(next() * of.length)]!
    return Array.from({ length: n }, (_, i) => {
        const name = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(PARTS)).join(pick([' ', '', '-']))
        const item: Item = { id: `i${i}` }
        if (next() < 0.9) item.name = name
        if (next() < 0.5) item.tags = Array.from({ length: Math.floor(next() * 3) }, () => pick(PARTS))
        return item
    })
}

/** The documents whose values, folded, pass the test: what the index answers. */
function expected(items: ReadonlyMap<string, Item>, of: (item: Item) => unknown, test: (folded: string) => boolean) {
    const out: string[] = []
    for (const [id, item] of items) {
        const raw = of(item)
        const values = (Array.isArray(raw) ? raw : [raw]).filter((v) => v !== undefined && v !== null)
        if (values.some((v) => test(Words.fold(String(v))))) out.push(id)
    }
    return out.sort()
}

const ASKED = ['', 'a', 'ag', 'agu', 'agua', 'gat', 'racao', 'ao', 'sao p', 'c', 'nandu', 'zzz', 'a-g', 'ua g']

describe('FoldedIndex', () => {
    it('answers the prefixes and the texts inside as the test over every value, through the writes', () => {
        const next = random(7)
        const index = new FoldedIndex('name')
        const held = new Map<string, Item>()
        const check = () => {
            for (const asked of ASKED) {
                expect(index.startingWith(asked).sort()).toEqual(
                    expected(
                        held,
                        (i) => i.name,
                        (f) => f.startsWith(asked)
                    )
                )
                expect(index.containing(asked).sort()).toEqual(
                    expected(
                        held,
                        (i) => i.name,
                        (f) => f.includes(asked)
                    )
                )
            }
        }
        for (const item of itemsOf(next, 300)) {
            index.set(item.id!, item)
            held.set(item.id!, item)
        }
        check()
        // written again, deleted, written anew: the values no document holds any more are dropped
        for (let round = 0; round < 6; round++) {
            for (const item of itemsOf(next, 300)) {
                if (next() < 0.3) {
                    index.delete(item.id!)
                    held.delete(item.id!)
                } else {
                    index.set(item.id!, item)
                    held.set(item.id!, item)
                }
            }
            check()
        }
    })
})

describe('Orama: the folded patterns, through the writes', () => {
    it('a prefix and a *text* over a folded subfield, on a field and on a list, as the test over every document', async () => {
        const executor = oramaExecutor()
        // prettier-ignore
        const DOCS: DocQuery<Item> = new DocMappingBuilder<Item>()
            .setIndex('items')
            .setBeanFactory(() => ({}))
            .setExecutor(() => executor)
            .setId('id')
            .addStr    ('id')
            .addStr    ('name', 'name', { sort: 'name.sort' })
            .addStrList('tags', 'tags', { fold: 'tags.fold' })
            .build()
        await DOCS.createIndex()
        const next = random(11)
        const held = new Map<string, Item>()
        const check = async () => {
            for (const asked of ASKED) {
                const found = async (query: object) =>
                    (await DOCS.fetch(null, query, { limit: 1000 })).map((i) => i.id!).sort()
                const contains = { wildcard: { 'name.sort': { value: `*${asked}*` } } }
                expect(await found(contains)).toEqual(
                    expected(
                        held,
                        (i) => i.name,
                        (f) => f.includes(asked)
                    )
                )
                const starts = { prefix: { 'tags.fold': { value: asked } } }
                expect(await found(starts)).toEqual(
                    expected(
                        held,
                        (i) => i.tags,
                        (f) => f.startsWith(asked)
                    )
                )
            }
        }
        const first = itemsOf(next, 200)
        await DOCS.bulk(first.map((item) => ({ insert: item })))
        for (const item of first) held.set(item.id!, item)
        await check()
        for (let round = 0; round < 3; round++) {
            for (const item of itemsOf(next, 200).filter(() => next() < 0.3)) {
                if (next() < 0.3) {
                    await DOCS.deleteById(item.id!)
                    held.delete(item.id!)
                } else {
                    await DOCS.save(item)
                    held.set(item.id!, item)
                }
            }
            await check()
        }
    })
})
