import {
    ComparableCriterion,
    CriterionCodec,
    TextCriterion,
    type Criteria,
    type Criterion,
    type JsonObject,
    type JsonValue,
    type ValueReader,
    type ValueWriter
} from 'wdc-persistence-domain'

import type { Category, Product, ProductKind, Situation, StockMove, Tag } from './beans.js'

/**
 * The criteria of the lab: one class per entity, one criterion per field that can be filtered.
 *
 * A criterion is a fluent filter of one field. Its predicates are ANDed (`price().ge('10').price().lt('20')` is a
 * range); after `or()` they are ORed instead (`name().or().startingWith('A').name().startingWith('B')`). Fields are
 * ANDed with each other, and `anyOf` holds alternative groups — ORed — which stay on the server: they do not travel
 * on the wire, by design of the codec.
 *
 * Each class also writes itself to the wire and reads itself back, with `CriterionCodec`: the JSON is the one the
 * Java `CriterionCodec` writes, so a Java server would read what the browser sends here.
 */

type AnyCriterion = Criterion<unknown, unknown>

/** A criterion and how its values travel. */
interface WireField {
    readonly criterion: Criterion<unknown, unknown>
    readonly out: ValueWriter<never>
    readonly in: ValueReader<unknown>
}

function writeFields(fields: readonly WireField[]): JsonObject {
    const out: JsonObject = {}
    for (const field of fields) {
        CriterionCodec.write(out, field.criterion.name(), field.criterion, field.out as ValueWriter<unknown>)
    }
    return out
}

function readFields(json: JsonValue | undefined, fields: readonly WireField[]): void {
    if (json == null || typeof json !== 'object' || Array.isArray(json)) {
        return
    }
    for (const field of fields) {
        CriterionCodec.read(json[field.criterion.name()], field.criterion, field.in)
    }
}

const LONG = { out: CriterionCodec.LONG_OUT, in: CriterionCodec.LONG_IN }
const INT = { out: CriterionCodec.INT_OUT, in: CriterionCodec.INT_IN }
const DOUBLE = { out: CriterionCodec.DOUBLE_OUT, in: CriterionCodec.DOUBLE_IN }
const TEXT = { out: CriterionCodec.STRING_OUT, in: CriterionCodec.STRING_IN }
const BOOL = { out: CriterionCodec.BOOL_OUT, in: CriterionCodec.BOOL_IN }
const INSTANT = { out: CriterionCodec.ODT_OUT, in: CriterionCodec.ODT_IN }

// :: Product

/** How a product list can be ordered. Two of them need another table: they are joined on demand. */
export const ProductOrderBy = {
    ID: 'ID',
    NAME: 'NAME',
    PRICE_LOW_FIRST: 'PRICE_LOW_FIRST',
    PRICE_HIGH_FIRST: 'PRICE_HIGH_FIRST',
    NEWEST_RELEASE: 'NEWEST_RELEASE',
    BEST_RATED: 'BEST_RATED',
    /** By the category's (translated) name: the category table, joined on demand. */
    CATEGORY_NAME: 'CATEGORY_NAME',
    /** By the stock — a sum over `stock_move`, joined on demand as a derived table. */
    STOCK_LOW_FIRST: 'STOCK_LOW_FIRST'
} as const
export type ProductOrderBy = (typeof ProductOrderBy)[keyof typeof ProductOrderBy]
export const PRODUCT_ORDERINGS = Object.values(ProductOrderBy)

export class ProductCriteria implements Criteria {
    projection?: Product
    orderBy?: ProductOrderBy
    #anyOf: ProductCriteria[] = []

    readonly #productId = new ComparableCriterion<ProductCriteria, number>(this, 'productId')
    readonly #sku = new TextCriterion<ProductCriteria>(this, 'sku')
    readonly #name = new TextCriterion<ProductCriteria>(this, 'name')
    readonly #text = new TextCriterion<ProductCriteria>(this, 'text')
    readonly #kind = new ComparableCriterion<ProductCriteria, ProductKind>(this, 'kind')
    readonly #price = new ComparableCriterion<ProductCriteria, number>(this, 'price')
    readonly #weightKg = new ComparableCriterion<ProductCriteria, number>(this, 'weightKg')
    readonly #rating = new ComparableCriterion<ProductCriteria, number>(this, 'rating')
    readonly #active = new ComparableCriterion<ProductCriteria, boolean>(this, 'active')
    readonly #releasedOn = new ComparableCriterion<ProductCriteria, string>(this, 'releasedOn')
    readonly #createdAt = new ComparableCriterion<ProductCriteria, Date>(this, 'createdAt')
    readonly #categoryId = new ComparableCriterion<ProductCriteria, number>(this, 'categoryId')
    readonly #tagId = new ComparableCriterion<ProductCriteria, number>(this, 'tagId')
    readonly #situation = new ComparableCriterion<ProductCriteria, Situation>(this, 'situation')
    readonly #stock = new ComparableCriterion<ProductCriteria, number>(this, 'stock')

