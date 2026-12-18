# wdc-persistence-orama

An executor of [`wdc-persistence-elastic`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-elastic) over [Orama](https://orama.com), a search engine
that runs in the browser. The mappings, criteria, projections, cursors and writes of a `DocQuery` work as they do over
Elasticsearch, answered from Orama indices held in memory: a page with no server can search the way the application
searches Elasticsearch.

What Orama has no index for is refused with the domain's `UnsupportedOperationException`, which names the feature and
the backend (`orama`). It is never answered some other way.

To build an application step by step, see [the usage guide on a search index](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide-search.md); the
code is the same on Elasticsearch and on Orama.

```ts
import { DocMappingBuilder } from 'wdc-persistence-elastic'
import { oramaExecutor } from 'wdc-persistence-orama'

const executor = oramaExecutor({ maxDocuments: 5000 })
const BOOKS = new DocMappingBuilder<Book>()
  .setIndex('books')
  .setBeanFactory(() => ({}))
  .setExecutor(() => executor)
  .setId('id')
  .addStr('id')
  .addStr('title', 'title', { exact: 'title.keyword', words: 'title.words', sort: 'title.sort' })
  .addI32('year')
  .build()

await BOOKS.createIndex()
await BOOKS.bulk(books.map((b) => ({ insert: b })))
const found = await BOOKS.fetch(null, T.translate(BOOKS.field('title'), criteria.title()), { limit: 20 })
```

## Install

```sh
npm install wdc-persistence-orama wdc-persistence-elastic wdc-persistence-domain
```

`wdc-persistence-elastic` and `wdc-persistence-domain` are peer dependencies: the application installs them once, and
the mappings it declares with the first are the ones this executor reads. `@orama/orama` comes with the package,
pinned to its 3.1 releases (`~3.1.18`): the aggregations read Orama's filter through its index component
(`searchByWhereClause`), which is not part of Orama's documented API, so a new minor version comes in only once the
tests pass on it. It runs in a modern browser and on Node 20.19 or later.

## What Orama answers

- **Conditions:** equality and lists (`term`, `terms`, `ids`); number and date ranges; presence (`exists`, and so
  `isBlank`); `bool` with `filter`, `must`, `should` and `must_not`. Each one becomes Orama's `where`. A keyword is an
  `enum[]`, a date is its epoch milliseconds, read in the field's `format`.
- **Words:** `matchingWords`, with the domain's rule (`Words`) as Orama's tokenizer, so the answers match
  Elasticsearch's and PostgreSQL's. Each word asked is one Orama search over the beginnings of the words. The library
  intersects them itself, because Orama's own search of several words drops documents for a word of one letter.
- **Nested lists:** a `nested` query (`nested(list).where(...)`), also inside a `bool`'s `filter`, `must`, `should`
  and `must_not`: a document matches when one element matches the whole clause — the conditions on one element, not
  across elements, as in Elasticsearch. Orama indexes documents, not the objects of their lists, so the executor reads
  the elements of every document itself, with the clauses meaning what they mean outside a list: equality and lists,
  number and date ranges, presence, `bool`, the folded `prefix` and `*text*` `wildcard`, and the words (`match`,
  with the domain's `Words`). A field of the elements named outside a `nested` matches nothing, as in Elasticsearch.
- **Order:** every key of the `sort`, ordered by Orama with the library's comparator. A keyword is ordered by code
  point, as Elasticsearch orders it; a field with the `wdc_sort` normalizer is ordered case and accents aside. The
  blanks go where the clause puts them, and the id breaks the ties. A field of a nested list
  (`nested(list).asc(name, { where, mode, missing })`) is ordered by the elements that match the nested sort's
  `filter`, read by its `mode` (`min`, `max`, `sum`, `avg`), with its `missing`; its value is in the hit's `sort`, so
  the cursor and the stream read it as any other. The values of each document are read once a search.
- **Slices and cursors:** `from`/`size`, the exact total, and `search_after` (the cursor of `fetchAfter`), found
  among the documents in the order.
- **Aggregates:** what `DocQuery.aggregate` sends — groups by a field, by a period of a date (`Group.day`, `month`,
  `year`), by ranges and by cases; every measure (`count`, `countDistinct`, `sum`, `sumOf`, `avg`, `min`, `max`,
  `first`, `last`, filtered); `per`, `groupsPerKey`, `approximate`; over the elements of a nested list, the criteria
  over the list said again inside. The executor computes the aggregations in memory over the documents that matched,
  in the shape Elasticsearch answers: the composite aggregation with its pages (`after`), `terms` (by count, by key, or
  by a sub-aggregation; `missing`; partitions), `date_histogram` (calendar and fixed intervals, in UTC), `filter`,
  `filters`, `missing`, `nested`, and the metrics `sum`, `avg`, `min`, `max`, `stats`, `value_count`, `cardinality`
  and `top_hits` (sorted, `docvalue_fields`), with the script of `Measure.sumOf` recognised by its source. A filter's
  condition over the documents is Orama's filter, over the elements a test of each element. The documents that
  matched are read from Orama's filter alone, once a request: the same rows for every aggregation it carries and for
  its total. Every answer is exact —
  one index, so `cardinality` counts every value and `approximate` gives the exact top-N — the same as SQL's and
  Elasticsearch's on one shard.
- **The semi-join and distinct values:** the `terms` and `missing` aggregations that `DocQuery.values` and
  `DocQuery.distinctValues` send, with a `terms` below each label, counted over the documents that matched, each
  document once per value, with `sum_other_doc_count` past the size.
- **The text of an autocomplete, and folded patterns:** a `prefix` and a `*text*` `wildcard` over a field with the
  `wdc_sort` normalizer (a `sort` or `fold` subfield), compared with the value folded as the normalizer folds it.
  The folded values of such a field are indexed at its first pattern, then kept by every write: a prefix is found by
  binary search among the values in order, a `*text*` of three letters or more among the values that hold its rarest
  three letters, each value then checked (a shorter text checks every distinct value). So
  `startingWithFolded` and `containingFolded` work on a field with such a subfield; on one without, the `regexp` they
  become is refused, and so is the autocomplete of `distinctValues` on such a field. The distinct values of a nested
  list (`reverse_nested`), those labelled by several fields (`multi_terms`), and those labelled from a document (a
  `top_hits` of the `_source`), are refused too.
- **Streams:** a point in time is an id over the index. Orama keeps no snapshot, so a write to the index during the
  reading refuses the next step with `ConcurrentUpdateException`, rather than answering from a changed index. A
  stream in the order of the index (`order: 'index'`, `_shard_doc`) is refused.
- **Writes:** `insert`, `save`, `update` (the partial document merged as Elasticsearch merges it), the deletes and
  `bulk`, with versions for optimistic concurrency. Every write is seen by the next search, so there is no refresh.
  A document is never removed from Orama: Orama 3.1 loses documents from its index of numbers when removals and
  insertions alternate. So Orama's database only grows: every write inserts a document of its own id, and the one it
  replaces, or the one a delete removes, stays in, left out of every search by that id. Once those are more than 64
  and more than an eighth of the documents, the next search builds the database again from the documents as they
  are; past as many as the documents, the write does. The writes and the building are synchronous, so no search sees
  them half done.
  `createIndex` builds the index from the definition `toIndexMapping()` gives.
- **The size:** Orama holds every index in memory, about 7 MB for a thousand short documents. An index takes up to
  `maxDocuments` (5 000 by default); a write past it is refused.
- **The cost of a nested list:** its elements are not in Orama's index, so a `nested` clause and a nested order read
  every document of the index, in JavaScript. For 5 000 products with 4 stock levels each (Node 24, Apple M4 Max),
  measured over the compiled library: indexed in about 36 ms and 10 MB of heap; the products of a unit with a status,
  ordered by the unit's stock summed (`missing: 0`) and its minimum, a first step of 50 in about 4 ms (the count alone
  1.5 ms); a step of 50 past the first 2 500, with no filter, in about 8 ms; the whole order as a stream in steps of
  1 000, in 50 ms. `nested.test.ts` checks the same with loose bounds.
- **The cost of an aggregate:** the documents that match are read once from Orama's filter, then grouped in
  JavaScript. Measured over the compiled library (Node 24, Apple M4 Max, `--expose-gc`), with 5 000 products with 4
  stock levels each and 20 000 lean sales — a day, a unit, a status, a total, 2 or 3 items and 1 or 2 payments in
  nested lists — in one executor (`maxDocuments: 20000`): the products indexed in about 50 ms and 16 MB of heap, the
  sales in 220 ms and 60 MB. Then, each the median of five readings after the first (the first is 10–25% slower):

  | Aggregate                                                                  | Time   |
  | -------------------------------------------------------------------------- | ------ |
  | the sales paid by day, 90 days, count and total (composite or histogram)   | 32 ms  |
  | the payments by method, over the nested list                               | 17 ms  |
  | the sales by unit and status (`groupsPerKey`)                              | 9 ms   |
  | the 10 products most sold in each of 20 categories, over the items (`per`) | 53 ms  |
  | the same, `approximate` (one `terms` per key; the same answer here)        | 31 ms  |
  | the products by category, by brand (facets)                                | 1–2 ms |
  | the products in three price bands (`Group.ranges`)                         | 7 ms   |
  | the stock of a unit by status, over the levels                             | 7 ms   |

  Those were measured before the aggregations read Orama's filter alone (below). The first readings of the test's
  seven — by day as a composite and as a histogram, by payment method, the top 10 per category exact and approximate,
  the four facets together, the distinct units of the sales paid — went from 36, 34, 22, 67, 42, 22 and 15 ms to 27,
  22, 19, 58, 32, 16 and 6 ms; the heap of the indices grew by 1–3 MB (the map of the documents by their
  Orama id). With no condition, the executor takes every document without asking Orama. `aggregate.test.ts` checks
  the same answers with loose bounds.

- **The cost of an aggregate under a condition:** Orama's search finds the documents in two steps, its filter (the
  `where`) and then a hit for each one, in order, with its document. An aggregate used to run it twice: for the slice
  and the total, then with no limit for every document the aggregations read, a hit built for each and its `_id` read
  back. It now runs the filter alone (the index's `searchByWhereClause`), each Orama document found taken to the
  document it holds (one written again or deleted is no longer one), and those documents are the rows: shared by every
  aggregation of the request and by the total, with no search when no hit is asked (`size: 0`, as an aggregate and a
  count send). They are put in the order of the index only for a `top_hits`, whose ties keep it. A `terms` with
  nothing below it counts its groups in one pass, keeping no rows. Measured over the compiled library (Node 24, Apple
  M4 Max, `--expose-gc`, a shared machine) with 5 000 products — a name, a SKU, an EAN and a category's name, each
  with a folded subfield; 4 stock levels in a nested list — after 200 overwrites, so Orama holds documents no longer
  there. Each the median of 21 readings after 5, in two runs; the heap is what one request allocates:

  | Request (`size: 0`)                                                | Before | Now    | Heap before | Heap now |
  | ------------------------------------------------------------------ | ------ | ------ | ----------- | -------- |
  | the count under a folded `*gato*` (1 374 products)                 | 0.6 ms | 0.3 ms | 1.8 MB      | 0.8 MB   |
  | a `terms` (20 categories) under it                                 | 6.8 ms | 0.2 ms | 7.7 MB      | 0.5 MB   |
  | three `terms` (categories, brands, statuses) under it, one request | 6.8 ms | 0.3 ms | 9.0 MB      | 0.5 MB   |
  | a `terms` under `*racao*` over the four texts (1 788)              | 8.7 ms | 0.4 ms | 9.9 MB      | 0.8 MB   |
  | a `terms` under a nested condition (unit 2 low, 1 618)             | 8.6 ms | 1.1 ms | 18 MB       | 10 MB    |
  | the count under that nested condition                              | 1.4 ms | 1.0 ms | 11 MB       | 10 MB    |
  | a `terms` with no query (5 000)                                    | 0.6 ms | 0.1 ms | 3.8 MB      | 0.1 MB   |
  | a `terms` by a sum, a `filter`, a `top_hits`, a `nested`, nested   | 16 ms  | 2.7 ms | 31 MB       | 13.5 MB  |

  The answers are the same, compared whole. Under a nested condition the rest is the condition itself: its elements
  are read from every document, for the count as for the aggregate. `matched.test.ts` checks the aggregations under a
  condition against an index holding only the documents it matches, while documents are written again and deleted.

- **The cost of a folded pattern and of a write:** measured over the compiled library (Node 24, Apple M4 Max,
  `--expose-gc`, a shared machine), with 5 000 products of four folded search texts each (a name, a SKU, an EAN, a
  category; about 1 500 match `gato`), 4 stock levels in a nested list, one executor. A word looked for is a `*word*`
  over each of the four texts, joined by `or`; the list is ordered by name, 50 a page. Each the median of three runs;
  before is the executor that folded every value at each search and built the database again after an overwrite:

  | Reading                                                                       | Before   | Now    |
  | ----------------------------------------------------------------------------- | -------- | ------ |
  | the first folded search (now it indexes the four texts)                       | 14 ms    | 37 ms  |
  | a folded search, one word (`gato`; `premium`; two letters, `ao`)              | 11–12 ms | 2–9 ms |
  | a folded prefix (`startingWithFolded`) on the name                            | 4 ms     | 0.6 ms |
  | three folded searches in a row, as a list and its panel: the page, two counts | 17 ms    | 4 ms   |
  | the first reading after one overwrite (a term, ordered)                       | 115 ms   | 2 ms   |
  | the first three (list and panel) after one overwrite                          | 130 ms   | 7 ms   |
  | the first reading after 100 overwrites                                        | 108 ms   | 2 ms   |
  | 100 times an overwrite and a reading                                          | 11.1 s   | 0.16 s |
  | the heap of the index, after 200 overwrites and the folded searches           | 39 MB    | 51 MB  |

  The rest of a folded search is the order of what matched: two letters match most products. The heap grows by the
  folded values of the four texts (about 3 MB for 5 000 names) and by what the overwrites leave in Orama; the database
  is built again once those pass an eighth of the documents (here about 110 ms, one search in 600 overwrites).
  `folded.test.ts` and `writes.test.ts` check the answers through the writes.

## What it refuses

| Asked                                                        | Refused as                                   |
| ------------------------------------------------------------ | -------------------------------------------- |
| a pattern: `like`, `ilike`, `containing`, `startingWith`     | `wildcard on the keyword field …`            |
| a range over a text (`name >= 'J'`)                          | `range over the keyword field …`             |
| a nested list read by criteria, an order or a slice          | `inner_hits (…)`                             |
| a nested list inside a nested list                           | `the nested list … inside the nested list …` |
| inside a `nested`: `ids`, `regexp`, a join, another `nested` | `ids inside the nested list …`               |
| a nested sort with `max_children` or a `nested` of its own   | `a nested sort with max_children`            |
| the relations of a parent-child join                         | `a parent-child join`, at `createIndex`      |
| a group by map tile (`Group.tile`): Orama keeps no point     | `a composite source geotile_grid`            |
| a script other than `sumOf`'s (Painless)                     | `a script in the sum aggregation`            |
| a `date_histogram` in a zone other than UTC, an offset       | `a date_histogram in the time zone …`        |
| `reverse_nested`, `multi_terms`, a `top_hits` of `_source`   | `the reverse_nested aggregation`             |
| a number or date field with many values                      | `a number field with many values`            |

## Tests

`pnpm test` runs the catalog, writes and stock suites of `wdc-persistence-conformance`, the checks the SQL and
Elasticsearch repositories pass. The 7 checks of the writes suite all pass, versioned, and the 8 of the stock suite (a
condition on one level of a unit, the order by its stock, the cursor and the stream, and the aggregates over the
levels). Of the catalog's 45 checks, 37 give the same answers here, its aggregates among them, and 8 are refused with
the feature they need: patterns and ranges over text. Four of those use a pattern only on the way to what they check
(an OR across fields, `anyOf`, `fetchAndCount`, a case by `startingWith`). `orama.test.ts` checks the same without the
pattern, together with the words, the order of every kind, cursors, dates, the semi-join, a stream, the writes and the
refusals, over a synthetic index of books; `nested.test.ts` the criteria and the order over a nested list, against the
same computation in JavaScript, over products with their stock per unit, and their cost over 5 000 of them;
`matched.test.ts` the aggregations under a condition against an index of only the documents it matches, through
writes; `aggregate.test.ts` the scenarios of the Elasticsearch aggregate tests over the same seeds (periods, several
keys over pages, exact distinct counts, `terms` against the composite, partitions, the elements of a nested list,
cases, `first` and `last`, `approximate`, `sumOf`), against the same computation in JavaScript, and the cost of a pet
shop's aggregates; `folded.test.ts` the folded prefixes and `*text*` against the same test over every document, while
documents are written, written again and deleted; `writes.test.ts` overwrites, deletes and inserts alternating with
searches against the documents held in JavaScript, when the database is built again, and the Orama bug that keeps the
executor from removing documents.

## Changelog

### Unreleased

Fixed: a document written again now moves to the end of the order of the index everywhere. It used to keep its first
place among the documents read with no condition (the rows of an aggregate, so a `top_hits` with no query) and in the
database built again, while a search found it at the end.

`@orama/orama` is pinned to `~3.1.18` (it was `^3.1.18`): the aggregations read Orama's filter through its index
component, outside Orama's documented API.

Faster: an aggregate with a query no longer searches Orama again with no limit for the documents the aggregations
read. They come from Orama's filter alone, once a request, shared by every aggregation and by the total; a request
with no hit asked (`size: 0`: an aggregate, a count) runs no search at all, and a `terms` with nothing below it counts
its groups in one pass. A `terms` under a folded search of 1 400 of 5 000 products: from about 7 ms to 0.2 ms, and
from 8 MB allocated to 0.5 MB. The same answers.

Faster: the folded patterns (`startingWithFolded`, `containingFolded`) read an index of the folded values of the field
— the values in order for a prefix, the values of each three letters for a `*text*` — built at the first pattern on
the field and kept by every write, instead of folding every document's value at each search. The same answers.

Faster: an overwrite or a delete no longer builds Orama's database again at the next search. The database only grows;
what a write replaces or deletes is left out of every search, and the database is built again only once those pass
an eighth of the documents (at least 64). A document written again moves to the end of the order of the index, as in
Elasticsearch.

Faster: keywords are compared by code point over their UTF-16 units, not their iterators; the same order.

Added: the aggregates. The aggregations `DocQuery.aggregate` sends — composite, `terms`, `date_histogram`, `filter`,
`filters`, `missing`, `nested`, the metrics and the script of `sumOf` — computed in memory over the documents that
matched, exact. Refused by name: a map tile, any other script, a time zone other than UTC, `reverse_nested`,
`multi_terms`, a `top_hits` of the `_source`.

Added: the criteria over a nested list (`nested`), an element matching the whole clause, also inside a `bool`; and the
order by a field of a nested list, of the elements that match its `filter`, by `min`, `max`, `sum` or `avg`, with its
`missing`, through the cursor and the stream. The elements read by criteria or a slice (`inner_hits`) are still
refused, by name.

Added: the folded patterns (`startingWithFolded`, `containingFolded`) on a field with a folded subfield, and the
requests marked `not()` and `either()`, through the `bool` they become.

Added: one `terms` below a `terms` or a `missing`, for `distinctValues` with a `label`.

Breaking: `wdc-persistence-domain` and `wdc-persistence-elastic` are peer dependencies, not dependencies: the
application installs them, and this executor reads the mappings of that one copy.

## License

MIT
