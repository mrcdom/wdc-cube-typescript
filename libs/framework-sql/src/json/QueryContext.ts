/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { QueryAmbient } from 'wdc-framework-domain'

import type { JsonDialect } from './JsonDialect.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'

/**
 * The ambient values of a query — `QueryAmbient` of `wdc-framework-domain`, declared once by the application for both
 * backends (augment `'wdc-framework-domain'`), passed with each query (`fetch(prj, where, { ambient })`) and read by
 * the column getters, orderings, relation clauses and where clauses from the {@link QueryContext} they receive:
 *
 * ```ts
 * declare module 'wdc-framework-domain' {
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
}
