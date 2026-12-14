import { describe, expect, it } from 'vitest'

import { InvalidRequestException, ResultTooLargeException } from '../exception/BusinessException.js'
import { AbstractReadOnlyRepository, ReadOnlyRepository, type StreamOptions } from '../repository/Repository.js'
import { RowCap } from '../repository/RowCap.js'
import { Cursor } from './Cursor.js'

/** A repository of `size` rows, which records the slices it is asked for and can grow. */
class Rows extends AbstractReadOnlyRepository<string, unknown, number> {
    readonly asked: string[] = []
    constructor(public size: number) {
        super()
    }
    count() {
        this.asked.push('count')
        return Promise.resolve(this.size)
    }
    fetch(_criteria: unknown, offset = 0, limit = 0) {
        this.asked.push(`fetch ${offset}+${limit}`)
        const rows = Array.from({ length: this.size }, (_, i) => `row${i}`).slice(offset)
        return Promise.resolve(limit === 0 ? rows : rows.slice(0, limit))
    }
    fetchById() {
        return Promise.resolve(null)
    }
    newProjection() {
        return ''
    }
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = []
    for await (const item of items) out.push(item)
    return out
}

describe('Cursor', () => {
    it('round-trips the values under its signature, any text included', () => {
        const values = ['São Paulo — ação', 12.5, -3, true, null, '"quoted" \\ /', '🍰']
        const cursor = Cursor.encode('sig', values)
        expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
        expect(Cursor.decode(cursor, 'sig', values.length)).toEqual(values)
    })

    it('refuses a cursor of another order, of another length, or that is not one', () => {
        const cursor = Cursor.encode('sig', [1, 'a'])
        expect(() => Cursor.decode(cursor, 'other', 2)).toThrow(/another order/)
        expect(() => Cursor.decode(cursor, 'sig', 3)).toThrow(/another order/)
        for (const bad of ['', 'x', '!!!!', cursor.slice(0, -3), Cursor.encode('sig', []).replace(/^./, 'A')]) {
            expect(() => Cursor.decode(bad, 'sig', 2), bad).toThrow(InvalidRequestException)
        }
        // valid base64url and JSON ({"a":1}), but not a cursor
        expect(() => Cursor.decode('eyJhIjoxfQ', 'sig', 1)).toThrow(/not one this backend wrote/)
    })

    it('signs a text the same way every time, and differently from another', () => {
        expect(Cursor.signature('ORDER BY name ASC')).toBe(Cursor.signature('ORDER BY name ASC'))
        expect(Cursor.signature('ORDER BY name ASC')).not.toBe(Cursor.signature('ORDER BY name DESC'))
        expect(Cursor.signature('')).toMatch(/^[0-9a-z]+$/)
    })
})

