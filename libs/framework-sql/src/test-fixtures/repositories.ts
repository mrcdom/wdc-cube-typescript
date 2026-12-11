/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    AbstractRepository,
    InvalidRequestException,
    NotFoundException,
    ProjectionValues,
    RowCap
} from 'wdc-framework-domain'

import { CriterionTranslator } from '../json/CriterionTranslator.js'
import type { JsonChildQueryBuilder } from '../json/JsonChildQueryBuilder.js'
import { JsonQueryBuilder } from '../json/JsonQueryBuilder.js'
import { toUtcLdt } from '../json/JsonText.js'
import { exists, noCondition, subquery, val, type Condition, type Field, type SortField } from '../sql/Field.js'
import {
    deleteFrom,
    fetchCount,
    insertInto,
    nextval,
    select,
    selectCount,
    selectOne,
    update,
    type SqlExecutor
} from '../sql/Statement.js'
import {
    Product,
    ProductCriteria,
    Purchase,
    PurchaseCriteria,
    PurchaseItem,
    PurchaseItemCriteria,
    User,
    UserCriteria
} from './model.js'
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

// The store example's repositories (br.com.wdc.store.persistence.impl.repository), over the SQL model. Left out:
// the image cache, the description sanitizer and the password verifier check — store concerns, not the framework's.

/** Where the repositories get their executor from: in an application, the current transaction's connection. */
export const StoreDb = {
    executor: undefined as SqlExecutor | undefined,

    current(): SqlExecutor {
        if (StoreDb.executor === undefined) {
            throw new Error('StoreDb.executor is not set')
        }
        return StoreDb.executor
    }
}

const PV = ProjectionValues.INSTANCE

/** The most items a purchase is asked with. */
export const MAX_ITEMS = RowCap.MAX_ROWS

/**
 * A `NUMERIC` column's value.
 *
 * @throws InvalidRequestException for NaN or an infinity, which no `NUMERIC` holds
 */
function decimal(value: number | null | undefined): number | null {
    if (value == null) {
        return null
    }
    if (!Number.isFinite(value)) {
        throw new InvalidRequestException(`a number must be finite: ${value}`)
    }
    return value
}

function numberOrUndefined(value: unknown): number | undefined {
    return value == null ? undefined : Number(value)
}

const changed = AbstractRepository.changed

// :: User

export class UserRepositoryImpl extends AbstractRepository<User, UserCriteria, number> {
    static readonly QUERY = new JsonQueryBuilder<User, EnUser>()
        .setAlias('u')
        .setBeanFactory(() => new User())
        .setTableFactory((alias) => EN_USER.as(alias))
        .setExecutor(StoreDb.current)
        .setOrdering((t, c) => UserRepositoryImpl.orderingOf(t, c))
        .addI64(
            'id',
            (u) => u.id,
            (u, v) => (u.id = v),
            (t) => t.ID
        )
        .addStr(
            'userName',
            (u) => u.userName,
            (u, v) => (u.userName = v),
            (t) => t.USERNAME
        )
        .addStr(
            'password',
            (u) => u.password,
            (u, v) => (u.password = v),
            (t) => t.PASSWORD
        )
        .addStr(
            'name',
            (u) => u.name,
            (u, v) => (u.name = v),
            (t) => t.NAME
        )
        .addStr(
            'roles',
            (u) => u.roles,
            (u, v) => (u.roles = v),
            (t) => t.ROLES
        )
        .build()

    /**
     * Translates the requested ordering into `ORDER BY`, against the given table. Every ordering by a non-unique field
     * breaks ties by the key. Takes `unknown` because it is also called from another repository's child collection;
     * criteria of another type, as no order asked for, order by key.
     */
    static orderingOf(t: EnUser, criteria: unknown): SortField[] {
        if (!(criteria instanceof UserCriteria) || criteria.orderBy == null) {
            return [t.ID.asc()]
        }
        switch (criteria.orderBy) {
            case 'OLDEST_FIRST':
                return [t.ID.asc()]
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'NAME_A_TO_Z':
                return [t.NAME.asc(), t.ID.asc()]
            case 'LOGIN_A_TO_Z':
                return [t.USERNAME.asc(), t.ID.asc()]
        }
    }

