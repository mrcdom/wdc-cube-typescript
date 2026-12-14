import { Page, ProjectionValues } from 'wdc-persistence-domain'
import {
    CategoryCriteria,
    PRODUCT_KINDS,
    PRODUCT_ORDERINGS,
    PRODUCT_SHAPE,
    ProductCriteria,
    SITUATIONS,
    StockMoveCriteria,
    canonicalJson,
    describeProjection,
    projectionList,
    readProjection,
    type Product
} from 'wdc-persistence-lab-model'

import type { Chapter } from '../lab.js'
import { ALL_SCALARS, LIST, int, json, oneOf } from './params.js'

/** The chapters that only read: what a mapping answers, and how a query is shaped. */

const PV = ProjectionValues.INSTANCE

// :: Mapping and value kinds

export const fields: Chapter = {
    one: {
        source: ['demo-fields', 'mappings'],
        // #region demo-fields
        async run({ repos }, params) {
            // One product, with every scalar: a column of each kind, and two computed by the query.
            const id = int(params, 'productId', 1, 1, 1_000_000)
            return repos.products.fetchById(id, ALL_SCALARS)
        }
        // #endregion demo-fields
    }
}

// :: Projections

export const projections: Chapter = {
    fetch: {
        source: ['demo-projections', 'mappings'],
        // #region demo-projections
        async run({ repos, narrate }, params) {
            // The projection arrives as JSON and is read back with the marker of each field's kind.
            const projection = readProjection<Product>(json(params, 'projection') as never, PRODUCT_SHAPE)
            narrate(`projected: ${describeProjection(projection).join(', ')}`)
            const criteria = new ProductCriteria().withProjection(projection)
            return repos.products.fetch(criteria, 0, int(params, 'limit', 3, 1, 20))
        }
        // #endregion demo-projections
    }
}

// :: Criteria

export const criteria: Chapter = {
    filter: {
        source: ['demo-criteria', 'conditions'],
        // #region demo-criteria
        async run({ repos }, params) {
            // The criteria arrive as the Java-compatible JSON of CriterionCodec, and are read back into the class.
            const criteria = ProductCriteria.fromJson(json(params, 'criteria') as never).withProjection(LIST)
            const [count, rows] = await Promise.all([
                repos.products.count(criteria),
                repos.products.fetch(criteria, 0, int(params, 'limit', 10, 1, 50))
            ])
            return { count, rows }
        }
        // #endregion demo-criteria
    },
    anyOf: {
        source: ['demo-any-of', 'conditions'],
        // #region demo-any-of
        async run({ repos }) {
            // Alternative groups, ORed: (a GOOD whose name starts with "Blue") or (anything priced 300 or more).
            // They stay on the server — anyOf does not travel on the wire.
            const blueGoods = new ProductCriteria()
            blueGoods.name().startingWith('Blue')
            blueGoods.kind().eq('GOOD')
            const expensive = new ProductCriteria()
            expensive.price().ge(300)
            const criteria = new ProductCriteria().withAnyOf(blueGoods, expensive).withProjection(LIST)
            criteria.active().eq(true) // and, outside the groups, active
            return { count: await repos.products.count(criteria), rows: await repos.products.fetch(criteria, 0, 20) }
        }
        // #endregion demo-any-of
    },
    anyOfOnTheWire: {
        source: ['demo-any-of-wire'],
        // #region demo-any-of-wire
        async run() {
            // Writing groups to the wire is refused: what a server would do with them is the server's to decide.
            const criteria = new ProductCriteria().withAnyOf(new ProductCriteria(), new ProductCriteria())
            return criteria.toJson()
        }
        // #endregion demo-any-of-wire
    }
}

// :: Ordering, paging and the row cap

