/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { JsonDialect } from './JsonDialect.js'
import { PostgresJsonDialect } from './PostgresJsonDialect.js'

/**
 * Building context of a query: manages unique aliases and gives the {@link JsonDialect} in use.
 *
 * One context serves the whole statement — the root query and every subselect of it — so no two table instances of
 * the statement share an alias.
 */
export class QueryContext {
    readonly #dialect: JsonDialect
    #uniqueInt = 0

    constructor(dialect: JsonDialect = PostgresJsonDialect.INSTANCE) {
        this.#dialect = dialect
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
}
