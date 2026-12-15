import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProjectionValues } from 'wdc-persistence-domain'
import { PgConnectionPool } from 'wdc-persistence-node/pg'
import { PreparedPgliteSession } from 'wdc-persistence-pglite'

import type { SqlExecutor, SqlRow } from '../sql/Statement.js'
import { Table } from '../sql/Table.js'
import type { JsonDialect } from './JsonDialect.js'
import type { JsonQuery } from './JsonQuery.js'
import { JsonQueryBuilder } from './JsonQueryBuilder.js'
import { parseJsonText } from './JsonText.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'

// Measurements of the query shapes, on 5000 rows: to-one relations joined (their columns, the JSON built in the row's
// projection) against correlated subqueries, the root slice cut over the key against LIMIT/OFFSET on the projected
// query, the native JSON.parse against the exact parser, and statements sent unnamed against prepared (their plans
// reused). Run with WDC_BENCH=1 (PGlite) and WDC_PG_URL (PostgreSQL), --silent=false; the numbers go to the console.

const PV = ProjectionValues.INSTANCE
const ROWS = 5000

class EnBenchUnit extends Table {
    constructor(alias?: string) {
        super('BENCH_UNIT', alias)
    }
    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
}

class EnBenchCustomer extends Table {
    constructor(alias?: string) {
        super('BENCH_CUSTOMER', alias)
    }
    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
    readonly UNIT_ID = this.column<number>('UNIT_ID')
    readonly REFERRER_ID = this.column<number>('REFERRER_ID')
    readonly BALANCE = this.column<string>('BALANCE')
}

interface BenchUnit {
    id?: number
    name?: string
    customers?: BenchCustomer[]
}
interface BenchCustomer {
    id?: number
    name?: string
    balance?: string
    unit?: BenchUnit
    referrer?: BenchCustomer
}

const DDL = `
CREATE TABLE "BENCH_UNIT" ("ID" BIGINT PRIMARY KEY, "NAME" TEXT NOT NULL);
CREATE TABLE "BENCH_CUSTOMER" (
    "ID" BIGINT PRIMARY KEY, "NAME" TEXT NOT NULL, "UNIT_ID" BIGINT, "REFERRER_ID" BIGINT, "BALANCE" NUMERIC(12, 2)
);
INSERT INTO "BENCH_UNIT" SELECT i, 'Unit ' || i FROM generate_series(1, 60) AS i;
INSERT INTO "BENCH_CUSTOMER"
    SELECT i, md5(i::text), 1 + i % 60, CASE WHEN i % 3 = 0 THEN NULL ELSE 1 + (i * 7) % ${ROWS} END, (i % 997) * 1.25
    FROM generate_series(1, ${ROWS}) AS i;
ANALYZE "BENCH_UNIT"; ANALYZE "BENCH_CUSTOMER";
`

function mappings(dialect: JsonDialect, executor: () => SqlExecutor) {
    const units: JsonQuery<BenchUnit, EnBenchUnit> = new JsonQueryBuilder<BenchUnit, EnBenchUnit>()
        .setAlias('u')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => new EnBenchUnit(alias))
        .setExecutor(executor)
        .setDialect(dialect)
        .setOrdering((t) => [t.ID.asc()])
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (t) => t.ID
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (t) => t.NAME
        )
        .lazy((qb) => qb.addBeanListField('customers', customers, (cq) => cq.child.UNIT_ID.eq(cq.parent.ID)))
        .build()
    const customers: JsonQuery<BenchCustomer, EnBenchCustomer> = new JsonQueryBuilder<BenchCustomer, EnBenchCustomer>()
        .setAlias('c')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => new EnBenchCustomer(alias))
        .setExecutor(executor)
        .setDialect(dialect)
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (t) => t.ID
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (t) => t.NAME
        )
        .addDec(
            'balance',
            (b) => b.balance,
            (b, v) => (b.balance = v),
            (t) => t.BALANCE
        )
        .lazy((qb) => {
            qb.addBeanField(
                'unit',
                (b) => b.unit,
                (b, v) => (b.unit = v),
                units,
                (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().UNIT_ID)),
                (key) => key.addI64('id', (t) => t.UNIT_ID)
            )
            qb.addBeanField(
                'referrer',
                (b) => b.referrer,
                (b, v) => (b.referrer = v),
                customers,
                (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().REFERRER_ID)),
                (key) => key.addI64('id', (t) => t.REFERRER_ID)
            )
        })
        .setOrdering((t) => [t.ID.asc()])
        .build()
    return { customers, units }
}

const noLateral: JsonDialect = Object.assign(Object.create(PostgresJsonDialect.INSTANCE) as JsonDialect, {
    supportsLateralJoin: () => false
})

