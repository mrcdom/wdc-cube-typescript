# Using the persistence libraries

This guide builds a small application, authors and their books, from the beans to the use cases. It runs on
PostgreSQL, either on a Node server or in the browser on [PGlite](https://pglite.dev), and its last part adds a
search index, on Elasticsearch or on Orama in the browser. Each step names the package its
code comes from. The [architecture document](persistence-architecture.md) explains why the pieces are arranged this
way, and the [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) runs every feature with
the SQL it sends.

The code in this guide was run as written: steps 1 to 10 on PGlite, and step 11 on Elasticsearch 9.5.7 and on Orama.
The SQL, the requests and the answers shown are what it produced.

## The layout

An application keeps its persistence code in two places:

| Place | Holds | Depends on |
| --- | --- | --- |
| **The model**, shared by every layer | beans, criteria, repository contracts (abstract classes) | `wdc-persistence-domain` |
| **The back end** | the schema, the mappings, the repository implementations, the transaction wiring | `wdc-persistence-sql`, plus `wdc-persistence-node` or `wdc-persistence-pglite`; for a search index, `wdc-persistence-elastic`, plus `wdc-persistence-orama` in the browser |

Use cases import only the model. A client of a server holds the model too, to build criteria and projections.

## 1. Install

```bash
pnpm add wdc-persistence-domain wdc-persistence-sql
pnpm add wdc-persistence-node pg              # on a Node server
pnpm add wdc-persistence-pglite @electric-sql/pglite   # or: in the browser
```

`wdc-persistence-domain` is a peer of the others: the application installs it once, and every library uses that
copy, so an exception thrown by SQL is the class the application catches.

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
c.title().or().startingWith('Dom').title().startingWith('Memórias') // title ILIKE 'Dom%' OR title ILIKE 'Memórias%'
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
ordering that is not in the list with an `InvalidRequestException`. Projections travel too: a projection is a bean, and a collection's
`ProjectionList` travels as `ProjectionCollectionCodec`'s envelope. The lab's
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
too.

The marker values of `ProjectionValues` say each field's kind: `PV.i64` and `PV.i32` for integers, `PV.f64`,
`PV.str`, `PV.bDec` for a decimal, `PV.bool`, `PV.localDate` for a day, `PV.offsetDateTime` for an instant, and
`PV.bin`.

## 5. The schema (back end)

A `Table` subclass per table, with a typed `Column` per column. A `Sequence` gives the keys:

```ts
import { Sequence, Table } from 'wdc-persistence-sql'

class AuthorTable extends Table {
  static readonly AUTHOR = new AuthorTable()
  constructor(alias?: string) {
    super('author', alias)
  }
  readonly ID = this.column<number>('id', { primaryKey: true })
  readonly NAME = this.column<string>('name')
}

class BookTable extends Table {
  static readonly BOOK = new BookTable()
  constructor(alias?: string) {
    super('book', alias)
  }
  readonly ID = this.column<number>('id', { primaryKey: true })
  readonly TITLE = this.column<string>('title')
  readonly ISBN = this.column<string>('isbn')
  readonly PRICE = this.column<number | string>('price')
  readonly PUBLISHED_ON = this.column<string | null>('published_on')
  readonly AUTHOR_ID = this.column<number>('author_id')
}

const AUTHOR = AuthorTable.AUTHOR
const BOOK = BookTable.BOOK
const SQ_AUTHOR = new Sequence('sq_author')
const SQ_BOOK = new Sequence('sq_book')
```

The DDL is yours to keep, in migrations or a script:

```sql
CREATE SEQUENCE sq_author;
CREATE SEQUENCE sq_book;
CREATE TABLE author (id BIGINT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE book (
  id           BIGINT PRIMARY KEY,
  title        TEXT NOT NULL,
  isbn         VARCHAR(13) NOT NULL UNIQUE,
  price        NUMERIC(10, 2) NOT NULL,
  published_on DATE,
  author_id    BIGINT NOT NULL REFERENCES author (id)
);
```

## 6. Conditions and orderings (back end)

The criteria become a `WHERE` with `CriterionTranslator`, one line per field. A field that is not set adds nothing:

```ts
import { CriterionTranslator, noCondition, type Condition, type SortField } from 'wdc-persistence-sql'

function bookConditions(t: BookTable, c: BookCriteria | null | undefined): Condition {
  if (c == null) return noCondition()
  const { translate } = CriterionTranslator
  return CriterionTranslator.and([
    translate(t.ID, c.bookId()),
    translate(t.TITLE, c.title()),
    translate(t.PRICE, c.price()),
    translate(t.AUTHOR_ID, c.authorId())
  ])
}

function bookOrdering(t: BookTable, c: unknown): SortField[] {
  const orderBy = c instanceof BookCriteria ? c.orderBy : undefined
  if (orderBy === 'PRICE') return [t.PRICE.asc(), t.ID.asc()]
  if (orderBy === 'TITLE') return [t.TITLE.asc(), t.ID.asc()]
  return [t.ID.asc()]
}
```

End every ordering with the key, or two pages may share a row. A criterion may also be translated over an
expression rather than a column, or over several columns at once (`translateAny`). A filter on another table is an
`EXISTS`.

## 7. The mappings (back end)

A mapping declares, once, how each bean field reads from the table: one line per field, and the relations in `lazy`
because the two mappings refer to each other:

```ts
import { JsonQueryBuilder, type JsonChildQueryBuilder, type JsonQuery, type SqlExecutor } from 'wdc-persistence-sql'

let executor: SqlExecutor | undefined // set when the database opens (step 9)
function currentExecutor(): SqlExecutor {
  if (!executor) throw new Error('the database is not open')
  return executor
}

// prettier-ignore
const BOOK_QUERY: JsonQuery<Book, BookTable> = new JsonQueryBuilder<Book, BookTable>()
    .setAlias('b')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => BOOK.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering(bookOrdering)
    .addI64 ('id',          (t) => t.ID)
    .addStr ('title',       (t) => t.TITLE)
    .addStr ('isbn',        (t) => t.ISBN)
    .addDec ('price',       (t) => t.PRICE)
    .addDate('publishedOn', (t) => t.PUBLISHED_ON)
    .lazy((qb) => qb
        .addBeanField('author', AUTHORS, (cq) => cq.child.ID.eq(cq.parent.AUTHOR_ID), (k) => k.addI64('id', (t) => t.AUTHOR_ID)))
    .build()

const BOOKS = {
  QUERY: BOOK_QUERY,
  applyConditions: (cq: JsonChildQueryBuilder<unknown, BookTable>) =>
    cq.criteria instanceof BookCriteria ? bookConditions(cq.child, cq.criteria) : noCondition()
}

// prettier-ignore
const AUTHOR_QUERY: JsonQuery<Author, AuthorTable> = new JsonQueryBuilder<Author, AuthorTable>()
    .setAlias('a')
    .setBeanFactory(() => ({}))
    .setTableFactory((alias) => AUTHOR.as(alias))
    .setExecutor(currentExecutor)
    .setOrdering((t) => [t.NAME.asc(), t.ID.asc()])
    .addI64('id',   (t) => t.ID)
    .addStr('name', (t) => t.NAME)
    .lazy((qb) => qb
        .addBeanListField('books', BOOKS, (cq) => cq.child.AUTHOR_ID.eq(cq.parent.ID)))
    .build()

const AUTHORS = { QUERY: AUTHOR_QUERY /* and its applyConditions, as for BOOKS */ }
```

- **The field kinds**: `addI64`, `addI32`, `addF64`, `addDec`, `addStr`, `addBit`, `addEnm` (with its values),
  `addDate`, `addOdt` (an instant), `addLdt` (a wall-clock time), `addBin` and `addJson`. The name is type-checked
  against the bean.
- **A getter may return an expression** rather than a column: a translated text, or a value computed from the row,
  such as a status measured against a reference day. See
  [Ambient values](../libs/persistence-sql/README.md#ambient-values).
- **`addBeanField`** is a to-one relation. Its last argument declares the key the relation is built from when the
  projection asks for the key only.
- **`addBeanListField` and `addBeanSetField`** are collections, and `addValueListField` reads one column of a child
  table as a list of values.
- **The target** of a relation is the other side's `{ QUERY, applyConditions }`, so a relation's criteria (from a
  `ProjectionList` or `PV.filtered`) are translated by that entity's own conditions.
- **`setExecutor`** takes a function, called on every statement. The executor can also be given per query with the
  `executor` option, so a repository bound to one connection needs no module-level variable.

## 8. The repositories (back end)

A repository implements the reads by handing the mapping the projection, the conditions, the ordering and the slice,
and it implements the writes with the typed SQL model:

```ts
import { InvalidRequestException, Repository, RowCap } from 'wdc-persistence-domain'
import { deleteFrom, insertInto, nextval, update } from 'wdc-persistence-sql'

class SqlBookRepository extends BookRepository {
  count(criteria: BookCriteria) {
    return BOOK_QUERY.fetchCount((t, q) => q.where(bookConditions(t, criteria)), {
      projection: criteria?.projection // a filtered relation restricts the count too
    })
  }

  async fetch(criteria: BookCriteria, offset = 0, limit = 0) {
    const rows = await BOOK_QUERY.fetch(
      criteria?.projection ?? this.newProjection(),
      (t, q) => q.where(bookConditions(t, criteria)),
      { orderBy: (t) => bookOrdering(t, criteria), offset, limit: RowCap.queryLimit(offset, limit) }
    )
    return RowCap.fetched(limit, rows)
  }

  // the slice and the total in one statement; fetchPage goes through it
  async fetchAndCount(criteria: BookCriteria, offset = 0, limit = 0) {
    const { items, totalItems } = await BOOK_QUERY.fetchAndCount(
      criteria?.projection ?? this.newProjection(),
      (t, q) => q.where(bookConditions(t, criteria)),
      { orderBy: (t) => bookOrdering(t, criteria), offset, limit: RowCap.queryLimit(offset, limit) }
    )
    return { items: RowCap.fetched(limit, [...items]), totalItems }
  }

  async insert(book: Book) {
    const db = currentExecutor()
    book.id ??= await nextval(db, SQ_BOOK)
    const row = insertInto(BOOK).set(BOOK.ID, book.id)
    if (book.title != null) row.set(BOOK.TITLE, book.title)
    if (book.isbn != null) row.set(BOOK.ISBN, book.isbn)
    if (book.price != null) row.set(BOOK.PRICE, book.price)
    if (book.publishedOn != null) row.set(BOOK.PUBLISHED_ON, book.publishedOn)
    if (book.author?.id != null) row.set(BOOK.AUTHOR_ID, book.author.id)
    return (await row.execute(db)) > 0
  }

  async update(newBean: Book, oldBean?: Book | null, projection?: Book | null) {
    if (newBean.id == null) throw new InvalidRequestException('update of Book without the key')
    projection ??= this.newProjection()
    const changed = <V>(get: (b: Book) => V) => Repository.changed(newBean, oldBean, projection, get)
    const step = update(BOOK)
    let any = false
    if (changed((b) => b.title)) {
      step.set(BOOK.TITLE, newBean.title ?? '')
      any = true
    }
    if (changed((b) => b.price)) {
      step.set(BOOK.PRICE, newBean.price ?? '0')
      any = true
    }
    if (changed((b) => b.publishedOn)) {
      step.set(BOOK.PUBLISHED_ON, newBean.publishedOn ?? null)
      any = true
    }
    if (!any) return false // nothing changed: no statement
    return (await step.where(BOOK.ID.eq(newBean.id)).execute(currentExecutor())) > 0
  }

  async delete(criteria: BookCriteria) {
    if (!criteria?.bookId().isSet()) throw new InvalidRequestException('delete of Book without the key')
    return deleteFrom(BOOK).where(bookConditions(BOOK, criteria)).execute(currentExecutor())
  }
}
```

- **`RowCap.queryLimit` and `RowCap.fetched`** apply the row cap: with no limit, the query asks for one row past
  1000, and `fetched` throws if that row came back, rather than returning a list cut short.
- **`Repository.changed(new, old, projection, get)`** tells whether a field is in the projection and differs from
  the old value. With no old bean, the projected fields the new bean carries are written.
- **A delete without the key is refused**, so a criteria object left empty by mistake cannot empty the table.
- **An owned list**, such as the lines of an order, is written with `diffChildren`. See
  [Writing owned lists](../libs/persistence-sql/README.md#writing-owned-lists).
- **`aggregate`** groups and measures over the mapping's fields, for a summary operation. See
  [Aggregates](../libs/persistence-sql/README.md#aggregates).

`SqlAuthorRepository` follows the same pattern over `AUTHOR_QUERY`.

## 9. The wiring (back end)

The transaction service owns the connections, and its executor is what the mappings run on. `DataGuard` goes in
between, to turn the database's errors into the domain's exceptions.

**In the browser, on PGlite:**

```ts
import { PGlite } from '@electric-sql/pglite'
import { PgliteTransactionService } from 'wdc-persistence-pglite'
import { DataGuard } from 'wdc-persistence-sql'

const db = await PGlite.create('idb://library') // kept in IndexedDB; no argument: in memory
const transactions = new PgliteTransactionService(db)
executor = DataGuard.wrap(transactions.executor)

const books = new SqlBookRepository()
const authors = new SqlAuthorRepository()
```

PGlite is one session. A flow that reads, awaits something else, then writes should run inside
`transactions.exclusive(...)`, and `requiresNew` inside a transaction is refused. See
[One session](../libs/persistence-pglite/README.md#one-session).

**On a Node server, on PostgreSQL:**

```ts
import pg from 'pg'
import { TransactionAwareConnectionProvider, TransactionServiceImpl } from 'wdc-persistence-node'
import { PgConnectionPool } from 'wdc-persistence-node/pg'
import { DataGuard } from 'wdc-persistence-sql'

const pool = new PgConnectionPool(new pg.Pool({ connectionString: process.env.DATABASE_URL }))
const transactions = new TransactionServiceImpl(pool)
executor = DataGuard.wrap(new TransactionAwareConnectionProvider(pool))
```

Each request's async flow sees only its own transaction, and every propagation works.

## 10. The use cases

Use cases import the model only: the beans, the criteria and the repository contracts, plus the `TransactionService`.

**Write in a transaction.** Everything commits together, or nothing does:

```ts
await transactions.required(async () => {
  const machado: Author = { name: 'Machado de Assis' }
  await authors.insert(machado) // machado.id is set from the sequence
  await books.insert({ title: 'Dom Casmurro', isbn: '9788535910663', price: '39.90', author: machado })
  await books.insert({ title: 'Quincas Borba', isbn: '9788535911660', price: '44.50', author: machado })
})
```

**Read what the screen shows.** The projection asks for the title and the author's name, and that is all the
statement reads:

```ts
const list = await books.fetch(
  new BookCriteria()
    .withOrderBy('TITLE')
    .withProjection({ id: PV.i64, title: PV.str, author: { id: PV.i64, name: PV.str } }),
  0,
  10
)
// [{ id: 4, title: 'A Hora da Estrela', author: { id: 2, name: 'Clarice Lispector' } }, …]
```

One statement: the slice of keys ordered by title, each row's JSON with `id` and `title`, and the author through a
lateral join. The [architecture document](persistence-architecture.md#a-read-step-by-step) shows it.

**A page and its total:**

```ts
const cheap = new BookCriteria().withOrderBy('PRICE').withProjection({ id: PV.i64, title: PV.str, price: PV.bDec })
cheap.price().lt(40)
const page = await books.fetchPage(cheap, 0, 2)
// { items: [{ id: 3, title: 'Memórias Póstumas', price: '29.00' }, …], page: 0, totalPages: 2, totalItems: 3 }
```

Still one statement: the total is `(SELECT count(*) FROM book WHERE price < $1) AS _total`, beside the page's rows.

**A collection with its own criteria and slice:**

```ts
import { ProjectionList } from 'wdc-persistence-domain'

const byPrice = new BookCriteria().withOrderBy('PRICE')
const withCheapest = await authors.fetch(
  new AuthorCriteria().withProjection({
    id: PV.i64,
    name: PV.str,
    books: new ProjectionList<Book>({ title: PV.str, price: PV.bDec }, byPrice).withLimit(2)
  })
)
// [{ id: 1, name: 'Machado de Assis', books: [{ title: 'Memórias Póstumas', price: '29.00' }, { title: 'Dom Casmurro', price: '39.90' }] }, …]
```

Each author's two cheapest books come in the same statement, as a correlated subselect ordered by price and limited
to two.

**Update what changed:**

```ts
const old = await books.fetchById(1)
await transactions.required(() => books.update({ ...old, price: '35.00' }, old))
// UPDATE "book" SET "price" = $1 WHERE "book"."id" = $2   -- ["35.00", 1]
```

The same update a second time answers `false` and sends no statement.

**Typed errors:**

```ts
import { ConstraintViolationException } from 'wdc-persistence-domain'

try {
  await transactions.required(() => books.insert({ title: 'Again', isbn: '9788535910663', price: '1.00', author: { id: 1 } }))
} catch (error) {
  if (error instanceof ConstraintViolationException) {
    // "a value that is already taken": the isbn is unique
  }
}
```

**From a client.** The client builds the criteria and the projection with the same model, sends
`criteria.toJson()`, and the server reads it with `BookCriteria.fromJson(...)` and calls the repository. Both sides
answer the same: here, `books.count(BookCriteria.fromJson(JSON.parse(JSON.stringify(cheap.toJson()))))` counts the
same 3 books as `books.count(cheap)`.

## 11. A search index

The books are searched by the words of their titles, and a listing pages through them without a total. A search
engine does this well, so the same books go into an index. The index is written from SQL: PostgreSQL stays the
truth, and the index holds a copy shaped for searching, here with the author's name copied into each book.

The search part uses `wdc-persistence-elastic`, on [Elasticsearch](https://www.elastic.co/elasticsearch) 9 on a
Node server, or on [Orama](https://github.com/oramasearch/orama) in the browser with `wdc-persistence-orama`. The
code is the same; only the executor changes.

```bash
pnpm add wdc-persistence-elastic @elastic/elasticsearch   # on a Node server
pnpm add wdc-persistence-elastic wdc-persistence-orama   # or: in the browser
```

### The document and its contract (model)

The document is a bean like the others. Its contract takes the same `BookCriteria`, so a screen builds one filter
and sends it to either repository:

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

### The mapping (back end)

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

### The repository (back end)

Conditions and orderings work as in step 6, with `EsCriterionTranslator` in place of `CriterionTranslator`. A
criterion the index cannot answer is refused, rather than ignored:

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

### Writing the index from SQL (back end)

The index is filled by reading the rows with a projection, author's name included, and writing them in one bulk:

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

### The wiring (back end)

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
it cannot do the same way: text patterns (`LIKE`), ranges over keywords, criteria inside nested lists, parent-child
relations and most aggregates. See the [README of `wdc-persistence-orama`](../libs/persistence-orama/README.md).

### The search use cases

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

The same criteria run on the SQL repository, which answers with `wdc_words(title) @@ wdc_words_query($1)`. That
needs the functions of `wordsDdl()` and, on PGlite, the `unaccent` extension:

```ts
import { unaccent } from '@electric-sql/pglite/contrib/unaccent'
import { wordsDdl } from 'wdc-persistence-sql'

const db = await PGlite.create({ extensions: { unaccent } })
await db.exec(wordsDdl())
```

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
counts, the blank first. Each field of a panel leaves out its own filter, with `Criteria.without`, or it would offer only
the value already chosen:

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

- **Ambient values** (a language, a reference day) that reach every query:
  [Ambient values](../libs/persistence-sql/README.md#ambient-values), and the lab's
  [Read in a language, on a day](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=ambient&ch-run=read).
- **Joins on demand**, for orderings and filters on other tables:
  [Joins on demand](../libs/persistence-sql/README.md#joins-on-demand).
- **Filtered relations**, value lists, JSON fields, aggregates and owned lists: the
  [README of `wdc-persistence-sql`](../libs/persistence-sql/README.md).
- **Transactions**: the propagations, rollback-only, `afterCommit`, and what a single session changes, in the
  READMEs of [`wdc-persistence-node`](../libs/persistence-node/README.md) and
  [`wdc-persistence-pglite`](../libs/persistence-pglite/README.md).
- **Searching further**: relations between documents (nested lists, parent-child, references and semi-joins),
  aggregates and the index mapping, in the [README of `wdc-persistence-elastic`](../libs/persistence-elastic/README.md),
  and the lab's [Search](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=search) chapter.
- **A complete application**: the lab's [model](../apps/persistence-lab/model/src) and
  [back end](../apps/persistence-lab/backend/src), with six tables and a mapping of every field kind, and the store in
  `libs/persistence-sql/src/test-fixtures`.
