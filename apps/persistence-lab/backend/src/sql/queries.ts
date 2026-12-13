import {
    Column,
    CriterionTranslator,
    DerivedTable,
    JsonJoin,
    JsonQueryBuilder,
    exists,
    noCondition,
    select,
    selectOne,
    sql,
    val,
    type Condition,
    type Field,
    type JsonChildQueryBuilder,
    type JsonQuery,
    type QueryContext,
    type SortField,
    type SqlExecutor
} from 'wdc-persistence-sql'
import {
    CategoryCriteria,
    DEFAULT_DAY,
    EXPIRING_WITHIN_DAYS,
    PRODUCT_KINDS,
    ProductCriteria,
    SITUATIONS,
    StockMoveCriteria,
    TagCriteria,
    type Category,
    type Product,
    type ProductNote,
    type StockMove,
    type Tag
} from 'wdc-persistence-lab-model'

import {
    CATEGORY,
    CategoryTable,
    PRODUCT,
    PRODUCT_NOTE,
    PRODUCT_TAG,
    ProductNoteTable,
    ProductTable,
    STOCK_MOVE,
    StockMoveTable,
    TAG,
    TagTable
} from '../schema.js'

/**
 * The SQL mappings: bean ↔ table, declared once per entity.
 *
 * Each field is one line: its name on the bean, and the column — or the expression — it reads. A query built from a
 * mapping selects only the fields its projection sets, and the database answers each row as one JSON text, shaped
 * like the bean. Relations are declared in `lazy`, because these mappings refer to each other.
 *
 * The where clauses, orderings and the criteria of relations are here too: a mapping's relation to another entity
 * filters it with that entity's own conditions (`applyConditions`).
 */

let executor: SqlExecutor | undefined

/** The executor every mapping runs on: PGlite's session, in the current transaction or outside one (see `database.ts`). */
export function useExecutor(value: SqlExecutor): void {
    executor = value
}

function currentExecutor(): SqlExecutor {
    if (!executor) throw new Error('the lab database is not open')
    return executor
}

// #region translated
/**
 * A translated text: the column of the request's language when it holds a text, the English one otherwise. The
 * ambient values decide it — the mapping itself is static, shared by every request.
 */
export function translated(en: Field<string>, pt: Field<string | null>, ctx: QueryContext): Field<string> {
    if (ctx.hasAmbient() && ctx.ambient.locale === 'pt-BR') {
        return sql<string>`COALESCE(NULLIF(${pt}, ''), ${en})`
    }
    return en
}
// #endregion translated

// #region situation
/** Computed by the database from the row and the request's reference day. */
export function situationOf(t: ProductTable, ctx: QueryContext): Field<string> {
    const day = ctx.hasAmbient() ? ctx.ambient.day : DEFAULT_DAY
    const limit = addDays(day, EXPIRING_WITHIN_DAYS)
    return sql<string>`CASE
        WHEN NOT ${t.ACTIVE} THEN 'INACTIVE'
        WHEN ${t.VALID_UNTIL} < CAST(${val(day)} AS DATE) THEN 'EXPIRED'
        WHEN ${t.VALID_UNTIL} <= CAST(${val(limit)} AS DATE) THEN 'EXPIRING'
        ELSE 'ACTIVE' END`
}
// #endregion situation

function addDays(day: string, days: number): string {
    const date = new Date(day + 'T00:00:00Z')
    date.setUTCDate(date.getUTCDate() + days)
    return date.toISOString().slice(0, 10)
}

// #region joins
/**
 * Joins on demand. A sort key on another table, or a sum over a child table, written as a correlated subquery runs
 * once per row. A `JsonJoin` reads the other side once, and only in the statements that ask for it: a column
 * getter, a condition or an ordering calls `ctx.join(t, JOIN)`, and the join is added to the select that reads `t`.
 */
export const CATEGORY_JOIN = new JsonJoin('category', (t: ProductTable, _ctx, alias) => {
    const c = CATEGORY.as(alias)
    return { table: c, on: c.ID.eq(t.CATEGORY_ID) }
})

/** The stock of each product: `stock_move` summed once, as a derived table grouped by product. */
class StockSums extends DerivedTable {
    readonly PRODUCT_ID = new Column<number>(this, 'product_id')
    readonly QUANTITY = new Column<number | null>(this, 'quantity')
}

