/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Field, SortField } from '../sql/Field.js'
import type { Select } from '../sql/Statement.js'
import type { Table } from '../sql/Table.js'
import type { JsonText } from './JsonText.js'
import type { QueryContext } from './QueryContext.js'

/** Adds the conditions (and ordering, slice…) of a query, given the instance of its table. */
export type WhereClause<T> = (table: T, query: Select) => void

/** Translates the ordering of a query, given the instance of its table. */
export type OrderFunction<T> = (table: T) => readonly SortField[] | null | undefined

/**
 * Built instance of a {@link JsonQueryBuilder}, ready for use.
 *
 * @typeParam B bean type
 * @typeParam T table type
 */
export interface JsonQuery<B, T extends Table> {
    /** Creates an empty bean. */
    newBean(): B

    /**
     * Creates a projection bean with ALL scalar fields set (non-undefined sentinel). Passing this bean to
     * {@link fetchOne} / {@link fetch} selects every column. The optional callback lets the caller clear unwanted
     * fields: fields set to `undefined` (or `null`) there will NOT be included in the SELECT.
     */
    newProjectionBean(adapt?: (bean: B) => void): B

    /** Creates a new table instance with an alias. */
    newTable(alias: string): T

    /** Builds the SELECT query (without executing it); runs the projection check first. */
    select(prjBean: B | null | undefined, whereClause: WhereClause<T>): Select

    /** Builds the SELECT query with a context and an aggregation flag (internal use). */
    selectWith(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>, isAgg: boolean): Select

    /** Whether this query knows how to translate the `OrderBy` of its criteria. */
    hasOrdering(): boolean

    /** Translates the criteria's `OrderBy` into `ORDER BY`, against the given table. */
    orderingOf(table: T, criteria: unknown): readonly SortField[]

    /**
     * Builds the aggregated SELECT of a child collection, ordered and/or sliced.
     *
     * <b>Ordering and slicing do not fit the aggregated form.</b> The collection comes out of a
     * `SELECT json_arrayagg(proj) FROM child WHERE ...`; an `ORDER BY` there would apply to the query that has already
     * aggregated. The order goes inside the aggregation, and the slice is cut <b>before</b> aggregating, in a derived
     * table (or an `IN` over the primary key, where the dialect cannot correlate a derived table).
     *
     * <b>The order is a function of the table</b>, not a ready-made list: the child table instance — with the unique
     * alias of that query — exists only in here.
     *
     * @param order  translates the criteria into `ORDER BY`; `null` leaves the order to the database
     * @param limit  maximum number of rows, or `undefined`
     * @param offset rows to skip, or `undefined`
     */
    selectOrdered(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        order: OrderFunction<T> | null | undefined,
        limit: number | null | undefined,
        offset: number | null | undefined
    ): Select

    /** Generates the JSON projection field for the table. */
    projection(ctx: QueryContext, table: T, prjBean: B | null | undefined): Field<string>

    /**
     * Whether the projection asks for any field outside the given list.
     *
     * Serves the foreign key shortcut: when the association's projection asks for nothing beyond the key, the value is
     * already in the current row's column, and the subselect to the other side can be skipped.
     */
    projectsBeyond(prjBean: B | null | undefined, fields: Iterable<string>): boolean

    /** Parses JSON text into a bean. */
    parseJson(json: string): B

    /** Reads an already parsed JSON object into a bean; `null` when it is not an object. */
    fromJson(json: JsonText): B | null

    /** Executes and returns a single bean (or `null`). */
    fetchOne(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B | null>

    /** Executes and returns the beans. */
    fetch(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B[]>

    /** Same as {@link fetch}; kept for the Java name. */
    fetchToList(prjBean: B | null | undefined, whereClause: WhereClause<T>): Promise<B[]>

    /** Counts records. */
    fetchCount(whereClause: WhereClause<T>): Promise<number>
}