    static applyConditions(cq: JsonChildQueryBuilder<unknown, EnUser>): Condition {
        const criteria = cq.criteria
        return criteria instanceof UserCriteria
            ? UserRepositoryImpl.conditions(cq.getChildTable(), criteria)
            : noCondition()
    }

    /** The conditions for the fields that are set; empty criteria result in `noCondition()`. */
    static conditions(t: EnUser, criteria: UserCriteria | null | undefined): Condition {
        if (criteria == null) {
            return noCondition()
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, criteria.userId()),
            CriterionTranslator.translate(t.USERNAME, criteria.userName()),
            CriterionTranslator.translate(t.NAME, criteria.name()),
            CriterionTranslator.translate(t.ROLES, criteria.roles()),
            CriterionTranslator.anyOf(criteria.anyOf(), (g) => UserRepositoryImpl.conditions(t, g))
        ])
    }

    /** The login as it is unique: trimmed, in lower case. */
    static loginKey(userName: string): string {
        return userName.trim().toLowerCase()
    }

    newProjection(): User {
        return Object.assign(new User(), {
            id: PV.i64,
            userName: PV.str,
            password: PV.str,
            name: PV.str,
            roles: PV.str
        })
    }

    async fetchById(id: number, projection?: User | null): Promise<User | null> {
        if (id == null) return null
        const found = await this.fetch(
            new UserCriteria().withUserId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }

    async insert(user: User): Promise<boolean> {
        const exec = StoreDb.current()
        user.id ??= await nextval(exec, SQ_USER)
        const step = insertInto(EN_USER).set(EN_USER.ID, user.id)
        if (user.userName != null) {
            step.set(EN_USER.USERNAME, user.userName)
            step.set(EN_USER.USERNAME_KEY, UserRepositoryImpl.loginKey(user.userName))
        }
        if (user.password != null) step.set(EN_USER.PASSWORD, user.password)
        if (user.name != null) step.set(EN_USER.NAME, user.name)
        if (user.roles != null) step.set(EN_USER.ROLES, user.roles)
        return (await step.execute(exec)) > 0
    }

    async update(newBean: User, oldBean?: User | null, projection?: User | null): Promise<boolean> {
        if (newBean == null) throw new InvalidRequestException('update of User without the new state')
        if (newBean.id == null) throw new InvalidRequestException('update of User without the key (id)')
        if (projection == null) {
            projection = this.newProjection()
            oldBean ??= new User() // neither a projection nor the old state: the fields with a value
        }
        const step = update(EN_USER).set(EN_USER.ID, newBean.id)
        let hasChanges = false
        if (changed(newBean, oldBean, projection, (u) => u.userName)) {
            step.set(EN_USER.USERNAME, newBean.userName ?? null)
            step.set(
                EN_USER.USERNAME_KEY,
                newBean.userName == null ? null : UserRepositoryImpl.loginKey(newBean.userName)
            )
            hasChanges = true
        }
        // The column is required: a password without a value is never written, whatever the old state says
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
        return (await step.where(EN_USER.ID.eq(newBean.id)).execute(StoreDb.current())) > 0
    }

    async delete(criteria: UserCriteria): Promise<number> {
        // Without this guard, empty criteria would translate to noCondition() and the DELETE would wipe the table.
        if (criteria == null || !criteria.hasUserId()) {
            throw new InvalidRequestException('delete of User without the key (id)')
        }
        return deleteFrom(EN_USER).where(UserRepositoryImpl.conditions(EN_USER, criteria)).execute(StoreDb.current())
    }

    count(criteria: UserCriteria): Promise<number> {
        return fetchCount(
            StoreDb.current(),
            selectCount().from(EN_USER).where(UserRepositoryImpl.conditions(EN_USER, criteria))
        )
    }

    async fetch(criteria: UserCriteria, offset = 0, limit = 0): Promise<User[]> {
        const queryLimit = RowCap.queryLimit(offset, limit)
        const prj = criteria?.projection ?? this.newProjection()
        prj.id ??= PV.i64 // always include id
        // the slice is cut over the key: only the rows of the page are projected
        const rows = await UserRepositoryImpl.QUERY.fetch(
            prj,
            (t, q) => q.where(UserRepositoryImpl.conditions(t, criteria)),
            {
                orderBy: (t) => UserRepositoryImpl.orderingOf(t, criteria),
                limit: queryLimit,
                offset
            }
        )
        return RowCap.fetched(limit, rows)
    }
}

