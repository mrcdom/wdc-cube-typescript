# Persistence Lab

A lab for the persistence libraries: every page runs real queries and shows what happened.

Each scenario is written once, against the repository contracts. The lab runs it on two backends:

- **SQL**: `wdc-persistence-sql`, with transactions from `wdc-persistence-node`.
- **Memory**: `wdc-persistence-memory`.

For every run, the page shows:

- the answer of each backend;
- the statements the database received, with their parameters, row counts and the connection each one ran on;
- whether the two answers agree;
- the regions of the server's source that ran.

The front end is built with [wdc-cube](../../libs/cube) and SolidJS.

```bash
pnpm compile      # the libraries and the lab's model, server and presentation
pnpm start:lab    # http://localhost:3005, with the lab server inside the Vite server
```

By default the SQL side runs on an embedded [PGlite](https://pglite.dev), which is PostgreSQL compiled to WASM, so there is nothing to install. To run it on a real PostgreSQL instead, set `WDC_PG_URL`. The lab uses a schema of its own (`persistence_lab`):

```bash
docker run -d --rm --name lab-pg -e POSTGRES_PASSWORD=lab -p 55433:5432 postgres:19
WDC_PG_URL=postgres://postgres:lab@localhost:55433/postgres pnpm start:lab
```

PGlite has a single session. Because of that, the one scenario that needs a second connection while a transaction is open (`requiresNew`) runs on SQL only against a real PostgreSQL. On PGlite the page says so instead of hanging.

## Packages

| Package | What it holds |
| --- | --- |
| `model` | Shared by the browser and the server: beans, criteria, repository contracts, the ambient values (`locale`, `day`), the wire codecs and the API contract. |
| `server` | Opens the database, creates the schema and loads the seed into both backends. Also holds the SQL and memory repositories, the scenarios (`src/demos`), the statement recorder and the HTTP API. It runs as a Vite plugin (`wdc-persistence-lab-server/vite`) or standalone (`node lib/start.js [port] [static dir]`). |
| `presentation` | The catalog of chapters (the text and inputs of each scenario), plus the places, presenters and scopes. |
| `renderer-solid` | The SolidJS views. |

## The tables

The model is not a system. Each table, and each column, is there because it shows a feature of the libraries:

| Table | Shows |
| --- | --- |
| `category` | A tree. The name is translated, and one category has no translation, so the read falls back to English. |
| `tag` | A unique name. It is the far side of a many-to-many link. |
| `product` | One column of every kind the libraries map. A nullable foreign key, and a key with no foreign key at all. Two values (situation, stock) are computed by the query rather than stored. |
| `product_tag` | A composite primary key. It is read as a `Set` of beans and as a list of values. |
| `product_note` | An owned list ordered by position, with a text column per language. |
| `stock_move` | Enough rows to cross the row cap, to sum into a stock and to group by month. |

The seed is generated with a fixed random seed, so every run starts from the same rows. Every write scenario runs in a transaction that it marks rollback-only, so the data you read is always the seed. The "Restore the seed" button rebuilds both backends anyway.

## Chapters

| Chapter | Shows |
| --- | --- |
| Fields | Every value kind, and values computed by the query. |
| Projections | Fields asked for from the browser; the SQL reads only those. |
| Criteria | `CriterionCodec` JSON built in the browser and translated on the server; `anyOf`, and why it does not travel. |
| Paging | `fetchPage`, the orderings, and `RowCap`. |
| Relations | To-one relations (key only or beyond it), loose keys, filtered relations, collections with their own criteria, sets and value lists. |
| Ambient | The language and the reference day, which reach every query. |
| Joins | `JsonJoin` on demand: a join is added only to the statements that read it. |
| Aggregates | `aggregate` with groupings, measures and a having. |
| Writes | Insert, update of only the changed fields, `diffChildren`, many-to-many links, deletes, and typed errors (`DataGuard`). |
| Transactions | Propagations, rollback, rollback-only, a failing participant, `requiresNew`, `afterCommit`. |
| The typed SQL model | `select`/`join`/`groupBy`/`exists`/row values/lateral joins/`insert … returning`. |

## Adding a scenario

1. Write it in `server/src/demos/<chapter>.ts`, under a `// #region demo-…` marker, and list that region in `source`.
2. Describe it in `presentation/src/catalog.ts`, under the same chapter and scenario id, with its inputs. The input names are the parameter names the scenario reads.
