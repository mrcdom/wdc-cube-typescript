import {
    Group,
    InvalidRequestException,
    ProjectionValues,
    Repository,
    RowCap,
    type QueryAmbient,
    type TransactionService
} from 'wdc-persistence-domain'
import {
    CategoryRepository,
    ProductRepository,
    StockMoveRepository,
    TagRepository,
    type Category,
    type CategoryCriteria,
    type LabRepositories,
    type ListDiff,
    type Product,
    type ProductCriteria,
    type ProductGrouping,
    type ProductNote,
    type ProductSummary,
    type ProductBand,
    type DearProduct,
    type StockGrouping,
    type StockMove,
    type StockMoveCriteria,
    type StockTotals,
    type Tag,
    type TagCriteria
} from 'wdc-persistence-lab-model'
import {
    Measure,
    QueryContext,
    deleteFrom,
    diffChildren,
    insertInto,
    nextval,
    select,
    sql,
    toUtcLdt,
    update,
    type Column,
    type SqlExecutor,
    type WhereClause
} from 'wdc-persistence-sql'

import {
    CATEGORY,
    PRODUCT,
    PRODUCT_NOTE,
    PRODUCT_TAG,
    SQ_CATEGORY,
    SQ_PRODUCT,
    SQ_STOCK_MOVE,
    SQ_TAG,
    STOCK_MOVE,
    TAG
} from '../schema.js'
import {
    CATEGORY_QUERY,
    MOVE_QUERY,
    NOTE_QUERY,
    PRODUCT_QUERY,
    TAG_QUERY,
    categoryConditions,
    categoryOrdering,
    moveConditions,
    moveOrdering,
    productConditions,
    productOrdering,
    tagConditions
} from './queries.js'

/**
 * The repositories over SQL.
 *
 * Built per request: an instance holds the request's ambient values (its language, its reference day) and hands them
 * to every query, while the mappings themselves are static. The statements run on `executor` — PGlite's session, in
 * the current transaction or on their own outside one.
 */

const PV = ProjectionValues.INSTANCE
const changed = Repository.changed

/** The projection of a fetch: the criteria's, with the key always in it. */
function projectionFrom<B extends { id?: number }>(projection: B | undefined, fallback: () => B): B {
    return projection ? { ...projection, id: projection.id ?? PV.i64 } : fallback()
}

function requireKey(id: number | null | undefined, what: string): number {
    if (id == null) throw new InvalidRequestException(`${what} without the key (id)`)
    return id
}

/** A price as the column takes it: a finite number. `NaN` would reach the database and be refused there. */
function priceOf(price: string | null | undefined): number | null {
    if (price == null) return null
    return Number(price)
}

