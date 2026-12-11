/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The store's repositories over memory tables — the reference the conformance suite runs against here, and the
// example of how a repository is written with this package.

import {
    InvalidRequestException,
    NotFoundException,
    ProjectionValues,
    Repository,
    RowCap,
    type Criterion
} from 'wdc-framework-domain'

import {
    diffChildren,
    Measure,
    jsonCopy,
    type MemoryChange,
    MemoryCriterionTranslator,
    MemoryOrder,
    MemoryQueryBuilder,
    MemoryTransactionService,
    roundDecimal,
    type SortKey
} from '../index.js'
import {
    type ItemsTotal,
    type Product,
    ProductCriteria,
    type ProductDetails,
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
} from '../conformance/index.js'

const PV = ProjectionValues.INSTANCE
const { asc, desc } = MemoryOrder
const changed = Repository.changed

interface UserRow {
    id: number
    userName: string | null
    userNameKey: string | null
    password: string | null
    name: string | null
    roles: string | null
}
interface ProductRow {
    id: number
    name: string | null
    price: number | null
    description: string | null
    image: Uint8Array | null
    details: ProductDetails | null
    replacementId: number | null
}
interface PurchaseRow {
    id: number
    userId: number | null
    buyDate: Date | null
}
interface PurchaseItemRow {
    id: number
    purchaseId: number | null
    productId: number | null
    amount: number | null
    price: number | null
}

const loginKey = (userName: string | null | undefined) => (userName == null ? null : userName.trim().toLowerCase())

function finite(price: number | null | undefined): number | null {
    if (price == null) return null
    if (!Number.isFinite(price)) throw new InvalidRequestException(`a number must be finite: ${price}`)
    return price
}

function requireAtLeastOne(amount: number | null | undefined): void {
    if (amount != null && amount < 1) throw new InvalidRequestException('the amount must be at least 1')
}

function requireKey(id: number | null | undefined, what: string): number {
    if (id == null) throw new InvalidRequestException(`${what} without the key (id)`)
    return id
}

/** The projection of a fetch: the criteria's, with the key always in it. */
function projectionFrom<B extends { id?: number }>(projection: B | undefined, fallback: () => B): B {
    return projection ? { ...projection, id: projection.id ?? PV.i64 } : fallback()
}

