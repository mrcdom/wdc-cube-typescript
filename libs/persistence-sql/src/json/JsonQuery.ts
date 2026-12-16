/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Condition, Field, SortField } from '../sql/Field.js'
import type { Select, SqlExecutor } from '../sql/Statement.js'
import type { Table, TableLike } from '../sql/Table.js'
import type { AggregateRow, AggregateSpec } from './JsonAggregate.js'
import type { JsonText } from './JsonText.js'
import type {
    Counted,
    DistinctValues,
    DistinctValuesOptions,
    QueryAmbient,
    Slice,
    StreamOptions
} from 'wdc-persistence-domain'

import type { QueryContext } from './QueryContext.js'

/**
 * Adds the conditions (and, in the older style, ordering and slice) of a query, given the instance of its table. The
 * context gives the {@link QueryAmbient} values the query was asked with.
 */
export type WhereClause<T> = (table: T, query: Select, ctx: QueryContext) => void

/** Translates the ordering of a query, given the instance of its table. */
export type OrderFunction<T> = (table: T, ctx: QueryContext) => readonly SortField[] | null | undefined

/** What every query may be asked with. */
export interface QueryOptions {
    /** The ambient values the mapping's expressions read ({@link QueryContext.ambient}). */
    readonly ambient?: QueryAmbient
    /** Runs the statement here instead of on the builder's `setExecutor` (a repository bound to one connection). */
    readonly executor?: SqlExecutor
}

/**
 * The order and slice of a fetch. With a slice (`limit` or `offset`), the rows that stay are chosen first, by their
 * key, in a subquery that reads nothing else (`WHERE key IN (SELECT key … ORDER BY … LIMIT … OFFSET …)`); only they
 * are projected. With the slice in the where clause instead (`q.limit(…)`), the database builds the JSON of every row
 * it reads — the skipped ones included.
 *
 * With a slice, the where clause should only add conditions: it is applied to the subquery that picks the keys, where
 * an `ORDER BY` or `LIMIT` of its own would come before the ones given here.
 */
export interface FetchOptions<T> extends QueryOptions {
    /** The order of the rows (and of the slice). Break ties by the key, or the pages may overlap. */
    readonly orderBy?: OrderFunction<T>
    readonly offset?: number | null
    readonly limit?: number | null
    /**
     * The columns that identify a row, for the slice: the table's primary key by default (composite included). With
     * neither, the slice is cut in a derived table of the whole rows.
     */
    readonly key?: (table: T) => Field<unknown> | readonly Field<unknown>[]
}

/** The options of a step of a cursor: {@link JsonQuery.fetchAfter}. */
export interface CursorOptions<T> extends QueryOptions {
    /** The order of the rows; the key is added after it, so every row has one place. */
    readonly orderBy?: OrderFunction<T>
    /** How many rows the step brings: 1 to `RowCap.MAX_ROWS`; with `largeStep`, up to `RowCap.MAX_BATCH`. */
    readonly limit: number
    /** A step that does not reach a client a row at a time (an export that resumes from a cursor): a larger `limit`. */
    readonly largeStep?: boolean
    /** The cursor a step answered as `next`; none: from the first row. */
    readonly after?: string | null
    /** The columns that identify a row: the table's primary key by default (composite included). */
    readonly key?: (table: T) => Field<unknown> | readonly Field<unknown>[]
}

/**
 * The options of {@link JsonQuery.stream}: the order and the key of the cursor, and one of `max` and `first`, with the
 * `batch` of each step (1 to `RowCap.MAX_BATCH`, 500 by default) — as the domain's `StreamOptions` say.
 */
export type SqlStreamOptions<T> = QueryOptions &
    StreamOptions & {
        /** The order of the rows; the key is added after it, so every row has one place. */
        readonly orderBy?: OrderFunction<T>
        /** The columns that identify a row: the table's primary key by default (composite included). */
        readonly key?: (table: T) => Field<unknown> | readonly Field<unknown>[]
    }

/** The options of a count. */
export interface CountOptions<B> extends QueryOptions {
    /** A projection whose filtered relations (`ProjectionValues.filtered`) restrict the rows, as the fetch does. */
    readonly projection?: B | null
}

/** A to-one relation read through a lateral join: the subquery and its alias (internal use). */
export interface LateralJoin {
    readonly query: Select
    readonly alias: string
}

/**
 * A to-one relation joined as a table — `LEFT JOIN <table> ON <on>` — whose columns the projection of the row reads
 * (internal use).
 */
export interface ColumnJoin {
    readonly table: TableLike
    readonly on: Condition
}

