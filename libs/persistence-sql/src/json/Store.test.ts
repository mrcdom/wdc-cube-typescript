import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { InvalidRequestException, ProjectionList, ProjectionSet, ProjectionValues } from 'wdc-persistence-domain'

import { Table } from '../sql/Table.js'
import { inline, sql, type SortField } from '../sql/Field.js'
import { select, type SqlExecutor, type SqlRow } from '../sql/Statement.js'
import {
    EN_USER,
    EnPurchase,
    EnUser,
    Product,
    ProductCriteria,
    ProductRepositoryImpl,
    Purchase,
    PurchaseCriteria,
    PurchaseItem,
    PurchaseItemCriteria,
    PurchaseItemRepositoryImpl,
    PurchaseRepositoryImpl,
    STORE_DDL,
    StoreDb,
    User,
    UserCriteria,
    UserRepositoryImpl
} from '../test-fixtures/index.js'
import type { JsonDialect } from './JsonDialect.js'
import { JsonQueryBuilder } from './JsonQueryBuilder.js'
import { JsonSqlUtils } from './JsonSqlUtils.js'
import { parseJsonText } from './JsonText.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'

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

const users = new UserRepositoryImpl()
const products = new ProductRepositoryImpl()
const purchases = new PurchaseRepositoryImpl()
const items = new PurchaseItemRepositoryImpl()

const IMAGE = Uint8Array.from({ length: 200 }, (_, i) => (i * 7) & 0xff)
const JAN_15 = new Date(Date.UTC(2024, 0, 15, 12, 30, 0, 123))
const FEB_01 = new Date(Date.UTC(2024, 1, 1, 9, 0, 0))

function product(name: string, price: number, extra?: Partial<Product>): Product {
    return Object.assign(new Product(), { name, price, description: `${name}!`, ...extra })
}

function item(productId: number, amount: number): PurchaseItem {
    return Object.assign(new PurchaseItem(), { amount, product: Object.assign(new Product(), { id: productId }) })
}

beforeAll(async () => {
    db = new PGlite()
    await db.exec(STORE_DDL)
    StoreDb.executor = executor
})

afterAll(async () => {
    await db.close()
})

beforeEach(async () => {
    await db.exec(`
        TRUNCATE "EN_PURCHASEITEM", "EN_PURCHASE", "EN_PRODUCT", "EN_USER";
        ALTER SEQUENCE "SQ_USER" RESTART; ALTER SEQUENCE "SQ_PRODUCT" RESTART;
        ALTER SEQUENCE "SQ_PURCHASE" RESTART; ALTER SEQUENCE "SQ_PURCHASEITEM" RESTART;
    `)
    await users.insert(
        Object.assign(new User(), { userName: 'Alice', password: 'v1', name: 'Alice A', roles: 'ADMIN' })
    )
    await users.insert(Object.assign(new User(), { userName: 'bob', password: 'v2', name: 'Bob B', roles: 'CUSTOMER' }))
    await products.insert(product('Café', 10.5, { image: IMAGE })) // 1
    await products.insert(product('Chá', 5.25)) // 2
    await products.insert(product('Bolo 50%', 7)) // 3
    await purchases.insert(
        Object.assign(new Purchase(), {
            user: { id: 1 },
            buyDate: JAN_15,
            items: [item(1, 2), item(2, 1), item(3, 3)]
        })
    )
    await purchases.insert(Object.assign(new Purchase(), { user: { id: 2 }, buyDate: FEB_01, items: [item(1, 1)] }))
    log.length = 0
})