    productId() {
        return this.#productId
    }
    sku() {
        return this.#sku
    }
    /** The name in the request's language. */
    name() {
        return this.#name
    }
    /** The name in **any** language: one criterion over two columns (`translateAny`, `addCriterionAny`). */
    text() {
        return this.#text
    }
    kind() {
        return this.#kind
    }
    price() {
        return this.#price
    }
    weightKg() {
        return this.#weightKg
    }
    rating() {
        return this.#rating
    }
    active() {
        return this.#active
    }
    releasedOn() {
        return this.#releasedOn
    }
    createdAt() {
        return this.#createdAt
    }
    categoryId() {
        return this.#categoryId
    }
    /** Products holding the tag — not a column of the product: an `EXISTS` over `product_tag`. */
    tagId() {
        return this.#tagId
    }
    /** Computed from the row and the reference day of the request. */
    situation() {
        return this.#situation
    }
    /** The sum of the stock moves — joined on demand. */
    stock() {
        return this.#stock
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
        return this.#wire().map((f) => f.criterion)
    }
    anyOf(): readonly ProductCriteria[] {
        return this.#anyOf
    }

    #wire(): WireField[] {
        return [
            { criterion: this.#productId, ...LONG },
            { criterion: this.#sku, ...TEXT },
            { criterion: this.#name, ...TEXT },
            { criterion: this.#text, ...TEXT },
            { criterion: this.#kind, ...TEXT },
            { criterion: this.#price, ...DOUBLE },
            { criterion: this.#weightKg, ...DOUBLE },
            { criterion: this.#rating, ...INT },
            { criterion: this.#active, ...BOOL },
            { criterion: this.#releasedOn, ...TEXT },
            { criterion: this.#createdAt, ...INSTANT },
            { criterion: this.#categoryId, ...LONG },
            { criterion: this.#tagId, ...LONG },
            { criterion: this.#situation, ...TEXT },
            { criterion: this.#stock, ...INT }
        ] as WireField[]
    }

    /**
     * The criteria as they travel: one key per field that is set, and the ordering. `anyOf` is refused — it does not
     * travel.
     */
    toJson(): JsonObject {
        CriterionCodec.refuseAnyOf(this)
        const out = writeFields(this.#wire())
        if (this.orderBy) out.orderBy = this.orderBy
        return out
    }

    static fromJson(json: JsonValue | undefined): ProductCriteria {
        const criteria = new ProductCriteria()
        readFields(json, criteria.#wire())
        if (json != null && typeof json === 'object' && !Array.isArray(json) && json.anyOf !== undefined) {
            throw CriterionCodec.anyOfDoesNotTravel()
        }
        const orderBy = isObject(json) ? json.orderBy : undefined
        criteria.orderBy = CriterionCodec.readOrderBy(orderBy, PRODUCT_ORDERINGS) ?? undefined
        return criteria
    }
}

// :: Category

export const CategoryOrderBy = {
    ID: 'ID',
    NAME: 'NAME'
} as const
export type CategoryOrderBy = (typeof CategoryOrderBy)[keyof typeof CategoryOrderBy]
export const CATEGORY_ORDERINGS = Object.values(CategoryOrderBy)

export class CategoryCriteria implements Criteria {
    projection?: Category
    orderBy?: CategoryOrderBy
    #anyOf: CategoryCriteria[] = []

    readonly #categoryId = new ComparableCriterion<CategoryCriteria, number>(this, 'categoryId')
    readonly #name = new TextCriterion<CategoryCriteria>(this, 'name')
    readonly #parentId = new ComparableCriterion<CategoryCriteria, number>(this, 'parentId')

    categoryId() {
        return this.#categoryId
    }
    name() {
        return this.#name
    }
    /** `isNull()` finds the roots. */
    parentId() {
        return this.#parentId
    }
    withCategoryId(value: number | null | undefined): this {
        this.#categoryId.eq(value)
        return this
    }
    withProjection(projection: Category | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: CategoryOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: CategoryCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return this.#wire().map((f) => f.criterion)
    }
    anyOf(): readonly CategoryCriteria[] {
        return this.#anyOf
    }

    #wire(): WireField[] {
        return [
            { criterion: this.#categoryId, ...LONG },
            { criterion: this.#name, ...TEXT },
            { criterion: this.#parentId, ...LONG }
        ] as WireField[]
    }

    toJson(): JsonObject {
        CriterionCodec.refuseAnyOf(this)
        const out = writeFields(this.#wire())
        if (this.orderBy) out.orderBy = this.orderBy
        return out
    }

    static fromJson(json: JsonValue | undefined): CategoryCriteria {
        const criteria = new CategoryCriteria()
        readFields(json, criteria.#wire())
        const orderBy = isObject(json) ? json.orderBy : undefined
        criteria.orderBy = CriterionCodec.readOrderBy(orderBy, CATEGORY_ORDERINGS) ?? undefined
        return criteria
    }
}

// :: Tag

export class TagCriteria implements Criteria {
    projection?: Tag
    readonly #tagId = new ComparableCriterion<TagCriteria, number>(this, 'tagId')
    readonly #name = new TextCriterion<TagCriteria>(this, 'name')

    tagId() {
        return this.#tagId
    }
    name() {
        return this.#name
    }
    withProjection(projection: Tag | undefined): this {
        this.projection = projection
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return [this.#tagId, this.#name] as AnyCriterion[]
    }
    anyOf(): readonly TagCriteria[] {
        return []
    }

    toJson(): JsonObject {
        return writeFields([
            { criterion: this.#tagId, ...LONG },
            { criterion: this.#name, ...TEXT }
        ] as WireField[])
    }

    static fromJson(json: JsonValue | undefined): TagCriteria {
        const criteria = new TagCriteria()
        readFields(json, [
            { criterion: criteria.#tagId, ...LONG },
            { criterion: criteria.#name, ...TEXT }
        ] as WireField[])
        return criteria
    }
}

// :: Stock move

export const StockMoveOrderBy = {
    OLDEST_FIRST: 'OLDEST_FIRST',
    NEWEST_FIRST: 'NEWEST_FIRST',
    LARGEST_FIRST: 'LARGEST_FIRST'
} as const
export type StockMoveOrderBy = (typeof StockMoveOrderBy)[keyof typeof StockMoveOrderBy]
export const STOCK_MOVE_ORDERINGS = Object.values(StockMoveOrderBy)

export class StockMoveCriteria implements Criteria {
    projection?: StockMove
    orderBy?: StockMoveOrderBy
    #anyOf: StockMoveCriteria[] = []

    readonly #moveId = new ComparableCriterion<StockMoveCriteria, number>(this, 'moveId')
    readonly #productId = new ComparableCriterion<StockMoveCriteria, number>(this, 'productId')
    readonly #quantity = new ComparableCriterion<StockMoveCriteria, number>(this, 'quantity')
    readonly #movedAt = new ComparableCriterion<StockMoveCriteria, Date>(this, 'movedAt')

    moveId() {
        return this.#moveId
    }
    productId() {
        return this.#productId
    }
    quantity() {
        return this.#quantity
    }
    movedAt() {
        return this.#movedAt
    }
    withMoveId(value: number | null | undefined): this {
        this.#moveId.eq(value)
        return this
    }
    withProjection(projection: StockMove | undefined): this {
        this.projection = projection
        return this
    }
    withOrderBy(orderBy: StockMoveOrderBy | undefined): this {
        this.orderBy = orderBy
        return this
    }
    withAnyOf(...groups: StockMoveCriteria[]): this {
        this.#anyOf = [...groups]
        return this
    }
    criterions(): readonly AnyCriterion[] {
        return this.#wire().map((f) => f.criterion)
    }
    anyOf(): readonly StockMoveCriteria[] {
        return this.#anyOf
    }

    #wire(): WireField[] {
        return [
            { criterion: this.#moveId, ...LONG },
            { criterion: this.#productId, ...LONG },
            { criterion: this.#quantity, ...INT },
            { criterion: this.#movedAt, ...INSTANT }
        ] as WireField[]
    }

    toJson(): JsonObject {
        CriterionCodec.refuseAnyOf(this)
        const out = writeFields(this.#wire())
        if (this.orderBy) out.orderBy = this.orderBy
        return out
    }

    static fromJson(json: JsonValue | undefined): StockMoveCriteria {
        const criteria = new StockMoveCriteria()
        readFields(json, criteria.#wire())
        const orderBy = isObject(json) ? json.orderBy : undefined
        criteria.orderBy = CriterionCodec.readOrderBy(orderBy, STOCK_MOVE_ORDERINGS) ?? undefined
        return criteria
    }
}

function isObject(json: JsonValue | undefined): json is JsonObject {
    return json != null && typeof json === 'object' && !Array.isArray(json)
}