/** A join a projection asks the query that reads its rows to put in its `FROM` (internal use). */
export type ProjectionJoin = LateralJoin | ColumnJoin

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

    /** The base alias of the mapping's table (`setAlias`); its JSON column is named after it (`u_json`). */
    alias(): string

    /**
     * Builds the SELECT query (without executing it); runs the projection check first. The options give the order,
     * the slice (cut over the key, see {@link FetchOptions}) and the ambient values.
     */
    select(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Select

    /**
     * Builds the SELECT query with a context and an aggregation flag (internal use). With `joined`, the to-one
     * relations of its rows are joined (see {@link projection}); without, they are correlated subqueries.
     */
    selectWith(
        ctx: QueryContext,
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        isAgg: boolean,
        joined?: boolean
    ): Select

    /**
     * `SELECT 1 FROM table WHERE …`, with the filters of the projection's relations: the body of an `EXISTS` over this
     * mapping (internal use: a filtered relation of another mapping).
     */
    selectExists(ctx: QueryContext, prjBean: B | null | undefined, whereClause: WhereClause<T>): Select

    /**
     * The conditions the projection's filtered relations (`ProjectionValues.filtered`) put on the rows of the table —
     * one `EXISTS` per relation — or an empty list (internal use).
     */
    filtersOf(ctx: QueryContext, table: T, prjBean: B | null | undefined): Condition[]

    /** Whether this query knows how to translate the `OrderBy` of its criteria. */
    hasOrdering(): boolean

    /** Translates the criteria's `OrderBy` into `ORDER BY`, against the given table. */
    orderingOf(table: T, criteria: unknown, ctx?: QueryContext): readonly SortField[]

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

    /**
     * Generates the JSON projection field for the table. With `joins`, the to-one relations that need the other side
     * are joined — their tables, whose columns the projection reads, or lateral subqueries — and the joins are added
     * to the list, in order, for the caller to put in its `FROM`; without, they are correlated scalar subqueries.
     */
    projection(ctx: QueryContext, table: T, prjBean: B | null | undefined, joins?: ProjectionJoin[]): Field<string>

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
    fetchOne(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B | null>

    /**
     * Executes and returns the beans.
     *
     * Each row's JSON is read with the native `JSON.parse`; a decimal comes in it as its exact text.
     */
    fetch(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B[]>

    /** Same as {@link fetch}; kept for the Java name. */
    fetchToList(prjBean: B | null | undefined, whereClause: WhereClause<T>, options?: FetchOptions<T>): Promise<B[]>

    /**
     * The beans of {@link fetch} and the count of {@link fetchCount} — given the same projection, whose filtered
     * relations restrict both — in one statement: the count is a scalar subquery in the page's select list, planned
     * apart from it and run once.
     *
     * ```sql
     * SELECT <projection> AS product_json, (SELECT count(*) FROM product p2 WHERE …) AS _total
     * FROM (SELECT id … WHERE … ORDER BY … LIMIT 20 OFFSET 40) k JOIN product p1 ON p1.id = k._k1 …
     * ```
     *
     * One statement sees one snapshot, so the total agrees with the rows. A slice that starts past the last row
     * brings no row, and with it no total: that one case asks for the count again.
     */
    fetchAndCount(
        prjBean: B | null | undefined,
        whereClause: WhereClause<T>,
        options?: FetchOptions<T>
    ): Promise<Counted<B>>

    /**
     * The rows after a cursor, in an order, and the cursor of the next ones — keyset pagination. The cursor carries the
     * values of the last row (the order's and the key's), and the next step asks for the rows past them:
     *
     * ```sql
     * … WHERE <conditions> AND ("name" > $1 OR "name" IS NULL OR ("name" = $1 AND "id" > $2))
     *   ORDER BY "name" ASC, "id" ASC LIMIT <limit + 1>
     * ```
     *
     * A row inserted or deleted before the cursor moves no row after it, and a deep step costs what the first does.
     * One more row than the limit tells whether any is left. A cursor of another order (or another mapping, or edited)
     * is refused with `InvalidRequestException`.
     */
    fetchAfter(prjBean: B | null | undefined, whereClause: WhereClause<T>, options: CursorOptions<T>): Promise<Slice<B>>

    /**
     * The rows of the where clause, in an order, a step at a time — for an export, on the server. Each step is a
     * {@link fetchAfter} past the last row, of `batch` rows up to `RowCap.MAX_BATCH`: the cap of a cursor's step
     * (`RowCap.MAX_ROWS`) is for a step that reaches a client, which these do not. With `max`, a count first: more
     * rows than it, `ResultTooLargeException` before any row; with `first`, only the first rows of the order.
     */
    stream(prjBean: B | null | undefined, whereClause: WhereClause<T>, options: SqlStreamOptions<T>): AsyncIterable<B>

    /** Counts records. */
    fetchCount(whereClause: WhereClause<T>, options?: CountOptions<B>): Promise<number>

    /**
     * Aggregates the rows the where clause selects: grouped by keys (fields of the mapping or expressions), with one
     * value per measure — one flat result per group.
     *
     * ```ts
     * const totals = await SALES.aggregate({
     *     groupBy: { unitId: 'unitId', day: (t) => isoDate(t.AT) },
     *     measures: { count: Measure.count(), total: Measure.sum('total') },
     *     where: (t, q) => q.where(SaleRepositoryImpl.conditions(t, criteria))
     * }, { ambient })
     * // [{ unitId: 3, day: '2024-01-10', count: 3, total: 120.5 }, …]
     * ```
     */
    aggregate<G extends string = never, M extends string = never>(
        spec: AggregateSpec<B, T, G, M>,
        options?: QueryOptions
    ): Promise<AggregateRow<G | M>[]>

    /**
     * The domain of a field over the rows the where clause selects: its values with their counts, the blank first, for
     * a filter panel; or, with a `text`, the values that have it, accents and case aside, for an autocomplete — the
     * exact one, then those that start with it, then the rest. The order is the domain's (`DistinctValuesRule`), not
     * the collation's. A text needs `wdc_fold`, from `wordsDdl()`.
     */
    distinctValues(
        name: keyof B & string,
        whereClause: WhereClause<T>,
        options: DistinctValuesOptions & QueryOptions
    ): Promise<DistinctValues>
}
