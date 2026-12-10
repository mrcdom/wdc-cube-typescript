/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// :: Tables
export {
    MemoryTable,
    MemoryIndex,
    type MemoryTableOptions,
    type MemoryChange,
    type ChangeTracker
} from './table/MemoryTable.js'

// :: Queries
export {
    MemoryCriterionTranslator,
    likePattern,
    type RowCondition,
    type ValueConverter
} from './query/MemoryCriterionTranslator.js'
export { MemoryOrder, type SortKey, type RowComparator } from './query/MemoryOrder.js'
export {
    MemoryQueryBuilder,
    MemoryQuery,
    MemoryRelationKey,
    type BeanGetter,
    type BeanSetter,
    type RowColumn,
    type RowSource,
    type MemoryJoin,
    type MemoryOrdering,
    type CriterionCondition
} from './query/MemoryQueryBuilder.js'

// :: Transactions
export {
    MemoryTransactionService,
    PARTICIPANT_FAILED,
    type CommitHook,
    type MemoryTransactionServiceOptions
} from './transaction/MemoryTransactionService.js'

// :: Values
export { cloneValue, cloneRow, compareValues, sameValue, roundDecimal } from './util/values.js'
