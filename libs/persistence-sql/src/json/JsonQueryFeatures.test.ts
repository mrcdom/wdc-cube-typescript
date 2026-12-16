import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Group, ProjectionList, ProjectionValues, UnsupportedOperationException } from 'wdc-persistence-domain'

import { count, sql, type Field } from '../sql/Field.js'
import { select, type SqlExecutor, type SqlRow } from '../sql/Statement.js'
import {
    CLINIC_DDL,
    CLINIC_SEED,
    Customer,
    CUSTOMERS,
    EN_CUSTOMER,
    EN_PHONE,
    EN_TAG,
    EN_UNIT,
    EnCustomer,
    EnPhone,
    EnTag,
    EnUnit,
    PHONES,
    Phone,
    Unit,
    UnitCriteria,
    UNITS
} from '../test-fixtures/clinic.js'
import { Measure } from './JsonAggregate.js'
import type { JsonDialect } from './JsonDialect.js'
import type { JsonQuery } from './JsonQuery.js'
import { JsonQueryBuilder } from './JsonQueryBuilder.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'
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

function customers(prj: Customer, options?: Parameters<typeof CUSTOMERS.fetch>[2]) {
    return CUSTOMERS.fetch(prj, noWhere, { executor, orderBy: (t) => [t.ID.asc()], ...options })
}

describe('JSON fields, decimals and value lists', () => {
    it('reads a jsonb column as plain JSON, a decimal exactly, value lists in their order', async () => {
        // the value lists are not in the projection bean (as the collections): asked with a non-empty list
        expect(CUSTOMERS.newProjectionBean().tags).toBeUndefined()
        const all = await customers(
            CUSTOMERS.newProjectionBean((c) => {
                c.phoneNumbers = [PV.str]
                c.tags = [PV.str]
            })
        )
        expect(all[0]).toEqual(
            Object.assign(new Customer(), {
                id: 1,
                name: 'Ann',
                unitId: 1,
                prefs: { lang: 'en', days: [1, 3], ratio: 0.25 },
                balance: '10.10',
                since: new Date('2024-01-10T08:00:00Z'),
                phoneNumbers: ['112', '111'],
                tags: ['new', 'vip']
            })
        )
        expect(all.map((c) => c.prefs)).toEqual([
            { lang: 'en', days: [1, 3], ratio: 0.25 },
            undefined,
            [],
            'plain',
            undefined
        ])
        expect(all.map((c) => c.balance)).toEqual(['10.10', '0.20', '1234567890.12', '0.00', '5.55'])
        expect(all.map((c) => c.tags)).toEqual([['new', 'vip'], ['late'], [], [], []])
        expect(all.map((c) => c.phoneNumbers?.length)).toEqual([2, 1, 3, 0, 0])
    })

    it('reads every row with JSON.parse, a decimal coming as its exact text', async () => {
        const parse = vi.spyOn(JSON, 'parse')
        try {
            const rowsParsed = () => parse.mock.calls.filter(([text]) => String(text).startsWith('{"id"')).length
            await customers({ id: PV.i64, name: PV.str, phoneNumbers: [PV.str] })
            expect(rowsParsed()).toBe(5)
            parse.mockClear()
            const exact = await customers({ id: PV.i64, balance: '0' })
            expect(rowsParsed()).toBe(5)
            expect(exact[2].balance).toBe('1234567890.12')
        } finally {
            parse.mockRestore()
        }
    })
})

describe('ambient context', () => {
    it('gives column getters and orderings the values of the query', async () => {
        const order = {
            orderBy: (t: Parameters<typeof UNITS.orderingOf>[0], ctx: QueryContext) => UNITS.orderingOf(t, null, ctx)
        }
        const en = await UNITS.fetch(null, noWhere, { executor, ...order })
        expect(en.map((u) => u.name)).toEqual(['Downtown', 'Harbor', 'Hill'])
        const pt = await UNITS.fetch(null, noWhere, { executor, ambient: { locale: 'pt' }, ...order })
        expect(pt.map((u) => u.name)).toEqual(['Centro', 'Colina', 'Harbor'])
        // the ambient reaches the relations and the where clause
        const [ann] = await CUSTOMERS.fetch(
            { id: PV.i64, unit: { id: PV.i64, name: PV.str }, phones: [{ label: PV.str }] },
            (t, q, ctx) => q.where(t.ID.eq(ctx.ambient.locale === 'pt' ? 1 : 2)),
            { executor, ambient: { locale: 'pt' } }
        )
        expect(ann.unit).toEqual(Object.assign(new Unit(), { id: 1, name: 'Centro' }))
        expect(ann.phones?.map((p) => p.label)).toEqual(['casa', 'work'])
    })

    it('refuses to read an ambient the query was not given', () => {
        expect(() => new QueryContext().ambient).toThrow(/ambient/)
        expect(new QueryContext(undefined, {}).hasAmbient()).toBe(true)
    })
})

