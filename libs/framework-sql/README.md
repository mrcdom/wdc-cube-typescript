# wdc-framework-sql

The SQL implementation of the WDC persistence framework, ported from the Java module `br.com.wdc.framework.jooq`
without jOOQ. It builds on [`wdc-framework-domain`](../framework-domain) (criteria, projections, repositories).

- **A small typed SQL model.** A `Table` subclass per table with a typed `Column` per column, aliasable
  (`EN_PRODUCT.as('p')`). Conditions (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, `in`, `isNull`, `like`,
  `likeIgnoreCase`, `and`/`or`/`not`, `exists`, `noCondition`), row values (`row(a, b).in(subquery)`), sort fields
  (`asc`/`desc`, nulls first/last), and `select` (with `join`/`leftJoin`/`leftJoinLateral`, `groupBy`, `having`),
  `insertInto` (one row with `set`, many with `values`), `update` and `deleteFrom` builders with `returning`, plus
  sequences. Statements render to PostgreSQL text with bound parameters (`$1`, `$2`, …) and quoted identifiers. Values
  are never inlined.
- **`JsonQueryBuilder` / `JsonQuery`.** You declare the bean ↔ table mapping once, field by field (`addI64`, `addI32`,
  `addEnm`, `addStr`, `addBit`, `addOdt`, `addLdt`, `addF64`, `addDec`, `addBin`, `addJson`, `addScalar`), with
  value lists (`addValueListField`) and relations (`addBeanField`, `addBeanListField`, `addBeanSetField`, and `lazy`
  for mappings that refer to each other). Each row comes back as one JSON text built by the database, shaped by the
  projection bean. The fields that are set are selected. A child collection is a correlated subselect that carries its
  own criteria, ordering (`setOrdering`) and slice (`ProjectionList.withLimit/withOffset`). A to-one relation is a
  lateral join; one whose projection asks only for the key is built from the foreign key column (`RelationKey`), with
  no access to the other table. `setProjectionCheck` refuses projections the model can't deliver. A fetch takes its
  order, its slice (cut over the key before projecting) and the ambient values of the request (language, reference
  day…) as options, and `aggregate` groups and sums over the mapping's fields.
- **`diffChildren`.** Writes an owned list position by position: updates what changed, inserts the new tail in one
  statement, deletes the rest.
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
connection (the `TransactionAwareConnectionProvider` of `wdc-framework-persistence`).

`DataGuard.wrap(executor)` ports the Java `DataGuardListener`: it refuses NaN/infinite numbers and text with an unpaired
surrogate before the statement runs, and turns SQLSTATE class 23 (unique, foreign key, not null) into
`ConstraintViolationException` and 22001/22003/22021 into `InvalidRequestException`. Repositories should run through
it.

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
const list = await USERS.fetch(
  USERS.newProjectionBean(),
  (t, q) => q.where(CriterionTranslator.and([CriterionTranslator.translate(t.NAME, criteria.name())])),
  { orderBy: (t, ctx) => USERS.orderingOf(t, criteria, ctx), offset, limit: 10 }
)
```

## Fetching: order, slice, ambient and executor

`select`, `fetch`, `fetchOne` and `fetchToList` take options after the where clause (`FetchOptions`):

- `orderBy: (t, ctx) => SortField[]` — the order of the rows. Break ties by the key, or pages may overlap.
- `offset`, `limit` — the slice. The rows that stay are chosen first, in a subquery that reads only their key
  (`WHERE id IN (SELECT id … ORDER BY … LIMIT … OFFSET …)`), and only they are projected; a slice written in the where
  clause (`q.limit(…)`) makes the database build the JSON of every row it reads, the skipped ones included. The key is
  the table's primary key — a composite one is matched as a row value, `(a, b) IN (…)` — or the `key` option; a table
  with neither is cut in a derived table of the whole rows. With a slice, the where clause should only add
  conditions: it also runs in the subquery of the keys.
- `ambient` — the values of the request a static mapping needs (see below).
- `executor` — runs the statement on this executor instead of the builder's `setExecutor` supplier: a repository
  instance bound to one connection needs no global holder.

`fetchCount(where, { projection, ambient, executor })` counts with the same filters (`projection`: its filtered
relations restrict the count as they restrict the fetch).

Each row is parsed with the native `JSON.parse` unless the projection holds a decimal (`addDec`, a value list or a
measure of decimals): then with `parseJsonText`, which keeps each number's exact text and is two to three times
slower. Readers accept both forms (`JsonText` now includes `number`).

### Ambient values

Column getters, relation clauses (`cq.ctx`), orderings and where clauses receive a `QueryContext`, whose `ambient` holds
the values the query was asked with. The application declares their type by augmenting `QueryAmbient`:

```ts
declare module 'wdc-framework-sql' {
  interface QueryAmbient {
    readonly locale: 'en-US' | 'pt-BR'
    readonly day: string // YYYY-MM-DD
  }
}

