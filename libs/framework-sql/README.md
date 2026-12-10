# wdc-framework-sql

The SQL implementation of the WDC persistence framework, ported from the Java module `br.com.wdc.framework.jooq`
without jOOQ. It builds on [`wdc-framework-domain`](../framework-domain) (criteria, projections, repositories).

- **A small typed SQL model.** A `Table` subclass per table with a typed `Column` per column, aliasable
  (`EN_PRODUCT.as('p')`). Conditions (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, `in`, `isNull`, `like`,
  `likeIgnoreCase`, `and`/`or`/`not`, `exists`, `noCondition`), sort fields (`asc`/`desc`, nulls first/last), and
  `select`, `insertInto`, `update` and `deleteFrom` builders with `returning`, plus sequences. Statements render to
  PostgreSQL text with bound parameters (`$1`, `$2`, …) and quoted identifiers. Values are never inlined.
- **`JsonQueryBuilder` / `JsonQuery`.** You declare the bean ↔ table mapping once, field by field (`addI64`, `addI32`,
  `addEnm`, `addStr`, `addBit`, `addOdt`, `addLdt`, `addF64`, `addDec`, `addBin`), with relations (`addBeanField`,
  `addBeanListField`, `addBeanSetField`, and `lazy` for mappings that refer to each other). Each row comes back as one
  JSON text built by the database, shaped by the projection bean. The fields that are set are selected. A child
  collection is a correlated subselect that carries its own criteria, ordering (`setOrdering`) and slice
  (`ProjectionList.withLimit/withOffset`). A relation whose projection asks only for the key is built from the
  foreign key column (`RelationKey`), with no subselect. `setProjectionCheck` refuses projections the model can't
  deliver.
- **`CriterionTranslator`.** Turns `Criteria` into a `Condition`, field by field: every operator, disjunction (`or()`),
  `anyOf` groups, `translateAny` for one field over several columns, and value converters.
- **`PostgresJsonDialect`.** Builds JSON as `'{' || array_to_string(array[…], ',') || '}'`, which has no 50-field limit
  the way `json_build_object` does. Collections use `string_agg(… ORDER BY …)`, and binary values are Base64. Other
  databases implement `JsonDialect`. `JsonSqlUtils` keeps the portable helpers of the Java `JooqUtils`.

Statements run through an executor you supply:

```ts
interface SqlExecutor {
  query(
    sql: string,
    params: readonly unknown[]
  ): Promise<{ rows: readonly Record<string, unknown>[]; rowCount?: number | null }>
}
```

A `pg` `Client` or `Pool` already fits this interface. In an application, it's usually the current transaction's
connection.

## Usage

```ts
import { CriterionTranslator, JsonQueryBuilder, Table, noCondition, type SqlExecutor } from 'wdc-framework-sql'
import { ProjectionList, ProjectionValues } from 'wdc-framework-domain'

class EnUser extends Table {
  static readonly EN_USER = new EnUser()
  constructor(alias?: string) {
    super('EN_USER', alias)
  }
  readonly ID = this.column<number>('ID', { primaryKey: true })
  readonly NAME = this.column<string>('NAME')
}

class User {
  id?: number
  name?: string
}

let current: SqlExecutor // e.g. a pg Pool, or the transaction's client

const USERS = new JsonQueryBuilder<User, EnUser>()
  .setAlias('u')
  .setBeanFactory(() => new User())
  .setTableFactory((alias) => EnUser.EN_USER.as(alias))
  .setExecutor(() => current)
  .setOrdering((t) => [t.NAME.asc(), t.ID.asc()])
  .addI64(
    'id',
    (u) => u.id,
    (u, v) => (u.id = v),
    (t) => t.ID
  )
  .addStr(
    'name',
    (u) => u.name,
    (u, v) => (u.name = v),
    (t) => t.NAME
  )
  .build()

// in a repository's fetch(criteria, offset, limit)
const list = await USERS.fetch(USERS.newProjectionBean(), (t, q) => {
  q.where(CriterionTranslator.and([CriterionTranslator.translate(t.NAME, criteria.name())]))
  q.orderBy(USERS.orderingOf(t, criteria))
  q.limit(10)
})
```

The store example in `src/test-fixtures` shows complete repositories, including writes. It ports the Java
`br.com.wdc.store` and is the model to follow: users, products, purchases with their items, and items with their
purchase and product.

## Differences from the Java version

- Everything that runs a query is async. `fetch` returns an array instead of a stream, and `fetchToList` is an alias.
- Numbers are `number`, decimals (`addDec`) are exact strings, and date-times are `Date` values, so precision stops at
  the millisecond. `toUtcLdt` returns the UTC text written to a `TIMESTAMP` column.
- The `DSLContext` supplier becomes `setExecutor`, plus `setDialect` (PostgreSQL by default).
- Left out: `DataGuardListener` (data policies), dialects other than PostgreSQL, and the JDBC
  `TransactionAwareConnectionProvider`, which belongs to `wdc-framework-persistence`.

## License

MIT