describe('to-one relations', () => {
    const prj = (): Customer => ({ id: PV.i64, unit: { id: PV.i64, name: PV.str } })

    it('are joined as columns, the JSON built in the projection of the row', async () => {
        await customers(prj())
        const [statement] = log
        // the join brings the related row's columns, nothing built inside it; the found marker is the related key
        expect(statement).toMatch(
            / FROM "CL_CUSTOMER" AS "c\d+" LEFT JOIN "CL_UNIT" AS "u\d+" ON "u\d+"\."ID" = "c\d+"\."UNIT_ID"/
        )
        expect(statement).not.toContain('LATERAL')
        expect(statement).toMatch(
            /CASE WHEN "c\d+"\."UNIT_ID" IS NULL THEN NULL ELSE coalesce\(CASE WHEN "u\d+"\."ID" IS NULL THEN NULL ELSE \(SELECT to_json\(r\) FROM \(SELECT "u\d+"\."ID" AS "id", "u\d+"\."NAME" AS "name"\) AS r\) END, \(SELECT to_json\(r\) FROM \(SELECT "c\d+"\."UNIT_ID" AS "id"\) AS r\)\) END AS "unit"/
        )
    })

    it('join the relations of a joined relation after it, and build its collections per returned row', async () => {
        const phones = await PHONES.fetch(
            { number: PV.str, customer: { name: PV.str, unit: { name: PV.str }, phones: [{ number: PV.str }] } },
            noWhere,
            { executor, orderBy: (t) => [t.NUMBER.asc()] }
        )
        const [statement] = log
        expect(statement).toMatch(
            /FROM "CL_PHONE" AS "ph\d+" LEFT JOIN "CL_CUSTOMER" AS "(c\d+)" ON "\1"\."ID" = "ph\d+"\."CUSTOMER_ID" LEFT JOIN "CL_UNIT" AS "u\d+" ON "u\d+"\."ID" = "\1"\."UNIT_ID" ORDER BY/
        )
        // the customer's phones: a correlated subquery over the joined customer, in the select list
        expect(statement).toMatch(/FROM "CL_PHONE" AS "ph\d+" WHERE "ph\d+"\."CUSTOMER_ID" = "c\d+"\."ID"\)/)
        expect(phones.map((p) => [p.number, p.customer?.name, p.customer?.unit?.name])).toEqual([
            ['111', 'Ann', 'Downtown'],
            ['112', 'Ann', 'Downtown'],
            ['211', 'Ben', 'Downtown'],
            ['311', 'Cid', 'Harbor'],
            ['312', 'Cid', 'Harbor'],
            ['313', 'Cid', 'Harbor']
        ])
        expect(phones[0]!.customer?.phones?.map((p) => p.number)).toEqual(['111', '112'])
    })

    it('are read through correlated subqueries inside a collection', async () => {
        // a join in the collection's subquery, run once per parent row, would be planned once per parent row too
        const [ann] = await CUSTOMERS.fetch(
            { id: PV.i64, unit: { name: PV.str }, phones: [{ label: PV.str, customer: { name: PV.str } }] },
            (t, q) => q.where(t.ID.eq(1)),
            { executor }
        )
        expect(log.at(-1)?.match(/ JOIN /g)).toHaveLength(1) // the root's unit only
        expect(log.at(-1)).toMatch(/LEFT JOIN "CL_UNIT"/)
        expect(ann.phones?.map((p) => p.customer?.name)).toEqual(['Ann', 'Ann'])
    })

    it('are read through correlated subqueries in a read of one row', async () => {
        // fetchById is fetch(criteria, 0, 1): for one row, planning the joins costs more than it saves
        const [one] = await CUSTOMERS.fetch(prj(), (t, q) => q.where(t.ID.eq(3)), { executor, limit: 1 })
        expect(log.at(-1)).not.toContain('LEFT JOIN')
        expect(log.at(-1)).toMatch(/LIMIT/)
        const [listed] = await CUSTOMERS.fetch(prj(), (t, q) => q.where(t.ID.eq(3)), { executor })
        expect(log.at(-1)).toContain('LEFT JOIN "CL_UNIT"')
        expect(one).toEqual(listed)
        expect(one.unit).toEqual(Object.assign(new Unit(), { id: 2, name: 'Harbor' }))
        await CUSTOMERS.fetch(prj(), noWhere, { executor, limit: 2 })
        expect(log.at(-1)).toContain('LEFT JOIN "CL_UNIT"') // a page keeps the joins
    })

    it('read a null key as no relation, and keep the key of a missing row', async () => {
        const all = await customers(prj())
        expect(all.map((c) => c.unit)).toEqual([
            Object.assign(new Unit(), { id: 1, name: 'Downtown' }),
            Object.assign(new Unit(), { id: 1, name: 'Downtown' }),
            Object.assign(new Unit(), { id: 2, name: 'Harbor' }),
            undefined,
            Object.assign(new Unit(), { id: 99 })
        ])
        const keys = await customers({ id: PV.i64, unit: { id: PV.i64 } })
        expect(keys.map((c) => c.unit)).toEqual([
            Object.assign(new Unit(), { id: 1 }),
            Object.assign(new Unit(), { id: 1 }),
            Object.assign(new Unit(), { id: 2 }),
            undefined,
            Object.assign(new Unit(), { id: 99 })
        ])
        expect(log.at(-1)).not.toContain('JOIN') // the key alone: from the row itself
    })

    it('tell a missing related row from an absent key by the related key, in a page too', async () => {
        const page = await customers(prj(), { orderBy: (t) => [t.ID.desc()], limit: 3 })
        // Eve's unit 99 does not exist: the key from her row; Dee has none
        expect(page.map((c) => [c.id, c.unit?.id, c.unit?.name])).toEqual([
            [5, 99, undefined],
            [4, undefined, undefined],
            [3, 2, 'Harbor']
        ])
        expect(log.at(-1)).toMatch(/JOIN "CL_CUSTOMER" AS "c\d+" ON "c\d+"\."ID" = "k\d+"\."_k1" LEFT JOIN "CL_UNIT"/)
        expect(log.at(-1)).toMatch(/CASE WHEN "u\d+"\."ID" IS NULL THEN NULL ELSE/)
    })

    it('answer the same through correlated subqueries (a dialect without lateral joins)', async () => {
        const noLateral: JsonDialect = Object.assign(Object.create(PostgresJsonDialect.INSTANCE) as JsonDialect, {
            supportsLateralJoin: () => false
        })
        const plain: JsonQuery<
            Phone,
            typeof PHONES extends JsonQuery<Phone, infer T> ? T : never
        > = new JsonQueryBuilder<Phone, typeof PHONES extends JsonQuery<Phone, infer T> ? T : never>()
            .setAlias('ph')
            .setBeanFactory(() => new Phone())
            .setTableFactory((alias) => PHONES.newTable(alias))
            .setDialect(noLateral)
            .addStr(
                'number',
                (p) => p.number,
                (p, v) => (p.number = v),
                (t) => t.NUMBER
            )
            .addBeanField(
                'customer',
                (p) => p.customer,
                (p, v) => (p.customer = v),
                CUSTOMERS,
                (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().CUSTOMER_ID)),
                (key) => key.addI64('id', (t) => t.CUSTOMER_ID)
            )
            .build()
        const projection = (): Phone => ({ number: PV.str, customer: { name: PV.str, unit: { name: PV.str } } })
        const order = { orderBy: (t: { NUMBER: Field<string> }) => [t.NUMBER.asc()], executor }
        const viaSubquery = await plain.fetch(projection(), noWhere, order)
        expect(log.at(-1)).not.toContain('LATERAL')
        const viaJoin = await PHONES.fetch(projection(), noWhere, order)
        expect(log.at(-1)).toContain('LEFT JOIN "CL_CUSTOMER"')
        expect(viaJoin.map((p) => ({ ...p, customer: { ...p.customer, unit: { ...p.customer?.unit } } }))).toEqual(
            viaSubquery.map((p) => ({ ...p, customer: { ...p.customer, unit: { ...p.customer?.unit } } }))
        )
        expect(viaJoin.map((p) => p.customer?.unit?.name)).toEqual([
            'Downtown',
            'Downtown',
            'Downtown',
            'Harbor',
            'Harbor',
            'Harbor'
        ])
    })

    it('filter the rows by the related entity’s criteria (ProjectionValues.filtered)', async () => {
        const downtown = () => new UnitCriteria().name().eq('Downtown')
        const filtered = (): Customer => ({ id: PV.i64, unit: PV.filtered({ id: PV.i64, name: PV.str }, downtown()) })
        const found = await customers(filtered())
        expect(found.map((c) => [c.id, c.unit?.name])).toEqual([
            [1, 'Downtown'],
            [2, 'Downtown']
        ])
        // the criteria are in the join's ON (the related row read) and in an EXISTS (the rows kept)
        expect(log.at(-1)).toMatch(
            /LEFT JOIN "CL_UNIT" AS "u\d+" ON \("u\d+"\."ID" = "c\d+"\."UNIT_ID" AND "u\d+"\."NAME" = \$1\)/
        )
        expect(log.at(-1)).toMatch(/WHERE EXISTS \(SELECT 1 FROM "CL_UNIT"/)
        expect(await CUSTOMERS.fetchCount(noWhere, { executor, projection: filtered() })).toBe(2)
        expect(await CUSTOMERS.fetchCount(noWhere, { executor })).toBe(5)

        // the key alone still filters; the criteria read the ambient (the Portuguese name)
        const centro = await customers(
            { id: PV.i64, unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().name().eq('Centro')) },
            { ambient: { locale: 'pt' } }
        )
        expect(centro.map((c) => c.id)).toEqual([1, 2])

        // inside a collection of another mapping: the collection keeps only the matching rows
        const units = await UNITS.fetch(
            {
                id: PV.i64,
                customers: new ProjectionList<Customer>({
                    id: PV.i64,
                    unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().unitId().eq(2))
                })
            },
            (t, q) => q.orderBy(t.ID.asc()),
            { executor }
        )
        expect(units.map((u) => u.customers?.map((c) => c.id))).toEqual([[], [3], []])
    })
})

