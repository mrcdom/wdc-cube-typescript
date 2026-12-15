import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ProjectionValues } from 'wdc-persistence-domain'

import { sql } from '../sql/Field.js'
import { select, type SqlExecutor, type SqlRow } from '../sql/Statement.js'
import { Column, DerivedTable } from '../sql/Table.js'
import {
    CLINIC_DDL,
    CLINIC_SEED,
    Customer,
    CUSTOMERS,
    EN_CUSTOMER,
    EN_PHONE,
    EN_UNIT,
    EnCustomer,
    EnUnit,
    translated,
    Unit
} from '../test-fixtures/clinic.js'
import type { JsonQuery } from './JsonQuery.js'
import { JsonJoin } from './JsonJoin.js'
import { JsonQueryBuilder } from './JsonQueryBuilder.js'
import { QueryContext } from './QueryContext.js'

const PV = ProjectionValues.INSTANCE

let db: PGlite
const log: string[] = []
const executor: SqlExecutor = {
    async query(text, params) {
        log.push(text)
        const result = await db.query<SqlRow>(text, params as unknown[])
        return { rows: result.rows, rowCount: result.affectedRows }
    }
}
const noWhere = () => undefined

beforeAll(async () => {
    db = new PGlite()
    await db.exec(CLINIC_DDL)
})

afterAll(() => db.close())

beforeEach(async () => {
    await db.exec(`TRUNCATE "CL_UNIT", "CL_CUSTOMER", "CL_PHONE", "CL_TAG";` + CLINIC_SEED)
    log.length = 0
})

/** The customer's unit: a table of the schema, by its key. */
const UNIT = new JsonJoin('unit', (t: EnCustomer, _ctx, alias) => {
    const u = EN_UNIT.as(alias)
    return { table: u, on: u.ID.eq(t.UNIT_ID) }
})

/** The customer's phones counted: a derived table grouped by the correlated column, aggregated once. */
class PhoneCounts extends DerivedTable {
    readonly CUSTOMER_ID = new Column<number>(this, 'customer_id')
    readonly COUNT = new Column<number>(this, 'count')
}
const PHONE_COUNT = new JsonJoin('phones', (t: EnCustomer, _ctx, alias) => {
    const p = EN_PHONE.as(`${alias}_p`)
    const counts = new PhoneCounts(
        select(p.CUSTOMER_ID.as('customer_id'), sql`count(*)`.as('count'))
            .from(p)
            .groupBy(p.CUSTOMER_ID),
        alias
    )
    return { table: counts, on: counts.CUSTOMER_ID.eq(t.ID) }
})
const phoneCount = (t: EnCustomer, ctx: QueryContext) => sql<number>`coalesce(${ctx.join(t, PHONE_COUNT).COUNT}, 0)`

const byUnitName = (t: EnCustomer, ctx: QueryContext) => {
    const u = ctx.join(t, UNIT)
    return [translated(u.NAME, u.NAME_PT, ctx).asc().nullsLast(), t.ID.asc()]
}

const joinsIn = (text: string, alias: string) => text.split(`AS "${alias}"`).length - 1

