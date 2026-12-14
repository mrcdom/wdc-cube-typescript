import {
    Group,
    InvalidRequestException,
    Measure,
    RowCap,
    type AggregateRow,
    type DistinctValuesOptions,
    type QueryAmbient,
    type StreamOptions
} from 'wdc-persistence-domain'
import {
    DocElementBuilder,
    DocMappingBuilder,
    EsCriterionTranslator as T,
    type DocQuery,
    type DocSort,
    type EsExecutor,
    type EsQuery
} from 'wdc-persistence-elastic'
import {
    ProductCriteria,
    ProductSearchRepository,
    type ProductDoc,
    type ProductFacet,
    type ProductNote,
    type SearchEngine
} from 'wdc-persistence-lab-model'

/**
 * The products in the search index: one document per product, written from the SQL rows (`indexer.ts`), read by a
 * repository over a `DocQuery` — the same one on Orama and on Elasticsearch.
 */

export const PRODUCT_INDEX = 'products'

/** The document as the index holds it: both languages, the category's and the tags' names copied in. */
export interface ProductDocument {
    id?: number
    sku?: string
    name?: string
    name_pt?: string
    kind?: string
    price?: string
    rating?: number | null
    active?: boolean
    released_on?: string | null
    category_id?: number | null
    category?: string | null
    category_pt?: string | null
    tags?: string[]
    notes?: { pos?: number; text?: string; text_pt?: string }[]
}

// #region document-mapping
/**
 * The writer's mapping: every field of the document, as it is stored. It declares the index (`createIndex`) and
 * writes the documents (`bulk`).
 */
export function documentMapping(executor: () => EsExecutor): DocQuery<ProductDocument> {
    const NOTE = new DocElementBuilder<NonNullable<ProductDocument['notes']>[number]>()
        .setBeanFactory(() => ({}))
        .addI32('pos')
        .addStr('text')
        .addStr('text_pt')
        .build()
    // prettier-ignore
    return new DocMappingBuilder<ProductDocument>()
        .setIndex(PRODUCT_INDEX)
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .addI64       ('id')
        .addStr       ('sku')
        .addStr       ('name',        'name',        { words: 'name.words',    sort: 'name.sort' })
        .addStr       ('name_pt',     'name_pt',     { words: 'name_pt.words', sort: 'name_pt.sort' })
        .addStr       ('kind')
        .addDec       ('price',       'price',       { scale: 2 })
        .addI32       ('rating')
        .addBit       ('active')
        .addDate      ('released_on', 'released_on', { format: 'yyyy-MM-dd' })
        .addI64       ('category_id')
        .addStr       ('category',    'category',    { sort: 'category.sort' })
        .addStr       ('category_pt', 'category_pt', { sort: 'category_pt.sort' })
        .addStrList   ('tags')
        .addNestedList('notes',       NOTE)
        .build()
}
// #endregion document-mapping

// #region reader-mapping
/**
 * The reader's mapping, one per language: the bean's `name` reads `name` or `name_pt`, and so on. The words and the
 * order read the subfields the writer declared.
 */
function readerMapping(pt: boolean, executor: () => EsExecutor): DocQuery<ProductDoc> {
    const lang = (path: string) => (pt ? `${path}_pt` : path)
    const NOTE = new DocElementBuilder<ProductNote>()
        .setBeanFactory(() => ({}))
        .addI32('pos')
        .addStr('text', lang('text'))
        .build()
    // prettier-ignore
    return new DocMappingBuilder<ProductDoc>()
        .setIndex(PRODUCT_INDEX)
        .setBeanFactory(() => ({}))
        .setExecutor(executor)
        .setId('id')
        .setVersioned()
        .addI64       ('id')
        .addStr       ('sku')
        .addStr       ('name',       lang('name'),     { words: `${lang('name')}.words`, sort: `${lang('name')}.sort` })
        .addStr       ('kind')
        .addDec       ('price',      'price',          { scale: 2 })
        .addI32       ('rating')
        .addBit       ('active')
        .addDate      ('releasedOn', 'released_on',    { format: 'yyyy-MM-dd' })
        .addI64       ('categoryId', 'category_id')
        .addStr       ('category',   lang('category'), { sort: `${lang('category')}.sort` })
        .addStrList   ('tags')
        .addNestedList('notes',      NOTE)
        .build()
}
// #endregion reader-mapping

/** The criteria the index does not hold: computed by SQL, or kept in another table. */
const NOT_INDEXED = ['text', 'weightKg', 'createdAt', 'tagId', 'situation', 'stock']

// #region search-conditions
/** The same `ProductCriteria` as SQL's, translated to the index's query. */
function conditions(docs: DocQuery<ProductDoc>, c: ProductCriteria | null | undefined): EsQuery | null {
    if (c == null) return null
    for (const criterion of c.criterions()) {
        if (criterion.isSet() && NOT_INDEXED.includes(criterion.name())) {
            throw new InvalidRequestException(`the search index does not hold ${criterion.name()}`)
        }
    }
    const f = (name: keyof ProductDoc) => docs.field(name)
    return T.and([
        T.translate(f('id'), c.productId()),
        T.translate(f('sku'), c.sku()),
        T.translate(f('name'), c.name()),
        T.translate(f('kind'), c.kind()),
        T.translate(f('price'), c.price()),
        T.translate(f('rating'), c.rating()),
        T.translate(f('active'), c.active()),
        T.translate(f('releasedOn'), c.releasedOn()),
        T.translate(f('categoryId'), c.categoryId()),
        T.anyOf(c.anyOf(), (group) => conditions(docs, group))
    ])
}