// :: Product

export class ProductRepositoryImpl extends AbstractRepository<Product, ProductCriteria, number> {
    static readonly QUERY = new JsonQueryBuilder<Product, EnProduct>()
        .setAlias('p')
        .setBeanFactory(() => new Product())
        .setTableFactory((alias) => EN_PRODUCT.as(alias))
        .setExecutor(StoreDb.current)
        .setOrdering((t, c) => ProductRepositoryImpl.orderingOf(t, c))
        .addI64(
            'id',
            (p) => p.id,
            (p, v) => (p.id = v),
            (t) => t.ID
        )
        .addStr(
            'name',
            (p) => p.name,
            (p, v) => (p.name = v),
            (t) => t.NAME
        )
        .addF64(
            'price',
            (p) => p.price,
            (p, v) => (p.price = v),
            (t) => t.PRICE
        )
        .addStr(
            'description',
            (p) => p.description,
            (p, v) => (p.description = v),
            (t) => t.DESCRIPTION
        )
        .addBin(
            'image',
            (p) => p.image,
            (p, v) => (p.image = v),
            (t) => t.IMAGE
        )
        .build()

    static orderingOf(t: EnProduct, criteria: unknown): SortField[] {
        if (!(criteria instanceof ProductCriteria) || criteria.orderBy == null) {
            return [t.ID.asc()] // none asked for: by key — a slice of rows in no order is no page
        }
        switch (criteria.orderBy) {
            case 'OLDEST_FIRST':
                return [t.ID.asc()]
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'NAME_A_TO_Z':
                return [t.NAME.asc(), t.ID.asc()]
            case 'CHEAPEST_FIRST':
                return [t.PRICE.asc(), t.ID.asc()]
            case 'MOST_EXPENSIVE_FIRST':
                return [t.PRICE.desc(), t.ID.asc()]
        }
    }

    static applyConditions(cq: JsonChildQueryBuilder<unknown, EnProduct>): Condition {
        const criteria = cq.criteria
        return criteria instanceof ProductCriteria
            ? ProductRepositoryImpl.conditions(cq.getChildTable(), criteria)
            : noCondition()
    }

