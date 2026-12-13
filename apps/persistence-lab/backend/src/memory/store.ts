import {
    InvalidRequestException,
    ProjectionValues,
    Repository,
    type Criterion,
    type QueryAmbient
} from 'wdc-persistence-domain'
import {
    CategoryCriteria,
    CategoryRepository,
    DEFAULT_DAY,
    EXPIRING_WITHIN_DAYS,
    PRODUCT_KINDS,
    ProductCriteria,
    ProductRepository,
    SITUATIONS,
    StockMoveCriteria,
    StockMoveRepository,
    TagCriteria,
    TagRepository,
    type Category,
    type LabRepositories,
    type ListDiff,
    type Product,
    type ProductGrouping,
    type ProductNote,
    type ProductSummary,
    type Situation,
    type StockGrouping,
    type StockMove,
    type StockTotals,
    type Tag
} from 'wdc-persistence-lab-model'
import {
    Measure,
    MemoryCriterionTranslator,
    MemoryOrder,
    MemoryQueryBuilder,
    MemoryTransactionService,
    diffChildren,
    jsonCopy,
    roundDecimal,
    type MemoryChange,
    type MemoryQuery,
    type MemoryQueryContext,
    type SortKey
} from 'wdc-persistence-memory'

import { Recorder } from '../recorder.js'
import type { CategoryRow, LabData, ProductNoteRow, ProductRow, ProductTagRow, StockMoveRow, TagRow } from '../seed.js'

/**
 * The same lab in memory: tables of plain rows, and mappings that declare the same fields as the SQL ones over them.
 *
 * What differs is only where the data is — a stored row and its properties instead of a table and its columns — and
 * who translates the criteria: here the mapping itself, criterion by criterion (`addCriterion`), where on SQL the
 * repository writes the where clause.
 */

const PV = ProjectionValues.INSTANCE
const { asc, desc } = MemoryOrder
const changed = Repository.changed

// #region memory-tables
const tx = new MemoryTransactionService({ onCommit: narrateCommit })

const categories = tx.table<CategoryRow>('category', (r) => r.id)
const tags = tx.table<TagRow>('tag', (r) => r.id).unique('uk_tag_name', (r) => r.name)
const products = tx.table<ProductRow>('product', (r) => r.id).unique('uk_product_sku', (r) => r.sku)
const productTags = tx.table<ProductTagRow, string>('product_tag', (r) => `${r.productId}:${r.tagId}`)
const notes = tx.table<ProductNoteRow, string>('product_note', (r) => `${r.productId}:${r.pos}`)
const moves = tx.table<StockMoveRow>('stock_move', (r) => r.id)

// Indexes, built on demand and kept up to date by the table.
const tagsByProduct = productTags.index((r) => r.productId)
const notesByProduct = notes.index((r) => r.productId)
const movesByProduct = moves.index((r) => r.productId)
// #endregion memory-tables

