/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// :: Executor
export {
    elasticExecutor,
    EsErrors,
    type EsExecutor,
    type EsSearchClient,
    type ElasticExecutorOptions,
    type EsQuery,
    type EsSortClause,
    type EsSearchRequest,
    type EsSearchResponse,
    type EsHit,
    type EsRefresh,
    type EsVersion,
    type EsIndexRequest,
    type EsUpdateRequest,
    type EsDeleteRequest,
    type EsDeleteByQueryRequest,
    type EsWriteResult,
    type EsBulkOperation,
    type EsBulkItem,
    type EsCreateIndexRequest
} from './EsExecutor.js'

// :: Mapping
export type { PartitionsOptions } from './DocFieldsBuilder.js'
export {
    DocSort,
    partitionOf,
    type DocField,
    type DocKind,
    type Blank,
    type GeoPoint,
    type Partitions,
    type DocNestedSort,
    type NestedSortMode,
    type NestedSortOptions
} from './DocField.js'
export {
    DocMappingBuilder,
    type DocQuery,
    type DocQueryOptions,
    type DocFetchOptions,
    type DocCursorOptions,
    type DocStreamOptions,
    type DocValuesOptions,
    type DocValuesMemo,
    type DocDistinctName,
    type DocDistinctField,
    type DocDistinctValue,
    type DocDistinctValues,
    type DocDistinctValuesOptions,
    type DocDistinctValuesOfOptions,
    type DocLabelFrom,
    type StrOptions,
    type FieldOptions,
    type IndexDefinition
} from './DocQuery.js'

// :: Writes
export {
    BulkWriteException,
    type DocWriteOptions,
    type DocDeleteOptions,
    type DocDeleteWhereOptions,
    type DocBulkOperation,
    type DocBulkOptions,
    type DocIndexOptions
} from './DocWrite.js'

// :: Relations
export {
    DocElementBuilder,
    type DocElement,
    type DocScope,
    type NestedScope,
    type ChildScope,
    type ParentScope,
    type RelationTarget,
    type Target,
    type ElementOf
} from './DocRelation.js'

// :: Criteria
export { EsCriterionTranslator, type EsConverter } from './EsCriterionTranslator.js'
export type { DocAggregateSpec, DocAggregateOptions, DocApproximate } from './DocAggregate.js'
// for an executor that runs no Painless (wdc-persistence-orama): the script of Measure.sumOf, recognised by its source
export { SUM_OF_SCRIPT } from './DocAggregate.js'