qb.addStr(
  'name',
  (b) => b.name,
  (b, v) => (b.name = v),
  (t, ctx) => (ctx.ambient.locale === 'pt-BR' ? sql<string>`COALESCE(NULLIF(${t.NAME_PT}, ''), ${t.NAME})` : t.NAME)
)

await UNITS.fetch(prj, where, { ambient: { locale: 'pt-BR', day: '2026-12-11' } })
```

Reading `ctx.ambient` in a query asked without one throws; `ctx.hasAmbient()` tells.

## To-one relations

`addBeanField(fn, get, set, childQuery, clause, key?)`:

- **Key only.** When the relation's projection asks nothing beyond the fields of `key` (`RelationKey`), the object is
  built from this row's columns. A null key column reads the relation as absent (JSON `null`: the field is not set).
- **Beyond the key.** The related row is read through `LEFT JOIN LATERAL (SELECT <json> FROM child WHERE <clause>) ON
TRUE`, which PostgreSQL pulls up into an ordinary left join (a hash join for a page of rows, instead of one subquery
  per row). A dialect without lateral joins (`supportsLateralJoin()`), or a projection asked outside a query, falls
  back to the correlated scalar subquery. The clause must match at most one row. With a key declared, a null key reads
  as absent, and a missing related row (no foreign key constraint, or left out by the child's conditions) still reads
  the key from this row's columns.
- **Filtered.** A projection marked with `ProjectionValues.filtered(bean, criteria)` hands the related entity's criteria
  to the clause (`cq.criteria`, as for a collection's `ProjectionList`), and filters this side by them: only the rows
  whose related row matches are returned (`EXISTS` over the same clause), by `fetch`, by `fetchCount` given the
  projection, by `aggregate` given the projection, and inside a collection of another mapping.

```ts
qb.addBeanField(
  'unit',
  (c) => c.unit,
  (c, v) => (c.unit = v),
  UnitRepositoryImpl.QUERY,
  (cq) => cq.where(cq.getChildTable().ID.eq(cq.getSuperTable().UNIT_ID), UnitRepositoryImpl.applyConditions(cq)),
  (key) => key.addI64('id', (t) => t.UNIT_ID)
)

