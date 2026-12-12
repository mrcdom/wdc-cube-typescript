# wdc-persistence-sql

The SQL implementation of the WDC persistence framework, ported from the Java module `br.com.wdc.framework.jooq`
without jOOQ. It builds on [`wdc-persistence-domain`](../persistence-domain) (criteria, projections, repositories).

- **A small typed SQL model.** A `Table` subclass per table with a typed `Column` per column, aliasable
  (`EN_PRODUCT.as('p')`). Conditions (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, `in`, `isNull`, `like`,
  `likeIgnoreCase`, `and`/`or`/`not`, `exists`, `noCondition`), row values (`row(a, b).in(subquery)`), sort fields
  (`asc`/`desc`, nulls first/last), and `select` (with `join`/`leftJoin`/`leftJoinLateral`, `groupBy`, `having`),
  `insertInto` (one row with `set`, many with `values`), `update` and `deleteFrom` builders with `returning`, plus
  sequences. Statements render to PostgreSQL text with bound parameters (`$1`, `$2`, …) and quoted identifiers. Values
  are never inlined.
- **`JsonQueryBuilder` / `JsonQuery`.** You declare the bean ↔ table mapping once, one line per field (`addI64`,
  `addI32`, `addEnm`, `addStr`, `addBit`, `addOdt`, `addLdt`, `addDate`, `addF64`, `addDec`, `addBin`, `addJson` —
  `addXxx('name', (t) => t.COLUMN)` over the bean property of the same name — and `addScalar`), with
  value lists (`addValueListField`) and relations (`addBeanField`, `addBeanListField`, `addBeanSetField`, and `lazy`
  for mappings that refer to each other). Each row comes back as one JSON text built by the database, shaped by the
  projection bean. The fields that are set are selected. A child collection is a correlated subselect that carries its
  own criteria, ordering (`setOrdering`) and slice (`ProjectionList.withLimit/withOffset`). A to-one relation is a
  lateral join; one whose projection asks only for the key is built from the foreign key column (`RelationKey`), with
  no access to the other table. `setProjectionCheck` refuses projections the model can't deliver. A fetch takes its
  order, its slice (cut over the key before projecting) and the ambient values of the request (language, reference
  day…) as options, and `aggregate` groups and measures over the mapping's fields — the same spec and result as the
  memory backend (see [the correspondence](#sql--memory-correspondence)).
- **`diffChildren`.** Writes an owned list position by position (or by each row's key): updates what changed, inserts
  the new tail in one statement, deletes the rest.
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
connection (the `TransactionAwareConnectionProvider` of `wdc-persistence-node`).

`DataGuard.wrap(executor)` ports the Java `DataGuardListener`: it refuses NaN/infinite numbers and text with an unpaired
surrogate before the statement runs, and turns SQLSTATE class 23 (unique, foreign key, not null) into
`ConstraintViolationException` and 22001/22003/22021 into `InvalidRequestException`. Repositories should run through
it.

## Usage

```ts
import { CriterionTranslator, JsonQueryBuilder, Table, noCondition, type SqlExecutor } from 'wdc-persistence-sql'
import { ProjectionList, ProjectionValues } from 'wdc-persistence-domain'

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

// prettier-ignore
const USERS = new JsonQueryBuilder<User, EnUser>()
  .setAlias('u')
  .setBeanFactory(() => new User())
  .setTableFactory((alias) => EnUser.EN_USER.as(alias))
  .setExecutor(() => current)
  .setOrdering((t) => [t.NAME.asc(), t.ID.asc()])
  .addI64('id',   (t) => t.ID)
  .addStr('name', (t) => t.NAME)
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
- `offset`, `limit` — the slice. The rows that stay are chosen first, in a subquery that reads only their key and the
  values they are ordered by, and only they are projected, ordered by those values again
  (`FROM (SELECT id AS _k1, <sort> AS _o1 … ORDER BY _o1 LIMIT … OFFSET …) k JOIN t ON t.id = k._k1 ORDER BY k._o1`):
  an expensive sort value (a subquery, a joined table) is computed for the rows the slice reads, never again for the
  page. A slice written in the where clause (`q.limit(…)`) makes the database build the JSON of every row it reads,
  the skipped ones included. The key is the table's primary key — a composite one is joined column by column — or the
  `key` option (it must identify the row); a table with neither is cut in a derived table of the whole rows. With a
  slice, the where clause should only add conditions (and joins on demand): it also runs in the subquery of the keys.
- `ambient` — the values of the request a static mapping needs (see below).
- `executor` — runs the statement on this executor instead of the builder's `setExecutor` supplier: a repository
  instance bound to one connection needs no global holder.

`fetchCount(where, { projection, ambient, executor })` counts with the same filters (`projection`: its filtered
relations restrict the count as they restrict the fetch).

`fetchAndCount(prj, where, options)` takes the options of `fetch` and answers `{ items, totalItems }` in **one**
statement. The count is an uncorrelated scalar subquery in the select list of the page:

```sql
SELECT <projection> AS product_json, (SELECT count(*) FROM product p2 WHERE …) AS _total
FROM (SELECT id AS _k1, … WHERE … ORDER BY … LIMIT 20 OFFSET 40) k JOIN product p1 ON p1.id = k._k1 …
```

PostgreSQL runs the subquery once (an InitPlan) and plans it apart from the page. The count gets its own plan (an
index-only scan where there is one, and only the joins its conditions ask for); the page keeps its own (an ordered
index read that stops after the last row). One statement sees one snapshot, so the total agrees with the rows even
outside a transaction, and the round trip of a second statement is saved. A slice that starts past the last row
brings no row and no total: only then is the count asked again.

Measured on PostgreSQL 19 against the arrangements that read the rows once for both — `count(*) OVER ()` in the
select of the keys, or a `MATERIALIZED` CTE that the count and the page read — over a million rows. The shared read
is 1.3 to 1.8 times faster only when the filter has no index and matches few rows (one full scan instead of two). It
is 1.5 to 10 times slower when the page can use an index or the filter matches many rows, because the window or the
CTE has to read and keep every matching row before the slice is cut. The scalar subquery is never slower than two
statements, and is the default.

Each row is parsed with the native `JSON.parse` unless the projection holds a decimal (`addDec`, a value list or a
measure of decimals): then with `parseJsonText`, which keeps each number's exact text and is two to three times
slower. Readers accept both forms (`JsonText` now includes `number`).

### Ambient values

Column getters, relation clauses (`cq.ctx`, `cq.ambient`), orderings and where clauses receive a `QueryContext`, whose
`ambient` holds the values the query was asked with. Their type is the `QueryAmbient` interface of
`wdc-persistence-domain`, which the application augments **once** for both backends (the memory one reads the same
values, as `ctx.ambient` too):

```ts
declare module 'wdc-persistence-domain' {
  interface QueryAmbient {
    readonly locale: 'en-US' | 'pt-BR'
    readonly day: string // YYYY-MM-DD
  }
}

qb.addStr('name', (t, ctx) =>
  ctx.ambient.locale === 'pt-BR' ? sql<string>`COALESCE(NULLIF(${t.NAME_PT}, ''), ${t.NAME})` : t.NAME
)

await UNITS.fetch(prj, where, { ambient: { locale: 'pt-BR', day: '2026-12-11' } })
```

Reading `ctx.ambient` in a query asked without one throws; `ctx.hasAmbient()` tells.

### Joins on demand

A sort key on another table, or a sum over a child table, written as a correlated subquery is evaluated once per row:
fine for the rows of a page, slow when it filters or orders thousands. A `JsonJoin` reads the other side once — a hash
join to a small table, or a derived table aggregated once — and only in the statements that ask for it: column
getters, conditions and orderings call `ctx.join(table, JOIN)`, which joins it (`LEFT JOIN … ON …`) to the select that
reads that table — the root's, the slice's, the count's, an aggregate's, a collection's — once however many times it is
asked, and returns the joined table.

```ts
const CATEGORY = new JsonJoin('category', (t: EnProduct, _ctx, alias) => {
  const c = EN_CATEGORY.as(alias)
  return { table: c, on: c.ID.eq(t.CATEGORY_ID) }
})

// the levels' sums, of the request's unit: a derived table grouped by the correlated column
class StockSums extends DerivedTable {
  readonly PRODUCT_ID = new Column<number>(this, 'product_id')
  readonly QUANTITY = new Column<number | null>(this, 'quantity')
}
const STOCK = new JsonJoin('stock', (t: EnProduct, ctx, alias) => {
  const l = EN_STOCK_LEVEL.as(`${alias}_l`)
  const unitId = ctx.ambient.unitId
  const sums = new StockSums(
    select(l.PRODUCT_ID.as('product_id'), sql`sum(${l.QUANTITY})`.as('quantity'))
      .from(l)
      .where(unitId === undefined ? null : l.UNIT_ID.eq(unitId))
      .groupBy(l.PRODUCT_ID),
    alias
  )
  return { table: sums, on: sums.PRODUCT_ID.eq(t.ID) }
}).setOrdering((t, criteria, ctx) => [translated(ctx.join(t, CATEGORY).NAME, ctx).asc(), t.ID.asc()])
q.where(sql`coalesce(${ctx.join(t, STOCK).QUANTITY}, 0)`.le(0))
```

The join is a `LEFT JOIN` (the row stays; the joined columns read `NULL` when nothing matches) and must not multiply
the rows: join by a key of the other side. Its alias is the row's followed by the join's name (`pr2_category`). A
statement built by hand takes the joins with `ctx.attachJoins(select, table)`; a fetch, count or aggregate refuses a
join asked for a table none of its selects reads (`ctx.checkJoins()`).

Why on demand, and not a join declared on the mapping: the same mapping serves the page (where the correlated form is
cheaper), the count (no ordering), and the slice (filter and order over every row); only the callbacks know which
expression a statement needs, and the joined table depends on the request (the ambient).

## To-one relations

`addBeanField(fn, target, join, key?)` — or the long form `addBeanField(fn, get, set, childQuery, clause, key?)`:

- **Target.** The other side's `JsonQuery`, or its repository (class or object) exposing it as `QUERY` and, optionally,
  `applyConditions(cq)` — the conditions of the criteria the relation carries (`cq.criteria`), which the library adds to
  the join. The join then only states the correlation, returned (`(cq) => cq.child.ID.eq(cq.parent.UNIT_ID)`) or added
  (`cq.where(…)`). The same short form serves `addBeanListField` and `addBeanSetField`.
- **Key only.** When the relation's projection asks nothing beyond the fields of `key` (`RelationKey`), the object is
  built from this row's columns. A null key column (any of them) reads the relation as absent (JSON `null`: the
  field is not set).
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
// prettier-ignore
qb.addBeanField('unit', UnitRepositoryImpl, (cq) => cq.child.ID.eq(cq.parent.UNIT_ID), (k) => k.addI64('id', (t) => t.UNIT_ID))

// the customers of the units named "Downtown", with the unit's name
new CustomerCriteria().withProjection({
  id: PV.i64,
  unit: PV.filtered({ id: PV.i64, name: PV.str }, new UnitCriteria().name().eq('Downtown'))
})
```

## JSON fields and value lists

`addJson(fn, column, sentinel?)` reads a `json`/`jsonb` column (or expression) as the value `JSON.parse` would answer.
`addValueListField(fn, spec)` reads one column of a child table as a list of values, in the child's order — one JSON
array per row, instead of a collection of one-field beans. Null values are left out; no child row gives `[]`. It is
projected by a non-empty list (`[PV.i64]`), as the collections, and is not in `newProjectionBean`.

```ts
// prettier-ignore
qb.addValueListField('recipientIds', { table: EN_CAMPAIGN_RECIPIENT, value: (r) => r.CUSTOMER_ID, kind: 'i64', where: (cq) => cq.child.CAMPAIGN_ID.eq(cq.parent.ID), orderBy: (r) => r.POS })
```

`kind` is any `JsonValueKinds` name: `'i64'`, `'i32'`, `'f64'`, `'dec'`, `'str'`, `'bit'`, `'odt'`, `'ldt'`, `'date'`,
`'bin'`, `'json'`. `orderBy` gives a column (ascending) or sort fields.

## Aggregates

`JsonQuery.aggregate(spec, options)` groups the rows of a mapping and computes measures — the same spec, measures and
result as the memory `MemoryQuery.aggregate`:

- `groupBy`: the group keys by name — a scalar field of the mapping (read as the field reads), an expression of the
  table (read as the plain JSON value), or `{ over, kind }`.
- `measures`: `Measure.count()`, `countDistinct(over)`, `sum`, `avg`, `min`, `max(over, { kind, scale })` over a field by
  name or an expression. `sum` of a decimal field (or `kind: 'dec'`) keeps the exact text, `avg` is a number,
  `min`/`max` read as the field (a date stays a `Date`); `scale` rounds a `sum`/`avg` (`round(…, scale)`).
- `where` (the repository's translation of its criteria), `projection` (its filtered relations restrict the rows),
  `having` (over the expressions of the keys and measures), `orderBy` (by the keys ascending by default).

```ts
const rows = await SALES.aggregate(
  {
    groupBy: { unitId: 'unitId', day: { over: (t) => isoDate(t.AT), kind: 'date' } },
    measures: { count: Measure.count(), total: Measure.sum('total'), first: Measure.min('id') },
    where: (t, q, ctx) => q.where(SaleRepositoryImpl.conditions(t, criteria, ctx)),
    having: (m) => m.count.gt(1),
    orderBy: [{ by: 'total', desc: true }]
  },
  { ambient, executor }
)
// [{ unitId: 3, day: '2026-12-01', count: 4, total: 120.5, first: 17 }, …]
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
  positionColumn: EN_PHONE.POS, // or key: { column: EN_PHONE.ID, of: (phone) => phone.id }
  oldItems: old?.phones, // null: unknown — delete all and insert again
  newItems: customer.phones,
  write: (row, phone, old) => {
    if (old === undefined || phone.number !== old.number) row.set(EN_PHONE.NUMBER, phone.number)
    if (old === undefined || phone.label !== old.label) row.set(labelColumn(locale), phone.label ?? null)
  }
}) // { inserted, updated, deleted }
```

A list without a position column (its rows ordered by a key of their own) gives `key` instead: the stored row of each
position is addressed by its key, and a new row's key is the `write`'s to set (`SQ_ITEM.nextval()`).

The store example in `src/test-fixtures` shows complete repositories, including writes. It ports the Java
`br.com.wdc.store` and is the model to follow: users, products, purchases with their items, and items with their
purchase and product.

## SQL ↔ memory correspondence

A repository written for SQL has a memory twin of the same shape: the same mapping declarations, the same options, the
same results. What differs is only where the data is (a table instance and its columns, or a stored row and its
properties) and who translates the criteria (the SQL repository, in its where clause; the memory mapping itself).

| Feature                               | `wdc-persistence-sql`                                                                                                                      | `wdc-persistence-memory`                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Builder                               | `new JsonQueryBuilder<Bean, Table>()`, `setAlias`, `setTableFactory`, `setExecutor`                                                        | `new MemoryQueryBuilder<Bean, Row>()`, `setTable(table)` or `setTable((ctx) => table)`                                        |
| Field, short form                     | `.addI64('id', (t) => t.ID)`                                                                                                               | `.addI64('id', (r) => r.id)`                                                                                                  |
| Field, long form                      | `.addI64('id', get, set, (t, ctx) => t.ID)`                                                                                                | `.addI64('id', get, set, (r, ctx) => r.id)`                                                                                   |
| Kinds                                 | `addI64/I32/F64/Dec/Str/Bit/Odt/Ldt/Date/Bin/Json`                                                                                         | the same                                                                                                                      |
| Enum                                  | `addEnm('status', values, column)`; long: `(fn, get, set, sentinel, parser, column)`                                                       | `addEnm('status', values, column)`; long: `(name, get, set, column, sentinel)`                                                |
| A kind chosen at run time             | `addScalar(fn, get, set, JsonValueKinds.x, sentinel, column)`                                                                              | `addField(name, get, set, column, sentinel)`                                                                                  |
| Value list                            | `addValueListField('ids', { table, value, kind, where: (cq) => cq.child.FK.eq(cq.parent.ID), orderBy: (t) => t.POS })`                     | `addValueListField('ids', { table, value, kind, where: { parent: (r) => r.id, child: (r) => r.fk }, orderBy: (r) => r.pos })` |
| To-one relation                       | `addBeanField('user', target, (cq) => cq.child.ID.eq(cq.parent.USER_ID), (k) => k.addI64('id', (t) => t.USER_ID))`                         | `addBeanField('user', target, { parent: (r) => r.userId, child: (r) => r.id }, (k) => k.addI64('id', (r) => r.userId))`       |
| Collections                           | `addBeanListField` / `addBeanSetField('items', target, join)`                                                                              | the same                                                                                                                      |
| Relation target                       | a `JsonQuery`, or `{ QUERY, applyConditions? }` (a repository class or object)                                                             | a `MemoryQuery`, or `{ QUERY }`                                                                                               |
| Criteria of a relation                | `applyConditions(cq)` of the target (`cq.criteria`)                                                                                        | the target mapping's own criterion mappings                                                                                   |
| Criteria of the root                  | the repository's where clause (`CriterionTranslator`)                                                                                      | `addCriterion`, `addKeyCriterion`, `addCriterionAny`, `addCriterionCondition`                                                 |
| Ambient values                        | `QueryAmbient` of `wdc-persistence-domain`; `{ ambient }` per call; `ctx.ambient` in the callbacks                                         | the same                                                                                                                      |
| Fetch                                 | `fetch(prj, where, { orderBy, offset, limit, key, ambient, executor })`                                                                    | `fetch(criteria, prj, { offset, limit, ambient })` (order: `setOrdering`; `RowCap` applied)                                   |
| Count                                 | `fetchCount(where, { projection, ambient, executor })`                                                                                     | `count(criteria, { projection, ambient })`                                                                                    |
| Slice and total                       | `fetchAndCount(prj, where, { orderBy, offset, limit, key, ambient, executor })`: one statement                                             | `fetchAndCount(criteria, prj, { offset, limit, ambient })`: one pass over the rows                                            |
| Aggregate                             | `await Q.aggregate({ groupBy, measures, where, projection, having, orderBy }, { ambient, executor })`                                      | `Q.aggregate({ groupBy, measures, where, projection, having, orderBy }, { ambient })`                                         |
| Aggregate `where` / `having`          | a `WhereClause` / `(exprs) => Condition`                                                                                                   | the criteria or `(row) => boolean` / `(result) => boolean`                                                                    |
| Measures                              | `Measure.count/countDistinct/sum/avg/min/max(over, { kind, scale })`                                                                       | the same                                                                                                                      |
| Aggregate result                      | `[{ <group keys>, <measures> }]`, flat, ordered by the group keys                                                                          | the same                                                                                                                      |
| Owned list                            | `await diffChildren(executor, { table, ownerColumn, ownerKey, positionColumn` or `key, oldItems, newItems, write, changed?, batchSize? })` | `diffChildren({ table, oldRows, newItems, write, changed? })`                                                                 |
| Owned list result                     | `{ inserted, updated, deleted }`                                                                                                           | the same                                                                                                                      |
| Multi-row insert                      | `insertInto(t).values(items, (row, item, i) => …)`                                                                                         | `table.insertAll(rows)`                                                                                                       |
| Composite key                         | `row(a, b).in(…)`; the `key` fetch option                                                                                                  | keys are plain values                                                                                                         |
| Another table in a filter or ordering | `ctx.join(t, new JsonJoin(name, build))`, joined on demand                                                                                 | the stored rows (a cached index or sum)                                                                                       |
| Lookup by key                         | the database's index                                                                                                                       | `addKeyCriterion` (`RowSource.get`)                                                                                           |
| Child query accessors                 | `cq.child`, `cq.parent` (`getChildTable()`, `getSuperTable()`)                                                                             | `{ parent, child }` of the join                                                                                               |

The same semantics on both sides, checked by the shared conformance suite:

- A relation whose key column is null (any of them) has **no** bean; a key that points to no row (a loose reference)
  gives the bean **with its key**, also when the projection asks for more.
- A relation projected with `ProjectionValues.filtered(bean, criteria)` keeps only the rows whose related row matches
  them — in `fetch`, in `count`/`fetchCount` given the projection, in `aggregate` given the projection, and inside a
  collection.
- A value list leaves null values out, gives `[]` with no child row, and is projected by a non-empty list (`[PV.i64]`),
  as the collections — never by `newProjectionBean`.
- Aggregates: `count` counts rows; the other measures ignore nulls and are `null` over none; `avg` is a number; a `sum`
  over a decimal (`addDec`, or `kind: 'dec'`) is exact text; `scale` rounds a `sum`/`avg`. With group keys, one result
  per group (a null key is a group of its own), none over no row; without, one result even over no row. Ordered by the
  group keys ascending (nulls last) unless `orderBy` says otherwise (descending: nulls first).
- `diffChildren` updates the changed positions, inserts the new ones, deletes those past the new length; a column the
  new row does not write keeps its value.

Left apart on purpose: SQL `fetch` takes a where clause (the repository translates the criteria) where memory takes the
criteria (the mapping translates them); SQL addresses an owned list's rows by owner and position (or key) and writes
columns, memory is given the stored rows and returns whole rows; a to-one join that matches two rows repeats the parent
row in SQL (a lateral join) and takes the first in memory; text orders by the column's collation in SQL and by code
unit in memory (`COLLATE "C"` makes them meet).

## Declaring a mapping

A mapping is read far more often than it is written, so each field and each relation fits on **one line**, and the
block is kept out of Prettier with `// prettier-ignore`, its arguments aligned in columns:

```ts
// prettier-ignore
static readonly QUERY = new JsonQueryBuilder<Purchase, EnPurchase>()
    .setAlias('p')
    .setBeanFactory(() => new Purchase())
    .setTableFactory((alias) => EN_PURCHASE.as(alias))
    .setOrdering((t, c) => PurchaseRepositoryImpl.orderingOf(t, c))
    .addI64('id',      (t) => t.ID)
    .addLdt('buyDate', (t) => t.BUYDATE)
    .lazy((qb) => qb
        .addBeanField    ('user',  UserRepositoryImpl,         (cq) => cq.child.ID.eq(cq.parent.USERID), (k) => k.addI64('id', (t) => t.USERID))
        .addBeanListField('items', PurchaseItemRepositoryImpl, (cq) => cq.child.PURCHASEID.eq(cq.parent.ID)))
    .build()
```

- **Fields**: the short form `addXxx(name, column)` reads and writes the bean property of the same name; the name is
  type-checked (it must be a property of the bean holding the field's type). The long form
  `addXxx(name, get, set, column)` stays for a property of another name or a computed one.
- **Enums**: `addEnm(name, values, column)` — the values (`['OPEN', 'CLOSED'] as const`, `Object.values(Status)`); the
  first is the projection sentinel.
- **Relations**: `addBeanField(name, target, join, key?)`, `addBeanListField(name, target, join)`,
  `addBeanSetField(name, target, join)` — the target is the other side's query or its repository (`QUERY`, and on SQL
  `applyConditions(cq)`, which the library adds to the join); the join only states the correlation.
- **`lazy((qb) => qb.addBeanField(…).addBeanListField(…))`** registers the relations of mappings that refer to each
  other on first use. A mapping that refers to itself (directly or through another) needs its type written
  (`const PRODUCT: JsonQuery<Product, EnProduct> = …`), as any self-referring TypeScript constant.

## Conformance with the memory backend

`src/test-fixtures/conformance.test.ts` runs the store conformance suite of `wdc-persistence-memory/conformance` over
SQL, with `wdc-persistence-node`'s `TransactionServiceImpl` driving the transactions — the integration test of
SQL + persistence. The fixtures (`src/test-fixtures`) are test-only and are not compiled into `lib/`.

Every check of the suite runs here: the store's schema has what the checks need beyond the Java store (a product's
`DETAILS JSONB` and `REPLACEMENTID BIGINT`, a loose reference with no foreign key), and the store implements
`PurchaseRepository.replaceItems` (`diffChildren` by key), `PurchaseItemRepository.totalsByProduct` and `grandTotal`
(`aggregate`).

- **PGlite** runs always (`pnpm test`), twice: with `wdc-persistence-node`'s transactions over a pool that lends the
  one session, and with [`wdc-persistence-pglite`](../persistence-pglite)'s, the service the browser uses. PGlite is a
  single session, so the checks that need a second transaction while one is open (`requiresNew`, and `afterCommit`
  across one) are skipped there.
- **A real PostgreSQL** runs when `WDC_PG_URL` is set; the suite works in a schema of its own and drops it. With Docker:

```bash
docker run -d --rm --name wdc-fw-pg -e POSTGRES_PASSWORD=wdc -p 55432:5432 postgres:19
WDC_PG_URL=postgres://postgres:wdc@127.0.0.1:55432/postgres pnpm --filter wdc-persistence-sql test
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
  `TransactionAwareConnectionProvider`, which belongs to `wdc-persistence-node`.

## Changelog

### Unreleased

Added: fetch options (`orderBy`, `offset`/`limit` cut over the key, composite keys, `key`, `ambient`, `executor`), the
ambient values (`QueryContext.ambient`, typed by the `QueryAmbient` of `wdc-persistence-domain`, re-exported here), the
field short forms (`addXxx(name, column)`, `addEnm(name, values, column)`) and the relation short forms
(`addBeanField(name, target, join, key?)`, `addBeanListField`/`addBeanSetField(name, target, join)`, with a
`RelationTarget`: a query or `{ QUERY, applyConditions? }`), `cq.child`/`cq.parent`, `addDate` (and
`RelationKey.addDate`, `JsonValueKinds.date`), `addJson`, `addValueListField(fn, spec)`, `addScalar` and
`JsonValueKinds`, filtered to-one relations (`ProjectionValues.filtered`), `JsonQuery.aggregate(spec)` and `Measure`
(the memory spec and result), `fetchCount` options, `Select` joins (`join`, `leftJoin`, `leftJoinLateral`), `groupBy`
and `having`, `row(...)`, multi-row `Insert.values`, `InsertRow`, `ColumnSetter`, `Update.hasValues`, `diffChildren`
(by position or by key) and `sameValue`, joins on demand (`JsonJoin`, `QueryContext.join`, `attachJoins`,
`checkJoins`).

Behavior changes:

- **A null foreign key reads as no relation.** With a `RelationKey`, a row whose key columns are null (any of them)
  reads the relation as JSON `null`, so the bean's field is not set. Before, it read as an empty bean (`{}` with no id).
- **A missing related row keeps the key.** A relation projected beyond its key whose related row is missing reads
  `{ <key fields> }` from this row's columns. Before, the field was left unset.
- **To-one relations are lateral joins.** The results are the same, but a correlation matching two rows now repeats
  the parent row instead of failing ("more than one row returned by a subquery"); memory takes the first.
- **Rows without a decimal field are parsed with `JSON.parse`.** `JsonText` includes `number`; a custom reader of
  `fromJson` values must accept a `number` where it expected a `JsonNumber`.
- **Callback signatures gained a context**: `ColumnOf` is `(table, ctx)` (and accepts a nullable column),
  `WhereClause` is `(table, query, ctx)`, `OrderFunction` is `(table, ctx)`, `setOrdering` receives
  `(table, criteria, ctx)`, `RelationKey.entries(table, ctx)`. Callbacks with fewer parameters still fit.
- **New interface methods**: implementations of `JsonQuery` must add `alias`, `selectExists`, `filtersOf` and
  `aggregate`; of `JsonDialect`, `jsonValue`, `supportsLateralJoin` and the `JSON` field type.
- `FieldOrValue<T>` accepts a nullable expression (`Field<T | null>`), so a nullable foreign key compares with a key.
- A child collection's slice over a composite primary key (dialects without correlated derived tables) is matched as a
  row value instead of refused.
- **The root slice joins its keys.** The page is `FROM (keys and sort values … LIMIT) k JOIN t ON <key>` ordered by
  the slice's sort values, instead of `WHERE key IN (keys)` ordered by the ordering's expressions again: same rows,
  same order, each sort value computed once. A `key` option must identify the row (an `IN` hid duplicates).

## License

MIT