describe('users', () => {
    it('reads the full projection back', async () => {
        const alice = await users.fetchById(1)
        expect(alice).toEqual(
            Object.assign(new User(), { id: 1, userName: 'Alice', password: 'v1', name: 'Alice A', roles: 'ADMIN' })
        )
        expect(await users.fetchById(99)).toBeNull()
        expect(await users.count(new UserCriteria())).toBe(2)
    })

    it('reads only what the projection asks for, and always the id', async () => {
        const [bob] = await users.fetch(
            new UserCriteria().withUserId(2).withProjection(Object.assign(new User(), { name: PV.str }))
        )
        expect(bob).toEqual(Object.assign(new User(), { id: 2, name: 'Bob B' }))
    })

    it('filters by text, case-insensitive, and orders', async () => {
        const c = new UserCriteria().withOrderBy('NEWEST_FIRST')
        c.userName().startingWith('AL')
        expect((await users.fetch(c)).map((u) => u.id)).toEqual([1])
        expect((await users.fetch(new UserCriteria().withOrderBy('NEWEST_FIRST'))).map((u) => u.id)).toEqual([2, 1])
    })

    it('updates only what changed, and refuses a delete without the key', async () => {
        const old = (await users.fetchById(2)) as User
        expect(await users.update({ ...old }, old)).toBe(false)
        expect(await users.update({ ...old, name: 'Robert' }, old)).toBe(true)
        expect((await users.fetchById(2))?.name).toBe('Robert')
        await expect(users.delete(new UserCriteria())).rejects.toThrow(InvalidRequestException)
    })
})

describe('products', () => {
    it('keeps the price as the column records it, and the image as bytes', async () => {
        const p = product('Pão', 2.675)
        expect(await products.insert(p)).toBe(true)
        expect(p.price).toBe(2.68)
        expect((await products.fetchById(p.id as number))?.price).toBe(2.68)

        // the default projection leaves the image out
        expect((await products.fetchById(1))?.image).toBeUndefined()
        const withImage = await products.fetchById(1, Object.assign(products.newProjection(), { image: PV.bin }))
        expect(withImage?.image).toEqual(IMAGE)
        expect(await products.fetchImage(1)).toEqual(IMAGE)
        expect(await products.fetchImage(2)).toBeNull()
    })

    it('translates the criteria: ranges, lists, patterns, disjunction and groups', async () => {
        const ids = async (c: ProductCriteria) => (await products.fetch(c)).map((p) => p.id)

        let c = new ProductCriteria()
        c.price().between(6, 11)
        expect(await ids(c)).toEqual([1, 3])

        c = new ProductCriteria()
        c.productId().in([1, 3, 99])
        expect(await ids(c)).toEqual([1, 3])

        c = new ProductCriteria()
        c.name().containing('50%') // the % is literal
        expect(await ids(c)).toEqual([3])

        c = new ProductCriteria()
        c.name().or().startingWith('caf')
        c.name().startingWith('ch')
        expect(await ids(c)).toEqual([1, 2])

        const g1 = new ProductCriteria()
        g1.price().lt(6)
        const g2 = new ProductCriteria()
        g2.name().eq('Bolo 50%')
        expect(await ids(new ProductCriteria().withAnyOf(g1, g2))).toEqual([2, 3])
        // a group that does not filter makes the alternative hold for every row
        expect(await ids(new ProductCriteria().withAnyOf(g1, new ProductCriteria()))).toEqual([1, 2, 3])

        c = new ProductCriteria()
        c.description().isNull()
        expect(await ids(c)).toEqual([])
    })

    it('orders and pages', async () => {
        const order = async (o: ProductCriteria['orderBy']) =>
            (await products.fetch(new ProductCriteria().withOrderBy(o))).map((p) => p.id)
        expect(await order('CHEAPEST_FIRST')).toEqual([2, 3, 1])
        expect(await order('MOST_EXPENSIVE_FIRST')).toEqual([1, 3, 2])
        expect(await order('NAME_A_TO_Z')).toEqual([3, 1, 2])
        const page = await products.fetchPage(new ProductCriteria().withOrderBy('CHEAPEST_FIRST'), 1, 2)
        expect(page.items.map((p) => p.id)).toEqual([1])
        expect([page.totalItems, page.totalPages]).toEqual([3, 2])
        expect((await products.fetch(new ProductCriteria(), 1, 1)).map((p) => p.id)).toEqual([2])
    })
})