    static conditions(t: EnProduct, criteria: ProductCriteria | null | undefined): Condition {
        if (criteria == null) {
            return noCondition()
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, criteria.productId()),
            CriterionTranslator.translate(t.NAME, criteria.name()),
            // The column is NUMERIC; the conversion belongs to the field, so it applies to eq, between and in alike
            CriterionTranslator.translate(t.PRICE, criteria.price(), decimal),
            CriterionTranslator.translate(t.DESCRIPTION, criteria.description()),
            CriterionTranslator.anyOf(criteria.anyOf(), (g) => ProductRepositoryImpl.conditions(t, g))
        ])
    }

    newProjection(): Product {
        return Object.assign(new Product(), {
            id: PV.i64,
            name: PV.str,
            price: PV.f64,
            description: PV.str,
            image: null
        })
    }

    async fetchById(id: number, projection?: Product | null): Promise<Product | null> {
        if (id == null) return null
        const found = await this.fetch(
            new ProductCriteria().withProductId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }

    async insert(product: Product): Promise<boolean> {
        const price = decimal(product.price)
        const exec = StoreDb.current()
        product.id ??= await nextval(exec, SQ_PRODUCT)
        const step = insertInto(EN_PRODUCT).set(EN_PRODUCT.ID, product.id)
        if (product.name != null) step.set(EN_PRODUCT.NAME, product.name)
        if (price != null) step.set(EN_PRODUCT.PRICE, price)
        if (product.description != null) step.set(EN_PRODUCT.DESCRIPTION, product.description)
        const image = imageOrNull(product.image)
        if (image != null) step.set(EN_PRODUCT.IMAGE, image)

        // the price as the column keeps it (2.675 is recorded as 2.68), so the bean holds what a fetch would read
        const inserted = await step.returning(EN_PRODUCT.PRICE).fetchOne(exec)
        if (inserted === null) return false
        product.price = numberOrUndefined(inserted.PRICE)
        return true
    }

    async update(newBean: Product, oldBean?: Product | null, projection?: Product | null): Promise<boolean> {
        if (newBean == null) throw new InvalidRequestException('update of Product without the new state')
        if (newBean.id == null) throw new InvalidRequestException('update of Product without the key (id)')
        if (projection == null) {
            // the image too: a field with a value is written, as through the API
            projection = Object.assign(this.newProjection(), { image: PV.bin })
            oldBean ??= new Product()
        }
        const step = update(EN_PRODUCT).set(EN_PRODUCT.ID, newBean.id)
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
        if (!hasChanges) return false
        return (await step.where(EN_PRODUCT.ID.eq(newBean.id)).execute(StoreDb.current())) > 0
    }

    async delete(criteria: ProductCriteria): Promise<number> {
        if (criteria == null || !criteria.hasProductId()) {
            throw new InvalidRequestException('delete of Product without the key (id)')
        }
        return deleteFrom(EN_PRODUCT)
            .where(ProductRepositoryImpl.conditions(EN_PRODUCT, criteria))
            .execute(StoreDb.current())
    }

    count(criteria: ProductCriteria): Promise<number> {
        return fetchCount(
            StoreDb.current(),
            selectCount().from(EN_PRODUCT).where(ProductRepositoryImpl.conditions(EN_PRODUCT, criteria))
        )
    }

    async fetch(criteria: ProductCriteria, offset = 0, limit = 0): Promise<Product[]> {
        const queryLimit = RowCap.queryLimit(offset, limit)
        const prj = criteria?.projection ?? this.newProjection()
        prj.id ??= PV.i64
        // the slice is cut over the key: only the rows of the page are projected
        const rows = await ProductRepositoryImpl.QUERY.fetch(
            prj,
            (t, q) => q.where(ProductRepositoryImpl.conditions(t, criteria)),
            {
                orderBy: (t) => ProductRepositoryImpl.orderingOf(t, criteria),
                limit: queryLimit,
                offset
            }
        )
        return RowCap.fetched(limit, rows)
    }

    async fetchImage(productId: number): Promise<Uint8Array | null> {
        if (productId == null) throw new InvalidRequestException('image of a product without the key')
        const prj = Object.assign(new Product(), { id: 0, image: new Uint8Array(0) })
        const product = await ProductRepositoryImpl.QUERY.fetchOne(prj, (t, q) => q.where(t.ID.eq(productId)))
        if (product === null) throw new NotFoundException(`Product not found: ${productId}`)
        return product.image ?? null
    }
}

/** An empty image is no image: both are stored as `NULL`, and read back as nothing. */
function imageOrNull(image: Uint8Array | null | undefined): Uint8Array | null {
    return image == null || image.length === 0 ? null : image
}

// :: Purchase

export class PurchaseRepositoryImpl extends AbstractRepository<Purchase, PurchaseCriteria, number> {
    static readonly QUERY = new JsonQueryBuilder<Purchase, EnPurchase>()
        .setAlias('p')
        .setBeanFactory(() => new Purchase())
        .setTableFactory((alias) => EN_PURCHASE.as(alias))
        .setExecutor(StoreDb.current)
        .setOrdering((t, c) => PurchaseRepositoryImpl.orderingOf(t, c))
        .setProjectionCheck((p) => PurchaseRepositoryImpl.checkProjection(p))
        .addI64(
            'id',
            (p) => p.id,
            (p, v) => (p.id = v),
            (t) => t.ID
        )
        .addLdt(
            'buyDate',
            (p) => p.buyDate,
            (p, v) => (p.buyDate = v),
            (t) => t.BUYDATE
        )
        .lazy((qb) => {
            qb.addBeanField(
                'user',
                (p) => p.user,
                (p, v) => (p.user = v),
                UserRepositoryImpl.QUERY,
                (cq) => {
                    const enPurchase = cq.getSuperTable()
                    const enUser = cq.getChildTable()
                    cq.where(enUser.ID.eq(enPurchase.USERID), UserRepositoryImpl.applyConditions(cq))
                },
                (key) => key.addI64('id', (t) => t.USERID)
            )
            qb.addBeanListField(
                'items',
                (p) => p.items,
                (p, v) => (p.items = v),
                PurchaseItemRepositoryImpl.QUERY,
                (cq) => {
                    const enPurchase = cq.getSuperTable()
                    const enPurchaseItem = cq.getChildTable()
                    cq.where(
                        enPurchaseItem.PURCHASEID.eq(enPurchase.ID),
                        PurchaseItemRepositoryImpl.applyConditions(cq)
                    )
                }
            )
        })
        .build()

