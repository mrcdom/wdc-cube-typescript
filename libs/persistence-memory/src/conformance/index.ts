/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * The conformance suite of the store example: the domain (`User`, `Product`, `Purchase`, `PurchaseItem`, their
 * criteria and repositories) and the checks a backend's repositories must pass.
 */
export * from './store.js'
export { storeConformance, seedStore, type ConformanceCheck, type StoreFactory, type Seed } from './checks.js'
export { assert, ConformanceError } from './assert.js'
