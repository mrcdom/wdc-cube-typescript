# wdc-persistence-elastic

Repositories of the WDC persistence framework over [Elasticsearch](https://www.elastic.co/elasticsearch) 9. The
typed criteria and projections of [`wdc-persistence-domain`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-domain) become one search, and the hits
are read back as beans. The limits of the engine are checked before a search is sent, and its errors become the
domain's exceptions.

The repositories have the same contract as those of [`wdc-persistence-sql`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-sql), and answer alike: the
catalog conformance suite (the reading of products: operators, word search, ordering, slices, cursors) runs over both
and gets the same answers.

- **`DocMappingBuilder`** declares how one kind of document is searched and read: its index, a discriminator when an
  index holds several kinds, the field that holds its id, and its fields. Each field says where it is in `_source`
  and which field each operation reads: `exact` for equality, lists, ranges and patterns; `words` for the word search;
  `sort` for the order.
- **`DocQuery`**, built by it, runs the searches: `fetch`, `fetchOne`, `fetchAndCount`, `fetchCount`, `fetchById`, and
  `fetchAfter` (the cursor, over `search_after`), with `fetchAfterAndCount` for a step and the total in one search, and `stream` (an export, over a point in time). Its `toIndexMapping()` gives the index the fields declare.
- **`EsCriterionTranslator`** translates the criteria into the Query DSL, with the meaning they have in SQL.
- **`elasticExecutor`** runs the searches on the official client, `@elastic/elasticsearch`, and translates its errors.
  The executor is an interface of one method, so a test, a log or another engine can stand in for it.

- **Relations:** a nested list (`addNestedList`), the children and the parent of a parent-child join (`addChildList`,
  `addParent`, with `setJoin`), and a reference to a document of another index (`addReference`). A projection reads
  them as `wdc-persistence-sql` reads its relations; criteria reach into them through scopes (`nested`, `children`,
  `parent`); `values` reads the values of another index for a semi-join.

- **Aggregates:** `aggregate` groups and measures over the mapped fields with the meaning they have in SQL: one row
  per group (an absent key is a group of its own), exact top-N and exact distinct counts (see
  [Aggregates](#aggregates)).

- **Writes:** `insert`, `save`, `update` (only the fields that changed), `deleteById`, `deleteWhere` and `bulk`, one
  document at a time, with optimistic concurrency when the mapping asks for it (`setVersioned`); `createIndex` and
  `verifyIndexMapping` for the index the fields declare (see [Writes](#writes)).

The executor is the only part that talks to the engine. [`wdc-persistence-orama`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-orama) is another
executor, which answers the same `DocQuery` from Orama in the browser and refuses by name what Orama cannot do.

For how the persistence packages fit together, see [the persistence architecture](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture.md), and
for how a search goes through this library, [its part on a search index](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture-search.md); to
build an application step by step, [the usage guide on a search index](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide-search.md).

## Install

```sh
npm install wdc-persistence-elastic wdc-persistence-domain @elastic/elasticsearch
```

`wdc-persistence-domain` is a peer dependency: the application installs it once, and every persistence library uses
that copy. `@elastic/elasticsearch` (8.19 or later) is an optional peer, needed by `elasticExecutor`; an executor of
another engine, such as [`wdc-persistence-orama`](https://github.com/mrcdom/wdc-cube-typescript/tree/master/libs/persistence-orama), does without it. Node 20.19 or later.

## Usage

```ts
import { Client } from '@elastic/elasticsearch'
import { AbstractReadOnlyRepository, RowCap } from 'wdc-persistence-domain'
import { DocMappingBuilder, EsCriterionTranslator as T, elasticExecutor } from 'wdc-persistence-elastic'

const executor = elasticExecutor(new Client({ node: 'http://localhost:9200' }), {
  resolveIndex: (key) => `${key}-v3`, // the alias or index of each logical key
  requestCache: true,
  onSearch: (request) => console.debug(JSON.stringify(request)) // each search as it is sent
})

interface News {
  id?: string
  title?: string
  date?: string
  views?: number
}

// prettier-ignore
const NEWS = new DocMappingBuilder<News>()
    .setIndex('news')
    .setBeanFactory(() => ({}))
    .setExecutor(() => executor)
    .setId('id')
    .addStr ('id')
    .addStr ('title', 'title', { exact: 'title.keyword', words: 'title.words', sort: 'title.sort' })
    .addDate('date',  'date',  { format: 'yyyy-MM-dd HH:mm:ss' })
    .addI32 ('views', 'stats.views')
    .build()

class NewsRepository extends AbstractReadOnlyRepository<News, NewsCriteria, string> {
  async fetch(criteria: NewsCriteria, offset = 0, limit = 0) {
    const rows = await NEWS.fetch(criteria.projection ?? this.newProjection(), where(criteria), {
      orderBy: [NEWS.field('date').desc()],
      offset,
      limit: RowCap.queryLimit(offset, limit)
    })
    return RowCap.fetched(limit, rows)
  }
  // count, fetchAndCount, fetchAfter, fetchById and newProjection alike
}

function where(c: NewsCriteria) {
  return T.and([
    T.translate(NEWS.field('title'), c.title()),
    T.translate(NEWS.field('date'), c.date()),
    T.anyOf(c.anyOf(), where)
  ])
}
```

A fetch of the repository sends one search:

```json
{
  "index": "news-v3",
  "query": { "bool": { "filter": [{ "match": { "title.words": { "query": "farmacia sao", "operator": "and" } } }] } },
  "size": 20,
  "sort": [
    { "date": { "order": "desc", "missing": 253402300799999 } },
    { "id": { "order": "asc", "missing": "_last" } }
  ],
  "_source": ["id", "title", "date", "stats.views"],
  "request_cache": true
}
```

## The criteria

Every clause is a filter: no score, so the shards can cache it. The criteria mean what they mean in SQL:

| Criterion                                       | Query DSL                                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `eq(v)`, `in([...])`                            | `term`, `terms` on the exact field                                                                 |
| `eq(null)`, `isNull()`                          | the field is blank: absent, or also `''` when the field's `blank` is `'absentOrEmpty'`             |
| `ne(v)`                                         | present and not `v`: a blank document is left out, as SQL leaves out `NULL`                        |
| `in([..., null])`                               | the values or blank; `in([])` matches no document                                                  |
| `gt`, `ge`, `lt`, `le`, `between`               | `range`, with the field's date `format`                                                            |
| `like`, `ilike` (`containing`, `startingWith`…) | `wildcard` on the exact field; `ilike` sets `case_insensitive`. Accents are kept, as in PostgreSQL |
| `matchingWords(text)`                           | `match` with `operator: and` on the `words` subfield. A field without one refuses it               |
| `flike` (`containingFolded`…)                   | see below                                                                                          |
| `or()` on a field, `either()`, `anyOf`          | `bool.should`                                                                                      |
| `not()` before a request                        | `bool.must_not`: a document without the field matches no clause, and passes                       |

A field whose requests mix the three sets is one `bool`: the required ones in `filter`, the alternatives in `should`
with `minimum_should_match: 1`, the excluded ones in `must_not`.

A folded pattern (`flike`) compares accents and case aside on both sides. On a field with a folded subfield (`fold`, or
a `sort` with the `wdc_sort` normalizer) it is the pattern folded against that subfield: a `prefix` when it only
anchors at the start, a `wildcard` otherwise. Without one, it is a `regexp` over the keyword where each letter is the
class of every form that folds into it (`[aàáâãä…AÀÁÂÃÄ…]`), anchored as the pattern is; a letter that folds into two
(`ß`, `æ`) is matched only through the subfield. Past `index.max_regex_length` (1000), it is the forms of the typed text
(as typed, upper case, lower case, folded, folded in upper case), each a case-insensitive `wildcard`, one of them: an
approximation, which a folded subfield avoids.

`null` is "no condition": a criterion that is not set adds nothing, and `T.and` of nothing is every document.

## Words

`matchingWords('farm sao')` finds "Farmácia São Paulo": each word asked starts some word of the field, accents and case
aside. A word is a longest run of letters and digits. The domain's `Words` rule cuts and folds the text, and the index
does the same:

- `toIndexMapping()` gives the `words` subfield an analyzer (`wdc_words_index`) that cuts on anything that is not a
  letter or a digit, folds case and accents, and indexes every beginning of each word (`edge_ngram`, 1 to 20 letters);
- the search analyzer (`wdc_words_search`) cuts and folds the same way, without the beginnings.

So "S.A." is the words "s" and "a", and "d'Ávila" is "d" and "avila", in PostgreSQL (`wordsDdl` of
`wdc-persistence-sql`) and here alike. A field with no `words` subfield refuses the word search, rather than fall back
to a `regexp` that reads the whole dictionary of the field.

## The order

Every order ends with the id, so the slices of an order never overlap: Elasticsearch 9 does not sort by `_id`, so the
id must be a field of the document (`setId`). The missing values go where PostgreSQL puts them: last ascending, first
descending; `nullsFirst()` and `nullsLast()` change it. For numbers and dates the place is given as a value inside the
kind's range, because the default puts `Long.MAX_VALUE` in the hit's `sort`, which JavaScript cannot hold and a date
field refuses back in `search_after`.

A keyword orders by code point (`"Agua" < "beta" < "Água"`), as SQL's C collation. A `sort` subfield with the
`wdc_sort` normalizer of `toIndexMapping()` orders case and accents aside.

### By a field of a nested list

`nested(list).asc(name, options)` and `.desc(name, options)` order the documents by a field of the elements of a
nested list — SQL's order by a correlated subquery over the child table:

- `where`: only the elements that match it are read (the nested sort's `filter`); without it, every element;
- `mode`: how several elements are read — `min`, `max`, `sum` or `avg` (the last two of a number). By default `min`
  ascending and `max` descending, as Elasticsearch does: the best element in the order asked;
- `missing`: the value of a document with no element that matches (SQL's `COALESCE`), of the field's kind (a date as
  its epoch milliseconds). Without it, such a document is a missing value, placed as any other: last ascending, first
  descending, or as `nullsFirst()` and `nullsLast()` say.

The id still breaks the ties, and the cursor (`fetchAfter`, `stream`) reads the nested sort's value from the hit's
`sort`, as any other.

```ts
// the products of a unit, the lowest stock first: its levels summed, a product with no level there as 0
const unit = { term: { 'levels.unitId': 3 } }
const levels = PRODUCTS.nested('levels')
await PRODUCTS.fetchAfter(prj, levels.where(T.and([unit, { term: { 'levels.status': 'LOW' } }])), {
  orderBy: [levels.asc('quantity', { where: unit, mode: 'sum', missing: 0 }), levels.desc('minimum', { where: unit })],
  after,
  limit: 50
})
```

```json
"sort": [
  { "levels.quantity": { "order": "asc", "mode": "sum", "nested": { "path": "levels", "filter": { "term": { "levels.unitId": 3 } } }, "missing": 0 } },
  { "levels.minimum": { "order": "desc", "mode": "max", "nested": { "path": "levels", "filter": { "term": { "levels.unitId": 3 } } }, "missing": 2147483647 } },
  { "id": { "order": "asc", "missing": "_last" } }
]
```

A `sum` or an `avg` of a field that is not a number, an unknown mode, and a `missing` of another kind than the
field's are refused with `InvalidRequestException` before the search is sent. `field(name).asc()` of the scope stays
the order of the elements inside the list (a relation's `order`, read by `inner_hits`), not of the documents.

## Slices and the cursor

- `fetch` without a limit asks one document past `RowCap.MAX_ROWS` (1000), so more than that is refused, not cut.
- A slice that ends past the index's `max_result_window` (10 000 by default, `setMaxResultWindow`) is refused before it
  is sent, with `InvalidRequestException`: such a reading pages with the cursor.
- `fetchAfter` sends `search_after` with the sort values of the last hit, and returns them as the next cursor, with a
  signature of the index and the order. A cursor of another order or index, or edited, is refused.
- A step takes 1 to `RowCap.MAX_ROWS` (1000) documents; with `largeStep: true`, for a step that does not reach a client a
  row at a time (an export that resumes from a cursor), up to `RowCap.MAX_BATCH` (10 000) and the index's window, in one
  search, with the same documents and cursor as the smaller steps. A step asks one document past its limit to know
  whether more follow; a step of the whole window has no room for it, so a full one answers a `next`, which may lead to
  an empty step.
- `stream(prj, where, { max | first, batch, orderBy, keepAlive })` is the reading of an export: `search_after` over a
  point in time, so every step reads the index as it was when the reading began — a document written or deleted
  meanwhile does not repeat or lose another. A step takes up to `RowCap.MAX_BATCH` (10 000) documents, and up to the
  index's window. With `max`, the exact total comes with the first step, from the same point, and more than `max` is
  refused before any document; with `first`, only the first documents of the order. The point is closed when the
  reading ends — also when the caller leaves the loop early, or a step fails. A repository overrides the domain's
  `stream` with it.
- `stream(prj, where, { order: 'index', max | first, batch })` reads in the order of the index: `_shard_doc`, the
  tie-break of a point in time, which needs no field of the document — the reading of a `scroll` by `_doc`, for every
  document that matches or the first N in any order. It also reads a mapping whose id is only the `_id` (the bean takes
  it from the hit), takes no `orderBy`, and a projection of the `_id` alone reads no `_source`.
- The point in time needs `openPointInTime` and `closePointInTime` of the executor; `elasticExecutor` has them when
  the client does (the official one does). A search over a point names no index and is not cached by the shards.
- `fetchAndCount` asks the exact total along (`track_total_hits: true`), in the same search; `fetchAfterAndCount` does
  the same for a step of the cursor — a table paged by cursor that shows its total sends one search a page.

## Relations

The relations follow the API of `wdc-persistence-sql`: a `ProjectionList(bean, criteria)` with `withLimit` and
`withOffset` asks a collection with criteria and a slice of its own; `PV.filtered(bean, criteria)` asks a related
document that must match. A `RelationTarget` gives the `conditions` and the `order` that a relation's criteria
become, over a scope that knows the paths of its fields.

```ts
// prettier-ignore
const ROOM = new DocElementBuilder<Room>()
    .setBeanFactory(() => ({}))
    .addStr('code')
    .addI32('seats')
    .build()

// prettier-ignore
const SCHOOLS = new DocMappingBuilder<School>()
    .setIndex('schools')
    .setJoin('kind', 'school')                    // parents and children share the index
    .setBeanFactory(() => ({}))
    .setExecutor(() => executor)
    .setId('id')
    .addStr       ('id')
    .addStr       ('name')
    .addNestedList('rooms',    { QUERY: ROOM, conditions: roomConditions, order: roomOrder })
    .addChildList ('teachers', { get QUERY() { return TEACHERS }, conditions: teacherConditions })
    .build()

// prettier-ignore
const TEACHERS = new DocMappingBuilder<Teacher>()
    .setIndex('schools')
    .setJoin('kind', 'teacher')
    // ...
    .addParent   ('school',  () => SCHOOLS)
    .addReference('subject', () => SUBJECTS, 'subject_code')
    .build()
```

| Relation                                  | Read                                                                                                                                | Searched by                                                                    |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| nested list, asked whole                  | from `_source`, in the order the document holds it                                                                                  | `SCHOOLS.nested('rooms').where(...)`: `nested`, one element matching all of it |
| nested list with criteria, order or slice | `inner_hits`, in the same search                                                                                                    | the same                                                                       |
| children of a join                        | `has_child` with `inner_hits`, in the same search; ordered by the child order, then the child id                                    | `SCHOOLS.children('teachers').where(q, { min, max })`: `has_child`             |
| parent of a join                          | `has_parent` with `inner_hits`, in the same search; filtered (`PV.filtered`), it also keeps only the documents whose parent matches | `TEACHERS.parent('school').where(...)`: `has_parent`                           |
| reference to another index                | one more search for the whole page, by `terms` on the target's id; none when only the id is asked                                   | —                                                                              |

- **The order by a nested list.** `SCHOOLS.nested('rooms').asc('seats', { where, mode, missing })` orders the
  documents by the rooms that match `where`, a nested sort (see [the order](#by-a-field-of-a-nested-list)).
- **The window of inner hits.** A collection read by `inner_hits` is limited by the index's
  `max_inner_result_window` (100 by default, `setMaxInnerResultWindow`). A slice past it is refused with
  `InvalidRequestException`; a collection without a limit that holds more than the window is refused with
  `ResultTooLargeException`. It is never cut, and no second trip is made: a collection that large is read by a query
  of its own, over the cursor.
- **The other side of a join carries its kind.** The query sent inside `has_child` and `has_parent` always holds the
  term of the other side's kind. Without it, `has_parent` with `match_all` would match the parent's nested objects
  too, and return them as inner hits.
- **Relations of a relation are refused**: a projection reads one level of relations.
- **References take no criteria.** A reference that must restrict the page is a semi-join.

### Semi-joins

`values(name, where, { max, memo })` reads the distinct values of a field of the documents that match, with a terms
aggregation, and `EsCriterionTranslator.inValues(field, values)` turns them into a criterion of another index; an
empty list becomes `match_none`. More than `max` values (1 to 65 535) is refused with `ResultTooLargeException`,
never cut. A `memo` (a `Map`) passed along reads the same request once.

```ts
const memo: DocValuesMemo = new Map()
const codes = await SUBJECTS.values('code', words, { max: 500, memo })
const found = await TEACHERS.fetch(prj, T.inValues(TEACHERS.field('subjectCode'), codes), options)
```

### The index mapping

`toIndexMapping()` of the parent of a join holds the fields of its children and the `join` field with its relations;
a child's gives its parent's. A nested list maps to `{ "type": "nested" }` with the fields of its element.

## Distinct values

`distinctValues(name, where, options)` is the domain's `distinctValues`: the values of a field over the documents that
match, with their counts, the blank first — what a filter panel offers. One search: a `terms` by key, of up to 300
candidates or one more than the limit, and a `missing` for the blank; the values are then put in the domain's order
(`DistinctValuesRule`), the same on SQL and Orama, not the bytes of the `terms`. A text field declared
`blank: 'absentOrEmpty'` counts its `''` as blank. The limit goes up to `DistinctValuesRule.MAX_LIMIT` (10 000), above
the 1000 rows of a page, so a whole domain (the cities of a country) comes in one call, with `more` when there are more.

With a `text`, an autocomplete: the values that start with it, and, if they do not fill the list, those that have it
elsewhere (the first left out) — two searches, since in a `terms` by bytes the first could fall beyond the candidates.
The text is compared as `FLIKE` compares it: on a keyword subfield that holds the value folded (a `sort` subfield, or
a `fold` one when the order should read the value as it is), a `prefix` and a `wildcard` `*text*`; on a keyword with
no such subfield (an index loaded by someone else, with no normalizer), a `regexp` with every form of each letter, and
past `index.max_regex_length` the forms of the text, case-insensitive. The subfield is the cheaper way. A value found by
both searches, in a list that holds two values with the text, comes once, its counts summed.

```ts
.addStr('city', 'city', { fold: 'city.fold' })   // a subfield with the wdc_sort normalizer, for distinctValues

await CITIES.distinctValues('city', conditions(Criteria.without(criteria, 'city')), { limit: 5, text: 'sao' })
// { values: [{ value: 'São Paulo', count: 12 }, { value: 'São Carlos', count: 3 }, …], more: true }
```

A text on a field that is not a text, without a label, is refused with `InvalidRequestException`, and so is a JSON or
date-time field.

With `label`, another text field labels each value — a code and its name. The search is then a `terms` by the label,
in its order, with the values of each label below it (up to 10), and a `missing` on the label for the values without
one; a `text` is looked for in the label, so the value may be a number or a code. With several fields, a
`multi_terms` of them, their texts joined by `labelSeparator` (`' - '` by default) — a part a document lacks is left
out, and a document with none has no label; a text is looked for in the first.

```ts
await CITIES.distinctValues('code', null, { limit: 5, label: 'name', text: 'sao' })
// { values: [{ value: '3550308', label: 'São Paulo - SP', count: 12 }, …], more: true }

await CITIES.distinctValues('code', null, { limit: 5, label: ['city', 'state'], labelSeparator: '/' })
// { values: [{ value: 3550308, label: 'São Paulo/SP', labelParts: ['São Paulo', 'SP'], count: 12 }, …], … }
```

With several fields, each value also brings `labelParts`: the parts in the order of the label's fields, `null` where
the document lacks one (`['Centro', null, 'SP']` beside `'Centro - SP'`), to build the name another way or read a part
apart. A value without a label, and the blank, have every part `null`.

With `labelFrom: 'document'`, the label is read from the `_source` of one document that holds the value — a `top_hits`
of one under the value's bucket, among the documents that have a label — so each value comes once, with that
document's label. It is for a label that varies by document when one is enough, and for a list of objects that is not
nested: there a `terms` of the label would pair the code of one element with the name of another of the same document,
and from the document the label is the one of the element that holds the value. The label's field may then be a list
of texts. A value whose documents have no label comes with `null`.

```ts
// documents { items: [{ code: 'A', name: 'Alfa' }, { code: 'B', name: 'Beta' }] }, not nested
.addStrList('sku', 'items.code')
.addStrList('item', 'items.name')

await ORDERS.distinctValues('sku', where, { limit: 20, label: 'item', labelFrom: 'document' })
// { values: [{ value: 'A', label: 'Alfa', count: 2 }, { value: 'B', label: 'Beta', count: 2 }], more: false }
```

A field of a nested list is named `list.field`: its `terms` inside a `nested` aggregation, each value counted by its
documents (`reverse_nested`), not its elements, and the blank the documents with no element that holds a value. The
`where` is still over the document. It takes no label.

```ts
await ORDERS.distinctValues('items.sku', where, { limit: 20 })
// { values: [{ value: null, count: 40 }, { value: 'A-1001', count: 812 }, …], more: true }
```

`distinctValuesOf(fields, where, options)` reads several fields in one search, for a panel: the answer of
`distinctValues` for each, by its name, each field's aggregations named apart and the fields of one nested list in one
`nested`. A field may carry its own `limit`, `blank`, `label` and `labelFrom`; a text is for one field, so none is
taken. One search holds at most `search.max_buckets` (65 535): fields whose candidates pass it, a labelled one counted
twice, are refused with `InvalidRequestException`, to be read in more than one call.

```ts
const fields = ['state', { field: 'items.sku', limit: 50 }, { field: 'city', blank: false }] as const
await ORDERS.distinctValuesOf(fields, where, { limit: 20 })
// { state: { values: […], more: false }, 'items.sku': { … }, city: { … } }
```

## Aggregates

`DocQuery.aggregate(spec, options)` takes the domain's `AggregateSpec` — group keys and measures over the bean's fields
by name, a `where`, an order and a `limit` — and answers one flat row per group, as `wdc-persistence-sql` does; the
catalog conformance suite checks that both answer alike.

```ts
const rows = await SALES.aggregate(
  {
    groupBy: { region: 'region', month: Group.month('day') },
    measures: {
      n: Measure.count(),
      total: Measure.sum('amount', { scale: 2 }), // a `dec` field: its sum is exact text
      large: Measure.filtered(Measure.count(), { range: { amount: { gte: 1000 } } }),
      customers: Measure.countDistinct('customer')
    },
    where: conditions(SALES, criteria),
    orderBy: [{ by: 'total', desc: true }],
    limit: 10
  },
  { executor }
)
// [{ region: 'NORTH', month: '2025-03-01', n: 41, total: '18234.50', large: 3, customers: 37 }, …]
```

- **Groups:** a field by name (its `exact` field), or a period of a date field — `Group.day`, `Group.month`,
  `Group.year` — written in the field's `format`. A document without the field is the `null` group, as SQL's `GROUP
  BY` makes it. No groups: one row, even over no documents. `Group.tile(field, zoom)` groups a point field
  (`addGeoPoint`) by its web map tile, `zoom/x/y` (`geotile_grid`).
- **Ranges and named conditions:** `Group.ranges` and `Group.cases` have no source in the `composite` aggregation, so
  each of their groups is read apart: with its condition (a case's without those before it, so a document is in the
  first it meets) and one reading more for the null group. Several such keys read every combination, up to 256.
- **Measures:** `count`, `countDistinct`, `sum`, `avg`, `min`, `max`, `first`, `last`, and `Measure.filtered(measure,
  condition)`, a measure over the documents of the group that match a query too (SQL's `FILTER (WHERE …)`); the measures
  filtered by the same condition (the same query) share one `filter`, so a group tests it once, and a filtered count is
  that filter's documents. As in SQL, a `sum` over no values is `null`, a count over none is 0 (a `sum` is read as a
  `stats`, its sum with the values it saw, in one aggregation); a `sum` of a `dec` field keeps its scale as text;
  `scale` rounds half away from zero. `first(over, by)` is a `top_hits` of one document, sorted by `by`, among those
  that have it, reading `over` from its doc values. `sumOf(['young', 'old'])` adds up several numeric fields of each
  document as one measure — the sum of their sums, `null` when no document has a value in any — by a `stats` of a
  script that adds the fields present (a `sum`, when every field is `required`), so it orders the groups and an
  approximate top-N, and it may be filtered.
- **A top-N per group:** `per: ['region']` with a `limit` keeps the first `limit` groups of each region, in the
  order asked for — over every group read, so exact.
- **Over the elements of a nested list:** a name `list.field` is a field of the elements of a nested list. The
  aggregate then runs inside a `nested` aggregation, over the elements of the documents `where` selects — and the
  conditions of `where` over that list (its `nested` clauses that the query requires, not those under an OR or a
  NOT) are said again inside it, so only the elements that meet them count. Every field of one aggregate is of the
  documents or of the elements of the same list. A case key there is over the elements: each element falls in the
  first case it meets. Its conditions are over the list's fields (a `nested` clause on the list is read inside it), and
  one over a field of the document is refused, since inside the list it would match nothing. A filtered measure's
  condition is read the same way, over the element. An aggregate is over the elements when it names a field of the
  list: one of only counts and cases names none, and is over the documents.
- **A distinct count by partitions:** a field declared with `partitions: { path, count }` keeps, beside its value,
  the partition of the value (a stable hash, or the `of` given — what an index loaded by others must use too). Its
  `countDistinct` is then read with the groups: a `cardinality` per partition, each exact below its precision
  (40 000 values), summed; a partition past it is refused (`ResultTooLargeException`), as more partitions in the
  index than the mapping declares (`InvalidRequestException`). The index records how many partitions each partition
  field has, in its mapping (`_meta.wdc.partitions`, by the path of the field, `lines.sku_part` for one in a nested
  list): `createIndex` writes it, and an index loaded by others must record it too, so that `verifyIndexMapping` can
  tell one loaded with another count before a count comes out wrong. Only the count can be checked: the function of
  the partition is not in the index.
- **Approximate, when asked:** `{ approximate: true }` answers a top-N by a measure in one `terms` aggregation — faster
  over many groups, approximate across shards as Elasticsearch warns — for keys over fields, a `limit`, and an order
  first by a `count`, `sum`, `sumOf`, `avg`, `min` or `max`; the null group of each key comes beside its groups, by a
  `missing`. A group whose measure is null (a sum over no value) ranks where the `terms` puts it — a sum as 0 — not
  first or last as the exact order puts it. With several keys, `per` names every key but the last: a top-N within a
  top-N, a `terms` per key nested in the order of the keys, each ordered by the measure (then by the key) and holding
  it, the last sized to the `limit`. A key of `per` is sized by `approximate: { limits: { category: 15 } }`, its first
  groups by the same measure, or else by its bound in `groupsPerKey`, every group of it.

  ```ts
  await SALES.aggregate(
    {
      groupBy: { category: 'category', item: 'item' },
      measures: { total: Measure.sum('amount') },
      orderBy: [{ by: 'total', desc: true }],
      limit: 200,
      per: ['category']
    },
    { approximate: { limits: { category: 15 } } }
  )
  // { terms: { field: 'category', size: 15, order: [{ 's0.sum': 'desc' }, { _key: 'asc' }] },
  //   aggs: { s0: { stats }, t1: { terms: { field: 'item', size: 200, order: … }, aggs: { s0: { stats } } } } }
  ```
- **How it reads:** every group is read, and the order and the `limit` are applied over them all. The groups are read
  by the aggregation that answers each key whole, as a query written by hand reads them, in one search: a period of a
  date by `date_histogram` (it keeps every period with a document), a field by `terms` when the caller bounds its
  groups (`groupsPerKey`, one number for every key over a field or one per key: sized to the bound on every shard, so
  nothing is left over), nested key by key, with a `missing` beside each for the null group. Any other key — a field
  without a bound, a map tile — is read by a `composite` aggregation, to its end, page by page (`pageSize`, up to
  10 000 buckets and what `search.max_buckets` allows), about three times slower over hundreds of millions of
  documents. When the bounds hold more buckets than a response (`search.max_buckets`), the first key is read by
  partitions of its `terms` (`include: { partition, num_partitions }`), in parallel searches, each sized to what a
  response holds with room over its share of the bound (up to 64 partitions): a key of 80 000 values bounded by 160 000
  is 4 searches. The answer is the same either way: a key with more groups than its bound, a partition with more than
  its size, or more buckets than a response holds (days over many years), is read again by the composite
  aggregation. A `terms` aggregation ordered by a measure is approximate across shards; none of these is. A distinct
  count is exact: the pairs of a group and a value are read by the composite aggregation and counted, where
  `cardinality` estimates. The aggregations stand at the top of the search, where Elasticsearch optimizes them; only a
  reading with conditions of its own (a range or case key, the elements of a nested list) wraps them in a `filter`.
- **Fields in every document:** a field declared `required: true` (`addDate('day', 'day', { required: true })`) is
  promised in every document, with a value — of a nested list, in every element. A key over it reads no null group (no
  `missing`), and a `sum` over it is a `sum`, null when its group has no document, instead of a `stats`. With both, an
  aggregate by month with a sum is the body written by hand, `{ g0: { date_histogram, aggs: { s0: { sum } } } }`. The
  writes do not check the promise: a document without the value would be left out of the groups.
- **Ceilings, never a cut:** more than `maxGroups` groups (65 536 by default) or `maxDistinct` pairs of a distinct
  count (1 000 000) is refused with `ResultTooLargeException`. A spec with nothing to select, a name twice, an unknown
  field, a period of a field that is not a date, or a `limit` that is not a positive integer is refused with
  `InvalidRequestException`.

A repository that implements the domain's `AggregatingRepository` passes the spec on, with its criteria translated:
`Aggregates.mapWhere(spec, (c) => conditions(DOCS, c))` turns the criteria of each filtered measure and of each case
key into a query.

## Writes

A `DocQuery` writes the documents of its mapping, one at a time or in a `bulk`. Elasticsearch has no transaction: each
write stands alone, and is visible to the searches at the next refresh (1 s by default) unless it asks for
`refresh: 'wait_for'`.

```ts
await ARTICLES.insert({ id: 'a1', title: 'Água', price: '12.50', revisions: [{ at: '2025-03-02' }] })
const old = await ARTICLES.fetchById('a1')
await ARTICLES.update({ ...old, title: 'Água fria' }, old) // sends { title: 'Água fria' }
await ARTICLES.deleteById('a1', { expected: old }) // refused if it changed since `old` was read
```

- **The document of a bean:** every declared field with a value, at its path (a dotted path is an inner object), and
  the nested lists whole; the discriminator, or the `join` field, is added. The relations to other documents
  (children, parent, references) are written by their own mappings. A child of a join takes its parent's id
  (`parent` option), which is also its routing. Values are checked against the kind before anything is sent: an `i32`
  that is not a 32-bit integer, a number that is not finite, a `dec` that is not a decimal text, an invalid `Date`
  are refused with `InvalidRequestException`. A `dec` is written as its text, so the document keeps every digit.
- **`insert`** creates the document; an id that exists is a `ConstraintViolationException`. **`save`** creates or
  replaces it.
- **`update(newBean, oldBean?, projection?)`** chooses the fields as `Repository.update` does — those the projection
  marks, or those that differ from `oldBean`, or with neither those with a value — and writes only them (`_update` with
  a partial `doc`); a `null` clears the field. `false` when there is nothing to write or no document with the id.
- **`deleteById`** answers whether there was a document; **`deleteWhere`** deletes what a condition selects (of the
  mapping's kind) and answers how many.
- **`bulk`** sends up to 10 000 operations in one request and answers the result of each in its order. When some fail,
  `BulkWriteException` carries every result — the others were written.
- **Optimistic concurrency:** with `setVersioned()`, every search brings each document's `_seq_no` and
  `_primary_term`, kept with its bean (`versionOf(bean)`). An `update` given that bean as `oldBean`, or a `deleteById`
  given it as `expected`, sends the version back, and a change since the reading refuses the write with
  `ConcurrentUpdateException`. The bean written carries the new version.
- **An id in `_id` alone:** a field declared at the path `_id` is the document's `_id`, not in `_source` — an index
  whose documents carry their key only there, as a cache keyed by it. It reads and writes as any field, and is found
  by `fetchById` and the criteria; Elasticsearch 9 does not order by it, so no order breaks its ties, and a cursor or
  a stream is refused.
- **A document kept as it came** (a cache of another service's objects): `addRest('rest')` is a bean field that holds
  every key at the top of `_source` that no declared field, nested list, reference or kind holds. It is read as it
  came — a projection that asks for it reads the whole `_source` — and written back at the top of the document, beside
  the declared fields, which stay fields for the search (the key, a date of validity). A key of the rest that the
  mapping declares is refused with `InvalidRequestException`. `insert` and `save` replace the whole document, so a bean
  without the rest writes a document without those keys; an `update` writes the keys of the rest that changed, and
  `null` for one taken out, since a partial update cannot remove a key.
  ```ts
  new DocMappingBuilder<Cached>()
      .setId('key')
      .addStr('key')
      .addOdt('updatedAt')
      .addRest('rest', { mapping: { properties: { items: { type: 'nested', properties: { ... } } } } })
  ```
- **The mapping of a json field:** `addJson(name, path, { mapping })` gives its fragment of the index, used by
  `toIndexMapping` and `createIndex` in place of `flattened` — `{ type: 'nested', properties: { ... } }` for an object
  whose lists are searched element by element. The rest's `mapping.properties` declares the keys of the rest it knows,
  at the top of the index; the others are mapped as Elasticsearch maps new keys.
- **The index:** `createIndex({ settings, mappings })` creates the index of `toIndexMapping()`, with the application's
  settings (its analyzers, shards) and mappings merged over it; `false` when it exists already, untouched. A text
  field with `analyzer` is a `text` with that analyzer, compared by its `exact` subfield. `verifyIndexMapping()` lists,
  one line each, how the live index differs from the declaration: a field missing, of another type, analyzer,
  normalizer, format or scale; and a partition field whose count the index records otherwise, or does not record
  (`_meta.wdc.partitions`). What the index has and the mapping does not read is no difference.

## Errors

| Elasticsearch                          | Domain                                              |
| -------------------------------------- | --------------------------------------------------- |
| no connection, timeout, no living node | `OfflineException`                                  |
| 429 (a full queue, a circuit breaker)  | `TooManyRequestsException`, with `retry-after`      |
| 400 "Result window is too large"       | `ResultTooLargeException`                           |
| any other 400                          | `InvalidRequestException`, with the server's reason |
| 409 on a create: the id exists         | `ConstraintViolationException`                      |
| 409 on another write: a newer version  | `ConcurrentUpdateException`                         |
| anything else                          | the client's error, as it came                      |

## Versions

The library supports Elasticsearch 9.0 and later. The official client is a peer dependency from 8.19, so an
application still on the 8.19 client can use it against a 9.x cluster; the 9.x client works too.

The whole suite (the unit tests and every suite over a real cluster) passes on each of these, with both clients:

| Elasticsearch | client 9.x | client 8.19 |
| --- | --- | --- |
| 9.0.8 | pass | pass |
| 9.1.6 | pass | pass |
| 9.2.0 | pass | pass |
| 9.5.7 | pass | pass |

9.0.8 is the oldest release the library declares, and 9.5.7 the newest at the time; 9.1 and 9.2 are versions that
clusters run in production. Clusters on Elasticsearch 8.x are not tested, and so not supported.

## Tests

`pnpm test` runs the unit tests, which check the shape of each search over an executor that records them. With
`WDC_ES_URL`, the catalog and writes conformance suites run too, on a real Elasticsearch: each check creates an index
from `toIndexMapping()`, indexes the products, and asserts the same answers as SQL (the writes suite with a versioned
mapping, so a write over a stale read is refused); the stock suite, the products with their levels per unit as a
nested list (a condition on one level, the order by the unit's stock, through the cursor and the stream, and the
aggregates over the levels: groups, periods of a date, ranges, cases, filtered measures, `sumOf`, `per`); and the
relations suite, over a
synthetic index of schools (the parents, with their rooms nested), teachers (the children) and subjects (another
index, referenced and read by semi-join); and the aggregates suite, over a synthetic index of sales, whose groups,
months, top-N, filtered measures and distinct counts are checked against the same computation in JavaScript; and the
writes suite, over synthetic articles (an inner object, a nested list, a version), quotes kept by their `_id` alone,
and the topics and posts of a join.

```bash
docker run -d --rm --name wdc-es -p 9200:9200 -e discovery.type=single-node -e xpack.security.enabled=false \
  -e ES_JAVA_OPTS="-Xms1g -Xmx1g" docker.elastic.co/elasticsearch/elasticsearch:9.5.7
WDC_ES_URL=http://localhost:9200 pnpm --filter wdc-persistence-elastic test
docker stop wdc-es
```

`WDC_ES_CLIENT=8` runs the same suite with the 8.19 client instead of the 9.x one.

To check every supported version, `pnpm --filter wdc-persistence-elastic test:versions` starts each one in Docker in
turn, runs the suite with each client, stops it, and prints the table of the section above. It fails when any run
fails. `WDC_ES_VERSIONS=9.2.0,9.5.7` chooses the versions and `WDC_ES_CLIENTS=9` the clients.

## Changelog

### Unreleased

Fixed: a filtered measure over the elements of a nested list. Its condition, a `nested` clause on the list, ran inside
the `nested` aggregation, where Elasticsearch answers numbers of no meaning; it is now read over the element, as a case
key's is, and one over a field of the document is refused.

Added: the package exports `SUM_OF_SCRIPT`, the script of `Measure.sumOf`, so an executor that runs no Painless
(`wdc-persistence-orama`) recognises it and computes the same.

Added: the order by a field of a nested list, `nested(list).asc(name, { where, mode, missing })` and `.desc(...)`: a
nested sort over the elements that match `where`, read by `min`, `max`, `sum` or `avg` (`min` ascending and `max`
descending by default), a document without such an element placed as SQL places a `NULL` or given the `missing` value;
with the id after it, through the cursor and the stream. `DocSort` carries it (`nested`), and the package exports
`DocNestedSort`, `NestedSortMode` and `NestedSortOptions`.

Added: `addRest(name, { mapping })`, the keys of a document that no field declares, read and written whole; and
`addJson(name, path, { mapping })`, the index mapping of a json field in place of `flattened`.

Added: `order: 'index'` in `stream`, a reading in the order of the index (`_shard_doc` over the point in time),
which also reads a mapping whose id is only the `_id`.

Added: `largeStep` in `fetchAfter` and `fetchAfterAndCount`, a step of the cursor up to `RowCap.MAX_BATCH` and the
index's window, in one search.

Added: `Measure.sumOf(fields)` (`wdc-persistence-domain`), the sum of several fields of each document as one measure,
read by a `stats` of a script, which orders an approximate top-N.

Added: `approximate` with `per`, a top-N within a top-N by a `terms` per key, nested, each ordered by the measure; the
outer keys sized by `approximate: { limits }` or by `groupsPerKey`. A key bounded past the buckets of a response is
read by partitions of its `terms`, in parallel, instead of the composite aggregation, page after page. Changed: the
approximate top-N no longer reads the null group when the field is declared in every document (`required`).

Added: `labelFrom: 'document'` in `distinctValues` and `distinctValuesOf`, the label read from one document that holds
the value (a `top_hits` of one): each value once, and in a list of objects that is not nested, the label of the element
that holds the value. The limit of distinct values goes up to 10 000 (`DistinctValuesRule.MAX_LIMIT`);
`distinctValuesOf` refuses, rather than fails in the engine, fields that pass the buckets of one search.

Added: with a label of several fields, each distinct value brings `labelParts`, `null` where a part is missing. The
package now exports the types of `distinctValues` and `distinctValuesOf` (`DocDistinctValuesOptions`,
`DocDistinctField`, `DocDistinctValue`…).

Added: `distinctValues` by a text on a keyword with no folded subfield, by a `regexp` of the forms of each letter (as
`FLIKE`); of a field of a nested list (`list.field`), counting documents; with a label of several fields
(`label: ['city', 'state']`, `labelSeparator`), by a `multi_terms`. `distinctValuesOf` reads several fields in one
search. A value found by both searches of a text comes once, its counts summed, where it came twice.

Added: `not()` and `either()` before a request (`wdc-persistence-domain`): the field's requests are one `bool`, the
required ones in `filter`, the alternatives in `should` (`minimum_should_match: 1`), the excluded ones in `must_not`,
which lets a document without the field through.

Added: the folded pattern (`flike`, `containingFolded`, `startingWithFolded`): a `prefix` or a `wildcard` on the folded
subfield; without one, a `regexp` of the forms of each letter, or past `index.max_regex_length` the forms of the text.

Changed: a `sum` is read as a `stats` (its sum and the values it saw, in one aggregation) instead of a `sum` and a
`value_count`. A period of a date is read by `date_histogram`, and a field whose groups the caller bounds
(`groupsPerKey`) by `terms`, nested key by key, with a `missing` beside each, instead of the `composite` aggregation;
the answer is the same, and a key past its bound, or more buckets than a response holds, is read by the composite
one. The aggregations stand at the top of the search unless the reading has conditions of its own, instead of inside a
`filter` of `match_all`.

Changed: the measures filtered by the same condition share one `filter` aggregation.

Added: `required` on a field: in every document. An aggregate reads no null group of a key over it, and sums it by
`sum`.

Added: `onSearch` in `elasticExecutor`, called with each search as it is sent.

Added: a case key over the elements of a nested list, each element in the first case it meets; a case over a field
of the document is refused there.

Added: `distinctValues` with a `label`: a `terms` by the label with the values below it, and the values without a
label apart.

Breaking: `wdc-persistence-domain` is a peer dependency, not a dependency: the application installs it, and every
library uses that one copy.

First version: document mappings, the criteria translated with the meaning of SQL, the word search, the order with the
id as a tie-break, slices within the window, the cursor over `search_after`, and the errors translated.

Versions: tested on Elasticsearch 9.0.8, 9.1.6, 9.2.0 and 9.5.7, with the 9.x client and the 8.19 one;
`test:versions` runs the suite on each, and `WDC_ES_CLIENT=8` with the 8.19 client.

Export: `stream` over a point in time, with `max` or `first`, steps up to 10 000 documents; the executor opens and
closes points in time.

Conformance: the writes suite of `wdc-persistence-conformance` runs over Elasticsearch, with a versioned mapping; the
repository of the catalog writes.

Partitions in the index: `toIndexMapping` and `createIndex` record the count of each partition field in the mapping
(`_meta.wdc.partitions`), and `verifyIndexMapping` tells an index that records another count, or none.

Relations: nested lists, the children and the parent of a parent-child join, references to another index, the
semi-join (`values`, `inValues`), the window of inner hits, and the index mapping of a join.

Aggregates: ranges and named conditions as group keys, a map tile (`Group.tile` over `addGeoPoint`), `first` and
`last`, a top-N per group (`per`), the aggregate over the elements of a nested list (`list.field`, with the nested
criteria said again inside), a distinct count by partitions (`partitions` of a field, written with the value), and
`approximate` for a top-N in one `terms`. Every reading is now a `filter` aggregation holding the composite one.

Aggregates: `aggregate` over a `composite` aggregation read to its end, with groups by field and by period
(`Group.day`/`month`/`year`), the measures of the domain and filtered measures, the order and `limit` over every group,
exact distinct counts, and the ceilings `maxGroups` and `maxDistinct` (`DocAggregateSpec`, `DocAggregateOptions`).

Distinct values: `distinctValues`, the domain of a field and its autocomplete, and the `fold` option of a text field
(a folded keyword subfield that the order does not read).

Writes: `insert`, `save`, `update` of the changed fields, `deleteById`, `deleteWhere`, `bulk` (`BulkWriteException`),
optimistic concurrency (`setVersioned`, `versionOf`, `ConcurrentUpdateException`), an id in `_id` alone, the
`analyzer` of a text field, `createIndex` and `verifyIndexMapping`; the executor gains the writes and the index
operations, all optional.

## License

MIT
