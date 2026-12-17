# The persistence architecture on a search index

How `wdc-persistence-elastic` answers the repository contracts on a search index, Elasticsearch 9 or Orama in the
browser. The pieces it works with (beans, projections, criteria, repositories) are described in
[the persistence architecture](persistence-architecture.md), and
[the usage guide on a search index](persistence-guide-search.md) builds an application on them. The lab's
[search track](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search) shows the requests.

## A search, step by step

`wdc-persistence-elastic` gives a search engine the same contracts as the database: the same beans, criteria,
projections, cursor and export. A screen does not know which one answers it. What changes is underneath.

**The document is often written from rows.** When the application keeps its data in PostgreSQL, the index is not
the truth: it holds a copy of what a search needs, shaped for it, often with fields of related rows copied in (a book
carries its author's name). The copy is read with a projection and written in bulk, after the transaction commits
(`afterCommit`), so a rolled-back change never reaches the index. An index that is the only store, loaded by another
system or written by the application alone, is written by its mapping, per document or in bulk.

**A mapping says where each field is and how it is searched.** `DocMappingBuilder` declares, for each field of the
bean, its path in the document, its kind, and the subfields that serve each operation: a keyword for equality, a
`words` subfield for `matchingWords`, a `sort` subfield for an order without case or accents. The same mapping
creates the index (`createIndex`) and checks one that exists (`verifyIndexMapping`). A criterion with no field to
answer it is refused, rather than run as a costly scan.

**The criteria become the Query DSL, with the meaning they have in SQL.** `EsCriterionTranslator` turns each criterion
into a filter clause: `eq` a `term`, `in` a `terms`, `isNull` a missing `exists`, `matchingWords` a `match` with every
word required, a request after `not()` a `must_not`. A folded pattern reads the folded subfield when the mapping has
one, and otherwise a `regexp` that lists the accented forms of each letter. The same criteria give the same rows on
PostgreSQL, Elasticsearch and Orama, word search included, because the library fixes the rule for a word (a run of
letters and digits, without accents or case) and declares analyzers that follow it.

**The projection becomes `_source`, and relations come in the same request.** Only the projected fields are read.
A nested list is read from the document itself, or through `inner_hits` when it has its own criteria, order or slice;
a parent or child document comes through `has_parent`/`has_child` with `inner_hits`; a reference to another index is
read in a second request, in batch, for the whole page. A criterion over a nested list is a `nested` query — one
element must match all of it — and an order by a field of its elements is a nested sort over the elements that match
a condition, read by `min`, `max`, `sum` or `avg`, the documents without one placed as SQL places a `NULL` or given a
value: SQL's correlated subquery over a child table.

**The slice keeps the guarantees of SQL.** The order always ends on the id, so equal values never swap between
pages. A fetch asks for one row more than the cap and fails if it comes, rather than being cut. `fetchAfter`
continues after the sort values of the last row (`search_after`), in an opaque cursor that is checked against the
order. `stream` reads in steps of up to 10 000 over a point in time, a view of the index that does not change while
the export runs, and closes it on every exit.

**A filter panel reads the domain of each field.** `distinctValues` answers the values of a field with their
counts, the blank first, or, with a text, those that have it (an autocomplete); `Criteria.without` leaves out the
field's own filter and keeps the server's restrictions (`anyOf`). The engine reads the candidates, and the library
orders them by its own rule, so PostgreSQL, Elasticsearch and Orama give the same list.

**Aggregates answer in typed rows.** Every group is read, with measures (filtered measures, `first` and `last`
included): by `date_histogram` for a period of a date and by `terms` for a field whose groups the caller bounds, nested
key by key with a `missing` beside each, as a query written by hand reads them; by a composite aggregation for any other
key, a map tile included, and for a key past its bound. A field declared in every document (`required`) has no null
group to read, and its sum is a `sum`; with no condition of their own, the aggregations stand at the top of the search,
as written by hand. A range or case key has no source in it, so each of its groups is read apart, with its condition; a
top-N per group (`per`) is cut over every group read, so it is exact, as SQL's `row_number()`. Over the fields of a
nested list the aggregate runs over its elements, and the criteria over that list are said again inside, so only the
elements they select count. A distinct count is exact: over a field the index partitions, a `cardinality` per partition,
each below its precision; otherwise the pairs of a group and a value, read to the end. The limits of the engine, 10 000
hits and 65 536 buckets, are checked before the request is sent.

### Writes

**Writes are per document, without transactions.** `update` writes only the fields that changed; with a versioned
mapping it sends the sequence number of what was read, and a document changed in between is refused with
`ConcurrentUpdateException`. A bulk reports every failed item.

### The executor

**The executor is the only part that knows the engine.** The mapping builds requests in the Elasticsearch format and
hands them to an `EsExecutor`: `elasticExecutor(client)` sends them to an Elasticsearch 9 cluster, and
`oramaExecutor()` of `wdc-persistence-orama` answers them with [Orama](https://github.com/oramasearch/orama), in
memory, in the browser. Orama answers the common part (filters, word search, order, cursor, export, value lists and
writes with versions); the criteria and the order over a nested list, which Orama does not index, the executor reads
from the documents themselves, and the aggregates (the composite, `terms`, `date_histogram`, the filters, the metrics,
the `nested` aggregation, the script of `sumOf`) it computes in memory over the documents that match. It refuses the
rest with `UnsupportedOperationException`: text patterns, ranges over keywords, a nested list read by criteria or a
slice (`inner_hits`), parent-child relations, a map tile, any other script.

## Design decisions

- **Beside a database, the index is a copy.** The database stays the truth; the index holds what a search needs,
  shaped for it, and is written after the commit. The index has no transactions to join. Without a database, the
  mapping writes it directly, with versions to keep two writers apart.
- **A mapping declares the index.** The same `DocMappingBuilder` reads, writes, creates the index and checks one that
  exists, so the index and the code that reads it cannot drift apart unseen.
- **The executor is the only part that knows the engine.** Elasticsearch and Orama take the same requests, and what
  Orama cannot answer the same way is refused by name.
