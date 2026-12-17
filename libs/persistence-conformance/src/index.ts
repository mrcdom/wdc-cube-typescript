/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * The conformance suites of the persistence libraries, over the store example (`User`, `Product`, `Purchase`,
 * `PurchaseItem`, their criteria and repositories): the store suite, which a backend that writes and has transactions
 * passes, and the catalog suite — the reading of the products — which every backend passes, a search engine included.
 */
export * from './store.js'
export { storeConformance, seedStore, type ConformanceCheck, type StoreFactory, type Seed } from './checks.js'
export { assert, ConformanceError } from './assert.js'
export {
    catalogConformance,
    seedCatalog,
    type Catalog,
    type CatalogFactory,
    type CatalogSeed,
    type ProductReader
} from './catalog.js'
export { writesConformance, type ProductWriter, type WritingCatalog, type WritingCatalogFactory } from './writes.js'
export {
    stockConformance,
    StockCriteria,
    StockOrderBy,
    STOCK_SEED,
    type Stock,
    type StockFactory,
    type StockLevel,
    type StockReader,
    type StockedProduct
} from './stock.js'
