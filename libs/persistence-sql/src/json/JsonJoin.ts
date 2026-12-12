/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Condition } from '../sql/Field.js'
import type { TableLike } from '../sql/Table.js'

import type { QueryContext } from './QueryContext.js'

/** What a {@link JsonJoin} adds to the query: `LEFT JOIN <table> ON <on>`. */
export interface JoinSpec<J extends TableLike> {
    /** The joined table (a table of the schema under the given alias, or a derived table). */
    readonly table: J
    /** The correlation with the row of the mapping (`c.ID.eq(t.CATEGORY_ID)`). */
    readonly on: Condition
}

/**
 * A table joined to the rows of a mapping <b>on demand</b>: only the statements whose column getters, conditions or
 * orderings ask for it ({@link QueryContext.join}) read it, through a `LEFT JOIN` of the select that reads the row —
 * the root's, the slice's, the count's, a collection's. Asked twice for the same row, it is joined once.
 *
 * Where a correlated subquery is evaluated once per row (a sort key on another table, a sum over a child table), a
 * join lets the database read the other side once: a hash join to a small table, or a derived table aggregated once
 * (`LEFT JOIN (SELECT product_id, sum(quantity) … GROUP BY product_id) s`) instead of one sum per row. It pays when the
 * expression filters or orders many rows; to project the few rows of a page, the correlated form usually stays
 * cheaper.
 *
 * ```ts
 * const CATEGORY = new JsonJoin('category', (t: EnProduct, ctx, alias) => {
 *     const c = EN_CATEGORY.as(alias)
 *     return { table: c, on: c.ID.eq(t.CATEGORY_ID) }
 * })
 *
 * // in an ordering (or a condition, or a column getter) of the products' mapping
 * const c = ctx.join(t, CATEGORY)
 * return c.NAME_SORT.asc()
 * ```
 *
 * The join is a `LEFT JOIN`: the row stays when the other side has nothing, and the joined columns read `NULL`. It
 * must not multiply the rows — join by a key of the other side (a table's primary key, a derived table grouped by the
 * correlated column).
 *
 * @typeParam T the table of the mapping's row
 * @typeParam J the joined table
 */
export class JsonJoin<T extends TableLike, J extends TableLike> {
    /**
     * @param name  names the join (its alias is the row's alias followed by it: `pr2_category`)
     * @param build the joined table under the given alias and its correlation with the row; it may read the query's
     *              ambient values (`ctx.ambient`) — a derived table filtered by the request's unit, say
     */
    constructor(
        readonly name: string,
        readonly build: (table: T, ctx: QueryContext, alias: string) => JoinSpec<J>
    ) {}
}
