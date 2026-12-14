/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { or, type Condition, type Field } from '../sql/Field.js'
import type { Table } from '../sql/Table.js'
import { jsonFieldEntry, type JsonFieldEntry, type JsonFieldType } from './JsonDialect.js'
import type { QueryContext } from './QueryContext.js'

/**
 * Picks a column (or builds an expression) of a table instance. The context gives the ambient values of the query
 * ({@link QueryContext.ambient}: language, reference day…), for expressions that depend on them. A nullable column
 * fits (`Column<number | null>`): a null reads as an absent field.
 */
export type ColumnOf<T, V> = (table: T, ctx: QueryContext) => Field<V | null>

/**
 * The mapping between the key of an associated entity and the column that holds it on this side.
 *
 * It serves a shortcut: when the association's projection asks for <b>only the key</b>, the value is already in the
 * current row — it is the foreign key column. Fetching it from the other side would be a subselect to find out what is
 * already known.
 *
 * <b>The method names are those of {@link JsonQueryBuilder} on purpose.</b> The key is declared from the same column
 * type with which the scalar field would be declared, and identical names make it impossible to pick one type here and
 * another there — which would produce JSON that the child's reader does not recognize.
 *
 * @typeParam T the table on this side, where the foreign key column lives
 */
export class RelationKey<T extends Table> {
    readonly #names: string[] = []
    readonly #columns: ColumnOf<T, unknown>[] = []
    readonly #types: JsonFieldType[] = []

    /** Long field of the child key, stored in this column. */
    addI64(fn: string, column: ColumnOf<T, number>): this {
        return this.#add(fn, column, 'NUMBER')
    }

    /** Integer field of the child key, stored in this column. */
    addI32(fn: string, column: ColumnOf<T, number>): this {
        return this.#add(fn, column, 'NUMBER')
    }

    /** Double field of the child key, stored in this column. */
    addF64(fn: string, column: ColumnOf<T, number>): this {
        return this.#add(fn, column, 'NUMBER')
    }

    /** Decimal field of the child key, stored in this column. */
    addDec(fn: string, column: ColumnOf<T, string | number>): this {
        return this.#add(fn, column, 'DECIMAL')
    }

    /** String field of the child key, stored in this column. */
    addStr(fn: string, column: ColumnOf<T, string>): this {
        return this.#add(fn, column, 'STRING')
    }

    /** Enum field of the child key, stored in this column as text. */
    addEnm(fn: string, column: ColumnOf<T, string>): this {
        return this.#add(fn, column, 'STRING')
    }

    /** Boolean field of the child key, stored in this column. */
    addBit(fn: string, column: ColumnOf<T, boolean>): this {
        return this.#add(fn, column, 'BOOLEAN')
    }

    /** Date-time field with time zone of the child key, stored in this column. */
    addOdt(fn: string, column: ColumnOf<T, Date | string>): this {
        return this.#add(fn, column, 'DATETIME')
    }

    /** Date-time field without time zone of the child key, stored in this column. */
    addLdt(fn: string, column: ColumnOf<T, Date | string>): this {
        return this.#add(fn, column, 'DATETIME')
    }

    /** Date field (ISO text) of the child key, stored in this column. */
    addDate(fn: string, column: ColumnOf<T, string>): this {
        return this.#add(fn, column, 'STRING')
    }

    /** Binary field of the child key, stored in this column. */
    addBin(fn: string, column: ColumnOf<T, Uint8Array>): this {
        return this.#add(fn, column, 'BINARY')
    }

    #add(fn: string, column: ColumnOf<T, unknown>, type: JsonFieldType): this {
        if (!this.#names.includes(fn)) {
            this.#names.push(fn)
            this.#columns.push(column)
            this.#types.push(type)
        }
        return this
    }

    /** The fields this key covers — they are what is checked to tell whether the projection asked for more. */
    names(): readonly string[] {
        return this.#names
    }

    isEmpty(): boolean {
        return this.#names.length === 0
    }

    /** The key object, built from the columns of this row. */
    entries(table: T, ctx: QueryContext): JsonFieldEntry[] {
        return this.#names.map((name, i) => jsonFieldEntry(name, this.#columns[i](table, ctx), this.#types[i]))
    }

    /**
     * Whether this row refers to no associated entity: some key column is null (as a composite foreign key with a
     * null column is not enforced — `MATCH SIMPLE`).
     */
    isNull(table: T, ctx: QueryContext): Condition {
        return or(...this.#columns.map((column) => column(table, ctx).isNull()))
    }
}