    /**
     * What a query that starts from the purchases must not be asked for: the items without a limit (nothing bounds
     * how many items a purchase has), and the items' purchase with its items again (the way back of the way there).
     */
    static checkProjection(projection: Purchase): void {
        const items = projection.items
        if (items == null) return
        RowCap.requireLimit(items, 'items', MAX_ITEMS)
        for (const item of items) {
            const purchase = item?.purchase
            if (purchase?.items != null && purchase.items.length > 0) {
                throw new InvalidRequestException('The items of a purchase do not bring its items again')
            }
        }
    }

    static orderingOf(t: EnPurchase, criteria: unknown): SortField[] {
        if (!(criteria instanceof PurchaseCriteria) || criteria.orderBy == null) {
            return [t.ID.asc()]
        }
        switch (criteria.orderBy) {
            case 'OLDEST_FIRST':
                return [t.ID.asc()]
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'MOST_RECENT_PURCHASE_FIRST':
                return [t.BUYDATE.desc(), t.ID.desc()]
            case 'EARLIEST_PURCHASE_FIRST':
                return [t.BUYDATE.asc(), t.ID.asc()]
        }
    }

    static applyConditions(cq: JsonChildQueryBuilder<unknown, EnPurchase>): Condition {
        const criteria = cq.criteria
        return criteria instanceof PurchaseCriteria
            ? PurchaseRepositoryImpl.conditions(cq.getChildTable(), criteria)
            : noCondition()
    }

    static conditions(t: EnPurchase, criteria: PurchaseCriteria | null | undefined): Condition {
        if (criteria == null) {
            return noCondition()
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, criteria.purchaseId()),
            CriterionTranslator.translate(t.USERID, criteria.userId()),
            // TIMESTAMP without time zone; the domain speaks instants: compared as the UTC text on both sides
            CriterionTranslator.translate(t.BUYDATE, criteria.buyDate(), toUtcLdt),
            PurchaseRepositoryImpl.#existsItemMatching(t, criteria),
            CriterionTranslator.anyOf(criteria.anyOf(), (g) => PurchaseRepositoryImpl.conditions(t, g))
        ])
    }

    /**
     * Purchases that contain the requested product. The product is not a column of the purchase — it lives in the
     * items — but the criterion is still a field like the others: `in`, `between` and the disjunction work the same.
     */
    static #existsItemMatching(t: EnPurchase, criteria: PurchaseCriteria): Condition | null {
        if (!criteria.hasProductId()) return null
        // An alias of its own, which no query context makes (theirs are a prefix and a number)
        const item = EN_PURCHASEITEM.as('purchase_item_of_product')
        const onProduct = CriterionTranslator.translate(item.PRODUCTID, criteria.productId())
        if (onProduct === null) return null
        return exists(selectOne().from(item).where(item.PURCHASEID.eq(t.ID)).and(onProduct))
    }

    newProjection(): Purchase {
        return Object.assign(new Purchase(), {
            id: PV.i64,
            buyDate: PV.offsetDateTime,
            user: Object.assign(new User(), { id: PV.i64 })
        })
    }

    async fetchById(id: number, projection?: Purchase | null): Promise<Purchase | null> {
        if (id == null) return null
        const found = await this.fetch(
            new PurchaseCriteria().withPurchaseId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }

    async insert(purchase: Purchase): Promise<boolean> {
        const exec = StoreDb.current()
        purchase.id ??= await nextval(exec, SQ_PURCHASE)
        const step = insertInto(EN_PURCHASE).set(EN_PURCHASE.ID, purchase.id)
        if (purchase.user?.id != null) step.set(EN_PURCHASE.USERID, purchase.user.id)
        purchase.buyDate ??= new Date() // dated when recorded, unless the caller states when it was made
        const recorded = toUtcLdt(purchase.buyDate) as string
        step.set(EN_PURCHASE.BUYDATE, recorded)
        // the bean keeps the date as recorded, as a fetch reads it
        purchase.buyDate = new Date(recorded + 'Z')

        const inserted = (await step.execute(exec)) > 0
        if (inserted && purchase.items != null) {
            for (const item of purchase.items) {
                item.purchase = purchase
                await PurchaseItemRepositoryImpl.insertRow(exec, item)
            }
        }
        return inserted
    }

    async update(newBean: Purchase, oldBean?: Purchase | null, projection?: Purchase | null): Promise<boolean> {
        if (newBean == null) throw new InvalidRequestException('update of Purchase without the new state')
        if (newBean.id == null) throw new InvalidRequestException('update of Purchase without the key (id)')
        if (projection == null) {
            projection = this.newProjection()
            oldBean ??= new Purchase()
        }
        const step = update(EN_PURCHASE).set(EN_PURCHASE.ID, newBean.id)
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
        return (await step.where(EN_PURCHASE.ID.eq(newBean.id)).execute(StoreDb.current())) > 0
    }

    async delete(criteria: PurchaseCriteria): Promise<number> {
        // Purchases go by any of their fields, but not by none: empty criteria would wipe every purchase
        if (
            criteria == null ||
            !(
                criteria.hasPurchaseId() ||
                criteria.hasUserId() ||
                criteria.hasBuyDate() ||
                criteria.hasProductId() ||
                criteria.hasAnyOf()
            )
        ) {
            throw new InvalidRequestException('delete of Purchase without any criterion')
        }
        const exec = StoreDb.current()
        const condition = PurchaseRepositoryImpl.conditions(EN_PURCHASE, criteria)
        // the child items first (for all matching purchases)
        await deleteFrom(EN_PURCHASEITEM)
            .where(EN_PURCHASEITEM.PURCHASEID.in(select(EN_PURCHASE.ID).from(EN_PURCHASE).where(condition)))
            .execute(exec)
        return deleteFrom(EN_PURCHASE).where(condition).execute(exec)
    }

    count(criteria: PurchaseCriteria): Promise<number> {
        return fetchCount(
            StoreDb.current(),
            selectCount().from(EN_PURCHASE).where(PurchaseRepositoryImpl.conditions(EN_PURCHASE, criteria))
        )
    }

    async fetch(criteria: PurchaseCriteria, offset = 0, limit = 0): Promise<Purchase[]> {
        const queryLimit = RowCap.queryLimit(offset, limit)
        const prj = criteria?.projection ?? this.newProjection()
        prj.id ??= PV.i64
        // the slice is cut over the key: only the rows of the page are projected
        const rows = await PurchaseRepositoryImpl.QUERY.fetch(
            prj,
            (t, q) => q.where(PurchaseRepositoryImpl.conditions(t, criteria)),
            {
                orderBy: (t) => PurchaseRepositoryImpl.orderingOf(t, criteria),
                limit: queryLimit,
                offset
            }
        )
        return RowCap.fetched(limit, rows)
    }
}