describe('joins on demand', () => {
    it('order the slice by a joined table, joined only where it is read', async () => {
        const page = await CUSTOMERS.fetch({ id: PV.i64, name: PV.str }, noWhere, {
            executor,
            ambient: { locale: 'pt' },
            orderBy: byUnitName,
            offset: 1,
            limit: 3
        })
        expect(page.map((c) => c.name)).toEqual(['Ben', 'Cid', 'Dee'])
        // in the slice that orders, not in the page: the page is ordered by the values the slice was ordered by
        expect(log[0]).toMatch(/LEFT JOIN "CL_UNIT" AS "c\d+_unit" ON "c\d+_unit"\."ID" = "c\d+"\."UNIT_ID"/)
        expect(log[0]!.match(/LEFT JOIN "CL_UNIT"/g)).toHaveLength(1)
        expect(log[0]).toMatch(/COALESCE\(NULLIF\("c\d+_unit"\."NAME_PT", ''\), "c\d+_unit"\."NAME"\) AS "_o1"/)
    })

    it('are joined once however many times they are asked; filter, order and count', async () => {
        const where = (t: EnCustomer, q: { where(...c: unknown[]): unknown }, ctx: QueryContext) =>
            q.where(phoneCount(t, ctx).ge(2))
        const many = await CUSTOMERS.fetch({ id: PV.i64, name: PV.str }, where, {
            executor,
            orderBy: (t, ctx) => [phoneCount(t, ctx).desc(), t.ID.asc()]
        })
        expect(many.map((c) => c.name)).toEqual(['Cid', 'Ann'])
        const [statement] = log
        const alias = /AS "(c\d+_phones)"/.exec(statement!)![1]!
        expect(joinsIn(statement!, alias)).toBe(1)
        expect(await CUSTOMERS.fetchCount(where, { executor })).toBe(2)
        expect(log[1]).toMatch(/^SELECT count\(\*\).* LEFT JOIN \(SELECT .*GROUP BY .*\) AS "c\d+_phones"/)
    })

    it('stay out of the statements that do not ask for them', async () => {
        await CUSTOMERS.fetch({ id: PV.i64 }, noWhere, { executor, orderBy: (t) => [t.ID.asc()], limit: 2 })
        await CUSTOMERS.fetchCount(noWhere, { executor })
        expect(log.join('\n')).not.toContain('LEFT JOIN (')
        expect(log.join('\n')).not.toContain('_unit')
    })

    it('reach the selects of a collection, sliced or not', async () => {
        // the units' customers by their phones, most first
        const BY_PHONES: JsonQuery<Customer, EnCustomer> = new JsonQueryBuilder<Customer, EnCustomer>()
            .setAlias('bp')
            .setBeanFactory(() => new Customer())
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .setOrdering((t, _criteria, ctx) => [phoneCount(t, ctx!).desc(), t.ID.asc()])
            .addI64('id', (t) => t.ID)
            .addStr('name', (t) => t.NAME)
            .build()
        type UnitWithCustomers = Unit & { customers?: Customer[] }
        const UNITS_BY_PHONES = new JsonQueryBuilder<UnitWithCustomers, EnUnit>()
            .setAlias('u')
            .setBeanFactory(() => new Unit())
            .setTableFactory((alias) => EN_UNIT.as(alias))
            .addI64('id', (t) => t.ID)
            .addBeanListField('customers', BY_PHONES, (cq) => cq.child.UNIT_ID.eq(cq.parent.ID))
            .build()
        const units = await UNITS_BY_PHONES.fetch({ id: PV.i64, customers: [{ name: PV.str }] }, noWhere, {
            executor,
            orderBy: (t) => [t.ID.asc()]
        })
        expect(units.map((u) => u.customers?.map((c) => c.name) ?? [])).toEqual([['Ann', 'Ben'], ['Cid'], []])
        const sliced = Object.assign([{ name: PV.str }], { limit: 1, offset: 0 })
        const first = await UNITS_BY_PHONES.fetch({ id: PV.i64, customers: sliced }, noWhere, {
            executor,
            orderBy: (t) => [t.ID.asc()]
        })
        expect(first.map((u) => u.customers?.map((c) => c.name) ?? [])).toEqual([['Ann'], ['Cid'], []])
    })

    it('of a joined relation follow its join, in the FROM of the rows', async () => {
        type PhoneOf = { number?: string; customer?: Customer & { unitName?: string } }
        const WITH_UNIT_NAME = new JsonQueryBuilder<Customer & { unitName?: string }, EnCustomer>()
            .setAlias('wu')
            .setBeanFactory(() => new Customer())
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .addI64('id', (t) => t.ID)
            .addStr('unitName', (t, ctx) => ctx.join(t, UNIT).NAME)
            .build()
        const PHONES_OF = new JsonQueryBuilder<PhoneOf, typeof EN_PHONE>()
            .setAlias('po')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_PHONE.as(alias))
            .addStr('number', (t) => t.NUMBER)
            .addBeanField('customer', WITH_UNIT_NAME, (cq) => cq.child.ID.eq(cq.parent.CUSTOMER_ID))
            .build()
        const phones = await PHONES_OF.fetch({ number: PV.str, customer: { unitName: PV.str } }, noWhere, {
            executor,
            orderBy: (t) => [t.NUMBER.asc()]
        })
        expect(phones.map((p) => p.customer?.unitName)).toEqual([
            'Downtown',
            'Downtown',
            'Downtown',
            ...Array(3).fill('Harbor')
        ])
        expect(log[0]).toMatch(
            /LEFT JOIN "CL_CUSTOMER" AS "(wu\d+)" ON "\1"\."ID" = "po\d+"\."CUSTOMER_ID" LEFT JOIN "CL_UNIT" AS "\1_unit" ON "\1_unit"\."ID" = "\1"\."UNIT_ID"/
        )
    })

    it('of the row and its joined relations share the FROM: the order by a join, the relation by another', async () => {
        // ordered by the unit's name through a join on demand, and the unit read as a relation: two joins of CL_UNIT
        const rows = await CUSTOMERS.fetch({ id: PV.i64, unit: { id: PV.i64, name: PV.str } }, noWhere, {
            executor,
            ambient: { locale: 'pt' },
            orderBy: byUnitName
        })
        expect(rows.map((c) => [c.id, c.unit?.name])).toEqual([
            [1, 'Centro'],
            [2, 'Centro'],
            [3, 'Harbor'],
            [4, undefined],
            [5, undefined]
        ])
        // the relation's join comes with the projection; the order's, asked afterwards, after it: it reads the row
        expect(log[0]).toMatch(
            /FROM "CL_CUSTOMER" AS "(c\d+)" LEFT JOIN "CL_UNIT" AS "u\d+" ON "u\d+"\."ID" = "\1"\."UNIT_ID" LEFT JOIN "CL_UNIT" AS "\1_unit" ON "\1_unit"\."ID" = "\1"\."UNIT_ID" ORDER BY/
        )
    })

    it('asked by the clause of a relation make it a lateral subquery, which reads the same', async () => {
        // the units of the customers whose unit is named: the clause joins the related table to its translated name
        type Named = Customer & { named?: Unit }
        const NAMED = new JsonQueryBuilder<Named, EnCustomer>()
            .setAlias('nm')
            .setBeanFactory(() => new Customer())
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .addI64('id', (t) => t.ID)
            .addBeanField('named', CUSTOMERS, (cq) => {
                cq.where(cq.child.ID.eq(cq.parent.ID), cq.ctx.join(cq.child, UNIT).NAME.isNotNull())
            })
            .build()
        const rows = await NAMED.fetch({ id: PV.i64, named: { name: PV.str } }, noWhere, {
            executor,
            orderBy: (t) => [t.ID.asc()]
        })
        expect(rows.map((c) => c.named?.name ?? null)).toEqual(['Ann', 'Ben', 'Cid', null, null])
        expect(log[0]).toMatch(
            /LEFT JOIN LATERAL \(SELECT .* FROM "CL_CUSTOMER" AS "(c\d+)" LEFT JOIN "CL_UNIT" AS "\1_unit"/
        )
        expect(log[0]).not.toMatch(/LEFT JOIN "CL_CUSTOMER"/)
    })

    it('go to a statement built by hand once it says which select reads the table', async () => {
        const ctx = new QueryContext()
        const t = EN_CUSTOMER.as('hc')
        const query = select(t.NAME).from(t).where(phoneCount(t, ctx).eq(0)).orderBy(t.NAME.asc())
        expect(() => ctx.checkJoins()).toThrow(/hc_phones to hc, which no select of the statement reads/)
        ctx.attachJoins(query, t)
        ctx.checkJoins()
        const rows = await query.fetch(executor)
        expect(rows.map((r) => r['NAME'])).toEqual(['Dee', 'Eve'])
    })
})