describe('purchases', () => {
    it('builds the user of the default projection from the foreign key, without a subselect', async () => {
        const p = await purchases.fetchById(1)
        expect(p).toEqual(Object.assign(new Purchase(), { id: 1, buyDate: JAN_15, user: { id: 1 } }))
        expect(p?.user).toBeInstanceOf(User)
        expect(log.join('\n')).not.toContain('"EN_USER"')
    })

    it('reads the user through a subselect when more than the key is asked', async () => {
        const prj = Object.assign(purchases.newProjection(), { user: { id: PV.i64, name: PV.str } })
        const p = await purchases.fetchById(2, prj)
        expect(p?.user).toEqual(Object.assign(new User(), { id: 2, name: 'Bob B' }))
        expect(log.join('\n')).toContain('"EN_USER" AS "u')
    })

    it('brings the items with their criteria, order and slice, and their products nested', async () => {
        const itemCriteria = new PurchaseItemCriteria().withOrderBy('MOST_EXPENSIVE_FIRST')
        const itemPrj = Object.assign(new PurchaseItem(), {
            id: PV.i64,
            amount: PV.i32,
            price: PV.f64,
            product: { id: PV.i64, name: PV.str }
        })
        const prj = Object.assign(purchases.newProjection(), {
            items: new ProjectionList(itemPrj, itemCriteria).withLimit(2)
        })
        const p = (await purchases.fetchById(1, prj)) as Purchase
        expect(p.items?.map((i) => [i.price, i.amount, i.product?.name])).toEqual([
            [10.5, 2, 'Café'],
            [7, 3, 'Bolo 50%']
        ])
        expect(p.items?.[0]).toBeInstanceOf(PurchaseItem)
        expect(p.items?.[0].product).toBeInstanceOf(Product)

        const next = Object.assign(purchases.newProjection(), {
            items: new ProjectionList(itemPrj, itemCriteria).withLimit(2).withOffset(2)
        })
        expect((await purchases.fetchById(1, next))?.items?.map((i) => i.product?.name)).toEqual(['Chá'])
    })

    it('filters the items by their criteria, and an empty collection is an empty array', async () => {
        const itemCriteria = new PurchaseItemCriteria()
        itemCriteria.amount().ge(2)
        const prj = Object.assign(purchases.newProjection(), {
            items: new ProjectionList(Object.assign(new PurchaseItem(), { id: PV.i64 }), itemCriteria).withLimit(10)
        })
        const list = await purchases.fetch(new PurchaseCriteria().withProjection(prj))
        expect(list.map((p) => p.items?.map((i) => i.id))).toEqual([[1, 3], []])
    })

    it('refuses what the projection check refuses', async () => {
        const unbounded = Object.assign(purchases.newProjection(), {
            items: [Object.assign(new PurchaseItem(), { id: PV.i64 })]
        })
        await expect(purchases.fetchById(1, unbounded)).rejects.toThrow(InvalidRequestException)
        const roundTrip = Object.assign(new PurchaseItem(), {
            id: PV.i64,
            purchase: { id: PV.i64, items: [new PurchaseItem()] }
        })
        await expect(items.fetchById(1, roundTrip)).rejects.toThrow(InvalidRequestException)
    })

    it('filters by a product of its items, by date and by user', async () => {
        const ids = async (c: PurchaseCriteria) => (await purchases.fetch(c)).map((p) => p.id)
        let c = new PurchaseCriteria()
        c.productId().eq(2)
        expect(await ids(c)).toEqual([1])
        c = new PurchaseCriteria()
        c.productId().in([1])
        expect(await ids(c)).toEqual([1, 2])
        c = new PurchaseCriteria()
        c.buyDate().gt(JAN_15)
        expect(await ids(c)).toEqual([2])
        c = new PurchaseCriteria()
        c.buyDate().eq(JAN_15)
        expect(await ids(c)).toEqual([1])
        expect(await ids(new PurchaseCriteria().withUserId(2))).toEqual([2])
        expect(await ids(new PurchaseCriteria().withOrderBy('MOST_RECENT_PURCHASE_FIRST'))).toEqual([2, 1])
        expect(await purchases.count(new PurchaseCriteria().withUserId(1))).toBe(1)
    })

    it('updates and deletes with its items', async () => {
        const old = (await purchases.fetchById(2)) as Purchase
        expect(await purchases.update({ ...old, user: { id: 1 } }, old)).toBe(true)
        expect((await purchases.fetchById(2))?.user?.id).toBe(1)
        await expect(purchases.delete(new PurchaseCriteria())).rejects.toThrow(InvalidRequestException)
        expect(await purchases.delete(new PurchaseCriteria().withUserId(1))).toBe(2)
        expect(await items.count(new PurchaseItemCriteria())).toBe(0)
    })
})

