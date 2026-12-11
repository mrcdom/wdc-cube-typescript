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

declare module 'wdc-framework-domain' {
    interface QueryAmbient {
        readonly db?: Db
        readonly locale?: 'en' | 'it'
        readonly day?: string
    }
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

const translated = (r: Readonly<ItemRow>, ctx: MemoryQueryContext) =>
    ctx.ambient.locale === 'it' ? (r.name_it ?? r.name) : r.name

const ITEM = new MemoryQueryBuilder<Item, ItemRow>()
    .setTable((ctx) => ctx.ambient.db!.items)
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
        (r, ctx) => r.dueDay <= ctx.ambient.day!
    )
    .addCriterion('name', translated)
    .addCriterionCondition('due', (_criterion, ctx) => (r) => r.dueDay <= ctx.ambient.day!)
    .lazy((qb) =>
        qb.addBeanListField(
            'parts',
            (b) => b.parts,
            (b, v) => (b.parts = v),
            ITEM,
            { parent: (r) => r.id, child: (r) => r.parentId },
            ITEM.applyConditions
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
        const it_ = { ambient: { db: a, locale: 'it', day: '2026-02-15' } } as const
        const parts = new ProjectionList<Item>({ name: PV.str, due: PV.bool })
        const [bolt] = ITEM.fetch(null, { id: PV.i64, name: PV.str, parts }, it_).filter((i) => i.id === 1)
        expect(bolt.name).toBe('a bullone')
        expect(bolt.parts).toEqual([
            { name: 'a asse', due: false },
            { name: 'a nut', due: true }
        ])
        const en = { ambient: { db: b, locale: 'en', day: '2026-01-01' } } as const
        expect(ITEM.fetch(null, { name: PV.str }, en).map((i) => i.name)).toEqual(['b axle', 'b bolt', 'b nut'])
        const due = new ItemCriteria()
        due.due.eq('yes')
        expect(ITEM.count(due, en)).toBe(0)
        expect(ITEM.count(due, { ambient: { db: b, locale: 'en', day: '2026-12-31' } })).toBe(3)
        const named = new ItemCriteria()
        named.name.like('a b%')
        expect(ITEM.count(named, it_)).toBe(1)
        expect(ITEM.count(named, { ambient: { db: a, locale: 'en', day: '' } })).toBe(1)
    })

    it('is the one of the running query, and none outside', () => {
        expect(MemoryQueryContext.current()).toBeUndefined()
        const seen: unknown[] = []
        const Q = new MemoryQueryBuilder<{ id?: number }, { id: number }>()
            .setTable(new MemoryTable<{ id: number }>({ name: 't', key: (r) => r.id }))
            .addCriterionCondition('x', (criterion, ctx) => {
                seen.push(ctx.ambient.locale, MemoryQueryContext.current()?.ambient.locale)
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
        Q.count(c, { ambient: { locale: 'it' } })
        expect(seen).toEqual(['it', 'it'])
        expect(MemoryQueryContext.current()).toBeUndefined()
    })

    it('a mapping that reads the ambient refuses a query asked without one', () => {
        expect(() => ITEM.fetch(null)).toThrow(/without one/)
    })
})
