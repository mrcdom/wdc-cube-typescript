/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// :: Exceptions
export {
    BusinessException,
    InvalidRequestException,
    ConstraintViolationException,
    ConcurrentUpdateException,
    UnsupportedOperationException,
    NotFoundException,
    OfflineException,
    AccessDeniedException,
    TransactionConflictException,
    TooManyRequestsException,
    TransactionLimitExceededException,
    ResultTooLargeException
} from './exception/BusinessException.js'

// :: Criteria
export { Operator } from './criteria/Operator.js'
export { Words } from './criteria/Words.js'
export {
    Criterion,
    ComparableCriterion,
    TextCriterion,
    Predicate,
    type Join,
    type PredicateSets
} from './criteria/Criterion.js'
export { Criteria } from './criteria/Criteria.js'
export {
    CriterionCodec,
    type JsonValue,
    type JsonObject,
    type CriterionJson,
    type PredicateJson,
    type ValueReader,
    type ValueWriter
} from './criteria/CriterionCodec.js'

// :: Projection
export { type HasSlice, type HasCriteria, hasSlice, hasCriteria } from './projection/HasSlice.js'
export { ProjectionList, ProjectionSet } from './projection/ProjectionList.js'
export { ProjectionValues } from './projection/ProjectionValues.js'
export { criteriaOf, filteredBean } from './projection/FilteredBean.js'
export { type BeanKeys, beanGetter, beanSetter } from './projection/BeanKeys.js'
export {
    ProjectionCollectionCodec,
    type ProjectionEnvelope,
    type ShapeReader,
    type ShapeWriter,
    type CriteriaReader,
    type CriteriaWriter
} from './projection/ProjectionCollectionCodec.js'

// :: Repository
export { Page, type Counted } from './pagination/Page.js'
export { Cursor, type Slice, type CursorValue } from './pagination/Cursor.js'
export { RowCap } from './repository/RowCap.js'
export { deepEquals } from './repository/deepEquals.js'
export type { QueryAmbient } from './repository/QueryAmbient.js'
export {
    ReadOnlyRepository,
    Repository,
    AbstractReadOnlyRepository,
    AbstractRepository,
    type StreamOptions,
    type CheckedStream
} from './repository/Repository.js'
export {
    Measure,
    Group,
    Aggregates,
    type TimeUnit,
    type TimeGroup,
    type Range,
    type RangeGroup,
    type CaseGroup,
    type TileGroup,
    type GroupKey,
    type AggregateFunction,
    type MeasureOptions,
    type AggregateOrder,
    type AggregateSpec,
    type AggregateValue,
    type AggregateRow,
    type AggregatingRepository
} from './repository/Aggregate.js'
export {
    DistinctValuesRule,
    type DistinctValue,
    type DistinctValues,
    type DistinctValuesOptions,
    type DistinctValuesRepository
} from './repository/DistinctValues.js'

// :: Transaction
export type { TransactionContext } from './transaction/TransactionContext.js'
export type { TransactionService, TransactionWork } from './transaction/TransactionService.js'
export { AfterCommitTasks, type AfterCommitTask } from './transaction/AfterCommitTasks.js'
export {
    TransactionException,
    TransactionNotAllowedException,
    TransactionRequiredException,
    TransactionSystemException,
    UnknownTransactionException
} from './transaction/TransactionException.js'
