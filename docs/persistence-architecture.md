# The persistence architecture

The persistence libraries are a TypeScript port of the persistence layer of the Java WDC framework. They answer one
question: how does a screen ask for exactly the data it shows, filtered and paged, in **one** round trip to the
database, without the application writing SQL for every screen, and without an ORM's session, lazy loading or N+1
queries?

The answer rests on three ideas:

- **A projection says what to read.** The caller hands over a bean whose set fields are the ones it wants, related
  beans and collections included. The repository reads those and nothing else.
- **Criteria say which rows.** A criteria object holds one fluent filter per field, plus the ordering. It is plain
  data, so it travels: its JSON format is the one the Java framework uses.
- **A repository answers both with one statement.** On PostgreSQL, the database builds each row's JSON, shaped like
  the projection, relations and collections included, and the library parses it back into beans.

This document describes the pieces and how a read and a write go through them, on PostgreSQL and on a search index. The
[usage guide](persistence-guide.md) builds an application step by step, then [on SQL](persistence-guide-sql.md) and
[on a search index](persistence-guide-search.md), and the
[persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) runs every feature on a real
PostgreSQL in the browser, with the SQL it sends.

## The packages

```
                    wdc-persistence-domain
        contracts: criteria, projections, repositories,
        pages, row cap, transactions, exceptions — no runtime deps
                 ▲                ▲                 ▲
                 │                │                 │
   wdc-persistence-sql   wdc-persistence-node   wdc-persistence-pglite
   repositories on       transactions on Node,  transactions over PGlite,
   PostgreSQL: JSON      over a connection      in the browser (or any
   queries, typed SQL,   pool (pg adapter)      single session)
   DataGuard

                 ▲
                 │
   wdc-persistence-elastic ◄── wdc-persistence-orama
   repositories on a           the same requests answered
   search index: mapping,      by Orama, in memory, in the
   Query DSL, cursor, PIT      browser
```

