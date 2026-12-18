import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

import { sql } from './Field.js'
import { cte, insertInto, select, statement, update, type SqlExecutor } from './Statement.js'
import { Sequence, Table, unnestTable, valuesTable } from './Table.js'

// The upserts, the inserts of a query, the statements written as SQL and the queue's next row, run on the database:
// tables in a schema of their own, named by the classes.

function tables(schema: string) {
    class Stock extends Table {
        static readonly STOCK = new Stock()

        constructor(alias?: string) {
            super('stock', alias, schema)
        }

        readonly PRODUCT = this.column<number>('product', { primaryKey: true })
        readonly UNIT = this.column<number>('unit', { primaryKey: true })
        readonly QTY = this.column<number>('qty')
        readonly NOTE = this.column<string | null>('note')
    }

    class Queue extends Table {
        static readonly QUEUE = new Queue()

        constructor(alias?: string) {
            super('queue', alias, schema)
        }

        readonly ID = this.column<number>('id', { primaryKey: true })
        readonly STATUS = this.column<string>('status')
    }

    class Pair extends Table {
        static readonly PAIR = new Pair()

        constructor(alias?: string) {
            super('pair', alias, schema)
        }

        readonly A = this.column<number | null>('a')
        readonly B = this.column<number>('b')
        readonly C = this.column<number>('c')
        readonly N = this.column<number>('n')
    }

    return {
        STOCK: Stock.STOCK,
        QUEUE: Queue.QUEUE,
        PAIR: Pair.PAIR,
        QUEUE_SEQ: new Sequence('queue_id_seq', schema),
        ddl: `
            CREATE SCHEMA "${schema}";
            CREATE TABLE "${schema}".stock (product int, unit int, qty int NOT NULL, note text,
                                           PRIMARY KEY (product, unit));
            CREATE TABLE "${schema}".queue (id serial PRIMARY KEY, status text NOT NULL);
            CREATE TABLE "${schema}".pair (a int, b int NOT NULL, c int NOT NULL, n int NOT NULL);
            CREATE UNIQUE INDEX pair_abc ON "${schema}".pair (a, b, c) WHERE a IS NOT NULL;`
    }
}

interface Db {
    readonly executor: SqlExecutor
    exec(sql: string): Promise<void>
}

