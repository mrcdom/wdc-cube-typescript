import { describe, expect, it } from 'vitest'

import { EN_PRODUCT, EN_PURCHASEITEM, EnProduct, SQ_PRODUCT } from '../test-fixtures/schema.js'
import { and, exists, inline, noCondition, not, or, sql, subquery, val } from './Field.js'
import { renderSql } from './Sql.js'
import { cte, deleteFrom, insertInto, select, selectCount, selectOne, statement, update } from './Statement.js'
import { Sequence, Table, unnestTable, valuesTable } from './Table.js'

describe('Table', () => {
    it('aliases into another instance with the same columns', () => {
        const p = EN_PRODUCT.as('p')
        expect(p).toBeInstanceOf(EnProduct)
        expect(p).not.toBe(EN_PRODUCT)
        expect(p.alias).toBe('p')
        expect(p.fields().map((c) => c.name)).toEqual([
            'ID',
            'NAME',
            'PRICE',
            'DESCRIPTION',
            'IMAGE',
            'DETAILS',
            'REPLACEMENTID'
        ])
        expect(p.primaryKey()).toEqual([p.ID])
        expect(p.field(EN_PRODUCT.NAME)).toBe(p.NAME)
        expect(renderSql(p.NAME).sql).toBe('"p"."NAME"')
        expect(renderSql(EN_PRODUCT.NAME).sql).toBe('"EN_PRODUCT"."NAME"')
    })
})

describe('Select', () => {
    it('renders with bound parameters, in order', () => {
        const p = EN_PRODUCT.as('p')
        const q = select(p.ID, p.NAME.as('n'))
            .from(p)
            .where(p.NAME.likeIgnoreCase('caf%', '\\'), p.PRICE.between(1, 10))
            .and(p.ID.in([1, 2, 3]))
            .orderBy(p.NAME.asc(), [p.ID.desc().nullsLast()])
            .limit(5)
            .offset(10)
        const { sql: text, params } = q.toSql()
        expect(text).toBe(
            'SELECT "p"."ID", "p"."NAME" AS "n" FROM "EN_PRODUCT" AS "p" WHERE ("p"."NAME" ILIKE $1 ESCAPE \'\\\' AND ' +
                '"p"."PRICE" BETWEEN $2 AND $3 AND "p"."ID" = ANY($4)) ORDER BY "p"."NAME" ASC, "p"."ID" DESC NULLS LAST ' +
                'LIMIT 5 OFFSET $5'
        )
        // the limit in the text (the plan knows the page's size); the offset bound
        expect(params).toEqual(['caf%', 1, 10, [1, 2, 3], 10])
    })

    it('binds a limit that is not a whole number, for the database to refuse', () => {
        const p = EN_PRODUCT.as('p')
        const { sql: text, params } = select(p.ID).from(p).limit(2.5).toSql()
        expect(text).toBe('SELECT "p"."ID" FROM "EN_PRODUCT" AS "p" LIMIT $1')
        expect(params).toEqual([2.5])
    })

    it('binds a list of values as one array, whatever its size; a list with expressions stays IN', () => {
        const p = EN_PRODUCT.as('p')
        const one = select(p.ID)
            .from(p)
            .where(p.ID.in([7]))
            .toSql()
        const many = select(p.ID)
            .from(p)
            .where(p.ID.in([7, 8, 9, 10]))
            .toSql()
        expect(one.sql).toBe(many.sql)
        expect(many.sql).toBe('SELECT "p"."ID" FROM "EN_PRODUCT" AS "p" WHERE "p"."ID" = ANY($1)')
        expect(many.params).toEqual([[7, 8, 9, 10]])
        expect(
            select(p.ID)
                .from(p)
                .where(p.ID.in([7, p.PRICE]))
                .toSql().sql
        ).toBe('SELECT "p"."ID" FROM "EN_PRODUCT" AS "p" WHERE "p"."ID" IN ($1, "p"."PRICE")')
        expect(select(p.ID).from(p).where(p.ID.in([])).toSql().sql).toBe(
            'SELECT "p"."ID" FROM "EN_PRODUCT" AS "p" WHERE FALSE'
        )
    })

    it('leaves the WHERE out for no condition', () => {
        expect(select(EN_PRODUCT.ID).from(EN_PRODUCT).where(noCondition(), null).toSql().sql).toBe(
            'SELECT "EN_PRODUCT"."ID" FROM "EN_PRODUCT"'
        )
        expect(selectCount().from(EN_PRODUCT).toSql().sql).toBe('SELECT count(*) AS "count" FROM "EN_PRODUCT"')
    })

    it('composes conditions and subqueries', () => {
        const pi = EN_PURCHASEITEM.as('pi')
        const p = EN_PRODUCT.as('p')
        const c = or(
            p.ID.eq(1),
            and(p.NAME.isNull(), not(p.PRICE.gt(2))),
            exists(selectOne().from(pi).where(pi.PRODUCTID.eq(p.ID)))
        )
        expect(renderSql(c).sql).toBe(
            '("p"."ID" = $1 OR ("p"."NAME" IS NULL AND NOT ("p"."PRICE" > $2)) OR ' +
                'EXISTS (SELECT 1 FROM "EN_PURCHASEITEM" AS "pi" WHERE "pi"."PRODUCTID" = "p"."ID"))'
        )
        expect(renderSql(p.ID.in([])).sql).toBe('FALSE')
        expect(renderSql(p.ID.in(select(pi.PRODUCTID).from(pi))).sql).toBe(
            '"p"."ID" IN (SELECT "pi"."PRODUCTID" FROM "EN_PURCHASEITEM" AS "pi")'
        )
        expect(and(null, noCondition())).toBe(noCondition())
        expect(renderSql(sql`upper(${p.NAME}) = ${'X'}`)).toEqual({ sql: 'upper("p"."NAME") = $1', params: ['X'] })
        expect(renderSql(subquery(select(inline('1')))).sql).toBe('(SELECT 1)')
    })

    it('quotes identifiers', () => {
        const q = select(EN_PRODUCT.ID.as('a"b')).from(EN_PRODUCT.as('x"y'))
        expect(q.toSql().sql).toBe('SELECT "EN_PRODUCT"."ID" AS "a""b" FROM "EN_PRODUCT" AS "x""y"')
    })
})

