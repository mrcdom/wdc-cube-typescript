/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import type { Client } from '@elastic/elasticsearch'
import { esTestClient } from './test-fixtures/esClient.js'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { catalogConformance, writesConformance } from 'wdc-persistence-conformance'

import { elasticExecutor } from './EsExecutor.js'
import { createEsCatalog, type IndexingClient } from './test-fixtures/esCatalog.js'

// The catalog and writes suites of wdc-persistence-conformance — the same checks the SQL repositories pass — over
// a real Elasticsearch: WDC_ES_URL=http://localhost:9200 (security off). Without it, the suite is skipped.
const ES_URL = process.env.WDC_ES_URL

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
