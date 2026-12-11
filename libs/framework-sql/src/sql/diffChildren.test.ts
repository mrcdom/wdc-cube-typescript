import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { CLINIC_DDL, CLINIC_SEED, EN_PHONE, EN_TAG } from '../test-fixtures/clinic.js'
import { diffChildren, sameValue } from './diffChildren.js'
import { row, val } from './Field.js'
import { insertInto, select, type SqlExecutor, type SqlRow } from './Statement.js'

let db: PGlite
const log: string[] = []
const executor: SqlExecutor = {
    async query(text, params) {
        log.push(text)
        const result = await db.query<SqlRow>(text, params as unknown[])
        return { rows: result.rows, rowCount: result.affectedRows }
    }
}

beforeAll(async () => {
    db = new PGlite()
    await db.exec(CLINIC_DDL)
})

afterAll(() => db.close())

beforeEach(async () => {
    await db.exec(`TRUNCATE "CL_UNIT", "CL_CUSTOMER", "CL_PHONE", "CL_TAG";` + CLINIC_SEED)
    log.length = 0
})

interface PhoneItem {
    number: string
    label?: string
}

async function phonesOf(customerId: number) {
    const p = EN_PHONE
    const rows = await select(p.POS, p.NUMBER, p.LABEL, p.LABEL_PT)
        .from(p)
        .where(p.CUSTOMER_ID.eq(customerId))
        .orderBy(p.POS.asc())
        .fetch(executor)
    return rows.map((r) => [r.POS, r.NUMBER, r.LABEL, r.LABEL_PT])
}

const write = (row: Parameters<Parameters<typeof diffChildren>[1]['write']>[0], item: PhoneItem, old?: PhoneItem) => {
    if (old === undefined || item.number !== old.number) row.set(EN_PHONE.NUMBER, item.number)
    if (old === undefined || item.label !== old.label) row.set(EN_PHONE.LABEL, item.label ?? null)
}

function spec(oldItems: PhoneItem[] | null, newItems: PhoneItem[]) {
    return {
        table: EN_PHONE,
        ownerColumn: EN_PHONE.CUSTOMER_ID,
        ownerKey: 1,
        positionColumn: EN_PHONE.POS,
        oldItems,
        newItems,
        write
    }
}

describe('diffChildren', () => {
    const stored: PhoneItem[] = [
        { number: '111', label: 'home' },
        { number: '112', label: 'work' }
    ]

    it('updates the changed positions only, and inserts the new tail in one statement', async () => {
        const result = await diffChildren(
            executor,
            spec(stored, [
                { number: '111', label: 'house' },
                { number: '112', label: 'work' },
                { number: '113', label: 'cell' },
                { number: '114' }
            ])
        )
        expect(result).toEqual({ inserted: 2, updated: 1, deleted: 0 })
        expect(await phonesOf(1)).toEqual([
            [1, '111', 'house', 'casa'], // the translation the item does not carry survives
            [2, '112', 'work', null],
            [3, '113', 'cell', null],
            [4, '114', null, null]
        ])
        expect(log.filter((s) => s.startsWith('INSERT'))).toHaveLength(1)
        expect(log.filter((s) => s.startsWith('UPDATE'))).toHaveLength(1)
    })

    it('deletes the positions beyond the new length; nothing changed touches nothing', async () => {
        expect(await diffChildren(executor, spec(stored, [stored[0]]))).toEqual({ inserted: 0, updated: 0, deleted: 1 })
        expect(await phonesOf(1)).toEqual([[1, '111', 'home', 'casa']])
        log.length = 0
        expect(await diffChildren(executor, spec([stored[0]], [{ ...stored[0] }]))).toEqual({
            inserted: 0,
            updated: 0,
            deleted: 0
        })
        expect(log).toEqual([])
    })

    it('replaces the whole list when the stored one is not known, and inserts in batches', async () => {
        const many = Array.from({ length: 5 }, (_, i) => ({ number: `9${i}` }))
        expect(await diffChildren(executor, { ...spec(null, many), batchSize: 2 })).toEqual({
            inserted: 5,
            updated: 0,
            deleted: 2
        })
        expect((await phonesOf(1)).map((r) => r[1])).toEqual(['90', '91', '92', '93', '94'])
        expect(log.filter((s) => s.startsWith('INSERT'))).toHaveLength(3)
        expect(await diffChildren(executor, spec(many, []))).toEqual({ inserted: 0, updated: 0, deleted: 5 })
    })

    it('compares items structurally by default', () => {
        expect(
            sameValue({ a: 1, d: new Date(5), b: Uint8Array.of(1) }, { a: 1, d: new Date(5), b: Uint8Array.of(1) })
        ).toBe(true)
        expect(sameValue({ a: 1, x: undefined }, { a: 1 })).toBe(true)
        expect(sameValue({ a: [1, 2] }, { a: [1, 3] })).toBe(false)
        expect(sameValue(new Date(1), new Date(2))).toBe(false)
        expect(sameValue(null, undefined)).toBe(true)
        expect(sameValue(0, null)).toBe(false)
    })
})

