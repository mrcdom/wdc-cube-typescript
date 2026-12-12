/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

export type { Connection, ConnectionPool, ConnectionPoolSource, QueryResult } from './connection/Connection.js'
export { TransactionAwareConnectionProvider } from './connection/TransactionAwareConnectionProvider.js'
export { TransactionScope } from './transaction/TransactionScope.js'
export { TransactionServiceImpl } from './transaction/TransactionServiceImpl.js'