export const paging: Chapter = {
    page: {
        source: ['demo-page', 'orderings'],
        // #region demo-page
        async run({ repos }, params) {
            const criteria = new ProductCriteria()
                .withOrderBy(oneOf(params, 'orderBy', PRODUCT_ORDERINGS, 'ID'))
                .withProjection(LIST)
            // fetchPage: a count and a slice. The slice is cut over the key before the rows are projected.
            const page: Page<Product> = await repos.products.fetchPage(
                criteria,
                int(params, 'page', 0, 0, 1000),
                int(params, 'pageSize', 10, 1, 100)
            )
            return page
        }
        // #endregion demo-page
    },
    fetchAndCount: {
        source: ['demo-fetch-and-count', 'sql-fetch-and-count'],
        // #region demo-fetch-and-count
        async run({ repos, narrate }, params) {
            const criteria = () => {
                const c = new ProductCriteria().withOrderBy('PRICE_HIGH_FIRST').withProjection(LIST)
                c.kind().eq(oneOf(params, 'kind', PRODUCT_KINDS, 'GOOD'))
                return c
            }
            const offset = int(params, 'offset', 0, 0, 1000)
            const limit = int(params, 'limit', 5, 1, 100)
            // The two questions apart — a count, then the slice — and both at once.
            narrate('statements 1 and 2: count, then fetch — two questions, two statements')
            const apart = {
                totalItems: await repos.products.count(criteria()),
                items: await repos.products.fetch(criteria(), offset, limit)
            }
            narrate('statement 3: fetchAndCount — the page, with the count in its select list as AS "_total"')
            const together = await repos.products.fetchAndCount(criteria(), offset, limit)
            return { together, sameAnswer: canonicalJson(apart) === canonicalJson(together) }
        }
        // #endregion demo-fetch-and-count
    },
    overTheCap: {
        source: ['demo-cap'],
        // #region demo-cap
        async run({ repos }, params) {
            // RowCap: a slice may not ask for more than 1000 rows, and a fetch without a limit may not bring more
            // than 1000 — it fails instead of silently cutting the list.
            const limit = int(params, 'limit', 0, 0, 5000)
            const rows = await repos.moves.fetch(new StockMoveCriteria(), 0, limit)
            return { fetched: rows.length }
        }
        // #endregion demo-cap
    }
}

// :: Relations

const relationsOf = (ids: number[]) => {
    const criteria = new ProductCriteria()
    criteria.productId().in(ids)
    return criteria
}

export const relations: Chapter = {
    keyOnly: {
        source: ['demo-key-only', 'mappings'],
        // #region demo-key-only
        async run({ repos }) {
            // The relation's projection asks only for the key: the object is built from the foreign key column,
            // with no access to the category table.
            return repos.products.fetch(
                relationsOf([1, 2, 17]).withProjection({ id: PV.i64, name: PV.str, category: { id: PV.i64 } })
            )
        }
        // #endregion demo-key-only
    },
    beyondKey: {
        source: ['demo-beyond-key', 'mappings'],
        // #region demo-beyond-key
        async run({ repos }) {
            // Beyond the key: the category is read through a lateral join, and its parent through another.
            // Product 17 has no category — a null foreign key reads as no relation at all.
            return repos.products.fetch(
                relationsOf([1, 7, 17]).withProjection({
                    id: PV.i64,
                    name: PV.str,
                    category: { id: PV.i64, name: PV.str, parent: { id: PV.i64, name: PV.str } }
                })
            )
        }
        // #endregion demo-beyond-key
    },
    loose: {
        source: ['demo-loose', 'mappings'],
        // #region demo-loose
        async run({ repos }) {
            // replacement_id has no foreign key. 5, 25 and 45 point to products that never existed: the relation
            // keeps its key (read from this row) even though the projection asks for the name.
            return repos.products.fetch(
                relationsOf([5, 10, 25, 45]).withProjection({
                    id: PV.i64,
                    name: PV.str,
                    replacement: { id: PV.i64, name: PV.str }
                })
            )
        }
        // #endregion demo-loose
    },
    filtered: {
        source: ['demo-filtered'],
        // #region demo-filtered
        async run({ repos }) {
            // A to-one relation projected with criteria: only the products whose category matches them come back,
            // and the count agrees with the fetch.
            const pens = new CategoryCriteria()
            pens.name().eq('Pens')
            const criteria = new ProductCriteria().withProjection({
                id: PV.i64,
                name: PV.str,
                category: PV.filtered({ id: PV.i64, name: PV.str }, pens)
            })
            return { count: await repos.products.count(criteria), rows: await repos.products.fetch(criteria, 0, 5) }
        }
        // #endregion demo-filtered
    },
    collection: {
        source: ['demo-collection'],
        // #region demo-collection
        async run({ repos }) {
            // A collection carries its own criteria, ordering and slice: for each root category, its three most
            // expensive active products — one query.
            const activeByPrice = new ProductCriteria().withOrderBy('PRICE_HIGH_FIRST')
            activeByPrice.active().eq(true)
            const roots = new CategoryCriteria().withOrderBy('NAME')
            roots.parentId().isNull()
            return repos.categories.fetch(
                roots.withProjection({
                    id: PV.i64,
                    name: PV.str,
                    products: projectionList({ id: PV.i64, name: PV.str, price: PV.bDec }, activeByPrice, 3)
                })
            )
        }
        // #endregion demo-collection
    },
    setAndValues: {
        source: ['demo-set-values', 'mappings'],
        // #region demo-set-values
        async run({ repos }) {
            // tagIds: one column of a child table as a list of values. tags: a Set of beans through product_tag,
            // whose primary key is composite. A collection is projected by a non-empty list or set.
            return repos.products.fetch(
                relationsOf([1, 2, 3, 4]).withProjection({
                    id: PV.i64,
                    name: PV.str,
                    tagIds: [PV.i64],
                    tags: new Set([{ id: PV.i64, name: PV.str }]),
                    notes: [{ pos: PV.i32, text: PV.str }]
                })
            )
        }
        // #endregion demo-set-values
    }
}

