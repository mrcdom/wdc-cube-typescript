import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectionList, ProjectionValues } from 'wdc-framework-domain'

import { count, sql, type Field } from '../sql/Field.js'
import { select, type SqlExecutor, type SqlRow } from '../sql/Statement.js'
import {
    CLINIC_DDL,
    CLINIC_SEED,
    Customer,
    CUSTOMERS,
    EN_CUSTOMER,
    EN_TAG,
    EnCustomer,
    EnTag,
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

    it('parses with JSON.parse when no field needs exact numbers, keeping the text otherwise', async () => {
        const parse = vi.spyOn(JSON, 'parse')
        try {
            const rowsParsed = () => parse.mock.calls.filter(([text]) => String(text).startsWith('{"id"')).length
            await customers({ id: PV.i64, name: PV.str, phoneNumbers: [PV.str] })
            expect(rowsParsed()).toBe(5)
            parse.mockClear()
            const exact = await customers({ id: PV.i64, balance: '0' })
            expect(rowsParsed()).toBe(0)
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

    it('are read through a lateral join', async () => {
        await customers(prj())
        expect(log[0]).toContain('LEFT JOIN LATERAL')
        expect(log[0]).toMatch(/coalesce\("j\d+"\."u_json"/)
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
        expect(log.at(-1)).not.toContain('LATERAL') // the key alone: from the row itself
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
        expect(log.at(-1)).toContain('LEFT JOIN LATERAL')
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
            /WHERE "c\d+"\."ID" IN \(SELECT "c\d+"\."ID" FROM "CL_CUSTOMER" AS "c\d+" ORDER BY .* LIMIT \$\d+ OFFSET \$\d+\)/
        )
    })

    it('honors the where clause and the filtered relations in the cut', async () => {
        const page = await customers(
            { id: PV.i64, unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().unitId().eq(1)) },
            { orderBy: (t) => [t.ID.desc()], limit: 1 }
        )
        expect(page.map((c) => c.id)).toEqual([2])
    })

    it('matches a composite key as a row value', async () => {
        const page = await PHONES.fetch({ number: PV.str }, noWhere, {
            executor,
            orderBy: (t) => [t.NUMBER.desc()],
            offset: 1,
            limit: 3
        })
        expect(page.map((p) => p.number)).toEqual(['312', '311', '211'])
        expect(log[0]).toMatch(
            /\("ph\d+"\."CUSTOMER_ID", "ph\d+"\."POS"\) IN \(SELECT "ph\d+"\."CUSTOMER_ID", "ph\d+"\."POS"/
        )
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
            .addBeanField('customer', CUSTOMERS, (cq) => cq.child.ID.eq(cq.parent.ID), null, (k) => k.addI64('id', (t) => t.ID))
            .build()
        expect(TICKETS.newProjectionBean()).toEqual(Object.assign(new Ticket(), { id: 0, status: 'OPEN' }))
        expect(TICKETS.fromJson({ id: 3, status: 'CLOSED', customer: { id: 3 } })).toEqual(
            Object.assign(new Ticket(), { id: 3, status: 'CLOSED', customer: Object.assign(new Customer(), { id: 3 }) })
        )
        expect(TICKETS.fromJson({ status: 'LOST' })).toEqual(new Ticket())
    })

    it('a relation without conditions applies none of the related criteria', async () => {
        // prettier-ignore
        const PLAIN = new JsonQueryBuilder<Customer, EnCustomer>()
            .setAlias('c')
            .setBeanFactory(() => new Customer())
            .setTableFactory((alias) => EN_CUSTOMER.as(alias))
            .addI64('id', (t) => t.ID)
            .addBeanField('unit', UNITS, (cq) => cq.child.ID.eq(cq.parent.UNIT_ID))
            .build()
        const downtown = (): Customer => ({
            id: PV.i64,
            unit: PV.filtered({ id: PV.i64 }, new UnitCriteria().name().eq('Downtown'))
        })
        const options = { executor, orderBy: (t: EnCustomer) => [t.ID.asc()] }
        // only a related row is required: every customer whose unit exists
        expect((await PLAIN.fetch(downtown(), noWhere, options)).map((c) => c.id)).toEqual([1, 2, 3])
        // with the unit's conditions (CUSTOMERS passes applyUnitConditions), only Downtown's
        expect((await customers(downtown())).map((c) => c.id)).toEqual([1, 2])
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
