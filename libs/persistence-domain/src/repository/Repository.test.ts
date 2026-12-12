import { describe, expect, it } from 'vitest'

import { InvalidRequestException } from '../exception/BusinessException.js'
import { Page } from '../pagination/Page.js'
import { ProjectionList } from '../projection/ProjectionList.js'
import { deepEquals } from './deepEquals.js'
import { AbstractReadOnlyRepository, AbstractRepository, Repository } from './Repository.js'
import { RowCap } from './RowCap.js'

/** A repository of 10 rows that records the offsets it is asked for. */
class TenRows extends AbstractReadOnlyRepository<string, unknown, number> {
    readonly offsets: number[] = []

    count() {
        return Promise.resolve(10)
    }
    fetch(_criteria: unknown, offset = 0, limit = 0) {
        this.offsets.push(offset)
        const rows = Array.from({ length: 10 }, (_, i) => `row${i}`).slice(offset)
        return Promise.resolve(limit === 0 ? rows : rows.slice(0, limit))
    }
    fetchById() {
        return Promise.resolve(null)
    }
    newProjection() {
        return ''
    }
}

describe('ReadOnlyRepository defaults (port of RepositoryDefaultsTest)', () => {
    it('a page beyond any offset is empty, with the real total — not another page', async () => {
        const repo = new TenRows()
        const page = await repo.fetchPage(null, 4_294_968, RowCap.MAX_ROWS)
        expect(page.items).toEqual([])
        expect(page.totalItems).toBe(10)
        expect(repo.offsets, 'never asked with a wrapped offset').toEqual([])
    })

    it('fetches the page slice with the totals', async () => {
        const repo = new TenRows()
        const page = await repo.fetchPage(null, 1, 4)
        expect(page).toEqual({ items: ['row4', 'row5', 'row6', 'row7'], page: 1, totalPages: 3, totalItems: 10 })
        expect(repo.offsets).toEqual([4])
    })

    it('fetchAndCount asks count and fetch by default, and fetchPage goes through it', async () => {
        const repo = new TenRows()
        expect(await repo.fetchAndCount(null, 8, 5)).toEqual({ items: ['row8', 'row9'], totalItems: 10 })

        // A repository that answers both at once: fetchPage asks it, and nothing else.
        class OneQuestion extends TenRows {
            readonly asked: string[] = []
            override count() {
                this.asked.push('count')
                return super.count()
            }
            override async fetchAndCount(criteria: unknown, offset = 0, limit = 0) {
                this.asked.push('fetchAndCount')
                return { items: await super.fetch(criteria, offset, limit), totalItems: 10 }
            }
        }
        const one = new OneQuestion()
        expect(await one.fetchPage(null, 2, 4)).toEqual({
            items: ['row8', 'row9'],
            page: 2,
            totalPages: 3,
            totalItems: 10
        })
        expect(one.asked).toEqual(['fetchAndCount'])
    })

    it('checks the page first', async () => {
        await expect(new TenRows().fetchPage(null, -1, 10)).rejects.toThrow(InvalidRequestException)
        await expect(new TenRows().fetchPage(null, 0, 0)).rejects.toThrow(InvalidRequestException)
    })
})

describe('Repository.changed', () => {
    interface Row {
        image?: Uint8Array | null
        name?: string | null
        when?: Date | null
    }
    const projection: Row = { image: new Uint8Array(0), name: '~', when: new Date(0) }

    it('a binary field with the same bytes is no change', () => {
        const image = (r: Row) => r.image
        expect(
            Repository.changed({ image: Uint8Array.of(1, 2) }, { image: Uint8Array.of(1, 2) }, projection, image)
        ).toBe(false)
        expect(
            Repository.changed({ image: Uint8Array.of(1, 2) }, { image: Uint8Array.of(1, 3) }, projection, image)
        ).toBe(true)
    })

    it('needs the field projected', () => {
        expect(Repository.changed({ name: 'a' }, { name: 'b' }, {}, (r: Row) => r.name)).toBe(false)
        expect(Repository.changed({ name: 'a' }, { name: 'b' }, { name: null }, (r: Row) => r.name)).toBe(false)
    })

    it('without oldBean every projected field counts, a null clearing it included', () => {
        expect(Repository.changed({ name: null }, null, projection, (r: Row) => r.name)).toBe(true)
        expect(Repository.changed({ name: null }, { name: 'x' }, projection, (r: Row) => r.name)).toBe(true)
        expect(Repository.changed({ name: null }, {}, projection, (r: Row) => r.name)).toBe(false)
    })

    it('compares dates by instant', () => {
        const when = (r: Row) => r.when
        expect(Repository.changed({ when: new Date(5) }, { when: new Date(5) }, projection, when)).toBe(false)
        expect(Repository.changed({ when: new Date(5) }, { when: new Date(6) }, projection, when)).toBe(true)
        expect(AbstractRepository.changed({ when: new Date(5) }, { when: new Date(6) }, projection, when)).toBe(true)
    })
})