// :: PurchaseItem

export class PurchaseItemRepositoryImpl extends AbstractRepository<PurchaseItem, PurchaseItemCriteria, number> {
    static readonly QUERY = new JsonQueryBuilder<PurchaseItem, EnPurchaseitem>()
        .setAlias('pi')
        .setBeanFactory(() => new PurchaseItem())
        .setTableFactory((alias) => EN_PURCHASEITEM.as(alias))
        .setExecutor(StoreDb.current)
        .setOrdering((t, c) => PurchaseItemRepositoryImpl.orderingOf(t, c))
        .setProjectionCheck((p) => PurchaseItemRepositoryImpl.checkProjection(p))
        .addI64(
            'id',
            (pi) => pi.id,
            (pi, v) => (pi.id = v),
            (t) => t.ID
        )
        .addI32(
            'amount',
            (pi) => pi.amount,
            (pi, v) => (pi.amount = v),
            (t) => t.AMOUNT
        )
        .addF64(
            'price',
            (pi) => pi.price,
            (pi, v) => (pi.price = v),
            (t) => t.PRICE
        )
        .lazy((qb) => {
            qb.addBeanField(
                'purchase',
                (pi) => pi.purchase,
                (pi, v) => (pi.purchase = v),
                PurchaseRepositoryImpl.QUERY,
                (cq) => {
                    const enPurchaseItem = cq.getSuperTable()
                    const enPurchase = cq.getChildTable()
                    cq.where(enPurchase.ID.eq(enPurchaseItem.PURCHASEID), PurchaseRepositoryImpl.applyConditions(cq))
                },
                (key) => key.addI64('id', (t) => t.PURCHASEID)
            )
            qb.addBeanField(
                'product',
                (pi) => pi.product,
                (pi, v) => (pi.product = v),
                ProductRepositoryImpl.QUERY,
                (cq) => {
                    const enPurchaseItem = cq.getSuperTable()
                    const enProduct = cq.getChildTable()
                    cq.where(enProduct.ID.eq(enPurchaseItem.PRODUCTID), ProductRepositoryImpl.applyConditions(cq))
                },
                (key) => key.addI64('id', (t) => t.PRODUCTID)
            )
        })
        .build()

