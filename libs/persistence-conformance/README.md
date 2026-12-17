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
- **The stock suite** (`stockConformance`, `stock.ts`): products with their stock level per unit — a child table in
  SQL, a nested list in a search engine — read "for a unit": a condition on **one** level of the unit (not a level of
  the unit and another with the status), and the order by the unit's stock (its levels summed) or its greatest
  minimum, a product with no level placed as SQL places a `NULL` or counted as 0, both directions, the key breaking
  the ties, through the cursor and as a stream; and the aggregates over the levels themselves (`Stock.levels`): by
  status, by unit and the month, day or year the level was counted, by ranges and cases, with filtered measures,
  `sumOf`, `first`/`last` and a top-N per unit. SQL is the reference — an `EXISTS`, a correlated subquery and an
  aggregate over the levels — and Elasticsearch and Orama answer alike, with a `nested` query, a nested sort and a
  `nested` aggregation.
- **The writes suite** (`writesConformance`): the writes of the products with no transaction — the insert, the
  update of the fields a projection marks or that differ from the read, the delete, and a write over a stale read.
  Every backend that writes passes it: SQL (each write a transaction of its own), Elasticsearch and Orama. Its
  catalog says whether it is `versioned`: a write over a stale read is then refused (`ConcurrentUpdateException`);
  otherwise it sends only the fields that changed, and keeps what another write changed in the others.

A check is a name and an async `run`, with a tiny `assert`, so it runs under any test runner:

```ts
import { catalogConformance } from 'wdc-persistence-conformance'

for (const check of catalogConformance(() => createCatalog())) it(check.name, () => check.run())
```

Each check gets a fresh backend from the factory and seeds it: the store suite through the repositories, in one
transaction; the catalog and writes suites through the catalog's `add`, which a database does with inserts and a search
engine with an indexing the next search sees. The writes suite then writes through the catalog's repository, and each
write must be seen by the next read.

## License

MIT
