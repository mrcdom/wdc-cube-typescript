/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Field, SortField } from '../sql/Field.js'

/** Logical type of a field in the JSON mapping. */
export type JsonFieldType =
    /** BIGINT, INT, DOUBLE, DECIMAL — unquoted in the JSON. */
    | 'NUMBER'
    /** VARCHAR, CHAR, enum — quoted and escaped in the JSON. */
    | 'STRING'
    /** BOOLEAN — true/false in the JSON. */
    | 'BOOLEAN'
    /** TIMESTAMP, TIMESTAMPTZ — serialized as an ISO-8601 string. */
    | 'DATETIME'
    /** BINARY/BLOB — serialized as a Base64 string. */
    | 'BINARY'
    /** Already valid JSON text (relation subqueries). Included without further formatting. */
    | 'RAW_JSON'
    /** A JSON value of the database (`json`/`jsonb` column or expression), included as its JSON text. */
    | 'JSON'

/**
 * Field entry used by {@link JsonDialect} to build a JSON object.
 *
 * @param key   name of the JSON key
 * @param field raw field (not pre-formatted)
 * @param type  logical type for serialization
 */
export interface JsonFieldEntry {
    readonly key: string
    readonly field: Field<unknown>
    readonly type: JsonFieldType
}

/** Builds a {@link JsonFieldEntry}. */
export function jsonFieldEntry(key: string, field: Field<unknown>, type: JsonFieldType): JsonFieldEntry {
    return { key, field, type }
}

/**
 * Abstraction for generating JSON through each database's native SQL.
 *
 * Each implementation uses the native JSON functions of its database, supporting any number of fields. This package
 * ships {@link PostgresJsonDialect}; other databases implement this interface.
 */
export interface JsonDialect {
    /**
     * Builds an SQL field that produces a JSON object (as text) from the given entries. Each entry holds the key, the
     * raw field and the logical type.
     */
    jsonObject(entries: readonly JsonFieldEntry[]): Field<string>

    /** The JSON text of one value of the given logical type (`null` included): an element of a value list. */
    jsonValue(field: Field<unknown>, type: JsonFieldType): Field<string>

    /**
     * Builds an aggregation expression that produces a JSON array from multiple rows. Used for 1:N relations
     * (correlated subselect).
     *
     * The order, when given, goes <b>inside</b> the aggregation, not as the query's `ORDER BY`: the collection comes
     * out of a subquery correlated with the parent row, and wrapping it in a derived table — where an `ORDER BY` would
     * fit — may put the correlation out of reach. A dialect that cannot order inside the aggregate ignores the order
     * and answers `false` in {@link supportsOrderedAggregation}.
     */
    jsonArrayAgg(jsonElement: Field<string>, order?: readonly SortField[] | null): Field<string>

    /** Whether this dialect can order inside the aggregation — whether {@link jsonArrayAgg} honors the order. */
    supportsOrderedAggregation(): boolean

    /**
     * Whether a derived table inside a correlated subquery may refer to the outer row. Where it may (PostgreSQL), the
     * slice of a collection is cut in a derived table and aggregated from it, reading the rows once; where it may not
     * (H2 answers that the outer column is not found), the slice is an `IN` over the primary key.
     */
    supportsCorrelatedDerivedTable(): boolean

    /**
     * Whether to-one relations may be read through a lateral join (`LEFT JOIN LATERAL (…) ON TRUE`) instead of a
     * correlated scalar subquery per row. Where it may, the database plans the relation as a join (PostgreSQL pulls a
     * simple lateral subquery up into the join tree, so a hash or merge join can serve a whole page at once).
     */
    supportsLateralJoin(): boolean
}
