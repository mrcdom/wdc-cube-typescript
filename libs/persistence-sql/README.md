# wdc-persistence-sql

The SQL implementation of the WDC persistence framework, ported from the Java module `br.com.wdc.framework.jooq`
without jOOQ. It builds on [`wdc-persistence-domain`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-domain) (criteria, projections, repositories).

- **A small typed SQL model.** A `Table` subclass per table with a typed `Column` per column, aliasable
  (`EN_PRODUCT.as('p')`). Conditions (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `between`, `in`, `isNull`, `like`,
  `likeIgnoreCase`, `and`/`or`/`not`, `exists`, `noCondition`), row values (`row(a, b).in(subquery)`), sort fields
  (`asc`/`desc`, nulls first/last), and `select` (with `join`/`leftJoin`/`leftJoinLateral`, `groupBy`, `having`),
  `insertInto` (one row with `set`, many with `values`, or the rows of a query; `ON CONFLICT` to upsert), `update`
  (with `FROM`) and `deleteFrom` builders with `returning`, common table expressions (`WITH`), row locks
  (`FOR UPDATE … SKIP LOCKED`), statements written as SQL (`statement`), sequences, and tables in a schema of their
  own. `wdc-sql-tables` writes the `Table` classes of a schema from the database's catalog. Statements render to
  PostgreSQL text with bound parameters (`$1`, `$2`, …) and quoted identifiers. Values are never inlined; the one
  number written in the text is a select's `LIMIT`, so that the plan of a prepared statement knows the size of the
  page. A list of values is one parameter, an array (`x = ANY($1)`): the text does not change with the size of the
  list.