async function median(runs: number, work: () => Promise<unknown>): Promise<number> {
    for (let i = 0; i < 3; i++) await work()
    const times: number[] = []
    for (let i = 0; i < runs; i++) {
        const start = performance.now()
        await work()
        times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    return Math.round(times[Math.floor(times.length / 2)] * 100) / 100
}

/** The executors of a database: statements sent unnamed, and prepared (named, their plans reused). */
interface Connected {
    readonly executor: SqlExecutor
    readonly prepared: SqlExecutor
    close(): Promise<void>
}

function bench(name: string, connect: () => Promise<Connected>) {
    describe(name, () => {
        let executor: SqlExecutor
        let prepared: SqlExecutor
        let close: () => Promise<void>
        beforeAll(async () => {
            ;({ executor, prepared, close } = await connect())
        }, 60_000)
        afterAll(() => close?.())

        it('to-one relations: joined against correlated subquery', async () => {
            const lateral = mappings(PostgresJsonDialect.INSTANCE, () => executor).customers
            const scalar = mappings(noLateral, () => executor).customers
            const prj = (): BenchCustomer => ({
                id: PV.i64,
                name: PV.str,
                unit: { id: PV.i64, name: PV.str },
                referrer: { id: PV.i64, name: PV.str, unit: { name: PV.str } }
            })
            const all = (q: JsonQuery<BenchCustomer, EnBenchCustomer>) =>
                q.fetch(prj(), () => undefined, { orderBy: (t) => [t.ID.asc()] })
            const a = await all(lateral)
            const b = await all(scalar)
            expect(a).toEqual(b)
            expect(a).toHaveLength(ROWS)
            const timeScalar = await median(9, () => all(scalar))
            const timeLateral = await median(9, () => all(lateral))
            console.log(
                `[${name}] ${ROWS} rows, 2 to-one relations (3 joins): subquery ${timeScalar} ms, joined ${timeLateral} ms`
            )
        }, 300_000)

        it('to-one relations at the root: one row, a page, and inside a collection', async () => {
            const lateral = mappings(PostgresJsonDialect.INSTANCE, () => executor)
            const scalar = mappings(noLateral, () => executor)
            const prj = (): BenchCustomer => ({
                id: PV.i64,
                name: PV.str,
                unit: { id: PV.i64, name: PV.str },
                referrer: { id: PV.i64, name: PV.str, unit: { name: PV.str } }
            })
            type Q = JsonQuery<BenchCustomer, EnBenchCustomer>
            // one row: without a limit the root joins its relations; with limit 1 (fetchById) they are subqueries
            const one = (q: Q) => q.fetch(prj(), (t, s) => s.where(t.ID.eq(4001)))
            const oneById = (q: Q) => q.fetch(prj(), (t, s) => s.where(t.ID.eq(4001)), { limit: 1 })
            expect(await oneById(lateral.customers)).toEqual(await one(lateral.customers))
            const timeSub = await median(51, () => one(scalar.customers))
            const timeOne = await median(51, () => one(lateral.customers))
            const timeById = await median(51, () => oneById(lateral.customers))
            console.log(
                `[${name}] one row by id: subquery ${timeSub} ms, joined ${timeOne} ms; ` +
                    `limit 1 as fetchById (subquery) ${timeById} ms`
            )
            const page = (q: Q) => q.fetch(prj(), () => undefined, { orderBy: (t) => [t.ID.asc()], limit: 50 })
            const deep = (q: Q) =>
                q.fetch(prj(), () => undefined, { orderBy: (t) => [t.NAME.asc(), t.ID.asc()], offset: 4000, limit: 50 })
            for (const [label, work, runs] of [
                ['a page of 50 by id', page, 31],
                ['a page of 50 at offset 4000 by name', deep, 31]
            ] as const) {
                expect(await work(lateral.customers)).toEqual(await work(scalar.customers))
                const timeScalar = await median(runs, () => work(scalar.customers))
                const timeLateral = await median(runs, () => work(lateral.customers))
                console.log(`[${name}] ${label}: subquery ${timeScalar} ms, joined ${timeLateral} ms`)
            }
            // a collection whose elements have to-one relations: the units with their customers and referrers
            const list = (units: number) => () =>
                lateral.units.fetch(
                    { id: PV.i64, customers: [{ id: PV.i64, name: PV.str, referrer: { name: PV.str } }] },
                    (t, s) => s.where(t.ID.le(units))
                )
            for (const units of [6, 60]) {
                const rows = await list(units)()
                const elements = rows.reduce((n, u) => n + (u.customers?.length ?? 0), 0)
                const time = await median(15, list(units))
                console.log(`[${name}] ${units} units, ${elements} customers with a referrer each: ${time} ms`)
            }
        }, 300_000)

        it('statements: unnamed against prepared, their plans reused', async () => {
            const unnamed = mappings(PostgresJsonDialect.INSTANCE, () => executor).customers
            const named = mappings(PostgresJsonDialect.INSTANCE, () => prepared).customers
            const prj = (): BenchCustomer => ({
                id: PV.i64,
                name: PV.str,
                unit: { id: PV.i64, name: PV.str },
                referrer: { id: PV.i64, name: PV.str, unit: { name: PV.str } }
            })
            type Q = JsonQuery<BenchCustomer, EnBenchCustomer>
            let id = 0
            // a different row each time: the same text, other values
            const byId = (q: Q) => q.fetch(prj(), (t, s) => s.where(t.ID.eq(1 + (id++ % ROWS))), { limit: 1 })
            const page = (q: Q) =>
                q.fetch(prj(), (t, s) => s.where(t.ID.gt(id++ % 4000)), { orderBy: (t) => [t.ID.asc()], limit: 50 })
            const ids = (q: Q) =>
                q.fetch(prj(), (t, s) => s.where(t.ID.in([1, 2, 3, 4, 5, 6, 7].slice(0, 1 + (id++ % 7)))))
            for (const [label, work, runs] of [
                ['one row by id', byId, 101],
                ['a page of 50', page, 51],
                ['1 to 7 rows by an id list', ids, 101]
            ] as const) {
                id = 0
                const read = await work(named)
                id = 0
                expect(read).toEqual(await work(unnamed))
                const timeUnnamed = await median(runs, () => work(unnamed))
                const timeNamed = await median(runs, () => work(named))
                console.log(`[${name}] ${label}: unnamed ${timeUnnamed} ms, prepared ${timeNamed} ms`)
            }
        }, 300_000)

        it('root slice: cut over the key against LIMIT/OFFSET on the projected query', async () => {
            const q = mappings(PostgresJsonDialect.INSTANCE, () => executor).customers
            const prj = (): BenchCustomer => ({ id: PV.i64, name: PV.str, unit: { name: PV.str } })
            const old = () => q.fetch(prj(), (t, s) => s.orderBy(t.NAME.asc(), t.ID.asc()).limit(50).offset(4000))
            const sliced = () =>
                q.fetch(prj(), () => undefined, {
                    orderBy: (t) => [t.NAME.asc(), t.ID.asc()],
                    offset: 4000,
                    limit: 50
                })
            expect(await sliced()).toEqual(await old())
            const timeOld = await median(15, old)
            const timeSliced = await median(15, sliced)
            console.log(
                `[${name}] page of 50 at offset 4000 of ${ROWS}, by name: LIMIT/OFFSET ${timeOld} ms, key slice ${timeSliced} ms`
            )
        }, 300_000)

        it('parsing: JSON.parse against the exact parser', async () => {
            const q = mappings(PostgresJsonDialect.INSTANCE, () => executor).customers
            const query = q.select({ id: PV.i64, name: PV.str, unit: { id: PV.i64, name: PV.str } }, () => undefined)
            const rows = await query.fetch(executor)
            const texts = rows.map((r) => String(r['c_json']))
            const timeExact = await median(15, async () => texts.map(parseJsonText))
            const timeNative = await median(15, async () => texts.map((t) => JSON.parse(t) as unknown))
            // end to end: the same projection with and without a decimal (exact parse forced)
            const plain = await median(9, () => q.fetch({ id: PV.i64, name: PV.str }, () => undefined))
            const exact = await median(9, () => q.fetch({ id: PV.i64, name: PV.str, balance: '0' }, () => undefined))
            console.log(
                `[${name}] parse ${ROWS} rows: exact ${timeExact} ms, JSON.parse ${timeNative} ms; ` +
                    `fetch {id, name} ${plain} ms, with a decimal (exact) ${exact} ms`
            )
        }, 300_000)
    })
}

const BENCH = process.env.WDC_BENCH === '1'
const PG_URL = process.env.WDC_PG_URL

describe.skipIf(!BENCH)('bench', () => {
    bench('PGlite', async () => {
        const db = new PGlite()
        await db.exec(DDL)
        const session = new PreparedPgliteSession(db)
        return {
            executor: {
                async query(text, params) {
                    const result = await db.query<SqlRow>(text, params as unknown[])
                    return { rows: result.rows, rowCount: result.affectedRows }
                }
            },
            prepared: {
                async query(text, params) {
                    const result = await session.query<SqlRow>(text, params as unknown[])
                    return { rows: result.rows, rowCount: result.affectedRows }
                }
            },
            close: () => db.close()
        }
    })
})

describe.skipIf(!BENCH || !PG_URL)('bench', () => {
    bench('PostgreSQL', async () => {
        const schema = `wdc_bench_${process.pid}`
        const admin = new pg.Client({ connectionString: PG_URL })
        await admin.connect()
        await admin.query(`CREATE SCHEMA "${schema}"`)
        const pool = new pg.Pool({ connectionString: PG_URL, options: `-c search_path="${schema}"`, max: 2 })
        await pool.query(DDL)
        const named = new PgConnectionPool(pool)
        return {
            executor: pool as unknown as SqlExecutor,
            prepared: {
                async query(text, params) {
                    const connection = await named.acquire()
                    try {
                        return await connection.query(text, params)
                    } finally {
                        connection.release()
                    }
                }
            },
            close: async () => {
                await pool.end()
                await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
                await admin.end()
            }
        }
    })
})
