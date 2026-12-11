import { describe, expect, it } from 'vitest'
import { ProjectionList, ProjectionValues, TextCriterion, type Criterion } from 'wdc-framework-domain'

import { MemoryTable } from '../table/MemoryTable.js'
import { MemoryCriterionTranslator } from './MemoryCriterionTranslator.js'
import { MemoryOrder } from './MemoryOrder.js'
import { MemoryQueryBuilder } from './MemoryQueryBuilder.js'
import { MemoryQueryContext } from './MemoryQueryContext.js'

// A static mapping over the request's database, language and reference day, with no global scope.

const PV = ProjectionValues.INSTANCE

interface Item {
    id?: number
    name?: string
    due?: boolean
    parts?: Item[]
}
interface ItemRow {
    id: number
    parentId: number | null
    name: string
    name_it: string | null
    dueDay: string
}
interface Db {
    items: MemoryTable<ItemRow>
}
interface Ctx {
    db: Db
    locale: 'en' | 'it'
    day: string
}

class ItemCriteria {
    readonly name = new TextCriterion<ItemCriteria>(this, 'name')
    readonly due = new TextCriterion<ItemCriteria>(this, 'due')
    criterions() {
        return [this.name, this.due] as Criterion<unknown, unknown>[]
    }
    anyOf() {
        return []
    }
}

const translated = (r: Readonly<ItemRow>, ctx: Ctx) => (ctx.locale === 'it' ? (r.name_it ?? r.name) : r.name)

const ITEM = new MemoryQueryBuilder<Item, ItemRow, Ctx>()
    .setTable((ctx) => ctx.db.items)
    .setOrdering((_criteria, ctx) => [MemoryOrder.asc((r) => translated(r, ctx)), MemoryOrder.asc((r) => r.id)])
    .addI64(
        'id',
        (b) => b.id,
        (b, v) => (b.id = v),
        (r) => r.id
    )
    .addStr(
        'name',
        (b) => b.name,
        (b, v) => (b.name = v),
        translated
    )
    .addBit(
        'due',
        (b) => b.due,
        (b, v) => (b.due = v),
        (r, ctx) => r.dueDay <= ctx.day
    )
    .addCriterion('name', translated)
    .addCriterionCondition('due', (_criterion, ctx) => (r) => r.dueDay <= ctx.day)
    .lazy((qb) =>
        qb.addBeanListField(
            'parts',
            (b) => b.parts,
            (b, v) => (b.parts = v),
            ITEM,
            { parent: (r) => r.id, child: (r) => r.parentId }
        )
    )
    .build()

function database(prefix: string): Db {
    const items = new MemoryTable<ItemRow>({ name: 'item', key: (r) => r.id })
    items.insert({ id: 1, parentId: null, name: `${prefix} bolt`, name_it: `${prefix} bullone`, dueDay: '2026-01-10' })
    items.insert({ id: 2, parentId: 1, name: `${prefix} nut`, name_it: null, dueDay: '2026-02-10' })
    items.insert({ id: 3, parentId: 1, name: `${prefix} axle`, name_it: `${prefix} asse`, dueDay: '2026-03-10' })
    return { items }
}

describe('MemoryQuery context', () => {
    const a = database('a')
    const b = database('b')

    it('reaches the source, the getters, the ordering and the conditions — relations included', () => {
        const it_ = ITEM.withContext({ db: a, locale: 'it', day: '2026-02-15' })
        const parts = new ProjectionList<Item>({ name: PV.str, due: PV.bool })
        const [bolt] = it_.fetch(null, { id: PV.i64, name: PV.str, parts }).filter((i) => i.id === 1)
        expect(bolt.name).toBe('a bullone')
        expect(bolt.parts).toEqual([
            { name: 'a asse', due: false },
            { name: 'a nut', due: true }
        ])
        const en = ITEM.withContext({ db: b, locale: 'en', day: '2026-01-01' })
        expect(en.fetch(null, { name: PV.str }).map((i) => i.name)).toEqual(['b axle', 'b bolt', 'b nut'])
        const due = new ItemCriteria()
        due.due.eq('yes')
        expect(en.count(due)).toBe(0)
        expect(ITEM.withContext({ db: b, locale: 'en', day: '2026-12-31' }).count(due)).toBe(3)
        const named = new ItemCriteria()
        named.name.like('a b%')
        expect(it_.count(named)).toBe(1)
        expect(ITEM.withContext({ db: a, locale: 'en', day: '' }).count(named)).toBe(1)
    })

    it('is the one of the running query, and none outside', () => {
        expect(MemoryQueryContext.current()).toBeUndefined()
        const seen: unknown[] = []
        const Q = new MemoryQueryBuilder<{ id?: number }, { id: number }, string>()
            .setTable(new MemoryTable<{ id: number }>({ name: 't', key: (r) => r.id }))
            .addCriterionCondition('x', (criterion, ctx) => {
                seen.push(ctx, MemoryQueryContext.current())
                return MemoryCriterionTranslator.translate((r: { id: number }) => r.id, criterion)
            })
            .build()
        const c = {
            x: null as unknown as TextCriterion<unknown>,
            criterions() {
                return [this.x] as Criterion<unknown, unknown>[]
            },
            anyOf() {
                return []
            }
        }
        c.x = new TextCriterion(c, 'x')
        c.x.eq('1')
        Q.withContext('ctx').count(c)
        expect(seen).toEqual(['ctx', 'ctx'])
        expect(MemoryQueryContext.current()).toBeUndefined()
    })

    it('a source function without a context fails as its own code does', () => {
        expect(() => ITEM.fetch(null)).toThrow(TypeError)
    })
})