    /** An item's purchase does not bring the purchase's items: the way back of the way there. */
    static checkProjection(projection: PurchaseItem): void {
        const purchase = projection.purchase
        if (purchase?.items != null && purchase.items.length > 0) {
            throw new InvalidRequestException("An item's purchase does not bring the purchase's items")
        }
    }

    static orderingOf(t: EnPurchaseitem, criteria: unknown): SortField[] {
        if (!(criteria instanceof PurchaseItemCriteria) || criteria.orderBy == null) {
            return [t.ID.asc()]
        }
        switch (criteria.orderBy) {
            case 'OLDEST_FIRST':
                return [t.ID.asc()]
            case 'NEWEST_FIRST':
                return [t.ID.desc()]
            case 'MOST_EXPENSIVE_FIRST':
                return [t.PRICE.desc(), t.ID.asc()]
            case 'LARGEST_QUANTITY_FIRST':
                return [t.AMOUNT.desc(), t.ID.asc()]
        }
    }

    static applyConditions(cq: JsonChildQueryBuilder<unknown, EnPurchaseitem>): Condition {
        const criteria = cq.criteria
        return criteria instanceof PurchaseItemCriteria
            ? PurchaseItemRepositoryImpl.conditions(cq.getChildTable(), criteria)
            : noCondition()
    }

    static conditions(t: EnPurchaseitem, criteria: PurchaseItemCriteria | null | undefined): Condition {
        if (criteria == null) {
            return noCondition()
        }
        return CriterionTranslator.and([
            CriterionTranslator.translate(t.ID, criteria.purchaseItemId()),
            CriterionTranslator.translate(t.PURCHASEID, criteria.purchaseId()),
            CriterionTranslator.translate(t.PRODUCTID, criteria.productId()),
            CriterionTranslator.translate(t.AMOUNT, criteria.amount()),
            CriterionTranslator.translate(t.PRICE, criteria.price(), decimal),
            PurchaseItemRepositoryImpl.#existsPurchaseOfUser(t, criteria),
            CriterionTranslator.anyOf(criteria.anyOf(), (g) => PurchaseItemRepositoryImpl.conditions(t, g))
        ])
    }

