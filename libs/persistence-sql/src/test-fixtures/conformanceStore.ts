/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The store's repositories of the conformance suite (`wdc-persistence-conformance`) over SQL: the same schema and the same rules
// as `repositories.ts`, written against the suite's domain. Test-only: not compiled into `lib/`.

import {
    Aggregates,
    InvalidRequestException,
    NotFoundException,
    ProjectionValues,
    Repository,
    RowCap,
    type AggregateSpec,
    type Criteria,
    type DistinctValuesOptions,
    type StreamOptions,
    type TransactionService
} from 'wdc-persistence-domain'
import {
    type ItemsTotal,
    type Product,
    ProductCriteria,
    type ProductTotals,
    ProductRepository,
    type Purchase,
    PurchaseCriteria,
    type PurchaseItem,
    PurchaseItemCriteria,
    PurchaseItemRepository,
    PurchaseRepository,
    type Store,
    type User,
    UserCriteria,
    UserRepository
} from 'wdc-persistence-conformance'

import { CriterionTranslator } from '../json/CriterionTranslator.js'
import type { JsonChildQueryBuilder } from '../json/JsonChildQueryBuilder.js'
import { Measure } from '../json/JsonAggregate.js'
import type { JsonQuery } from '../json/JsonQuery.js'
import { JsonQueryBuilder } from '../json/JsonQueryBuilder.js'
import { toUtcLdt } from '../json/JsonText.js'
import { diffChildren } from '../sql/diffChildren.js'
import { wordsDdl, wordsIndex } from '../sql/Words.js'
import { exists, noCondition, sql, subquery, val, type Condition, type Field, type SortField } from '../sql/Field.js'
import { deleteFrom, insertInto, nextval, select, selectOne, update, type SqlExecutor } from '../sql/Statement.js'
import {
    EN_PRODUCT,
    EN_PURCHASE,
    EN_PURCHASEITEM,
    EN_USER,
    EnProduct,
    EnPurchase,
    EnPurchaseitem,
    EnUser,
    SQ_PRODUCT,
    SQ_PURCHASE,
    SQ_PURCHASEITEM,
    SQ_USER
} from './schema.js'

const PV = ProjectionValues.INSTANCE
const changed = Repository.changed

/**
 * The store schema as the conformance suite needs it. Unlike the Java `DBCreate`, the description is optional (the
 * seed has a product without one), and every text column is `COLLATE "C"`, so text orders by code point on any
 * server instead of by the server's default locale.
 */
export const CONFORMANCE_DDL = `
CREATE TABLE "EN_USER" (
    "ID" BIGINT NOT NULL,
    "USERNAME" VARCHAR(255) COLLATE "C" NOT NULL,
    "USERNAME_KEY" VARCHAR(255) COLLATE "C" NOT NULL,
    "PASSWORD" VARCHAR(255) COLLATE "C" NOT NULL,
    "NAME" VARCHAR(255) COLLATE "C" NOT NULL,
    "ROLES" VARCHAR(255) COLLATE "C" DEFAULT 'CUSTOMER',
    CONSTRAINT "PK_USER" PRIMARY KEY ("ID"),
    CONSTRAINT "UK_USER_LOGIN" UNIQUE ("USERNAME_KEY")
);
CREATE SEQUENCE "SQ_USER" START WITH 1 INCREMENT BY 1;

CREATE TABLE "EN_PRODUCT" (
    "ID" BIGINT NOT NULL,
    "NAME" VARCHAR(1000000) COLLATE "C" NOT NULL,
    "PRICE" NUMERIC(20, 2) NOT NULL,
    "DESCRIPTION" VARCHAR(1000000) COLLATE "C",
    "IMAGE" BYTEA,
    "DETAILS" JSONB,
    "REPLACEMENTID" BIGINT,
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
${wordsDdl()}
${wordsIndex('IX_PRODUCT_DESCRIPTION_WORDS', 'EN_PRODUCT', 'DESCRIPTION')}
`

/** Empties the store tables and restarts their sequences: each conformance check starts from an empty store. */
export const CONFORMANCE_RESET = `
TRUNCATE "EN_PURCHASEITEM", "EN_PURCHASE", "EN_PRODUCT", "EN_USER";
ALTER SEQUENCE "SQ_USER" RESTART; ALTER SEQUENCE "SQ_PRODUCT" RESTART;
ALTER SEQUENCE "SQ_PURCHASE" RESTART; ALTER SEQUENCE "SQ_PURCHASEITEM" RESTART;
`

