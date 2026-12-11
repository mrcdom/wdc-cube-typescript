/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// A small clinic schema for the features the store does not have: a translatable name read in the query's language
// (the ambient), a nullable foreign key with no constraint (a missing related row), a jsonb column, a decimal, an owned
// list with a composite key (phones: customer × position), and a table without a primary key (tags).

import { noCondition, sql, type Condition, type Field, type SortField } from '../sql/Field.js'
import { Table } from '../sql/Table.js'
import { CriterionTranslator } from '../json/CriterionTranslator.js'
import type { JsonChildQueryBuilder } from '../json/JsonChildQueryBuilder.js'
import type { JsonQuery } from '../json/JsonQuery.js'
import { JsonQueryBuilder } from '../json/JsonQueryBuilder.js'
import type { QueryContext } from '../json/QueryContext.js'
import { ComparableCriterion, TextCriterion, type Criteria, type Criterion } from 'wdc-framework-domain'

declare module '../json/QueryContext.js' {
    interface QueryAmbient {
        /** The language of the translatable columns. */
        readonly locale?: 'en' | 'pt'
    }
}

export class EnUnit extends Table {
    static readonly EN_UNIT = new EnUnit()
    constructor(alias?: string) {
        super('CL_UNIT', alias)
    }
    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
    readonly NAME_PT = this.column<string>('NAME_PT')
}

export class EnCustomer extends Table {
    static readonly EN_CUSTOMER = new EnCustomer()
    constructor(alias?: string) {
        super('CL_CUSTOMER', alias)
    }
    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
    readonly UNIT_ID = this.column<number | null>('UNIT_ID')
    readonly PREFS = this.column<unknown>('PREFS')
    readonly BALANCE = this.column<string>('BALANCE')
    readonly SINCE = this.column<string>('SINCE')
}

export class EnPhone extends Table {
    static readonly EN_PHONE = new EnPhone()
    constructor(alias?: string) {
        super('CL_PHONE', alias)
    }
    readonly CUSTOMER_ID = this.column<number>('CUSTOMER_ID', { primaryKey: true })
    readonly POS = this.column<number>('POS', { primaryKey: true })
    readonly NUMBER = this.column<string>('NUMBER')
    readonly LABEL = this.column<string>('LABEL')
    readonly LABEL_PT = this.column<string>('LABEL_PT')
}

export class EnTag extends Table {
    static readonly EN_TAG = new EnTag()
    constructor(alias?: string) {
        super('CL_TAG', alias)
    }
    readonly CUSTOMER_ID = this.column<number>('CUSTOMER_ID')
    readonly POS = this.column<number>('POS')
    readonly TAG = this.column<string>('TAG')
}

export const EN_UNIT = EnUnit.EN_UNIT
export const EN_CUSTOMER = EnCustomer.EN_CUSTOMER
export const EN_PHONE = EnPhone.EN_PHONE
export const EN_TAG = EnTag.EN_TAG

export const CLINIC_DDL = `
CREATE TABLE "CL_UNIT" ("ID" BIGINT PRIMARY KEY, "NAME" TEXT NOT NULL, "NAME_PT" TEXT);
CREATE TABLE "CL_CUSTOMER" (
    "ID" BIGINT PRIMARY KEY,
    "NAME" TEXT COLLATE "C" NOT NULL,
    "UNIT_ID" BIGINT,
    "PREFS" JSONB,
    "BALANCE" NUMERIC(12, 2) NOT NULL DEFAULT 0,
    "SINCE" TIMESTAMP(3) NOT NULL DEFAULT '2024-01-01 00:00:00'
);
CREATE INDEX "IX_CL_CUSTOMER_UNIT" ON "CL_CUSTOMER" ("UNIT_ID");
CREATE TABLE "CL_PHONE" (
    "CUSTOMER_ID" BIGINT NOT NULL,
    "POS" INT NOT NULL,
    "NUMBER" TEXT COLLATE "C" NOT NULL,
    "LABEL" TEXT,
    "LABEL_PT" TEXT,
    PRIMARY KEY ("CUSTOMER_ID", "POS")
);
CREATE TABLE "CL_TAG" ("CUSTOMER_ID" BIGINT NOT NULL, "POS" INT NOT NULL, "TAG" TEXT COLLATE "C");
`

