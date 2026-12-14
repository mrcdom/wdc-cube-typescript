/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import {
    AbstractRepository,
    ComparableCriterion,
    Criterion,
    ProjectionValues,
    TextCriterion
} from 'wdc-persistence-domain'
import type {
    AggregateRow,
    AggregateSpec,
    AggregatingRepository,
    Criteria,
    TransactionService
} from 'wdc-persistence-domain'

// The store example of the Java framework (`br.com.wdc.store.domain`), as the conformance suite uses it: four
// entities, their criteria and their repositories. The rules each repository must keep are on its abstract class.

const PV = ProjectionValues.INSTANCE

type AnyCriterion = Criterion<unknown, unknown>

// :: User

/** A user of the store. */
export interface User {
    id?: number
    userName?: string
    password?: string
    name?: string
    roles?: string
}

export const UserOrderBy = {
    OLDEST_FIRST: 'OLDEST_FIRST',
    NEWEST_FIRST: 'NEWEST_FIRST',
    NAME_A_TO_Z: 'NAME_A_TO_Z',
    LOGIN_A_TO_Z: 'LOGIN_A_TO_Z'
} as const
export type UserOrderBy = (typeof UserOrderBy)[keyof typeof UserOrderBy]

export class UserCriteria implements Criteria {
    projection?: User
    orderBy?: UserOrderBy
    #anyOf: UserCriteria[] = []
    readonly #userId: ComparableCriterion<UserCriteria, number>
    readonly #userName: TextCriterion<UserCriteria>
    readonly #name: TextCriterion<UserCriteria>
    readonly #roles: TextCriterion<UserCriteria>

    constructor() {
        this.#userId = new ComparableCriterion(this, 'userId')
        this.#userName = new TextCriterion(this, 'userName')
        this.#name = new TextCriterion(this, 'name')
        this.#roles = new TextCriterion(this, 'roles')
    }