| Package | Role | Runs in |
| --- | --- | --- |
| [`wdc-persistence-domain`](../libs/persistence-domain) | The contracts. Everything an application's own code depends on: beans, criteria, repository interfaces, `TransactionService`, exceptions. | anywhere |
| [`wdc-persistence-sql`](../libs/persistence-sql) | The implementation of the repositories on PostgreSQL: the bean ↔ table mapping (`JsonQueryBuilder`), the criteria translation, owned-list writes, aggregates, and a small typed SQL model for everything else. | anywhere |
| [`wdc-persistence-node`](../libs/persistence-node) | A `TransactionService` on Node: one connection per transaction, kept per async flow in `AsyncLocalStorage`. | Node |
| [`wdc-persistence-pglite`](../libs/persistence-pglite) | A `TransactionService` over [PGlite](https://pglite.dev), PostgreSQL in WebAssembly: one session, one flow at a time. | browser, worker, Node |
| [`wdc-persistence-elastic`](../libs/persistence-elastic) | The repositories on Elasticsearch 9: a document mapping (`DocMappingBuilder`), the criteria translated into the Query DSL with the meaning of SQL, the cursor over `search_after`. Writes per document, with optimistic concurrency; no transactions. | Node (anywhere the client runs) |
| [`wdc-persistence-orama`](../libs/persistence-orama) | An executor for `wdc-persistence-elastic` that answers its requests with [Orama](https://github.com/oramasearch/orama), in memory. It covers the common part of a search and refuses the rest with `UnsupportedOperationException`. | browser, worker, Node |

`wdc-persistence-sql` does not depend on either transaction package. It runs statements through a `SqlExecutor`,
an object with a `query(sql, params)` method, and each transaction package supplies one that runs inside the current
transaction.

## The pieces

### Beans

A bean is a plain object whose properties are all optional:

```ts
interface Book {
  id?: number
  title?: string
  price?: string // NUMERIC: exact text, never a binary fraction
  author?: Author
}
```

The same type is the result of a query, the projection that asks for it, and the input of a write. Every property is
optional because each one may be left out: unread, unasked or unchanged.

### Projections

A projection is a bean whose set fields name what to read, each holding a marker value of its kind from
`ProjectionValues.INSTANCE` (`PV.i64`, `PV.str`, `PV.bDec`, `PV.localDate`…):

```ts
const PV = ProjectionValues.INSTANCE
const projection: Book = { id: PV.i64, title: PV.str, author: { id: PV.i64, name: PV.str } }
```

- **A to-one relation** is projected by a nested bean. `{ id }` alone reads only the foreign key, with no join;
  anything beyond the key joins the other table.
- **A collection** is projected by a one-item list or set. A `ProjectionList` (or `ProjectionSet`) also carries the
  child's criteria and slice, as in "each author with their two cheapest books".
- **A filtered relation**, `PV.filtered(bean, criteria)`, also restricts the parent rows: "the products whose category
  is named Tools".

Each repository has a default (`newProjection()`), used when the caller passes none.

### Criteria

A criteria class has one criterion per filterable field: `ComparableCriterion` for numbers, dates and enums, and
`TextCriterion` for text, which adds `like`, `containing` and `startingWith`. The predicates of one criterion are ANDed,
or ORed after `or()`, and different fields are ANDed with each other:

```ts
const c = new BookCriteria().withOrderBy('PRICE')
c.price().lt(40)
c.title().or().startingWith('Dom').title().startingWith('Memórias')
```

The class also carries the projection and the ordering. `CriterionCodec` writes it to JSON and reads it back:
`{"price":{"p":[{"o":"LT","v":[40]}]},"orderBy":"PRICE"}`. This is the format of the Java `CriterionCodec`, so a
TypeScript client and a Java server understand each other. `anyOf` groups, alternative sets of criteria ORed
together, are deliberately left out of the wire: they stay on the server, where a use case builds them.

### Repositories

`ReadOnlyRepository` and `Repository` are the contracts, and `AbstractReadOnlyRepository` and `AbstractRepository`
provide the defaults:

| Method | Answers |
| --- | --- |
| `count(criteria)` | how many rows match |
| `fetch(criteria, offset, limit)` | the rows of a slice, shaped by the criteria's projection |
| `fetchAndCount(criteria, offset, limit)` | the slice and the total, `{ items, totalItems }` |
| `fetchPage(criteria, page, pageSize)` | a `Page`: items, page, total of pages and of items |
| `fetchById(id, projection?)` | one row, or `null` |
| `insert(bean)` | writes the fields that have a value |
| `update(new, old?, projection?)` | writes only the projected fields that changed |
| `delete(criteria)` | deletes what matches |

The application declares its repositories as **abstract classes** in a model package shared by every layer, and
implements them in the back end. Use cases are written against the abstract classes only.

Two rules are part of the contract on every implementation:

- **The row cap.** `RowCap.MAX_ROWS` is 1000. A slice may not ask for more, and a `fetch` without a limit that would
  bring more **fails** instead of cutting the list short: a list cut at the cap would look complete to whoever shows
  it.
- **`fetchPage` goes through `fetchAndCount`.** The default asks `count` and then `fetch`. The SQL implementation
  asks for both in one statement, and `fetchPage` follows.

### Ambient values

Some values change from one request to the next while the mappings stay static: the language of translated columns,
or a reference day that computed values are measured against. The application declares them once, by augmenting
`QueryAmbient`, and passes them with each query. Column getters, conditions and orderings read them typed from
`ctx.ambient`.

### Transactions

`TransactionService` has one method per propagation, in the style of EJB container-managed transactions: `required`,
`requiresNew`, `mandatory`, `supports`, `notSupported` and `never`, plus `afterCommit`. Its rules:

- The work commits when it completes, and rolls back when it throws. Its error is rethrown intact.
- `tx.setRollbackOnly()` rolls back without throwing.
- A participant that fails dooms the whole transaction, even when its caller catches the error. The owner then rolls
  back and throws `TransactionSystemException`, rather than reporting as done a write that was undone.
- `afterCommit` tasks run after the commit, outside the transaction.

Repositories never open transactions themselves. They run on the executor, and the executor finds the current
transaction.

### Errors

The exceptions are plain `Error` subclasses of the domain, unaware of HTTP: `InvalidRequestException`,
`NotFoundException`, `ConstraintViolationException`, `BusinessException` and the transaction exceptions.
`DataGuard.wrap(executor)` refuses values no column can hold (NaN, unpaired surrogates) before they reach the
database, and turns the database's errors into these exceptions: a unique or foreign key violation becomes a
`ConstraintViolationException`, and a text too long for its column an `InvalidRequestException`.

## A read, step by step

```ts
const books = await repos.books.fetch(
  new BookCriteria()
    .withOrderBy('TITLE')
    .withProjection({ id: PV.i64, title: PV.str, author: { id: PV.i64, name: PV.str } }),
  0,
  10
)
```

1. **The repository** hands the projection, the translation of its criteria (a `WHERE`), the ordering and the slice
   to its mapping, a `JsonQuery`.
2. **The mapping** builds one statement. It selects only the fields the projection sets. The author goes beyond its
   key, so its table is joined, and its object built in the book's projection:

   ```sql
   SELECT (SELECT to_json(r) FROM (SELECT
             b1.id AS "id",
             b1.title AS "title",
             CASE WHEN b1.author_id IS NULL THEN NULL ELSE coalesce(
               CASE WHEN a4.id IS NULL THEN NULL
                    ELSE (SELECT to_json(r) FROM (SELECT a4.id AS "id", a4.name AS "name") AS r) END,
               (SELECT to_json(r) FROM (SELECT b1.author_id AS "id") AS r)) END AS "author"
           ) AS r)::text AS b_json
   FROM (SELECT b2.id AS _k1, b2.title AS _o1, b2.id AS _o2
         FROM book b2 ORDER BY _o1, _o2 LIMIT 10) k3        -- the slice, over the keys
   JOIN book b1 ON b1.id = k3._k1
   LEFT JOIN author a4 ON a4.id = b1.author_id
   ORDER BY k3._o1, k3._o2
   ```

   - **The slice is cut first**, in a subquery that reads only the keys and the values the rows are ordered by. Only
     the rows that stay are projected, so the JSON of skipped rows is never built.
   - **Each row comes back as one JSON text** built by the database, shaped like the projection: a row whose column
     aliases are the keys, converted whole by `to_json`. Why this form, and what it was measured against, is in
     [How the JSON is built, and why](#how-the-json-is-built-and-why).
   - **A to-one relation** is a join of its table, whose JSON the row's projection builds: see
     [How a relation is read](#how-a-relation-is-read). In a read of one row (`limit: 1`) and inside a collection it
     is a correlated subquery instead. A relation projected by its key alone is built from the foreign key column,
     with no join.
   - **A collection** is a correlated subselect with its own criteria, ordering and slice, aggregated into a JSON
     array.
   - **Values are always bound parameters** (`$1`), never inlined, and identifiers are quoted. The one number in the
     text is the `LIMIT`, the size of the page, and a list of values is one array parameter (`= ANY($1)`): see
     [Statements are prepared](#statements-are-prepared).
3. **The executor** sends the statement. `DataGuard` checks it on the way, and the transaction package runs it on the
   current transaction's session, or on its own when there is none, as a prepared statement.
4. **The rows are parsed** into beans of the projection's shape: dates become `Date`, decimals keep their exact text,
   and binary values arrive as Base64 and become `Uint8Array`.

There is one statement per read, however many relations and collections the projection asks for. `fetchAndCount`
adds the total to that same statement, as a scalar subquery that PostgreSQL runs once:
`(SELECT count(*) FROM book b1 WHERE …) AS _total`.

### Joins on demand

An ordering by another table's column, or a filter on a sum over a child table, would cost one subquery per row if
it were written as a correlated subquery. A `JsonJoin` declares such a join once. A column getter, a condition or an
ordering asks for it with `ctx.join(t, JOIN)`, and it is added only to the statements that use it, whether that is
the page, the slice, the count or an aggregate. A list ordered by name never reads the table that a list ordered by
category needs.

### How a relation is read

A to-one relation asked beyond its key, in the rows of a list or a page, is a join of the related table that brings
its columns: `LEFT JOIN author a4 ON a4.id = b1.author_id`, the clause with the related entity's conditions
(`applyConditions`, the criteria of a filtered relation). Its object — its fields, its derived values, its
collections, and its own relations, joined after it and correlated with its alias — is built in the projection of
the row that contains it, after the join, once per row returned. The related key tells the cases apart: a null
foreign key reads the relation as absent, a missing related row reads the key from the row's own columns.

It used to be a lateral subquery that built the JSON: `LEFT JOIN LATERAL (SELECT <json> FROM author … ) ON TRUE`.
PostgreSQL pulls it up into a plain join, and the JSON, a value of the nullable side, becomes a placeholder computed
at the scan of the related table — for every row of that table, under a hash join. A month of a clinic's visits (927
rows, each with its pet and the pet's customer) built the pet's JSON 3600 times, once per pet of the table:

| Form | PostgreSQL 19 | PGlite |
| --- | --: | --: |
| Lateral subquery building the JSON | 27.6 ms | 37.1 ms |
| Join of the columns, JSON in the row's projection | 25.3 ms | 32.6 ms |
| The same, prepared (see below) | 23.9 ms | 32.0 ms |

Times through the pet shop's API, the means of interleaved runs.

The cost of the lateral form follows the size of the related table; the cost of the join follows the rows returned.
So the join loses where a list reads most of a small related table: 5000 rows with a relation to 60 units build 5000
objects instead of 60 — 12.1 → 13.8 ms on PostgreSQL, 19.4 → 21.9 ms on PGlite. A page of 50 ties.

A relation keeps the lateral subquery when its clause asks for joins of the related table (`ctx.join`), which a join's
`ON` could not reach, or when the related table has no primary key. Two reads keep correlated subqueries, measured
again with the joins: a read of one row (`limit: 1`, as `fetchById`), where planning the joins costs more than it
saves (a tie on PostgreSQL, 1.01 → 1.26 ms on PGlite), and the elements of a collection, whose subquery runs once per
parent row (5000 elements: 13.8 → 18.6 ms on PostgreSQL, 25.3 → 36.5 ms on PGlite as joins).

### Statements are prepared

The statements of a read are the same text every time a screen asks for them, with other values. The executors of
`wdc-persistence-node` (`PgConnectionPool`) and `wdc-persistence-pglite` (`PgliteTransactionService` given the PGlite
database, or a `PreparedPgliteSession`) send each query and write as a named prepared statement of the session: parsed
and analysed once, and planned once where PostgreSQL's generic plan wins — its own choice after five executions
(`plan_cache_mode = auto`). Nothing changes for the repositories.

- **One cache per session**, at most 200 statements (the least recently used is closed with the protocol's `Close`).
  A statement whose result type changed under it (`cached plan must not change result type`, after DDL) or that the
  session lost is prepared anew, outside a transaction; inside one the error aborts it, as any error does.
- **The text does not depend on the values.** A list of values is one array parameter (`x = ANY($1)`, the form
  PostgreSQL makes of `IN` anyway), so 1 or 7 ids share a statement. The `LIMIT` is written in the text: bound, the
  generic plan takes it for a tenth of the rows, and read a page of a thousand sales through nested loops, 6% to 9%
  slower than its custom plan; written, the generic plan is right, or PostgreSQL keeps the custom one.
- **The generic plan.** Measured statement by statement on the pet shop, unnamed against prepared: a month of visits
  19.5 → 16.2 ms (the generic plan; forcing custom plans, 19.7), a week 5.9 → 4.6, reads of one row 0.7 → 0.4 ms
  (PostgreSQL 19), and 0.5 → 0.1 ms on PGlite. Forcing custom plans kept only the parse: the default stays.
- **Poolers.** A pooler that hands a client a different session per transaction (PgBouncer in transaction or statement
  mode) must keep the prepared statements itself — PgBouncer 1.21 and later with `max_prepared_statements` — or the
  pool is built with `new PgConnectionPool(pool, { preparedStatements: false })`. It is configuration of the
  infrastructure, not of the repositories.

Through the pet shop's API on PostgreSQL 19, a read of one visit went from 1.40 to 0.94 ms, a week of visits from
8.8 to 7.0, the dashboard from 26.7 to 24.2; on PGlite, with a prepared session, a read of one visit from 0.96 to 0.29
ms and the dashboard from 53.3 to 45.7.

## How the JSON is built, and why

Every read ends with the database turning rows into JSON text, so the form of that expression is paid for on every
row of every read. It has to meet six requirements:

1. **Any number of fields.** A projection may ask for every column of a wide table, plus its relations.
2. **Exact values.** A decimal must reach the reader with its digits as stored (`2.50`, not `2.5`), dates and instants
   in ISO form, and binary values as Base64.
3. **Nesting without re-parsing.** A relation or a collection goes into its parent's object. If it arrived as text,
   the database would have to parse it again to embed it.
4. **Bound values in place.** A collection with its own criteria carries parameters (`$3`). They must stay in the
   order the statement is rendered.
5. **Speed.** The expression runs once per row read, and once per element of each collection.
6. **Readable SQL.** The statement is what a developer reads in a log or in the lab to understand a read.

### The technique

Each object is a row whose column aliases are its keys, converted whole by `to_json`:

```sql
(SELECT to_json(r) FROM (SELECT b1.id AS "id", b1.title AS "title", j4.a_json AS "author") AS r)
```

- **Any number of fields:** a row may have 1664 columns.
- **Exact values:** a `numeric` goes into the row as its text (`(t.price)::text`), a JSON string with its stored
  digits, so the row is read by the native `JSON.parse` with no digit lost. Dates and instants are in ISO form. Binary
  values are converted with `encode(…, 'base64')` before they go into the row.
- **Nesting:** objects, collections (`json_agg`) and value lists stay values of type `json` inside the statement. A
  relation goes into its parent as JSON. Only the column the application reads is turned into text (`::text`), so the
  driver hands the library the text.
- **Bound values:** each value is rendered where it stands, in the same pass as the rest of the statement.
- **Speed:** `to_json` of a row looks up the type of each column once and writes the object in one pass. The
  measurements are below.
- **Readable SQL:** each key sits next to its value, as in any `SELECT`.

### What it was measured against

The time to build the JSON on PostgreSQL 19, over 200 000 rows, 15 interleaved runs per form, median. Each figure is
relative to the form the library used before, where each value was converted on its own and the texts were joined
(`'{' || array_to_string(array['"id":' || coalesce(to_json(t.id)::text, 'null'), …], ',') || '}'`):

| Form | Flat row | With a to-one relation | Collections |
| --- | --: | --: | --: |
| `to_json` of a row (the technique) | −21% | −17% | −7% |
| `JSON_OBJECT('id': …)` (PostgreSQL 16+) | 0% | +7% | −1% |
| `json_build_object('id', …)` | +4% | +11% | +1% |
| `to_jsonb` of a row | +31% | +49% | +9% |
| `jsonb_build_object`, `JSON_OBJECT … RETURNING jsonb` | +47% | +66% | +19% |

Why each alternative lost:

- **Joining the texts of each value** (the form used before) meets the requirements and is faster than
  `json_build_object`. But it calls `to_json` once per field and then glues the pieces together, which makes it 7% to
  21% slower than converting the row, and it is the hardest of the forms to read.
- **`json_build_object`** is the obvious choice for readability, but it takes two arguments per field, and PostgreSQL
  caps a function call at 100 arguments (`FUNC_MAX_ARGS`, `SHOW max_function_args`). The cap is fixed when PostgreSQL
  is compiled, so a projection is limited to 50 fields. Switching to another form above 50 fields would have given two
  shapes of SQL to test and to read, and it was slower anyway.
- **`JSON_OBJECT`**, the SQL standard constructor, has no argument cap and reads well. It is slower with relations and
  needs PostgreSQL 16, which leaves out YugabyteDB.
- **The binary `jsonb` forms** are the slowest. They build a binary value, sort and deduplicate its keys, and are then
  turned back into text to be sent: the driver receives JSON as text in any case. `jsonb` pays off for storing and
  querying JSON, not for building it once to send.

Through the whole library, sending the rows and parsing them in JavaScript take most of the time. Pages of 1000 rows
with a relation, and units with their customers, came 4% to 5% faster with the same beans.

### Where the other form remains

Two cases fall back to converting each value on its own and joining the texts, read back as `json`:

- **A key longer than 63 bytes in UTF-8.** PostgreSQL cuts a longer column alias, with only a notice, so the key
  would come out changed.
- **The row of an aggregate.** Inside the row's own `SELECT`, an aggregate belongs to that `SELECT`: `count(*)` would
  count the one row instead of the group. The aggregate asks for this form with `jsonObject(entries, { aggregates:
  true })`.

The suite of `wdc-persistence-sql` covers both forms. The fallback also runs on every aggregate test.

## A write, step by step

```ts
const old = await repos.books.fetchById(1)
await transactions.required(() => repos.books.update({ ...old, price: '35.00' }, old))
```

1. **The use case** opens a transaction. Nested `required` calls join it.
2. **The repository** compares the new bean with the old one, field by field, over the projection
   (`Repository.changed`). Only the fields that changed reach the statement:
   `UPDATE book SET price = $1 WHERE book.id = $2`. The same update a second time sends nothing and answers `false`.
3. **An owned list**, such as the lines of an order or the notes of a product, is written with `diffChildren`. It
   compares the stored list with the new one, position by position or by key, updates the positions that changed,
   inserts the new tail in one statement and deletes the rest. Columns the item does not carry, such as a text in
   another language, keep their values.
4. **A database error**, such as a duplicate key, comes back from `DataGuard` as a `ConstraintViolationException`.
   The transaction rolls back, even if a caller inside it catches the error.

## A search, step by step

`wdc-persistence-elastic` gives a search engine the same contracts as the database: the same beans, criteria,
projections, cursor and export. A screen does not know which one answers it. What changes is underneath.

**The document is written from rows.** A search index is not the truth: the application keeps its data in
PostgreSQL, and copies into the index what a search needs, shaped for it, often with fields of related rows copied in
(a book carries its author's name). The copy is read with a projection and written in bulk, after the transaction
commits (`afterCommit`), so a rolled-back change never reaches the index.

**A mapping says where each field is and how it is searched.** `DocMappingBuilder` declares, for each field of the
bean, its path in the document, its kind, and the subfields that serve each operation: a keyword for equality, a
`words` subfield for `matchingWords`, a `sort` subfield for an order without case or accents. The same mapping
creates the index (`createIndex`) and checks one that exists (`verifyIndexMapping`). A criterion with no field to
answer it is refused, rather than run as a costly scan.

**The criteria become the Query DSL, with the meaning they have in SQL.** `EsCriterionTranslator` turns each criterion
into a filter clause: `eq` a `term`, `in` a `terms`, `isNull` a missing `exists`, `matchingWords` a `match` with every
word required, a request after `not()` a `must_not`. A folded pattern reads the folded subfield when the mapping has
one, and otherwise a `regexp` that lists the accented forms of each letter. The same criteria give the same rows on
PostgreSQL, Elasticsearch and Orama, word search included, because the library fixes the rule for a word (a run of
letters and digits, without accents or case) and declares analyzers that follow it.

**The projection becomes `_source`, and relations come in the same request.** Only the projected fields are read.
A nested list is read from the document itself, or through `inner_hits` when it has its own criteria, order or slice;
a parent or child document comes through `has_parent`/`has_child` with `inner_hits`; a reference to another index is
read in a second request, in batch, for the whole page.

**The slice keeps the guarantees of SQL.** The order always ends on the id, so equal values never swap between
pages. A fetch asks for one row more than the cap and fails if it comes, rather than being cut. `fetchAfter`
continues after the sort values of the last row (`search_after`), in an opaque cursor that is checked against the
order. `stream` reads in steps of up to 10 000 over a point in time, a view of the index that does not change while
the export runs, and closes it on every exit.

**A filter panel reads the domain of each field.** `distinctValues` answers the values of a field with their
counts, the blank first, or, with a text, those that have it (an autocomplete); `Criteria.without` leaves out the
field's own filter and keeps the server's restrictions (`anyOf`). The engine reads the candidates, and the library
orders them by its own rule, so PostgreSQL, Elasticsearch and Orama give the same list.

**Aggregates answer in typed rows.** Every group is read, with measures (filtered measures, `first` and `last`
included): by `date_histogram` for a period of a date and by `terms` for a field whose groups the caller bounds, nested
key by key with a `missing` beside each, as a query written by hand reads them; by a composite aggregation for any other
key, a map tile included, and for a key past its bound. A field declared in every document (`required`) has no null
group to read, and its sum is a `sum`; with no condition of their own, the aggregations stand at the top of the search,
as written by hand. A range or case key has no source in it, so each of its groups is read apart, with its condition; a
top-N per group (`per`) is cut over every group read, so it is exact, as SQL's `row_number()`. Over the fields of a
nested list the aggregate runs over its elements, and the criteria over that list are said again inside, so only the
elements they select count. A distinct count is exact: over a field the index partitions, a `cardinality` per partition,
each below its precision; otherwise the pairs of a group and a value, read to the end. The limits of the engine, 10 000
hits and 65 536 buckets, are checked before the request is sent.

**Writes are per document, without transactions.** `update` writes only the fields that changed; with a versioned
mapping it sends the sequence number of what was read, and a document changed in between is refused with
`ConcurrentUpdateException`. A bulk reports every failed item.

**The executor is the only part that knows the engine.** The mapping builds requests in the Elasticsearch format and
hands them to an `EsExecutor`: `elasticExecutor(client)` sends them to an Elasticsearch 9 cluster, and
`oramaExecutor()` of `wdc-persistence-orama` answers them with [Orama](https://github.com/oramasearch/orama), in
memory, in the browser. Orama answers the common part (filters, word search, order, cursor, export, value lists and
writes with versions) and refuses the rest with `UnsupportedOperationException`: text patterns, ranges over keywords,
criteria inside nested lists, parent-child relations and most aggregates.

## Where it runs

The contracts and the SQL repositories have no Node dependency. Only the transaction package changes with the
place:

| Arrangement | Transactions | Executor | Notes |
| --- | --- | --- | --- |
| **A Node server** on PostgreSQL | `TransactionServiceImpl` of `wdc-persistence-node`, over `PgConnectionPool` | `TransactionAwareConnectionProvider` | One connection per transaction, tied to the request's async flow. Every propagation works, `requiresNew` included. |
| **A browser** on PGlite | `PgliteTransactionService` of `wdc-persistence-pglite` | `transactions.executor` | PostgreSQL in the tab, in memory or kept in IndexedDB or OPFS. One session: one flow at a time, and no second transaction while one is open (`requiresNew` inside one is refused). |
| **A Node server** with a search index | none in the index; the copy runs after the commit (`afterCommit`) | `elasticExecutor(client)` of `wdc-persistence-elastic` | Elasticsearch 9. The index is written from the rows and read with the same criteria and projections. |
| **A browser** with a search index | as above, on PGlite | `oramaExecutor()` of `wdc-persistence-orama` | Orama in the tab, in memory, filled from PGlite. The common part of a search; the rest is refused. |
| **A browser client** of a server | none on the client | none | The client holds the model package (beans, criteria, projections) and sends criteria and projections as JSON. A Java WDC server reads the same format. |

The [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) uses the browser arrangements,
PGlite and Orama inside a Web Worker. Run with Docker, the same lab uses PostgreSQL and Elasticsearch through a Node
server. Its page builds the criteria and projections and sends them to the worker as JSON text, as it
would send them to a server.

## Design decisions

- **Projections, not entities with lazy loading.** What a screen reads is decided where the screen is, and is
  visible in the call. There is no session to keep open and no N+1: a relation is either in the statement or not
  read.
- **The database builds the JSON.** One round trip per read, however deep the projection. The library does not
  stitch rows together in memory.
- **Each object is a row converted by `to_json`.** It has no limit on fields, keeps exact values, nests without
  parsing again, and was the fastest form measured, ahead of `json_build_object`, `JSON_OBJECT` and the binary
  `jsonb` forms. See [How the JSON is built, and why](#how-the-json-is-built-and-why).
- **A relation's JSON is built once per row returned.** Its table is joined for its columns; the object is built
  after the join, not for every row of the related table. See [How a relation is read](#how-a-relation-is-read).
- **Statements are prepared.** Each session parses a statement once and reuses its plan where the generic plan wins;
  the text of a statement depends on its shape only. See [Statements are prepared](#statements-are-prepared).
- **The slice is cut over the keys.** A costly sort value, such as a subquery or a joined table, is computed for the
  rows the slice reads, and the JSON only for the rows that stay.
- **The total comes in the same statement.** It is a scalar subquery rather than a window function or a shared CTE.
  Measured over a million rows, it is never slower than two statements, and the alternatives that read the rows once
  for both are up to ten times slower whenever an index can serve the page. The numbers are in the
  [README of `wdc-persistence-sql`](../libs/persistence-sql/README.md#fetching-order-slice-ambient-and-executor).
- **A fetch over the cap fails.** A list silently cut at 1000 rows would look complete.
- **Exact values.** Decimals are text, dates are `YYYY-MM-DD` text, and instants are `Date`.
- **A search index is a copy, written from the rows.** The database stays the truth; the index holds what a search
  needs, shaped for it, and is written after the commit. The index has no transactions to join.
- **One criteria, one meaning, on every engine.** The library fixes the rule for a word and the order of equal
  values, and declares the analyzers and tie-breakers that follow it, so a filter gives the same rows on PostgreSQL,
  Elasticsearch and Orama. What an engine cannot answer the same way is refused, never approximated.
- **Contracts first.** Use cases depend on `wdc-persistence-domain` only, so the same use case runs on a Node server,
  in a browser, or against a test database.

## Where to look

- [The usage guide](persistence-guide.md): an application built step by step, with what every engine shares, then
  [on SQL](persistence-guide-sql.md) and [on a search index](persistence-guide-search.md).
- [The persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/), and its
  [README](../apps/persistence-lab/README.md): every feature, running.
- The READMEs of [`wdc-persistence-domain`](../libs/persistence-domain/README.md),
  [`wdc-persistence-sql`](../libs/persistence-sql/README.md), [`wdc-persistence-node`](../libs/persistence-node/README.md),
  [`wdc-persistence-pglite`](../libs/persistence-pglite/README.md),
  [`wdc-persistence-elastic`](../libs/persistence-elastic/README.md) and
  [`wdc-persistence-orama`](../libs/persistence-orama/README.md): the reference of each package.
- `libs/persistence-conformance`: a complete store (users, products, purchases and their items) and the conformance
  suites every implementation passes — the store's, for a backend that writes with transactions; the catalog's, the
  reading of the products; and the writes suite, the writes of the products with no transaction. SQL and
  Elasticsearch both pass the last two.
