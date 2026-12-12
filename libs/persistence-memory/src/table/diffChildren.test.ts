import { describe, expect, it } from 'vitest'
import { ConstraintViolationException } from 'wdc-persistence-domain'

import { MemoryTransactionService } from '../transaction/MemoryTransactionService.js'
import { diffChildren } from './diffChildren.js'
import type { MemoryChange } from './MemoryTable.js'

interface EventRow {
    id: string
    visitId: number
    pos: number
    kind: string
    note: string | null
    note_it?: string | null
}

function fixture() {
    const journal: MemoryChange[][] = []
    const tx = new MemoryTransactionService({ onCommit: (changes) => void journal.push([...changes]) })
    const events = tx.table<EventRow, string>('event', (r) => r.id)
    const row = (kind: string, i: number, note: string | null = null): EventRow => ({
        id: `1:${i + 1}`,
        visitId: 1,
        pos: i + 1,
        kind,
        note
    })
    events.insertAll([row('a', 0), { ...row('b', 1, 'x'), note_it: 'ics' }, row('c', 2)])
    const current = () => events.filter((r) => r.visitId === 1).sort((a, b) => a.pos - b.pos)
    const diff = (items: { kind: string; note?: string }[]) =>
        diffChildren({
            table: events,
            oldRows: current(),
            newItems: items,
            write: (item, i) => row(item.kind, i, item.note ?? null)
        })
    return { tx, events, current, diff, journal }
}

describe('diffChildren', () => {
    it('updates the changed positions, leaves the same, inserts and deletes; other columns are kept', async () => {
        const { tx, current, diff, journal } = fixture()
        const result = await tx.required(async () =>
            diff([{ kind: 'a' }, { kind: 'b', note: 'y' }, { kind: 'C' }, { kind: 'd' }])
        )
        expect(result).toEqual({ inserted: 1, updated: 2, deleted: 0 })
        expect(current().map((r) => [r.id, r.kind, r.note, r.note_it])).toEqual([
            ['1:1', 'a', null, undefined],
            ['1:2', 'b', 'y', 'ics'],
            ['1:3', 'C', null, undefined],
            ['1:4', 'd', null, undefined]
        ])
        expect(journal.at(-1)?.map((c) => `${c.op} ${String(c.key)}`)).toEqual([
            'update 1:2',
            'update 1:3',
            'insert 1:4'
        ])
        expect(await tx.required(async () => diff([{ kind: 'a' }]))).toEqual({ inserted: 0, updated: 0, deleted: 3 })
        expect(current().map((r) => r.id)).toEqual(['1:1'])
        expect(diff([])).toEqual({ inserted: 0, updated: 0, deleted: 1 })
    })

    it('is undone with its transaction', async () => {
        const { tx, current, diff } = fixture()
        const before = current()
        await expect(
            tx.required(async () => {
                diff([{ kind: 'z' }])
                throw new Error('rollback')
            })
        ).rejects.toThrow('rollback')
        expect(current()).toEqual(before)
    })
})

describe('MemoryTable.insertAll', () => {
    it('checks the whole batch before writing any row', () => {
        const { events } = fixture()
        const r = (id: string) => ({ id, visitId: 2, pos: 1, kind: 'k', note: null })
        expect(() => events.insertAll([r('2:1'), r('2:1')])).toThrow(ConstraintViolationException)
        expect(() => events.insertAll([r('2:1'), r('1:1')])).toThrow(ConstraintViolationException)
        expect(events.has('2:1')).toBe(false)
        events.unique('kind', (row) => row.kind)
        expect(() =>
            events.insertAll([
                { ...r('2:1'), kind: 'q' },
                { ...r('2:2'), kind: 'q' }
            ])
        ).toThrow(/kind/)
        expect(() => events.insertAll([{ ...r('2:1'), kind: 'a' }])).toThrow(/kind/)
        expect(events.insertAll([{ ...r('2:1'), kind: 'q' }])).toBe(1)
    })
})