export const STOCK_JOIN = new JsonJoin('stock', (t: ProductTable, _ctx, alias) => {
    const m = STOCK_MOVE.as(`${alias}_m`)
    const sums = new StockSums(
        select(m.PRODUCT_ID.as('product_id'), sql`sum(${m.QUANTITY})`.as('quantity'))
            .from(m)
            .groupBy(m.PRODUCT_ID),
        alias
    )
    return { table: sums, on: sums.PRODUCT_ID.eq(t.ID) }
})

export function stockOf(t: ProductTable, ctx: QueryContext): Field<number> {
    return sql<number>`COALESCE(${ctx.join(t, STOCK_JOIN).QUANTITY}, 0)`
}
// #endregion joins

// #region conditions
/** The criteria of a product as a condition, field by field. */
export function productConditions(
    t: ProductTable,
    c: ProductCriteria | null | undefined,
    ctx: QueryContext
): Condition {
    if (c == null) return noCondition()
    const { translate } = CriterionTranslator

    // Not a column of the product: the products holding the tag.
    let tagged: Condition | null = null
    if (c.tagId().isSet()) {
        const pt = PRODUCT_TAG.as('p_tagged')
        const onTag = translate(pt.TAG_ID, c.tagId())
        if (onTag) tagged = exists(selectOne().from(pt).where(pt.PRODUCT_ID.eq(t.ID)).and(onTag))
    }

    return CriterionTranslator.and([
        translate(t.ID, c.productId()),
        translate(t.SKU, c.sku()),
        translate(translated(t.NAME, t.NAME_PT, ctx), c.name()),
        // One criterion over two columns: a name in either language.
        CriterionTranslator.translateAny([t.NAME, t.NAME_PT] as Field<string>[], c.text()),
        translate(t.KIND, c.kind()),
        translate(t.PRICE, c.price()),
        translate(t.WEIGHT_KG, c.weightKg()),
        translate(t.RATING, c.rating()),
        translate(t.ACTIVE, c.active()),
        translate(t.RELEASED_ON, c.releasedOn()),
        translate(t.CREATED_AT, c.createdAt()),
        translate(t.CATEGORY_ID, c.categoryId()),
        tagged,
        c.situation().isSet() ? translate(situationOf(t, ctx), c.situation()) : null,
        // Joined on demand: only a request that filters by stock reads stock_move.
        c.stock().isSet() ? translate(stockOf(t, ctx), c.stock()) : null,
        CriterionTranslator.anyOf(c.anyOf(), (group) => productConditions(t, group, ctx))
    ])
}

export function categoryConditions(
    t: CategoryTable,
    c: CategoryCriteria | null | undefined,
    ctx: QueryContext
): Condition {
    if (c == null) return noCondition()
    return CriterionTranslator.and([
        CriterionTranslator.translate(t.ID, c.categoryId()),
        CriterionTranslator.translate(translated(t.NAME, t.NAME_PT, ctx), c.name()),
        CriterionTranslator.translate(t.PARENT_ID, c.parentId()),
        CriterionTranslator.anyOf(c.anyOf(), (group) => categoryConditions(t, group, ctx))
    ])
}

export function tagConditions(t: TagTable, c: TagCriteria | null | undefined): Condition {
    if (c == null) return noCondition()
    return CriterionTranslator.and([
        CriterionTranslator.translate(t.ID, c.tagId()),
        CriterionTranslator.translate(t.NAME, c.name())
    ])
}

export function moveConditions(t: StockMoveTable, c: StockMoveCriteria | null | undefined): Condition {
    if (c == null) return noCondition()
    return CriterionTranslator.and([
        CriterionTranslator.translate(t.ID, c.moveId()),
        CriterionTranslator.translate(t.PRODUCT_ID, c.productId()),
        CriterionTranslator.translate(t.QUANTITY, c.quantity()),
        CriterionTranslator.translate(t.MOVED_AT, c.movedAt()),
        CriterionTranslator.anyOf(c.anyOf(), (group) => moveConditions(t, group))
    ])
}
// #endregion conditions