describe('writes', () => {
    it('insert with an expression and returning', () => {
        const q = insertInto(EN_PRODUCT)
            .set(EN_PRODUCT.ID, SQ_PRODUCT.nextval())
            .set(EN_PRODUCT.NAME, 'Café')
            .set(EN_PRODUCT.PRICE, subquery<number>(select(inline('1'))))
            .returning(EN_PRODUCT.ID, EN_PRODUCT.PRICE)
        expect(q.toSql()).toEqual({
            sql:
                'INSERT INTO "EN_PRODUCT" ("ID", "NAME", "PRICE") VALUES (nextval(\'"SQ_PRODUCT"\'), $1, (SELECT 1)) ' +
                'RETURNING "ID", "PRICE"',
            params: ['Café']
        })
    })

    it('update and delete', () => {
        expect(
            update(EN_PRODUCT)
                .set(EN_PRODUCT.NAME, 'x')
                .set(EN_PRODUCT.IMAGE, null)
                .where(EN_PRODUCT.ID.eq(val(3)))
                .toSql()
        ).toEqual({
            sql: 'UPDATE "EN_PRODUCT" SET "NAME" = $1, "IMAGE" = $2 WHERE "EN_PRODUCT"."ID" = $3',
            params: ['x', null, 3]
        })
        expect(deleteFrom(EN_PRODUCT).where(EN_PRODUCT.ID.ge(3)).toSql()).toEqual({
            sql: 'DELETE FROM "EN_PRODUCT" WHERE "EN_PRODUCT"."ID" >= $1',
            params: [3]
        })
    })
})

class Stock extends Table {
    static readonly STOCK = new Stock()

    constructor(alias?: string) {
        super('stock', alias, 'shop')
    }