describe('root slice', () => {
    it('is cut over the key before projecting', async () => {
        const page = await customers(
            { id: PV.i64, name: PV.str },
            { orderBy: (t) => [t.NAME.desc(), t.ID.asc()], offset: 1, limit: 2 }
        )
        expect(page.map((c) => c.name)).toEqual(['Dee', 'Cid'])
        expect(log[0]).toMatch(
            /FROM \(SELECT "c\d+"\."ID" AS "_k1", "c\d+"\."NAME" AS "_o1", "c\d+"\."ID" AS "_o2" FROM "CL_CUSTOMER" AS "c\d+" ORDER BY "_o1" DESC, "_o2" ASC LIMIT 2 OFFSET \$\d+\) AS "k\d+" JOIN "CL_CUSTOMER" AS "c\d+" ON "c\d+"\."ID" = "k\d+"\."_k1"/
        )
        // the page is ordered by the values the slice was ordered by
        expect(log[0]).toMatch(/ORDER BY "k\d+"\."_o1" DESC, "k\d+"\."_o2" ASC$/)
    })

    it('honors the where clause and the filtered relations in the cut', async () => {
        const page = await customers(
            { id: PV.i64, unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().unitId().eq(1)) },
            { orderBy: (t) => [t.ID.desc()], limit: 1 }
        )
        expect(page.map((c) => c.id)).toEqual([2])
    })

    it('joins a composite key column by column', async () => {
        const page = await PHONES.fetch({ number: PV.str }, noWhere, {
            executor,
            orderBy: (t) => [t.NUMBER.desc()],
            offset: 1,
            limit: 3
        })
        expect(page.map((p) => p.number)).toEqual(['312', '311', '211'])
        expect(log[0]).toMatch(/ON \("ph\d+"\."CUSTOMER_ID" = "k\d+"\."_k1" AND "ph\d+"\."POS" = "k\d+"\."_k2"\)/)
    })

    it('cuts whole rows in a derived table when there is no key', async () => {
        const TAGS = new JsonQueryBuilder<{ tag?: string }, EnTag>()
            .setAlias('g')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_TAG.as(alias))
            .setExecutor(() => executor)
            .addStr(
                'tag',
                (g) => g.tag,
                (g, v) => (g.tag = v),
                (t) => t.TAG
            )
            .build()
        const page = await TAGS.fetch(null, (t, q) => q.where(t.TAG.isNotNull()), {
            orderBy: (t) => [t.TAG.asc()],
            offset: 1,
            limit: 2
        })
        expect(page.map((g) => g.tag)).toEqual(['new', 'vip'])
        expect(log[0]).toContain('FROM (SELECT')
        // an explicit key
        const byKey = await TAGS.fetch(null, (t, q) => q.where(t.TAG.isNotNull()), {
            orderBy: (t) => [t.TAG.asc()],
            limit: 1,
            key: (t) => [t.CUSTOMER_ID, t.POS]
        })
        expect(byKey.map((g) => g.tag)).toEqual(['late'])
    })
})

