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
    quoteText,
    renderSql,
    isSqlNode,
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
    isNoCondition,
    trueCondition,
    falseCondition,
    val,
    inline,
    inlineText,
    sql,
    fieldOf,
    subquery,
    count,
    row,
    type FieldOrValue
} from './sql/Field.js'
export { Table, Column, DerivedTable, Sequence, type TableLike, type ColumnOptions } from './sql/Table.js'
export { wordsDdl, wordsIndex, type WordsDdlOptions } from './sql/Words.js'
export {
    Statement,
    Select,
    Insert,
    InsertRow,
    Update,
    Delete,
    select,
    selectOne,
    selectCount,
    fetchCount,
    nextval,
    insertInto,
    update,
    deleteFrom,
    type ColumnSetter,
    type JoinKind,
    type Selectable,
    type SqlExecutor,
    type SqlResult,
    type SqlRow
} from './sql/Statement.js'
export { DataGuard } from './sql/DataGuard.js'
export { diffChildren, sameValue, type ChildListSpec, type ChildListDiff } from './sql/diffChildren.js'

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
    LateralJoin
} from './json/JsonQuery.js'
export {
    JsonQueryBuilder,
    type Getter,
    type Setter,
    type ValueListSpec,
    type RelationTarget,
    type RelationJoin
} from './json/JsonQueryBuilder.js'
export {
    JsonValueKinds,
    enumKind,
    type JsonValueKind,
    type JsonValueKindName,
    type JsonValueOf
} from './json/JsonValueKind.js'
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
export { JsonSqlUtils, type JsonPair } from './json/JsonSqlUtils.js'
export {
    JsonNumber,
    jsonNumber,
    plainJson,
    parseJsonText,
    parseTimestamp,
    toUtcLdt,
    toBase64,
    fromBase64,
    type JsonText
} from './json/JsonText.js'
