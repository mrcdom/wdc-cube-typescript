# The persistence architecture on SQL

How `wdc-persistence-sql` answers the repository contracts on PostgreSQL: a read, the JSON the database builds, and a
write. The pieces it works with (beans, projections, criteria, repositories, transactions) are described in
[the persistence architecture](persistence-architecture.md), and [the usage guide on SQL](persistence-guide-sql.md)
builds an application on them. The lab's
[SQL track](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=fields) shows the statements.

## A read, step by step

```ts
const books = await repos.books.fetch(
  new BookCriteria()
    .withOrderBy('TITLE')
    .withProjection({ id: PV.i64, title: PV.str, author: { id: PV.i64, name: PV.str } }),
  0,
  10
)
```

1. **The repository** hands the projection, the translation of its criteria (a `WHERE`), the ordering and the slice
   to its mapping, a `JsonQuery`.
2. **The mapping** builds one statement. It selects only the fields the projection sets. The author goes beyond its
   key, so its table is joined, and its object built in the book's projection:

   ```sql
   SELECT (SELECT to_json(r) FROM (SELECT
             b1.id AS "id",
             b1.title AS "title",
             CASE WHEN b1.author_id IS NULL THEN NULL ELSE coalesce(
               CASE WHEN a4.id IS NULL THEN NULL
                    ELSE (SELECT to_json(r) FROM (SELECT a4.id AS "id", a4.name AS "name") AS r) END,
               (SELECT to_json(r) FROM (SELECT b1.author_id AS "id") AS r)) END AS "author"
           ) AS r)::text AS b_json
   FROM (SELECT b2.id AS _k1, b2.title AS _o1, b2.id AS _o2
         FROM book b2 ORDER BY _o1, _o2 LIMIT 10) k3        -- the slice, over the keys
   JOIN book b1 ON b1.id = k3._k1
   LEFT JOIN author a4 ON a4.id = b1.author_id
   ORDER BY k3._o1, k3._o2
   ```

   - **The slice is cut first**, in a subquery that reads only the keys and the values the rows are ordered by. Only
     the rows that stay are projected, so the JSON of skipped rows is never built.
   - **Each row comes back as one JSON text** built by the database, shaped like the projection: a row whose column
     aliases are the keys, converted whole by `to_json`. Why this form, and what it was measured against, is in
     [How the JSON is built, and why](#how-the-json-is-built-and-why).
   - **A to-one relation** is a join of its table, whose JSON the row's projection builds: see
     [How a relation is read](#how-a-relation-is-read). In a read of one row (`limit: 1`) and inside a collection it
     is a correlated subquery instead. A relation projected by its key alone is built from the foreign key column,
     with no join.
   - **A collection** is a correlated subselect with its own criteria, ordering and slice, aggregated into a JSON
     array.
   - **Values are always bound parameters** (`$1`), never inlined, and identifiers are quoted. The one number in the
     text is the `LIMIT`, the size of the page, and a list of values is one array parameter (`= ANY($1)`): see
     [Statements are prepared](#statements-are-prepared).
3. **The executor** sends the statement. `DataGuard` checks it on the way, and the transaction package runs it on the
   current transaction's session, or on its own when there is none, as a prepared statement.
4. **The rows are parsed** into beans of the projection's shape: dates become `Date`, decimals keep their exact text,
   and binary values arrive as Base64 and become `Uint8Array`.

There is one statement per read, however many relations and collections the projection asks for. `fetchAndCount`
adds the total to that same statement, as a scalar subquery that PostgreSQL runs once:
`(SELECT count(*) FROM book b1 WHERE …) AS _total`.

### Joins on demand

An ordering by another table's column, or a filter on a sum over a child table, would cost one subquery per row if
it were written as a correlated subquery. A `JsonJoin` declares such a join once. A column getter, a condition or an
ordering asks for it with `ctx.join(t, JOIN)`, and it is added only to the statements that use it, whether that is
the page, the slice, the count or an aggregate. A list ordered by name never reads the table that a list ordered by
category needs.

### How a relation is read

A to-one relation asked beyond its key, in the rows of a list or a page, is a join of the related table that brings
its columns: `LEFT JOIN author a4 ON a4.id = b1.author_id`, the clause with the related entity's conditions
(`applyConditions`, the criteria of a filtered relation). Its object — its fields, its derived values, its
collections, and its own relations, joined after it and correlated with its alias — is built in the projection of
the row that contains it, after the join, once per row returned. The related key tells the cases apart: a null
foreign key reads the relation as absent, a missing related row reads the key from the row's own columns.

It used to be a lateral subquery that built the JSON: `LEFT JOIN LATERAL (SELECT <json> FROM author … ) ON TRUE`.
PostgreSQL pulls it up into a plain join, and the JSON, a value of the nullable side, becomes a placeholder computed
at the scan of the related table — for every row of that table, under a hash join. A month of a clinic's visits (927
rows, each with its pet and the pet's customer) built the pet's JSON 3600 times, once per pet of the table:

| Form | PostgreSQL 19 | PGlite |
| --- | --: | --: |
| Lateral subquery building the JSON | 27.6 ms | 37.1 ms |
| Join of the columns, JSON in the row's projection | 25.3 ms | 32.6 ms |
| The same, prepared (see below) | 23.9 ms | 32.0 ms |

Times through the pet shop's API, the means of interleaved runs.

The cost of the lateral form follows the size of the related table; the cost of the join follows the rows returned.
So the join loses where a list reads most of a small related table: 5000 rows with a relation to 60 units build 5000
objects instead of 60 — 12.1 → 13.8 ms on PostgreSQL, 19.4 → 21.9 ms on PGlite. A page of 50 ties.

A relation keeps the lateral subquery when its clause asks for joins of the related table (`ctx.join`), which a join's
`ON` could not reach, or when the related table has no primary key. Two reads keep correlated subqueries, measured
again with the joins: a read of one row (`limit: 1`, as `fetchById`), where planning the joins costs more than it
saves (a tie on PostgreSQL, 1.01 → 1.26 ms on PGlite), and the elements of a collection, whose subquery runs once per
parent row (5000 elements: 13.8 → 18.6 ms on PostgreSQL, 25.3 → 36.5 ms on PGlite as joins).

### Statements are prepared

The statements of a read are the same text every time a screen asks for them, with other values. The executors of
`wdc-persistence-node` (`PgConnectionPool`) and `wdc-persistence-pglite` (`PgliteTransactionService` given the PGlite
database, or a `PreparedPgliteSession`) send each query and write as a named prepared statement of the session: parsed
and analysed once, and planned once where PostgreSQL's generic plan wins — its own choice after five executions
(`plan_cache_mode = auto`). Nothing changes for the repositories.

- **One cache per session**, at most 200 statements (the least recently used is closed with the protocol's `Close`).
  A statement whose result type changed under it (`cached plan must not change result type`, after DDL) or that the
  session lost is prepared anew, outside a transaction; inside one the error aborts it, as any error does.
- **The text does not depend on the values.** A list of values is one array parameter (`x = ANY($1)`, the form
  PostgreSQL makes of `IN` anyway), so 1 or 7 ids share a statement. The `LIMIT` is written in the text: bound, the
  generic plan takes it for a tenth of the rows, and read a page of a thousand sales through nested loops, 6% to 9%
  slower than its custom plan; written, the generic plan is right, or PostgreSQL keeps the custom one.
- **The generic plan.** Measured statement by statement on the pet shop, unnamed against prepared: a month of visits
  19.5 → 16.2 ms (the generic plan; forcing custom plans, 19.7), a week 5.9 → 4.6, reads of one row 0.7 → 0.4 ms
  (PostgreSQL 19), and 0.5 → 0.1 ms on PGlite. Forcing custom plans kept only the parse: the default stays.
- **Poolers.** A pooler that hands a client a different session per transaction (PgBouncer in transaction or statement
  mode) must keep the prepared statements itself — PgBouncer 1.21 and later with `max_prepared_statements` — or the
  pool is built with `new PgConnectionPool(pool, { preparedStatements: false })`. It is configuration of the
  infrastructure, not of the repositories.

Through the pet shop's API on PostgreSQL 19, a read of one visit went from 1.40 to 0.94 ms, a week of visits from
8.8 to 7.0, the dashboard from 26.7 to 24.2; on PGlite, with a prepared session, a read of one visit from 0.96 to 0.29
ms and the dashboard from 53.3 to 45.7.

## How the JSON is built, and why

Every read ends with the database turning rows into JSON text, so the form of that expression is paid for on every
row of every read. It has to meet six requirements:

1. **Any number of fields.** A projection may ask for every column of a wide table, plus its relations.
2. **Exact values.** A decimal must reach the reader with its digits as stored (`2.50`, not `2.5`), dates and instants
   in ISO form, and binary values as Base64.
3. **Nesting without re-parsing.** A relation or a collection goes into its parent's object. If it arrived as text,
   the database would have to parse it again to embed it.
4. **Bound values in place.** A collection with its own criteria carries parameters (`$3`). They must stay in the
   order the statement is rendered.
5. **Speed.** The expression runs once per row read, and once per element of each collection.
6. **Readable SQL.** The statement is what a developer reads in a log or in the lab to understand a read.

### The technique

Each object is a row whose column aliases are its keys, converted whole by `to_json`:

```sql
(SELECT to_json(r) FROM (SELECT b1.id AS "id", b1.title AS "title", j4.a_json AS "author") AS r)
```

- **Any number of fields:** a row may have 1664 columns.
- **Exact values:** a `numeric` goes into the row as its text (`(t.price)::text`), a JSON string with its stored
  digits, so the row is read by the native `JSON.parse` with no digit lost. Dates and instants are in ISO form. Binary
  values are converted with `encode(…, 'base64')` before they go into the row.
- **Nesting:** objects, collections (`json_agg`) and value lists stay values of type `json` inside the statement. A
  relation goes into its parent as JSON. Only the column the application reads is turned into text (`::text`), so the
  driver hands the library the text.
- **Bound values:** each value is rendered where it stands, in the same pass as the rest of the statement.
- **Speed:** `to_json` of a row looks up the type of each column once and writes the object in one pass. The
  measurements are below.
- **Readable SQL:** each key sits next to its value, as in any `SELECT`.

### What it was measured against

The time to build the JSON on PostgreSQL 19, over 200 000 rows, 15 interleaved runs per form, median. Each figure is
relative to the form the library used before, where each value was converted on its own and the texts were joined
(`'{' || array_to_string(array['"id":' || coalesce(to_json(t.id)::text, 'null'), …], ',') || '}'`):

| Form | Flat row | With a to-one relation | Collections |
| --- | --: | --: | --: |
| `to_json` of a row (the technique) | −21% | −17% | −7% |
| `JSON_OBJECT('id': …)` (PostgreSQL 16+) | 0% | +7% | −1% |
| `json_build_object('id', …)` | +4% | +11% | +1% |
| `to_jsonb` of a row | +31% | +49% | +9% |
| `jsonb_build_object`, `JSON_OBJECT … RETURNING jsonb` | +47% | +66% | +19% |

Why each alternative lost:

- **Joining the texts of each value** (the form used before) meets the requirements and is faster than
  `json_build_object`. But it calls `to_json` once per field and then glues the pieces together, which makes it 7% to
  21% slower than converting the row, and it is the hardest of the forms to read.
- **`json_build_object`** is the obvious choice for readability, but it takes two arguments per field, and PostgreSQL
  caps a function call at 100 arguments (`FUNC_MAX_ARGS`, `SHOW max_function_args`). The cap is fixed when PostgreSQL
  is compiled, so a projection is limited to 50 fields. Switching to another form above 50 fields would have given two
  shapes of SQL to test and to read, and it was slower anyway.
- **`JSON_OBJECT`**, the SQL standard constructor, has no argument cap and reads well. It is slower with relations and
  needs PostgreSQL 16, which leaves out YugabyteDB.
- **The binary `jsonb` forms** are the slowest. They build a binary value, sort and deduplicate its keys, and are then
  turned back into text to be sent: the driver receives JSON as text in any case. `jsonb` pays off for storing and
  querying JSON, not for building it once to send.

Through the whole library, sending the rows and parsing them in JavaScript take most of the time. Pages of 1000 rows
with a relation, and units with their customers, came 4% to 5% faster with the same beans.

### Where the other form remains

Two cases fall back to converting each value on its own and joining the texts, read back as `json`:

- **A key longer than 63 bytes in UTF-8.** PostgreSQL cuts a longer column alias, with only a notice, so the key
  would come out changed.
- **The row of an aggregate.** Inside the row's own `SELECT`, an aggregate belongs to that `SELECT`: `count(*)` would
  count the one row instead of the group. The aggregate asks for this form with `jsonObject(entries, { aggregates:
  true })`.

The suite of `wdc-persistence-sql` covers both forms. The fallback also runs on every aggregate test.

## A write, step by step

```ts
const old = await repos.books.fetchById(1)
await transactions.required(() => repos.books.update({ ...old, price: '35.00' }, old))
```

1. **The use case** opens a transaction. Nested `required` calls join it.
2. **The repository** compares the new bean with the old one, field by field, over the projection
   (`Repository.changed`). Only the fields that changed reach the statement:
   `UPDATE book SET price = $1 WHERE book.id = $2`. The same update a second time sends nothing and answers `false`.
3. **An owned list**, such as the lines of an order or the notes of a product, is written with `diffChildren`. It
   compares the stored list with the new one, position by position or by key, updates the positions that changed,
   inserts the new tail in one statement and deletes the rest. Columns the item does not carry, such as a text in
   another language, keep their values.
4. **A database error**, such as a duplicate key, comes back from `DataGuard` as a `ConstraintViolationException`.
   The transaction rolls back, even if a caller inside it catches the error.


### Errors

`DataGuard.wrap(executor)` refuses values no column can hold (NaN, unpaired surrogates) before they reach the
database, and turns the database's errors into the domain's exceptions: a unique or foreign key violation becomes a
`ConstraintViolationException`, and a text too long for its column an `InvalidRequestException`.

## Design decisions

- **The database builds the JSON.** One round trip per read, however deep the projection. The library does not
  stitch rows together in memory.
- **Each object is a row converted by `to_json`.** It has no limit on fields, keeps exact values, nests without
  parsing again, and was the fastest form measured, ahead of `json_build_object`, `JSON_OBJECT` and the binary
  `jsonb` forms. See [How the JSON is built, and why](#how-the-json-is-built-and-why).
- **A relation's JSON is built once per row returned.** Its table is joined for its columns; the object is built
  after the join, not for every row of the related table. See [How a relation is read](#how-a-relation-is-read).
- **Statements are prepared.** Each session parses a statement once and reuses its plan where the generic plan wins;
  the text of a statement depends on its shape only. See [Statements are prepared](#statements-are-prepared).
- **The slice is cut over the keys.** A costly sort value, such as a subquery or a joined table, is computed for the
  rows the slice reads, and the JSON only for the rows that stay.
- **The total comes in the same statement.** It is a scalar subquery rather than a window function or a shared CTE.
  Measured over a million rows, it is never slower than two statements, and the alternatives that read the rows once
  for both are up to ten times slower whenever an index can serve the page. The numbers are in the
  [README of `wdc-persistence-sql`](../libs/persistence-sql/README.md#fetching-order-slice-ambient-and-executor).