describe('the default fetchAfter and stream', () => {
    it('fetchAfter walks the rows by offset, and says when none is left', async () => {
        const repo = new Rows(5)
        const first = await repo.fetchAfter(null, null, 2)
        expect(first.items).toEqual(['row0', 'row1'])
        const second = await repo.fetchAfter(null, first.next, 2)
        expect(second.items).toEqual(['row2', 'row3'])
        const third = await repo.fetchAfter(null, second.next, 2)
        expect(third).toEqual({ items: ['row4'], next: null })
        expect(repo.asked).toEqual(['fetch 0+2', 'fetch 2+2', 'fetch 4+2'])
    })

    it('fetchAfter refuses a step out of 1 to the cap, and a cursor it did not write', async () => {
        const repo = new Rows(5)
        for (const limit of [0, -1, 1.5, 1001]) {
            await expect(repo.fetchAfter(null, null, limit), String(limit)).rejects.toThrow(InvalidRequestException)
        }
        await expect(repo.fetchAfter(null, Cursor.encode('other', [2]), 2)).rejects.toThrow(/another order/)
        await expect(repo.fetchAfter(null, Cursor.encode('offset', [-1]), 2)).rejects.toThrow(InvalidRequestException)
        await expect(repo.fetchAfter(null, Cursor.encode('offset', ['2']), 2)).rejects.toThrow(InvalidRequestException)
    })

    it('stream reads every row in steps, after checking the count against max', async () => {
        const repo = new Rows(5)
        expect(await all(repo.stream(null, { max: 5, batch: 2 }))).toEqual(['row0', 'row1', 'row2', 'row3', 'row4'])
        expect(repo.asked).toEqual(['count', 'fetch 0+2', 'fetch 2+2', 'fetch 4+2'])
    })

    it('stream: steps cut at the largest step the reading takes — MAX_ROWS by default, more when given', async () => {
        const repo = new Rows(2500)
        await all(repo.stream(null, { max: 2500, batch: 2000 }))
        expect(repo.asked).toEqual(['count', 'fetch 0+1000', 'fetch 1000+1000', 'fetch 2000+501'])

        const steps: number[] = []
        const larger = {
            count: async () => 2500,
            fetchAfter: async (_: null, cursor: string | null, limit: number) => {
                steps.push(limit)
                const from = cursor === null ? 0 : Number(cursor)
                const items = Array.from({ length: Math.max(0, Math.min(limit, 2500 - from)) }, (_, i) => from + i)
                return { items, next: from + items.length < 2500 ? String(from + items.length) : null }
            }
        }
        const read: number[] = []
        for await (const n of ReadOnlyRepository.stream(larger, null, { max: 2500, batch: 2000 }, RowCap.MAX_BATCH)) {
            read.push(n)
        }
        expect(read).toHaveLength(2500)
        expect(steps).toEqual([2000, 501])
    })

    it('stream refuses before the first row when more than max match, and when rows grow past it', async () => {
        const repo = new Rows(5)
        await expect(all(repo.stream(null, { max: 4 }))).rejects.toThrow(ResultTooLargeException)
        expect(repo.asked).toEqual(['count'])

        // rows written between the count and the reading
        class Growing extends Rows {
            override async count() {
                const n = await super.count()
                this.size += 3
                return n
            }
        }
        const read: string[] = []
        const growing = new Growing(5)
        await expect(
            (async () => {
                for await (const row of growing.stream(null, { max: 5, batch: 2 })) read.push(row)
            })()
        ).rejects.toThrow(ResultTooLargeException)
        expect(read).toEqual(['row0', 'row1', 'row2', 'row3', 'row4'])
    })

    it('stream refuses a max that is not a positive integer, and a batch out of 1 to the cap of a batch', async () => {
        const repo = new Rows(5)
        const refused: StreamOptions[] = [
            { max: 0 },
            { max: 2.5 },
            { first: 0 },
            { max: 10, batch: 0 },
            { max: 10, batch: RowCap.MAX_BATCH + 1 },
            { max: 10, first: 2 } as unknown as StreamOptions,
            {} as StreamOptions
        ]
        for (const options of refused) {
            await expect(all(repo.stream(null, options)), JSON.stringify(options)).rejects.toThrow(
                InvalidRequestException
            )
        }
    })

    it('stream with first reads only the first rows of the order, without a count', async () => {
        const repo = new Rows(5)
        expect(await all(repo.stream(null, { first: 3, batch: 2 }))).toEqual(['row0', 'row1', 'row2'])
        expect(repo.asked).toEqual(['fetch 0+2', 'fetch 2+1'])
        const fewer = new Rows(2)
        expect(await all(fewer.stream(null, { first: 3 }))).toEqual(['row0', 'row1'])
    })

    it('the default stream reads a batch above the cap of a step in steps of the cap', async () => {
        const repo = new Rows(2500)
        const rows = await all(repo.stream(null, { max: 3000, batch: RowCap.MAX_BATCH }))
        expect(rows).toHaveLength(2500)
        expect(repo.asked).toEqual(['count', 'fetch 0+1000', 'fetch 1000+1000', 'fetch 2000+1000'])
    })
})