    /** Items whose purchases belong to the requested user: the user owns the purchase, not the item. */
    static #existsPurchaseOfUser(t: EnPurchaseitem, criteria: PurchaseItemCriteria): Condition | null {
        if (!criteria.hasUserId()) return null
        const onUser = CriterionTranslator.translate(EN_PURCHASE.USERID, criteria.userId())
        if (onUser === null) return null
        return exists(selectOne().from(EN_PURCHASE).where(EN_PURCHASE.ID.eq(t.PURCHASEID)).and(onUser))
    }

    /** The price of a product, as a subquery. */
    static #productPrice(productId: Field<number>): Field<number> {
        return subquery<number>(select(EN_PRODUCT.PRICE).from(EN_PRODUCT).where(EN_PRODUCT.ID.eq(productId)))
    }

    /**
     * Inserts the item — on its own, or as part of a new purchase.
     *
     * <b>The price is decided here, on the server.</b> The item is recorded with the price of its product, read by a
     * subquery in the same `INSERT`; a price the item carries is not used. The price recorded comes back through
     * `RETURNING` and is put on the item.
     */
    static async insertRow(exec: SqlExecutor, item: PurchaseItem): Promise<boolean> {
        decimal(item.price) // not used, but a price no column holds is refused as everywhere else
        item.id ??= await nextval(exec, SQ_PURCHASEITEM)
        const step = insertInto(EN_PURCHASEITEM).set(EN_PURCHASEITEM.ID, item.id)
        if (item.purchase?.id != null) step.set(EN_PURCHASEITEM.PURCHASEID, item.purchase.id)
        if (item.product?.id != null) {
            step.set(EN_PURCHASEITEM.PRODUCTID, item.product.id)
            step.set(EN_PURCHASEITEM.PRICE, PurchaseItemRepositoryImpl.#productPrice(val(item.product.id)))
        }
        if (item.amount != null) {
            requireAtLeastOne(item.amount)
            step.set(EN_PURCHASEITEM.AMOUNT, item.amount)
        }
        const inserted = await step.returning(EN_PURCHASEITEM.PRICE).fetchOne(exec)
        if (inserted === null) return false
        item.price = numberOrUndefined(inserted.PRICE)
        return true
    }

    newProjection(): PurchaseItem {
        return Object.assign(new PurchaseItem(), {
            id: PV.i64,
            amount: PV.i32,
            price: PV.f64,
            purchase: Object.assign(new Purchase(), { id: PV.i64 }),
            product: Object.assign(new Product(), { id: PV.i64 })
        })
    }

    async fetchById(id: number, projection?: PurchaseItem | null): Promise<PurchaseItem | null> {
        if (id == null) return null
        const found = await this.fetch(
            new PurchaseItemCriteria().withPurchaseItemId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }

    insert(item: PurchaseItem): Promise<boolean> {
        return PurchaseItemRepositoryImpl.insertRow(StoreDb.current(), item)
    }

    async update(
        newBean: PurchaseItem,
        oldBean?: PurchaseItem | null,
        projection?: PurchaseItem | null
    ): Promise<boolean> {
        if (newBean == null) throw new InvalidRequestException('update of PurchaseItem without the new state')
        if (newBean.id == null) throw new InvalidRequestException('update of PurchaseItem without the key (id)')
        if (projection == null) {
            projection = this.newProjection()
            oldBean ??= new PurchaseItem()
        }
        if (changed(newBean, oldBean, projection, (pi) => pi.price)) {
            decimal(newBean.price) // not written, but a price no column holds is refused
        }
        const step = update(EN_PURCHASEITEM).set(EN_PURCHASEITEM.ID, newBean.id)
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
        // The price is the product's, here too: recomputed from the product the row ends up with
        if (productChanged || changed(newBean, oldBean, projection, (pi) => pi.price)) {
            const productId: Field<number> = productChanged
                ? val(newBean.product?.id as number)
                : EN_PURCHASEITEM.PRODUCTID
            step.set(EN_PURCHASEITEM.PRICE, PurchaseItemRepositoryImpl.#productPrice(productId))
            hasChanges = true
        }
        if (!hasChanges) return false
        return (await step.where(EN_PURCHASEITEM.ID.eq(newBean.id)).execute(StoreDb.current())) > 0
    }

    async delete(criteria: PurchaseItemCriteria): Promise<number> {
        if (criteria == null || !criteria.hasAnyCriterion()) {
            throw new InvalidRequestException('delete of PurchaseItem without any criterion')
        }
        return deleteFrom(EN_PURCHASEITEM)
            .where(PurchaseItemRepositoryImpl.conditions(EN_PURCHASEITEM, criteria))
            .execute(StoreDb.current())
    }

    count(criteria: PurchaseItemCriteria): Promise<number> {
        return fetchCount(
            StoreDb.current(),
            selectCount().from(EN_PURCHASEITEM).where(PurchaseItemRepositoryImpl.conditions(EN_PURCHASEITEM, criteria))
        )
    }

    async fetch(criteria: PurchaseItemCriteria, offset = 0, limit = 0): Promise<PurchaseItem[]> {
        const queryLimit = RowCap.queryLimit(offset, limit)
        const prj = criteria?.projection ?? this.newProjection()
        prj.id ??= PV.i64
        // the slice is cut over the key: only the rows of the page are projected
        const rows = await PurchaseItemRepositoryImpl.QUERY.fetch(
            prj,
            (t, q) => q.where(PurchaseItemRepositoryImpl.conditions(t, criteria)),
            {
                orderBy: (t) => PurchaseItemRepositoryImpl.orderingOf(t, criteria),
                limit: queryLimit,
                offset
            }
        )
        return RowCap.fetched(limit, rows)
    }
}

/** A line of a purchase has at least one unit. */
function requireAtLeastOne(amount: number | null | undefined): void {
    if (amount != null && amount < 1) {
        throw new InvalidRequestException('amount: at least 1')
    }
}
