# Using the persistence libraries

This guide starts a small application, authors and their books, with what every engine shares: the beans, the
criteria and the repository contracts. Two guides go on from there, one per engine that implements the repositories:

- **[On SQL](persistence-guide-sql.md)**: the repositories over PostgreSQL, on a Node server or in the browser on
  [PGlite](https://pglite.dev). The schema, the mappings, the writes and the transactions.
- **[On a search index](persistence-guide-search.md)**: the repositories over Elasticsearch, or over Orama in the
  browser. The document, its mapping, words, cursors, filter panels and the writes to the index.

An application uses one of them or both: the books below are kept in PostgreSQL and copied into an index for
searching, and the two repositories read the same criteria. The [architecture document](persistence-architecture.md)
explains why the pieces are arranged this way, and the
[persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) runs every feature, in a track per engine,
with the statements and requests it sends.

## The layout

An application keeps its persistence code in two places:

| Place | Holds | Depends on |
| --- | --- | --- |
| **The model**, shared by every layer | beans, criteria, repository contracts (abstract classes) | `wdc-persistence-domain` |
| **The back end** | the mappings, the repository implementations, the wiring | on SQL, `wdc-persistence-sql`, plus `wdc-persistence-node` or `wdc-persistence-pglite`; on a search index, `wdc-persistence-elastic`, plus `wdc-persistence-orama` in the browser |

Use cases import only the model. A client of a server holds the model too, to build criteria and projections.

## 1. Install

```bash
pnpm add wdc-persistence-domain
```

`wdc-persistence-domain` is a peer of the other libraries: the application installs it once, and every library uses
that copy, so an exception thrown by SQL or by the index is the class the application catches. Each engine's guide
adds its own packages.

## 2. The beans (model)

A bean is a plain interface whose properties are all optional, because the same type is a result, a projection and
the input of a write:

```ts
export interface Author {
  id?: number
  name?: string
  books?: Book[]
}

export interface Book {
  id?: number
  title?: string
  isbn?: string
  price?: string // NUMERIC: exact text
  publishedOn?: string // DATE: YYYY-MM-DD
  author?: Author
}
```

Decimals are strings, so `39.90` never becomes a binary fraction. A day is `YYYY-MM-DD` text, since a day has no time
zone. Instants (`TIMESTAMPTZ`) are `Date`.

## 3. The criteria (model)

One class per entity, one criterion per field that can be filtered. `ComparableCriterion` serves numbers, dates and
enums, and `TextCriterion` serves text. The class also carries the projection and the ordering:

```ts
import { ComparableCriterion, TextCriterion, type Criteria } from 'wdc-persistence-domain'

const BOOK_ORDERINGS = ['TITLE', 'PRICE'] as const
type BookOrderBy = (typeof BOOK_ORDERINGS)[number]

export class BookCriteria implements Criteria {
  projection?: Book
  orderBy?: BookOrderBy

  readonly #bookId = new ComparableCriterion<BookCriteria, number>(this, 'bookId')
  readonly #title = new TextCriterion<BookCriteria>(this, 'title')
  readonly #price = new ComparableCriterion<BookCriteria, number>(this, 'price')
  readonly #authorId = new ComparableCriterion<BookCriteria, number>(this, 'authorId')

  bookId() { return this.#bookId }
  title() { return this.#title }
  price() { return this.#price }
  authorId() { return this.#authorId }

  withProjection(projection: Book | undefined): this {
    this.projection = projection
    return this
  }
  withOrderBy(orderBy: BookOrderBy | undefined): this {
    this.orderBy = orderBy
    return this
  }
  criterions() {
    return [this.#bookId, this.#title, this.#price, this.#authorId]
  }
  anyOf() {
    return []
  }
}
```

Using it:

```ts
const c = new BookCriteria().withOrderBy('PRICE')
c.price().lt(40) // price < 40
c.title().or().startingWith('Dom').title().startingWith('Memórias') // the title starts with 'Dom' or with 'Memórias'
```

The predicates of one field are ANDed, and ORed after `or()`. Different fields are ANDed with each other.

A filter panel often lets each condition on a field be "and", "or" or "not". `either()` and `not()` mark the next
request: the field holds when every unmarked request holds, at least one `either()` holds, and no `not()` matches.

```ts
c.title().containing('dom') // required
c.title().either().startingWith('Dom') // at least one of the either() requests
c.title().either().startingWith('Memórias')
c.title().not().containing('casmurro') // excluded: a book without a title passes
```

A `not()` lets the rows without the field through, where `ne` leaves them out, as SQL does. For a search that ignores
accents and case on both sides, `containingFolded('sao')` and `startingWithFolded('São')` both find "SÃO PAULO".
`AuthorCriteria` follows the same pattern, with `authorId()` and `name()`.

### On the wire

To send criteria to a server, add `toJson` and `fromJson` with `CriterionCodec`. The format is the Java framework's:

```ts
import { CriterionCodec, type JsonObject, type JsonValue } from 'wdc-persistence-domain'

// inside BookCriteria
toJson(): JsonObject {
  const out: JsonObject = {}
  CriterionCodec.write(out, 'bookId', this.#bookId, CriterionCodec.LONG_OUT)
  CriterionCodec.write(out, 'title', this.#title, CriterionCodec.STRING_OUT)
  CriterionCodec.write(out, 'price', this.#price, CriterionCodec.DOUBLE_OUT)
  CriterionCodec.write(out, 'authorId', this.#authorId, CriterionCodec.LONG_OUT)
  if (this.orderBy) out.orderBy = this.orderBy
  return out
}

static fromJson(json: JsonValue | undefined): BookCriteria {
  const c = new BookCriteria()
  if (json == null || typeof json !== 'object' || Array.isArray(json)) return c
  CriterionCodec.read(json.bookId, c.#bookId, CriterionCodec.LONG_IN)
  CriterionCodec.read(json.title, c.#title, CriterionCodec.STRING_IN)
  CriterionCodec.read(json.price, c.#price, CriterionCodec.DOUBLE_IN)
  CriterionCodec.read(json.authorId, c.#authorId, CriterionCodec.LONG_IN)
  c.orderBy = CriterionCodec.readOrderBy(json.orderBy, BOOK_ORDERINGS) ?? undefined
  return c
}
```

`c.toJson()` above gives `{"price":{"p":[{"o":"LT","v":[40]}]},"orderBy":"PRICE"}`. `readOrderBy` refuses an
ordering that is not in the list with an `InvalidRequestException`. Projections travel too: a projection is a
bean, and a collection's `ProjectionList` travels as `ProjectionCollectionCodec`'s envelope. The lab's
[`model/src/projection.ts`](../apps/persistence-lab/model/src/projection.ts) shows a complete codec.

## 4. The repository contracts (model)

Declare each repository as an abstract class over `AbstractRepository<Bean, Criteria, Key>`. It fixes the default
projection and `fetchById`, and leaves the rest to the back end:

```ts
import { AbstractRepository, ProjectionValues } from 'wdc-persistence-domain'

const PV = ProjectionValues.INSTANCE

export abstract class BookRepository extends AbstractRepository<Book, BookCriteria, number> {
  newProjection(): Book {
    return { id: PV.i64, title: PV.str, isbn: PV.str, price: PV.bDec, author: { id: PV.i64 } }
  }
  async fetchById(id: number, projection?: Book | null): Promise<Book | null> {
    const criteria = new BookCriteria().withProjection(projection ?? this.newProjection())
    criteria.bookId().eq(id)
    return (await this.fetch(criteria, 0, 1))[0] ?? null
  }
}
```

`AbstractRepository` already implements `fetchPage`, `fetchAndCount` (as `count` then `fetch`) and `insertOrUpdate`.
An application-specific operation, such as "replace the lines of this order", is declared here as an abstract method
too. A repository that only reads, such as one over a search index, extends `AbstractReadOnlyRepository` instead:
[the search guide](persistence-guide-search.md#2-the-document-and-its-contract-model) declares one for the books.

The marker values of `ProjectionValues` say each field's kind: `PV.i64` and `PV.i32` for integers, `PV.f64`,
`PV.str`, `PV.bDec` for a decimal, `PV.bool`, `PV.localDate` for a day, `PV.offsetDateTime` for an instant, and
`PV.bin`.

## 5. Choose the engine

The model above holds no SQL and no index. The back end implements the contracts on an engine:

| | [On SQL](persistence-guide-sql.md) | [On a search index](persistence-guide-search.md) |
| --- | --- | --- |
| Engine | PostgreSQL; PGlite in the browser | Elasticsearch 9; Orama in the browser |
| Libraries | `wdc-persistence-sql`, with `wdc-persistence-node` or `wdc-persistence-pglite` | `wdc-persistence-elastic`, with `wdc-persistence-orama` in the browser |
| A projection becomes | one statement that returns each bean as JSON | one search that reads the fields asked |
| Good at | the truth of the data: writes in transactions, relations, constraints | words, filter panels, listings by cursor, aggregates over many documents |
| Writes | in transactions, with typed errors | per document or in bulk, with versions; no transactions |
| Lab track | [SQL](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=fields) | [Search](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search) |

The same `BookCriteria` runs on both: a criterion that one engine cannot answer is refused with
`InvalidRequestException` or `UnsupportedOperationException`, never ignored.