function decimal(value: number | null | undefined): number | null {
    if (value == null) return null
    if (!Number.isFinite(value)) throw new InvalidRequestException(`a number must be finite: ${value}`)
    return value
}

function numberOrUndefined(value: unknown): number | undefined {
    return value == null ? undefined : Number(value)
}

function requireAtLeastOne(amount: number | null | undefined): void {
    if (amount != null && amount < 1) throw new InvalidRequestException('amount: at least 1')
}

function requireKey(id: number | null | undefined, what: string): number {
    if (id == null) throw new InvalidRequestException(`${what} without the key (id)`)
    return id
}

function hasAnyCriterion(criteria: Criteria | null | undefined): boolean {
    return criteria != null && (criteria.criterions().some((c) => c.isSet()) || criteria.anyOf().length > 0)
}

/** The projection of a fetch: the criteria's, with the key always in it (the caller's object is not changed). */
function projectionFrom<B extends { id?: number }>(projection: B | undefined, fallback: () => B): B {
    return projection ? { ...projection, id: projection.id ?? PV.i64 } : fallback()
}

/** A JSON document as the bound text of a `jsonb` column. */
function jsonb(value: unknown): string {
    return JSON.stringify(value)
}

function imageOrNull(image: Uint8Array | null | undefined): Uint8Array | null {
    return image == null || image.length === 0 ? null : image
}

const loginKey = (userName: string) => userName.trim().toLowerCase()