    userId() {
        return this.#userId
    }
    userName() {
        return this.#userName
    }
    name() {
        return this.#name
    }
    roles() {
        return this.#roles
    }
    withUserId(value: number | null | undefined): this {
        this.#userId.eq(value)
        return this
    }
    withProjection(projection: User | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: UserOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: UserCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [this.#userId, this.#userName, this.#name, this.#roles] as AnyCriterion[]
    }
    anyOf(): readonly UserCriteria[] {
        return this.#anyOf
    }
}

/**
 * Users.
 *
 * - `insert` assigns the id when absent; the login (`userName`) is unique, compared trimmed and in lower case: a
 *   second one throws `ConstraintViolationException`.
 * - `delete` requires the `userId` criterion (`InvalidRequestException` otherwise).
 */
export abstract class UserRepository extends AbstractRepository<User, UserCriteria, number> {
    newProjection(): User {
        return { id: PV.i64, userName: PV.str, password: PV.str, name: PV.str, roles: PV.str }
    }
    async fetchById(id: number, projection?: User | null): Promise<User | null> {
        const found = await this.fetch(
            new UserCriteria().withUserId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
}

// :: Product

/** Free details of a product, kept as a JSON document (`jsonb`). */
export interface ProductDetails {
    origin?: string
    grades?: number[]
    roast?: { level?: number; notes?: string | null }
}

/**
 * A product. `price` is a decimal with two places. Not in the default projection: `image`, `details` (a JSON
 * document) and `replacement` (the product that replaces it: a loose reference — nullable, no foreign key, so it may
 * point to a product that was deleted).
 */
export interface Product {
    id?: number
    name?: string
    price?: number
    description?: string
    image?: Uint8Array
    details?: ProductDetails
    replacement?: Product
}

export const ProductOrderBy = {
    OLDEST_FIRST: 'OLDEST_FIRST',
    NEWEST_FIRST: 'NEWEST_FIRST',
    NAME_A_TO_Z: 'NAME_A_TO_Z',
    CHEAPEST_FIRST: 'CHEAPEST_FIRST',
    MOST_EXPENSIVE_FIRST: 'MOST_EXPENSIVE_FIRST',
    /** By description, the product without one last. */
    DESCRIPTION_A_TO_Z: 'DESCRIPTION_A_TO_Z',
    /** By description backwards, the product without one first. */
    DESCRIPTION_Z_TO_A: 'DESCRIPTION_Z_TO_A'
} as const
export type ProductOrderBy = (typeof ProductOrderBy)[keyof typeof ProductOrderBy]

export class ProductCriteria implements Criteria {
    projection?: Product
    orderBy?: ProductOrderBy
    #anyOf: ProductCriteria[] = []
    readonly #productId: ComparableCriterion<ProductCriteria, number>
    readonly #name: TextCriterion<ProductCriteria>
    readonly #price: ComparableCriterion<ProductCriteria, number>
    readonly #description: TextCriterion<ProductCriteria>

    constructor() {
        this.#productId = new ComparableCriterion(this, 'productId')
        this.#name = new TextCriterion(this, 'name')
        this.#price = new ComparableCriterion(this, 'price')
        this.#description = new TextCriterion(this, 'description')
    }

    productId() {
        return this.#productId
    }
    name() {
        return this.#name
    }
    price() {
        return this.#price
    }
    description() {
        return this.#description
    }
    withProductId(value: number | null | undefined): this {
        this.#productId.eq(value)
        return this
    }
    withProjection(projection: Product | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: ProductOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: ProductCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [this.#productId, this.#name, this.#price, this.#description] as AnyCriterion[]
    }
    anyOf(): readonly ProductCriteria[] {
        return this.#anyOf
    }
}

/**
 * Products.
 *
 * - `insert` assigns the id when absent; a price that is not finite throws `InvalidRequestException`. It writes the
 *   `details` (as `jsonb`) and the key of the `replacement`.
 * - `update` without a projection writes the fields with a value, the image included.
 * - `delete` requires the `productId` criterion.
 * - `fetchImage` throws `NotFoundException` for an unknown product; `updateImage` returns whether a row changed.
 * - `fetchAfter` carries the values of the last row (keyset): a row written before the cursor moves no row after it.
 */
export abstract class ProductRepository
    extends AbstractRepository<Product, ProductCriteria, number>
    implements AggregatingRepository<ProductCriteria>
{
    /** The products the criteria select, aggregated (the catalog's checks of `aggregate`). */
    abstract aggregate<G extends string = never, M extends string = never>(
        criteria: ProductCriteria,
        spec: AggregateSpec<G, M, ProductCriteria>
    ): Promise<AggregateRow<G | M>[]>

    newProjection(): Product {
        return { id: PV.i64, name: PV.str, price: PV.f64, description: PV.str }
    }
    async fetchById(id: number, projection?: Product | null): Promise<Product | null> {
        const found = await this.fetch(
            new ProductCriteria().withProductId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
    abstract fetchImage(productId: number): Promise<Uint8Array | null>
    abstract updateImage(productId: number, image: Uint8Array | null): Promise<boolean>
}

// :: Purchase

/** A purchase: when, by whom, and its items. `productIds` (read only): its items' products, in item order. */
export interface Purchase {
    id?: number
    buyDate?: Date
    user?: User
    items?: PurchaseItem[]
    productIds?: number[]
}

export const PurchaseOrderBy = {
    OLDEST_FIRST: 'OLDEST_FIRST',
    NEWEST_FIRST: 'NEWEST_FIRST',
    MOST_RECENT_PURCHASE_FIRST: 'MOST_RECENT_PURCHASE_FIRST',
    EARLIEST_PURCHASE_FIRST: 'EARLIEST_PURCHASE_FIRST'
} as const
export type PurchaseOrderBy = (typeof PurchaseOrderBy)[keyof typeof PurchaseOrderBy]

export class PurchaseCriteria implements Criteria {
    projection?: Purchase
    orderBy?: PurchaseOrderBy
    #anyOf: PurchaseCriteria[] = []
    readonly #purchaseId: ComparableCriterion<PurchaseCriteria, number>
    readonly #userId: ComparableCriterion<PurchaseCriteria, number>
    readonly #buyDate: ComparableCriterion<PurchaseCriteria, Date>
    readonly #productId: ComparableCriterion<PurchaseCriteria, number>

    constructor() {
        this.#purchaseId = new ComparableCriterion(this, 'purchaseId')
        this.#userId = new ComparableCriterion(this, 'userId')
        this.#buyDate = new ComparableCriterion(this, 'buyDate')
        this.#productId = new ComparableCriterion(this, 'productId')
    }

    purchaseId() {
        return this.#purchaseId
    }
    userId() {
        return this.#userId
    }
    buyDate() {
        return this.#buyDate
    }
    /** The purchases holding an item of the product — not a column of the purchase. */
    productId() {
        return this.#productId
    }
    withPurchaseId(value: number | null | undefined): this {
        this.#purchaseId.eq(value)
        return this
    }
    withUserId(value: number | null | undefined): this {
        this.#userId.eq(value)
        return this
    }
    withProjection(projection: Purchase | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: PurchaseOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: PurchaseCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [this.#purchaseId, this.#userId, this.#buyDate, this.#productId] as AnyCriterion[]
    }
    anyOf(): readonly PurchaseCriteria[] {
        return this.#anyOf
    }
}

/** What {@link PurchaseRepository.replaceItems} wrote. */
export interface ItemsDiff {
    inserted: number
    updated: number
    deleted: number
}

/**
 * Purchases.
 *
 * - `insert` assigns the id when absent, dates the purchase now when `buyDate` is absent, and inserts the `items` it
 *   carries (each one as `PurchaseItemRepository.insert` does).
 * - `productIds` in a projection (`[PV.i64]`) lists the product of each item, in the items' key order (`[]` without
 *   items).
 * - `replaceItems` makes the purchase's items be `items`, by position (the stored items in key order): a position
 *   whose product or amount changed is updated in place (same key; the price recomputed from the product), the new
 *   positions are inserted, the missing ones deleted.
 * - A projection with `items` must give them a limit of at most {@link PurchaseRepository.MAX_ITEMS}, and an item's
 *   `purchase` there may not ask for the purchase's items again (`InvalidRequestException`).
 * - `delete` requires some criterion, and deletes the items of the purchases it deletes.
 */
export abstract class PurchaseRepository extends AbstractRepository<Purchase, PurchaseCriteria, number> {
    static readonly MAX_ITEMS = 1000

    newProjection(): Purchase {
        return { id: PV.i64, buyDate: PV.offsetDateTime, user: { id: PV.i64 } }
    }
    async fetchById(id: number, projection?: Purchase | null): Promise<Purchase | null> {
        const found = await this.fetch(
            new PurchaseCriteria().withPurchaseId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
    abstract replaceItems(purchaseId: number, items: readonly PurchaseItem[]): Promise<ItemsDiff>
}

// :: Purchase item

/** An item of a purchase. */
export interface PurchaseItem {
    id?: number
    amount?: number
    price?: number
    purchase?: Purchase
    product?: Product
}

export const PurchaseItemOrderBy = {
    OLDEST_FIRST: 'OLDEST_FIRST',
    NEWEST_FIRST: 'NEWEST_FIRST',
    MOST_EXPENSIVE_FIRST: 'MOST_EXPENSIVE_FIRST',
    LARGEST_QUANTITY_FIRST: 'LARGEST_QUANTITY_FIRST'
} as const
export type PurchaseItemOrderBy = (typeof PurchaseItemOrderBy)[keyof typeof PurchaseItemOrderBy]

export class PurchaseItemCriteria implements Criteria {
    projection?: PurchaseItem
    orderBy?: PurchaseItemOrderBy
    #anyOf: PurchaseItemCriteria[] = []
    readonly #purchaseItemId: ComparableCriterion<PurchaseItemCriteria, number>
    readonly #purchaseId: ComparableCriterion<PurchaseItemCriteria, number>
    readonly #productId: ComparableCriterion<PurchaseItemCriteria, number>
    readonly #amount: ComparableCriterion<PurchaseItemCriteria, number>
    readonly #price: ComparableCriterion<PurchaseItemCriteria, number>
    readonly #userId: ComparableCriterion<PurchaseItemCriteria, number>

    constructor() {
        this.#purchaseItemId = new ComparableCriterion(this, 'purchaseItemId')
        this.#purchaseId = new ComparableCriterion(this, 'purchaseId')
        this.#productId = new ComparableCriterion(this, 'productId')
        this.#amount = new ComparableCriterion(this, 'amount')
        this.#price = new ComparableCriterion(this, 'price')
        this.#userId = new ComparableCriterion(this, 'userId')
    }

    purchaseItemId() {
        return this.#purchaseItemId
    }
    purchaseId() {
        return this.#purchaseId
    }
    productId() {
        return this.#productId
    }
    amount() {
        return this.#amount
    }
    price() {
        return this.#price
    }
    /** The items of the purchases of the user — not a column of the item. */
    userId() {
        return this.#userId
    }
    withPurchaseItemId(value: number | null | undefined): this {
        this.#purchaseItemId.eq(value)
        return this
    }
    withPurchaseId(value: number | null | undefined): this {
        this.#purchaseId.eq(value)
        return this
    }
    withProjection(projection: PurchaseItem | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: PurchaseItemOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: PurchaseItemCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [
            this.#purchaseItemId,
            this.#purchaseId,
            this.#productId,
            this.#amount,
            this.#price,
            this.#userId
        ] as AnyCriterion[]
    }
    anyOf(): readonly PurchaseItemCriteria[] {
        return this.#anyOf
    }
}

/** The totals of the items of one product (see {@link PurchaseItemRepository.totalsByProduct}). */
export interface ProductTotals {
    productId: number
    /** Number of items. */
    items: number
    /** Sum of the amounts. */
    amount: number
    /** Sum of price × amount, as `NUMERIC(20, 2)`. */
    total: number
    minPrice: number
    maxPrice: number
}

/** The totals of all the items (see {@link PurchaseItemRepository.grandTotal}). */
export interface ItemsTotal {
    items: number
    /** `null` when there is no item. */
    amount: number | null
}

/**
 * Purchase items.
 *
 * - `insert` assigns the id when absent. **The price is the product's**, read when the row is written (none without a
 *   product); the price the item carries is not used, and the recorded one is put on the bean. An `amount` below 1
 *   throws `InvalidRequestException`.
 * - `update` that touches the product or the price recomputes the price from the row's product.
 * - An item's `purchase` in a projection may not ask for the purchase's items (`InvalidRequestException`).
 * - The `product` of a projection may carry a `ProductCriteria` (`ProjectionValues.filtered`): only the items whose
 *   product matches it are fetched.
 * - `delete` requires some criterion.
 * - `totalsByProduct` aggregates the items of the criteria by product, ordered by the product's key; `grandTotal`
 *   over all of them (one result, also when no item matches).
 * - `aggregate` takes the domain's `AggregateSpec` over the item's fields (`amount`, `price`).
 */
export abstract class PurchaseItemRepository
    extends AbstractRepository<PurchaseItem, PurchaseItemCriteria, number>
    implements AggregatingRepository<PurchaseItemCriteria>
{
    newProjection(): PurchaseItem {
        return { id: PV.i64, amount: PV.i32, price: PV.f64, purchase: { id: PV.i64 }, product: { id: PV.i64 } }
    }
    async fetchById(id: number, projection?: PurchaseItem | null): Promise<PurchaseItem | null> {
        const found = await this.fetch(
            new PurchaseItemCriteria().withPurchaseItemId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
    abstract totalsByProduct(criteria: PurchaseItemCriteria): Promise<ProductTotals[]>
    abstract grandTotal(criteria: PurchaseItemCriteria): Promise<ItemsTotal>
    abstract aggregate<G extends string = never, M extends string = never>(
        criteria: PurchaseItemCriteria,
        spec: AggregateSpec<G, M>
    ): Promise<AggregateRow<G | M>[]>
}

// :: The store

/** What the conformance suite runs against: the four repositories over one database, and its transactions. */
export interface Store {
    readonly users: UserRepository
    readonly products: ProductRepository
    readonly purchases: PurchaseRepository
    readonly purchaseItems: PurchaseItemRepository
    readonly transactions: TransactionService
}
