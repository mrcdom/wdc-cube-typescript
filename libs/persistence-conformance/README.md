# wdc-persistence-conformance

The conformance suites of the WDC persistence libraries. A private package of the workspace: it is not published,
and only the tests of the libraries use it.

It holds a store example and the checks its repositories must pass, written against the contracts of
[`wdc-persistence-domain`](../persistence-domain) only, so the same checks run over any backend:

- **The store** (`store.ts`): users, products, purchases and their items — the beans, their criteria and orderings,
  and the repository contracts, with the rules each one keeps.
- **The store suite** (`storeConformance`): projections and relations, writes, aggregates and transactions. A backend
  that writes with transactions passes it: [`wdc-persistence-sql`](../persistence-sql), on PGlite and PostgreSQL.
- **The catalog suite** (`catalogConformance`): the reading of the products — projection, operators, word search,
  ordering, slices, cursors and `stream`. Every backend passes it, a search engine included:
  [`wdc-persistence-sql`](../persistence-sql) and [`wdc-persistence-elastic`](../persistence-elastic).

A check is a name and an async `run`, with a tiny `assert`, so it runs under any test runner:

```ts
import { catalogConformance } from 'wdc-persistence-conformance'

for (const check of catalogConformance(() => createCatalog())) it(check.name, () => check.run())
```

Each check gets a fresh backend from the factory and seeds it: the store suite through the repositories, in one
transaction; the catalog suite through the catalog's `add`, which a database does with inserts and a search engine with
an indexing the next search sees.

## License

MIT
