/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { describe, expect, it } from 'vitest'
import { catalogConformance, stockConformance, writesConformance } from 'wdc-persistence-conformance'
import { UnsupportedOperationException } from 'wdc-persistence-domain'
import type { EsBulkOperation, EsExecutor } from 'wdc-persistence-elastic'

// the catalog of the Elasticsearch tests, the way an application writes one: the same mapping and repository
import { createEsCatalog, type IndexingClient } from '../../persistence-elastic/src/test-fixtures/esCatalog.js'
import { createEsStock } from '../../persistence-elastic/src/test-fixtures/esStock.js'
import { oramaExecutor } from './OramaExecutor.js'

// The catalog suite of wdc-persistence-conformance — the checks the SQL and Elasticsearch repositories pass — over
// Orama, with no server: the same answers, or the feature refused by name.

/** The checks that ask for what Orama has no index for, and the feature each one is refused for. */
const REFUSED: { readonly [check: string]: RegExp } = {
    'operator: GT, GE, LT, LE': /range over the keyword field/,
    'ordering: text orders by code point (the C collation), whatever the locale': /range over the keyword field/,
    'operator: LIKE is case-sensitive, ILIKE is not; % and _ are wildcards': /wildcard/,
    'operator: containing and startingWith take the text literally': /wildcard/,
    // these use a pattern on the way to what they check; orama.test.ts checks the same without one
    'operator: a disjunctive field (or) joins its requests with OR': /wildcard/,
    'operator: anyOf groups (OR across fields), and a group without filter matches all': /wildcard/,
    'paging: fetchAndCount brings the slice and the total of the same reading': /wildcard/,
    'aggregate: groups by a field, a missing value a group of its own; the default order': /aggregation/,
    'aggregate: ordered by a measure, a top-N; a group of every row, also over none': /aggregation/,
    'aggregate: a filtered measure counts only the rows of its group that meet its criteria': /aggregation/,
    'aggregate: sumOf — the fields of each row added up as one measure, which orders and filters': /aggregation/,
    'aggregate: groups by ranges of a value, in their declared order; outside every range, the null group':
        /aggregation/,
    'aggregate: groups by named criteria, the first a row meets; none met, the null group': /aggregation/,
    'aggregate: first and last — the value of the row with the lowest and the highest of a field': /aggregation/,
    'aggregate: per — the first groups of each value of an outer key, in the order asked for': /aggregation/
}

describe('catalog conformance — Orama', () => {
    const factory = () => {
        const executor = oramaExecutor()
        return createEsCatalog(indexingClient(executor), 'products', executor)
    }
    for (const check of [...catalogConformance(factory), ...writesConformance(factory)]) {
        const refused = REFUSED[check.name]
        if (refused === undefined) {
            it(check.name, () => check.run())
        } else {
            it(`${check.name} — refused`, async () => {
                const error = await check.run().then(
                    () => undefined,
                    (e: unknown) => e
                )
                expect(error).toBeInstanceOf(UnsupportedOperationException)
                expect((error as Error).message).toMatch(refused)
            })
        }
    }
})

// The stock suite: a condition on one level of a unit and the order by its stock, the elements read by the executor.
describe('stock conformance — Orama', () => {
    const factory = () => {
        const executor = oramaExecutor()
        return createEsStock(indexingClient(executor), 'stock', executor)
    }
    for (const check of stockConformance(factory)) it(check.name, () => check.run())
})

/** What the fixtures need of the official client, over the executor: create the index, and index the documents. */
function indexingClient(executor: EsExecutor): IndexingClient {
    return {
        indices: {
            // a fresh executor for each check: its index is new
            delete: async () => undefined,
            create: async ({ index, settings, mappings }) =>
                executor.createIndex!({ index, settings: settings as object, mappings: mappings as object })
        },
        async bulk({ operations }) {
            const ops: EsBulkOperation[] = []
            for (let i = 0; i < operations.length; i += 2) {
                const action = operations[i] as { index: { _index: string; _id: string } }
                ops.push({
                    action: 'index',
                    index: action.index._index,
                    id: action.index._id,
                    document: operations[i + 1] as object
                })
            }
            const items = await executor.bulk!(ops)
            return { errors: items.some((item) => item.error !== undefined), items }
        }
    }
}