export function createSqlRepositories(
    executor: SqlExecutor,
    transactions: TransactionService,
    ambient: QueryAmbient
): Omit<LabRepositories, 'search'> {
    const options = { ambient, executor }
    /** For a statement built by hand (a delete): the same context a query's callbacks receive. */
    const context = () => new QueryContext(undefined, ambient)
    const textColumn = ambient.locale === 'pt-BR' ? PRODUCT_NOTE.TEXT_PT : PRODUCT_NOTE.TEXT
    const nameColumn = ambient.locale === 'pt-BR' ? PRODUCT.NAME_PT : PRODUCT.NAME

    // #region sql-category-repository
    class SqlCategoryRepository extends CategoryRepository {
        count(criteria: CategoryCriteria) {
            return CATEGORY_QUERY.fetchCount((t, q, ctx) => q.where(categoryConditions(t, criteria, ctx)), {
                ...options,
                projection: criteria?.projection
            })
        }
        async fetch(criteria: CategoryCriteria, offset = 0, limit = 0) {
            const rows = await CATEGORY_QUERY.fetch(
                projectionFrom(criteria?.projection, () => this.newProjection()),
                (t, q, ctx) => q.where(categoryConditions(t, criteria, ctx)),
                {
                    ...options,
                    orderBy: (t, ctx) => categoryOrdering(t, criteria, ctx),
                    offset,
                    limit: RowCap.queryLimit(offset, limit)
                }
            )
            return RowCap.fetched(limit, rows)
        }
        async insert(category: Category) {
            category.id ??= await nextval(executor, SQ_CATEGORY)
            const step = insertInto(CATEGORY).set(CATEGORY.ID, category.id)
            if (category.name != null) step.set(CATEGORY.NAME, category.name)
            if (category.parent?.id != null) step.set(CATEGORY.PARENT_ID, category.parent.id)
            return (await step.execute(executor)) > 0
        }
        async update(newBean: Category, oldBean?: Category | null, projection?: Category | null) {
            const id = requireKey(newBean?.id, 'update of Category')
            projection ??= this.newProjection()
            const step = update(CATEGORY).set(CATEGORY.ID, id)
            let any = false
            if (changed(newBean, oldBean, projection, (c) => c.name)) {
                step.set(ambient.locale === 'pt-BR' ? CATEGORY.NAME_PT : CATEGORY.NAME, newBean.name ?? null)
                any = true
            }
            if (changed(newBean, oldBean, projection, (c) => c.parent?.id)) {
                step.set(CATEGORY.PARENT_ID, newBean.parent?.id ?? null)
                any = true
            }
            return any && (await step.where(CATEGORY.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: CategoryCriteria) {
            if (!criteria?.categoryId().isSet()) throw new InvalidRequestException('delete of Category without the key')
            return deleteFrom(CATEGORY)
                .where(categoryConditions(CATEGORY, criteria, context()))
                .execute(executor)
        }
    }
    // #endregion sql-category-repository

    class SqlTagRepository extends TagRepository {
        count(criteria: TagCriteria) {
            return TAG_QUERY.fetchCount((t, q) => q.where(tagConditions(t, criteria)), options)
        }
        async fetch(criteria: TagCriteria, offset = 0, limit = 0) {
            const rows = await TAG_QUERY.fetch(
                projectionFrom(criteria?.projection, () => this.newProjection()),
                (t, q) => q.where(tagConditions(t, criteria)),
                { ...options, offset, limit: RowCap.queryLimit(offset, limit) }
            )
            return RowCap.fetched(limit, rows)
        }
        async insert(tag: Tag) {
            tag.id ??= await nextval(executor, SQ_TAG)
            return (
                (await insertInto(TAG)
                    .set(TAG.ID, tag.id)
                    .set(TAG.NAME, tag.name ?? null)
                    .execute(executor)) > 0
            )
        }
        async update(newBean: Tag, oldBean?: Tag | null, projection?: Tag | null) {
            const id = requireKey(newBean?.id, 'update of Tag')
            if (!changed(newBean, oldBean, projection ?? this.newProjection(), (t) => t.name)) return false
            return (
                (await update(TAG)
                    .set(TAG.NAME, newBean.name ?? null)
                    .where(TAG.ID.eq(id))
                    .execute(executor)) > 0
            )
        }
        async delete(criteria: TagCriteria) {
            if (!criteria?.tagId().isSet()) throw new InvalidRequestException('delete of Tag without the key')
            await deleteFrom(PRODUCT_TAG)
                .where(PRODUCT_TAG.TAG_ID.in(select(TAG.ID).from(TAG).where(tagConditions(TAG, criteria))))
                .execute(executor)
            return deleteFrom(TAG).where(tagConditions(TAG, criteria)).execute(executor)
        }
    }

    // #region sql-product-repository
    class SqlProductRepository extends ProductRepository {
        count(criteria: ProductCriteria) {
            // A filtered relation of the projection restricts the count as it restricts the fetch.
            return PRODUCT_QUERY.fetchCount((t, q, ctx) => q.where(productConditions(t, criteria, ctx)), {
                ...options,
                projection: criteria?.projection
            })
        }
        async fetch(criteria: ProductCriteria, offset = 0, limit = 0) {
            // The slice is cut over the key, before the rows are projected.
            const rows = await PRODUCT_QUERY.fetch(
                projectionFrom(criteria?.projection, () => this.newProjection()),
                (t, q, ctx) => q.where(productConditions(t, criteria, ctx)),
                {
                    ...options,
                    orderBy: (t, ctx) => productOrdering(t, criteria, ctx),
                    offset,
                    limit: RowCap.queryLimit(offset, limit)
                }
            )
            return RowCap.fetched(limit, rows)
        }
        // #region sql-fetch-and-count
        async fetchAndCount(criteria: ProductCriteria, offset = 0, limit = 0) {
            // One statement: the slice, and the count as a scalar subquery of its select list. fetchPage goes through
            // here.
            const { items, totalItems } = await PRODUCT_QUERY.fetchAndCount(
                projectionFrom(criteria?.projection, () => this.newProjection()),
                (t, q, ctx) => q.where(productConditions(t, criteria, ctx)),
                {
                    ...options,
                    orderBy: (t, ctx) => productOrdering(t, criteria, ctx),
                    offset,
                    limit: RowCap.queryLimit(offset, limit)
                }
            )
            return { items: RowCap.fetched(limit, [...items]), totalItems }
        }
        // #endregion sql-fetch-and-count
        async insert(product: Product) {
            product.id ??= await nextval(executor, SQ_PRODUCT)
            product.createdAt ??= new Date()
            const step = insertInto(PRODUCT).set(PRODUCT.ID, product.id)
            if (product.sku != null) step.set(PRODUCT.SKU, product.sku)
            if (product.name != null) {
                step.set(PRODUCT.NAME, product.name)
                if (ambient.locale === 'pt-BR') step.set(PRODUCT.NAME_PT, product.name)
            }
            if (product.kind != null) step.set(PRODUCT.KIND, product.kind)
            if (product.price != null) step.set(PRODUCT.PRICE, priceOf(product.price))
            if (product.weightKg != null) step.set(PRODUCT.WEIGHT_KG, product.weightKg)
            if (product.rating != null) step.set(PRODUCT.RATING, product.rating)
            step.set(PRODUCT.ACTIVE, product.active ?? true)
            if (product.releasedOn != null) step.set(PRODUCT.RELEASED_ON, product.releasedOn)
            if (product.validUntil != null) step.set(PRODUCT.VALID_UNTIL, product.validUntil)
            step.set(PRODUCT.CREATED_AT, product.createdAt)
            if (product.updatedAt != null) step.set(PRODUCT.UPDATED_AT, toUtcLdt(product.updatedAt))
            if (product.thumbnail != null) step.set(PRODUCT.THUMBNAIL, product.thumbnail)
            if (product.attributes != null) step.set(PRODUCT.ATTRIBUTES, JSON.stringify(product.attributes))
            if (product.category?.id != null) step.set(PRODUCT.CATEGORY_ID, product.category.id)
            if (product.replacement?.id != null) step.set(PRODUCT.REPLACEMENT_ID, product.replacement.id)
            // The price as the column keeps it: 2.675 is recorded as 2.68.
            const inserted = await step.returning(PRODUCT.PRICE).fetchOne(executor)
            if (inserted === null) return false
            product.price = String(inserted.price)
            return true
        }
        async update(newBean: Product, oldBean?: Product | null, projection?: Product | null) {
            const id = requireKey(newBean?.id, 'update of Product')
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            // Only what the projection names and what changed: an untouched column is not in the statement.
            const step = update(PRODUCT).set(PRODUCT.ID, id)
            let any = false
            const write = <V>(getter: (p: Product) => V, column: Column<never>, value: () => unknown) => {
                if (changed(newBean, oldBean, projection, getter)) {
                    step.set(column, value() as never)
                    any = true
                }
            }
            write(
                (p) => p.sku,
                PRODUCT.SKU as Column<never>,
                () => newBean.sku ?? null
            )
            write(
                (p) => p.name,
                nameColumn as Column<never>,
                () => newBean.name ?? null
            )
            write(
                (p) => p.kind,
                PRODUCT.KIND as Column<never>,
                () => newBean.kind ?? null
            )
            write(
                (p) => p.price,
                PRODUCT.PRICE as Column<never>,
                () => priceOf(newBean.price)
            )
            write(
                (p) => p.weightKg,
                PRODUCT.WEIGHT_KG as Column<never>,
                () => newBean.weightKg ?? null
            )
            write(
                (p) => p.rating,
                PRODUCT.RATING as Column<never>,
                () => newBean.rating ?? null
            )
            write(
                (p) => p.active,
                PRODUCT.ACTIVE as Column<never>,
                () => newBean.active ?? null
            )
            write(
                (p) => p.releasedOn,
                PRODUCT.RELEASED_ON as Column<never>,
                () => newBean.releasedOn ?? null
            )
            write(
                (p) => p.validUntil,
                PRODUCT.VALID_UNTIL as Column<never>,
                () => newBean.validUntil ?? null
            )
            write(
                (p) => p.attributes,
                PRODUCT.ATTRIBUTES as Column<never>,
                () => (newBean.attributes == null ? null : JSON.stringify(newBean.attributes))
            )
            write(
                (p) => p.category?.id,
                PRODUCT.CATEGORY_ID as Column<never>,
                () => newBean.category?.id ?? null
            )
            write(
                (p) => p.replacement?.id,
                PRODUCT.REPLACEMENT_ID as Column<never>,
                () => newBean.replacement?.id ?? null
            )
            if (!any) return false
            step.set(PRODUCT.UPDATED_AT, toUtcLdt(new Date()))
            return (await step.where(PRODUCT.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: ProductCriteria) {
            if (!criteria?.productId().isSet()) throw new InvalidRequestException('delete of Product without the key')
            const ids = select(PRODUCT.ID)
                .from(PRODUCT)
                .where(productConditions(PRODUCT, criteria, context()))
            await deleteFrom(PRODUCT_TAG).where(PRODUCT_TAG.PRODUCT_ID.in(ids)).execute(executor)
            await deleteFrom(PRODUCT_NOTE).where(PRODUCT_NOTE.PRODUCT_ID.in(ids)).execute(executor)
            await deleteFrom(STOCK_MOVE).where(STOCK_MOVE.PRODUCT_ID.in(ids)).execute(executor)
            return deleteFrom(PRODUCT).where(PRODUCT.ID.in(ids)).execute(executor)
        }
        // #region sql-replace-notes
        async replaceNotes(productId: number, notes: readonly ProductNote[]): Promise<ListDiff> {
            requireKey(productId, 'notes of a product')
            const stored = await NOTE_QUERY.fetch(
                { pos: PV.i32, text: PV.str },
                (t, q) => q.where(t.PRODUCT_ID.eq(productId)),
                options
            )
            // Position by position: what changed is updated, the new tail inserted in one statement, the rest
            // deleted. Only the request's language column is written: the other language's text survives.
            return diffChildren(executor, {
                table: PRODUCT_NOTE,
                ownerColumn: PRODUCT_NOTE.PRODUCT_ID,
                ownerKey: productId,
                positionColumn: PRODUCT_NOTE.POS,
                oldItems: stored,
                newItems: notes,
                changed: (note, old) => note.text !== old.text,
                write: (row, note, old) => {
                    if (old === undefined) row.set(PRODUCT_NOTE.TEXT, note.text ?? '')
                    row.set(textColumn, note.text ?? null)
                }
            })
        }
        // #endregion sql-replace-notes
        async setTags(productId: number, tagIds: readonly number[]): Promise<ListDiff> {
            requireKey(productId, 'tags of a product')
            const current = await select(PRODUCT_TAG.TAG_ID)
                .from(PRODUCT_TAG)
                .where(PRODUCT_TAG.PRODUCT_ID.eq(productId))
                .fetch(executor)
            const had = new Set(current.map((row) => Number(row.tag_id)))
            const wanted = new Set(tagIds)
            const added = [...wanted].filter((id) => !had.has(id))
            const removed = [...had].filter((id) => !wanted.has(id))
            let deleted = 0
            if (removed.length > 0) {
                deleted = await deleteFrom(PRODUCT_TAG)
                    .where(PRODUCT_TAG.PRODUCT_ID.eq(productId).and(PRODUCT_TAG.TAG_ID.in(removed)))
                    .execute(executor)
            }
            // Many rows, one statement.
            const inserted =
                added.length === 0
                    ? 0
                    : await insertInto(PRODUCT_TAG)
                          .values(added, (row, tagId) =>
                              row.set(PRODUCT_TAG.PRODUCT_ID, productId).set(PRODUCT_TAG.TAG_ID, tagId)
                          )
                          .execute(executor)
            return { inserted, updated: 0, deleted }
        }
        // #region sql-summary
        async summary(grouping: ProductGrouping, criteria: ProductCriteria): Promise<ProductSummary[]> {
            const groupBy =
                grouping === 'KIND'
                    ? { key: 'kind' }
                    : grouping === 'CATEGORY'
                      ? { key: { over: (t: typeof PRODUCT) => t.CATEGORY_ID, kind: 'i64' as const } }
                      : grouping === 'SITUATION'
                        ? { key: 'situation' }
                        : undefined
            const rows = await PRODUCT_QUERY.aggregate(
                {
                    groupBy: groupBy as never,
                    measures: {
                        products: Measure.count(),
                        totalPrice: Measure.sum('price'),
                        averagePrice: Measure.avg('price', { scale: 2 }),
                        cheapest: Measure.min('price'),
                        dearest: Measure.max('price'),
                        averageWeightKg: Measure.avg('weightKg', { scale: 3 })
                    },
                    where: (t, q, ctx) => q.where(productConditions(t, criteria, ctx)),
                    projection: criteria?.projection
                },
                options
            )
            return rows.map((row) => ({ key: null, ...row })) as unknown as ProductSummary[]
        }
        // #endregion sql-summary
        // #region sql-bands
        async priceBands(criteria: ProductCriteria, top: number) {
            const where: WhereClause<typeof PRODUCT> = (t, q, ctx) => q.where(productConditions(t, criteria, ctx))
            // ranges of a value: a CASE per row, the bands in their declared order; a product in none, the null group
            const band = Group.ranges('price', {
                'under 20': { to: 20 },
                '20 to 100': { from: 20, to: 100 },
                '100 and up': { from: 100 }
            })
            const bands = await PRODUCT_QUERY.aggregate(
                {
                    groupBy: { kind: 'kind', band },
                    // the value of the row with the lowest price: array_agg(name ORDER BY price)[1]
                    measures: { products: Measure.count(), cheapest: Measure.first('name', 'price') },
                    where
                },
                options
            )
            // a top-N inside each kind: row_number() OVER (PARTITION BY kind ORDER BY price DESC)
            const dearest = await PRODUCT_QUERY.aggregate(
                {
                    groupBy: { kind: 'kind', name: 'name' },
                    measures: { price: Measure.max('price') },
                    orderBy: [{ by: 'kind' }, { by: 'price', desc: true }],
                    limit: top,
                    per: ['kind'],
                    where
                },
                options
            )
            return { bands, dearest } as unknown as { bands: ProductBand[]; dearest: DearProduct[] }
        }
        // #endregion sql-bands
    }
    // #endregion sql-product-repository

    class SqlStockMoveRepository extends StockMoveRepository {
        count(criteria: StockMoveCriteria) {
            return MOVE_QUERY.fetchCount((t, q) => q.where(moveConditions(t, criteria)), options)
        }
        async fetch(criteria: StockMoveCriteria, offset = 0, limit = 0) {
            const rows = await MOVE_QUERY.fetch(
                projectionFrom(criteria?.projection, () => this.newProjection()),
                (t, q) => q.where(moveConditions(t, criteria)),
                {
                    ...options,
                    orderBy: (t) => moveOrdering(t, criteria),
                    offset,
                    limit: RowCap.queryLimit(offset, limit)
                }
            )
            return RowCap.fetched(limit, rows)
        }
        async insert(move: StockMove) {
            move.id ??= await nextval(executor, SQ_STOCK_MOVE)
            move.movedAt ??= new Date()
            const step = insertInto(STOCK_MOVE)
                .set(STOCK_MOVE.ID, move.id)
                .set(STOCK_MOVE.PRODUCT_ID, move.product?.id ?? null)
                .set(STOCK_MOVE.QUANTITY, move.quantity ?? null)
                .set(STOCK_MOVE.MOVED_AT, toUtcLdt(move.movedAt))
                .set(STOCK_MOVE.NOTE, move.note ?? null)
            return (await step.execute(executor)) > 0
        }
        async update(newBean: StockMove, oldBean?: StockMove | null, projection?: StockMove | null) {
            const id = requireKey(newBean?.id, 'update of StockMove')
            projection ??= this.newProjection()
            const step = update(STOCK_MOVE).set(STOCK_MOVE.ID, id)
            let any = false
            if (changed(newBean, oldBean, projection, (m) => m.quantity)) {
                step.set(STOCK_MOVE.QUANTITY, newBean.quantity ?? null)
                any = true
            }
            if (changed(newBean, oldBean, projection, (m) => m.note)) {
                step.set(STOCK_MOVE.NOTE, newBean.note ?? null)
                any = true
            }
            return any && (await step.where(STOCK_MOVE.ID.eq(id)).execute(executor)) > 0
        }
        async delete(criteria: StockMoveCriteria) {
            if (!criteria?.moveId().isSet()) throw new InvalidRequestException('delete of StockMove without the key')
            return deleteFrom(STOCK_MOVE).where(moveConditions(STOCK_MOVE, criteria)).execute(executor)
        }
        // #region sql-totals
        async totals(grouping: StockGrouping, criteria: StockMoveCriteria, minMoves: number): Promise<StockTotals[]> {
            const groupBy =
                grouping === 'MONTH'
                    ? {
                          key: {
                              over: (t: typeof STOCK_MOVE) => sql`to_char(${t.MOVED_AT}, 'YYYY-MM')`,
                              kind: 'str' as const
                          }
                      }
                    : grouping === 'PRODUCT'
                      ? { key: { over: (t: typeof STOCK_MOVE) => t.PRODUCT_ID, kind: 'i64' as const } }
                      : undefined
            const rows = await MOVE_QUERY.aggregate(
                {
                    groupBy: groupBy as never,
                    measures: {
                        moves: Measure.count(),
                        quantityIn: Measure.sum((t) => sql`CASE WHEN ${t.QUANTITY} > 0 THEN ${t.QUANTITY} END`, {
                            kind: 'i64'
                        }),
                        quantityOut: Measure.sum((t) => sql`CASE WHEN ${t.QUANTITY} < 0 THEN ${t.QUANTITY} END`, {
                            kind: 'i64'
                        }),
                        balance: Measure.sum('quantity'),
                        first: Measure.min('movedAt'),
                        last: Measure.max('movedAt')
                    },
                    where: (t, q) => q.where(moveConditions(t, criteria)),
                    having: minMoves > 1 ? (m) => m.moves!.ge(minMoves) : undefined
                },
                options
            )
            return rows.map((row) => ({ key: null, ...row })) as unknown as StockTotals[]
        }
        // #endregion sql-totals
    }

    return {
        categories: new SqlCategoryRepository(),
        tags: new SqlTagRepository(),
        products: new SqlProductRepository(),
        moves: new SqlStockMoveRepository(),
        transactions
    }
}
