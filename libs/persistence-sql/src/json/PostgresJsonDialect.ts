/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { fieldOf, inline, type Field, type SortField } from '../sql/Field.js'
import { SqlList, type RenderContext } from '../sql/Sql.js'
import type { JsonDialect, JsonFieldEntry, JsonFieldType } from './JsonDialect.js'

function escapeKey(key: string): string {
    return key.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll("'", "''")
}

/** The JSON value expression of an entry. */
function valueExpr(e: JsonFieldEntry, ctx: RenderContext): string {
    return valueOf(e.field.render(ctx), e.type)
}

function valueOf(value: string, type: JsonFieldType): string {
    switch (type) {
        // encode() breaks lines every 76 chars (RFC 2045); the reader skips them
        case 'BINARY':
            return `coalesce(to_json(encode(${value}, 'base64'))::text, 'null')`
        case 'RAW_JSON':
            return `coalesce(${value}, 'null')`
        case 'JSON':
            return `coalesce((${value})::text, 'null')`
        default:
            return `coalesce(to_json(${value})::text, 'null')`
    }
}

/**
 * JSON dialect for PostgreSQL (and YugabyteDB).
 *
 * <h2>Technical choice: why not `json_build_object()`?</h2>
 *
 * The native function `json_build_object('k1', v1, 'k2', v2, ...)` takes two arguments per field (key + value).
 * PostgreSQL defines `FUNC_MAX_ARGS = 100` as a compile-time constant in the binaries shipped by the distros. This
 * limits `json_build_object` to <b>50 fields</b> per call — and changing that limit requires recompiling PostgreSQL.
 * It uses instead:
 *
 * ```sql
 * '{' || array_to_string(array[
 *   '"id":' || coalesce(to_json(t.id)::text, 'null'),
 *   '"name":' || coalesce(to_json(t.name)::text, 'null'),
 *   '"image":' || coalesce(to_json(encode(t.image, 'base64'))::text, 'null')
 * ], ',') || '}'
 * ```
 *
 * - `array[e1, e2, ..., eN]` is an array constructor, not a function — not subject to `FUNC_MAX_ARGS`.
 * - `array_to_string` takes only 3 fixed arguments.
 * - `to_json()` serializes any PostgreSQL type to valid JSON.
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

    jsonObject(entries: readonly JsonFieldEntry[]): Field<string> {
        if (entries.length === 0) {
            return inline<string>("'{}'")
        }
        return fieldOf<string>({
            render(ctx) {
                const parts = entries.map((e) => `'"${escapeKey(e.key)}":' || ${valueExpr(e, ctx)}`)
                return `('{' || array_to_string(array[\n  ${parts.join(',\n  ')}\n], ',') || '}')`
            }
        })
    }

    jsonValue(field: Field<unknown>, type: JsonFieldType): Field<string> {
        return fieldOf<string>({ render: (ctx) => valueOf(field.render(ctx), type) })
    }

    jsonArrayAgg(jsonElement: Field<string>, order?: readonly SortField[] | null): Field<string> {
        if (order == null || order.length === 0) {
            return fieldOf<string>({
                render: (ctx) => `('[' || COALESCE(string_agg(${jsonElement.render(ctx)}, ','), '') || ']')`
            })
        }
        const sort = new SqlList(order)
        return fieldOf<string>({
            render: (ctx) =>
                `('[' || COALESCE(string_agg(${jsonElement.render(ctx)}, ',' ORDER BY ${sort.render(ctx)}), '') || ']')`
        })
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