/** A memory store: tables, queries and repositories, with an optional journal. */
export function createMemoryStore(onCommit?: (changes: readonly MemoryChange[]) => void | Promise<void>) {
    const tx = new MemoryTransactionService({ onCommit })
    const users = tx.table<UserRow>('user', (r) => r.id).unique('login', (r) => r.userNameKey)
    const products = tx.table<ProductRow>('product', (r) => r.id)
    const purchases = tx.table<PurchaseRow>('purchase', (r) => r.id)
    const items = tx.table<PurchaseItemRow>('purchase_item', (r) => r.id)
    const itemsByPurchase = items.index((r) => r.purchaseId)

    // :: Queries

    const USER = new MemoryQueryBuilder<User, UserRow>()
        .setTable(users)
        .setOrdering((c): SortKey<UserRow>[] => {
            switch (c instanceof UserCriteria ? c.orderBy : undefined) {
                case 'NEWEST_FIRST':
                    return [desc((r) => r.id)]
                case 'NAME_A_TO_Z':
                    return [asc((r) => r.name), asc((r) => r.id)]
                case 'LOGIN_A_TO_Z':
                    return [asc((r) => r.userName), asc((r) => r.id)]
                default:
                    return [asc((r) => r.id)]
            }
        })
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'userName',
            (b) => b.userName,
            (b, v) => (b.userName = v),
            (r) => r.userName
        )
        .addStr(
            'password',
            (b) => b.password,
            (b, v) => (b.password = v),
            (r) => r.password
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (r) => r.name
        )
        .addStr(
            'roles',
            (b) => b.roles,
            (b, v) => (b.roles = v),
            (r) => r.roles
        )
        .addKeyCriterion('userId', (r) => r.id)
        .addCriterion('userName', (r) => r.userName)
        .addCriterion('name', (r) => r.name)
        .addCriterion('roles', (r) => r.roles)
        .build()

    const PRODUCT = new MemoryQueryBuilder<Product, ProductRow>()
        .setTable(products)
        .setOrdering((c): SortKey<ProductRow>[] => {
            switch (c instanceof ProductCriteria ? c.orderBy : undefined) {
                case 'NEWEST_FIRST':
                    return [desc((r) => r.id)]
                case 'NAME_A_TO_Z':
                    return [asc((r) => r.name), asc((r) => r.id)]
                case 'CHEAPEST_FIRST':
                    return [asc((r) => r.price), asc((r) => r.id)]
                case 'MOST_EXPENSIVE_FIRST':
                    return [desc((r) => r.price), asc((r) => r.id)]
                default:
                    return [asc((r) => r.id)]
            }
        })
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addStr(
            'name',
            (b) => b.name,
            (b, v) => (b.name = v),
            (r) => r.name
        )
        .addF64(
            'price',
            (b) => b.price,
            (b, v) => (b.price = v),
            (r) => r.price
        )
        .addStr(
            'description',
            (b) => b.description,
            (b, v) => (b.description = v),
            (r) => r.description
        )
        .addBin(
            'image',
            (b) => b.image,
            (b, v) => (b.image = v),
            (r) => r.image
        )
        .addJson(
            'details',
            (b) => b.details,
            (b, v) => (b.details = v),
            (r) => r.details
        )
        .addKeyCriterion('productId', (r) => r.id)
        .addCriterion('name', (r) => r.name)
        .addCriterion('price', (r) => r.price)
        .addCriterion('description', (r) => r.description)
        .lazy((qb) =>
            qb.addBeanField(
                'replacement',
                (b) => b.replacement,
                (b, v) => (b.replacement = v),
                PRODUCT,
                { parent: (r) => r.replacementId, child: (r) => r.id },
                (key) => key.addI64('id', (r) => r.replacementId)
            )
        )
        .build()

    // Purchases and items refer to each other: the relations are registered lazily, on first use.
    const ITEM = new MemoryQueryBuilder<PurchaseItem, PurchaseItemRow>()
        .setTable(items)
        .setOrdering((c): SortKey<PurchaseItemRow>[] => {
            switch (c instanceof PurchaseItemCriteria ? c.orderBy : undefined) {
                case 'NEWEST_FIRST':
                    return [desc((r) => r.id)]
                case 'MOST_EXPENSIVE_FIRST':
                    return [desc((r) => r.price), asc((r) => r.id)]
                case 'LARGEST_QUANTITY_FIRST':
                    return [desc((r) => r.amount), asc((r) => r.id)]
                default:
                    return [asc((r) => r.id)]
            }
        })
        .setProjectionCheck((projection) => {
            const items = projection.purchase?.items
            if (items != null && items.length > 0) {
                throw new InvalidRequestException("An item's purchase does not bring the purchase's items")
            }
        })
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addI32(
            'amount',
            (b) => b.amount,
            (b, v) => (b.amount = v),
            (r) => r.amount
        )
        .addF64(
            'price',
            (b) => b.price,
            (b, v) => (b.price = v),
            (r) => r.price
        )
        .addKeyCriterion('purchaseItemId', (r) => r.id)
        .addCriterion('purchaseId', (r) => r.purchaseId)
        .addCriterion('productId', (r) => r.productId)
        .addCriterion('amount', (r) => r.amount)
        .addCriterion('price', (r) => r.price)
        .addCriterionCondition('userId', (criterion: Criterion<unknown, unknown>) =>
            MemoryCriterionTranslator.translate(
                (r: PurchaseItemRow) => (r.purchaseId == null ? null : purchases.get(r.purchaseId)?.userId),
                criterion
            )
        )
        .lazy((qb) =>
            qb
                .addBeanField(
                    'purchase',
                    (b) => b.purchase,
                    (b, v) => (b.purchase = v),
                    PURCHASE,
                    { parent: (r) => r.purchaseId, child: (r) => r.id },
                    (key) => key.addI64('id', (r) => r.purchaseId)
                )
                .addBeanField(
                    'product',
                    (b) => b.product,
                    (b, v) => (b.product = v),
                    PRODUCT,
                    { parent: (r) => r.productId, child: (r) => r.id },
                    (key) => key.addI64('id', (r) => r.productId)
                )
        )
        .build()

    const PURCHASE = new MemoryQueryBuilder<Purchase, PurchaseRow>()
        .setTable(purchases)
        .setOrdering((c): SortKey<PurchaseRow>[] => {
            switch (c instanceof PurchaseCriteria ? c.orderBy : undefined) {
                case 'NEWEST_FIRST':
                    return [desc((r) => r.id)]
                case 'MOST_RECENT_PURCHASE_FIRST':
                    return [desc((r) => r.buyDate), desc((r) => r.id)]
                case 'EARLIEST_PURCHASE_FIRST':
                    return [asc((r) => r.buyDate), asc((r) => r.id)]
                default:
                    return [asc((r) => r.id)]
            }
        })
        .setProjectionCheck((projection) => {
            if (projection.items == null) return
            RowCap.requireLimit(projection.items, 'items', PurchaseRepository.MAX_ITEMS)
            for (const item of projection.items) {
                if (item?.purchase?.items != null && item.purchase.items.length > 0) {
                    throw new InvalidRequestException('The items of a purchase do not bring its items again')
                }
            }
        })
        .addI64(
            'id',
            (b) => b.id,
            (b, v) => (b.id = v),
            (r) => r.id
        )
        .addLdt(
            'buyDate',
            (b) => b.buyDate,
            (b, v) => (b.buyDate = v),
            (r) => r.buyDate
        )
        .addKeyCriterion('purchaseId', (r) => r.id)
        .addCriterion('userId', (r) => r.userId)
        .addCriterion('buyDate', (r) => r.buyDate)
        .addCriterionCondition('productId', (criterion) => {
            const onProduct = MemoryCriterionTranslator.translate((r: PurchaseItemRow) => r.productId, criterion)
            return onProduct && ((row) => itemsByPurchase.get(row.id).some(onProduct))
        })
        .lazy((qb) =>
            qb
                .addBeanField(
                    'user',
                    (b) => b.user,
                    (b, v) => (b.user = v),
                    USER,
                    { parent: (r) => r.userId, child: (r) => r.id },
                    (key) => key.addI64('id', (r) => r.userId)
                )
                .addBeanListField(
                    'items',
                    (b) => b.items,
                    (b, v) => (b.items = v),
                    ITEM,
                    {
                        parent: (r) => r.id,
                        child: (r) => r.purchaseId
                    }
                )
                .addValueListField(
                    'productIds',
                    (b) => b.productIds,
                    (b, v) => (b.productIds = v),
                    {
                        table: items,
                        value: (r) => r.productId,
                        kind: 'i64',
                        where: { parent: (r) => r.id, child: (r) => r.purchaseId },
                        orderBy: (r) => r.id
                    }
                )
        )
        .build()

    const totalsByProduct = (criteria: PurchaseItemCriteria) =>
        ITEM.aggregate({
            groupBy: { productId: (r) => r.productId },
            measures: {
                items: Measure.count(),
                amount: Measure.sum('amount'),
                total: Measure.sum((r) => (r.price == null || r.amount == null ? null : r.price * r.amount), {
                    scale: 2
                }),
                minPrice: Measure.min('price'),
                maxPrice: Measure.max('price')
            },
            where: criteria
        })
    const grandTotal = (criteria: PurchaseItemCriteria) =>
        ITEM.aggregate({ measures: { items: Measure.count(), amount: Measure.sum('amount') }, where: criteria })[0]

    // :: Repositories

    class MemoryUserRepository extends UserRepository {
        async count(criteria: UserCriteria) {
            return USER.count(criteria, { projection: criteria?.projection })
        }
        async fetch(criteria: UserCriteria, offset = 0, limit = 0) {
            return USER.fetch(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                offset,
                limit
            )
        }
        async insert(user: User) {
            user.id ??= users.nextId()
            users.insert({
                id: user.id,
                userName: user.userName ?? null,
                userNameKey: loginKey(user.userName),
                password: user.password ?? null,
                name: user.name ?? null,
                roles: user.roles ?? null
            })
            return true
        }
        async update(newBean: User, oldBean?: User | null, projection?: User | null) {
            const id = requireKey(newBean?.id, 'update of User')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const set: Partial<UserRow> = {}
            if (changed(newBean, oldBean, projection, (u) => u.userName)) {
                set.userName = newBean.userName ?? null
                set.userNameKey = loginKey(newBean.userName)
            }
            if (newBean.password != null && changed(newBean, oldBean, projection, (u) => u.password)) {
                set.password = newBean.password
            }
            if (changed(newBean, oldBean, projection, (u) => u.name)) set.name = newBean.name ?? null
            if (changed(newBean, oldBean, projection, (u) => u.roles)) set.roles = newBean.roles ?? null
            return Object.keys(set).length > 0 && users.patch(id, set)
        }
        async delete(criteria: UserCriteria) {
            if (criteria == null || !criteria.userId().isSet()) {
                throw new InvalidRequestException('delete of User without the key (id)')
            }
            let n = 0
            for (const row of USER.rows(criteria)) if (users.delete(row.id)) n++
            return n
        }
    }

    class MemoryProductRepository extends ProductRepository {
        async count(criteria: ProductCriteria) {
            return PRODUCT.count(criteria, { projection: criteria?.projection })
        }
        async fetch(criteria: ProductCriteria, offset = 0, limit = 0) {
            const projection = projectionFrom(criteria?.projection, () => this.newProjection())
            return PRODUCT.fetch(criteria, projection, offset, limit)
        }
        async insert(product: Product) {
            // NUMERIC(20, 2), as the SQL schema: the price as the column records it, also on the bean
            const price = roundDecimal(finite(product.price), 2)
            product.id ??= products.nextId()
            products.insert({
                id: product.id,
                name: product.name ?? null,
                price,
                description: product.description ?? null,
                image: product.image != null && product.image.length > 0 ? product.image : null,
                details: jsonCopy(product.details ?? null),
                replacementId: product.replacement?.id ?? null
            })
            product.price = price ?? undefined
            return true
        }
        async update(newBean: Product, oldBean?: Product | null, projection?: Product | null) {
            const id = requireKey(newBean?.id, 'update of Product')
            if (projection == null) {
                projection = { ...this.newProjection(), image: PV.bin, details: {}, replacement: { id: PV.i64 } }
                oldBean ??= {}
            }
            const set: Partial<ProductRow> = {}
            if (changed(newBean, oldBean, projection, (p) => p.name)) set.name = newBean.name ?? null
            if (changed(newBean, oldBean, projection, (p) => p.price))
                set.price = roundDecimal(finite(newBean.price), 2)
            if (changed(newBean, oldBean, projection, (p) => p.description)) {
                set.description = newBean.description ?? null
            }
            if (changed(newBean, oldBean, projection, (p) => p.image)) {
                set.image = newBean.image != null && newBean.image.length > 0 ? newBean.image : null
            }
            if (changed(newBean, oldBean, projection, (p) => p.details)) set.details = jsonCopy(newBean.details ?? null)
            if (changed(newBean, oldBean, projection, (p) => p.replacement?.id)) {
                set.replacementId = newBean.replacement?.id ?? null
            }
            return Object.keys(set).length > 0 && products.patch(id, set)
        }
        async delete(criteria: ProductCriteria) {
            if (criteria == null || !criteria.productId().isSet()) {
                throw new InvalidRequestException('delete of Product without the key (id)')
            }
            let n = 0
            for (const row of PRODUCT.rows(criteria)) if (products.delete(row.id)) n++
            return n
        }
        async fetchImage(productId: number) {
            requireKey(productId, 'image of a product')
            const row = products.get(productId)
            if (row == null) throw new NotFoundException(`Product not found: ${productId}`)
            return row.image == null ? null : row.image.slice()
        }
        async updateImage(productId: number, image: Uint8Array | null) {
            requireKey(productId, 'image of a product')
            return products.patch(productId, { image: image != null && image.length > 0 ? image : null })
        }
    }

    const productPrice = (productId: number | null | undefined) =>
        productId == null ? null : (products.get(productId)?.price ?? null)

    function insertItem(item: PurchaseItem): boolean {
        finite(item.price) // not used, but a price no column holds is refused
        requireAtLeastOne(item.amount)
        item.id ??= items.nextId()
        const price = productPrice(item.product?.id)
        items.insert({
            id: item.id,
            purchaseId: item.purchase?.id ?? null,
            productId: item.product?.id ?? null,
            amount: item.amount ?? null,
            price
        })
        item.price = price ?? undefined
        return true
    }

    class MemoryPurchaseItemRepository extends PurchaseItemRepository {
        async count(criteria: PurchaseItemCriteria) {
            return ITEM.count(criteria, { projection: criteria?.projection })
        }
        async fetch(criteria: PurchaseItemCriteria, offset = 0, limit = 0) {
            const projection = projectionFrom(criteria?.projection, () => this.newProjection())
            return ITEM.fetch(criteria, projection, offset, limit)
        }
        async insert(item: PurchaseItem) {
            return insertItem(item)
        }
        async totalsByProduct(criteria: PurchaseItemCriteria) {
            return totalsByProduct(criteria) as ProductTotals[]
        }
        async grandTotal(criteria: PurchaseItemCriteria) {
            return grandTotal(criteria) as ItemsTotal
        }
        async update(newBean: PurchaseItem, oldBean?: PurchaseItem | null, projection?: PurchaseItem | null) {
            const id = requireKey(newBean?.id, 'update of PurchaseItem')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const set: Partial<PurchaseItemRow> = {}
            if (changed(newBean, oldBean, projection, (i) => i.purchase?.id)) {
                set.purchaseId = newBean.purchase?.id ?? null
            }
            const productChanged = changed(newBean, oldBean, projection, (i) => i.product?.id)
            if (productChanged) set.productId = newBean.product?.id ?? null
            if (changed(newBean, oldBean, projection, (i) => i.amount)) {
                requireAtLeastOne(newBean.amount)
                set.amount = newBean.amount ?? null
            }
            if (productChanged || changed(newBean, oldBean, projection, (i) => i.price)) {
                finite(newBean.price)
                set.price = productPrice(productChanged ? newBean.product?.id : items.get(id)?.productId)
            }
            return Object.keys(set).length > 0 && items.patch(id, set)
        }
        async delete(criteria: PurchaseItemCriteria) {
            if (criteria == null || (!criteria.criterions().some((c) => c.isSet()) && criteria.anyOf().length === 0)) {
                throw new InvalidRequestException('delete of PurchaseItem without any criterion')
            }
            let n = 0
            for (const row of ITEM.rows(criteria)) if (items.delete(row.id)) n++
            return n
        }
    }

    class MemoryPurchaseRepository extends PurchaseRepository {
        async count(criteria: PurchaseCriteria) {
            return PURCHASE.count(criteria, { projection: criteria?.projection })
        }
        async fetch(criteria: PurchaseCriteria, offset = 0, limit = 0) {
            const projection = projectionFrom(criteria?.projection, () => this.newProjection())
            return PURCHASE.fetch(criteria, projection, offset, limit)
        }
        async insert(purchase: Purchase) {
            purchase.id ??= purchases.nextId()
            purchase.buyDate ??= new Date()
            purchases.insert({ id: purchase.id, userId: purchase.user?.id ?? null, buyDate: purchase.buyDate })
            for (const item of purchase.items ?? []) {
                item.purchase = purchase
                insertItem(item)
            }
            return true
        }
        async replaceItems(purchaseId: number, wanted: readonly PurchaseItem[]) {
            requireKey(purchaseId, 'items of a purchase')
            for (const item of wanted) {
                finite(item.price)
                requireAtLeastOne(item.amount)
            }
            const current = items.filter((r) => r.purchaseId === purchaseId).sort((a, b) => a.id - b.id)
            return diffChildren({
                table: items,
                oldRows: current,
                newItems: wanted,
                write: (item, _i, old): PurchaseItemRow => ({
                    id: old?.id ?? items.nextId(),
                    purchaseId,
                    productId: item.product?.id ?? null,
                    amount: item.amount ?? null,
                    price: productPrice(item.product?.id)
                })
            })
        }
        async update(newBean: Purchase, oldBean?: Purchase | null, projection?: Purchase | null) {
            const id = requireKey(newBean?.id, 'update of Purchase')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const set: Partial<PurchaseRow> = {}
            if (changed(newBean, oldBean, projection, (p) => p.user?.id)) set.userId = newBean.user?.id ?? null
            if (changed(newBean, oldBean, projection, (p) => p.buyDate)) set.buyDate = newBean.buyDate ?? null
            return Object.keys(set).length > 0 && purchases.patch(id, set)
        }
        async delete(criteria: PurchaseCriteria) {
            if (criteria == null || (!criteria.criterions().some((c) => c.isSet()) && criteria.anyOf().length === 0)) {
                throw new InvalidRequestException('delete of Purchase without any criterion')
            }
            let n = 0
            for (const row of PURCHASE.rows(criteria)) {
                items.deleteWhere((item) => item.purchaseId === row.id)
                if (purchases.delete(row.id)) n++
            }
            return n
        }
    }

    const store: Store = {
        users: new MemoryUserRepository(),
        products: new MemoryProductRepository(),
        purchases: new MemoryPurchaseRepository(),
        purchaseItems: new MemoryPurchaseItemRepository(),
        transactions: tx
    }
    return { store, tx, tables: { users, products, purchases, items }, queries: { USER, PRODUCT, PURCHASE, ITEM } }
}
