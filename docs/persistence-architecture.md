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

This document describes the pieces and how a read and a write go through them. The
[usage guide](persistence-guide.md) builds an application step by step, and the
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
```

| Package | Role | Runs in |
| --- | --- | --- |
| [`wdc-persistence-domain`](../libs/persistence-domain) | The contracts. Everything an application's own code depends on: beans, criteria, repository interfaces, `TransactionService`, exceptions. | anywhere |
| [`wdc-persistence-sql`](../libs/persistence-sql) | The implementation of the repositories on PostgreSQL: the bean ↔ table mapping (`JsonQueryBuilder`), the criteria translation, owned-list writes, aggregates, and a small typed SQL model for everything else. | anywhere |
| [`wdc-persistence-node`](../libs/persistence-node) | A `TransactionService` on Node: one connection per transaction, kept per async flow in `AsyncLocalStorage`. | Node |
| [`wdc-persistence-pglite`](../libs/persistence-pglite) | A `TransactionService` over [PGlite](https://pglite.dev), PostgreSQL in WebAssembly: one session, one flow at a time. | browser, worker, Node |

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
   key, so it is read through a lateral join:

   ```sql
   SELECT (SELECT to_json(r) FROM (SELECT
             b1.id AS "id",
             b1.title AS "title",
             … j4.a_json … AS "author"
           ) AS r)::text AS b_json
   FROM (SELECT b2.id AS _k1, b2.title AS _o1, b2.id AS _o2
         FROM book b2 ORDER BY _o1, _o2 LIMIT $1) k3        -- the slice, over the keys
   JOIN book b1 ON b1.id = k3._k1
   LEFT JOIN LATERAL (SELECT (SELECT to_json(r) FROM (SELECT a5.id AS "id", a5.name AS "name") AS r) AS a_json
                      FROM author a5 WHERE a5.id = b1.author_id) j4 ON TRUE
   ORDER BY k3._o1, k3._o2
   ```

   - **The slice is cut first**, in a subquery that reads only the keys and the values the rows are ordered by. Only
     the rows that stay are projected, so the JSON of skipped rows is never built.
   - **Each row comes back as one JSON text** built by the database, shaped like the projection: a row whose column
     aliases are the keys, converted whole by `to_json`. It has no practical limit on the number of fields, unlike
     `json_build_object` (50), and it was the fastest form measured, the binary `jsonb` included
     ([How the JSON is built](../libs/persistence-sql/README.md#how-the-json-is-built)).
   - **A to-one relation** is a lateral join, which PostgreSQL turns into an ordinary join. A relation projected by
     its key alone is built from the foreign key column, with no join.
   - **A collection** is a correlated subselect with its own criteria, ordering and slice, aggregated into a JSON
     array.
   - **Values are always bound parameters** (`$1`), never inlined, and identifiers are quoted.
3. **The executor** sends the statement. `DataGuard` checks it on the way, and the transaction package runs it on the
   current transaction's session, or on its own when there is none.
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

## Where it runs

The contracts and the SQL repositories have no Node dependency. Only the transaction package changes with the
place:

| Arrangement | Transactions | Executor | Notes |
| --- | --- | --- | --- |
| **A Node server** on PostgreSQL | `TransactionServiceImpl` of `wdc-persistence-node`, over `PgConnectionPool` | `TransactionAwareConnectionProvider` | One connection per transaction, tied to the request's async flow. Every propagation works, `requiresNew` included. |
| **A browser** on PGlite | `PgliteTransactionService` of `wdc-persistence-pglite` | `transactions.executor` | PostgreSQL in the tab, in memory or kept in IndexedDB or OPFS. One session: one flow at a time, and no second transaction while one is open (`requiresNew` inside one is refused). |
| **A browser client** of a server | none on the client | none | The client holds the model package (beans, criteria, projections) and sends criteria and projections as JSON. A Java WDC server reads the same format. |

The [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) uses the second arrangement,
inside a Web Worker. Its page builds the criteria and projections and sends them to the worker as JSON text, as it
would send them to a server.

## Design decisions

- **Projections, not entities with lazy loading.** What a screen reads is decided where the screen is, and is
  visible in the call. There is no session to keep open and no N+1: a relation is either in the statement or not
  read.
- **The database builds the JSON.** One round trip per read, however deep the projection. The library does not
  stitch rows together in memory.
- **The slice is cut over the keys.** A costly sort value, such as a subquery or a joined table, is computed for the
  rows the slice reads, and the JSON only for the rows that stay.
- **The total comes in the same statement.** It is a scalar subquery rather than a window function or a shared CTE.
  Measured over a million rows, it is never slower than two statements, and the alternatives that read the rows once
  for both are up to ten times slower whenever an index can serve the page. The numbers are in the
  [README of `wdc-persistence-sql`](../libs/persistence-sql/README.md#fetching-order-slice-ambient-and-executor).
- **A fetch over the cap fails.** A list silently cut at 1000 rows would look complete.
- **Exact values.** Decimals are text, dates are `YYYY-MM-DD` text, and instants are `Date`.
- **Contracts first.** Use cases depend on `wdc-persistence-domain` only, so the same use case runs on a Node server,
  in a browser, or against a test database.

## Where to look

- [The usage guide](persistence-guide.md): an application built step by step.
- [The persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/), and its
  [README](../apps/persistence-lab/README.md): every feature, running.
- The READMEs of [`wdc-persistence-domain`](../libs/persistence-domain/README.md),
  [`wdc-persistence-sql`](../libs/persistence-sql/README.md), [`wdc-persistence-node`](../libs/persistence-node/README.md)
  and [`wdc-persistence-pglite`](../libs/persistence-pglite/README.md): the reference of each package.
- `libs/persistence-sql/src/test-fixtures`: a complete store (users, products, purchases and their items) and the
  conformance suite that every implementation passes.