    readonly PRODUCT = this.column<number>('product', { primaryKey: true })
    readonly UNIT = this.column<number>('unit', { primaryKey: true })
    readonly QTY = this.column<number>('qty')
}

class Queue extends Table {
    static readonly QUEUE = new Queue()

    constructor(alias?: string) {
        super('queue', alias)
    }

    readonly ID = this.column<number>('id', { primaryKey: true })
    readonly STATUS = this.column<string>('status')
}

describe('a table in a schema', () => {
    it('writes the schema before the name; the columns keep the alias, or the name alone', () => {
        const s = Stock.STOCK.as('s')
        expect(Stock.STOCK.qualifiedName).toBe('"shop"."stock"')
        expect(select(s.QTY).from(s).where(s.PRODUCT.eq(1)).toSql().sql).toBe(
            'SELECT "s"."qty" FROM "shop"."stock" AS "s" WHERE "s"."product" = $1'
        )
        expect(select(Stock.STOCK.QTY).from(Stock.STOCK).toSql().sql).toBe('SELECT "stock"."qty" FROM "shop"."stock"')
        expect(update(Stock.STOCK).set(Stock.STOCK.QTY, 0).toSql().sql).toBe('UPDATE "shop"."stock" SET "qty" = $1')
        expect(deleteFrom(Stock.STOCK).toSql().sql).toBe('DELETE FROM "shop"."stock"')
        expect(insertInto(Stock.STOCK).set(Stock.STOCK.QTY, 1).toSql().sql).toBe(
            'INSERT INTO "shop"."stock" ("qty") VALUES ($1)'
        )
        expect(renderSql(new Sequence('stock_seq', 'shop').nextval()).sql).toBe(`nextval('"shop"."stock_seq"')`)
        expect(renderSql(SQ_PRODUCT.nextval()).sql).toBe(`nextval('"SQ_PRODUCT"')`)
    })
})

describe('Insert ON CONFLICT', () => {
    const t = Stock.STOCK
    const row = () => insertInto(t).set(t.PRODUCT, 1).set(t.UNIT, 2).set(t.QTY, 5)

    it('DO NOTHING, with the columns of the unique index or none', () => {
        expect(row().onConflict(t.PRODUCT, t.UNIT).doNothing().returning(t.QTY).toSql()).toEqual({
            sql:
                'INSERT INTO "shop"."stock" ("product", "unit", "qty") VALUES ($1, $2, $3) ' +
                'ON CONFLICT ("product", "unit") DO NOTHING RETURNING "qty"',
            params: [1, 2, 5]
        })
        expect(row().onConflict().doNothing().toSql().sql).toMatch(/VALUES \(\$1, \$2, \$3\) ON CONFLICT DO NOTHING$/)
    })

    it('DO UPDATE SET, from EXCLUDED and from the row already there, with a WHERE', () => {
        const q = row()
            .onConflict(t.PRODUCT, t.UNIT)
            .doUpdate((r, excluded) => r.set(t.QTY, sql<number>`${t.QTY} + ${excluded(t.QTY)}`).where(t.QTY.lt(100)))
            .returningAll()
        expect(q.toSql()).toEqual({
            sql:
                'INSERT INTO "shop"."stock" ("product", "unit", "qty") VALUES ($1, $2, $3) ' +
                'ON CONFLICT ("product", "unit") DO UPDATE SET "qty" = "stock"."qty" + EXCLUDED."qty" ' +
                'WHERE "stock"."qty" < $4 RETURNING *',
            params: [1, 2, 5, 100]
        })
        // an alias names the row already there
        const s = t.as('s')
        expect(
            insertInto(s)
                .set(s.PRODUCT, 1)
                .onConflict(s.PRODUCT)
                .doUpdate((r, excluded) => r.set(s.QTY, excluded(s.QTY)))
                .toSql().sql
        ).toBe(
            'INSERT INTO "shop"."stock" AS "s" ("product") VALUES ($1) ON CONFLICT ("product") DO UPDATE SET "qty" = EXCLUDED."qty"'
        )
    })

    it('the predicate of a partial unique index, after the target', () => {
        const q = row()
            .onConflict([t.PRODUCT, t.UNIT], { where: t.PRODUCT.isNotNull() })
            .doUpdate((r, excluded) => r.set(t.QTY, excluded(t.QTY)))
        expect(q.toSql()).toEqual({
            sql:
                'INSERT INTO "shop"."stock" ("product", "unit", "qty") VALUES ($1, $2, $3) ' +
                'ON CONFLICT ("product", "unit") WHERE "stock"."product" IS NOT NULL DO UPDATE SET "qty" = EXCLUDED."qty"',
            params: [1, 2, 5]
        })
        expect(
            row()
                .onConflict([t.PRODUCT], { where: t.UNIT.gt(0) })
                .doNothing()
                .toSql()
        ).toEqual({
            sql:
                'INSERT INTO "shop"."stock" ("product", "unit", "qty") VALUES ($1, $2, $3) ' +
                'ON CONFLICT ("product") WHERE "stock"."unit" > $4 DO NOTHING',
            params: [1, 2, 5, 0]
        })
        // the array without options is the target alone
        expect(row().onConflict([t.PRODUCT, t.UNIT], {}).doNothing().toSql().sql).toMatch(
            /ON CONFLICT \("product", "unit"\) DO NOTHING$/
        )
        expect(() => row().onConflict([], { where: t.UNIT.gt(0) })).toThrow(/needs the conflict target/)
    })

    it('refuses a DO UPDATE without the conflict target, or with nothing to set', () => {
        expect(() =>
            row()
                .onConflict()
                .doUpdate((r) => r.set(t.QTY, 1))
        ).toThrow(/conflict target/)
        expect(() =>
            row()
                .onConflict(t.PRODUCT)
                .doUpdate(() => undefined)
        ).toThrow(/no column set/)
    })
})

