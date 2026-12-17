# The persistence libraries on a search index

This guide implements, over a search index, a repository of the [shared model](persistence-guide.md): the books are
searched by the words of their titles, a listing pages through them without a total, and a filter panel offers the
values each field still has. It uses `wdc-persistence-elastic`, on [Elasticsearch](https://www.elastic.co/elasticsearch)
9 on a Node server, or on [Orama](https://github.com/oramasearch/orama) in the browser with `wdc-persistence-orama`.
The code is the same; only the executor changes. The
[architecture document](persistence-architecture-search.md#a-search-step-by-step) follows a search through the library, and
the lab's [search track](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search) runs
every feature with the requests it sends.

Here the books are kept in PostgreSQL, as in [the SQL guide](persistence-guide-sql.md), and the index holds a copy
shaped for searching, with the author's name copied into each book. A search repository needs no SQL, though: step 5
shows both ways to fill it.

The code in this guide was run as written, on Elasticsearch 9.5.7 and on Orama. The requests and the answers shown
are what it produced.

## 1. Install

```bash
pnpm add wdc-persistence-domain wdc-persistence-elastic @elastic/elasticsearch   # on a Node server
pnpm add wdc-persistence-domain wdc-persistence-elastic wdc-persistence-orama    # or: in the browser
```

## 2. The document and its contract (model)

The document is a bean like the others. Its contract takes the same `BookCriteria` as `BookRepository`, so a screen
builds one filter and sends it to either repository. It extends `AbstractReadOnlyRepository`: the documents are
written by the mapping (step 5), not by the use cases.

```ts
import {
  AbstractReadOnlyRepository,
  ProjectionValues,
  type DistinctValues,
  type DistinctValuesOptions,
  type DistinctValuesRepository
} from 'wdc-persistence-domain'

const PV = ProjectionValues.INSTANCE

export interface BookDoc {
  id?: number
  title?: string
  isbn?: string
  price?: string
  author?: string // the author's name, copied in
}

export abstract class BookSearch
  extends AbstractReadOnlyRepository<BookDoc, BookCriteria, number>
  implements DistinctValuesRepository<BookCriteria>
{
  newProjection(): BookDoc {
    return { id: PV.i64, title: PV.str, price: PV.bDec, author: PV.str }
  }
  abstract distinctValues(
    field: 'author' | 'title',
    criteria: BookCriteria | null | undefined,
    options: DistinctValuesOptions
  ): Promise<DistinctValues>
  abstract update(newDoc: BookDoc, oldDoc: BookDoc): Promise<boolean>
}
```

## 3. The mapping (back end)

`DocMappingBuilder` says, for each field of the bean, where it is in the document and of what kind. A text field
names its subfields: `words` answers `matchingWords`, and `sort` orders without regard to case or accents.
`setVersioned()` makes every update check that the document did not change since it was read.

```ts
import { DocMappingBuilder, type DocQuery, type EsExecutor } from 'wdc-persistence-elastic'

let search: EsExecutor

const BOOK_DOCS: DocQuery<BookDoc> = new DocMappingBuilder<BookDoc>()
  .setIndex('books')
  .setBeanFactory(() => ({}))
  .setExecutor(() => search)
  .setId('id')
  .setVersioned()
  .addI64('id')
  .addStr('title', 'title', { words: 'title.words', sort: 'title.sort' })
  .addStr('isbn')
  .addDec('price', 'price', { scale: 2 })
  .addStr('author')
  .build()
```

The mapping also declares the index. `BOOK_DOCS.createIndex()` creates it, with the analyzers of the library's word
rule, and `verifyIndexMapping()` lists the differences from an index that exists. The title comes out as:

```json
"title": {
  "type": "keyword",
  "fields": {
    "words": { "type": "text", "analyzer": "wdc_words_index", "search_analyzer": "wdc_words_search" },
    "sort": { "type": "keyword", "normalizer": "wdc_sort" }
  }
}
```

## 4. The repository (back end)

The criteria become a query with `EsCriterionTranslator`, one line per field, as `CriterionTranslator` makes a
`WHERE` [on SQL](persistence-guide-sql.md#3-conditions-and-orderings-back-end). A criterion the index cannot answer is
refused, rather than ignored:

```ts
import { InvalidRequestException, RowCap, type StreamOptions } from 'wdc-persistence-domain'
import { EsCriterionTranslator as T, type DocSort, type EsQuery } from 'wdc-persistence-elastic'

function conditions(c: BookCriteria | null | undefined): EsQuery | null {
  if (c == null) return null
  if (c.authorId().isSet()) throw new InvalidRequestException('the index does not hold the author id')
  return T.and([
    T.translate(BOOK_DOCS.field('id'), c.bookId()),
    T.translate(BOOK_DOCS.field('title'), c.title()),
    T.translate(BOOK_DOCS.field('price'), c.price())
  ])
}

function ordering(c: BookCriteria | null | undefined): DocSort[] {
  switch (c?.orderBy) {
    case 'TITLE':
      return [BOOK_DOCS.field('title').asc()]
    case 'PRICE':
      return [BOOK_DOCS.field('price').asc()]
    default:
      return []
  }
}

class EsBookSearch extends BookSearch {
  count(criteria: BookCriteria) {
    return BOOK_DOCS.fetchCount(conditions(criteria))
  }
  async fetch(criteria: BookCriteria, offset = 0, limit = 0) {
    const rows = await BOOK_DOCS.fetch(this.newProjection(), conditions(criteria), {
      orderBy: ordering(criteria),
      offset,
      limit: RowCap.queryLimit(offset, limit)
    })
    return RowCap.fetched(limit, rows)
  }
  override fetchAfter(criteria: BookCriteria, cursor: string | null, limit: number) {
    return BOOK_DOCS.fetchAfter(this.newProjection(), conditions(criteria), {
      orderBy: ordering(criteria),
      after: cursor,
      limit
    })
  }
  override stream(criteria: BookCriteria, options: StreamOptions) {
    return BOOK_DOCS.stream(this.newProjection(), conditions(criteria), { ...options, orderBy: ordering(criteria) })
  }
  fetchById(id: number) {
    return BOOK_DOCS.fetchById(id, this.newProjection())
  }
  distinctValues(field: 'author' | 'title', criteria: BookCriteria | null | undefined, options: DistinctValuesOptions) {
    return BOOK_DOCS.distinctValues(field, conditions(criteria), options)
  }
  update(newDoc: BookDoc, oldDoc: BookDoc) {
    return BOOK_DOCS.update(newDoc, oldDoc, null, { refresh: 'wait_for' })
  }
}
```

A document that holds a list of objects searched one by one — the stock of a product per store, as a nested list
(`addNestedList`) — is filtered and ordered through `nested(list)`. The condition is on one element (a level of the
store with that status, not a level of the store and another with the status), and the order reads the elements of
the store, summed, a product with none as 0 — what SQL writes as an `EXISTS` and a correlated subquery:

```ts
const levels = PRODUCT_DOCS.nested('levels')
const store = { term: { 'levels.store': c.store } }
const status = T.translate(levels.field('status'), c.status())
const where = status === null ? null : levels.where(T.and([store, status]))
const orderBy = [levels.asc('quantity', { where: store, mode: 'sum', missing: 0 })]
```

Without `missing`, a product with no element of the store is a missing value, last ascending and first descending as
in SQL; `nullsFirst()`/`nullsLast()` change it. The cursor and the stream work with this order as with any other.

## 5. Filling the index (back end)

When the index is the only store, the mapping writes it directly: `insert`, `save` (insert or replace), `update`
(the changed fields, checked against the version), `deleteById`, `deleteWhere`, and `bulk` for many at once. See
[Writes](../libs/persistence-elastic/README.md#writes).

Here the books are kept in SQL, so the index is a copy, filled by reading the rows with a projection, author's name
included, and writing them in one bulk:

```ts
async function indexBooks(ids?: number[]): Promise<number> {
  const criteria = new BookCriteria().withProjection({
    id: PV.i64,
    title: PV.str,
    isbn: PV.str,
    price: PV.bDec,
    author: { name: PV.str }
  })
  if (ids) criteria.bookId().in(ids)
  const rows = await books.fetch(criteria)
  await BOOK_DOCS.bulk(
    rows.map((b) => ({ save: { id: b.id, title: b.title, isbn: b.isbn, price: b.price, author: b.author?.name } })),
    { refresh: 'wait_for' }
  )
  return rows.length
}
```

A change to a row is copied after its transaction commits, with `afterCommit`. A transaction that rolls back writes
nothing to the index:

```ts
await transactions.required(async () => {
  const old = (await books.fetchById(2))!
  await books.update({ ...old, price: '42.00' }, old)
  transactions.afterCommit(() => indexBooks([2]).then(() => undefined))
})
await bookSearch.fetchById(2)
// {"id":2,"title":"Quincas Borba","price":"42.00","author":"Machado de Assis"}
```

The index has no transactions. If the copy fails after the commit, the row and the document differ until the next
copy, so a real application also reindexes on a schedule, or keeps the changes to copy in a table of its own.

## 6. The wiring (back end)

**On a Node server, on Elasticsearch:**

```ts
import { Client } from '@elastic/elasticsearch'
import { elasticExecutor } from 'wdc-persistence-elastic'

search = elasticExecutor(new Client({ node: process.env.ES_URL }))
const bookSearch: BookSearch = new EsBookSearch()
await BOOK_DOCS.createIndex()
await indexBooks()
```

**In the browser, on Orama:**

```ts
import { oramaExecutor } from 'wdc-persistence-orama'

search = oramaExecutor()
```

Orama holds the index in memory and takes the same requests. It refuses, with `UnsupportedOperationException`, what
it cannot do the same way: text patterns (`LIKE`), ranges over keywords, a nested list read by criteria or a slice
(`inner_hits`), parent-child relations, a map tile. The criteria and the order over a nested list it answers, reading
the elements of the documents itself; the aggregates too, computed in memory over the documents that match, exact.
See the [README of `wdc-persistence-orama`](../libs/persistence-orama/README.md).

## 7. The search use cases

**Words.** Each word asked for must start a word of the title, without regard to case or accents:

```ts
const words = new BookCriteria()
words.title().matchingWords('mem pos')
await bookSearch.fetch(words)
// [{"id":3,"title":"Memórias Póstumas","price":"29.00","author":"Machado de Assis"}]
```

```json
{
  "query": { "bool": { "filter": [{ "match": { "title.words": { "query": "mem pos", "operator": "and" } } }] } },
  "size": 1001,
  "sort": [{ "id": { "order": "asc", "missing": 9007199254740991 } }],
  "_source": ["id", "title", "price", "author"],
  "seq_no_primary_term": true
}
```

`size` is 1001: the cap plus one, so a result over the cap fails instead of being cut. The order ends on the id, so
two equal values never swap places between pages.

The same criteria run on the SQL repository and find the same books: the rule of a word is the domain's. See
[Words](persistence-guide-sql.md#7-the-use-cases) in the SQL guide.

**A listing by cursor.** `fetchAfter` returns a step and an opaque cursor for the next one, which the screen hands
back unchanged. No total is counted:

```ts
const byPrice = new BookCriteria().withOrderBy('PRICE')
const first = await bookSearch.fetchAfter(byPrice, null, 2)
// {"items":[{"id":3,…,"price":"29.00"},{"id":4,…,"price":"34.90"}],"next":"eyJ2IjoxLCJzIjoieTh6aHQ5Z3BlIiwibyI6WzM0LjksNF19"}
await bookSearch.fetchAfter(byPrice, first.next, 2)
// {"items":[{"id":1,…,"price":"35.00"},{"id":2,…,"price":"44.50"}],"next":null}
```

The second request goes on after the values of the last book, `"search_after": [34.9, 4]`, and asks for one row more
than the step, to know whether there is a next one. A cursor of another order, or edited by hand, is refused with
`InvalidRequestException`.

**A filter panel.** `distinctValues` gives the values of a field among the books the criteria keeps, with their
counts, the blank first. Each field of a panel leaves out its own filter, with `Criteria.without`, or it would offer
only the value already chosen:

```ts
import { Criteria } from 'wdc-persistence-domain'

const cheap = new BookCriteria()
cheap.price().lt(40)
cheap.title().matchingWords('dom')
await bookSearch.distinctValues('author', cheap, { limit: 20 })
// {"values":[{"value":"Machado de Assis","count":1}],"more":false}
await bookSearch.distinctValues('title', Criteria.without(cheap, 'title'), { limit: 20 })
// {"values":[{"value":"A Hora da Estrela","count":1},{"value":"Dom Casmurro","count":1},
//            {"value":"Memórias Póstumas","count":1}],"more":false}
```

With a `text`, it is an autocomplete: the values that have the text, accents and case aside — the exact one, then
those that start with it, then those that have it elsewhere. It reads the `sort` subfield, which holds the title
folded:

```ts
await bookSearch.distinctValues('title', null, { limit: 5, text: 'OR' })
// "A Hora da Estrela", "Memórias Póstumas", "Quincas Borba"
```

```json
{ "query": { "bool": { "filter": [{ "prefix": { "title.sort": { "value": "or" } } }] } },
  "size": 0,
  "aggs": { "values": { "terms": { "field": "title", "size": 300, "order": { "_key": "asc" } } } } }
```

No title starts with "or", so a second request reads those that have it elsewhere (`wildcard` `*or*`, the first left
out). The values come in the library's order, not the engine's, so a repository on SQL answers the same.

**An export.** `stream` reads in steps over a point in time, a view of the index that does not change while the
export runs, and closes it at the end, on `break` and on an error:

```ts
for await (const doc of bookSearch.stream(new BookCriteria().withOrderBy('TITLE'), { max: 100_000, batch: 2 })) {
  // write the row
}
```

**Two writers.** Each document read carries its version. The update sends it back, and the engine refuses the write
if the document changed in between:

```ts
const a = (await bookSearch.fetchById(3))!
const b = (await bookSearch.fetchById(3))!
await bookSearch.update({ ...a, title: 'Memórias Póstumas de Brás Cubas' }, a)
await bookSearch.update({ ...b, price: '1.00' }, b) // throws ConcurrentUpdateException
```

**What the index does not hold:**

```ts
const byAuthor = new BookCriteria()
byAuthor.authorId().eq(1)
await bookSearch.count(byAuthor) // throws InvalidRequestException: the index does not hold the author id
```

All of the above was run on Elasticsearch 9.5.7 and on Orama, with the same answers and the same requests. The one
difference: under a point in time, Elasticsearch adds its own tie-breaker to the cursor of `stream`.

## Next steps

- **Searching further**: relations between documents (nested lists, parent-child, references and semi-joins),
  distinct values with labels, aggregates and the index mapping, in the
  [README of `wdc-persistence-elastic`](../libs/persistence-elastic/README.md).
- **In the browser**: what Orama answers and what it refuses, in the
  [README of `wdc-persistence-orama`](../libs/persistence-orama/README.md).
- **The lab's search track**:
  [the index](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search),
  [words and filter panels](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search-words),
  [parents and children](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search-relations),
  and [a dashboard](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=dashboard).
- **A complete application**: the lab's [search back end](../apps/persistence-lab/backend/src/search): the
  products' index written from SQL, a join of parents and children, and two kinds of document in one index.
