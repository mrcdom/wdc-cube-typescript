/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { fieldOf, inline, type Field, type SortField } from '../sql/Field.js'
import { SqlList } from '../sql/Sql.js'
import type { JsonDialect, JsonFieldEntry, JsonFieldType, JsonObjectOptions } from './JsonDialect.js'

/**
 * The longest name PostgreSQL keeps whole, in bytes (`NAMEDATALEN - 1`): a longer column alias is cut, with only a
 * notice. A key that long is not written as an alias.
 */
const MAX_NAME_BYTES = 63

/** The length of a text in UTF-8 bytes. */
function utf8Length(text: string): number {
    let bytes = 0
    for (const ch of text) {
        const cp = ch.codePointAt(0)!
        bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    }
    return bytes
}

/** The key as a quoted identifier: the column alias the row's `to_json` turns into the key. */
function quoteKey(key: string): string {
    return '"' + key.replaceAll('"', '""') + '"'
}

/** The key as a string literal holding its JSON text (the form for keys too long to be an alias). */
function keyLiteral(key: string): string {
    return "'" + JSON.stringify(key).replaceAll("'", "''") + "'"
}

/** The value of an entry as a column of the row that `to_json` converts. */
function columnOf(value: string, type: JsonFieldType): string {
    // encode() breaks lines every 76 chars (RFC 2045); the reader skips them
    if (type === 'BINARY') return `encode(${value}, 'base64')`
    return type === 'DECIMAL' ? `(${value})::text` : value
}

/** The value of an entry as a JSON value of the database. */
function valueOf(value: string, type: JsonFieldType): string {
    switch (type) {
        case 'BINARY':
            return `to_json(encode(${value}, 'base64'))`
        case 'DECIMAL':
            return `to_json((${value})::text)`
        case 'RAW_JSON':
            return value
        default:
            return `to_json(${value})`
    }
}

/**
 * JSON dialect for PostgreSQL (and YugabyteDB).
 *
 * <h2>Technical choice: a row and `to_json`</h2>
 *
 * An object is a row whose column aliases are its keys, converted whole:
 *
 * ```sql
 * (SELECT to_json(r) FROM (SELECT t.id AS "id", t.name AS "name", encode(t.image, 'base64') AS "image") AS r)
 * ```
 *
 * - `to_json` of a row finds the type of each column once and writes the object in one pass. Measured on PostgreSQL
 *   19 over 200 000 rows, it is 21% faster than converting each value with `to_json` and joining the texts
 *   (`'{' || array_to_string(array['"id":' || …], ',') || '}'`), 17% with a to-one relation, 7% on collections.
 * - It has no limit on the number of fields. `json_build_object` takes two arguments per field and PostgreSQL caps a
 *   call at `FUNC_MAX_ARGS` = 100 (50 fields; changing it means recompiling); a row may have 1664 columns. It was also
 *   slower: 4% to 11%. The `jsonb` forms (`jsonb_build_object`, `JSON_OBJECT … RETURNING jsonb`, `to_jsonb`) were 9% to
 *   69% slower: they build a binary value, sort its keys, and are turned back into text to be sent.
 * - A key is a column alias, and PostgreSQL cuts an alias longer than 63 bytes. An object with such a key is written
 *   the other way, its values converted one by one and their texts joined, and read back as JSON. So is the row of an
 *   aggregate ({@link JsonObjectOptions.aggregates}): in the row's own `SELECT`, `count(*)` would count that one row.
 *
 * <b>JSON values all the way up.</b> Objects, arrays and values are values of type `json` until the column the
 * application reads, which {@link jsonText} turns into text: a relation goes into its parent as JSON, not as text to
 * be parsed again, and the numbers reach the reader with their exact text.
 *
 * <b>Bind value preservation:</b> the fields are rendered in place, in the same pass as the rest of the statement, so
 * correlated subqueries with filtered criteria (a 1—N projection with `ProjectionList(prj, criteria)`) have their bind
 * values at the correct position.
 */
export class PostgresJsonDialect implements JsonDialect {
    static readonly INSTANCE = new PostgresJsonDialect()

    private constructor() {
        // Use INSTANCE.
    }

    jsonObject(entries: readonly JsonFieldEntry[], options?: JsonObjectOptions): Field<string> {
        if (entries.length === 0) {
            return inline<string>("'{}'::json")
        }
        // An aggregate written in the row's own SELECT would belong to that SELECT, not to the grouped query: count(*)
        // would count one row. Nor may a key be cut.
        if (options?.aggregates === true || entries.some((e) => utf8Length(e.key) > MAX_NAME_BYTES)) {
            return fieldOf<string>({
                render(ctx) {
                    const parts = entries.map(
                        (e) =>
                            `${keyLiteral(e.key)} || ':' || coalesce(${valueOf(e.field.render(ctx), e.type)}::text, 'null')`
                    )
                    return `('{' || array_to_string(array[${parts.join(', ')}], ',') || '}')::json`
                }
            })
        }
        return fieldOf<string>({
            render(ctx) {
                const columns = entries.map((e) => `${columnOf(e.field.render(ctx), e.type)} AS ${quoteKey(e.key)}`)
                return `(SELECT to_json(r) FROM (SELECT ${columns.join(', ')}) AS r)`
            }
        })
    }

    jsonValue(field: Field<unknown>, type: JsonFieldType): Field<string> {
        return fieldOf<string>({ render: (ctx) => valueOf(field.render(ctx), type) })
    }

    jsonArrayAgg(jsonElement: Field<string>, order?: readonly SortField[] | null): Field<string> {
        if (order == null || order.length === 0) {
            return fieldOf<string>({
                render: (ctx) => `coalesce(json_agg(${jsonElement.render(ctx)}), '[]'::json)`
            })
        }
        const sort = new SqlList(order)
        return fieldOf<string>({
            render: (ctx) => `coalesce(json_agg(${jsonElement.render(ctx)} ORDER BY ${sort.render(ctx)}), '[]'::json)`
        })
    }

    jsonText(json: Field<string>): Field<string> {
        return fieldOf<string>({ render: (ctx) => `(${json.render(ctx)})::text` })
    }

    supportsCorrelatedDerivedTable(): boolean {
        return true
    }

    supportsOrderedAggregation(): boolean {
        return true
    }

    supportsLateralJoin(): boolean {
        return true
    }
}