describe('Insert … SELECT, of VALUES or unnest', () => {
    const t = Stock.STOCK

    it('inserts the rows of a VALUES, each value cast to its column type', () => {
        const v = valuesTable('v', { product: 'bigint', unit: 'bigint', qty: 'integer' }, [
            [1, 10, 5],
            [2, 10, 7]
        ])
        const q = insertInto(t, [t.PRODUCT, t.UNIT, t.QTY])
            .select(select(v.field('product'), v.field('unit'), v.field('qty')).from(v))
            .onConflict(t.PRODUCT, t.UNIT)
            .doNothing()
        expect(q.toSql()).toEqual({
            sql:
                'INSERT INTO "shop"."stock" ("product", "unit", "qty") SELECT "v"."product", "v"."unit", "v"."qty" ' +
                'FROM (VALUES ($1::bigint, $2::bigint, $3::integer), ($4::bigint, $5::bigint, $6::integer)) ' +
                'AS "v"("product", "unit", "qty") ON CONFLICT ("product", "unit") DO NOTHING',
            params: [1, 10, 5, 2, 10, 7]
        })
        expect(q.rowCount()).toBe(0)
    })

    it('an unnest: one array a column, whatever the number of rows; none is a table of none', () => {
        const u = unnestTable('u', { product: 'bigint', qty: 'numeric(10, 2)' }, [
            [1, 5],
            [2, 7],
            [3, 9]
        ])
        expect(select(u.field('product')).from(u).toSql()).toEqual({
            sql: 'SELECT "u"."product" FROM unnest($1::bigint[], $2::numeric(10, 2)[]) AS "u"("product", "qty")',
            params: [
                [1, 2, 3],
                [5, 7, 9]
            ]
        })
        const none = valuesTable('v', { a: 'text' }, [])
        expect(select(none.field('a')).from(none).toSql().sql).toBe(
            'SELECT "v"."a" FROM (SELECT NULL::text WHERE FALSE) AS "v"("a")'
        )
    })

    it('refuses a type that is not a type name, a row of the wrong size, a column it has not', () => {
        expect(() => valuesTable('v', { a: 'text); drop table x; --' }, [])).toThrow(/not a type name/)
        expect(() => valuesTable('v', { a: 'text', b: 'text' }, [['x']])).toThrow(/1 values for 2 columns/)
        expect(() => unnestTable('v', { a: 'text[]' }, [])).toThrow(/flattens arrays/)
        expect(() => valuesTable('v', { a: 'text' }, []).field('b' as 'a')).toThrow(/no column b/)
        expect(() => insertInto(t).set(t.QTY, 1).select(select(t.QTY))).toThrow(/not both/)
        expect(() => insertInto(t).select(select(t.QTY)).set(t.QTY, 1)).toThrow(/not both/)
    })
})

