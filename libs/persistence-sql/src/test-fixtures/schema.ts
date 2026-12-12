/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Sequence, Table } from '../sql/Table.js'

// The store example's schema (br.com.wdc.store.persistence), declared by hand as jOOQ generated it.

export class EnUser extends Table {
    static readonly EN_USER = new EnUser()

    constructor(alias?: string) {
        super('EN_USER', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly USERNAME = this.column<string>('USERNAME')
    readonly USERNAME_KEY = this.column<string>('USERNAME_KEY')
    readonly PASSWORD = this.column<string>('PASSWORD')
    readonly NAME = this.column<string>('NAME')
    readonly ROLES = this.column<string>('ROLES')
}

export class EnProduct extends Table {
    static readonly EN_PRODUCT = new EnProduct()

    constructor(alias?: string) {
        super('EN_PRODUCT', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
    /** NUMERIC(20, 2); the domain speaks `number`. */
    readonly PRICE = this.column<number>('PRICE')
    readonly DESCRIPTION = this.column<string>('DESCRIPTION')
    readonly IMAGE = this.column<Uint8Array>('IMAGE')
    /** JSONB (the conformance store only): free details of the product. */
    readonly DETAILS = this.column<unknown>('DETAILS')
    /** BIGINT, nullable, no foreign key (the conformance store only): the product that replaces this one. */
    readonly REPLACEMENTID = this.column<number | null>('REPLACEMENTID')
}

export class EnPurchase extends Table {
    static readonly EN_PURCHASE = new EnPurchase()

    constructor(alias?: string) {
        super('EN_PURCHASE', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly USERID = this.column<number>('USERID')
    /** TIMESTAMP(6) without time zone, in UTC: written as ISO text (see `toUtcLdt`). */
    readonly BUYDATE = this.column<string>('BUYDATE')
}

export class EnPurchaseitem extends Table {
    static readonly EN_PURCHASEITEM = new EnPurchaseitem()

    constructor(alias?: string) {
        super('EN_PURCHASEITEM', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly PURCHASEID = this.column<number>('PURCHASEID')
    readonly PRODUCTID = this.column<number>('PRODUCTID')
    readonly AMOUNT = this.column<number>('AMOUNT')
    readonly PRICE = this.column<number>('PRICE')
}

export const EN_USER = EnUser.EN_USER
export const EN_PRODUCT = EnProduct.EN_PRODUCT
export const EN_PURCHASE = EnPurchase.EN_PURCHASE
export const EN_PURCHASEITEM = EnPurchaseitem.EN_PURCHASEITEM

export const SQ_USER = new Sequence('SQ_USER')
export const SQ_PRODUCT = new Sequence('SQ_PRODUCT')
export const SQ_PURCHASE = new Sequence('SQ_PURCHASE')
export const SQ_PURCHASEITEM = new Sequence('SQ_PURCHASEITEM')

/** The DDL of the store schema for PostgreSQL (the Java `DBCreate`, with the names quoted as declared above). */
export const STORE_DDL = `
CREATE TABLE "EN_USER" (
    "ID" BIGINT NOT NULL,
    "USERNAME" VARCHAR(255) NOT NULL,
    "USERNAME_KEY" VARCHAR(255) NOT NULL,
    "PASSWORD" VARCHAR(255) NOT NULL,
    "NAME" VARCHAR(255) NOT NULL,
    "ROLES" VARCHAR(255) DEFAULT 'CUSTOMER',
    CONSTRAINT "PK_USER" PRIMARY KEY ("ID"),
    CONSTRAINT "UK_USER_LOGIN" UNIQUE ("USERNAME_KEY")
);
CREATE SEQUENCE "SQ_USER" START WITH 1 INCREMENT BY 1;

CREATE TABLE "EN_PRODUCT" (
    "ID" BIGINT NOT NULL,
    "NAME" VARCHAR(1000000) NOT NULL,
    "PRICE" NUMERIC(20, 2) NOT NULL,
    "DESCRIPTION" VARCHAR(1000000) NOT NULL,
    "IMAGE" BYTEA,
    CONSTRAINT "PK_PRODUCT" PRIMARY KEY ("ID")
);
CREATE SEQUENCE "SQ_PRODUCT" START WITH 1 INCREMENT BY 1;

CREATE TABLE "EN_PURCHASE" (
    "ID" BIGINT NOT NULL,
    "USERID" BIGINT NOT NULL,
    "BUYDATE" TIMESTAMP(6) NOT NULL,
    CONSTRAINT "PK_PURCHASE" PRIMARY KEY ("ID"),
    CONSTRAINT "FK_PURCHASE_USER" FOREIGN KEY ("USERID") REFERENCES "EN_USER" ("ID")
);
CREATE SEQUENCE "SQ_PURCHASE" START WITH 1 INCREMENT BY 1;
CREATE INDEX "IX_PURCHASE_USER" ON "EN_PURCHASE" ("USERID");

CREATE TABLE "EN_PURCHASEITEM" (
    "ID" BIGINT NOT NULL,
    "PURCHASEID" BIGINT NOT NULL,
    "PRODUCTID" BIGINT NOT NULL,
    "AMOUNT" INTEGER NOT NULL,
    "PRICE" NUMERIC(20, 2) NOT NULL,
    CONSTRAINT "PK_PURCHASEITEM" PRIMARY KEY ("ID"),
    CONSTRAINT "FK_PURCHASEITEM_PURCHASE" FOREIGN KEY ("PURCHASEID") REFERENCES "EN_PURCHASE" ("ID"),
    CONSTRAINT "FK_PURCHASEITEM_PRODUCT" FOREIGN KEY ("PRODUCTID") REFERENCES "EN_PRODUCT" ("ID")
);
CREATE SEQUENCE "SQ_PURCHASEITEM" START WITH 1 INCREMENT BY 1;
CREATE INDEX "IX_PURCHASEITEM_PURCHASE" ON "EN_PURCHASEITEM" ("PURCHASEID");
CREATE INDEX "IX_PURCHASEITEM_PRODUCT" ON "EN_PURCHASEITEM" ("PRODUCTID");
`