describe('purchase items', () => {
    it('prices an item from its product, also when the product changes', async () => {
        const i = Object.assign(item(2, 4), { purchase: { id: 2 }, price: 999 })
        expect(await items.insert(i)).toBe(true)
        expect(i.price).toBe(5.25)

        const old = (await items.fetchById(i.id as number)) as PurchaseItem
        expect(old).toEqual(
            Object.assign(new PurchaseItem(), {
                id: 5,
                amount: 4,
                price: 5.25,
                purchase: { id: 2 },
                product: { id: 2 }
            })
        )
        expect(await items.update({ ...old, product: { id: 1 } }, old)).toBe(true)
        expect((await items.fetchById(5))?.price).toBe(10.5)
        await expect(items.update({ ...old, amount: 0 }, old)).rejects.toThrow(InvalidRequestException)
    })

    it('filters by the user of their purchase, and reads the purchase through a subselect', async () => {
        const c = new PurchaseItemCriteria().withProjection(
            Object.assign(new PurchaseItem(), { purchase: { id: PV.i64, buyDate: PV.offsetDateTime } })
        )
        c.userId().eq(2)
        const list = await items.fetch(c)
        expect(list).toEqual([Object.assign(new PurchaseItem(), { id: 4, purchase: { id: 2, buyDate: FEB_01 } })])
        expect(list[0].purchase).toBeInstanceOf(Purchase)
    })

    it('deletes only with a criterion', async () => {
        await expect(items.delete(new PurchaseItemCriteria())).rejects.toThrow(InvalidRequestException)
        expect(await items.delete(new PurchaseItemCriteria().withPurchaseId(1))).toBe(3)
    })
})