describe('statement, written as SQL', () => {
    it('binds the values of its template, as a tag or over a node', () => {
        expect(statement`select * from "T" where "ID" = ${1} and "N" = ${'x'}`.toSql()).toEqual({
            sql: 'select * from "T" where "ID" = $1 and "N" = $2',
            params: [1, 'x']
        })
        const p = EN_PRODUCT.as('p')
        expect(statement(sql`select ${p.NAME} from ${p} where ${p.ID} = ${7}`).toSql()).toEqual({
            sql: 'select "p"."NAME" from "EN_PRODUCT" AS "p" where "p"."ID" = $1',
            params: [7]
        })
    })
})

describe('Select DISTINCT, FOR UPDATE, and WITH', () => {
    const q = Queue.QUEUE

    it('DISTINCT and the row locks', () => {
        expect(select(q.STATUS).from(q).distinct().toSql().sql).toBe('SELECT DISTINCT "queue"."status" FROM "queue"')
        const base = () => select(q.ID).from(q).orderBy(q.ID.asc()).limit(1)
        expect(base().forUpdate().toSql().sql).toMatch(/LIMIT 1 FOR UPDATE$/)
        expect(
            base()
                .forUpdate({ of: [q], skipLocked: true })
                .toSql().sql
        ).toMatch(/LIMIT 1 FOR UPDATE OF "queue" SKIP LOCKED$/)
        expect(base().forUpdate({ noWait: true }).toSql().sql).toMatch(/FOR UPDATE NOWAIT$/)
        expect(() => base().forUpdate({ noWait: true, skipLocked: true })).toThrow(/not both/)
    })

    it('the queue: WITH the next row locked, UPDATE … FROM it, RETURNING the table qualified', () => {
        const next = cte(
            'nxt',
            select(q.ID).from(q).where(q.STATUS.eq('new')).orderBy(q.ID.asc()).limit(1).forUpdate({ skipLocked: true })
        )
        const take = update(q)
            .with(next)
            .set(q.STATUS, 'taken')
            .from(next)
            .where(q.ID.eq(next.field('id')))
        expect(take.returningAll().toSql()).toEqual({
            sql:
                'WITH "nxt" AS (SELECT "queue"."id" FROM "queue" WHERE "queue"."status" = $1 ORDER BY "queue"."id" ASC ' +
                'LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE "queue" SET "status" = $2 FROM "nxt" ' +
                'WHERE "queue"."id" = "nxt"."id" RETURNING "queue".*',
            params: ['new', 'taken']
        })
        expect(take.returning(q.ID, q.STATUS).toSql().sql).toMatch(/RETURNING "queue"\."id", "queue"\."status"$/)
        // WITH before a select and a delete too; a delete returns what it deleted
        expect(select(next.field('id')).from(next).with(next).toSql().sql).toMatch(
            /^WITH "nxt" AS \(.*\) SELECT "nxt"\."id" FROM "nxt"$/
        )
        expect(
            deleteFrom(q)
                .with(next)
                .where(q.ID.in(select(next.field('id')).from(next)))
                .returning(q.ID)
                .toSql().sql
        ).toMatch(
            /^WITH "nxt" AS \(.*\) DELETE FROM "queue" WHERE "queue"\."id" IN \(SELECT "nxt"\."id" FROM "nxt"\) RETURNING "id"$/
        )
    })
})