- **`JsonQueryBuilder` / `JsonQuery`.** You declare the bean ↔ table mapping once, one line per field (`addI64`,
  `addI32`, `addEnm`, `addStr`, `addBit`, `addOdt`, `addLdt`, `addDate`, `addF64`, `addDec`, `addBin`, `addJson` —
  `addXxx('name', (t) => t.COLUMN)` over the bean property of the same name — and `addScalar`), with
  value lists (`addValueListField`) and relations (`addBeanField`, `addBeanListField`, `addBeanSetField`, and `lazy`
  for mappings that refer to each other). Each row comes back as one JSON text built by the database, shaped by the
  projection bean. The fields that are set are selected. A child collection is a correlated subselect that carries its
  own criteria, ordering (`setOrdering`) and slice (`ProjectionList.withLimit/withOffset`). A to-one relation of a list
  is a join of the related table, whose JSON the row's projection builds from its columns; one whose projection asks
  only for the key is built from the foreign key column (`RelationKey`), with no access to the other table.
  `setProjectionCheck` refuses projections the model can't deliver. A fetch takes its order, its slice (cut over the
  key before projecting) and the ambient values of the request (language, reference day…) as options, and `aggregate` groups and measures over the mapping's fields (see [Aggregates](#aggregates) and
  [Semantics](#semantics)).
- **`diffChildren`.** Writes an owned list position by position (or by each row's key): updates what changed, inserts
  the new tail in one statement, deletes the rest.
- **`CriterionTranslator`.** Turns `Criteria` into a `Condition`, field by field: every operator, disjunction (`or()`),
  `anyOf` groups, `translateAny` for one field over several columns, and value converters.
- **`PostgresJsonDialect`.** Builds each object as a row converted whole,
  `(SELECT to_json(r) FROM (SELECT t.id AS "id", t.name AS "name") AS r)`, and collections with
  `json_agg(… ORDER BY …)`; binary values are Base64. The JSON stays a `json` value up to the column the application
  reads, which is text. Other databases implement `JsonDialect`. Why this form, and what it was measured against, is in [How the JSON is built](#how-the-json-is-built).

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

To see it run, open the [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/): every page runs a real query on PostgreSQL in the browser and shows the statements this library sent, with the repository code behind them. [The slice and the total at once](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=paging&ch-run=fetchAndCount) is a good first stop.

For how the packages fit together, see [the persistence architecture](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture.md); to
build an application step by step, [the usage guide on SQL](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide-sql.md).

## Install

```sh
npm install wdc-persistence-sql wdc-persistence-domain
```

`wdc-persistence-domain` is a peer dependency: the application installs it once, and every persistence library uses
that copy. Statements run through an executor: [`wdc-persistence-node`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-node) on a server, over
`pg`, or [`wdc-persistence-pglite`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-pglite) in the browser. Node 20.19 or later.

`pg` is an optional peer dependency: only the `wdc-sql-tables` command needs it (see
[Generating the tables](#generating-the-tables)), and only where it runs, a development dependency.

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

`fetchAfter(prj, where, { orderBy, after, limit, key, ambient, executor })` is keyset pagination: it answers a
`Slice` (`{ items, next }`) of the rows after the cursor `after` (none: from the first row), in the order, with the key
added after it so every row has one place. The cursor carries the last row's values of the order and the key, and a
signature of the order (its SQL over a fixed alias, with its bound values); a cursor of another order, of another
mapping or edited is refused with `InvalidRequestException`. A repository answers `ReadOnlyRepository.fetchAfter`
with it. A step takes 1 to `RowCap.MAX_ROWS` (1000) rows; with `largeStep: true`, for a step that does not reach a
client a row at a time (an export that resumes from a cursor), up to `RowCap.MAX_BATCH` (10 000), in one statement.

`stream(prj, where, { orderBy, key, max | first, batch, ambient, executor })` reads the rows for an export, on the
server, over the same cursor: steps of `batch` rows (500 by default) up to `RowCap.MAX_BATCH` (10 000), past the 1000
a `fetchAfter` takes, since no step reaches a client. With `max`, a count first, and `ResultTooLargeException` before
any row when more match; with `first`, only the first rows of the order. A repository answers
`ReadOnlyRepository.stream` with it; without it, the domain's default reads by `fetchAfter`, in steps of 1000.

The rows past the cursor are branches, each of which an index on the order's columns reads as one range: a run of
fields in one direction is one row comparison, and the nulls the order puts after the values are branches of their
own. With more than one branch, each is a select of its own, cut at the limit, and their union is ordered and cut
again:

```sql
SELECT <projection>, (k._o1)::text AS _c1, (k._o2)::text AS _c2
FROM (SELECT _k1, _o1, _o2 FROM ((SELECT id AS _k1, name AS _o1, id AS _o2 FROM product p WHERE ("name", "id") > ($1, $2)
                      ORDER BY _o1, _o2 LIMIT 21)
                     UNION ALL (SELECT … WHERE "name" IS NULL ORDER BY _o1, _o2 LIMIT 21)) u
      ORDER BY _o1, _o2 LIMIT 21) k JOIN product p1 ON p1.id = k._k1 ORDER BY k._o1, k._o2
```

PostgreSQL drops the branch of the nulls of a `NOT NULL` column. One row more than the limit tells whether any is
left. Measured on PostgreSQL 19, walking 300 000 rows of a 500 000-row table in steps of 1000 with an index on
`(name, id)`: a step costs 1 to 2 ms at any depth, by the key or by a nullable `name` (4 to 10 s for the walk with a
single `OR` of the branches, which reads the index from its start; 1 s with the union). An order no index answers reads the
table at each step either way.

Each row is parsed with the native `JSON.parse`. A decimal (`addDec`, a value list or a measure of decimals) comes
as its exact text, a JSON string the statement writes with `::text`, so no digit is lost on the way.

### Ambient values

Column getters, relation clauses (`cq.ctx`, `cq.ambient`), orderings and where clauses receive a `QueryContext`, whose
`ambient` holds the values the query was asked with. Their type is the `QueryAmbient` interface of
`wdc-persistence-domain`, which the application augments **once**:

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
- **Beyond the key.** For the rows of a list or a page, the related table is joined — `LEFT JOIN child ON <clause>`,
  the clause with the child's conditions (`applyConditions`) — and brings only its columns. The relation's JSON, its
  own relations (further joins, after it), its collections and its derived values, is built in the projection of the
  row, once per row returned: `CASE WHEN child.<key> IS NULL THEN NULL ELSE (SELECT to_json(r) FROM (…) AS r) END`.
  Built inside the join, as the lateral subquery it used to be, the JSON was a value of the nullable side, which
  PostgreSQL computes at the scan of the related table: for every row of that table under a hash join. A month of
  visits (927 rows, the pet with its customer) went from 27.6 to 25.3 ms on PostgreSQL 19 and from 37.1 to 32.6 ms on
  PGlite. The other side: a list that reads most rows of a small related table builds its JSON once per row, not once
  per related row — 5000 rows with a relation to 60 units, 12.1 → 13.8 ms on PostgreSQL. A clause that joins tables
  of its own (`ctx.join` of the related table), or a related table with no primary key to tell a missing row by,
  keeps the lateral subquery.
- **One row, and a collection.** Two reads use correlated scalar subqueries instead. A read of one row (`limit: 1`, as
  a `fetchById` asks): for one row, planning the joins costs more than the subqueries save (0.44 → 0.32 ms on PGlite;
  measured again with the column joins and prepared statements: a tie on PostgreSQL, 1.01 → 1.26 ms on PGlite). And
  the elements of a collection: the collection's subquery runs once per parent row, and a join in it would be planned
  as a hash join once per parent row too (5000 elements with a relation each: 74 → 13 ms on PostgreSQL 19, 159 → 25
  ms on PGlite; as column joins, 13.8 → 18.6 ms and 25.3 → 36.5 ms). A dialect without lateral joins
  (`supportsLateralJoin()`), or a projection asked outside a query, falls back to the correlated scalar subquery
  everywhere.
- **Missing rows.** The clause must match at most one row (a join would repeat the parent row). With a key declared, a
  null key reads as absent, and a missing related row (no foreign key constraint, or left out by the child's
  conditions) still reads the key from this row's columns.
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

## Word search

`criteria.name().matchingWords('farm sao')` (see `wdc-persistence-domain`) becomes
`wdc_words(col) @@ wdc_words_query($1)`: a `tsvector` of the folded words of the column, against a prefix `tsquery` of
the folded words asked for. The functions come from `wordsDdl()`, with `wdc_fold(text)`, the folded text that the
folded patterns (`FLIKE`) and `distinctValues` compare; `wordsIndex(name, table, column)` gives the GIN index that
answers the condition, in custom and generic plans alike.

```ts
await db.exec(wordsDdl()) // CREATE OR REPLACE FUNCTION wdc_fold …; wdc_words …; wdc_words_query …
await db.exec(wordsIndex('IX_PRODUCT_NAME_WORDS', 'EN_PRODUCT', 'NAME'))
```

The functions need no extension: they are the rule of `Words` written in SQL — `normalize(t, 'NFD')`, the combining
marks removed, `lower`, the letters of `Words.FOLDS` (`ß` → `ss`, `ø` → `o`…), then the cut at anything that is not a
letter or a digit — and the classes of marks and of word characters in them are generated from the regular
expressions of `Words`, so the SQL and the JavaScript cannot drift. Over every code point, `wdc_fold` answers as
`Words.fold` and `wdc_words` cuts as `Words.split`, on PostgreSQL 19 and on PGlite, whatever the collation of the
column (`src/sql/Words.test.ts`). The lower case is the one of the collation `pg_unicode_fast`, so they need
PostgreSQL 18 or later, and a database in UTF8.

A word of 512 characters or more (a hash, a base64 with no separator) is left out, in the column and in the request:
a lexeme of `tsvector` takes at most 2047 bytes, and such a word would fail the cast, and with it the `INSERT` of the
row. The other words of the text are indexed and asked for as usual.

They are created in the first schema of the `search_path`. Inside them every name is qualified, since an index build
runs with a restricted `search_path`; they are `IMMUTABLE`, and the planner inlines them, in the query and in the
index alike.

Measured on PostgreSQL 19 over 1 000 000 rows, the `tsvector` index counts a short prefix ("sa") in 18 ms where a
trigram index takes 514 ms, and takes 12 MB against 41 MB.

## Folded patterns

`containingFolded('sao')`, `startingWithFolded('São')` and `flike('%sao%paulo%')` compare without accents or case on
both sides: `wdc_fold(col) LIKE wdc_fold($1)`, with the `wdc_fold` of `wordsDdl()`. With no index that reads and folds
every row. `foldIndex(name, table, column)` gives a trigram index of the folded text,
`USING gin (wdc_fold(col) gin_trgm_ops)`, over the `pg_trgm` extension that `trigramDdl()` creates
(`trigramDdl({ trigramSchema })` and `foldIndex(…, { trigramSchema })` say where; `public` by default). On PGlite, load
it: `new PGlite({ extensions: { pg_trgm } })`, from `@electric-sql/pglite/contrib/pg_trgm`.

```ts
await db.exec(trigramDdl()) // CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA "public";
await db.exec(wordsDdl())
await db.exec(foldIndex('IX_PRODUCT_NAME_FOLD', 'EN_PRODUCT', 'NAME'))
```

The planner inlines `wdc_fold` in the index and in the condition alike, so the index answers the condition as the
repositories write it: in custom plans and in the generic plans of prepared statements, and inside an `OR` of fields
that each have one (a `BitmapOr`); `distinctValues`' text, `wdc_fold(col) LIKE 'sao%'`, too. `src/sql/Words.test.ts`
checks the plans on PGlite and PostgreSQL.

The index narrows the rows by the trigrams of the pattern: a run of three characters (`%sao%`), or the start of a
prefix (`sa%`). A pattern with none (`%sa%`), one that most rows match, or a small table, and the planner reads the
table instead; the answer is the same. Measured over 200 000 names (`José Brandão Falcão 1999`, 13 MB; the index
takes 10 MB, built in 0.6 s on PostgreSQL 19 and 1.9 s on PGlite), median of 7:

| Pattern (`flike`)     | Rows    | PostgreSQL 19, no index | with `foldIndex` | PGlite, no index | with `foldIndex` |
| --------------------- | ------- | ----------------------- | ---------------- | ---------------- | ---------------- |
| `%falcao 1999%`       | 6       | 253 ms                  | 1.3 ms           | 750 ms           | 1.8 ms           |
| `monica magalhaes%`   | 500     | 251 ms                  | 3.7 ms           | 752 ms           | 4.7 ms           |
| `%brandao%`           | 19 500  | 251 ms                  | 49 ms            | 760 ms           | 72 ms            |
| `ma%`                 | 10 000  | 263 ms                  | 82 ms            | 742 ms           | 110 ms           |
| `%ma%` (no trigram)   | 64 000  | 252 ms                  | 247 ms (scan)    | 753 ms           | 707 ms (scan)    |
| `%ao%` (most rows)    | 140 000 | 264 ms                  | 254 ms (scan)    | 751 ms           | 737 ms (scan)    |

With no index the cost is the fold of every row. `wdc_fold(name) LIKE wdc_fold('%sao%')` over the same rows takes
251 ms on PostgreSQL 19 and 724 ms on PGlite, where the former `wdc_fold` over `unaccent` took 87 and 321 ms, and an
`ILIKE`, which folds nothing, 26 and 43 ms. Most of it is `normalize` and the removal of the marks (170 of the 251 ms
on PostgreSQL); a `translate` over a list of every accented letter, tried instead, was 20 to 40 times slower.

## Aggregates

`JsonQuery.aggregate(spec, options)` groups the rows of a mapping and computes measures:

- `groupBy`: the group keys by name — a scalar field of the mapping (read as the field reads), an expression of the
  table (read as the plain JSON value), `{ over, kind }`, or a period of a date field: `Group.day`, `Group.month`,
  `Group.year` (`date_trunc`; a `date` field stays a date, a `ldt` a date-time); ranges of a value,
  `Group.ranges(field, { name: { from, to } })`, and named conditions, `Group.cases({ name: (t, ctx) => condition })` —
  a `CASE WHEN … THEN 'name'` computed once per row in a `LEFT JOIN LATERAL` beside the table (written twice, its
  parameters would make two expressions the `GROUP BY` does not match), its groups ordered as declared. A map tile
  (`Group.tile`) is refused with `UnsupportedOperationException`.
- `measures`: `Measure.count()`, `countDistinct(over)`, `sum`, `avg`, `min`, `max(over, { kind, scale })` over a field by
  name or an expression. `sum` of a decimal field (or `kind: 'dec'`) keeps the exact text, `avg` is a number,
  `min`/`max` read as the field (a date stays a `Date`); `scale` rounds a `sum`/`avg` (`round(…, scale)`).
  `sumOf([a, b])` adds up several fields of each row as one measure:
  `sum(coalesce(a, 0) + coalesce(b, 0)) FILTER (WHERE a IS NOT NULL OR b IS NOT NULL)`, `null` over no value.
  `Measure.filtered(measure, (t, ctx) => condition)` computes it over the rows of the group that match the condition
  too (`FILTER (WHERE …)`). `Measure.first(over, by)` and `last` are the value of the row with the lowest (highest) `by`:
  `(array_agg(over ORDER BY by) FILTER (WHERE by IS NOT NULL))[1]`.
- `where` (the repository's translation of its criteria), `projection` (its filtered relations restrict the rows),
  `having` (over the expressions of the keys and measures), `orderBy` (by the keys ascending by default; the keys it
  does not name break its ties), `limit` (the first groups only: a top-N), and `per` (the `limit` counted inside each
  value of these keys: `row_number() OVER (PARTITION BY …)` in the grouped query, cut in a query around it).

Two packages export a `Measure`. In a repository over SQL, import the one of `wdc-persistence-sql`: it is the
domain's with `kind` and expressions of the table. An editor's automatic import may pick the other, which compiles and
lacks those options.

The spec extends the domain's `AggregateSpec`, and `Measure` the domain's `Measure` (with `kind` and expressions): a
repository that implements `AggregatingRepository` passes the domain's spec on with its conditions —
`QUERY.aggregate({ ...Aggregates.mapWhere(spec, (c) => (t) => conditions(t, c)), where: (t, q) =>
q.where(conditions(t, criteria)) })` — `mapWhere` turns the criteria of each filtered measure into a condition. A name that is not a scalar field,
a name declared twice, an order by an unknown name or a `limit` that is not a positive integer is refused with
`InvalidRequestException`.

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

## Distinct values

`JsonQuery.distinctValues(name, where, options)` is the domain's `distinctValues` for a scalar field of the mapping:
the values of the rows the where clause selects, with their counts, the blank first — the options of a filter panel.
With a `text`, the values that have it, accents and case aside — an autocomplete: those that start with it
(`wdc_fold(col) LIKE 'sao%'`) and, if they do not fill the list, those that have it elsewhere, in a second
statement. The text is taken literally (its `%` and `_` escaped). `wdc_fold` comes from `wordsDdl()`. The order is the
domain's (`DistinctValuesRule`), the same on every backend, not the collation's.

```ts
distinctValues(field: string, criteria: ProductCriteria | null | undefined, options: DistinctValuesOptions) {
  return PRODUCT.distinctValues(field as keyof Product, (t, q) => q.where(conditions(t, criteria)), options)
}
// await products.distinctValues('state', Criteria.without(criteria, 'state'), { limit: 30 })
// { values: [{ value: null, count: 2 }, { value: 'RJ', count: 40 }, { value: 'SP', count: 75 }], more: false }
```

The values are read grouped (`GROUP BY col ORDER BY col LIMIT 301`): up to 300 candidates, or one more than the
limit, then ordered by the domain's rule and cut. A field with more values than the candidates says so (`more`), and
which ones come is then the collation's; the blank is counted apart. A text is refused on a field that is not text,
and a JSON, binary or date-time field is refused.

With `label`, another text field of the mapping labels each value: the rows are grouped by both
(`GROUP BY label, value`), in the order of the labels, and a `text` is looked for in the label, so the value may be a
number or a code. A value with two labels comes once for each, and one without a label comes after the others.

An empty text is a value in SQL, not a blank. For a column where `''` means "no value", map the field as
`nullif(column, '')`: the blank then counts it, and the projection reads it as absent.

```ts
.addStr('label', (t) => sql<string>`nullif(${t.LABEL}, '')`)
```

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

## Upserts, queries as rows, and statements of your own

**A table in a schema.** A `Table` subclass names the schema as the third argument of `super` — `super('stock',
alias, 'shop')` — and every statement writes `"shop"."stock"`; its columns stay qualified by the alias, or the table's
name. `new Sequence('stock_seq', 'shop')` does the same for `nextval`. Left out, the session's `search_path` finds
them.

**`ON CONFLICT`.** `onConflict(columns)` says what a row that breaks the unique index of those columns does:
`doNothing()` skips it (with no column, a row that breaks any unique index), and `doUpdate` updates the row already
there instead — reading the row refused through `excluded`, and the row there by the table's columns. Its `where`
leaves rows out of the update; a `returning` gives only the rows written. A partial unique index needs its predicate
in the target, written as the index has it: `onConflict([t.A, t.B], { where: t.A.isNotNull() })` is
`ON CONFLICT ("a", "b") WHERE "t"."a" IS NOT NULL` — without it, PostgreSQL finds no index for the target.

```ts
await insertInto(STOCK)
  .set(STOCK.PRODUCT, p).set(STOCK.UNIT, u).set(STOCK.QTY, n)
  .onConflict(STOCK.PRODUCT, STOCK.UNIT)
  .doUpdate((row, excluded) => row.set(STOCK.QTY, sql<number>`${STOCK.QTY} + ${excluded(STOCK.QTY)}`))
  .returning(STOCK.QTY)
  .fetch(executor)
// INSERT INTO "shop"."stock" ("product", "unit", "qty") VALUES ($1, $2, $3)
//   ON CONFLICT ("product", "unit") DO UPDATE SET "qty" = "stock"."qty" + EXCLUDED."qty" RETURNING "qty"
```

**The rows of a query.** `insertInto(t, [t.A, t.B]).select(query)` inserts what a query gives, `ON CONFLICT` as above.
`valuesTable` and `unnestTable` read a list of rows as a table, each column of its SQL type — a parameter of `VALUES`
alone is text, so every value is cast:

```ts
const v = valuesTable('v', { product: 'bigint', unit: 'bigint' }, rows) // rows: [[1, 10], [2, 10], …]
await insertInto(STOCK, [STOCK.PRODUCT, STOCK.UNIT])
  .select(select(v.field('product'), v.field('unit')).from(v))
  .onConflict(STOCK.PRODUCT, STOCK.UNIT)
  .doNothing()
  .execute(executor)
// … SELECT "v"."product", "v"."unit" FROM (VALUES ($1::bigint, $2::bigint), ($3::bigint, $4::bigint))
//   AS "v"("product", "unit") ON CONFLICT ("product", "unit") DO NOTHING
```

`valuesTable` binds a parameter a value; `unnestTable` an array a column (`unnest($1::bigint[], $2::bigint[])`): the
same text whatever the number of rows, and no limit of 65535 parameters — the one for a bulk load. No row is a table
of none. A type is checked to be a type name (`bigint`, `numeric(10, 2)`, `shop.status`), since it is inlined.

**A statement written as SQL.** `statement` runs SQL of your own as the builders run theirs (`fetch`, `fetchOne`,
`execute`): the template's strings are the text, a field, table or query in it renders in place, and any other value
is a bound parameter.

```ts
await statement`select * from ${STOCK} where product = ${id}`.fetch(executor) // … where product = $1, [id]
await statement(sql`select ${STOCK.QTY} from ${STOCK} where ${STOCK.UNIT} = ${u}`).fetchOne(executor)
```

**`DISTINCT`, row locks, `WITH`, `UPDATE … FROM`.** `select(…).distinct()` is `SELECT DISTINCT`;
`forUpdate({ of, skipLocked, noWait })` locks the rows read (`FOR UPDATE [OF …] [SKIP LOCKED | NOWAIT]`). `cte(name,
query)` names a query, which a statement's `with` writes before it and which reads as a table (`field(name)` for its
columns); `update(t).from(…)` joins other tables to the update. Together, the next item of a queue, each transaction
taking a different one:

```ts
const next = cte('nxt',
  select(Q.ID).from(Q).where(Q.STATUS.eq('new')).orderBy(Q.ID.asc()).limit(1).forUpdate({ skipLocked: true }))
const taken = await update(Q).with(next).set(Q.STATUS, 'taken').from(next)
  .where(Q.ID.eq(next.field('id'))).returningAll().fetch(executor)
// WITH "nxt" AS (SELECT "queue"."id" FROM "queue" WHERE … LIMIT 1 FOR UPDATE SKIP LOCKED)
//   UPDATE "queue" SET "status" = $2 FROM "nxt" WHERE "queue"."id" = "nxt"."id" RETURNING "queue".*
```

With a `FROM`, an update's `returning` names its columns by the table, as the other tables may have the same names;
`deleteFrom` takes a `returning` too.

## Generating the tables

`wdc-sql-tables` writes the `Table` classes of a schema from the database's catalog, into a folder: a file a table,
named by its class, and an `index.ts` that exports them all. Run it again after a migration: it rewrites the files it
wrote whose text changed, deletes those of the tables gone, and leaves alone any file it did not write.

```sh
npx wdc-sql-tables --url postgres://user:password@localhost:5432/app --schema dbo --out src/tables
```

```ts
// Generated by wdc-sql-tables from the schema dbo: run it again after a migration, do not edit.

import { Sequence, Table } from 'wdc-persistence-sql'

/** dbo.en_item */
export class EnItem extends Table {
  static readonly EN_ITEM = new EnItem()

  constructor(alias?: string) {
    super('en_item', alias, 'dbo')
  }

  /** bigint, not null, primary key, generated by default as identity */
  readonly ID = this.column<number>('id', { primaryKey: true })

  /** text */
  readonly NOTE = this.column<string | null>('note')
}

export const EN_ITEM = EnItem.EN_ITEM

/** The sequence of en_item.id: dbo.en_item_id_seq. */
export const EN_ITEM_ID_SEQ = new Sequence('en_item_id_seq', 'dbo')
```

- A class a table (a partitioned one, not its partitions); the columns in the table's order, named in capitals, with
  their SQL type and what else the catalog says in a comment (not null, primary key, a default, identity, generated,
  the column's comment); the primary key marked, a composite one too; a `Sequence` for each sequence a column owns
  (`serial`, identity).
- The types: the numbers (`smallint` to `bigint`, `numeric`, `real`, `double precision`) are `number`, as the mappings
  read them; texts, dates, times and timestamps (their ISO text), `uuid` and the like `string`; `boolean`;
  `json`/`jsonb` `unknown`; `bytea` `Uint8Array`; an enum the union of its labels; a domain its base type's; an array
  its element's, `T[]`; anything else `unknown`. A column that may be null is `T | null`.
- `--schema` is `public` by default. The classes name their schema, except `public`, which the `search_path` finds
  (`--qualify`, `--no-qualify` to choose). `--import` changes the module they import from; `--url` falls back to
  `$DATABASE_URL`.

`generateTables(executor, options)` is the same, as a function: it reads the catalog through any `SqlExecutor` and
answers the files, to write them as you like.

## Semantics

What the repositories guarantee, checked end to end by the conformance suite (see [Conformance](#conformance)):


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
- `matchingWords` matches when every word asked for starts some word of the column, accents and case aside; words are
  runs of letters and digits, so `S.A.` is the words `s` and `a`. A text with no word adds no condition.
- A request after `not()` is `(condition) IS NOT TRUE`: the rows it does not match, and the rows where the column is
  null. The alternatives (`or()`, `either()`) join with `OR`, inside the field.
- A folded pattern (`flike`, `containingFolded`, `startingWithFolded`) is `wdc_fold(col) LIKE wdc_fold($1)`, both sides
  without accents and in lower case, by the `wdc_fold` of `wordsDdl()`; an index of `foldIndex` answers it.
- `diffChildren` updates the changed positions, inserts the new ones, deletes those past the new length; a column the
  new row does not write keeps its value.

## How the JSON is built

An object is a row whose column aliases are its keys, and `to_json` converts the row whole:

```sql
(SELECT to_json(r) FROM (SELECT "b1"."id" AS "id", "b1"."title" AS "title", "j4"."a_json" AS "author") AS r)
```

- **No practical limit on fields:** a row may have 1664 columns, where `json_build_object` stops at 50.
- **JSON values all the way up:** relations and collections (`json_agg`) stay values of type `json`, and only the
  column the application reads is text.
- **Decimals as text:** a decimal goes into the row as `(t.price)::text`, a JSON string of its digits, so every row is
  read by the native `JSON.parse`. Measured on 10 000 rows with a child list each (2.3 MB): the statement costs 1 to
  2 ms more and the text 3% more, and reading falls from 18 to 6 ms, 20% less in all on PostgreSQL 19 and 13% less on
  PGlite than numbers read by an exact parser.
- **The fastest form measured** on PostgreSQL 19: 7% to 21% faster to build than joining the texts of each value,
  and ahead of `json_build_object`, `JSON_OBJECT` and the binary `jsonb` forms.
- **Two cases keep the per-value form:** a key longer than 63 bytes, which PostgreSQL would cut as an alias, and the
  row of an aggregate, where `count(*)` inside the row would count one row.

The requirements, the alternatives, the measurements and why each alternative lost are in
[How the JSON is built, and why](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture-sql.md#how-the-json-is-built-and-why).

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

## Conformance

`src/test-fixtures/conformance.test.ts` runs the conformance suites of
[`wdc-persistence-conformance`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-conformance) (a private package of the workspace: the store's domain,
its repository contracts and the checks) over SQL, with the transactions of `wdc-persistence-node` and of
`wdc-persistence-pglite` — the integration test of SQL + persistence. The four suites run: the store's (writes,
transactions, relations, aggregates), the catalog's (the reading of the products, which
[`wdc-persistence-elastic`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-elastic) passes too), the writes suite (the writes of the products with
no transaction, which Elasticsearch passes too; here each write is a transaction of its own, with no version), and the
stock suite (`conformanceStock.ts`: the products with their levels per unit in a child table; a condition on one level
is an `EXISTS`, the order by the unit's stock is a correlated subquery, and "no level" counts as 0 by `coalesce`; the
aggregates over the levels are those of a `JsonQuery` over the child table). The stock suite is the reference for the
nested lists of Elasticsearch and Orama. The fixtures (`src/test-fixtures`) are
test-only and are not compiled into `lib/`.

Every check of the suite runs here: the store's schema has what the checks need beyond the Java store (a product's
`DETAILS JSONB` and `REPLACEMENTID BIGINT`, a loose reference with no foreign key), and the store implements
`PurchaseRepository.replaceItems` (`diffChildren` by key), `PurchaseItemRepository.totalsByProduct` and `grandTotal`
(`aggregate`).

- **PGlite** runs always (`pnpm test`), twice: with `wdc-persistence-node`'s transactions over a pool that lends the
  one session, and with [`wdc-persistence-pglite`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-pglite)'s, the service the browser uses. PGlite is a
  single session, so the checks that need a second transaction while one is open (`requiresNew`, and `afterCommit`
  across one) are skipped there.
- **A real PostgreSQL** runs when `WDC_PG_URL` is set; the suite works in a schema of its own and drops it. With Docker:

```bash
docker run -d --rm --name wdc-fw-pg -e POSTGRES_PASSWORD=wdc -p 55432:5432 postgres:19
WDC_PG_URL=postgres://postgres:wdc@127.0.0.1:55432/postgres pnpm --filter wdc-persistence-sql test
docker stop wdc-fw-pg
```

The conformance schema declares its text columns `COLLATE "C"`, so text orders by code point, the same on every
server, whatever its locale. With the default collation of a server, ordering and `<`/`>` on text follow its locale instead.

## Differences from the Java version

- Everything that runs a query is async. `fetch` returns an array instead of a stream, and `fetchToList` is an alias.
- Numbers are `number`, decimals (`addDec`) are exact strings, and date-times are `Date` values, so precision stops at
  the millisecond. `toUtcLdt` returns the UTC text written to a `TIMESTAMP` column.
- The `DSLContext` supplier becomes `setExecutor`, plus `setDialect` (PostgreSQL by default).
- Left out: data policies, dialects other than PostgreSQL, and the JDBC
  `TransactionAwareConnectionProvider`, which belongs to `wdc-persistence-node`.

## Changelog

### Unreleased

Added: the predicate of a partial unique index in an `ON CONFLICT`, `onConflict(columns, { where })`.

Added: upserts — `insertInto(…).onConflict(columns).doNothing()` and `.doUpdate((row, excluded) => …)`, with a
`where`; the insert of a query, `insertInto(t, columns).select(query)`, and `valuesTable`/`unnestTable` to insert a
list of rows as a table; `statement`, a statement written as SQL run as the others (`fetch`, `fetchOne`, `execute`);
`Select.distinct()` and `Select.forUpdate({ of, skipLocked, noWait })`; `cte` and the `with` of every statement;
`Update.from`; `returningAll()`, and `Delete.returning`. A `Table` and a `Sequence` may name a schema (`super(name,
alias, schema)`, `new Sequence(name, schema)`).

Added: `wdc-sql-tables`, a command that writes the `Table` classes of a schema from the database's catalog, and
`generateTables(executor, options)`, the same as a function. `pg` is an optional peer dependency, for the command.

Changed: an `INSERT` writes the table as a `FROM` does, with its alias (`INSERT INTO "T" AS "t"`) — a `DO UPDATE`
reads the row already there by it; it used to drop it. An `UPDATE … FROM` qualifies the columns of its `RETURNING`.

Added: `trigramDdl()` and `foldIndex(index, table, column)`, a trigram index of `wdc_fold(column)` (`pg_trgm`) that
answers the folded patterns and the text of `distinctValues`, in custom and generic plans: `%falcao 1999%` over
200 000 names, 253 → 1.3 ms on PostgreSQL 19 and 750 → 1.8 ms on PGlite.

Changed: the words DDL needs no extension. `wordsDdl()` built `wdc_fold`, `wdc_words` and `wdc_words_query` over
`unaccent`, which folds by a dictionary of its own and disagreed with `Words.fold` on 448 of 5 797 letters (ħ, ĳ, ŀ, ĸ
among the Latin ones); and under a column `COLLATE "C"` its `lower` changed only the ASCII letters, so `ΟΔΟΣ` was not
`οδος`. The functions are now `Words` written in SQL, from classes generated from its regular expressions, and agree
with it on every code point. Breaking: `wordsDdl()` takes no options (`WordsDdlOptions` and `unaccentSchema` are gone),
needs PostgreSQL 18 or later (the collation `pg_unicode_fast`), and the indexes built on `wdc_words` must be built
again. Folding costs more: `wdc_fold(name) LIKE wdc_fold('%sao%')` over 200 000 names, with no index, median of 7,
87 → 251 ms on PostgreSQL 19 and 321 → 724 ms on PGlite (`ILIKE`, which does not fold, 26 and 43 ms).
A word of 512 characters or more is left out of `wdc_words` and `wdc_words_query`, as `to_tsvector` left out a word
over 2047 bytes: the cast to `tsvector` would fail on it.

Added: `largeStep` in `fetchAfter`, a step of the cursor up to `RowCap.MAX_BATCH`, in one statement.

Added: `Measure.sumOf([a, b])` (`wdc-persistence-domain`), the sum of several fields of each row as one measure, by
`sum(coalesce(a, 0) + coalesce(b, 0))` over the rows with a value in any.

Added: `not()` and `either()` before a request (`wdc-persistence-domain`): `(condition) IS NOT TRUE` for an excluded
one, so a row where the column is null passes; the alternatives joined with `OR`. And the `FLIKE` operator,
`wdc_fold(col) LIKE wdc_fold($1)`, which needs `wordsDdl()`.

Changed: a to-one relation of the rows of a list or a page is a join of the related table (`LEFT JOIN child ON
<clause>`) that brings its columns, and the relation's JSON is built in the projection of the row, once per row
returned; it was a lateral subquery building the JSON, which PostgreSQL computed for every row of the related table
under a hash join. A month of visits with the pet and its customer: 27.6 → 25.3 ms on PostgreSQL 19, 37.1 → 32.6 ms
on PGlite (the pet shop's API). A list reading most of a small related table pays one JSON per row instead: 5000 rows
with a relation to 60 units, 12.1 → 13.8 ms on PostgreSQL, 19.4 → 21.9 ms on PGlite. One-row reads and collections
keep their correlated subqueries, measured again. Internal API: `JsonQuery.projection` takes `ProjectionJoin[]`
(`LateralJoin` or `ColumnJoin`), and `selectWith`'s last argument is `joined`.

Changed: `Field.in(values)` binds the values as one array, `x = ANY($1)` — the form PostgreSQL makes of an `IN` list —
so the text of a statement does not change with the size of the list and one prepared statement serves them all. A
list holding expressions stays `IN (…)`. A select's `LIMIT` is written in the text (a whole number; anything else
stays bound): bound, the generic plan of a prepared statement takes it for a tenth of the rows, and read a page of a
thousand sales through nested loops, 6% to 9% slower than the custom plan; written, the generic plan is right, or
PostgreSQL keeps the custom one.

Added: `distinctValues` with a `label` (`GROUP BY label, value`, a text looked for in the label).

Changed: inside a collection, a to-one relation of its elements is a correlated scalar subquery, not a lateral join (a
join planned once per parent row): a list of 5000 elements with a relation each, 74 → 13 ms on PostgreSQL 19 and
159 → 25 ms on PGlite. A read of one row (`limit: 1`, as a `fetchById` asks) reads its relations the same way: for one
row the lateral join loses (0.44 → 0.32 ms on PGlite). A list or a page keeps the lateral join, which reads 5000 rows
with relations in less than half the time and ties on a page of 50.

Changed: a decimal comes in the row's JSON as its exact text, a JSON string (`(t.price)::text`), and every row is read
by the native `JSON.parse`: 20% less time to read a large projection with decimals on PostgreSQL 19, 13% on PGlite.
Breaking for a custom `JsonDialect`: `JsonFieldType` gains `'DECIMAL'`, which it writes as its text.

Fixed: `parseJsonText` answers as `JSON.parse` does beyond numbers: a `"__proto__"` key is kept as an own property (it
was lost, and the object's prototype changed), and a leading zero (`01`) or a raw control character in a string is
refused. It is also faster, about 18% on a large projection.

Breaking: `wdc-persistence-domain` is a peer dependency, not a dependency: the application installs it, and every
library uses that one copy (an exception the library throws is the class the application catches).

Breaking: a smaller public API. No longer exported, as helpers of the library itself: `parseTimestamp`, `toBase64`,
`fromBase64`, `plainJson`, `jsonNumber`, `quoteText`, `inlineText`, `isSqlNode`, `isNoCondition`, `fieldOf`,
`enumKind`, `sameValue`, `selectCount`, the `fetchCount` function (the `JsonQuery.fetchCount` method stays),
`trueCondition` and `falseCondition`. `JsonSqlUtils` and `JsonPair`, the portable JSON helpers ported from Java, are
removed: nothing used them, and a database without a `JsonDialect` implements one. Binary values decode with the
platform's `atob`.

Added: `JsonQuery.stream`, an export over the keyset cursor in steps up to `RowCap.MAX_BATCH` (10 000), and the
`SqlStreamOptions` and `CursorOptions` types exported.

Tests: the writes suite of `wdc-persistence-conformance` runs over SQL, each write a transaction of its own.

Added: group keys by ranges and by named conditions (a lateral `CASE`), `Measure.first`/`last` (an ordered
`array_agg`), and `per`, a top-N per group (`row_number() OVER (PARTITION BY …)`). The order of an aggregate now ends
with the group keys it does not name, so that ties come out alike on every backend.

Added: `JsonQuery.distinctValues`, the domain's `distinctValues` over a scalar field: grouped counts, the blank
counted apart, and the text of an autocomplete compared folded. `wordsDdl()` creates `wdc_fold(text)` as well.

Added: filtered measures (`Measure.filtered`, `MeasureCondition`) and periods of a date field as group keys
(`Group.day`/`month`/`year`). Breaking: `Measure` takes the domain's type of its condition.

Added: the `WORDS` operator (`matchingWords`), as `Field.matchesWords`, with `wordsDdl` and `wordsIndex` for the
functions and the GIN index it uses.

Changed: the conformance suite moved to the workspace package `wdc-persistence-conformance`, split into the store's
and the catalog's (test-only; nothing of the published package changes).

Added: `JsonQuery.fetchAfter` (keyset pagination, `CursorOptions`). Changed: the aggregate spec builds on the domain's
(`AggregateFunction`, `AggregateOrder`, `AggregateRow` and `AggregateValue` are the domain's, re-exported; `Measure`
and `MeasureOptions` extend the domain's), gains `limit`, and its errors are `InvalidRequestException`.

Added: fetch options (`orderBy`, `offset`/`limit` cut over the key, composite keys, `key`, `ambient`, `executor`), the
ambient values (`QueryContext.ambient`, typed by the `QueryAmbient` of `wdc-persistence-domain`, re-exported here), the
field short forms (`addXxx(name, column)`, `addEnm(name, values, column)`) and the relation short forms
(`addBeanField(name, target, join, key?)`, `addBeanListField`/`addBeanSetField(name, target, join)`, with a
`RelationTarget`: a query or `{ QUERY, applyConditions? }`), `cq.child`/`cq.parent`, `addDate` (and
`RelationKey.addDate`, `JsonValueKinds.date`), `addJson`, `addValueListField(fn, spec)`, `addScalar` and
`JsonValueKinds`, filtered to-one relations (`ProjectionValues.filtered`), `JsonQuery.aggregate(spec)` and `Measure`,
`fetchCount` options, `Select` joins (`join`, `leftJoin`, `leftJoinLateral`), `groupBy`
and `having`, `row(...)`, multi-row `Insert.values`, `InsertRow`, `ColumnSetter`, `Update.hasValues`, `diffChildren`
(by position or by key) and `sameValue`, joins on demand (`JsonJoin`, `QueryContext.join`, `attachJoins`,
`checkJoins`).

Behavior changes:

- **A null foreign key reads as no relation.** With a `RelationKey`, a row whose key columns are null (any of them)
  reads the relation as JSON `null`, so the bean's field is not set. Before, it read as an empty bean (`{}` with no id).
- **A missing related row keeps the key.** A relation projected beyond its key whose related row is missing reads
  `{ <key fields> }` from this row's columns. Before, the field was left unset.
- **To-one relations are lateral joins.** The results are the same, but a correlation matching two rows now repeats
  the parent row instead of failing ("more than one row returned by a subquery").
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
- **Objects are rows converted by `to_json`, collections are `json_agg`.** Same beans, built faster (see
  [How the JSON is built](#how-the-json-is-built)). The SQL of a projection changes shape: a test that matched on its
  text (`array_to_string`, `string_agg`) must match the new one.
- **`JsonDialect` gained `jsonText`, and `jsonObject` an options argument** (`JsonObjectOptions`, with `aggregates`).
  What `jsonObject`, `jsonValue` and `jsonArrayAgg` return is a JSON value of the dialect, which goes into another as
  `RAW_JSON`; `jsonText` makes the text of the column the application reads. A dialect that builds text throughout
  can keep doing so and return its argument from `jsonText`.

## License

MIT