/** The memory journal: what each commit changed, told to the run that committed it. */
function narrateCommit(changes: readonly MemoryChange[]): void {
    if (changes.length === 0) return
    const counts = new Map<string, number>()
    for (const change of changes) {
        const key = `${change.op} ${change.table}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    Recorder.event(`memory commit: ${[...counts].map(([what, n]) => `${n} × ${what}`).join(', ')}`)
}

export const memoryTransactions = tx

export function loadMemory(data: LabData): void {
    categories.load(data.categories)
    tags.load(data.tags)
    products.load(data.products)
    productTags.load(data.productTags)
    notes.load(data.notes)
    moves.load(data.moves)
}

export function memoryCounts(): Record<string, number> {
    return {
        category: [...categories.rows()].length,
        tag: [...tags.rows()].length,
        product: [...products.rows()].length,
        product_tag: [...productTags.rows()].length,
        product_note: [...notes.rows()].length,
        stock_move: [...moves.rows()].length
    }
}

// #region memory-computed
function translated(en: string | null, pt: string | null, ctx: MemoryQueryContext): string | null {
    if (ctx.hasAmbient() && ctx.ambient.locale === 'pt-BR' && pt) return pt
    return en
}

function addDays(day: string, days: number): string {
    const date = new Date(day + 'T00:00:00Z')
    date.setUTCDate(date.getUTCDate() + days)
    return date.toISOString().slice(0, 10)
}

function situationOf(r: Readonly<ProductRow>, ctx: MemoryQueryContext): Situation {
    const day = ctx.hasAmbient() ? ctx.ambient.day : DEFAULT_DAY
    if (!r.active) return 'INACTIVE'
    if (r.validUntil != null && r.validUntil < day) return 'EXPIRED'
    if (r.validUntil != null && r.validUntil <= addDays(day, EXPIRING_WITHIN_DAYS)) return 'EXPIRING'
    return 'ACTIVE'
}

/** The stock: the product's moves, summed — through the index, as the SQL side joins a derived table. */
function stockOf(r: Readonly<ProductRow>): number {
    let sum = 0
    for (const move of movesByProduct.get(r.id)) sum += move.quantity
    return sum
}
// #endregion memory-computed

// #region memory-orderings
function productOrdering(c: unknown, ctx: MemoryQueryContext): SortKey<ProductRow>[] {
    switch (c instanceof ProductCriteria ? c.orderBy : undefined) {
        case 'NAME':
            return [asc((r) => translated(r.name, r.namePt, ctx)), asc((r) => r.id)]
        case 'PRICE_LOW_FIRST':
            return [asc((r) => Number(r.price)), asc((r) => r.id)]
        case 'PRICE_HIGH_FIRST':
            return [desc((r) => Number(r.price)), asc((r) => r.id)]
        case 'NEWEST_RELEASE':
            return [desc((r) => r.releasedOn), asc((r) => r.id)]
        case 'BEST_RATED':
            return [desc((r) => r.rating), asc((r) => r.id)]
        case 'CATEGORY_NAME':
            return [
                asc((r) => {
                    const category = r.categoryId == null ? undefined : categories.get(r.categoryId)
                    return category ? translated(category.name, category.namePt, ctx) : null
                }),
                asc((r) => r.id)
            ]
        case 'STOCK_LOW_FIRST':
            return [asc(stockOf), asc((r) => r.id)]
        default:
            return [asc((r) => r.id)]
    }
}
// #endregion memory-orderings

// #region memory-mappings
// prettier-ignore
const TAG: MemoryQuery<Tag, TagRow> = new MemoryQueryBuilder<Tag, TagRow>()
    .setTable(tags)
    .setOrdering(() => [asc((r) => r.name), asc((r) => r.id)])
    .addI64('id',   (r) => r.id)
    .addStr('name', (r) => r.name)
    .addKeyCriterion('tagId', (r) => r.id)
    .addCriterion   ('name',  (r) => r.name)
    .build()

// prettier-ignore
const NOTE: MemoryQuery<ProductNote, ProductNoteRow> = new MemoryQueryBuilder<ProductNote, ProductNoteRow>()
    .setTable(notes)
    .setOrdering(() => [asc((r) => r.pos)])
    .addI32('pos',  (r) => r.pos)
    .addStr('text', (r, ctx) => translated(r.text, r.textPt, ctx))
    .build()

// prettier-ignore
const CATEGORY: MemoryQuery<Category, CategoryRow> = new MemoryQueryBuilder<Category, CategoryRow>()
    .setTable(categories)
    .setOrdering((c, ctx) => c instanceof CategoryCriteria && c.orderBy === 'NAME'
        ? [asc((r) => translated(r.name, r.namePt, ctx)), asc((r) => r.id)]
        : [asc((r) => r.id)])
    .addI64('id',   (r) => r.id)
    .addStr('name', (r, ctx) => translated(r.name, r.namePt, ctx))
    .addKeyCriterion('categoryId', (r) => r.id)
    .addCriterion   ('name',       (r, ctx) => translated(r.name, r.namePt, ctx))
    .addCriterion   ('parentId',   (r) => r.parentId)
    .lazy((qb) => qb
        .addBeanField    ('parent',   CATEGORY, { parent: (r) => r.parentId, child: (r) => r.id },         (k) => k.addI64('id', (r) => r.parentId))
        .addBeanListField('products', PRODUCT,  { parent: (r) => r.id,       child: (r) => r.categoryId }))
    .build()

// prettier-ignore
const MOVE: MemoryQuery<StockMove, StockMoveRow> = new MemoryQueryBuilder<StockMove, StockMoveRow>()
    .setTable(moves)
    .setOrdering((c): SortKey<StockMoveRow>[] => {
        switch (c instanceof StockMoveCriteria ? c.orderBy : undefined) {
            case 'NEWEST_FIRST':  return [desc((r) => r.movedAt), desc((r) => r.id)]
            case 'LARGEST_FIRST': return [desc((r) => r.quantity), asc((r) => r.id)]
            default:              return [asc((r) => r.movedAt), asc((r) => r.id)]
        }
    })
    .addI64('id',       (r) => r.id)
    .addI32('quantity', (r) => r.quantity)
    .addLdt('movedAt',  (r) => r.movedAt)
    .addStr('note',     (r) => r.note)
    .addKeyCriterion('moveId',    (r) => r.id)
    .addCriterion   ('productId', (r) => r.productId)
    .addCriterion   ('quantity',  (r) => r.quantity)
    .addCriterion   ('movedAt',   (r) => r.movedAt)
    .lazy((qb) => qb
        .addBeanField('product', PRODUCT, { parent: (r) => r.productId, child: (r) => r.id }, (k) => k.addI64('id', (r) => r.productId)))
    .build()

// prettier-ignore
const PRODUCT: MemoryQuery<Product, ProductRow> = new MemoryQueryBuilder<Product, ProductRow>()
    .setTable(products)
    .setOrdering(productOrdering)
    .addI64 ('id',         (r) => r.id)
    .addStr ('sku',        (r) => r.sku)
    .addStr ('name',       (r, ctx) => translated(r.name, r.namePt, ctx))
    .addEnm ('kind',       PRODUCT_KINDS, (r) => r.kind)
    .addDec ('price',      (r) => r.price)
    .addF64 ('weightKg',   (r) => r.weightKg)
    .addI32 ('rating',     (r) => r.rating)
    .addBit ('active',     (r) => r.active)
    .addDate('releasedOn', (r) => r.releasedOn)
    .addDate('validUntil', (r) => r.validUntil)
    .addOdt ('createdAt',  (r) => r.createdAt)
    .addLdt ('updatedAt',  (r) => r.updatedAt)
    .addBin ('thumbnail',  (r) => r.thumbnail)
    .addJson('attributes', (r) => r.attributes)
    .addEnm ('situation',  SITUATIONS, situationOf)
    .addI32 ('stock',      stockOf)
    .addValueListField('tagIds', { table: productTags, value: (r) => r.tagId, kind: 'i64', where: { parent: (r) => r.id, child: (r) => r.productId }, orderBy: (r) => r.tagId })
    .addKeyCriterion('productId',  (r) => r.id)
    .addCriterion   ('sku',        (r) => r.sku)
    .addCriterion   ('name',       (r, ctx) => translated(r.name, r.namePt, ctx))
    .addCriterionAny('text',       [(r) => r.name, (r) => r.namePt])
    .addCriterion   ('kind',       (r) => r.kind)
    .addCriterion   ('price',      (r) => Number(r.price))
    .addCriterion   ('weightKg',   (r) => r.weightKg)
    .addCriterion   ('rating',     (r) => r.rating)
    .addCriterion   ('active',     (r) => r.active)
    .addCriterion   ('releasedOn', (r) => r.releasedOn)
    .addCriterion   ('createdAt',  (r) => r.createdAt)
    .addCriterion   ('categoryId', (r) => r.categoryId)
    .addCriterion   ('situation',  situationOf)
    .addCriterion   ('stock',      stockOf)
    .addCriterionCondition('tagId', (criterion: Criterion<unknown, unknown>) => {
        // Not a column of the product: the products holding the tag, through the index.
        const onTag = MemoryCriterionTranslator.translate((r: ProductTagRow) => r.tagId, criterion)
        return onTag && ((row) => tagsByProduct.get(row.id).some(onTag))
    })
    .lazy((qb) => qb
        .addBeanField    ('category',    CATEGORY, { parent: (r) => r.categoryId,    child: (r) => r.id }, (k) => k.addI64('id', (r) => r.categoryId))
        .addBeanField    ('replacement', PRODUCT,  { parent: (r) => r.replacementId, child: (r) => r.id }, (k) => k.addI64('id', (r) => r.replacementId))
        .addBeanSetField ('tags',        TAG,      (p, t) => tagsByProduct.get(p.id).some((pt) => pt.tagId === t.id))
        .addBeanListField('notes',       NOTE,     { parent: (r) => r.id, child: (r) => r.productId })
        .addBeanListField('moves',       MOVE,     { parent: (r) => r.id, child: (r) => r.productId }))
    .build()
// #endregion memory-mappings

function projectionFrom<B extends { id?: number }>(projection: B | undefined, fallback: () => B): B {
    return projection ? { ...projection, id: projection.id ?? PV.i64 } : fallback()
}

function requireKey(id: number | null | undefined, what: string): number {
    if (id == null) throw new InvalidRequestException(`${what} without the key (id)`)
    return id
}

/**
 * What SQL refuses by its column types, memory checks by hand: here the repository is the last line, so it keeps
 * the same rules — and answers with the same exceptions `DataGuard` translates the database's errors into.
 */
function checkProduct(product: Product): void {
    if (product.sku != null && product.sku.length > 12) {
        throw new InvalidRequestException('value too long for type character varying(12)')
    }
    if (product.price != null && !Number.isFinite(Number(product.price))) {
        throw new InvalidRequestException(`a number must be finite: ${product.price}`)
    }
}

/** `NUMERIC(12, 2)`, as the SQL column records it. */
function priceOf(price: string | null | undefined): string | null {
    if (price == null) return null
    const rounded = roundDecimal(Number(price), 2)
    return rounded == null ? null : Number(rounded).toFixed(2)
}

export function createMemoryRepositories(ambient: QueryAmbient): LabRepositories {
    const options = { ambient }

    class MemoryCategoryRepository extends CategoryRepository {
        async count(criteria: CategoryCriteria) {
            return CATEGORY.count(criteria, { ...options, projection: criteria?.projection })
        }
        async fetch(criteria: CategoryCriteria, offset = 0, limit = 0) {
            return CATEGORY.fetch(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                {
                    ...options,
                    offset,
                    limit
                }
            )
        }
        async insert(category: Category) {
            category.id ??= categories.nextId()
            categories.insert({
                id: category.id,
                name: category.name ?? '',
                namePt: null,
                parentId: category.parent?.id ?? null
            })
            return true
        }
        async update(newBean: Category, oldBean?: Category | null, projection?: Category | null) {
            const id = requireKey(newBean?.id, 'update of Category')
            projection ??= this.newProjection()
            const set: Partial<CategoryRow> = {}
            if (changed(newBean, oldBean, projection, (c) => c.name)) {
                if (ambient.locale === 'pt-BR') set.namePt = newBean.name ?? null
                else set.name = newBean.name ?? ''
            }
            if (changed(newBean, oldBean, projection, (c) => c.parent?.id)) set.parentId = newBean.parent?.id ?? null
            return Object.keys(set).length > 0 && categories.patch(id, set)
        }
        async delete(criteria: CategoryCriteria) {
            if (!criteria?.categoryId().isSet()) throw new InvalidRequestException('delete of Category without the key')
            let n = 0
            for (const row of CATEGORY.rows(criteria, null, options)) if (categories.delete(row.id)) n++
            return n
        }
    }

    class MemoryTagRepository extends TagRepository {
        async count(criteria: TagCriteria) {
            return TAG.count(criteria, options)
        }
        async fetch(criteria: TagCriteria, offset = 0, limit = 0) {
            return TAG.fetch(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                {
                    ...options,
                    offset,
                    limit
                }
            )
        }
        async insert(tag: Tag) {
            tag.id ??= tags.nextId()
            tags.insert({ id: tag.id, name: tag.name ?? '' })
            return true
        }
        async update(newBean: Tag, oldBean?: Tag | null, projection?: Tag | null) {
            const id = requireKey(newBean?.id, 'update of Tag')
            if (!changed(newBean, oldBean, projection ?? this.newProjection(), (t) => t.name)) return false
            return tags.patch(id, { name: newBean.name ?? '' })
        }
        async delete(criteria: TagCriteria) {
            if (!criteria?.tagId().isSet()) throw new InvalidRequestException('delete of Tag without the key')
            let n = 0
            for (const row of TAG.rows(criteria, null, options)) {
                productTags.deleteWhere((pt) => pt.tagId === row.id)
                if (tags.delete(row.id)) n++
            }
            return n
        }
    }

    class MemoryProductRepository extends ProductRepository {
        async count(criteria: ProductCriteria) {
            return PRODUCT.count(criteria, { ...options, projection: criteria?.projection })
        }
        async fetch(criteria: ProductCriteria, offset = 0, limit = 0) {
            return PRODUCT.fetch(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                {
                    ...options,
                    offset,
                    limit
                }
            )
        }
        // #region memory-fetch-and-count
        async fetchAndCount(criteria: ProductCriteria, offset = 0, limit = 0) {
            // One pass: the matching rows are found and ordered once, counted, and only the slice is projected.
            return PRODUCT.fetchAndCount(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                {
                    ...options,
                    offset,
                    limit
                }
            )
        }
        // #endregion memory-fetch-and-count
        async insert(product: Product) {
            checkProduct(product)
            product.id ??= products.nextId()
            product.createdAt ??= new Date()
            const price = priceOf(product.price)
            products.insert({
                id: product.id,
                sku: product.sku ?? '',
                name: product.name ?? '',
                namePt: ambient.locale === 'pt-BR' ? (product.name ?? null) : null,
                kind: product.kind ?? 'GOOD',
                price: price ?? '0.00',
                weightKg: product.weightKg ?? null,
                rating: product.rating ?? null,
                active: product.active ?? true,
                releasedOn: product.releasedOn ?? null,
                validUntil: product.validUntil ?? null,
                createdAt: product.createdAt,
                updatedAt: product.updatedAt ?? null,
                thumbnail: product.thumbnail ?? null,
                attributes: jsonCopy(product.attributes ?? null),
                categoryId: product.category?.id ?? null,
                replacementId: product.replacement?.id ?? null
            })
            product.price = price ?? undefined
            return true
        }
        async update(newBean: Product, oldBean?: Product | null, projection?: Product | null) {
            const id = requireKey(newBean?.id, 'update of Product')
            checkProduct(newBean)
            if (projection == null) {
                projection = this.newProjection()
                oldBean ??= {}
            }
            const set: Partial<ProductRow> = {}
            const write = <V>(getter: (p: Product) => V, apply: () => void) => {
                if (changed(newBean, oldBean, projection, getter)) apply()
            }
            write(
                (p) => p.sku,
                () => (set.sku = newBean.sku ?? '')
            )
            write(
                (p) => p.name,
                () => {
                    if (ambient.locale === 'pt-BR') set.namePt = newBean.name ?? null
                    else set.name = newBean.name ?? ''
                }
            )
            write(
                (p) => p.kind,
                () => (set.kind = newBean.kind ?? 'GOOD')
            )
            write(
                (p) => p.price,
                () => (set.price = priceOf(newBean.price) ?? '0.00')
            )
            write(
                (p) => p.weightKg,
                () => (set.weightKg = newBean.weightKg ?? null)
            )
            write(
                (p) => p.rating,
                () => (set.rating = newBean.rating ?? null)
            )
            write(
                (p) => p.active,
                () => (set.active = newBean.active ?? true)
            )
            write(
                (p) => p.releasedOn,
                () => (set.releasedOn = newBean.releasedOn ?? null)
            )
            write(
                (p) => p.validUntil,
                () => (set.validUntil = newBean.validUntil ?? null)
            )
            write(
                (p) => p.attributes,
                () => (set.attributes = jsonCopy(newBean.attributes ?? null))
            )
            write(
                (p) => p.category?.id,
                () => (set.categoryId = newBean.category?.id ?? null)
            )
            write(
                (p) => p.replacement?.id,
                () => (set.replacementId = newBean.replacement?.id ?? null)
            )
            if (Object.keys(set).length === 0) return false
            set.updatedAt = new Date()
            return products.patch(id, set)
        }
        async delete(criteria: ProductCriteria) {
            if (!criteria?.productId().isSet()) throw new InvalidRequestException('delete of Product without the key')
            let n = 0
            for (const row of PRODUCT.rows(criteria, null, options)) {
                productTags.deleteWhere((r) => r.productId === row.id)
                notes.deleteWhere((r) => r.productId === row.id)
                moves.deleteWhere((r) => r.productId === row.id)
                if (products.delete(row.id)) n++
            }
            return n
        }
        // #region memory-replace-notes
        async replaceNotes(productId: number, wanted: readonly ProductNote[]): Promise<ListDiff> {
            requireKey(productId, 'notes of a product')
            const stored = [...notesByProduct.get(productId)].sort((a, b) => a.pos - b.pos)
            // The same positional diff as SQL; here `write` returns the whole row, and keeps the other language's
            // text by copying it from the stored one.
            return diffChildren({
                table: notes,
                oldRows: stored,
                newItems: wanted,
                write: (note, index, old): ProductNoteRow => ({
                    productId,
                    pos: index + 1,
                    text: ambient.locale === 'pt-BR' ? (old?.text ?? note.text ?? '') : (note.text ?? ''),
                    textPt: ambient.locale === 'pt-BR' ? (note.text ?? null) : (old?.textPt ?? null)
                })
            })
        }
        // #endregion memory-replace-notes
        async setTags(productId: number, tagIds: readonly number[]): Promise<ListDiff> {
            requireKey(productId, 'tags of a product')
            const had = new Set(tagsByProduct.get(productId).map((r) => r.tagId))
            const wanted = new Set(tagIds)
            const added = [...wanted].filter((id) => !had.has(id))
            let deleted = 0
            for (const tagId of had) {
                if (!wanted.has(tagId) && productTags.delete(`${productId}:${tagId}`)) deleted++
            }
            const inserted = productTags.insertAll(added.map((tagId) => ({ productId, tagId })))
            return { inserted, updated: 0, deleted }
        }
        // #region memory-summary
        async summary(grouping: ProductGrouping, criteria: ProductCriteria): Promise<ProductSummary[]> {
            const groupBy =
                grouping === 'KIND'
                    ? { key: 'kind' }
                    : grouping === 'CATEGORY'
                      ? { key: { over: (r: ProductRow) => r.categoryId, kind: 'i64' as const } }
                      : grouping === 'SITUATION'
                        ? { key: 'situation' }
                        : undefined
            const rows = PRODUCT.aggregate(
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
                    where: criteria,
                    projection: criteria?.projection
                },
                options
            )
            return rows.map((row) => ({ key: null, ...row })) as unknown as ProductSummary[]
        }
        // #endregion memory-summary
    }

    class MemoryStockMoveRepository extends StockMoveRepository {
        async count(criteria: StockMoveCriteria) {
            return MOVE.count(criteria, options)
        }
        async fetch(criteria: StockMoveCriteria, offset = 0, limit = 0) {
            return MOVE.fetch(
                criteria,
                projectionFrom(criteria?.projection, () => this.newProjection()),
                {
                    ...options,
                    offset,
                    limit
                }
            )
        }
        async insert(move: StockMove) {
            move.id ??= moves.nextId()
            move.movedAt ??= new Date()
            moves.insert({
                id: move.id,
                productId: move.product?.id as number,
                quantity: move.quantity as number,
                movedAt: move.movedAt,
                note: move.note ?? null
            })
            return true
        }
        async update(newBean: StockMove, oldBean?: StockMove | null, projection?: StockMove | null) {
            const id = requireKey(newBean?.id, 'update of StockMove')
            projection ??= this.newProjection()
            const set: Partial<StockMoveRow> = {}
            if (changed(newBean, oldBean, projection, (m) => m.quantity)) set.quantity = newBean.quantity as number
            if (changed(newBean, oldBean, projection, (m) => m.note)) set.note = newBean.note ?? null
            return Object.keys(set).length > 0 && moves.patch(id, set)
        }
        async delete(criteria: StockMoveCriteria) {
            if (!criteria?.moveId().isSet()) throw new InvalidRequestException('delete of StockMove without the key')
            let n = 0
            for (const row of MOVE.rows(criteria, null, options)) if (moves.delete(row.id)) n++
            return n
        }
        // #region memory-totals
        async totals(grouping: StockGrouping, criteria: StockMoveCriteria, minMoves: number): Promise<StockTotals[]> {
            const groupBy =
                grouping === 'MONTH'
                    ? { key: { over: (r: StockMoveRow) => r.movedAt.toISOString().slice(0, 7), kind: 'str' as const } }
                    : grouping === 'PRODUCT'
                      ? { key: { over: (r: StockMoveRow) => r.productId, kind: 'i64' as const } }
                      : undefined
            const rows = MOVE.aggregate(
                {
                    groupBy: groupBy as never,
                    measures: {
                        moves: Measure.count(),
                        quantityIn: Measure.sum((r) => (r.quantity > 0 ? r.quantity : null), { kind: 'i64' }),
                        quantityOut: Measure.sum((r) => (r.quantity < 0 ? r.quantity : null), { kind: 'i64' }),
                        balance: Measure.sum('quantity'),
                        first: Measure.min('movedAt'),
                        last: Measure.max('movedAt')
                    },
                    where: criteria,
                    having: minMoves > 1 ? (m) => (m.moves as number) >= minMoves : undefined
                },
                options
            )
            return rows.map((row) => ({ key: null, ...row })) as unknown as StockTotals[]
        }
        // #endregion memory-totals
    }

    return {
        categories: new MemoryCategoryRepository(),
        tags: new MemoryTagRepository(),
        products: new MemoryProductRepository(),
        moves: new MemoryStockMoveRepository(),
        transactions: tx
    }
}
