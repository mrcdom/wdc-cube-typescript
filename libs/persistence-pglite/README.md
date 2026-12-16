# wdc-persistence-pglite

Transactions of the WDC persistence framework over [PGlite](https://pglite.dev), the PostgreSQL that runs in
WebAssembly. With it, the repositories of [`wdc-persistence-sql`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-sql) run in the browser, on a real
PostgreSQL kept in IndexedDB or OPFS, with the same `TransactionService` contract they have on a server.

- **`PgliteTransactionService`** implements the `TransactionService` of
  [`wdc-persistence-domain`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-domain): `required`, `requiresNew`, `mandatory`, `supports`,
  `notSupported`, `never` and `afterCommit`, with the semantics of `TransactionServiceImpl` in
  [`wdc-persistence-node`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-node).
  - The work commits when it completes and rolls back when it throws. Its error is rethrown intact.
  - `tx.setRollbackOnly()` rolls back without throwing.
  - A call inside the transaction that fails dooms it, even when its caller catches the error: a participant, or a
    statement (PostgreSQL aborts the transaction on any failed statement). The owner then rolls back and throws
    `TransactionSystemException`.
  - `afterCommit` tasks run after the commit, outside the transaction, and may open one of their own.
- **`executor`** is how the repositories run their statements: inside the current transaction, or on their own
  (autocommit) when there is none. It is a `SqlExecutor` of `wdc-persistence-sql` as it is.

The package uses no Node API, and needs neither PGlite's code nor its types: it takes anything with PGlite's
`query(sql, params)`, which `PGlite` and `PGliteWorker` both have.

The [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) runs on this library: PGlite in a Web Worker, with its transactions. Its [transactions chapter](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=transactions&ch-run=commit) shows each propagation, including `requiresNew` refused inside a transaction.

For how the packages fit together, see [the persistence architecture](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture.md); to
build an application step by step, [the usage guide on SQL](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide-sql.md).

## Install

```sh
npm install wdc-persistence-pglite wdc-persistence-domain @electric-sql/pglite
```

`wdc-persistence-domain` and `@electric-sql/pglite` (0.2 or later) are peer dependencies: the application installs
them once. The repositories come from [`wdc-persistence-sql`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-sql). It runs in a modern browser
and on Node 20.19 or later.

## Usage

```ts
import { PGlite } from '@electric-sql/pglite'
import { PgliteTransactionService } from 'wdc-persistence-pglite'
import { DataGuard } from 'wdc-persistence-sql'

const db = await PGlite.create('idb://my-app') // kept in IndexedDB; 'opfs-ahp://my-app' in a worker; none in memory
export const transactions = new PgliteTransactionService(db)
export const executor = DataGuard.wrap(transactions.executor) // what the repositories run on

// In a use case
await transactions.required(async (tx) => {
  await products.insert(product) // a repository over `executor`
  transactions.afterCommit(() => console.log('saved'))
  if (product.price > limit) tx.setRollbackOnly()
})
```

### A database opened later

The service also takes a database that is not open yet: the promise of it, or a function that opens it. A ready
image loaded asynchronously, or a database opened in the browser on the first request, needs no wrapper:

```ts
// opened on the first statement: the ready image, fetched only then
const transactions = new PgliteTransactionService(async () => PGlite.create({ loadDataDir: await image() }))
// or: new PgliteTransactionService(PGlite.create('idb://my-app'))
```

- The database is opened on the first statement (a `BEGIN` included), once; the statements that come meanwhile wait
  for that same opening, and then run on the database it gave.
- A failure to open is thrown to the statement that asked for it, and not kept: the next statement opens again (the
  function is called again). A promise cannot be opened again: a rejected one answers its error to every statement.
- Once open, the database is prepared as one given directly is (see [Prepared statements](#prepared-statements)); a
  session that is not a PGlite of this thread runs as it is.

## One session

PGlite is a single PostgreSQL session, and the service owns it: it sends `BEGIN`, `COMMIT` and `ROLLBACK`, and every
statement of the `executor` runs on it. Two consequences:

- **One flow at a time.** Browsers have no `AsyncLocalStorage`, so nothing ties a transaction to an asynchronous flow.
  The service keeps one flow instead: a stack of frames whose top is the current transaction, and a queue. A call made with no flow running (a propagation, or a statement of the
  `executor`) takes the queue and holds it until it ends, after its after-commit tasks. Anything called while a flow
  runs is taken as part of it.

  A flow that awaits something between two calls (a handler that reads, then writes) must hold the queue for its whole
  length, or another flow may start in the gap and see, or join, its transaction. Run it inside `exclusive`:

  ```ts
  await transactions.exclusive(async () => {
    const order = await orders.fetchById(id) // the read and the write are one flow
    await transactions.required(() => orders.update({ ...order, status: 'PAID' }))
  })
  ```

- **No second transaction while one is open.** A suspended transaction still holds the session. So `requiresNew`
  inside a transaction throws `TransactionSystemException`; with none open it is a `required`. Inside `notSupported`
  under a transaction, the work runs, but a statement or a new transaction throws the same exception, since on the
  session it would join the suspended transaction. Its message says PGlite is a single session.

## Prepared statements

Given the PGlite database itself, the service runs each query and write as a named prepared statement: PGlite parses
and describes it once, then each run is one call into the database — `Bind`, `Describe`, `Execute` and `Sync` — where
PGlite's own `query` makes five, and PostgreSQL plans it once where its generic plan wins (its own choice after five
executions). Transaction control, settings and DDL go through `query`. Values and rows are converted by PGlite's own
serializers and parsers, as `query` does.

- At most 200 statements stay prepared (`new PgliteTransactionService(db, { preparedStatements: { max: 500 } })`); the
  least recently used is closed. `{ preparedStatements: false }` turns them off.
- A statement whose result type changed under it (DDL) or that the database lost (`DEALLOCATE ALL`) is prepared anew,
  outside a transaction.
- A database opened later — its promise, or a function that opens it — gets them too, once it is open (see
  [A database opened later](#a-database-opened-later)). A session that wraps the database gets them by being a
  `PreparedPgliteSession` over it, and so does a `PGliteWorker`, which the service leaves unprepared on its own.

Measured through the pet shop's API on PGlite: a read of one visit 0.96 → 0.29 ms, a sale 0.94 → 0.29 ms, the
dashboard 53.3 → 45.7 ms; in `wdc-persistence-sql`'s bench, a read of one row 0.30 → 0.06 ms.

## In the browser

- **Download.** PGlite is about 3 MB of WebAssembly, compressed, and takes a few hundred milliseconds to open the first
  time.
- **More than one tab.** PGlite does not support two instances over the same `idb://` database, one per tab. Open it in a
  `PGliteWorker` (`@electric-sql/pglite/worker`) instead: one tab is elected to hold the database and the others send
  their queries to it. Pass the `PGliteWorker` to `PgliteTransactionService` as it is.
- **Speed of IndexedDB.** Each commit is written to IndexedDB. PGlite's `relaxedDurability` option returns before the
  write ends, which is faster, at the cost of losing the last commit if the tab closes in the middle of it.
- **Space.** The database counts against the browser's storage quota for the site. For data meant to last, ask for
  `navigator.storage.persist()`, so the browser does not evict it under pressure.

## Tests

`pnpm test` runs the service on a PGlite in memory: commit and rollback for real, dooming by a participant and by a
failed statement, the propagations, `afterCommit`, the queue, and failures of `BEGIN`, `COMMIT` and `ROLLBACK`.

The conformance suites of `wdc-persistence-conformance` also run with this service, in `wdc-persistence-sql`
(`src/test-fixtures/conformance.test.ts`). Every check passes except the two that need `requiresNew` inside a
transaction.

## Changelog

### Unreleased

Added: a database opened later. `PgliteTransactionService` and `PreparedPgliteSession` take the promise of the
database, or a function that opens it (`PendingDatabase`): opened once on the first statement, a failure thrown to it
and opened again on the next; once open, prepared as the database given directly.

Added: prepared statements. Given the PGlite database itself, `PgliteTransactionService` runs the queries and writes
as named prepared statements (`PreparedPgliteSession`), at most 200 (`preparedStatements: { max }`; `false` turns them
off). A session that wraps the database builds a `PreparedPgliteSession` over it.

Breaking: `wdc-persistence-domain` is a peer dependency, not a dependency: the application installs it, and every
library uses that one copy.

Breaking: the texts of two messages, `PARTICIPANT_FAILED` and `SINGLE_SESSION`, are no longer exported. Both errors
are a `TransactionSystemException`; recognise them by that type.

## License

MIT