// #region orderings
export function productOrdering(t: ProductTable, c: unknown, ctx: QueryContext): SortField[] {
    switch (c instanceof ProductCriteria ? c.orderBy : undefined) {
        case 'NAME':
            return [translated(t.NAME, t.NAME_PT, ctx).asc(), t.ID.asc()]
        case 'PRICE_LOW_FIRST':
            return [t.PRICE.asc(), t.ID.asc()]
        case 'PRICE_HIGH_FIRST':
            return [t.PRICE.desc(), t.ID.asc()]
        case 'NEWEST_RELEASE':
            return [t.RELEASED_ON.desc(), t.ID.asc()]
        case 'BEST_RATED':
            return [t.RATING.desc(), t.ID.asc()]
        case 'CATEGORY_NAME': {
            // Another table's column as the sort key: joined on demand.
            const category = ctx.join(t, CATEGORY_JOIN)
            return [translated(category.NAME, category.NAME_PT, ctx).asc(), t.ID.asc()]
        }
        case 'STOCK_LOW_FIRST':
            return [stockOf(t, ctx).asc(), t.ID.asc()]
        default:
            return [t.ID.asc()]
    }
}

export function categoryOrdering(t: CategoryTable, c: unknown, ctx: QueryContext): SortField[] {
    return c instanceof CategoryCriteria && c.orderBy === 'NAME'
        ? [translated(t.NAME, t.NAME_PT, ctx).asc(), t.ID.asc()]
        : [t.ID.asc()]
}

export function moveOrdering(t: StockMoveTable, c: unknown): SortField[] {
    switch (c instanceof StockMoveCriteria ? c.orderBy : undefined) {
        case 'NEWEST_FIRST':
            return [t.MOVED_AT.desc(), t.ID.desc()]
        case 'LARGEST_FIRST':
            return [t.QUANTITY.desc(), t.ID.asc()]
        default:
            return [t.MOVED_AT.asc(), t.ID.asc()]
    }
}
// #endregion orderings

/** The conditions of the criteria a relation carries (`cq.criteria`), when they are of the entity's type. */
function childConditions<C, T extends ProductTable | CategoryTable | TagTable | StockMoveTable>(
    type: new () => C,
    conditions: (t: T, c: C, ctx: QueryContext) => Condition
) {
    return (cq: JsonChildQueryBuilder<unknown, T>): Condition =>
        cq.criteria instanceof type ? conditions(cq.child, cq.criteria, cq.ctx) : noCondition()
}

// #region mappings
// prettier-ignore
export const TAG_QUERY: JsonQuery<Tag, TagTable> = new JsonQueryBuilder<Tag, TagTable>()
    .setAlias('tg')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => TAG.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering((t) => [t.NAME.asc(), t.ID.asc()])
    .addI64('id',   (t) => t.ID)
    .addStr('name', (t) => t.NAME)
    .build()
export const TAGS = {
    QUERY: TAG_QUERY,
    applyConditions: childConditions<TagCriteria, TagTable>(TagCriteria, tagConditions)
}

// prettier-ignore
export const NOTE_QUERY: JsonQuery<ProductNote, ProductNoteTable> = new JsonQueryBuilder<ProductNote, ProductNoteTable>()
    .setAlias('pn')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => PRODUCT_NOTE.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering((t) => [t.POS.asc()])
    .addI32('pos',  (t) => t.POS)
    .addStr('text', (t, ctx) => translated(t.TEXT, t.TEXT_PT, ctx))
    .build()

// prettier-ignore
export const CATEGORY_QUERY: JsonQuery<Category, CategoryTable> = new JsonQueryBuilder<Category, CategoryTable>()
    .setAlias('c')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => CATEGORY.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering(categoryOrdering)
    .addI64('id',   (t) => t.ID)
    .addStr('name', (t, ctx) => translated(t.NAME, t.NAME_PT, ctx))
    .lazy((qb) => qb
        .addBeanField    ('parent',   CATEGORIES, (cq) => cq.child.ID.eq(cq.parent.PARENT_ID), (k) => k.addI64('id', (t) => t.PARENT_ID))
        .addBeanListField('products', PRODUCTS,   (cq) => cq.child.CATEGORY_ID.eq(cq.parent.ID)))
    .build()
