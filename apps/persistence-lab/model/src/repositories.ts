import { AbstractRepository, ProjectionValues, type TransactionService } from 'wdc-persistence-domain'

import type { Category, Product, ProductNote, StockMove, Tag } from './beans.js'
import { CategoryCriteria, ProductCriteria, StockMoveCriteria, TagCriteria } from './criteria.js'

/**
 * The repository contracts of the lab.
 *
 * Each one is written twice in the back end — over SQL (`wdc-persistence-sql`) and over memory
 * (`wdc-persistence-memory`) — and the lab runs the same use case on both and compares the answers. What a
 * repository must keep, whichever backend is underneath, is written here, on the abstract class.
 */

const PV = ProjectionValues.INSTANCE

/** What an owned list's write did (`diffChildren` on both backends). */
export interface ListDiff {
    inserted: number
    updated: number
    deleted: number
}

/** One group of {@link ProductRepository.summary}. */
export interface ProductSummary {
    /** The group's key: a kind, a category id, a situation — or `null`, a group of its own. */
    key: string | number | null
    products: number
    /** The exact sum of the prices (`NUMERIC` text). */
    totalPrice: string | null
    /** A plain number, rounded to two places. */
    averagePrice: number | null
    cheapest: string | null
    dearest: string | null
    /** Over the products that have a weight: nulls are left out of every measure but `count`. */
    averageWeightKg: number | null
}

export const ProductGrouping = {
    KIND: 'KIND',
    CATEGORY: 'CATEGORY',
    SITUATION: 'SITUATION',
    NONE: 'NONE'
} as const
export type ProductGrouping = (typeof ProductGrouping)[keyof typeof ProductGrouping]
export const PRODUCT_GROUPINGS = Object.values(ProductGrouping)

/** One group of {@link StockMoveRepository.totals}. */
export interface StockTotals {
    key: string | number | null
    moves: number
    quantityIn: number | null
    quantityOut: number | null
    balance: number | null
    first: Date | null
    last: Date | null
}

export const StockGrouping = {
    MONTH: 'MONTH',
    PRODUCT: 'PRODUCT',
    NONE: 'NONE'
} as const
export type StockGrouping = (typeof StockGrouping)[keyof typeof StockGrouping]
export const STOCK_GROUPINGS = Object.values(StockGrouping)

// :: Category

export abstract class CategoryRepository extends AbstractRepository<Category, CategoryCriteria, number> {
    newProjection(): Category {
        return { id: PV.i64, name: PV.str, parent: { id: PV.i64 } }
    }
    async fetchById(id: number, projection?: Category | null): Promise<Category | null> {
        const found = await this.fetch(
            new CategoryCriteria().withCategoryId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
}

// :: Tag

export abstract class TagRepository extends AbstractRepository<Tag, TagCriteria, number> {
    newProjection(): Tag {
        return { id: PV.i64, name: PV.str }
    }
    async fetchById(id: number, projection?: Tag | null): Promise<Tag | null> {
        const criteria = new TagCriteria().withProjection(projection ?? this.newProjection())
        criteria.tagId().eq(id)
        const found = await this.fetch(criteria, 0, 1)
        return found[0] ?? null
    }
}

// :: Product

/**
 * Products.
 *
 * - `insert` gives the id from the sequence when absent, and writes the fields that have a value. The `sku` is
 *   unique: a second one throws `ConstraintViolationException`. A `sku` longer than 12 characters, or a price that is
 *   not a finite number, throws `InvalidRequestException` — on SQL, the database refuses it and `DataGuard` translates
 *   the error; on memory, the repository checks it.
 * - `update(new, old, projection)` writes only the projected fields whose value changed (`Repository.changed`), and
 *   reports `false` when there was nothing to write.
 * - `replaceNotes` makes the product's notes be `notes`, position by position, in the request's language: a changed
 *   position is updated, new ones inserted, the rest deleted — and the other language's text of a position survives.
 * - `delete` requires the `productId` criterion, and takes the product's tags, notes and moves with it.
 */
export abstract class ProductRepository extends AbstractRepository<Product, ProductCriteria, number> {
    /** The most rows a collection of a product may bring. */
    static readonly MAX_MOVES = 100

    newProjection(): Product {
        return {
            id: PV.i64,
            sku: PV.str,
            name: PV.str,
            kind: 'GOOD',
            price: PV.bDec,
            active: PV.bool,
            category: { id: PV.i64 }
        }
    }
    async fetchById(id: number, projection?: Product | null): Promise<Product | null> {
        const found = await this.fetch(
            new ProductCriteria().withProductId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
    abstract replaceNotes(productId: number, notes: readonly ProductNote[]): Promise<ListDiff>
    abstract setTags(productId: number, tagIds: readonly number[]): Promise<ListDiff>
    /** Groups the products of the criteria and measures them. */
    abstract summary(grouping: ProductGrouping, criteria: ProductCriteria): Promise<ProductSummary[]>
}

// :: Stock move

export abstract class StockMoveRepository extends AbstractRepository<StockMove, StockMoveCriteria, number> {
    newProjection(): StockMove {
        return { id: PV.i64, quantity: PV.i32, movedAt: PV.offsetDateTime, note: PV.str, product: { id: PV.i64 } }
    }
    async fetchById(id: number, projection?: StockMove | null): Promise<StockMove | null> {
        const found = await this.fetch(
            new StockMoveCriteria().withMoveId(id).withProjection(projection ?? this.newProjection()),
            0,
            1
        )
        return found[0] ?? null
    }
    /** Groups the moves of the criteria by month or by product, with the having of at least `minMoves` moves. */
    abstract totals(grouping: StockGrouping, criteria: StockMoveCriteria, minMoves: number): Promise<StockTotals[]>
}

/** What a use case of the lab runs against: the four repositories of one request, and the transactions. */
export interface LabRepositories {
    readonly categories: CategoryRepository
    readonly tags: TagRepository
    readonly products: ProductRepository
    readonly moves: StockMoveRepository
    readonly transactions: TransactionService
}