describe('JsonQueryBuilder', () => {
    it('slices with an IN over the primary key where a derived table cannot see the parent', async () => {
        const pg = PostgresJsonDialect.INSTANCE
        const noDerived: JsonDialect = {
            jsonObject: (e, o) => pg.jsonObject(e, o),
            jsonArrayAgg: (e, o) => pg.jsonArrayAgg(e, o),
            jsonValue: (e, t) => pg.jsonValue(e, t),
            jsonText: (e) => pg.jsonText(e),
            supportsOrderedAggregation: () => true,
            supportsCorrelatedDerivedTable: () => false,
            supportsLateralJoin: () => pg.supportsLateralJoin()
        }
        const query = new JsonQueryBuilder<Purchase, EnPurchase>()
            .setAlias('x')
            .setBeanFactory(() => new Purchase())
            .setTableFactory((alias) => new EnPurchase(alias))
            .setExecutor(() => executor)
            .setDialect(noDerived)
            .addI64(
                'id',
                (p) => p.id,
                (p, v) => (p.id = v),
                (t) => t.ID
            )
            .addBeanListField(
                'items',
                (p) => p.items,
                (p, v) => (p.items = v),
                PurchaseItemRepositoryImpl.QUERY,
                (cq) => cq.where(cq.getChildTable().PURCHASEID.eq(cq.getSuperTable().ID))
            )
            .build()
        const itemCriteria = new PurchaseItemCriteria().withOrderBy('LARGEST_QUANTITY_FIRST')
        const prj = Object.assign(new Purchase(), {
            id: PV.i64,
            items: new ProjectionList(Object.assign(new PurchaseItem(), { id: PV.i64 }), itemCriteria)
                .withLimit(2)
                .withOffset(1)
        })
        const found = await query.fetchOne(prj, (t, q) => q.where(t.ID.eq(1)))
        expect(found?.items?.map((i) => i.id)).toEqual([1, 2])
        expect(log.join('\n')).toMatch(/"pi\d+"\."ID" IN \(SELECT/)
    })

    it('maps every field kind, and a set of children', async () => {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS "T_KIND" (
                "ID" BIGINT PRIMARY KEY, "N" INTEGER, "F" DOUBLE PRECISION, "D" NUMERIC(30, 10), "S" VARCHAR(50),
                "E" VARCHAR(10), "B" BOOLEAN, "AT" TIMESTAMPTZ, "LDT" TIMESTAMP, "BIN" BYTEA, "USERID" BIGINT
            );
            DELETE FROM "T_KIND";
            INSERT INTO "T_KIND" VALUES
                (1, 7, 1.5, 12345678901234567890.0123456789, 'a"b\\c', 'RED', true,
                 '2024-01-15T14:30:00+02:00', '2024-01-15 12:30:00.5', '\\x6869', 1),
                (2, NULL, NULL, NULL, NULL, 'PINK', false, NULL, NULL, NULL, NULL);
        `)
        class TKind extends Table {
            constructor(alias?: string) {
                super('T_KIND', alias)
            }
            readonly ID = this.column<number>('ID', { primaryKey: true })
            readonly N = this.column<number>('N')
            readonly F = this.column<number>('F')
            readonly D = this.column<string>('D')
            readonly S = this.column<string>('S')
            readonly E = this.column<string>('E')
            readonly B = this.column<boolean>('B')
            readonly AT = this.column<Date>('AT')
            readonly LDT = this.column<string>('LDT')
            readonly BIN = this.column<Uint8Array>('BIN')
            readonly USERID = this.column<number>('USERID')
        }
        type Color = 'RED' | 'GREEN'
        interface Kind {
            id?: number
            n?: number
            f?: number
            d?: string
            s?: string
            e?: Color
            b?: boolean
            at?: Date
            ldt?: Date
            bin?: Uint8Array
            owner?: User
        }
        const query = new JsonQueryBuilder<Kind, TKind>()
            .setAlias('k')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => new TKind(alias))
            .setExecutor(() => executor)
            .addI64(
                'id',
                (k) => k.id,
                (k, v) => (k.id = v),
                (t) => t.ID
            )
            .addI32(
                'n',
                (k) => k.n,
                (k, v) => (k.n = v),
                (t) => t.N
            )
            .addF64(
                'f',
                (k) => k.f,
                (k, v) => (k.f = v),
                (t) => t.F
            )
            .addDec(
                'd',
                (k) => k.d,
                (k, v) => (k.d = v),
                (t) => t.D
            )
            .addStr(
                's',
                (k) => k.s,
                (k, v) => (k.s = v),
                (t) => t.S
            )
            .addEnm<Color>(
                'e',
                (k) => k.e,
                (k, v) => (k.e = v),
                'RED',
                (s) => (s === 'RED' || s === 'GREEN' ? s : null),
                (t) => t.E
            )
            .addBit(
                'b',
                (k) => k.b,
                (k, v) => (k.b = v),
                (t) => t.B
            )
            .addOdt(
                'at',
                (k) => k.at,
                (k, v) => (k.at = v),
                (t) => t.AT
            )
            .addLdt(
                'ldt',
                (k) => k.ldt,
                (k, v) => (k.ldt = v),
                (t) => t.LDT
            )
            .addBin(
                'bin',
                (k) => k.bin,
                (k, v) => (k.bin = v),
                (t) => t.BIN
            )
            .lazy((qb) =>
                qb.addBeanField(
                    'owner',
                    (k) => k.owner,
                    (k, v) => (k.owner = v),
                    UserRepositoryImpl.QUERY,
                    (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().USERID))
                )
            )
            .build()

        const all = query.newProjectionBean()
        expect(all.owner).toBeUndefined() // relations are not part of the full scalar projection
        all.owner = Object.assign(new User(), { userName: PV.str })
        const rows = await query.fetch(all, (t, q) => q.orderBy(t.ID.asc()))
        expect(rows[0]).toEqual({
            id: 1,
            n: 7,
            f: 1.5,
            d: '12345678901234567890.0123456789',
            s: 'a"b\\c',
            e: 'RED',
            b: true,
            at: new Date(Date.UTC(2024, 0, 15, 12, 30)),
            ldt: new Date(Date.UTC(2024, 0, 15, 12, 30, 0, 500)),
            bin: Uint8Array.from([104, 105]),
            owner: Object.assign(new User(), { userName: 'Alice' })
        })
        // nulls stay unset; an unknown enum value too
        expect(rows[1]).toEqual({ id: 2, b: false })
        expect(await query.fetchCount((t, q) => q.where(t.B.eq(true)))).toBe(1)
        expect(query.projectsBeyond({ id: 1 }, ['id'])).toBe(false)
        expect(query.projectsBeyond({ id: 1, s: '' }, ['id'])).toBe(true)
        expect(query.parseJson('{"id":3,"zzz":[1,{"a":2}],"n":"x"}')).toEqual({ id: 3 })

        // a set of children: the purchases of each user, newest first
        const byUser = new JsonQueryBuilder<{ id?: number; purchases?: Set<Purchase> }, EnUser>()
            .setAlias('u')
            .setBeanFactory(() => ({}))
            .setTableFactory((alias) => EN_USER.as(alias))
            .setExecutor(() => executor)
            .addI64(
                'id',
                (u) => u.id,
                (u, v) => (u.id = v),
                (t) => t.ID
            )
            .addBeanSetField(
                'purchases',
                (u) => u.purchases,
                (u, v) => (u.purchases = v),
                PurchaseRepositoryImpl.QUERY,
                (cq) =>
                    cq.where(
                        cq.getChildTable().USERID.eq(cq.getSuperTable().ID),
                        PurchaseRepositoryImpl.applyConditions(cq)
                    )
            )
            .build()
        await purchases.insert(Object.assign(new Purchase(), { user: { id: 1 }, buyDate: FEB_01 }))
        const withSet = await byUser.fetch(
            {
                id: 0,
                purchases: new ProjectionSet(
                    Object.assign(new Purchase(), { id: PV.i64 }),
                    new PurchaseCriteria().withOrderBy('NEWEST_FIRST')
                )
            },
            (t, q) => q.orderBy(t.ID.asc())
        )
        expect(withSet.map((u) => [u.id, [...(u.purchases ?? [])].map((p) => p.id)])).toEqual([
            [1, [3, 1]],
            [2, [2]]
        ])
        expect(withSet[0].purchases).toBeInstanceOf(Set)
    })

    it('builds JSON with the portable helpers', async () => {
        const u = EN_USER.as('u')
        const json = JsonSqlUtils.toJsonObjectField([
            JsonSqlUtils.toJsonNum('id', u.ID),
            JsonSqlUtils.toJsonStr('name', sql`${u.NAME} || '"\\'`),
            JsonSqlUtils.toJsonBool('admin', sql`${u.ROLES} = 'ADMIN'`),
            JsonSqlUtils.toJsonOdt('at', inline("timestamp '2024-01-15 12:30:00'")),
            JsonSqlUtils.toJsonStr('none', inline('NULL::varchar'))
        ])
        const sort: SortField[] = [u.ID.asc()]
        const rows = await select(json.as('j')).from(u).orderBy(sort).fetch(executor)
        expect(parseJsonText(rows[0].j as string)).toEqual({
            id: expect.anything(),
            name: 'Alice A"\\',
            admin: true,
            at: '2024-01-15 12:30:00',
            none: null
        })
    })
})