/** The orders of SQL's, by the index's fields; the library ends every order with the id. */
function ordering(docs: DocQuery<ProductDoc>, c: ProductCriteria | null | undefined): DocSort[] {
    const f = (name: keyof ProductDoc) => docs.field(name)
    switch (c?.orderBy) {
        case 'NAME':
            return [f('name').asc()]
        case 'PRICE_LOW_FIRST':
            return [f('price').asc()]
        case 'PRICE_HIGH_FIRST':
            return [f('price').desc()]
        case 'NEWEST_RELEASE':
            return [f('releasedOn').desc()]
        case 'BEST_RATED':
            return [f('rating').desc()]
        case 'CATEGORY_NAME':
            return [f('category').asc()]
        case 'STOCK_LOW_FIRST':
            throw new InvalidRequestException('the search index does not hold the stock')
        default:
            return [f('id').asc()]
    }
}
// #endregion search-conditions

const READERS = new WeakMap<() => EsExecutor, { en: DocQuery<ProductDoc>; pt: DocQuery<ProductDoc> }>()

// #region search-repository
/** The products, searched: a repository over the reader's mapping of the request's language. */
export class DocProductSearchRepository extends ProductSearchRepository {
    readonly docs: DocQuery<ProductDoc>

    constructor(
        readonly engine: SearchEngine,
        executor: () => EsExecutor,
        ambient: QueryAmbient
    ) {
        super()
        let readers = READERS.get(executor)
        if (!readers) {
            readers = { en: readerMapping(false, executor), pt: readerMapping(true, executor) }
            READERS.set(executor, readers)
        }
        this.docs = ambient.locale === 'pt-BR' ? readers.pt : readers.en
    }

    #projection(c: ProductCriteria | null | undefined): ProductDoc {
        return (c?.projection as ProductDoc | undefined) ?? this.newProjection()
    }

    count(criteria: ProductCriteria): Promise<number> {
        return this.docs.fetchCount(conditions(this.docs, criteria))
    }

    async fetch(criteria: ProductCriteria, offset = 0, limit = 0): Promise<ProductDoc[]> {
        const rows = await this.docs.fetch(this.#projection(criteria), conditions(this.docs, criteria), {
            orderBy: ordering(this.docs, criteria),
            offset,
            limit: RowCap.queryLimit(offset, limit)
        })
        return RowCap.fetched(limit, rows)
    }

    override async fetchAndCount(criteria: ProductCriteria, offset = 0, limit = 0) {
        const { items, totalItems } = await this.docs.fetchAndCount(
            this.#projection(criteria),
            conditions(this.docs, criteria),
            { orderBy: ordering(this.docs, criteria), offset, limit: RowCap.queryLimit(offset, limit) }
        )
        return { items: RowCap.fetched(limit, [...items]), totalItems }
    }

    override fetchAfter(criteria: ProductCriteria, cursor: string | null, limit: number) {
        return this.docs.fetchAfter(this.#projection(criteria), conditions(this.docs, criteria), {
            orderBy: ordering(this.docs, criteria),
            after: cursor,
            limit
        })
    }

    fetchAfterAndCount(criteria: ProductCriteria, cursor: string | null, limit: number) {
        return this.docs.fetchAfterAndCount(this.#projection(criteria), conditions(this.docs, criteria), {
            orderBy: ordering(this.docs, criteria),
            after: cursor,
            limit
        })
    }

    override stream(criteria: ProductCriteria, options: StreamOptions) {
        return this.docs.stream(this.#projection(criteria), conditions(this.docs, criteria), {
            ...options,
            orderBy: ordering(this.docs, criteria)
        })
    }

    distinctValues(field: ProductFacet, criteria: ProductCriteria | null | undefined, options: DistinctValuesOptions) {
        return this.docs.distinctValues(field, conditions(this.docs, criteria), options)
    }

    releasesByMonth(criteria: ProductCriteria): Promise<AggregateRow<string>[]> {
        const active = conditions(this.docs, new ProductCriteria().active().eq(true))!
        return this.docs.aggregate({
            groupBy: { kind: 'kind', month: Group.month('releasedOn') },
            measures: {
                products: Measure.count(),
                activePrice: Measure.filtered(Measure.sum('price'), active)
            },
            where: conditions(this.docs, criteria),
            orderBy: [{ by: 'month', desc: true }, { by: 'kind' }],
            limit: 12
        })
    }

    async fetchById(id: number, projection?: ProductDoc | null): Promise<ProductDoc | null> {
        return this.docs.fetchById(id, projection ?? this.newProjection())
    }

    update(newDoc: ProductDoc, oldDoc: ProductDoc): Promise<boolean> {
        return this.docs.update(newDoc, oldDoc, null, { refresh: 'wait_for' })
    }
}
// #endregion search-repository