describe('aggregates over a mapping', () => {
    const measures = {
        count: Measure.count(),
        total: Measure.sum('balance'),
        firstSince: Measure.min('since'),
        lastName: Measure.max('name')
    }

    it('groups by fields of the mapping, reading each value as its field reads; one flat result per group', async () => {
        const rows = await CUSTOMERS.aggregate({ groupBy: { unitId: 'unitId' }, measures }, { executor })
        expect(rows.map((r) => [r.unitId, r.count, r.total, r.lastName])).toEqual([
            [1, 2, '10.30', 'Ben'],
            [2, 1, '1234567890.12', 'Cid'],
            [99, 1, '5.55', 'Eve'],
            [null, 1, '0.00', 'Dee']
        ])
        expect(rows[0].firstSince).toEqual(new Date('2024-01-10T08:00:00Z'))
    })

    it('takes a where clause, a having, an order, a filtered projection and expressions', async () => {
        const rich = await CUSTOMERS.aggregate(
            {
                groupBy: { unitId: 'unitId' },
                measures,
                where: (t, q) => q.where(t.BALANCE.gt('1')),
                having: (m) => m.count.ge(1),
                orderBy: [{ by: 'total', desc: true }]
            },
            { executor }
        )
        expect(rich.map((r) => r.unitId)).toEqual([2, 1, 99])
        expect(rich.map((r) => r.count)).toEqual([1, 1, 1])

        const many = await CUSTOMERS.aggregate(
            { groupBy: { unitId: 'unitId' }, measures, having: (m) => m.count.gt(1) },
            { executor }
        )
        expect(many.map((r) => r.unitId)).toEqual([1])

        const downtown = await CUSTOMERS.aggregate(
            {
                measures: {
                    count: Measure.count(),
                    ids: Measure.sum((t) => t.ID),
                    distinctUnits: Measure.countDistinct('unitId'),
                    average: Measure.avg('balance', { scale: 2 })
                },
                projection: { unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().name().eq('Downtown')) }
            },
            { executor }
        )
        expect(downtown).toEqual([{ count: 2, ids: 3, distinctUnits: 1, average: 5.15 }])

        const byYear = await CUSTOMERS.aggregate(
            {
                groupBy: { year: { over: (t) => sql`extract(year FROM ${t.SINCE})::int`, kind: 'i32' } },
                measures: { total: Measure.sum('balance', { kind: 'f64', scale: 1 }) },
                orderBy: [{ by: 'year', desc: true }]
            },
            { executor }
        )
        expect(byYear).toEqual([{ year: 2024, total: 1234567906 }])

        await expect(CUSTOMERS.aggregate({ groupBy: { unit: 'unit' }, measures }, { executor })).rejects.toThrow(
            /not a scalar/
        )
    })

    it('a filtered measure counts only the rows of its group that meet its condition; FILTER (WHERE …)', async () => {
        const rows = await CUSTOMERS.aggregate(
            {
                groupBy: { unitId: 'unitId' },
                measures: {
                    count: Measure.count(),
                    rich: Measure.filtered(Measure.count(), (t) => t.BALANCE.gt('5')),
                    richTotal: Measure.filtered(Measure.sum('balance', { kind: 'f64', scale: 1 }), (t) =>
                        t.BALANCE.gt('5')
                    ),
                    none: Measure.filtered(Measure.sum('balance'), (t) => t.BALANCE.gt('1e12'))
                }
            },
            { executor }
        )
        expect(rows).toEqual([
            { unitId: 1, count: 2, rich: 1, richTotal: 10.1, none: null },
            { unitId: 2, count: 1, rich: 1, richTotal: 1234567890.1, none: null },
            { unitId: 99, count: 1, rich: 1, richTotal: 5.6, none: null },
            { unitId: null, count: 1, rich: 0, richTotal: null, none: null }
        ])
    })

    it('a time group keys by the first instant of its period; a zoned timestamp is refused', async () => {
        const rows = await CUSTOMERS.aggregate(
            { groupBy: { month: Group.month('since') }, measures: { count: Measure.count() } },
            { executor }
        )
        expect(rows).toEqual([
            { month: new Date('2024-01-01T00:00:00Z'), count: 2 },
            { month: new Date('2024-02-01T00:00:00Z'), count: 2 },
            { month: new Date('2024-03-01T00:00:00Z'), count: 1 }
        ])
        await expect(
            CUSTOMERS.aggregate({ groupBy: { day: Group.day('name') }, measures: { n: Measure.count() } }, { executor })
        ).rejects.toThrow(/neither/)
    })
    it('a range key is a CASE computed once per row, beside the table; a map tile is refused', async () => {
        log.length = 0
        const rows = await CUSTOMERS.aggregate(
            {
                groupBy: { band: Group.ranges('balance', { low: { to: 6 }, high: { from: 6 } }) },
                measures: { count: Measure.count(), first: Measure.first('name', 'since') }
            },
            { executor }
        )
        expect(rows).toEqual([
            { band: 'low', count: 3, first: expect.any(String) as string },
            { band: 'high', count: 2, first: expect.any(String) as string }
        ])
        expect(log[0]).toMatch(/LEFT JOIN LATERAL \(SELECT CASE WHEN/)
        expect(log[0]).toMatch(/array_agg\(/)
        await expect(
            CUSTOMERS.aggregate(
                { groupBy: { t: Group.tile('name', 5) }, measures: { n: Measure.count() } },
                { executor }
            )
        ).rejects.toBeInstanceOf(UnsupportedOperationException)
    })
})

describe('Select over the clinic', () => {
    it('joins, groups and filters the groups', async () => {
        const c = EN_CUSTOMER.as('c')
        const u = UNITS.newTable('u')
        const query = select(u.NAME.as('name'), count().as('n'))
            .from(u)
            .leftJoin(c, c.UNIT_ID.eq(u.ID))
            .groupBy(u.NAME)
            .having(count().gt(1))
            .orderBy(u.NAME.asc())
        expect(query.toSql().sql).toBe(
            'SELECT "u"."NAME" AS "name", count(*) AS "n" FROM "CL_UNIT" AS "u" LEFT JOIN "CL_CUSTOMER" AS "c" ' +
                'ON "c"."UNIT_ID" = "u"."ID" GROUP BY "u"."NAME" HAVING count(*) > $1 ORDER BY "u"."NAME" ASC'
        )
        const rows = await query.fetch(executor)
        expect(rows.map((r) => [r.name, Number(r.n)])).toEqual([['Downtown', 2]])
    })
})

describe('JsonQueryBuilder short forms', () => {
    class Ticket {
        id?: number
        status?: 'OPEN' | 'CLOSED'
        customer?: Customer
    }

    it('read and write the bean property of the same name; an enum by its values', () => {
        // prettier-ignore
        const TICKETS = new JsonQueryBuilder<Ticket, EnCustomer>()
            .setBeanFactory(() => new Ticket())
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .addI64('id',     (t) => t.ID)
            .addEnm('status', ['OPEN', 'CLOSED'], (t) => t.NAME)
            .addBeanField('customer', CUSTOMERS, (cq) => cq.child.ID.eq(cq.parent.ID), (k) => k.addI64('id', (t) => t.ID))
            .build()
        expect(TICKETS.newProjectionBean()).toEqual(Object.assign(new Ticket(), { id: 0, status: 'OPEN' }))
        expect(TICKETS.fromJson({ id: 3, status: 'CLOSED', customer: { id: 3 } })).toEqual(
            Object.assign(new Ticket(), { id: 3, status: 'CLOSED', customer: Object.assign(new Customer(), { id: 3 }) })
        )
        expect(TICKETS.fromJson({ status: 'LOST' })).toEqual(new Ticket())
    })

    it('type-check the property against the kind of the field', () => {
        const qb = new JsonQueryBuilder<Ticket, EnCustomer>()
        // @ts-expect-error -- 'status' holds an enum, not a number
        qb.addI64('status', (t) => t.ID)
        // @ts-expect-error -- no such property
        qb.addStr('nope', (t) => t.NAME)
        // @ts-expect-error -- not one of the enum's values
        qb.addEnm('status', ['OPEN', 'GONE'], (t) => t.NAME)
        expect(qb).toBeDefined()
    })
})

describe('fetchAndCount: the slice and the total in one statement', () => {
    const byId = { orderBy: (t: { ID: Field<number> }) => [t.ID.asc()], executor }

    it('one statement, the count a scalar subquery of the select list, agreeing with fetch and fetchCount', async () => {
        const { items, totalItems } = await CUSTOMERS.fetchAndCount({ id: PV.i64 }, noWhere, {
            ...byId,
            offset: 1,
            limit: 2
        })
        expect(items.map((c) => c.id)).toEqual([2, 3])
        expect(totalItems).toBe(5)
        expect(log).toHaveLength(1)
        expect(log[0]).toMatch(/\(SELECT count\(\*\) AS "count" FROM "CL_CUSTOMER"/)
    })

    it('the filtered relations of the projection restrict the rows and the total alike', async () => {
        const downtown = new UnitCriteria().name().eq('Downtown')
        const projection: Customer = { id: PV.i64, unit: PV.filtered({ id: PV.i64, name: PV.str }, downtown) }
        const { items, totalItems } = await CUSTOMERS.fetchAndCount(projection, noWhere, { ...byId, limit: 1 })
        expect(items.map((c) => [c.id, c.unit?.name])).toEqual([[1, 'Downtown']])
        expect(totalItems).toBe(2)
    })

    it('a slice past the last row asks for the count alone; nothing matching needs no second statement', async () => {
        const past = await CUSTOMERS.fetchAndCount({ id: PV.i64 }, noWhere, { ...byId, offset: 10, limit: 2 })
        expect([past.items, past.totalItems]).toEqual([[], 5])
        expect(log).toHaveLength(2)

        log.length = 0
        const none = await CUSTOMERS.fetchAndCount({ id: PV.i64 }, (t, q) => q.where(t.ID.lt(0)), {
            ...byId,
            limit: 2
        })
        expect([none.items, none.totalItems]).toEqual([[], 0])
        expect(log).toHaveLength(1)
    })
})

describe('joined relations on every path of a list', () => {
    const prj = (): Customer => ({ id: PV.i64, unit: { name: PV.str }, phones: [{ number: PV.str }] })

    it('fetchAndCount: joined after the slice, out of the count', async () => {
        const { items, totalItems } = await CUSTOMERS.fetchAndCount(prj(), noWhere, {
            executor,
            orderBy: (t) => [t.ID.desc()],
            offset: 1,
            limit: 3
        })
        expect(items.map((c) => [c.id, c.unit?.name, c.phones?.length])).toEqual([
            [4, undefined, 0],
            [3, 'Harbor', 3],
            [2, 'Downtown', 1]
        ])
        expect(totalItems).toBe(5)
        const [statement] = log
        expect(statement).toMatch(/JOIN "CL_CUSTOMER" AS "c\d+" ON "c\d+"\."ID" = "k\d+"\."_k1" LEFT JOIN "CL_UNIT"/)
        expect(statement).toMatch(/\(SELECT count\(\*\) AS "count" FROM "CL_CUSTOMER" AS "c\d+"\) AS "_total"/)
    })

    it('fetchAfter and stream: each step joins them', async () => {
        const first = await CUSTOMERS.fetchAfter(prj(), noWhere, { executor, orderBy: (t) => [t.NAME.asc()], limit: 2 })
        const second = await CUSTOMERS.fetchAfter(prj(), noWhere, {
            executor,
            orderBy: (t) => [t.NAME.asc()],
            limit: 2,
            after: first.next
        })
        expect([...first.items, ...second.items].map((c) => [c.id, c.unit?.name])).toEqual([
            [1, 'Downtown'],
            [2, 'Downtown'],
            [3, 'Harbor'],
            [4, undefined]
        ])
        expect(log.every((s) => /LEFT JOIN "CL_UNIT" AS "u\d+" ON "u\d+"\."ID" = "c\d+"\."UNIT_ID"/.test(s))).toBe(true)
        const streamed: (string | undefined)[] = []
        for await (const c of CUSTOMERS.stream(prj(), noWhere, { executor, orderBy: (t) => [t.ID.asc()], max: 5 })) {
            streamed.push(c.unit?.name)
        }
        expect(streamed).toEqual(['Downtown', 'Downtown', 'Harbor', undefined, undefined])
    })

    it('a related key too long for an alias: the related object is written value by value', async () => {
        const longKey = 'aKeyLongerThanTheSixtyThreeBytesPostgresKeepsWholeInAColumnAliasName'
        type Long = Record<string, unknown>
        const LONG = new JsonQueryBuilder<Long, EnUnit>()
            .setAlias('lu')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_UNIT.as(alias))
            .addStr(
                longKey,
                (b) => b[longKey] as string | undefined,
                (b, v) => (b[longKey] = v),
                (t) => t.NAME
            )
            .build()
        const WITH_LONG = new JsonQueryBuilder<{ id?: number; unit?: Long }, EnCustomer>()
            .setAlias('wl')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .addI64(
                'id',
                (b) => b.id,
                (b, v) => (b.id = v),
                (t) => t.ID
            )
            .addBeanField(
                'unit',
                (b) => b.unit,
                (b, v) => (b.unit = v),
                LONG,
                (cq) => cq.where(cq.child.ID.eq(cq.parent.UNIT_ID))
            )
            .build()
        const rows = await WITH_LONG.fetch({ id: PV.i64, unit: { [longKey]: PV.str } }, noWhere, {
            executor,
            orderBy: (t) => [t.ID.asc()],
            limit: 3
        })
        expect(rows.map((r) => r.unit?.[longKey])).toEqual(['Downtown', 'Downtown', 'Harbor'])
        expect(log[0]).toMatch(/LEFT JOIN "CL_UNIT"/)
        expect(log[0]).toContain('array_to_string')
    })
})

describe('the JSON object of a row', () => {
    type Named = Record<string, unknown>
    const longKey = 'aKeyLongerThanTheSixtyThreeBytesPostgresKeepsWholeInAColumnAliasName'
    const named = (keys: readonly string[]): JsonQuery<Named, EnUnit> => {
        const qb = new JsonQueryBuilder<Named, EnUnit>()
            .setAlias('n')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_UNIT.as(alias))
            .setExecutor(() => executor)
        for (const key of keys) {
            qb.addStr(
                key,
                (b) => b[key] as string | undefined,
                (b, v) => (b[key] = v),
                (t) => t.NAME
            )
        }
        return qb.build()
    }
    const all = (keys: readonly string[]) => {
        const query = named(keys)
        const prj: Named = {}
        for (const key of keys) prj[key] = PV.str
        return query.fetch(prj, (t, q) => q.where(t.ID.eq(1)))
    }

    it('converts the row whole, its keys the aliases of the columns', async () => {
        const keys = ['id', 'with "quotes"', "it's", 'ação', 'ünï ☃']
        expect(await all(keys)).toEqual([Object.fromEntries(keys.map((k) => [k, 'Downtown']))])
        expect(log[0]).toContain('SELECT to_json(r) FROM')
    })

    it('a key PostgreSQL would cut as an alias: each value on its own, the key kept whole', async () => {
        expect(longKey.length).toBeGreaterThan(63)
        // 21 ☃ are 63 bytes (an alias kept whole); 22 are 66
        const keys = ['id', longKey, '☃'.repeat(21), '☃'.repeat(22)]
        expect(await all(keys)).toEqual([Object.fromEntries(keys.map((k) => [k, 'Downtown']))])
        expect(log[0]).toContain('array_to_string')
        log.length = 0
        await all(['id', '☃'.repeat(21)])
        expect(log[0]).not.toContain('array_to_string')
    })
})

