# Persistence Lab

A lab for the persistence libraries: every page runs real queries and shows what happened.

Each scenario is written once, against the repository contracts, and runs on `wdc-persistence-sql` over
[PGlite](https://pglite.dev), PostgreSQL compiled to WebAssembly, with transactions from `wdc-persistence-pglite`.

Everything runs in the browser. The page starts a Web Worker that holds the database, the repositories and the
scenarios, so there is no server, and nothing to install. The page and the worker exchange JSON
text, so the criteria and projections a page builds still cross a boundary as they would on the way to a server.

For every run, the page shows:

- the answer, or the typed exception the scenario ended with;
- the statements the database received, in order, with their parameters and row counts, including the transaction's
  own `BEGIN`, `COMMIT` and `ROLLBACK`;
- the regions of the back end's source that ran.

The front end is built with [wdc-cube](../../libs/cube) and SolidJS.

```bash
pnpm compile      # the libraries and the lab's model, back end and presentation
pnpm start:lab    # http://localhost:3005
```

The production build is a static site: `pnpm --filter wdc-persistence-lab-renderer-solid build` writes it to
`renderer-solid/build`, which any static server can serve (`vite preview` in that package does). Most of it is
PGlite: 9.5 MB of WebAssembly (3.5 MB gzipped) and a 6.3 MB data file. The database lives in memory and is rebuilt
from the seed on every visit, in about a second.

The lab is published at <https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/>, next to the showcase: the
`Pages` workflow builds it with `PUBLIC_BASE_PATH=/wdc-cube-typescript/persistence-lab/` and puts it in that folder of
the site.

PGlite has a single session. Because of that, `requiresNew` inside a transaction, which would need a second one, is
refused by `wdc-persistence-pglite`; the transactions chapter shows the refusal, and `requiresNew` with no transaction
open.

## Packages

| Package | What it holds |
| --- | --- |
| `model` | Shared by the page and the back end: beans, criteria, repository contracts, the ambient values (`locale`, `day`), the wire codecs and the calls between the page and the worker. |
| `backend` | Opens PGlite, creates the schema and loads the seed. Also holds the repositories, the scenarios (`src/demos`) and the statement recorder. `createLabBackend()` answers the page's calls; the worker (`renderer-solid/src/scripts/lab.worker.ts`) runs it and hands it its own source, for the code panels. |
| `presentation` | The catalog of chapters (the text and inputs of each scenario), plus the places, presenters and scopes. `LabService` sends the calls to the worker. |
| `renderer-solid` | The SolidJS views, and the worker. |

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

The seed is generated with a fixed random seed, so every run starts from the same rows. Every write scenario runs in a transaction that it marks rollback-only, so the data you read is always the seed. The "Restore the seed" button rebuilds the tables anyway.

## Chapters

| Chapter | Shows |
| --- | --- |
| Fields | Every value kind, and values computed by the query. |
| Projections | Fields asked for by the page; the SQL reads only those. |
| Criteria | `CriterionCodec` JSON built by the page and translated in the back end; `anyOf`, and why it does not travel. |
| Paging | `fetchPage`, the orderings, and `RowCap`. |
| Relations | To-one relations (key only or beyond it), loose keys, filtered relations, collections with their own criteria, sets and value lists. |
| Ambient | The language and the reference day, which reach every query. |
| Joins | `JsonJoin` on demand: a join is added only to the statements that read it. |
| Aggregates | `aggregate` with groupings, measures and a having. |
| Writes | Insert, update of only the changed fields, `diffChildren`, many-to-many links, deletes, and typed errors (`DataGuard`). |
| Transactions | Propagations, rollback, rollback-only, a failing participant, `requiresNew`, `afterCommit`. |
| The typed SQL model | `select`/`join`/`groupBy`/`exists`/row values/lateral joins/`insert … returning`. |

## Adding a scenario

1. Write it in `backend/src/demos/<chapter>.ts`, under a `// #region demo-…` marker, and list that region in `source`.
2. Describe it in `presentation/src/catalog.ts`, under the same chapter and scenario id, with its inputs. The input names are the parameter names the scenario reads.
