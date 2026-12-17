# Persistence Lab

A hands-on tour of the WDC persistence libraries. Every page runs a real query on a real PostgreSQL, started inside
your browser tab, and on a search index beside it. It shows the answer, the SQL statements and search requests that
were received, and the code that sent them. Change an input, run it again, and see what changes.

**Live: <https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/>**, published from `master` by
[`.github/workflows/pages.yml`](../../.github/workflows/pages.yml). There is nothing to install and no server behind
it: the first page takes about a second while PostgreSQL starts in the tab.

Or locally:

```bash
pnpm install
pnpm compile      # the libraries and the lab's model, back end and presentation
pnpm start:lab    # http://localhost:3005
```

### Two tracks

The lab shows two kinds of repository, with the same criteria and projections. The sidebar and the overview keep them
apart, and each names the engine that answers it.

| | SQL | Search |
| --- | --- | --- |
| Repositories over | PostgreSQL | a search index |
| Libraries | `wdc-persistence-sql`, with `wdc-persistence-pglite` or `wdc-persistence-node` | `wdc-persistence-elastic`, with `wdc-persistence-orama` in the browser |
| Reads | tables: one statement per projection | indexes written from the rows |
| Chapters | fields to transactions, and the typed SQL model | the index, words and panels, cursor, parents and children, aggregates, writes, a dashboard |

Both stand on `wdc-persistence-domain`. The search track opens with one criteria run on both repositories, which shows
what the two share.

### Two modes

| | In the browser (`pnpm start:lab`, and the live site) | Docker (`pnpm start:lab:docker`) |
| --- | --- | --- |
| SQL | PGlite in the page's worker | PostgreSQL 19 |
| Transactions | `wdc-persistence-pglite` (one session) | `wdc-persistence-node` (a pool) |
| Search | Orama in the worker (`wdc-persistence-orama`) | Elasticsearch 9.5 |
| Back end | the worker | the Vite dev server, on Node |