describe('AbstractRepository.insertOrUpdate', () => {
    class Recorder extends AbstractRepository<{ id?: number }, unknown, number> {
        calls: string[] = []
        count = () => Promise.resolve(0)
        fetch = () => Promise.resolve([])
        fetchById = () => Promise.resolve(null)
        newProjection = () => ({ id: 1 })
        insert() {
            this.calls.push('insert')
            return Promise.resolve(true)
        }
        update(_n: unknown, old?: unknown, projection?: unknown) {
            this.calls.push(`update:${old !== undefined}:${projection === undefined}`)
            return Promise.resolve(true)
        }
        delete = () => Promise.resolve(0)
    }

    it('inserts without an old bean, updates with one', async () => {
        const repo = new Recorder()
        await repo.insertOrUpdate({ id: 1 })
        await repo.insertOrUpdate({ id: 1 }, null)
        await repo.insertOrUpdate({ id: 1 }, { id: 1 })
        expect(repo.calls).toEqual(['insert', 'insert', 'update:true:true'])
    })
})

describe('deepEquals', () => {
    it('handles the bean value kinds', () => {
        expect(deepEquals(null, undefined)).toBe(true)
        expect(deepEquals(0, null)).toBe(false)
        expect(deepEquals(NaN, NaN)).toBe(true)
        expect(deepEquals('a', 'a')).toBe(true)
        expect(deepEquals(1, '1')).toBe(false)
        expect(deepEquals([1, [2, new Date(3)]], [1, [2, new Date(3)]])).toBe(true)
        expect(deepEquals([1, 2], [1, 2, 3])).toBe(false)
        expect(deepEquals({ a: 1, b: undefined }, { a: 1 })).toBe(true)
        expect(deepEquals({ a: 1 }, { a: 2 })).toBe(false)
        expect(deepEquals(new Set([1, 2]), new Set([2, 1]))).toBe(true)
        expect(deepEquals(new Map([[1, { x: 1 }]]), new Map([[1, { x: 1 }]]))).toBe(true)
        expect(deepEquals(new Map([[1, 1]]), new Map([[1, 2]]))).toBe(false)
        expect(deepEquals(Uint8Array.of(1), Int8Array.of(1))).toBe(false)
        expect(deepEquals(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer)).toBe(true)
    })

    it('tolerates cycles', () => {
        const a: Record<string, unknown> = { x: 1 }
        a.self = a
        const b: Record<string, unknown> = { x: 1 }
        b.self = b
        expect(deepEquals(a, b)).toBe(true)
    })
})

describe('RowCap', () => {
    it('checkSlice', () => {
        expect(() => RowCap.checkSlice(0, 0)).not.toThrow()
        expect(() => RowCap.checkSlice(5, RowCap.MAX_ROWS)).not.toThrow()
        expect(() => RowCap.checkSlice(-1, 0)).toThrow("'offset' must not be negative")
        expect(() => RowCap.checkSlice(0, -1)).toThrow("'limit' must not be negative")
        expect(() => RowCap.checkSlice(0, 1001)).toThrow('limit above the maximum of 1000 rows')
        expect(() => RowCap.checkSlice(0.5, 1)).toThrow(InvalidRequestException)
    })

    it('queryLimit asks one row past the cap when there is no limit', () => {
        expect(RowCap.queryLimit(0, 0)).toBe(1001)
        expect(RowCap.queryLimit(0, 20)).toBe(20)
    })

    it('fetched refuses an unlimited query that went past the cap', () => {
        const many = Array.from({ length: 1001 }, (_, i) => i)
        expect(() => RowCap.fetched(0, many)).toThrow(InvalidRequestException)
        expect(RowCap.fetched(0, many.slice(0, 1000))).toHaveLength(1000)
        expect(RowCap.fetched(1001, many)).toBe(many)
    })

    it('checkPage', () => {
        expect(() => RowCap.checkPage(0, 1)).not.toThrow()
        expect(() => RowCap.checkPage(-1, 10)).toThrow('page must not be negative')
        expect(() => RowCap.checkPage(0, 0)).toThrow('pageSize must be between 1 and 1000')
        expect(() => RowCap.checkPage(0, 1001)).toThrow(InvalidRequestException)
    })

    it('requireLimit', () => {
        expect(() => RowCap.requireLimit(null, 'items', 50)).not.toThrow()
        expect(() => RowCap.requireLimit([], 'items', 50)).not.toThrow()
        expect(() => RowCap.requireLimit([{}], 'items', 50)).toThrow(
            "the collection 'items' must be asked with a limit (at most 50)"
        )
        expect(() => RowCap.requireLimit(new ProjectionList({}), 'items', 50)).toThrow(InvalidRequestException)
        expect(() => RowCap.requireLimit(new ProjectionList({}).withLimit(0), 'items', 50)).toThrow(
            InvalidRequestException
        )
        expect(() => RowCap.requireLimit(new ProjectionList({}).withLimit(51), 'items', 50)).toThrow(
            "the 'limit' of the collection 'items' must be at most 50"
        )
        expect(() => RowCap.requireLimit(new ProjectionList({}).withLimit(50), 'items', 50)).not.toThrow()
    })
})

describe('Page.of', () => {
    it('computes the total pages and copies the items', () => {
        const items = [1, 2]
        const page = Page.of(items, 0, 2, 5)
        items.push(3)
        expect(page).toEqual({ items: [1, 2], page: 0, totalPages: 3, totalItems: 5 })
        expect(Page.of([], 0, 0, 5).totalPages).toBe(0)
        expect(Object.isFrozen(page.items)).toBe(true)
    })
})
