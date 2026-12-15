/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

export {
    PgliteTransactionService,
    type PgliteExecutor,
    type PgliteQueryResult,
    type PgliteResult,
    type PgliteSession,
    type PgliteTransactionOptions
} from './PgliteTransactionService.js'
export {
    DEFAULT_MAX_PREPARED,
    isPgliteProtocol,
    PreparedPgliteSession,
    type PgliteBackendMessage,
    type PgliteProtocol,
    type PreparedPgliteOptions
} from './PreparedPgliteSession.js'
export type { PendingDatabase } from './opening.js'