function writeChecks(name: string, connect: () => Promise<Db>, schema: string) {
    const { STOCK: t, QUEUE: q, PAIR: pair, QUEUE_SEQ, ddl } = tables(schema)
    let db: Db
    const rows = async () =>
        (
            await select(t.PRODUCT, t.UNIT, t.QTY, t.NOTE)
                .from(t)
                .orderBy(t.PRODUCT.asc(), t.UNIT.asc())
                .fetch(db.executor)
        ).map((r) => [r['product'], r['unit'], r['qty'], r['note']])
    const reset = async () => {
        await db.exec(`TRUNCATE "${schema}".stock; TRUNCATE "${schema}".queue RESTART IDENTITY`)
        await insertInto(t)
            .values(
                [
                    [1, 1, 5],
                    [1, 2, 6]
                ],
                (row, [p, u, n]) => row.set(t.PRODUCT, p!).set(t.UNIT, u!).set(t.QTY, n!)
            )
            .execute(db.executor)
    }

    describe(name, () => {
        it('ON CONFLICT DO NOTHING: the new row inserted and returned, the one that conflicts neither', async () => {
            db = await connect()
            await db.exec(ddl)
            await reset()
            const upsert = (p: number, u: number, n: number) =>
                insertInto(t).set(t.PRODUCT, p).set(t.UNIT, u).set(t.QTY, n).onConflict(t.PRODUCT, t.UNIT).doNothing()
            expect(await upsert(1, 1, 99).execute(db.executor)).toBe(0)
            expect(await upsert(1, 3, 7).returning(t.PRODUCT, t.UNIT).fetch(db.executor)).toEqual([
                { product: 1, unit: 3 }
            ])
            expect(await upsert(1, 2, 99).returning(t.QTY).fetch(db.executor)).toEqual([])
            // with no target, any unique index
            expect(
                await insertInto(t)
                    .set(t.PRODUCT, 1)
                    .set(t.UNIT, 1)
                    .set(t.QTY, 0)
                    .onConflict()
                    .doNothing()
                    .execute(db.executor)
            ).toBe(0)
            expect(await rows()).toEqual([
                [1, 1, 5, null],
                [1, 2, 6, null],
                [1, 3, 7, null]
            ])
        }, 60_000)

        it('ON CONFLICT DO UPDATE: EXCLUDED, the row already there, the WHERE; with and without RETURNING', async () => {
            await reset()
            const add = (p: number, u: number, n: number, note: string) =>
                insertInto(t)
                    .set(t.PRODUCT, p)
                    .set(t.UNIT, u)
                    .set(t.QTY, n)
                    .set(t.NOTE, note)
                    .onConflict(t.PRODUCT, t.UNIT)
                    .doUpdate((row, excluded) =>
                        row
                            .set(t.QTY, sql<number>`${t.QTY} + ${excluded(t.QTY)}`)
                            .set(t.NOTE, excluded(t.NOTE))
                            .where(t.QTY.lt(10))
                    )
            expect(await add(1, 1, 3, 'more').returning(t.QTY, t.NOTE).fetch(db.executor)).toEqual([
                { qty: 8, note: 'more' }
            ])
            expect(await add(2, 1, 4, 'new').returningAll().fetch(db.executor)).toEqual([
                { product: 2, unit: 1, qty: 4, note: 'new' }
            ])
            // the WHERE leaves the row out: neither updated nor inserted
            expect(await add(1, 1, 2, 'to ten').execute(db.executor)).toBe(1)
            expect(await add(1, 1, 1, 'kept out').execute(db.executor)).toBe(0)
            expect(await rows()).toEqual([
                [1, 1, 10, 'to ten'],
                [1, 2, 6, null],
                [2, 1, 4, 'new']
            ])
        })

        it('ON CONFLICT over a partial unique index: its predicate in the target, the second insert an update', async () => {
            await db.exec(`TRUNCATE "${schema}".pair`)
            const put = (a: number | null, n: number) =>
                insertInto(pair)
                    .set(pair.A, a)
                    .set(pair.B, 2)
                    .set(pair.C, 3)
                    .set(pair.N, n)
                    .onConflict([pair.A, pair.B, pair.C], { where: pair.A.isNotNull() })
                    .doUpdate((row, excluded) => row.set(pair.N, sql<number>`${pair.N} + ${excluded(pair.N)}`))
                    .returning(pair.N)
            expect(await put(1, 5).fetch(db.executor)).toEqual([{ n: 5 }])
            expect(await put(1, 7).fetch(db.executor)).toEqual([{ n: 12 }])
            // a null a is outside the index: each insert a row of its own
            expect(await put(null, 1).fetch(db.executor)).toEqual([{ n: 1 }])
            expect(await put(null, 1).fetch(db.executor)).toEqual([{ n: 1 }])
            const all = await select(pair.A, pair.N).from(pair).orderBy(pair.A.asc().nullsLast()).fetch(db.executor)
            expect(all).toEqual([
                { a: 1, n: 12 },
                { a: null, n: 1 },
                { a: null, n: 1 }
            ])
            // without the predicate, PostgreSQL finds no index for the target
            await expect(
                insertInto(pair)
                    .set(pair.A, 1)
                    .set(pair.B, 2)
                    .set(pair.C, 3)
                    .set(pair.N, 0)
                    .onConflict(pair.A, pair.B, pair.C)
                    .doNothing()
                    .execute(db.executor)
            ).rejects.toThrow(/no unique or exclusion constraint matching the ON CONFLICT specification/)
        })

        it('INSERT … SELECT of a VALUES of several rows, and of an unnest, with ON CONFLICT DO NOTHING', async () => {
            await reset()
            const v = valuesTable('v', { product: 'integer', unit: 'integer', qty: 'integer' }, [
                [1, 1, 50],
                [3, 1, 30],
                [3, 2, 31]
            ])
            const fromValues = insertInto(t, [t.PRODUCT, t.UNIT, t.QTY])
                .select(select(v.field('product'), v.field('unit'), v.field('qty')).from(v))
                .onConflict(t.PRODUCT, t.UNIT)
                .doNothing()
                .returning(t.PRODUCT, t.UNIT)
            expect(await fromValues.fetch(db.executor)).toEqual([
                { product: 3, unit: 1 },
                { product: 3, unit: 2 }
            ])
            const items = Array.from({ length: 2000 }, (_, i) => [10 + i, 1, i] as const)
            const u = unnestTable('u', { product: 'integer', unit: 'integer', qty: 'integer' }, [...items, [1, 2, 0]])
            const fromUnnest = insertInto(t, [t.PRODUCT, t.UNIT, t.QTY])
                .select(select(u.field('product'), u.field('unit'), u.field('qty')).from(u))
                .onConflict(t.PRODUCT, t.UNIT)
                .doNothing()
            expect(fromUnnest.toSql().params).toHaveLength(3)
            expect(await fromUnnest.execute(db.executor)).toBe(2000)
            // no row: a table of none, nothing inserted
            const none = valuesTable('v', { product: 'integer', unit: 'integer', qty: 'integer' }, [])
            expect(
                await insertInto(t, [t.PRODUCT, t.UNIT, t.QTY])
                    .select(select(none.field('product'), none.field('unit'), none.field('qty')).from(none))
                    .execute(db.executor)
            ).toBe(0)
            const counted = await statement`select count(*)::int as n from ${t}`.fetchOne(db.executor)
            expect(counted).toEqual({ n: 2004 })
        })

        it('a statement written as SQL: its values bound', async () => {
            await reset()
            expect(
                await statement`select qty from ${t} where product = ${1} and unit = ${2}`.fetch(db.executor)
            ).toEqual([{ qty: 6 }])
            expect(
                await statement(sql`select ${t.QTY} from ${t} where ${t.UNIT} = ${1}`).fetchOne(db.executor)
            ).toEqual({
                qty: 5
            })
            expect(await statement`update ${t} set qty = qty + ${1}`.execute(db.executor)).toBe(2)
            expect(await statement`select 1 where false`.fetchOne(db.executor)).toBeNull()
        })

        it('the queue: the next new row, locked, taken by an UPDATE … FROM a WITH, in order, until none', async () => {
            await reset()
            await insertInto(q)
                .values(['new', 'done', 'new'], (row, status) => row.set(q.STATUS, status))
                .execute(db.executor)
            const take = () => {
                const next = cte(
                    'nxt',
                    select(q.ID)
                        .from(q)
                        .where(q.STATUS.eq('new'))
                        .orderBy(q.ID.asc())
                        .limit(1)
                        .forUpdate({ skipLocked: true })
                )
                return update(q)
                    .with(next)
                    .set(q.STATUS, 'taken')
                    .from(next)
                    .where(q.ID.eq(next.field('id')))
                    .returningAll()
            }
            expect(await take().fetch(db.executor)).toEqual([{ id: 1, status: 'taken' }])
            expect(await take().fetch(db.executor)).toEqual([{ id: 3, status: 'taken' }])
            expect(await take().fetch(db.executor)).toEqual([])
            expect(Number((await select(QUEUE_SEQ.nextval().as('n')).fetchOne(db.executor))?.['n'])).toBe(4)
            const distinct = await select(q.STATUS).distinct().from(q).orderBy(q.STATUS.asc()).fetch(db.executor)
            expect(distinct).toEqual([{ status: 'done' }, { status: 'taken' }])
        })
    })
}

