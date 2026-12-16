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
- **A repository answers both at once.** On PostgreSQL, one statement in which the database builds each row's JSON,
  shaped like the projection, relations and collections included. On a search index, one search whose `_source` and
  `inner_hits` hold what the projection asks; only a reference to another index takes a second request, for the
  whole page.


This document describes what every engine shares: the packages, the pieces of the model and where each arrangement
runs. Two documents follow a request through each engine:

- **[On SQL](persistence-architecture-sql.md)**: a read and a write on PostgreSQL, how a relation is read, why the
  statements are prepared, and how the database builds the JSON.
- **[On a search index](persistence-architecture-search.md)**: a search on Elasticsearch or Orama, from the mapping
  to the executor.

The [usage guide](persistence-guide.md) builds an application step by step, then [on SQL](persistence-guide-sql.md)
and [on a search index](persistence-guide-search.md), and the
[persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) runs every feature, in a track per engine,
with the statements and requests it sends.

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
`QueryAmbient`, and passes them with each query. On SQL, column getters, conditions and orderings read them typed
from `ctx.ambient`; on a search index, the repository reads them to choose, for instance, the field of the language.

### Transactions

`TransactionService` has one method per propagation, in the style of EJB container-managed transactions: `required`,
`requiresNew`, `mandatory`, `supports`, `notSupported` and `never`, plus `afterCommit`. Its rules:

- The work commits when it completes, and rolls back when it throws. Its error is rethrown intact.
- `tx.setRollbackOnly()` rolls back without throwing.
- A participant that fails dooms the whole transaction, even when its caller catches the error. The owner then rolls
  back and throws `TransactionSystemException`, rather than reporting as done a write that was undone.
- `afterCommit` tasks run after the commit, outside the transaction.

Repositories never open transactions themselves. They run on the executor, and the executor finds the current
transaction. A search index has none: its writes are per document, and a copy from the database runs after the
commit, in an `afterCommit` task.


### Errors

The exceptions are plain `Error` subclasses of the domain, unaware of HTTP: `InvalidRequestException`,
`NotFoundException`, `ConstraintViolationException`, `ConcurrentUpdateException`, `UnsupportedOperationException`,
`BusinessException` and the transaction exceptions. Each engine turns its own errors into them: on SQL,
[`DataGuard`](persistence-architecture-sql.md#errors); on a search index, the
[mapping and the executor](persistence-architecture-search.md#writes).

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

The decisions of each engine are in its document: [on SQL](persistence-architecture-sql.md#design-decisions) and
[on a search index](persistence-architecture-search.md#design-decisions). Those that hold on both:

- **Projections, not entities with lazy loading.** What a screen reads is decided where the screen is, and is
  visible in the call. There is no session to keep open and no N+1: a relation is either in the statement or not
  read.
- **A fetch over the cap fails.** A list silently cut at 1000 rows would look complete.
- **Exact values.** Decimals are text, dates are `YYYY-MM-DD` text, and instants are `Date`.
- **One criteria, one meaning, on every engine.** The library fixes the rule for a word and the order of equal
  values, and declares the analyzers and tie-breakers that follow it, so a filter gives the same rows on PostgreSQL,
  Elasticsearch and Orama. What an engine cannot answer the same way is refused, never approximated.
- **Contracts first.** Use cases depend on `wdc-persistence-domain` only, so the same use case runs on a Node server,
  in a browser, or against a test database.

## Where to look

- The architecture [on SQL](persistence-architecture-sql.md) and
  [on a search index](persistence-architecture-search.md).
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