describe('stream: steps past the cap of a cursor', () => {
    it('reads every row once, in order, in steps of the batch asked for, up to RowCap.MAX_BATCH', async () => {
        await db.exec(
            `INSERT INTO "CL_CUSTOMER" ("ID", "NAME") SELECT 1000 + n, 'Bulk ' || lpad(n::text, 4, '0') FROM generate_series(1, 2500) n`
        )
        const total = await CUSTOMERS.fetchCount(noWhere, { executor })
        log.length = 0
        const ids: number[] = []
        const stream = CUSTOMERS.stream({ id: PV.i64 }, noWhere, {
            executor,
            orderBy: (t) => [t.ID.asc()],
            max: total,
            batch: 2600
        })
        for await (const c of stream) ids.push(c.id!)
        expect(ids).toHaveLength(total)
        expect(ids).toEqual([...ids].sort((a, b) => a - b))
        // the count of `max`, then one step of 2600 rows — past the 1000 of a fetchAfter, which would take three
        expect(total).toBeGreaterThan(2 * 1000)
        const steps = log.filter((s) => s.includes('LIMIT'))
        expect(log.length - steps.length).toBe(1)
        expect(steps).toHaveLength(1)

        await expect(CUSTOMERS.fetchAfter({ id: PV.i64 }, noWhere, { executor, limit: 1200 })).rejects.toThrow(
            /1 to 1000 rows/
        )
        // largeStep: the same rows and cursor as steps of 1000, in one statement
        log.length = 0
        const large = await CUSTOMERS.fetchAfter({ id: PV.i64 }, noWhere, {
            executor,
            orderBy: (t) => [t.NAME.desc()],
            limit: 2000,
            largeStep: true
        })
        expect(log.filter((s) => s.includes('LIMIT'))).toHaveLength(1)
        let after: string | null = null
        const stepped: number[] = []
        for (let i = 0; i < 2; ++i) {
            const step = await CUSTOMERS.fetchAfter({ id: PV.i64 }, noWhere, {
                executor,
                orderBy: (t) => [t.NAME.desc()],
                limit: 1000,
                after
            })
            stepped.push(...step.items.map((c) => c.id!))
            after = step.next
        }
        expect(large.items.map((c) => c.id!)).toEqual(stepped)
        expect(large.next).toBe(after)
        await expect(
            CUSTOMERS.fetchAfter({ id: PV.i64 }, noWhere, { executor, limit: 10_001, largeStep: true })
        ).rejects.toThrow(/1 to 10000 rows/)
        const tooBig = CUSTOMERS.stream({ id: PV.i64 }, noWhere, { executor, first: 5, batch: 10_001 })
        await expect(tooBig[Symbol.asyncIterator]().next()).rejects.toThrow(/1 to 10000 rows/)
    })
})

