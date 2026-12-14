# wdc-persistence-node

Transactions of the WDC persistence framework on Node. This is a port of `TransactionServiceImpl` and
`TransactionScope` from the Java module `br.com.wdc.framework.persistence`, together with the
`TransactionAwareConnectionProvider` of `br.com.wdc.framework.jooq`.

- **`TransactionServiceImpl`** implements the `TransactionService` of `wdc-persistence-domain`, in the style of EJB CMT:
  `required`, `requiresNew`, `mandatory`, `supports`, `notSupported`, `never` and `afterCommit`.
  - The work commits when it completes and rolls back when it throws. Its error is rethrown intact.
  - `tx.setRollbackOnly()` rolls back without throwing.
  - A participant that fails dooms the whole transaction, even when its caller catches the error. In that case the
    owner rolls back and throws `TransactionSystemException`.
  - Failures while opening or finishing a transaction become `TransactionSystemException`.
  - `afterCommit` tasks belong to the physical transaction. They run after its commit, outside any transaction.
- **`TransactionScope`** is the transaction frame. The current one is kept in `AsyncLocalStorage`, so each async flow
  (each request) sees only its own transaction.
  - A nested `required` joins the current transaction and shares its connection.
  - `requiresNew` suspends the current transaction and opens a second connection. `notSupported` runs with no
    transaction. In both cases the suspended transaction is current again once the work settles.
- **`TransactionAwareConnectionProvider`** is how a repository gets its connection.
  - Inside a transaction it returns the transaction's connection.
  - Outside one, it borrows a connection from the pool for each call (autocommit), for example a read under `supports`.
  - `execute(...)` and `transactionalConnection()` throw `TransactionRequiredException` when there is no transaction.
- **`ConnectionPool` / `Connection`** are a minimal, driver-neutral interface: `acquire()`, `query(sql, params)` and
  `release(destroy?)`. The service sends `BEGIN`, `COMMIT` and `ROLLBACK` as plain SQL. When neither the commit nor the
  rollback goes through, the connection is released with `destroy`, so the database rolls the transaction back with
  the session.
- **`wdc-persistence-node/pg`** provides `PgConnectionPool`, an adapter for a `pg.Pool`. `pg` is an optional peer
  dependency.

The [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) shows the same transaction semantics in the browser, through [`wdc-persistence-pglite`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-pglite), which follows this library's rules.

For how the packages fit together, see [the persistence architecture](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture.md); to
build an application step by step, [the usage guide](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide.md).

## Install

```sh
npm install wdc-persistence-node wdc-persistence-domain
# for the PostgreSQL pool, wdc-persistence-node/pg
npm install pg
npm install --save-dev @types/pg
```

`wdc-persistence-domain` is a peer dependency: the application installs it once, and every persistence library uses
that copy. `pg` is an optional peer, needed only by the `wdc-persistence-node/pg` subpath; with TypeScript, that
subpath also needs `@types/pg`, since its declarations name the types of `pg`. Node 20.19 or later.

## Usage

```ts
import pg from 'pg'
import { TransactionAwareConnectionProvider, TransactionServiceImpl } from 'wdc-persistence-node'
import { PgConnectionPool } from 'wdc-persistence-node/pg'

const pool = new PgConnectionPool(new pg.Pool({ connectionString: process.env.DATABASE_URL }))
export const storeTransactions = new TransactionServiceImpl(pool) // or () => pool, resolved lazily
export const storeConnections = new TransactionAwareConnectionProvider(pool)

// In a repository
async function insertPet(name: string) {
  await storeConnections.execute('INSERT INTO pet (name) VALUES ($1)', [name]) // requires a transaction
}
async function petNames() {
  const { rows } = await storeConnections.query<{ name: string }>('SELECT name FROM pet') // in or out of one
  return rows.map((r) => r.name)
}

// In a use case
await storeTransactions.required(async (tx) => {
  await insertPet('Rex')
  storeTransactions.afterCommit(() => console.log('Rex is in'))
  if ((await petNames()).length > 100) tx.setRollbackOnly()
})
```

## Differences from Java

- Everything is async, and one method per propagation replaces the Java `xxx`/`xxxCall` pairs.
- `ThreadLocal` becomes `AsyncLocalStorage`. Java's `suspend()`/`resume(...)` pair becomes the scoped
  `TransactionScope.runSuspended(fn)`. A new owner becomes current through `scope.run(fn)`.
- There is no JTA mode and no remote transaction coordinator.
- PostgreSQL answers `COMMIT` on an aborted transaction with a rollback instead of an error. When the driver reports
  the command tag (as `pg` does), that case is detected and reported as a failed commit.
- Testing over PGlite: PGlite is one session, so a pool over it can lend only one connection at a time. A
  `requiresNew` (or `notSupported` work that reads through the pool) inside an open transaction then waits for a
  connection that is never released — a deadlock. Test those propagations against a real PostgreSQL (`pg` pool). In
  the browser, where there is no `AsyncLocalStorage` either, PGlite runs with
  [`wdc-persistence-pglite`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-pglite) instead, which refuses those propagations rather than waiting.
- A close failure on the error path is attached to the original error in a `suppressed` array. This replaces Java's
  `addSuppressed`.

## Changelog

### Unreleased

Breaking: `wdc-persistence-domain` is a peer dependency, not a dependency: the application installs it, and every
library uses that one copy (an exception the library throws is the class the application catches).

## License

MIT
