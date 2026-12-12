/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { QueryAmbient } from 'wdc-persistence-domain'

import type { Select } from '../sql/Statement.js'
import type { TableLike } from '../sql/Table.js'
import type { JsonDialect } from './JsonDialect.js'
import type { JoinSpec, JsonJoin } from './JsonJoin.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'

/**
 * The ambient values of a query — `QueryAmbient` of `wdc-persistence-domain`, declared once by the application for both
 * backends (augment `'wdc-persistence-domain'`), passed with each query (`fetch(prj, where, { ambient })`) and read by
 * the column getters, orderings, relation clauses and where clauses from the {@link QueryContext} they receive:
 *
 * ```ts
 * declare module 'wdc-persistence-domain' {
 *     interface QueryAmbient {
 *         readonly locale: 'en-US' | 'pt-BR'
 *         readonly day: string
 *     }
 * }
 *
 * qb.addStr('name', (t, ctx) => translated(t.NAME, ctx.ambient.locale))
 * ```
 */
export type { QueryAmbient }

/**
 * Building context of a query: manages unique aliases, gives the {@link JsonDialect} in use and the {@link ambient}
 * values the query was asked with.
 *
 * One context serves the whole statement — the root query and every subselect of it — so no two table instances of
 * the statement share an alias.
 */
export class QueryContext {
    readonly #dialect: JsonDialect
    readonly #ambient: QueryAmbient | undefined
    #uniqueInt = 0
    #exactNumbers = false
    /** The joins asked for, per join and per qualifier of the row's table: the joined table. */
    readonly #joined = new Map<JsonJoin<never, TableLike>, Map<string, TableLike>>()
    /** The select that reads each table (by qualifier), once it is known: the joins asked for it go to its `FROM`. */
    readonly #readers = new Map<string, Select>()
    /** The joins asked for a table whose select is not known yet, by qualifier. */
    readonly #pending = new Map<string, JoinSpec<TableLike>[]>()

    constructor(dialect: JsonDialect = PostgresJsonDialect.INSTANCE, ambient?: QueryAmbient) {
        this.#dialect = dialect
        this.#ambient = ambient
    }

    /** The name followed by a number unique in this context (`p1`, `u2`). */
    alias(name: string): string {
        return name + this.nextUniqueInt()
    }

    nextUniqueInt(): number {
        return ++this.#uniqueInt
    }

    dialect(): JsonDialect {
        return this.#dialect
    }

    /**
     * The ambient values the query was asked with.
     *
     * @throws Error when the query was asked without them: a mapping that reads them cannot guess
     */
    get ambient(): QueryAmbient {
        if (this.#ambient === undefined) {
            throw new Error('the mapping reads the query ambient, and the query was asked without one ({ ambient })')
        }
        return this.#ambient
    }

    /** Whether the query was asked with ambient values. */
    hasAmbient(): boolean {
        return this.#ambient !== undefined
    }

    /**
     * Marks that the statement reads a number that must keep its exact text (a decimal, `addDec`): the rows are then
     * parsed keeping every number's text, instead of the native `JSON.parse`.
     */
    requireExactNumbers(): void {
        this.#exactNumbers = true
    }

    /** Whether some field of the statement needs the exact text of its numbers. */
    get exactNumbers(): boolean {
        return this.#exactNumbers
    }

    // :: Joins on demand

    /**
     * The table the join brings to the given row's table, joined (`LEFT JOIN … ON …`) to the select that reads that
     * table — once, however many times it is asked for. See {@link JsonJoin}.
     *
     * The library's selects take the joins (the root's, the slice's, the count's, a collection's, a relation's); a
     * statement built by hand takes them with {@link attachJoins}.
     */
    join<T extends TableLike, J extends TableLike>(table: T, join: JsonJoin<T, J>): J {
        const byTable = this.#joined.get(join as JsonJoin<never, TableLike>) ?? new Map<string, TableLike>()
        this.#joined.set(join as JsonJoin<never, TableLike>, byTable)
        const known = byTable.get(table.qualifier)
        if (known !== undefined) {
            return known as J
        }
        const spec = join.build(table, this, `${table.qualifier}_${join.name}`)
        byTable.set(table.qualifier, spec.table)
        const reader = this.#readers.get(table.qualifier)
        if (reader !== undefined) {
            reader.leftJoin(spec.table, spec.on)
        } else {
            const pending = this.#pending.get(table.qualifier) ?? []
            pending.push(spec)
            this.#pending.set(table.qualifier, pending)
        }
        return spec.table
    }

    /**
     * Says which select reads the table: the joins asked for it ({@link join}), before and after, go to that select's
     * `FROM` (attached to its last `FROM` item). Returns the select.
     */
    attachJoins(query: Select, table: TableLike): Select {
        this.#readers.set(table.qualifier, query)
        const pending = this.#pending.get(table.qualifier)
        if (pending !== undefined) {
            this.#pending.delete(table.qualifier)
            for (const spec of pending) {
                query.leftJoin(spec.table, spec.on)
            }
        }
        return query
    }

    /**
     * Refuses a statement with a join asked for a table that no select of it reads: its columns would refer to an
     * alias the statement does not declare.
     *
     * @throws Error naming the table and the join
     */
    checkJoins(): void {
        for (const [qualifier, pending] of this.#pending) {
            const names = pending.map((spec) => spec.table.qualifier).join(', ')
            throw new Error(`joined ${names} to ${qualifier}, which no select of the statement reads (attachJoins)`)
        }
    }
}