// :: Beans and criteria

export class Unit {
    declare id?: number
    declare name?: string
    declare customers?: Customer[]
}

export class Phone {
    declare customer?: Customer
    declare position?: number
    declare number?: string
    declare label?: string
}

export class Customer {
    declare id?: number
    declare name?: string
    declare unit?: Unit
    declare unitId?: number
    declare prefs?: unknown
    declare balance?: string
    declare since?: Date
    declare phones?: Phone[]
    declare phoneNumbers?: string[]
    declare tags?: string[]
}

export class UnitCriteria implements Criteria {
    projection?: Unit
    readonly #unitId = new ComparableCriterion<UnitCriteria, number>(this, 'unitId')
    readonly #name = new TextCriterion<UnitCriteria>(this, 'name')
    unitId() {
        return this.#unitId
    }
    name() {
        return this.#name
    }
    criterions(): Criterion<unknown, unknown>[] {
        return [this.#unitId, this.#name] as Criterion<unknown, unknown>[]
    }
    anyOf(): UnitCriteria[] {
        return []
    }
}

// :: Mappings

/** The name in the query's language: the Portuguese column when filled, the default one otherwise. */
export function translated(base: Field<string>, pt: Field<string>, ctx: QueryContext): Field<string> {
    return ctx.hasAmbient() && ctx.ambient.locale === 'pt' ? sql<string>`COALESCE(NULLIF(${pt}, ''), ${base})` : base
}

export function unitConditions(t: EnUnit, criteria: unknown, ctx: QueryContext): Condition {
    if (!(criteria instanceof UnitCriteria)) return noCondition()
    return CriterionTranslator.and([
        CriterionTranslator.translate(t.ID, criteria.unitId()),
        CriterionTranslator.translate(translated(t.NAME, t.NAME_PT, ctx), criteria.name())
    ])
}

export function applyUnitConditions(cq: JsonChildQueryBuilder<unknown, EnUnit>): Condition {
    return unitConditions(cq.getChildTable(), cq.criteria, cq.ctx)
}

export const UNITS: JsonQuery<Unit, EnUnit> = new JsonQueryBuilder<Unit, EnUnit>()
    .setAlias('u')
    .setBeanFactory(() => new Unit())
    .setTableFactory((alias) => EN_UNIT.as(alias))
    .setOrdering((t, _criteria, ctx): SortField[] => [translated(t.NAME, t.NAME_PT, ctx).asc(), t.ID.asc()])
    .addI64(
        'id',
        (u) => u.id,
        (u, v) => (u.id = v),
        (t) => t.ID
    )
    .addStr(
        'name',
        (u) => u.name,
        (u, v) => (u.name = v),
        (t, ctx) => translated(t.NAME, t.NAME_PT, ctx)
    )
    .lazy((qb) => {
        qb.addBeanListField(
            'customers',
            (u) => u.customers,
            (u, v) => (u.customers = v),
            CUSTOMERS,
            (cq) => cq.where(cq.getChildTable().UNIT_ID.eq(cq.getSuperTable().ID))
        )
    })
    .build()

export const PHONES: JsonQuery<Phone, EnPhone> = new JsonQueryBuilder<Phone, EnPhone>()
    .setAlias('ph')
    .setBeanFactory(() => new Phone())
    .setTableFactory((alias) => EN_PHONE.as(alias))
    .setOrdering((t) => [t.CUSTOMER_ID.asc(), t.POS.asc()])
    .addI32(
        'position',
        (p) => p.position,
        (p, v) => (p.position = v),
        (t) => t.POS
    )
    .addStr(
        'number',
        (p) => p.number,
        (p, v) => (p.number = v),
        (t) => t.NUMBER
    )
    .addStr(
        'label',
        (p) => p.label,
        (p, v) => (p.label = v),
        (t, ctx) => translated(t.LABEL, t.LABEL_PT, ctx)
    )
    .lazy((qb) => {
        qb.addBeanField(
            'customer',
            (p) => p.customer,
            (p, v) => (p.customer = v),
            CUSTOMERS,
            (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().CUSTOMER_ID)),
            (key) => key.addI64('id', (t) => t.CUSTOMER_ID)
        )
    })
    .build()

