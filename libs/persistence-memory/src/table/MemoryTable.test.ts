import { describe, expect, it } from 'vitest'
import { ConstraintViolationException } from 'wdc-persistence-domain'

import { type MemoryChange, MemoryTable } from './MemoryTable.js'

interface Row {
    id: number
    name: string | null
    at?: Date
}

const table = () => new MemoryTable<Row>({ name: 'row', key: (r) => r.id })

describe('MemoryTable', () => {
    it('stores copies, by key, in insertion order', () => {
        const t = table()
        const row = { id: 1, name: 'a', at: new Date(0) }
        t.insert(row)
        t.insert({ id: 2, name: 'b' })
        row.name = 'changed'
        row.at.setTime(5)
        expect(t.get(1)).toEqual({ id: 1, name: 'a', at: new Date(0) })
        expect([...t.rows()].map((r) => r.id)).toEqual([1, 2])
        expect(t.size).toBe(2)
    })

    it('refuses a missing or duplicate key', () => {
        const t = table()
        t.insert({ id: 1, name: 'a' })
        expect(() => t.insert({ id: 1, name: 'b' })).toThrow(ConstraintViolationException)
        expect(() => t.insert({ id: null as unknown as number, name: 'b' })).toThrow(ConstraintViolationException)
    })

    it('updates, patches and deletes; false when the row is not there', () => {
        const t = table()
        t.insert({ id: 1, name: 'a' })
        expect(t.update({ id: 1, name: 'b' })).toBe(true)
        expect(t.patch(1, { name: 'c' })).toBe(true)
        expect(t.get(1)?.name).toBe('c')
        expect(() => t.patch(1, { id: 2 })).toThrow(ConstraintViolationException)
        expect(t.update({ id: 9, name: 'x' })).toBe(false)
        expect(t.patch(9, { name: 'x' })).toBe(false)
        expect(t.delete(1)).toBe(true)
        expect(t.delete(1)).toBe(false)
    })

    it('counts versions and keeps a sequence', () => {
        const t = table()
        const v0 = t.version
        expect(t.nextId()).toBe(1)
        t.insert({ id: 10, name: 'a' })
        expect(t.nextId()).toBe(11)
        t.delete(10)
        expect(t.version).toBe(v0 + 2)
        expect(t.sequence).toBe(11)
    })

    it('indexes on demand, following the writes; null is not indexed; dates by instant', () => {
        const t = table()
        const byName = t.index((r) => r.name)
        const byDate = t.index((r) => r.at)
        t.insert({ id: 1, name: 'a', at: new Date(7) })
        t.insert({ id: 2, name: 'a' })
        t.insert({ id: 3, name: null })
        expect(byName.keys('a')).toEqual([1, 2])
        expect(byName.keys(null)).toEqual([])
        expect(byDate.get(new Date(7)).map((r) => r.id)).toEqual([1])
        t.patch(1, { name: 'b' })
        expect(byName.keys('a')).toEqual([2])
    })

    it('unique constraints ignore null and the row itself', () => {
        const t = table().unique('name', (r) => r.name)
        t.insert({ id: 1, name: 'a' })
        t.insert({ id: 2, name: null })
        t.insert({ id: 3, name: null })
        expect(() => t.insert({ id: 4, name: 'a' })).toThrow(/name already exists/)
        expect(t.update({ id: 1, name: 'a' })).toBe(true)
        expect(() => t.patch(2, { name: 'a' })).toThrow(ConstraintViolationException)
        expect(t.size).toBe(3)
    })

    it('filters and deletes by predicate', () => {
        const t = table()
        for (let id = 1; id <= 4; id++) t.insert({ id, name: id % 2 ? 'odd' : 'even' })
        expect(t.filter((r) => r.name === 'odd').map((r) => r.id)).toEqual([1, 3])
        expect(t.deleteWhere((r) => r.name === 'odd')).toBe(2)
        expect([...t.rows()].map((r) => r.id)).toEqual([2, 4])
    })

    it('loads, snapshots and replays a journal without a tracker', () => {
        const t = table()
        const writes: MemoryChange[] = []
        t.trackedBy({
            write(change, apply) {
                writes.push(change)
                apply()
            }
        })
        t.load([{ id: 5, name: 'a' }])
        expect(writes).toEqual([])
        expect(t.sequence).toBe(5)
        t.insert({ id: 6, name: 'b' })
        t.patch(5, { name: 'c' })
        t.delete(6)
        expect(writes.map((w) => w.op)).toEqual(['insert', 'update', 'delete'])
        expect(writes[1]).toMatchObject({ table: 'row', key: 5, row: { name: 'c' }, previous: { name: 'a' } })

        const copy = table()
        copy.load([{ id: 5, name: 'a' }])
        for (const w of writes) copy.replay(w)
        copy.replay({ table: 'other', op: 'delete', key: 5 })
        expect(copy.snapshot()).toEqual(t.snapshot())
        const snap = t.snapshot()
        snap[0].name = 'x'
        expect(t.get(5)?.name).toBe('c')
    })
})
