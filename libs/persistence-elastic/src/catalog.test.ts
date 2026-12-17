/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Client } from '@elastic/elasticsearch'
import { esTestClient } from './test-fixtures/esClient.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { catalogConformance, stockConformance, writesConformance } from 'wdc-persistence-conformance'
import { ProjectionValues, TextCriterion } from 'wdc-persistence-domain'

import { DocMappingBuilder, type DocQuery } from './DocQuery.js'
import { EsCriterionTranslator as T } from './EsCriterionTranslator.js'
import { elasticExecutor } from './EsExecutor.js'
import { createEsCatalog, type IndexingClient } from './test-fixtures/esCatalog.js'
import { createEsStock } from './test-fixtures/esStock.js'

// The catalog and writes suites of wdc-persistence-conformance — the same checks the SQL repositories pass — over
// a real Elasticsearch: WDC_ES_URL=http://localhost:9200 (security off). Without it, the suite is skipped.
const ES_URL = process.env.WDC_ES_URL
const PV = ProjectionValues.INSTANCE

describe.skipIf(!ES_URL)('catalog conformance — Elasticsearch (WDC_ES_URL)', () => {
    const index = `wdc_conformance_${process.pid}_${Date.now()}`
    let client: Client
    beforeAll(() => {
        client = esTestClient(ES_URL)
    })
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    const factory = () => createEsCatalog(client as unknown as IndexingClient, index, elasticExecutor(client))
    for (const check of [...catalogConformance(factory), ...writesConformance(factory)]) {
        it(check.name, () => check.run(), 60_000)
    }
})

// The stock suite: the products with their levels per unit as a nested list — a condition on one level, the order by
// the unit's stock — against the answers of SQL.
describe.skipIf(!ES_URL)('stock conformance — Elasticsearch (WDC_ES_URL)', () => {
    const index = `wdc_stock_${process.pid}_${Date.now()}`
    let client: Client
    beforeAll(() => {
        client = esTestClient(ES_URL)
    })
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    const factory = () => createEsStock(client as unknown as IndexingClient, index, elasticExecutor(client))
    for (const check of stockConformance(factory)) {
        it(check.name, () => check.run(), 60_000)
    }
})

// A folded pattern on a keyword with no folded subfield — a regexp of the forms of each letter — and, past the length
// of a regexp, the forms of the text; beside the same field with a folded subfield, which the catalog suite checks.
describe.skipIf(!ES_URL)('folded patterns — Elasticsearch (WDC_ES_URL)', () => {
    interface City {
        id?: string
        name?: string
    }
    const index = `wdc_folded_${process.pid}_${Date.now()}`
    let client: Client
    let CITIES: DocQuery<City>
    let FOLDED: DocQuery<City>
    const LONG = 'Vila ' + 'A'.repeat(40)
    const names = ['SÃO PAULO', 'São José dos Campos', 'Sao Carlos', 'Santos', 'Ribeirão Preto', 'Assis', LONG]
    beforeAll(async () => {
        client = esTestClient(ES_URL)
        const build = (fold: boolean) =>
            new DocMappingBuilder<City>()
                .setIndex(index)
                .setBeanFactory(() => ({}))
                .setExecutor(() => elasticExecutor(client))
                .setId('id')
                .addStr('id')
                .addStr('name', 'name', fold ? { fold: 'name.fold' } : {})
                .build()
        CITIES = build(false)
        FOLDED = build(true)
        const { settings, mappings } = FOLDED.toIndexMapping()
        await client.indices.create({ index, settings: settings as never, mappings: mappings as never })
        const operations = names.flatMap((name, i) => [
            { index: { _index: index, _id: String(i) } },
            { id: String(i), name }
        ])
        await client.bulk({ refresh: true, operations })
    })
    afterAll(async () => {
        await client?.indices.delete({ index, ignore_unavailable: true })
        await client?.close()
    })

    const sorted = (names: string[]) => names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const found = async (docs: DocQuery<City>, apply: (c: TextCriterion<object>) => unknown) => {
        const c = new TextCriterion<object>({}, 'name')
        apply(c)
        const where = T.translate(docs.field('name'), c)
        return sorted((await docs.fetch({ name: PV.str }, where, { limit: 100 })).map((city) => city.name ?? ''))
    }

    it('the same cities with the folded subfield and without it', async () => {
        for (const docs of [FOLDED, CITIES]) {
            expect(await found(docs, (c) => c.startingWithFolded('sao'))).toEqual(
                sorted(['SÃO PAULO', 'Sao Carlos', 'São José dos Campos'])
            )
            expect(await found(docs, (c) => c.containingFolded('São'))).toEqual(
                sorted(['SÃO PAULO', 'Sao Carlos', 'São José dos Campos'])
            )
            expect(await found(docs, (c) => c.containingFolded('ÃO'))).toEqual(
                sorted(['Ribeirão Preto', 'SÃO PAULO', 'Sao Carlos', 'São José dos Campos'])
            )
            expect(await found(docs, (c) => c.containingFolded('JOSE DOS'))).toEqual(['São José dos Campos'])
            expect(await found(docs, (c) => c.not().containingFolded('são'))).toEqual(
                sorted(['Assis', 'Ribeirão Preto', 'Santos', LONG])
            )
        }
    })

    it('past the length of a regexp, the forms of the text, case-insensitive', async () => {
        expect(await found(CITIES, (c) => c.containingFolded('vila ' + 'a'.repeat(40)))).toEqual([LONG])
        expect(await found(CITIES, (c) => c.containingFolded('x'.repeat(40)))).toEqual([])
    })
})