describe('writes — PGlite', () => {
    let pglite: PGlite | undefined
    afterAll(() => pglite?.close())
    writeChecks(
        'PGlite',
        async () => {
            pglite = await PGlite.create()
            const p = pglite
            return {
                executor: {
                    query: async (text, params) => {
                        const r = await p.query<Record<string, unknown>>(text, params as unknown[])
                        return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }
                    }
                },
                exec: async (text) => {
                    await p.exec(text)
                }
            }
        },
        'wdc_writes'
    )
})

const PG_URL = process.env.WDC_PG_URL

describe.skipIf(!PG_URL)('writes — PostgreSQL (WDC_PG_URL)', () => {
    const schema = `wdc_writes_${process.pid}_${Date.now()}`
    const clients: pg.Client[] = []
    const client = async () => {
        const c = new pg.Client({ connectionString: PG_URL })
        await c.connect()
        clients.push(c)
        return c
    }
    const executorOf = (c: pg.Client): SqlExecutor => ({ query: (text, params) => c.query(text, params as unknown[]) })
    afterAll(async () => {
        await clients[0]?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        for (const c of clients) await c.end()
    })
    writeChecks(
        'PostgreSQL',
        async () => {
            const c = await client()
            return {
                executor: executorOf(c),
                exec: async (text) => {
                    await c.query(text)
                }
            }
        },
        schema
    )

    it('the queue: two transactions at once take different rows, neither waiting for the other', async () => {
        const { QUEUE: q } = tables(schema)
        const [a, b] = [await client(), await client()]
        await a.query(`TRUNCATE "${schema}".queue RESTART IDENTITY`)
        await insertInto(q)
            .values(['new', 'new', 'new'], (row, status) => row.set(q.STATUS, status))
            .execute(executorOf(a))
        const take = () => {
            const next = cte(
                'nxt',
                select(q.ID)
                    .from(q)
                    .where(q.STATUS.eq('new'))
                    .orderBy(q.ID.asc())
                    .limit(1)
                    .forUpdate({ skipLocked: true })
            )
            return update(q)
                .with(next)
                .set(q.STATUS, 'taken')
                .from(next)
                .where(q.ID.eq(next.field('id')))
                .returning(q.ID)
        }
        await a.query('BEGIN')
        await b.query('BEGIN')
        // b sets a lock timeout: should it wait for a's row, it fails instead of hanging the test
        await b.query(`SET LOCAL lock_timeout = '2s'`)
        const first = await take().fetch(executorOf(a))
        const second = await take().fetch(executorOf(b))
        expect(first).toEqual([{ id: 1 }])
        expect(second).toEqual([{ id: 2 }])
        await a.query('COMMIT')
        await b.query('ROLLBACK')
        // b's row is new again, and the next to take
        expect(await take().fetch(executorOf(a))).toEqual([{ id: 2 }])
    }, 30_000)
})