export const CUSTOMERS: JsonQuery<Customer, EnCustomer> = new JsonQueryBuilder<Customer, EnCustomer>()
    .setAlias('c')
    .setBeanFactory(() => new Customer())
    .setTableFactory((alias) => EN_CUSTOMER.as(alias))
    .setOrdering((t) => [t.ID.asc()])
    .addI64(
        'id',
        (c) => c.id,
        (c, v) => (c.id = v),
        (t) => t.ID
    )
    .addStr(
        'name',
        (c) => c.name,
        (c, v) => (c.name = v),
        (t) => t.NAME
    )
    .addI64(
        'unitId',
        (c) => c.unitId,
        (c, v) => (c.unitId = v),
        (t) => t.UNIT_ID as Field<number>
    )
    .addJson(
        'prefs',
        (c) => c.prefs,
        (c, v) => (c.prefs = v),
        (t) => t.PREFS
    )
    .addDec(
        'balance',
        (c) => c.balance,
        (c, v) => (c.balance = v),
        (t) => t.BALANCE
    )
    .addLdt(
        'since',
        (c) => c.since,
        (c, v) => (c.since = v),
        (t) => t.SINCE
    )
    .addValueListField(
        'phoneNumbers',
        (c) => c.phoneNumbers,
        (c, v) => (c.phoneNumbers = v),
        {
            table: EN_PHONE,
            value: (p) => p.NUMBER,
            kind: 'str',
            where: (cq) => cq.where(cq.getChildTable().CUSTOMER_ID.eq(cq.getSuperTable().ID)),
            orderBy: (p) => p.POS.desc()
        }
    )
    .addValueListField(
        'tags',
        (c) => c.tags,
        (c, v) => (c.tags = v),
        {
            table: EN_TAG,
            value: (g) => g.TAG,
            kind: 'str',
            where: (cq) => cq.where(cq.getChildTable().CUSTOMER_ID.eq(cq.getSuperTable().ID)),
            orderBy: (g) => [g.POS.asc()]
        }
    )
    .lazy((qb) => {
        qb.addBeanField(
            'unit',
            (c) => c.unit,
            (c, v) => (c.unit = v),
            UNITS,
            (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().UNIT_ID), applyUnitConditions(cq)),
            (key) => key.addI64('id', (t) => t.UNIT_ID)
        )
        qb.addBeanListField(
            'phones',
            (c) => c.phones,
            (c, v) => (c.phones = v),
            PHONES,
            (cq) => cq.where(cq.getChildTable().CUSTOMER_ID.eq(cq.getSuperTable().ID))
        )
    })
    .build()

/** The seed: three units, five customers (one with no unit, one with a unit that does not exist), phones and tags. */
export const CLINIC_SEED = `
INSERT INTO "CL_UNIT" VALUES (1, 'Downtown', 'Centro'), (2, 'Harbor', NULL), (3, 'Hill', 'Colina');
INSERT INTO "CL_CUSTOMER" ("ID", "NAME", "UNIT_ID", "PREFS", "BALANCE", "SINCE") VALUES
    (1, 'Ann', 1, '{"lang": "en", "days": [1, 3], "ratio": 0.25}', 10.10, '2024-01-10 08:00:00'),
    (2, 'Ben', 1, NULL, 0.20, '2024-01-10 09:30:00'),
    (3, 'Cid', 2, '[]', 1234567890.12, '2024-02-01 00:00:00'),
    (4, 'Dee', NULL, '"plain"', 0, '2024-02-01 00:00:00'),
    (5, 'Eve', 99, NULL, 5.55, '2024-03-05 12:00:00');
INSERT INTO "CL_PHONE" VALUES
    (1, 1, '111', 'home', 'casa'), (1, 2, '112', 'work', NULL), (2, 1, '211', 'home', 'casa'),
    (3, 1, '311', NULL, NULL), (3, 2, '312', NULL, NULL), (3, 3, '313', NULL, NULL);
INSERT INTO "CL_TAG" VALUES (1, 2, 'vip'), (1, 1, 'new'), (1, 3, NULL), (2, 1, 'late');
`