// the customers of the units named "Downtown", with the unit's name
new CustomerCriteria().withProjection({
  id: PV.i64,
  unit: PV.filtered({ id: PV.i64, name: PV.str }, new UnitCriteria().name().eq('Downtown'))
})
```

## JSON fields and value lists

`addJson(fn, get, set, column, sentinel?)` reads a `json`/`jsonb` column (or expression) as the value `JSON.parse` would
answer. `addValueListField(fn, get, set, spec)` reads one column of a child table as a list of values, in the child's
order — one JSON array per row, instead of a collection of one-field beans:

```ts
qb.addValueListField(
  'recipientIds',
  (c) => c.recipientIds,
  (c, v) => (c.recipientIds = v),
  {
    table: EN_CAMPAIGN_RECIPIENT,
    value: (r) => r.CUSTOMER_ID,
    kind: 'i64', // any JsonValueKinds name: 'i64', 'i32', 'f64', 'dec', 'str', 'bit', 'odt', 'ldt', 'bin', 'json'
    where: (cq) => cq.where(cq.getChildTable().CAMPAIGN_ID.eq(cq.getSuperTable().ID)),
    orderBy: (r) => r.POS.asc()
  }
)
```

## Aggregates

`JsonQuery.aggregate(spec, options)` groups the rows of a mapping by some of its scalar fields and computes measures
(`Measure.count()`, `countDistinct`, `sum`, `avg`, `min`, `max`, over a field by name or an expression of the table),
with the where clause of the repository (the translation of its criteria), an optional `having` and order. The group
keys are read into a bean, as a fetch reads those fields; `sum`/`avg` of a decimal field keep the exact text, `min`/`max`
read as the field (a date stays a `Date`).

```ts
const rows = await SALES.aggregate(
  {
    groupBy: ['unitId', 'day'],
    measures: { count: Measure.count(), total: Measure.sum('total'), first: Measure.min('id') },
    where: (t, q, ctx) => q.where(SaleRepositoryImpl.conditions(t, criteria, ctx)),
    having: (m) => m.count.gt(1),
    orderBy: [{ by: 'total', desc: true }]
  },
  { ambient, executor }
)
// [{ group: Sale { unitId: 3, day: '2026-12-01' }, values: { count: 4, total: 120.5, first: 17 } }, …]
```

For anything else, `Select` has `groupBy(...)` and `having(...)`.

## Writing owned lists

`insertInto(t).values(items, (row, item, i) => row.set(…))` inserts many rows in one statement (a column a row leaves
out gets its `DEFAULT`; no row sends nothing). `diffChildren(executor, spec)` writes an owned list from the stored one:
the positions whose item changed are updated (`write` gets the old item, so it writes only the changed columns), the
new tail is inserted in batches, the positions past the new length are deleted. Columns the item does not carry — the
translations into other languages — survive.

```ts
await diffChildren(executor, {
  table: EN_PHONE,
  ownerColumn: EN_PHONE.CUSTOMER_ID,
  ownerKey: customer.id,
  positionColumn: EN_PHONE.POS,
  oldItems: old?.phones, // null: unknown — delete all and insert again
  newItems: customer.phones,
  write: (row, phone, old) => {
    if (old === undefined || phone.number !== old.number) row.set(EN_PHONE.NUMBER, phone.number)
    if (old === undefined || phone.label !== old.label) row.set(labelColumn(locale), phone.label ?? null)
  }
})
```

The store example in `src/test-fixtures` shows complete repositories, including writes. It ports the Java
`br.com.wdc.store` and is the model to follow: users, products, purchases with their items, and items with their
purchase and product.

## Conformance with the memory backend

`src/test-fixtures/conformance.test.ts` runs the store conformance suite of `wdc-framework-memory/conformance` over
SQL, with `wdc-framework-persistence`'s `TransactionServiceImpl` driving the transactions — the integration test of
SQL + persistence. The fixtures (`src/test-fixtures`) are test-only and are not compiled into `lib/`.

- **PGlite** runs always (`pnpm test`). PGlite is a single session, so the checks that need a second transaction
  while one is open (`requiresNew`, and `afterCommit` across one) are skipped there.
- **A real PostgreSQL** runs when `WDC_PG_URL` is set; the suite works in a schema of its own and drops it. With Docker:

```bash
docker run -d --rm --name wdc-fw-pg -e POSTGRES_PASSWORD=wdc -p 55432:5432 postgres:19
WDC_PG_URL=postgres://postgres:wdc@127.0.0.1:55432/postgres pnpm --filter wdc-framework-sql test
docker stop wdc-fw-pg
```

The conformance schema declares its text columns `COLLATE "C"`, so text orders by code point as in memory, whatever
the server's locale. With the default collation of a server, ordering and `<`/`>` on text follow its locale instead.

## Differences from the Java version

- Everything that runs a query is async. `fetch` returns an array instead of a stream, and `fetchToList` is an alias.
- Numbers are `number`, decimals (`addDec`) are exact strings, and date-times are `Date` values, so precision stops at
  the millisecond. `toUtcLdt` returns the UTC text written to a `TIMESTAMP` column.
- The `DSLContext` supplier becomes `setExecutor`, plus `setDialect` (PostgreSQL by default).
- Left out: data policies, dialects other than PostgreSQL, and the JDBC
  `TransactionAwareConnectionProvider`, which belongs to `wdc-framework-persistence`.

## Changelog

### Unreleased

Added: fetch options (`orderBy`, `offset`/`limit` cut over the key, composite keys, `key`, `ambient`, `executor`),
`QueryAmbient`/`QueryContext.ambient`, `addJson`, `addValueListField`, `addScalar` and `JsonValueKinds`, filtered to-one
relations (`ProjectionValues.filtered`), `JsonQuery.aggregate` and `Measure`, `fetchCount` options, `Select` joins
(`join`, `leftJoin`, `leftJoinLateral`), `groupBy` and `having`, `row(...)`, multi-row `Insert.values`, `InsertRow`,
`ColumnSetter`, `Update.hasValues`, `diffChildren` and `sameValue`.

Behavior changes:

- **A null foreign key reads as no relation.** With a `RelationKey`, a row whose key columns are null (any of them)
  reads the relation as JSON `null`, so the bean's field is not set. Before, it read as an empty bean (`{}` with no id).
- **A missing related row keeps the key.** A relation projected beyond its key whose related row is missing reads
  `{ <key fields> }` from this row's columns. Before, the field was left unset.
- **To-one relations are lateral joins.** The results are the same, but a correlation matching two rows now repeats
  the parent row instead of failing ("more than one row returned by a subquery").
- **Rows without a decimal field are parsed with `JSON.parse`.** `JsonText` includes `number`; a custom reader of
  `fromJson` values must accept a `number` where it expected a `JsonNumber`.
- **Callback signatures gained a context**: `ColumnOf` is `(table, ctx)`, `WhereClause` is `(table, query, ctx)`,
  `OrderFunction` is `(table, ctx)`, `setOrdering` receives `(table, criteria, ctx)`, `RelationKey.entries(table, ctx)`.
  Callbacks with fewer parameters still fit; implementations of `JsonQuery` or `JsonDialect` must add the new methods
  (`alias`, `selectExists`, `filtersOf`, `aggregate`; `jsonValue`, `supportsLateralJoin`, the `JSON` field type).
- A child collection's slice over a composite primary key (dialects without correlated derived tables) is matched as a
  row value instead of refused.

## License

MIT
