# wdc-persistence-elastic

Repositories of the WDC persistence framework over [Elasticsearch](https://www.elastic.co/elasticsearch) 9. The
typed criteria and projections of [`wdc-persistence-domain`](../persistence-domain) become one search, and the hits
are read back as beans. The limits of the engine are checked before a search is sent, and its errors become the
domain's exceptions.

The repositories have the same contract as those of [`wdc-persistence-sql`](../persistence-sql), and answer alike: the
catalog conformance suite (the reading of products: operators, word search, ordering, slices, cursors) runs over both
and gets the same answers.

- **`DocMappingBuilder`** declares how one kind of document is searched and read: its index, a discriminator when an
  index holds several kinds, the field that holds its id, and its fields. Each field says where it is in `_source`
  and which field each operation reads: `exact` for equality, lists, ranges and patterns; `words` for the word search;
  `sort` for the order.
- **`DocQuery`**, built by it, runs the searches: `fetch`, `fetchOne`, `fetchAndCount`, `fetchCount`, `fetchById`, and
  `fetchAfter` (the cursor, over `search_after`), with `fetchAfterAndCount` for a step and the total in one search. Its `toIndexMapping()` gives the index the fields declare.
- **`EsCriterionTranslator`** translates the criteria into the Query DSL, with the meaning they have in SQL.
- **`elasticExecutor`** runs the searches on the official client, `@elastic/elasticsearch`, and translates its errors.
  The executor is an interface of one method, so a test, a log or another engine can stand in for it.

Relations between documents (`nested`, parent-child, a reference to another index), aggregations and writes are not
here yet; they come in the next steps of the library.

For how the persistence packages fit together, see [the persistence architecture](../../docs/persistence-architecture.md).

## Usage

```ts
import { Client } from '@elastic/elasticsearch'
import { AbstractReadOnlyRepository, RowCap } from 'wdc-persistence-domain'
import { DocMappingBuilder, EsCriterionTranslator as T, elasticExecutor } from 'wdc-persistence-elastic'

const executor = elasticExecutor(new Client({ node: 'http://localhost:9200' }), {
    resolveIndex: (key) => `${key}-v3`, // the alias or index of each logical key
    requestCache: true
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

| Criterion | Query DSL |
| --- | --- |
| `eq(v)`, `in([...])` | `term`, `terms` on the exact field |
| `eq(null)`, `isNull()` | the field is blank: absent, or also `''` when the field's `blank` is `'absentOrEmpty'` |
| `ne(v)` | present and not `v`: a blank document is left out, as SQL leaves out `NULL` |
| `in([..., null])` | the values or blank; `in([])` matches no document |
| `gt`, `ge`, `lt`, `le`, `between` | `range`, with the field's date `format` |
| `like`, `ilike` (`containing`, `startingWith`…) | `wildcard` on the exact field; `ilike` sets `case_insensitive`. Accents are kept, as in PostgreSQL |
| `matchingWords(text)` | `match` with `operator: and` on the `words` subfield. A field without one refuses it |
| `or()` on a field, `anyOf` | `bool.should` |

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

## Slices and the cursor

- `fetch` without a limit asks one document past `RowCap.MAX_ROWS` (1000), so more than that is refused, not cut.
- A slice that ends past the index's `max_result_window` (10 000 by default, `setMaxResultWindow`) is refused before it
  is sent, with `InvalidRequestException`: such a reading pages with the cursor.
- `fetchAfter` sends `search_after` with the sort values of the last hit, and returns them as the next cursor, with a
  signature of the index and the order. A cursor of another order or index, or edited, is refused. The repositories'
  `stream` reads in steps of the cursor, after a count that refuses more than its `max`.
- `fetchAndCount` asks the exact total along (`track_total_hits: true`), in the same search; `fetchAfterAndCount` does
  the same for a step of the cursor — a table paged by cursor that shows its total sends one search a page.

## Errors

| Elasticsearch | Domain |
| --- | --- |
| no connection, timeout, no living node | `OfflineException` |
| 429 (a full queue, a circuit breaker) | `TooManyRequestsException`, with `retry-after` |
| 400 "Result window is too large" | `ResultTooLargeException` |
| any other 400 | `InvalidRequestException`, with the server's reason |
| anything else | the client's error, as it came |

## Versions

The library is written for Elasticsearch 9.x and the client 9.x. The client is a peer dependency from 8.19: its
`search` talks to a 9.x cluster, and every operation of the library was checked with both clients against 9.5.

## Tests

`pnpm test` runs the unit tests, which check the shape of each search over an executor that records them. With
`WDC_ES_URL`, the catalog conformance suite runs too, on a real Elasticsearch: each check creates an index from
`toIndexMapping()`, indexes the products, and asserts the same answers as SQL.

```bash
docker run -d --rm --name wdc-es -p 9200:9200 -e discovery.type=single-node -e xpack.security.enabled=false \
  -e ES_JAVA_OPTS="-Xms1g -Xmx1g" docker.elastic.co/elasticsearch/elasticsearch:9.5.7
WDC_ES_URL=http://localhost:9200 pnpm --filter wdc-persistence-elastic test
docker stop wdc-es
```

## Changelog

### Unreleased

First version: document mappings, the criteria translated with the meaning of SQL, the word search, the order with the
id as a tie-break, slices within the window, the cursor over `search_after`, and the errors translated.

## License

MIT
