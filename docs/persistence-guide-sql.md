# The persistence libraries on SQL

This guide implements, on PostgreSQL, the repositories of the [shared model](persistence-guide.md): the beans
`Author` and `Book`, `BookCriteria` and `BookRepository`. It runs on a Node server or in the browser on
[PGlite](https://pglite.dev). Each step names the package its code comes from. The
[architecture document](persistence-architecture-sql.md#a-read-step-by-step) follows a read through the library, and the
lab's [SQL track](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=fields) runs every
feature with the SQL it sends.

The code in this guide was run as written, on PGlite. The SQL and the answers shown are what it produced.

## 1. Install

```bash
pnpm add wdc-persistence-domain wdc-persistence-sql
pnpm add wdc-persistence-node pg              # on a Node server
pnpm add wdc-persistence-pglite @electric-sql/pglite   # or: in the browser
```

## 2. The schema (back end)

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

The classes can be written for you from the database: `npx wdc-sql-tables --url … --schema public --out src/tables`
reads the catalog and writes a class a table, with a typed column a column, the primary key and the sequences — run it
again after each migration (see the README of `wdc-persistence-sql`). The DDL is yours to keep, in migrations or a
script:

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

## 3. Conditions and orderings (back end)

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

## 4. The mappings (back end)

A mapping declares, once, how each bean field reads from the table: one line per field, and the relations in `lazy`
because the two mappings refer to each other:

```ts
import { JsonQueryBuilder, type JsonChildQueryBuilder, type JsonQuery, type SqlExecutor } from 'wdc-persistence-sql'

let executor: SqlExecutor | undefined // set when the database opens (step 6)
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

## 5. The repositories (back end)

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

## 6. The wiring (back end)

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

## 7. The use cases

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
lateral join. The [architecture document](persistence-architecture-sql.md#a-read-step-by-step) shows it.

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

**Words.** `matchingWords` asks that each word start some word of the field, without regard to case or accents. On
SQL it is `wdc_words(title) @@ wdc_words_query($1)`, which needs the functions of `wordsDdl()` — plain SQL, no
extension, PostgreSQL 18 or later — and an index answers it:

```ts
import { wordsDdl, wordsIndex } from 'wdc-persistence-sql'

await db.exec(wordsDdl())
await db.exec(wordsIndex('ix_book_title_words', 'book', 'title'))
```

A folded pattern (`containingFolded('sao')`) is `wdc_fold(title) LIKE wdc_fold($1)`, with the same `wdc_fold`. A
trigram index of the folded text answers it, over the `pg_trgm` extension (on PGlite,
`@electric-sql/pglite/contrib/pg_trgm`):

```ts
import { foldIndex, trigramDdl } from 'wdc-persistence-sql'

await db.exec(trigramDdl())
await db.exec(foldIndex('ix_book_title_fold', 'book', 'title'))
```

The rule of a word is the domain's, so a search index finds the same books: see
[Words](persistence-guide-search.md#7-the-search-use-cases) in the search guide.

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
- **A search index beside the tables**, written from them after each commit:
  [the search guide](persistence-guide-search.md).
- **A complete application**: the lab's [model](../apps/persistence-lab/model/src) and
  [back end](../apps/persistence-lab/backend/src/sql), with six tables and a mapping of every field kind, and the store
  in `libs/persistence-sql/src/test-fixtures`.
