import { describe, expect, it } from 'vitest'

import { EN_PRODUCT, EN_PURCHASEITEM, EnProduct, SQ_PRODUCT } from '../test-fixtures/schema.js'
import { and, exists, inline, noCondition, not, or, sql, subquery, val } from './Field.js'
import { renderSql } from './Sql.js'
import { deleteFrom, insertInto, select, selectCount, selectOne, update } from './Statement.js'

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