// :: Ambient values

export const ambient: Chapter = {
    read: {
        source: ['demo-ambient', 'translated', 'situation'],
        // #region demo-ambient
        async run({ repos }) {
            // The same static mapping, read in the request's language and against its reference day.
            const sample = new ProductCriteria().withProjection({
                id: PV.i64,
                name: PV.str,
                validUntil: PV.localDate,
                active: PV.bool,
                situation: 'ACTIVE',
                category: { id: PV.i64, name: PV.str }
            })
            sample.productId().in([9, 11, 13, 14, 22, 26, 33, 36])
            return repos.products.fetch(sample)
        }
        // #endregion demo-ambient
    },
    bySituation: {
        source: ['demo-by-situation', 'situation'],
        // #region demo-by-situation
        async run({ repos }, params) {
            // A criterion over a computed value: the database computes the situation in the where clause too.
            const criteria = new ProductCriteria().withProjection({
                id: PV.i64,
                name: PV.str,
                validUntil: PV.localDate,
                situation: 'ACTIVE'
            })
            criteria.situation().eq(oneOf(params, 'situation', SITUATIONS, 'EXPIRING'))
            return { count: await repos.products.count(criteria), rows: await repos.products.fetch(criteria, 0, 10) }
        }
        // #endregion demo-by-situation
    }
}

// :: Joins on demand

export const joins: Chapter = {
    order: {
        source: ['demo-join-order', 'joins', 'orderings'],
        // #region demo-join-order
        async run({ repos }, params) {
            // Ordered by another table: the category (a hash join to a small table), or the stock (a derived table
            // summed once) — joined only in the statements that order by it.
            const orderBy = oneOf(
                params,
                'orderBy',
                ['CATEGORY_NAME', 'STOCK_LOW_FIRST', 'NAME'] as const,
                'CATEGORY_NAME'
            )
            const criteria = new ProductCriteria().withOrderBy(orderBy).withProjection({
                id: PV.i64,
                name: PV.str,
                category: { id: PV.i64, name: PV.str }
            })
            return repos.products.fetch(criteria, int(params, 'offset', 0, 0, 200), 8)
        }
        // #endregion demo-join-order
    },
    filter: {
        source: ['demo-join-filter', 'joins', 'conditions'],
        // #region demo-join-filter
        async run({ repos }, params) {
            // A filter on the stock: the join is added to the select of the keys and to the count — the projection
            // reads the stock through the same join.
            const criteria = new ProductCriteria().withOrderBy('STOCK_LOW_FIRST').withProjection({
                id: PV.i64,
                name: PV.str,
                stock: PV.i32
            })
            criteria.stock().le(int(params, 'maxStock', 0, -1000, 1000))
            return { count: await repos.products.count(criteria), rows: await repos.products.fetch(criteria, 0, 10) }
        }
        // #endregion demo-join-filter
    }
}

// :: Aggregates

export const aggregates: Chapter = {
    products: {
        source: ['sql-summary'],
        async run({ repos }, params) {
            const criteria = new ProductCriteria()
            const kind = params.kind
            if (kind === 'GOOD' || kind === 'SERVICE' || kind === 'DIGITAL') criteria.kind().eq(kind)
            return repos.products.summary(
                oneOf(params, 'grouping', ['KIND', 'CATEGORY', 'SITUATION', 'NONE'] as const, 'KIND'),
                criteria
            )
        }
    },
    bands: {
        source: ['sql-bands'],
        async run({ repos }, params) {
            const criteria = new ProductCriteria()
            const kind = params.kind
            if (kind === 'GOOD' || kind === 'SERVICE' || kind === 'DIGITAL') criteria.kind().eq(kind)
            return repos.products.priceBands(criteria, int(params, 'top', 3, 1, 10))
        }
    },
    moves: {
        source: ['sql-totals'],
        async run({ repos }, params) {
            const criteria = new StockMoveCriteria()
            const productId = int(params, 'productId', 0, 0, 1_000_000)
            if (productId > 0) criteria.productId().eq(productId)
            return repos.moves.totals(
                oneOf(params, 'grouping', ['MONTH', 'PRODUCT', 'NONE'] as const, 'MONTH'),
                criteria,
                int(params, 'minMoves', 1, 1, 1000)
            )
        }
    }
}
