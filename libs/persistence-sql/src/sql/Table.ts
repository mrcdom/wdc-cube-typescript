/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Field, inline } from './Field.js'
import { quoteName, quoteText, type RenderContext, type SqlNode } from './Sql.js'

/** Something a query reads from: a table, or a derived table. */
export interface TableLike extends SqlNode {
    /** The name its columns are qualified with: the alias, or the table's own name. */
    readonly qualifier: string
}

/** A column of a {@link Table}, qualified by the table's alias: `"p1"."NAME"`. */
export class Column<T = unknown> extends Field<T> {
    constructor(
        readonly table: TableLike,
        readonly name: string
    ) {
        super()
    }

    render(): string {
        return `${quoteName(this.table.qualifier)}.${quoteName(this.name)}`
    }
}

/** Options of a column declaration. */
export interface ColumnOptions {
    /** Whether the column belongs to the primary key. */
    readonly primaryKey?: boolean
}

/**
 * A table of the schema, with a typed field per column. Subclasses declare the columns and keep a constructor that
 * takes only the alias, so {@link as} can make another instance:
 *
 * ```ts
 * export class EnProduct extends Table {
 *     static readonly EN_PRODUCT = new EnProduct()
 *     constructor(alias?: string) {
 *         super('EN_PRODUCT', alias)
 *     }
 *     readonly ID = this.column<number>('ID', { primaryKey: true })
 *     readonly NAME = this.column<string>('NAME')
 * }
 *
 * const p = EnProduct.EN_PRODUCT.as('p')
 * select(p.NAME).from(p).where(p.ID.eq(1)) // SELECT "p"."NAME" FROM "EN_PRODUCT" AS "p" WHERE "p"."ID" = $1
 * ```
 */
export abstract class Table implements TableLike {
    readonly #name: string
    readonly #alias: string | undefined
    readonly #columns: Column[] = []
    readonly #primaryKey: Column[] = []

    protected constructor(name: string, alias?: string) {
        this.#name = name
        this.#alias = alias
    }

    /** The table's name in the schema. */
    get tableName(): string {
        return this.#name
    }

    /** The alias of this instance, if any. */
    get alias(): string | undefined {
        return this.#alias
    }

    get qualifier(): string {
        return this.#alias ?? this.#name
    }

    /** Declares a column; called from the subclass's field initializers. */
    protected column<T>(name: string, options?: ColumnOptions): Column<T> {
        const column = new Column<T>(this, name)
        this.#columns.push(column)
        if (options?.primaryKey) {
            this.#primaryKey.push(column)
        }
        return column
    }

    /** The columns, in declaration order. */
    fields(): readonly Column[] {
        return this.#columns
    }

    /** The primary key columns; empty when the table declares none. */
    primaryKey(): readonly Column[] {
        return this.#primaryKey
    }

    /** The column of this instance with the name of the given one (declared by any instance of the table). */
    field<T>(column: Column<T>): Column<T> | undefined {
        return this.#columns.find((c) => c.name === column.name) as Column<T> | undefined
    }

    /** Another instance of the table, under an alias. */
    as(alias: string): this {
        const ctor = this.constructor as new (alias?: string) => this
        return new ctor(alias)
    }

    render(): string {
        const name = quoteName(this.#name)
        return this.#alias === undefined ? name : `${name} AS ${quoteName(this.#alias)}`
    }
}

/** A query read as a table: `(select …) AS "alias"`. */
export class DerivedTable implements TableLike {
    constructor(
        readonly query: SqlNode,
        readonly qualifier: string
    ) {}

    render(ctx: RenderContext): string {
        return `(${this.query.render(ctx)}) AS ${quoteName(this.qualifier)}`
    }
}

/** A sequence of the schema. */
export class Sequence {
    constructor(readonly name: string) {}

    /** `nextval('"NAME"')`. */
    nextval(): Field<number> {
        return inline<number>(`nextval(${quoteText(quoteName(this.name))})`)
    }
}
