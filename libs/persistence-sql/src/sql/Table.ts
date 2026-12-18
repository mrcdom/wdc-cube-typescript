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
 * A table of the database, with a typed field per column. Subclasses declare the columns and keep a constructor that
 * takes only the alias, so {@link as} can make another instance (the schema, when given, is the subclass's own):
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
    readonly #schema: string | undefined
    readonly #columns: Column[] = []
    readonly #primaryKey: Column[] = []

    /**
     * @param name the table's name
     * @param alias the alias of this instance
     * @param schema the schema it is in: written before the name (`"dbo"."T"`); left out, the session's `search_path`
     *   finds the table. The columns are qualified by the alias, or the name alone, either way.
     */
    protected constructor(name: string, alias?: string, schema?: string) {
        this.#name = name
        this.#alias = alias
        this.#schema = schema
    }

    /** The table's name in the schema. */
    get tableName(): string {
        return this.#name
    }

    /** The schema of the table, if it names one. */
    get schema(): string | undefined {
        return this.#schema
    }

    /** The name as a statement writes it: `"T"`, or `"dbo"."T"` with a schema. */
    get qualifiedName(): string {
        return qualified(this.#schema, this.#name)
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
        const name = this.qualifiedName
        return this.#alias === undefined ? name : `${name} AS ${quoteName(this.#alias)}`
    }
}

function qualified(schema: string | undefined, name: string): string {
    return schema === undefined ? quoteName(name) : `${quoteName(schema)}.${quoteName(name)}`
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

/** A sequence of the database; with a schema, `nextval` names it (`"dbo"."SQ"`), else the `search_path` finds it. */
export class Sequence {
    constructor(
        readonly name: string,
        readonly schema?: string
    ) {}

    /** `nextval('"NAME"')`, or `nextval('"dbo"."NAME"')`. */
    nextval(): Field<number> {
        return inline<number>(`nextval(${quoteText(qualified(this.schema, this.name))})`)
    }
}

/**
 * The SQL type of a column of a {@link ValuesTable}: a type name, with its modifiers or `[]`, as `bigint`,
 * `numeric(20, 2)`, `text[]` or `dbo.status`. Inlined in the statement (the casts of the values): never from user
 * input — the text is checked to be a type name.
 */
export type SqlTypeName = string

const TYPE_NAME = /^[A-Za-z_][A-Za-z0-9_ .]*(\(\s*\d+(\s*,\s*\d+)?\s*\))?(\s*\[\])*$/

function checkedType(column: string, type: SqlTypeName): string {
    if (!TYPE_NAME.test(type)) {
        throw new Error(`the type of the column ${column} is not a type name: ${JSON.stringify(type)}`)
    }
    return type
}

/**
 * A list of rows read as a table, to insert or join them: `(VALUES ($1::bigint, $2::text), …) AS "v"("a", "b")`, or
 * `unnest($1::bigint[], $2::text[]) AS "v"("a", "b")`. Each column has its SQL type, so the values are cast to it — a
 * parameter of `VALUES` alone is text. Its columns are read with {@link field}:
 *
 * ```ts
 * const v = valuesTable('v', { product: 'bigint', unit: 'bigint' }, [[1, 10], [2, 10]])
 * insertInto(EN_STOCK, [EN_STOCK.PRODUCT_ID, EN_STOCK.UNIT_ID])
 *     .select(select(v.field('product'), v.field('unit')).from(v))
 *     .onConflict(EN_STOCK.PRODUCT_ID, EN_STOCK.UNIT_ID)
 *     .doNothing()
 * ```
 */
export class ValuesTable<K extends string = string> implements TableLike {
    readonly #columns: readonly (readonly [K, string])[]
    readonly #rows: readonly (readonly unknown[])[]
    readonly #unnest: boolean

    /** @internal use {@link valuesTable} or {@link unnestTable} */
    constructor(
        readonly qualifier: string,
        columns: { readonly [name in K]: SqlTypeName },
        rows: readonly (readonly unknown[])[],
        unnest: boolean
    ) {
        this.#columns = (Object.entries(columns) as [K, string][]).map(([name, type]) => [
            name,
            checkedType(name, type)
        ])
        if (this.#columns.length === 0) {
            throw new Error(`the values table ${qualifier} has no column`)
        }
        rows.forEach((row, i) => {
            if (row.length !== this.#columns.length) {
                throw new Error(
                    `row ${i} of the values table ${qualifier} has ${row.length} values for ${this.#columns.length} columns`
                )
            }
        })
        if (unnest) {
            for (const [name, type] of this.#columns) {
                if (type.endsWith(']')) throw new Error(`unnest flattens arrays: the column ${name} cannot be ${type}`)
            }
        }
        this.#rows = rows
        this.#unnest = unnest
    }

    /** A column of the rows, by its name. */
    field<T = unknown>(name: K): Column<T> {
        if (!this.#columns.some(([n]) => n === name)) {
            throw new Error(`the values table ${this.qualifier} has no column ${name}`)
        }
        return new Column<T>(this, name)
    }

    /** How many rows it holds. */
    get rowCount(): number {
        return this.#rows.length
    }

    render(ctx: RenderContext): string {
        const names = `${quoteName(this.qualifier)}(${this.#columns.map(([n]) => quoteName(n)).join(', ')})`
        if (this.#unnest) {
            const arrays = this.#columns.map(([, type], c) => `${ctx.bind(this.#rows.map((row) => row[c]))}::${type}[]`)
            return `unnest(${arrays.join(', ')}) AS ${names}`
        }
        if (this.#rows.length === 0) {
            // VALUES holds a row at least: no row is a select of none, of the same types
            return `(SELECT ${this.#columns.map(([, type]) => `NULL::${type}`).join(', ')} WHERE FALSE) AS ${names}`
        }
        const cast = (value: unknown, type: string) =>
            value instanceof Field ? `(${value.render(ctx)})::${type}` : `${ctx.bind(value)}::${type}`
        const tuples = this.#rows.map((row) => '(' + row.map((v, c) => cast(v, this.#columns[c]![1])).join(', ') + ')')
        return `(VALUES ${tuples.join(', ')}) AS ${names}`
    }
}

/**
 * Rows as a table, one parameter a value: `(VALUES ($1::bigint, $2::text), …) AS "alias"("a", "b")`. No row is a
 * table of none. For many rows, {@link unnestTable} keeps the statement's text and its parameters to one per column.
 */
export function valuesTable<K extends string>(
    alias: string,
    columns: { readonly [name in K]: SqlTypeName },
    rows: readonly (readonly unknown[])[]
): ValuesTable<K> {
    return new ValuesTable(alias, columns, rows, false)
}

/**
 * Rows as a table, one array parameter a column: `unnest($1::bigint[], $2::text[]) AS "alias"("a", "b")` — the same
 * text whatever the number of rows, and far from PostgreSQL's 65535 parameters. A column cannot be an array itself.
 */
export function unnestTable<K extends string>(
    alias: string,
    columns: { readonly [name in K]: SqlTypeName },
    rows: readonly (readonly unknown[])[]
): ValuesTable<K> {
    return new ValuesTable(alias, columns, rows, true)
}
