/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { ComparableCriterion, TextCriterion, type Criteria, type Criterion } from 'wdc-persistence-domain'

// The store example's domain (br.com.wdc.store.domain): entities and criteria. A projection is a bean whose set
// fields mark what to fetch.

export class User {
    id?: number
    userName?: string
    password?: string
    name?: string
    roles?: string
}

export class Product {
    id?: number
    name?: string
    price?: number
    description?: string
    image?: Uint8Array | null
}

export class Purchase {
    id?: number
    buyDate?: Date
    user?: User
    items?: PurchaseItem[]
}

export class PurchaseItem {
    id?: number
    amount?: number
    price?: number
    purchase?: Purchase
    product?: Product
}

type AnyCriterion = Criterion<unknown, unknown>

// :: Criteria

export type UserOrderBy = 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'NAME_A_TO_Z' | 'LOGIN_A_TO_Z'

export class UserCriteria implements Criteria {
    projection?: User
    orderBy?: UserOrderBy
    #anyOf: UserCriteria[] = []

    readonly #userId = new ComparableCriterion<UserCriteria, number>(this, 'userId')
    readonly #userName = new TextCriterion<UserCriteria>(this, 'userName')
    readonly #name = new TextCriterion<UserCriteria>(this, 'name')
    readonly #roles = new TextCriterion<UserCriteria>(this, 'roles')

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
    hasUserId(): boolean {
        return this.#userId.isSet()
    }
    withUserId(value: number | null | undefined): this {
        if (value != null) this.#userId.eq(value)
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

export type ProductOrderBy = 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'NAME_A_TO_Z' | 'CHEAPEST_FIRST' | 'MOST_EXPENSIVE_FIRST'

export class ProductCriteria implements Criteria {
    projection?: Product
    orderBy?: ProductOrderBy
    #anyOf: ProductCriteria[] = []

    readonly #productId = new ComparableCriterion<ProductCriteria, number>(this, 'productId')
    readonly #name = new TextCriterion<ProductCriteria>(this, 'name')
    readonly #price = new ComparableCriterion<ProductCriteria, number>(this, 'price')
    readonly #description = new TextCriterion<ProductCriteria>(this, 'description')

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
    hasProductId(): boolean {
        return this.#productId.isSet()
    }
    withProductId(value: number | null | undefined): this {
        if (value != null) this.#productId.eq(value)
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

export type PurchaseOrderBy = 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'MOST_RECENT_PURCHASE_FIRST' | 'EARLIEST_PURCHASE_FIRST'

export class PurchaseCriteria implements Criteria {
    projection?: Purchase
    orderBy?: PurchaseOrderBy
    #anyOf: PurchaseCriteria[] = []

    readonly #purchaseId = new ComparableCriterion<PurchaseCriteria, number>(this, 'purchaseId')
    readonly #userId = new ComparableCriterion<PurchaseCriteria, number>(this, 'userId')
    readonly #buyDate = new ComparableCriterion<PurchaseCriteria, Date>(this, 'buyDate')
    readonly #productId = new ComparableCriterion<PurchaseCriteria, number>(this, 'productId')

    purchaseId() {
        return this.#purchaseId
    }
    userId() {
        return this.#userId
    }
    buyDate() {
        return this.#buyDate
    }
    productId() {
        return this.#productId
    }
    hasPurchaseId(): boolean {
        return this.#purchaseId.isSet()
    }
    hasUserId(): boolean {
        return this.#userId.isSet()
    }
    hasBuyDate(): boolean {
        return this.#buyDate.isSet()
    }
    hasProductId(): boolean {
        return this.#productId.isSet()
    }
    hasAnyOf(): boolean {
        return this.#anyOf.length > 0
    }
    withPurchaseId(value: number | null | undefined): this {
        if (value != null) this.#purchaseId.eq(value)
        return this
    }
    withUserId(value: number | null | undefined): this {
        if (value != null) this.#userId.eq(value)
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

export type PurchaseItemOrderBy = 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'MOST_EXPENSIVE_FIRST' | 'LARGEST_QUANTITY_FIRST'

export class PurchaseItemCriteria implements Criteria {
    projection?: PurchaseItem
    orderBy?: PurchaseItemOrderBy
    #anyOf: PurchaseItemCriteria[] = []

    readonly #purchaseItemId = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'purchaseItemId')
    readonly #purchaseId = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'purchaseId')
    readonly #productId = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'productId')
    readonly #amount = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'amount')
    readonly #price = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'price')
    readonly #userId = new ComparableCriterion<PurchaseItemCriteria, number>(this, 'userId')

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
    userId() {
        return this.#userId
    }
    hasAnyCriterion(): boolean {
        return this.criterions().some((c) => c.isSet()) || this.#anyOf.length > 0
    }
    hasUserId(): boolean {
        return this.#userId.isSet()
    }
    withPurchaseItemId(value: number | null | undefined): this {
        if (value != null) this.#purchaseItemId.eq(value)
        return this
    }
    withPurchaseId(value: number | null | undefined): this {
        if (value != null) this.#purchaseId.eq(value)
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