export const CATEGORIES = {
    QUERY: CATEGORY_QUERY,
    applyConditions: childConditions<CategoryCriteria, CategoryTable>(CategoryCriteria, categoryConditions)
}

// prettier-ignore
export const MOVE_QUERY: JsonQuery<StockMove, StockMoveTable> = new JsonQueryBuilder<StockMove, StockMoveTable>()
    .setAlias('m')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => STOCK_MOVE.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering(moveOrdering)
    .addI64('id',       (t) => t.ID)
    .addI32('quantity', (t) => t.QUANTITY)
    .addLdt('movedAt',  (t) => t.MOVED_AT)
    .addStr('note',     (t) => t.NOTE)
    .lazy((qb) => qb
        .addBeanField('product', PRODUCTS, (cq) => cq.child.ID.eq(cq.parent.PRODUCT_ID), (k) => k.addI64('id', (t) => t.PRODUCT_ID)))
    .build()
export const MOVES = {
    QUERY: MOVE_QUERY,
    applyConditions: childConditions<StockMoveCriteria, StockMoveTable>(StockMoveCriteria, (t, c) =>
        moveConditions(t, c)
    )
}

// prettier-ignore
export const PRODUCT_QUERY: JsonQuery<Product, ProductTable> = new JsonQueryBuilder<Product, ProductTable>()
    .setAlias('p')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => PRODUCT.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering(productOrdering)
    .addI64 ('id',          (t) => t.ID)
    .addStr ('sku',         (t) => t.SKU)
    .addStr ('name',        (t, ctx) => translated(t.NAME, t.NAME_PT, ctx))
    .addEnm ('kind',        PRODUCT_KINDS, (t) => t.KIND)
    .addDec ('price',       (t) => t.PRICE)
    .addF64 ('weightKg',    (t) => t.WEIGHT_KG)
    .addI32 ('rating',      (t) => t.RATING)
    .addBit ('active',      (t) => t.ACTIVE)
    .addDate('releasedOn',  (t) => t.RELEASED_ON)
    .addDate('validUntil',  (t) => t.VALID_UNTIL)
    .addOdt ('createdAt',   (t) => t.CREATED_AT)
    .addLdt ('updatedAt',   (t) => t.UPDATED_AT)
    .addBin ('thumbnail',   (t) => t.THUMBNAIL)
    .addJson('attributes',  (t) => t.ATTRIBUTES)
    .addEnm ('situation',   SITUATIONS, (t, ctx) => situationOf(t, ctx))
    .addI32 ('stock',       (t, ctx) => stockOf(t, ctx))
    .addValueListField('tagIds', { table: PRODUCT_TAG, value: (pt) => pt.TAG_ID, kind: 'i64', where: (cq) => cq.child.PRODUCT_ID.eq(cq.parent.ID), orderBy: (pt) => pt.TAG_ID })
    .lazy((qb) => qb
        .addBeanField    ('category',    CATEGORIES, (cq) => cq.child.ID.eq(cq.parent.CATEGORY_ID),    (k) => k.addI64('id', (t) => t.CATEGORY_ID))
        .addBeanField    ('replacement', PRODUCTS,   (cq) => cq.child.ID.eq(cq.parent.REPLACEMENT_ID), (k) => k.addI64('id', (t) => t.REPLACEMENT_ID))
        .addBeanSetField ('tags',        TAGS,       (cq) => exists(selectOne().from(PRODUCT_TAG.as('ptg')).where(PRODUCT_TAG.as('ptg').PRODUCT_ID.eq(cq.parent.ID)).and(PRODUCT_TAG.as('ptg').TAG_ID.eq(cq.child.ID))))
        .addBeanListField('notes',       NOTE_QUERY, (cq) => cq.child.PRODUCT_ID.eq(cq.parent.ID))
        .addBeanListField('moves',       MOVES,      (cq) => cq.child.PRODUCT_ID.eq(cq.parent.ID)))
    .build()
export const PRODUCTS = {
    QUERY: PRODUCT_QUERY,
    applyConditions: childConditions<ProductCriteria, ProductTable>(ProductCriteria, productConditions)
}
// #endregion mappings