describe('distinct values: an empty text as the blank', () => {
    class Tagged {
        label?: string
    }

    it("comes from a column written as nullif(column, '')", async () => {
        await db.exec(`UPDATE "CL_PHONE" SET "LABEL" = '' WHERE "NUMBER" = '112'`)
        // prettier-ignore
        const LABELS = new JsonQueryBuilder<Tagged, EnPhone>()
            .setBeanFactory(() => new Tagged())
            .setTableFactory((alias) => EN_PHONE.as(alias))
            .addStr('label', (t) => sql<string>`nullif(${t.LABEL}, '')`)
            .build()
        const plain = await LABELS.distinctValues('label', noWhere, { executor, limit: 10 })
        const raw = await select(count().as('n')).from(EN_PHONE).where(EN_PHONE.LABEL.eq('')).fetch(executor)
        expect(Number(raw[0]?.['n'])).toBe(1)
        expect(plain.values[0]?.value).toBe(null)
        expect(plain.values.some((v) => v.value === '')).toBe(false)
        const blank = await select(count().as('n'))
            .from(EN_PHONE)
            .where(sql`nullif(${EN_PHONE.LABEL}, '') IS NULL`)
            .fetch(executor)
        expect(plain.values[0]?.count).toBe(Number(blank[0]?.['n']))
    })
})