/** The store over SQL: `executor` runs the statements (the current transaction's connection), `transactions` drives them. */
export function createSqlStore(executor: SqlExecutor, transactions: TransactionService): Store {
    const exec = () => executor

    // :: Orderings and conditions

    const userOrdering = (t: EnUser, c: unknown): SortField[] => {
        switch (c instanceof UserCriteria ? c.orderBy : undefined) {
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'NAME_A_TO_Z':
                return [t.NAME.asc(), t.ID.asc()]
            case 'LOGIN_A_TO_Z':
                return [t.USERNAME.asc(), t.ID.asc()]
            default:
                return [t.ID.asc()]
        }
    }
    const userConditions = (t: EnUser, c: UserCriteria | null | undefined): Condition =>
        c == null
            ? noCondition()
            : CriterionTranslator.and([
                  CriterionTranslator.translate(t.ID, c.userId()),
                  CriterionTranslator.translate(t.USERNAME, c.userName()),
                  CriterionTranslator.translate(t.NAME, c.name()),
                  CriterionTranslator.translate(t.ROLES, c.roles()),
                  CriterionTranslator.anyOf(c.anyOf(), (g) => userConditions(t, g))
              ])

    const productOrdering = (t: EnProduct, c: unknown): SortField[] => {
        switch (c instanceof ProductCriteria ? c.orderBy : undefined) {
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'NAME_A_TO_Z':
                return [t.NAME.asc(), t.ID.asc()]
            case 'CHEAPEST_FIRST':
                return [t.PRICE.asc(), t.ID.asc()]
            case 'MOST_EXPENSIVE_FIRST':
                return [t.PRICE.desc(), t.ID.asc()]
            case 'DESCRIPTION_A_TO_Z':
                return [t.DESCRIPTION.asc()]
            case 'DESCRIPTION_Z_TO_A':
                return [t.DESCRIPTION.desc()]
            default:
                return [t.ID.asc()]
        }
    }
    const productConditions = (t: EnProduct, c: ProductCriteria | null | undefined): Condition =>
        c == null
            ? noCondition()
            : CriterionTranslator.and([
                  CriterionTranslator.translate(t.ID, c.productId()),
                  CriterionTranslator.translate(t.NAME, c.name()),
                  CriterionTranslator.translate(t.PRICE, c.price(), decimal),
                  CriterionTranslator.translate(t.DESCRIPTION, c.description()),
                  CriterionTranslator.anyOf(c.anyOf(), (g) => productConditions(t, g))
              ])

    const purchaseOrdering = (t: EnPurchase, c: unknown): SortField[] => {
        switch (c instanceof PurchaseCriteria ? c.orderBy : undefined) {
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'MOST_RECENT_PURCHASE_FIRST':
                return [t.BUYDATE.desc(), t.ID.desc()]
            case 'EARLIEST_PURCHASE_FIRST':
                return [t.BUYDATE.asc(), t.ID.asc()]
            default:
                return [t.ID.asc()]
        }
    }
    const purchaseConditions = (t: EnPurchase, c: PurchaseCriteria | null | undefined): Condition => {
        if (c == null) return noCondition()
        let withProduct: Condition | null = null
        if (c.productId().isSet()) {
            const item = EN_PURCHASEITEM.as('purchase_item_of_product')
            const onProduct = CriterionTranslator.translate(item.PRODUCTID, c.productId())
            if (onProduct !== null) {
                withProduct = exists(selectOne().from(item).where(item.PURCHASEID.eq(t.ID)).and(onProduct))
            }
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, c.purchaseId()),
            CriterionTranslator.translate(t.USERID, c.userId()),
            CriterionTranslator.translate(t.BUYDATE, c.buyDate(), toUtcLdt),
            withProduct,
            CriterionTranslator.anyOf(c.anyOf(), (g) => purchaseConditions(t, g))
        ])
    }

    const itemOrdering = (t: EnPurchaseitem, c: unknown): SortField[] => {
        switch (c instanceof PurchaseItemCriteria ? c.orderBy : undefined) {
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'MOST_EXPENSIVE_FIRST':
                return [t.PRICE.desc(), t.ID.asc()]
            case 'LARGEST_QUANTITY_FIRST':
                return [t.AMOUNT.desc(), t.ID.asc()]
            default:
                return [t.ID.asc()]
        }
    }
    const itemConditions = (t: EnPurchaseitem, c: PurchaseItemCriteria | null | undefined): Condition => {
        if (c == null) return noCondition()
        let ofUser: Condition | null = null
        if (c.userId().isSet()) {
            const purchase = EN_PURCHASE.as('purchase_of_user')
            const onUser = CriterionTranslator.translate(purchase.USERID, c.userId())
            if (onUser !== null) {
                ofUser = exists(selectOne().from(purchase).where(purchase.ID.eq(t.PURCHASEID)).and(onUser))
            }
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, c.purchaseItemId()),
            CriterionTranslator.translate(t.PURCHASEID, c.purchaseId()),
            CriterionTranslator.translate(t.PRODUCTID, c.productId()),
            CriterionTranslator.translate(t.AMOUNT, c.amount()),
            CriterionTranslator.translate(t.PRICE, c.price(), decimal),
            ofUser,
            CriterionTranslator.anyOf(c.anyOf(), (g) => itemConditions(t, g))
        ])
    }

    /** The conditions of the criteria a relation carries (`cq.criteria`), when they are of the entity's type. */
    const childConditions =
        <C, T extends EnUser | EnProduct | EnPurchase | EnPurchaseitem>(
            type: new () => C,
            conditions: (t: T, c: C) => Condition
        ) =>
        (cq: JsonChildQueryBuilder<unknown, T>): Condition =>
            cq.criteria instanceof type ? conditions(cq.child, cq.criteria) : noCondition()

    // :: Queries — each one with the target of its relations: the query and the conditions of the criteria it carries

    // prettier-ignore
    const USER = new JsonQueryBuilder<User, EnUser>()
        .setAlias('u')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_USER.as(alias))
        .setExecutor(exec)
        .setOrdering(userOrdering)
        .addI64('id',       (t) => t.ID)
        .addStr('userName', (t) => t.USERNAME)
        .addStr('password', (t) => t.PASSWORD)
        .addStr('name',     (t) => t.NAME)
        .addStr('roles',    (t) => t.ROLES)
        .build()
    const USERS = { QUERY: USER, applyConditions: childConditions(UserCriteria, userConditions) }

    // prettier-ignore
    const PRODUCT: JsonQuery<Product, EnProduct> = new JsonQueryBuilder<Product, EnProduct>()
        .setAlias('p')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_PRODUCT.as(alias))
        .setExecutor(exec)
        .setOrdering(productOrdering)
        .addI64 ('id',          (t) => t.ID)
        .addStr ('name',        (t) => t.NAME)
        .addF64 ('price',       (t) => t.PRICE)
        .addStr ('description', (t) => t.DESCRIPTION)
        .addBin ('image',       (t) => t.IMAGE)
        .addJson('details',     (t) => t.DETAILS)
        .lazy((qb) => qb
            .addBeanField('replacement', PRODUCTS, (cq) => cq.child.ID.eq(cq.parent.REPLACEMENTID), (k) => k.addI64('id', (t) => t.REPLACEMENTID)))
        .build()
    const PRODUCTS = { QUERY: PRODUCT, applyConditions: childConditions(ProductCriteria, productConditions) }

    // prettier-ignore
    const ITEM: JsonQuery<PurchaseItem, EnPurchaseitem> = new JsonQueryBuilder<PurchaseItem, EnPurchaseitem>()
        .setAlias('pi')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_PURCHASEITEM.as(alias))
        .setExecutor(exec)
        .setOrdering(itemOrdering)
        .setProjectionCheck((projection) => {
            const items = projection.purchase?.items
            if (items != null && items.length > 0) {
                throw new InvalidRequestException("An item's purchase does not bring the purchase's items")
            }
        })
        .addI64('id',     (t) => t.ID)
        .addI32('amount', (t) => t.AMOUNT)
        .addF64('price',  (t) => t.PRICE)
        .lazy((qb) => qb
            .addBeanField('purchase', PURCHASES, (cq) => cq.child.ID.eq(cq.parent.PURCHASEID), (k) => k.addI64('id', (t) => t.PURCHASEID))
            .addBeanField('product',  PRODUCTS,  (cq) => cq.child.ID.eq(cq.parent.PRODUCTID),  (k) => k.addI64('id', (t) => t.PRODUCTID)))
        .build()
    const ITEMS = { QUERY: ITEM, applyConditions: childConditions(PurchaseItemCriteria, itemConditions) }

    // prettier-ignore
    const PURCHASE: JsonQuery<Purchase, EnPurchase> = new JsonQueryBuilder<Purchase, EnPurchase>()
        .setAlias('p')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_PURCHASE.as(alias))
        .setExecutor(exec)
        .setOrdering(purchaseOrdering)
        .setProjectionCheck((projection) => {
            const items = projection.items
            if (items == null) return
            RowCap.requireLimit(items, 'items', PurchaseRepository.MAX_ITEMS)
            for (const item of items) {
                if (item?.purchase?.items != null && item.purchase.items.length > 0) {
                    throw new InvalidRequestException('The items of a purchase do not bring its items again')
                }
            }
        })
        .addI64('id',      (t) => t.ID)
        .addLdt('buyDate', (t) => t.BUYDATE)
        .addValueListField('productIds', { table: EN_PURCHASEITEM, value: (i) => i.PRODUCTID, kind: 'i64', where: (cq) => cq.child.PURCHASEID.eq(cq.parent.ID), orderBy: (i) => i.ID })
        .lazy((qb) => qb
            .addBeanField    ('user',  USERS, (cq) => cq.child.ID.eq(cq.parent.USERID), (k) => k.addI64('id', (t) => t.USERID))
            .addBeanListField('items', ITEMS, (cq) => cq.child.PURCHASEID.eq(cq.parent.ID)))
        .build()
    const PURCHASES = { QUERY: PURCHASE, applyConditions: childConditions(PurchaseCriteria, purchaseConditions) }

    // :: Repositories

    class SqlUserRepository extends UserRepository {
        count(criteria: UserCriteria) {
            // the filtered relations of the projection restrict the count as they restrict the fetch
            return USER.fetchCount((t, q) => q.where(userConditions(t, criteria)), { projection: criteria?.projection })
        }
        async fetch(criteria: UserCriteria, offset = 0, limit = 0) {
            const queryLimit = RowCap.queryLimit(offset, limit)
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            // the slice cut over the key, before projecting
            const rows = await USER.fetch(prj, (t, q) => q.where(userConditions(t, criteria)), {
                orderBy: (t) => userOrdering(t, criteria),
                limit: queryLimit,
                offset
            })
            return RowCap.fetched(limit, rows)
        }
        async insert(user: User) {
            user.id ??= await nextval(executor, SQ_USER)
            const step = insertInto(EN_USER).set(EN_USER.ID, user.id)
            if (user.userName != null) {
                step.set(EN_USER.USERNAME, user.userName)
                step.set(EN_USER.USERNAME_KEY, loginKey(user.userName))
            }
            if (user.password != null) step.set(EN_USER.PASSWORD, user.password)
            if (user.name != null) step.set(EN_USER.NAME, user.name)
            if (user.roles != null) step.set(EN_USER.ROLES, user.roles)
            return (await step.execute(executor)) > 0
        }
        async update(newBean: User, oldBean?: User | null, projection?: User | null) {
            const id = requireKey(newBean?.id, 'update of User')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const step = update(EN_USER).set(EN_USER.ID, id)
            let hasChanges = false
            if (changed(newBean, oldBean, projection, (u) => u.userName)) {
                step.set(EN_USER.USERNAME, newBean.userName ?? null)
                step.set(EN_USER.USERNAME_KEY, newBean.userName == null ? null : loginKey(newBean.userName))
                hasChanges = true
            }
            if (newBean.password != null && changed(newBean, oldBean, projection, (u) => u.password)) {
                step.set(EN_USER.PASSWORD, newBean.password)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (u) => u.name)) {
                step.set(EN_USER.NAME, newBean.name ?? null)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (u) => u.roles)) {
                step.set(EN_USER.ROLES, newBean.roles ?? null)
                hasChanges = true
            }
            if (!hasChanges) return false
            return (await step.where(EN_USER.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: UserCriteria) {
            if (criteria == null || !criteria.userId().isSet()) {
                throw new InvalidRequestException('delete of User without the key (id)')
            }
            return deleteFrom(EN_USER).where(userConditions(EN_USER, criteria)).execute(executor)
        }
    }

    class SqlProductRepository extends ProductRepository {
        count(criteria: ProductCriteria) {
            // the filtered relations of the projection restrict the count as they restrict the fetch
            return PRODUCT.fetchCount((t, q) => q.where(productConditions(t, criteria)), {
                projection: criteria?.projection
            })
        }
        async fetch(criteria: ProductCriteria, offset = 0, limit = 0) {
            const queryLimit = RowCap.queryLimit(offset, limit)
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            // the slice cut over the key, before projecting
            const rows = await PRODUCT.fetch(prj, (t, q) => q.where(productConditions(t, criteria)), {
                orderBy: (t) => productOrdering(t, criteria),
                limit: queryLimit,
                offset
            })
            return RowCap.fetched(limit, rows)
        }
        async fetchAndCount(criteria: ProductCriteria, offset = 0, limit = 0) {
            const queryLimit = RowCap.queryLimit(offset, limit)
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            // one statement: the slice, and the count as a scalar subquery of its select list
            const { items, totalItems } = await PRODUCT.fetchAndCount(
                prj,
                (t, q) => q.where(productConditions(t, criteria)),
                { orderBy: (t) => productOrdering(t, criteria), limit: queryLimit, offset }
            )
            return { items: RowCap.fetched(limit, [...items]), totalItems }
        }
        aggregate<G extends string = never, M extends string = never>(
            criteria: ProductCriteria,
            spec: AggregateSpec<G, M, ProductCriteria>
        ) {
            // each filtered measure's criteria, as the repository's own: FILTER (WHERE …)
            const measures = Aggregates.mapWhere(spec, (c) => (t: EnProduct) => productConditions(t, c))
            return PRODUCT.aggregate({ ...measures, where: (t, q) => q.where(productConditions(t, criteria)) })
        }
        distinctValues(field: string, criteria: ProductCriteria | null | undefined, options: DistinctValuesOptions) {
            return PRODUCT.distinctValues(
                field as keyof Product,
                (t, q) => q.where(productConditions(t, criteria)),
                options
            )
        }
        fetchAfter(criteria: ProductCriteria, cursor: string | null, limit: number) {
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            return PRODUCT.fetchAfter(prj, (t, q) => q.where(productConditions(t, criteria)), {
                orderBy: (t) => productOrdering(t, criteria),
                after: cursor,
                limit
            })
        }
        // an export reads in steps up to RowCap.MAX_BATCH, over the same cursor
        override stream(criteria: ProductCriteria, options: StreamOptions) {
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            return PRODUCT.stream(prj, (t, q) => q.where(productConditions(t, criteria)), {
                ...options,
                orderBy: (t) => productOrdering(t, criteria)
            })
        }
        async insert(product: Product) {
            const price = decimal(product.price)
            product.id ??= await nextval(executor, SQ_PRODUCT)
            const step = insertInto(EN_PRODUCT).set(EN_PRODUCT.ID, product.id)
            if (product.name != null) step.set(EN_PRODUCT.NAME, product.name)
            if (price != null) step.set(EN_PRODUCT.PRICE, price)
            if (product.description != null) step.set(EN_PRODUCT.DESCRIPTION, product.description)
            const image = imageOrNull(product.image)
            if (image != null) step.set(EN_PRODUCT.IMAGE, image)
            if (product.details != null) step.set(EN_PRODUCT.DETAILS, jsonb(product.details))
            if (product.replacement?.id != null) step.set(EN_PRODUCT.REPLACEMENTID, product.replacement.id)
            // the price as the column keeps it (2.675 is recorded as 2.68)
            const inserted = await step.returning(EN_PRODUCT.PRICE).fetchOne(executor)
            if (inserted === null) return false
            product.price = numberOrUndefined(inserted.PRICE)
            return true
        }
        async update(newBean: Product, oldBean?: Product | null, projection?: Product | null) {
            const id = requireKey(newBean?.id, 'update of Product')
            if (projection == null) {
                projection = { ...this.newProjection(), image: PV.bin, details: {}, replacement: { id: PV.i64 } }
                oldBean ??= {}
            }
            const step = update(EN_PRODUCT).set(EN_PRODUCT.ID, id)
            let hasChanges = false
            if (changed(newBean, oldBean, projection, (p) => p.name)) {
                step.set(EN_PRODUCT.NAME, newBean.name ?? null)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.price)) {
                step.set(EN_PRODUCT.PRICE, decimal(newBean.price))
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.description)) {
                step.set(EN_PRODUCT.DESCRIPTION, newBean.description ?? null)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.image)) {
                step.set(EN_PRODUCT.IMAGE, imageOrNull(newBean.image))
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.details)) {
                step.set(EN_PRODUCT.DETAILS, newBean.details == null ? null : jsonb(newBean.details))
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.replacement?.id)) {
                step.set(EN_PRODUCT.REPLACEMENTID, newBean.replacement?.id ?? null)
                hasChanges = true
            }
            if (!hasChanges) return false
            return (await step.where(EN_PRODUCT.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: ProductCriteria) {
            if (criteria == null || !criteria.productId().isSet()) {
                throw new InvalidRequestException('delete of Product without the key (id)')
            }
            return deleteFrom(EN_PRODUCT).where(productConditions(EN_PRODUCT, criteria)).execute(executor)
        }
        async fetchImage(productId: number) {
            const product = await PRODUCT.fetchOne({ id: PV.i64, image: PV.bin }, (t, q) => q.where(t.ID.eq(productId)))
            if (product === null) throw new NotFoundException(`Product not found: ${productId}`)
            return product.image ?? null
        }
        async updateImage(productId: number, image: Uint8Array | null) {
            return (
                (await update(EN_PRODUCT)
                    .set(EN_PRODUCT.IMAGE, imageOrNull(image))
                    .where(EN_PRODUCT.ID.eq(productId))
                    .execute(executor)) > 0
            )
        }
    }

    const productPrice = (productId: Field<number>): Field<number> =>
        subquery<number>(select(EN_PRODUCT.PRICE).from(EN_PRODUCT).where(EN_PRODUCT.ID.eq(productId)))

    async function insertItem(item: PurchaseItem): Promise<boolean> {
        decimal(item.price)
        requireAtLeastOne(item.amount)
        item.id ??= await nextval(executor, SQ_PURCHASEITEM)
        const step = insertInto(EN_PURCHASEITEM).set(EN_PURCHASEITEM.ID, item.id)
        if (item.purchase?.id != null) step.set(EN_PURCHASEITEM.PURCHASEID, item.purchase.id)
        if (item.product?.id != null) {
            step.set(EN_PURCHASEITEM.PRODUCTID, item.product.id)
            step.set(EN_PURCHASEITEM.PRICE, productPrice(val(item.product.id)))
        }
        if (item.amount != null) step.set(EN_PURCHASEITEM.AMOUNT, item.amount)
        const inserted = await step.returning(EN_PURCHASEITEM.PRICE).fetchOne(executor)
        if (inserted === null) return false
        item.price = numberOrUndefined(inserted.PRICE)
        return true
    }

    class SqlPurchaseRepository extends PurchaseRepository {
        count(criteria: PurchaseCriteria) {
            // the filtered relations of the projection restrict the count as they restrict the fetch
            return PURCHASE.fetchCount((t, q) => q.where(purchaseConditions(t, criteria)), {
                projection: criteria?.projection
            })
        }
        async fetch(criteria: PurchaseCriteria, offset = 0, limit = 0) {
            const queryLimit = RowCap.queryLimit(offset, limit)
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            // the slice cut over the key, before projecting
            const rows = await PURCHASE.fetch(prj, (t, q) => q.where(purchaseConditions(t, criteria)), {
                orderBy: (t) => purchaseOrdering(t, criteria),
                limit: queryLimit,
                offset
            })
            return RowCap.fetched(limit, rows)
        }
        async insert(purchase: Purchase) {
            purchase.id ??= await nextval(executor, SQ_PURCHASE)
            const step = insertInto(EN_PURCHASE).set(EN_PURCHASE.ID, purchase.id)
            if (purchase.user?.id != null) step.set(EN_PURCHASE.USERID, purchase.user.id)
            purchase.buyDate ??= new Date()
            const recorded = toUtcLdt(purchase.buyDate) as string
            step.set(EN_PURCHASE.BUYDATE, recorded)
            purchase.buyDate = new Date(recorded + 'Z')
            const inserted = (await step.execute(executor)) > 0
            if (inserted && purchase.items != null) {
                for (const item of purchase.items) {
                    item.purchase = { id: purchase.id }
                    await insertItem(item)
                }
            }
            return inserted
        }
        async replaceItems(purchaseId: number, items: readonly PurchaseItem[]) {
            requireKey(purchaseId, 'items of a purchase')
            for (const item of items) {
                decimal(item.price)
                requireAtLeastOne(item.amount)
            }
            const stored = await ITEM.fetch(
                { id: PV.i64, amount: PV.i32, product: { id: PV.i64 } },
                (t, q) => q.where(t.PURCHASEID.eq(purchaseId)),
                { orderBy: (t) => [t.ID.asc()] }
            )
            // the stored items in key order are the positions; each one is rewritten by its key
            return diffChildren(executor, {
                table: EN_PURCHASEITEM,
                ownerColumn: EN_PURCHASEITEM.PURCHASEID,
                ownerKey: purchaseId,
                key: { column: EN_PURCHASEITEM.ID, of: (item) => item.id },
                oldItems: stored,
                newItems: items,
                changed: (item, old) => item.product?.id !== old.product?.id || item.amount !== old.amount,
                write: (row, item, old) => {
                    if (old === undefined) row.set(EN_PURCHASEITEM.ID, SQ_PURCHASEITEM.nextval())
                    row.set(EN_PURCHASEITEM.PRODUCTID, item.product?.id ?? null)
                    row.set(EN_PURCHASEITEM.AMOUNT, item.amount ?? null)
                    row.set(EN_PURCHASEITEM.PRICE, productPrice(val(item.product?.id as number)))
                }
            })
        }
        async update(newBean: Purchase, oldBean?: Purchase | null, projection?: Purchase | null) {
            const id = requireKey(newBean?.id, 'update of Purchase')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const step = update(EN_PURCHASE).set(EN_PURCHASE.ID, id)
            let hasChanges = false
            if (changed(newBean, oldBean, projection, (p) => p.user?.id)) {
                step.set(EN_PURCHASE.USERID, newBean.user?.id ?? null)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (p) => p.buyDate)) {
                step.set(EN_PURCHASE.BUYDATE, toUtcLdt(newBean.buyDate))
                hasChanges = true
            }
            if (!hasChanges) return false
            return (await step.where(EN_PURCHASE.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: PurchaseCriteria) {
            if (!hasAnyCriterion(criteria)) {
                throw new InvalidRequestException('delete of Purchase without any criterion')
            }
            const condition = purchaseConditions(EN_PURCHASE, criteria)
            await deleteFrom(EN_PURCHASEITEM)
                .where(EN_PURCHASEITEM.PURCHASEID.in(select(EN_PURCHASE.ID).from(EN_PURCHASE).where(condition)))
                .execute(executor)
            return deleteFrom(EN_PURCHASE).where(condition).execute(executor)
        }
    }

    class SqlPurchaseItemRepository extends PurchaseItemRepository {
        count(criteria: PurchaseItemCriteria) {
            // the filtered relations of the projection restrict the count as they restrict the fetch
            return ITEM.fetchCount((t, q) => q.where(itemConditions(t, criteria)), { projection: criteria?.projection })
        }
        async fetch(criteria: PurchaseItemCriteria, offset = 0, limit = 0) {
            const queryLimit = RowCap.queryLimit(offset, limit)
            const prj = projectionFrom(criteria?.projection, () => this.newProjection())
            // the slice cut over the key, before projecting
            const rows = await ITEM.fetch(prj, (t, q) => q.where(itemConditions(t, criteria)), {
                orderBy: (t) => itemOrdering(t, criteria),
                limit: queryLimit,
                offset
            })
            return RowCap.fetched(limit, rows)
        }
        insert(item: PurchaseItem) {
            return insertItem(item)
        }
        async totalsByProduct(criteria: PurchaseItemCriteria) {
            const rows = await ITEM.aggregate({
                groupBy: { productId: (t) => t.PRODUCTID },
                measures: {
                    items: Measure.count(),
                    amount: Measure.sum('amount'),
                    total: Measure.sum((t) => sql`${t.PRICE} * ${t.AMOUNT}`, { kind: 'f64', scale: 2 }),
                    minPrice: Measure.min('price'),
                    maxPrice: Measure.max('price')
                },
                where: (t, q) => q.where(itemConditions(t, criteria))
            })
            return rows as unknown as ProductTotals[]
        }
        async grandTotal(criteria: PurchaseItemCriteria) {
            const [total] = await ITEM.aggregate({
                measures: { items: Measure.count(), amount: Measure.sum('amount') },
                where: (t, q) => q.where(itemConditions(t, criteria))
            })
            return total as unknown as ItemsTotal
        }
        aggregate<G extends string = never, M extends string = never>(
            criteria: PurchaseItemCriteria,
            spec: AggregateSpec<G, M>
        ) {
            return ITEM.aggregate({ ...spec, where: (t, q) => q.where(itemConditions(t, criteria)) })
        }
        async update(newBean: PurchaseItem, oldBean?: PurchaseItem | null, projection?: PurchaseItem | null) {
            const id = requireKey(newBean?.id, 'update of PurchaseItem')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const priceChanged = changed(newBean, oldBean, projection, (pi) => pi.price)
            if (priceChanged) decimal(newBean.price)
            const step = update(EN_PURCHASEITEM).set(EN_PURCHASEITEM.ID, id)
            let hasChanges = false
            if (changed(newBean, oldBean, projection, (pi) => pi.purchase?.id)) {
                step.set(EN_PURCHASEITEM.PURCHASEID, newBean.purchase?.id ?? null)
                hasChanges = true
            }
            const productChanged = changed(newBean, oldBean, projection, (pi) => pi.product?.id)
            if (productChanged) {
                step.set(EN_PURCHASEITEM.PRODUCTID, newBean.product?.id ?? null)
                hasChanges = true
            }
            if (changed(newBean, oldBean, projection, (pi) => pi.amount)) {
                requireAtLeastOne(newBean.amount)
                step.set(EN_PURCHASEITEM.AMOUNT, newBean.amount ?? null)
                hasChanges = true
            }
            if (productChanged || priceChanged) {
                const productId: Field<number> = productChanged
                    ? val(newBean.product?.id as number)
                    : EN_PURCHASEITEM.PRODUCTID
                step.set(EN_PURCHASEITEM.PRICE, productPrice(productId))
                hasChanges = true
            }
            if (!hasChanges) return false
            return (await step.where(EN_PURCHASEITEM.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: PurchaseItemCriteria) {
            if (!hasAnyCriterion(criteria)) {
                throw new InvalidRequestException('delete of PurchaseItem without any criterion')
            }
            return deleteFrom(EN_PURCHASEITEM).where(itemConditions(EN_PURCHASEITEM, criteria)).execute(executor)
        }
    }

    return {
        users: new SqlUserRepository(),
        products: new SqlProductRepository(),
        purchases: new SqlPurchaseRepository(),
        purchaseItems: new SqlPurchaseItemRepository(),
        transactions
    }
}
