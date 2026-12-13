/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { fieldOf, sql, type Field } from '../sql/Field.js'

/** A JSON key with the SQL that yields its value as JSON text. */
export type JsonPair = readonly [key: string, value: Field<string>]

function jsonKey(key: string): string {
    return JSON.stringify(key).replaceAll("'", "''")
}

/**
 * Helpers that generate JSON text through portable SQL — `CAST`, `REPLACE`, `CASE` and the `||` operator — for
 * databases without a {@link JsonDialect} of their own. Port of the Java `JooqUtils`.
 */
export const JsonSqlUtils = {
    /** Numeric field (BIGINT, INT, DOUBLE, DECIMAL) → unquoted JSON: `coalesce(cast(field as varchar), 'null')`. */
    toJsonNum(fn: string, field: Field<unknown>): JsonPair {
        return [fn, sql<string>`coalesce(cast(${field} as varchar), 'null')`]
    },

    /**
     * String/enum field (VARCHAR) → quoted JSON, escaping `\` and `"`:
     * `case when field is null then 'null' else '"' || escape(field) || '"' end`.
     */
    toJsonStr(fn: string, field: Field<unknown>): JsonPair {
        return [
            fn,
            sql<string>`case when ${field} is null then 'null' else '"' || replace(replace(${field}, '\\', '\\\\'), '"', '\\"') || '"' end`
        ]
    },

    /** Boolean field → JSON `true`/`false`/`null`. */
    toJsonBool(fn: string, field: Field<unknown>): JsonPair {
        return [fn, sql<string>`case when ${field} is null then 'null' when ${field} then 'true' else 'false' end`]
    },

    /** Date-time field → quoted JSON string. */
    toJsonOdt(fn: string, field: Field<unknown>): JsonPair {
        return [
            fn,
            sql<string>`case when ${field} is null then 'null' else '"' || cast(${field} as varchar) || '"' end`
        ]
    },

    /** Binary field → Base64 JSON string; requires a `to_json_bin` function in the database. */
    toJsonBin(fn: string, field: Field<unknown>): JsonPair {
        return [fn, sql<string>`coalesce(to_json_bin(${field}), 'null')`]
    },

    /**
     * Builds an SQL field that produces a JSON object from a list of entries:
     * `'{' || '"k1":' || val1 || ',' || '"k2":' || val2 || ... || '}'` — plain concatenation, with neither
     * `array_to_string` nor array constructors.
     */
    toJsonObjectField(entries: readonly JsonPair[]): Field<string> {
        if (entries.length === 0) {
            return sql<string>`'{}'`
        }
        return fieldOf<string>({
            render: (ctx) =>
                "('{' || " +
                entries.map(([key, value]) => `'${jsonKey(key)}:' || ${value.render(ctx)}`).join(" || ',' || ") +
                " || '}')"
        })
    }
} as const