The scenarios are the same in both. A few answer differently, on purpose. `requiresNew` inside a transaction is
refused on PGlite and commits on a second session on PostgreSQL. The two scenarios of parents and children need
Elasticsearch — Orama refuses a parent-child join — so in the browser their pages say so instead of running them. The
aggregates (the aggregation by month, the dashboard's series and rankings) run on both: Orama computes them in memory.

The Docker mode starts the two servers of [`docker-compose.yml`](docker-compose.yml), waits until they are healthy,
and serves the lab on them. It needs about 2 GB for the containers. On Colima, `colima start --memory 4` is enough,
and Elasticsearch needs `vm.max_map_count` of at least 262144:
`colima ssh -- sudo sysctl -w vm.max_map_count=262144`. `LAB_PG_URL` and `LAB_ES_URL` point it at other servers.
`docker compose -f apps/persistence-lab/docker-compose.yml down` stops them.

## The libraries it shows

| Package | What it does |
| --- | --- |
| [`wdc-persistence-domain`](../../libs/persistence-domain) | The contracts: criteria (with a JSON wire format shared with the Java framework), projections, repositories, pages and the row cap. |
| [`wdc-persistence-sql`](../../libs/persistence-sql) | The repositories on PostgreSQL: a projection becomes one statement that returns each bean as JSON, plus a small typed SQL model for everything else. |
| [`wdc-persistence-pglite`](../../libs/persistence-pglite) | Transactions over PGlite, so those repositories run in a browser. The lab uses it. |
| [`wdc-persistence-node`](../../libs/persistence-node) | The same transactions on Node, over a pool of connections. The Docker mode uses it. |
| [`wdc-persistence-elastic`](../../libs/persistence-elastic) | Repositories over a search index, with the same criteria and projections: the search chapter. |
| [`wdc-persistence-orama`](../../libs/persistence-orama) | The engine behind `wdc-persistence-elastic` in the browser: Orama answers the requests it builds, and refuses by name what Orama cannot do. |

The central idea is the **projection**: a bean whose set fields say what to read or write. The page fills one, the
repository turns it into a single SQL statement that reads only those columns (and the relations asked for), and the
answer comes back as beans of the same shape.

To build an application with these libraries, read [the persistence architecture](../../docs/persistence-architecture.md)
and [the usage guide](../../docs/persistence-guide.md), which goes on [on SQL](../../docs/persistence-guide-sql.md)
and [on a search index](../../docs/persistence-guide-search.md).

## A first tour

Each link opens a scenario and runs it. The SQL track:

1. [Overview](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/overview): the six tables and what each
   one is there to show.
2. [Fetch with a projection](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=projections&ch-run=fetch):
   edit the projection's JSON and watch the statement grow and shrink with it.
3. [Criteria from the wire](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=criteria&ch-run=filter): criteria built in the page, sent as JSON and translated into a
   `WHERE`.
4. [The slice and the total at once](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=paging&ch-run=fetchAndCount): a page and its total in one statement.
5. [A collection with its own criteria](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=relations&ch-run=collection): for each root category, its three most expensive
   active products, read in the same statement as the categories.
6. [Read in a language, on a day](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=ambient&ch-run=read): switch the language or move the reference day, at the
   top of the page, and the translated names and the computed situation follow.
7. [Update what changed](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=writes&ch-run=update): only the fields that changed reach the `UPDATE`, and the
   same update a second time sends nothing.
8. [A failing participant dooms the transaction](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=transactions&ch-run=participantFails): the caller catches the
   error, and the transaction still rolls back.

The search track:

1. [One criteria, two engines](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search&ch-run=same): the same criteria on the
   SQL repository and on the search repository, and the two answers compared.
2. [A filter panel](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search-words&ch-run=facets): the values each field still
   offers, each field without its own filter, and an autocomplete.
3. [Pages by cursor, with the total](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search-paging&ch-run=cursor): `search_after`
   and the total in one search.
4. [The row changes; the document follows](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search-writes&ch-run=sync): the document
   is written again after the SQL transaction commits.

## Reading a page

- **The sidebar** lists the chapters in two tracks, SQL and Search, each headed by the engine that answers it. Below,
  it names the database running in the tab (PGlite and its PostgreSQL version) and has a button to restore the seed.
- **The top bar** holds the ambient values that reach every query: the language and the reference day.
- **A chapter** opens with what it is about, and has one tab per scenario. Each scenario explains what to look at,
  offers its inputs and a **Run** button, and often a "Try:" suggestion.
- **The result** names where it ran (`SQL · PGlite`, or `search · Orama · SQL · PGlite` in the search track), and has
  the answer (or the typed exception the scenario ended with) and the statements the database
  received, in order, with their parameters and row counts, including the transaction's own `BEGIN`, `COMMIT` and
  `ROLLBACK`.
- **The code that ran** shows the regions of the back end's source behind the run: the scenario and the repository
  methods it called.

The address carries the chapter, the scenario, its inputs, the language and the day, so a link reopens the same
experiment, and Back goes to the previous one. Every write scenario runs in a transaction that it marks
rollback-only, so the data stays the seed whatever you run.

## How it runs

Each scenario is written once, against the repository contracts, and runs on `wdc-persistence-sql` over
[PGlite](https://pglite.dev), PostgreSQL compiled to WebAssembly, with transactions from `wdc-persistence-pglite`.
The search scenarios run on `wdc-persistence-elastic` over [Orama](https://orama.com), through
`wdc-persistence-orama`. The index is written from the rows when the database loads.

The page starts a Web Worker that holds the database, the index, the repositories and the scenarios. The page and the worker
exchange JSON text, so the criteria and projections a page builds still cross a boundary as they would on the way to
a server. The front end is built with [wdc-cube](../../libs/cube) and SolidJS.

The production build is a static site: `pnpm --filter wdc-persistence-lab-renderer-solid build` writes it to
`renderer-solid/build`, which any static server can serve (`vite preview` in that package does). Most of it is
PGlite: 9.5 MB of WebAssembly (3.5 MB gzipped) and a 6.3 MB data file. The database lives in memory and is rebuilt
from the seed on every visit. On GitHub Pages, the `Pages` workflow builds it with
`PUBLIC_BASE_PATH=/wdc-cube-typescript/persistence-lab/` and puts it in that folder of the site, next to the
showcase.

PGlite has a single session. Because of that, `requiresNew` inside a transaction, which would need a second one, is
refused by `wdc-persistence-pglite`; the transactions chapter shows the refusal, and `requiresNew` with no transaction
open.

In the Docker mode the same back end runs in the Vite dev server (`vite --mode docker`), which answers the page's
calls at `/lab/<operation>`. `server` opens PostgreSQL through a pool and Elasticsearch through the official client.

## Packages

| Package | What it holds |
| --- | --- |
| `model` | Shared by the page and the back end: beans, criteria, repository contracts, the ambient values (`locale`, `day`), the wire codecs and the calls between the page and the worker. |
| `backend` | Opens PGlite and Orama, creates the schema, loads the seed and writes the index from it. Also holds the repositories (`src/sql`, `src/search`), the scenarios (`src/demos`) and the recorder of statements and requests. `createLabBackend()` answers the page's calls; the worker (`renderer-solid/src/scripts/lab.worker.ts`) runs it and hands it its own source, for the code panels. |
| `server` | The Docker mode: the same back end over PostgreSQL (`wdc-persistence-node`) and Elasticsearch, and the HTTP middleware the Vite dev server mounts. |
| `presentation` | The catalog of chapters (the text and inputs of each scenario), plus the places, presenters and scopes. `LabService` sends the calls to the worker. |
| `renderer-solid` | The SolidJS views, and the worker. In the Docker mode, `HttpPort` sends the calls to the dev server instead. |

## The tables and indexes

The model is not a system. Each table, and each column, is there because it shows a feature of the libraries. The
SQL track reads the tables:

| Table | Shows |
| --- | --- |
| `category` | A tree. The name is translated, and one category has no translation, so the read falls back to English. |
| `tag` | A unique name. It is the far side of a many-to-many link. |
| `product` | One column of every kind the libraries map. A nullable foreign key, and a key with no foreign key at all. Two values (situation, stock) are computed by the query rather than stored. |
| `product_tag` | A composite primary key. It is read as a `Set` of beans and as a list of values. |
| `product_note` | An owned list ordered by position, with a text column per language. |
| `stock_move` | Enough rows to cross the row cap, to sum into a stock and to group by month. |

The search track reads indexes written from those tables:

| Index | Shows |
| --- | --- |
| `products` | One document per product, written from the rows: the category's and the tags' names copied in, both languages side by side, the notes as a nested list. Written when the database loads. |
| `stock` | The goods and their stock moves as parents and children of one index, each move in its product's shard. |
| `ledger` | The stock moves as the facts of a dashboard, and the categories as a catalog in the same index. |
| `stock_summary` | A summary per product, keyed by the document's id alone: a cache, with a validity. |

The last three are written the first time a scenario needs them.

The seed is generated with a fixed random seed, so every run starts from the same rows. Every write scenario runs in a transaction that it marks rollback-only, so the data you read is always the seed. The "Restore the seed" button rebuilds the tables anyway.

## Chapters

The SQL track:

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

The search track. The chapter marked * has scenarios that run on Elasticsearch only (a parent-child join), so in the
browser its pages say so instead of running them:

| Chapter | Shows |
| --- | --- |
| A search index | The index written from the rows; one criteria on SQL and on the index. |
| Words and filter panels | Words, accents and case aside; a filter panel, each field without its own filter, and an autocomplete. |
| Cursor and streams | A cursor with the total; an export over a point in time. |
| Parents and children * | The products by their stock moves and the moves by their product, parents and children of a join. |
| Aggregates in the index | Groups by kind and month, with a measure filtered on its own. |
| Writes and synchronization | The document written again after the commit; optimistic concurrency. |
| A dashboard | The stock moves as facts and the categories as a catalog in one index (a discriminator); a semi-join from the catalog to the facts; a panel with an OR of notes, values labelled by another field and the blank; a series by month and by named conditions with an exact distinct count by partitions; bands, a top-N per group and an approximate top-N; a cache keyed by `_id`. |

## Adding a scenario

1. Write it in `backend/src/demos/<chapter>.ts`, under a `// #region demo-…` marker, and list that region in `source`.
2. Describe it in `presentation/src/catalog.ts`, under the same chapter and scenario id, with its inputs. The input names are the parameter names the scenario reads.
3. A new chapter also needs its `track` in the catalog, `sql` or `search`, and its entry in
   `backend/src/demos/index.ts`. The search chapters take their scenarios from the one list in `demos/search.ts`.