describe('multi-row insert', () => {
    it('renders one statement, a missing column as DEFAULT, with RETURNING', async () => {
        const tags = [{ tag: 'a' }, { tag: undefined }, { tag: 'c' }]
        const insert = insertInto(EN_TAG)
            .values(tags, (r, item, i) => {
                r.set(EN_TAG.CUSTOMER_ID, 7).set(EN_TAG.POS, i + 1)
                if (item.tag !== undefined) r.set(EN_TAG.TAG, item.tag)
            })
            .returning(EN_TAG.POS)
        expect(insert.toSql().sql).toBe(
            'INSERT INTO "CL_TAG" ("CUSTOMER_ID", "POS", "TAG") VALUES ($1, $2, $3), ($4, $5, DEFAULT), ($6, $7, $8) ' +
                'RETURNING "POS"'
        )
        expect(insert.rowCount()).toBe(3)
        expect((await insert.fetch(executor)).map((r) => r.POS)).toEqual([1, 2, 3])
        const stored = await select(EN_TAG.TAG)
            .from(EN_TAG)
            .where(EN_TAG.CUSTOMER_ID.eq(7))
            .orderBy(EN_TAG.POS.asc())
            .fetch(executor)
        expect(stored.map((r) => r.TAG)).toEqual(['a', null, 'c'])
    })

    it('sends nothing for no row', async () => {
        log.length = 0
        const empty = insertInto(EN_TAG).values([], () => undefined)
        expect(await empty.execute(executor)).toBe(0)
        expect(await empty.fetch(executor)).toEqual([])
        expect(log).toEqual([])
        expect(() => empty.toSql()).toThrow(/no row/)
    })

    it('keeps the single-row form, with set', () => {
        expect(insertInto(EN_TAG).set(EN_TAG.TAG, 'x').set(EN_TAG.POS, val(1)).toSql()).toEqual({
            sql: 'INSERT INTO "CL_TAG" ("TAG", "POS") VALUES ($1, $2)',
            params: ['x', 1]
        })
    })
})

describe('row values', () => {
    it('match a composite key against a subquery', async () => {
        const p = EN_PHONE.as('p')
        const k = EN_PHONE.as('k')
        const rows = await select(p.NUMBER)
            .from(p)
            .where(row(p.CUSTOMER_ID, p.POS).in(select(k.CUSTOMER_ID, k.POS).from(k).where(k.POS.eq(2))))
            .orderBy(p.NUMBER.asc())
            .fetch(executor)
        expect(rows.map((r) => r.NUMBER)).toEqual(['112', '312'])
        expect(row(p.POS)).toBe(p.POS)
        expect(() => row()).toThrow()
    })
})
