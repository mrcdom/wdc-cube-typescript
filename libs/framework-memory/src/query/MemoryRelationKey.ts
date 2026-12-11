/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { MemoryQueryContext } from './MemoryQueryContext.js'

/**
 * Reads a column of a stored row — the in-memory "column" of the SQL mapping (`ColumnOf`). The context gives the
 * ambient values of the query (`ctx.ambient`: the request's database, language, reference day…).
 */
export type RowColumn<Row, V> = (row: Readonly<Row>, ctx: MemoryQueryContext) => V | null | undefined

/**
 * The key of an associated entity that the parent row already holds (its foreign key column) — the in-memory
 * `RelationKey`. The names are the **child's** field names. It serves the relation three ways (see
 * {@link MemoryQueryBuilder.addBeanField}):
 *
 * - a projection of the child that asks for nothing beyond these fields is built from the parent row, without looking
 *   the child up;
 * - a parent row with a null key column (any of them) has no related bean (the field stays unset, never `{}`);
 * - a related row that is missing (a loose reference) still gives the child bean with its key.
 *
 * The method names are those of the field kinds (as the SQL `RelationKey`); in memory they all do the same.
 */
export class MemoryRelationKey<Row> {
    readonly #entries: { name: string; column: RowColumn<Row, unknown> }[] = []

    /** @internal Created by {@link MemoryQueryBuilder.addBeanField}. */
    constructor() {
        // Only the builder instantiates it.
    }

    /** The child field `name` is the value of `column` in this row. */
    add(name: string, column: RowColumn<Row, unknown>): this {
        if (!this.#entries.some((e) => e.name === name)) this.#entries.push({ name, column })
        return this
    }
    addI64(name: string, column: RowColumn<Row, number>): this {
        return this.add(name, column)
    }
    addI32(name: string, column: RowColumn<Row, number>): this {
        return this.add(name, column)
    }
    addF64(name: string, column: RowColumn<Row, number>): this {
        return this.add(name, column)
    }
    addDec(name: string, column: RowColumn<Row, string | number>): this {
        return this.add(name, column)
    }
    addStr(name: string, column: RowColumn<Row, string>): this {
        return this.add(name, column)
    }
    addEnm(name: string, column: RowColumn<Row, string>): this {
        return this.add(name, column)
    }
    addBit(name: string, column: RowColumn<Row, boolean>): this {
        return this.add(name, column)
    }
    addOdt(name: string, column: RowColumn<Row, Date>): this {
        return this.add(name, column)
    }
    addLdt(name: string, column: RowColumn<Row, Date>): this {
        return this.add(name, column)
    }
    addDate(name: string, column: RowColumn<Row, string>): this {
        return this.add(name, column)
    }
    addBin(name: string, column: RowColumn<Row, Uint8Array>): this {
        return this.add(name, column)
    }

    /** The child fields this key covers. */
    get names(): readonly string[] {
        return this.#entries.map((e) => e.name)
    }
    /** @internal */
    get entries(): readonly { name: string; column: RowColumn<Row, unknown> }[] {
        return this.#entries
    }
}
