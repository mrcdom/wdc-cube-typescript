/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// :: SQL model
export {
    RenderContext,
    RawSql,
    Param,
    SqlTemplate,
    SqlList,
    quoteName,
    renderSql,
    type SqlNode,
    type RenderedSql
} from './sql/Sql.js'
export {
    Field,
    AliasedField,
    Condition,
    SortField,
    and,
    or,
    not,
    exists,
    condition,
    noCondition,
    val,
    inline,
    sql,
    subquery,
    count,
    row,
    type FieldOrValue
} from './sql/Field.js'
export {
    Table,
    Column,
    DerivedTable,
    Sequence,
    ValuesTable,
    valuesTable,
    unnestTable,
    type TableLike,
    type ColumnOptions,
    type SqlTypeName
} from './sql/Table.js'
export { wordsDdl, wordsIndex, trigramDdl, foldIndex, type TrigramDdlOptions } from './sql/Words.js'
export {
    Statement,
    Select,
    Insert,
    InsertRow,
    OnConflict,
    ConflictUpdate,
    Update,
    Delete,
    CommonTableExpression,
    select,
    selectOne,
    nextval,
    insertInto,
    update,
    deleteFrom,
    cte,
    statement,
    type ColumnSetter,
    type Excluded,
    type ConflictTargetOptions,
    type ForUpdateOptions,
    type JoinKind,
    type Selectable,
    type SqlExecutor,
    type SqlResult,
    type SqlRow
} from './sql/Statement.js'
export { DataGuard } from './sql/DataGuard.js'
export {
    generateTables,
    GENERATED_HEADER,
    type GenerateTablesOptions,
    type GeneratedFile
} from './codegen/generateTables.js'
export { diffChildren, type ChildListSpec, type ChildListDiff } from './sql/diffChildren.js'

// :: JSON projection
export {
    jsonFieldEntry,
    type JsonDialect,
    type JsonFieldEntry,
    type JsonFieldType,
    type JsonObjectOptions
} from './json/JsonDialect.js'
export { PostgresJsonDialect } from './json/PostgresJsonDialect.js'
export { QueryContext, type QueryAmbient } from './json/QueryContext.js'
export { JsonJoin, type JoinSpec } from './json/JsonJoin.js'
export { RelationKey, type ColumnOf } from './json/RelationKey.js'
export { JsonChildQueryBuilder } from './json/JsonChildQueryBuilder.js'
export type {
    JsonQuery,
    WhereClause,
    OrderFunction,
    QueryOptions,
    FetchOptions,
    CountOptions,
    CursorOptions,
    SqlStreamOptions,
    LateralJoin,
    ColumnJoin,
    ProjectionJoin
} from './json/JsonQuery.js'
export {
    JsonQueryBuilder,
    type Getter,
    type Setter,
    type ValueListSpec,
    type RelationTarget,
    type RelationJoin
} from './json/JsonQueryBuilder.js'
export { JsonValueKinds, type JsonValueKind, type JsonValueKindName, type JsonValueOf } from './json/JsonValueKind.js'
export {
    Measure,
    type AggregateFunction,
    type AggregateOrder,
    type AggregateRow,
    type AggregateSpec,
    type AggregateValue,
    type GroupKey,
    type MeasureExpression,
    type MeasureCondition,
    type MeasureOptions
} from './json/JsonAggregate.js'
export { CriterionTranslator, type Converter } from './json/CriterionTranslator.js'
export { JsonNumber, parseJsonText, toUtcLdt, type JsonText } from './json/JsonText.js'
