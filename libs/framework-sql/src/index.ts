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
    type FieldOrValue
} from './sql/Field.js'
export { Table, Column, DerivedTable, Sequence, type TableLike, type ColumnOptions } from './sql/Table.js'
export {
    Statement,
    Select,
    Insert,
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
    type Selectable,
    type SqlExecutor,
    type SqlResult,
    type SqlRow
} from './sql/Statement.js'
export { DataGuard } from './sql/DataGuard.js'

// :: JSON projection
export { jsonFieldEntry, type JsonDialect, type JsonFieldEntry, type JsonFieldType } from './json/JsonDialect.js'
export { PostgresJsonDialect } from './json/PostgresJsonDialect.js'
export { QueryContext } from './json/QueryContext.js'
export { RelationKey, type ColumnOf } from './json/RelationKey.js'
export { JsonChildQueryBuilder } from './json/JsonChildQueryBuilder.js'
export type { JsonQuery, WhereClause, OrderFunction } from './json/JsonQuery.js'
export { JsonQueryBuilder, type Getter, type Setter } from './json/JsonQueryBuilder.js'
export { CriterionTranslator, type Converter } from './json/CriterionTranslator.js'
export { JsonSqlUtils, type JsonPair } from './json/JsonSqlUtils.js'
export {
    JsonNumber,
    parseJsonText,
    parseTimestamp,
    toUtcLdt,
    toBase64,
    fromBase64,
    type JsonText
} from './json/JsonText.js'
