import {
    AbstractReadOnlyRepository,
    ProjectionValues,
    type AggregateRow,
    type DistinctValues,
    type DistinctValuesOptions,
    type DistinctValuesRepository,
    type Slice
} from 'wdc-persistence-domain'

import type { ProductKind, ProductNote } from './beans.js'
import type { ProductCriteria } from './criteria.js'

/**
 * The search side of the lab: the products again, as documents of a search index — Orama in the page's worker, or
 * Elasticsearch in the Docker mode — written from the SQL rows.
 *
 * A document is shaped for reading, not for keeping: the category's name and the tags' names are copied into it, and
 * the Portuguese texts fall back to English when the index is written, not when it is read. The same
 * `ProductCriteria` the SQL repository reads filters it, so a page can send one criteria to both.
 */

/** A product as the search index holds it. */
export interface ProductDoc {
    id?: number
    sku?: string
    /** In the request's language. */
    name?: string
    kind?: ProductKind
    /** Exact decimal text, as in SQL. */
    price?: string
    rating?: number
    active?: boolean
    releasedOn?: string
    categoryId?: number
    /** The category's name, copied in the request's language. */
    category?: string
    /** The tags' names. */
    tags?: string[]
    /** The notes, in order, in the request's language: a `nested` list. */
    notes?: ProductNote[]
}

/** Which engine answers the searches. */
export type SearchEngine = 'Orama' | 'Elasticsearch'

/** The fields a filter panel offers the values of. */
export type ProductFacet = 'kind' | 'category' | 'tags'
/**
 * Each field of the panel, and the criterion that filters by it: a field's values are those of the products the
 * **other** filters keep (`Criteria.without`). The tags have no filter of their own.
 */
export const PRODUCT_FACETS: readonly (readonly [ProductFacet, string | null])[] = [
    ['kind', 'kind'],
    ['category', 'categoryId'],
    ['tags', null]
]

/**
 * The products, searched.
 *
 * - The criteria it reads: `productId`, `sku`, `name` (with `matchingWords`), `kind`, `price`, `rating`, `active`,
 *   `releasedOn`, `categoryId` and `anyOf`. Any other is refused with `InvalidRequestException`: the index does not
 *   hold it (the situation and the stock are computed by SQL, against the day and the moves).
 * - `fetchAfter`, `stream` and `fetchAfterAndCount` walk the order by cursor (`search_after`); `stream` reads over a
 *   point in time.
 * - `index` writes the documents of products read from SQL; `update(new, old)` writes the changed fields, and refuses
 *   with `ConcurrentUpdateException` when the document changed since `old` was read.
 */
export abstract class ProductSearchRepository
    extends AbstractReadOnlyRepository<ProductDoc, ProductCriteria, number>
    implements DistinctValuesRepository<ProductCriteria>
{
    abstract readonly engine: SearchEngine

    newProjection(): ProductDoc {
        const PV = ProjectionValues.INSTANCE
        return { id: PV.i64, sku: PV.str, name: PV.str, kind: 'GOOD', price: PV.bDec, category: PV.str }
    }

    /** A step of the cursor and the total of the criteria, in one search. */
    abstract fetchAfterAndCount(
        criteria: ProductCriteria,
        cursor: string | null,
        limit: number
    ): Promise<Slice<ProductDoc> & { readonly totalItems: number }>

    /**
     * The values of a field among the matching documents, with their counts and the blank first: what a filter panel
     * offers. With a `text`, the values that have it, accents and case aside: an autocomplete (the category only).
     */
    abstract distinctValues(
        field: ProductFacet,
        criteria: ProductCriteria | null | undefined,
        options: DistinctValuesOptions
    ): Promise<DistinctValues>

    /** The matching products by kind and month of release: how many, and the sum of the active ones' prices. */
    abstract releasesByMonth(criteria: ProductCriteria): Promise<AggregateRow<string>[]>

    /** Writes the changed fields of `newDoc`; `old` is the document as read, with its version. */
    abstract update(newDoc: ProductDoc, oldDoc: ProductDoc): Promise<boolean>
}
