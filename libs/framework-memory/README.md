# wdc-framework-memory

In-memory persistence for the WDC framework. Repositories written against `wdc-framework-domain` work the same way in a
browser or service worker, with no SQL underneath. It is the in-memory counterpart of `wdc-framework-sql`: queries are
declared the same way and answer the same `Criteria`, projections, orderings, slices and `RowCap` rules. A shared
conformance suite checks that both backends behave alike (see [the correspondence](#sql--memory-correspondence)).

- **`MemoryTable<Row, K>`**: rows by primary key, in insertion order. Rows are copied on the way in. Writes support
  insert, `insertAll` (a multi-row insert, checked as a whole before any row is written), update, patch and delete,
  with undo inside transactions. Also: indexes built on demand, unique constraints,
  a version counter, a sequence (`nextId`), plus `load`, `snapshot` and `replay` to restore from a journal.
- **`MemoryQueryBuilder<Bean, Row>` → `MemoryQuery`**: the declarations of the SQL `JsonQueryBuilder`.
  - Fields: `addI64/addI32/addF64/addDec/addStr/addBit/addEnm/addOdt/addLdt/addDate/addBin/addJson(name, (r) => r.column)`
    — the short form, over the bean property of the same name — or `(name, get, set, column)`; `addField` for a kind
    chosen at run time; `addValueListField` (a list of values of a child table, ordered — the SQL
    `json_agg(column ORDER BY …)`).
  - Relations: `addBeanField` (1:1, with the `MemoryRelationKey` and the criteria of a filtered projection),
    `addBeanListField` and `addBeanSetField` (1:N, using the criteria, ordering and slice carried by the projected
    collection) — to a `MemoryQuery`, with the related entity's conditions given explicitly (`QUERY.applyConditions`).
  - Also `lazy`, `setOrdering`, `setProjectionCheck`.
  - Criteria are matched by criterion **name**, through `addCriterion`, `addKeyCriterion` (the primary key: an
    `EQ`/`IN` looks the rows up by key), `addCriterionAny` or `addCriterionCondition`.
  - `fetch`, `fetchOne`, `count`, `rows` return copies and take `{ ambient }`; `aggregate(spec)` is a `GROUP BY` over
    the mapping, with the SQL `Measure`s.
- **`diffChildren({ table, oldRows, newItems, write })`**: writes an owned list as a positional diff.
- **`MemoryCriterionTranslator`**: SQL semantics for every `Operator`. Comparisons with `NULL` are never true.
  `EQ`/`NE` null mean `IS NULL`/`IS NOT NULL`. `IN []` matches nothing. `LIKE`/`ILIKE` use `%`, `_` and the `\`
  escape. Disjunctive fields and `anyOf` groups are supported.
- **`MemoryOrder`**: sort keys (`asc`, `desc`). Nulls sort as in PostgreSQL: last when ascending, first when
  descending.
- **`MemoryTransactionService`**: implements `TransactionService` with every propagation, following the Java
  `TransactionScope` semantics. That covers participant doom (`TransactionSystemException`), `setRollbackOnly`,
  `afterCommit` on the physical transaction, and `requiresNew` suspension. It also adds rollback through an undo log
  and an `onCommit(changes)` journal hook.
- **`wdc-framework-memory/conformance`**: the store example (`User`, `Product`, `Purchase`, `PurchaseItem`, their
  criteria and abstract repositories) and `storeConformance(factory)`, a list of named async checks.

It uses no Node APIs.

## Usage

```ts
import { ProjectionValues } from 'wdc-framework-domain'
import { MemoryOrder, MemoryQueryBuilder, MemoryTransactionService } from 'wdc-framework-memory'

interface Product {
  id?: number
  name?: string
  price?: number
}
interface ProductRow {
  id: number
  name: string | null
  price: number | null
}

// Each commit is persisted before the transaction resolves; if this rejects, the memory rolls back.
const tx = new MemoryTransactionService({ onCommit: (changes) => idb.append(changes) })
const products = tx.table<ProductRow>('product', (r) => r.id)
products.load(await idb.readAll('product')) // start from the persisted state

// prettier-ignore
const PRODUCT = new MemoryQueryBuilder<Product, ProductRow>()
  .setTable(products)
  .setOrdering((c) => [MemoryOrder.asc<ProductRow>((r) => r.id)])
  .addI64('id',    (r) => r.id)
  .addStr('name',  (r) => r.name)
  .addF64('price', (r) => r.price)
  .addKeyCriterion('productId', (r) => r.id)
  .addCriterion   ('name',      (r) => r.name)
  .addCriterion   ('price',     (r) => r.price)
  .build()

// In a repository:
const PV = ProjectionValues.INSTANCE
const cheap = PRODUCT.fetch(criteria, { id: PV.i64, name: PV.str }, { offset: 0, limit: 20 })
await tx.required(async () => {
  products.insert({ id: products.nextId(), name: 'Tea', price: 4.25 })
})
```

`src/__tests__/memoryStore.ts` is a complete example: the four store repositories, with relations in both directions,
criteria that are not columns, update/delete rules, projection checks, a value list, aggregates and an owned list.

## Ambient values

A mapping is usually static (`static QUERY = new MemoryQueryBuilder<…>()…build()`), shared by every request — and by
every database, when one worker serves several. What a request changes (its database, its language, the reference day
of a derived field) are the query's **ambient values**: the `QueryAmbient` interface of `wdc-framework-domain`, which
the application augments once for both backends, given per call (`{ ambient }`, as on the SQL side) and read by the row
source, every column getter, every criterion condition and the ordering from the context they receive (`ctx.ambient`).
The relations of the query run with the same values.

```ts
declare module 'wdc-framework-domain' {
  interface QueryAmbient {
    readonly db: MemoryDb
    readonly locale: Locale
    readonly day: string
  }
}

// prettier-ignore
static readonly QUERY = new MemoryQueryBuilder<Customer, CustomerRow>()
  .setTable((ctx) => ctx.ambient.db.customers)
  .setOrdering((criteria, ctx) => [MemoryOrder.asc((r) => translated(r, 'name', ctx.ambient.locale))])
  .addStr('name',      (r, ctx) => translated(r, 'name', ctx.ambient.locale))
  .addEnm('situation', SITUATIONS, (r, ctx) => situationOf(r, ctx.ambient.day))
  .addCriterionCondition('overdue', (criterion, ctx) => (r) => r.dueDay < ctx.ambient.day)
  .build()

// In the repository:
QUERY.fetch(criteria, projection, { offset, limit, ambient: { db: this.db, locale: this.locale, day } })
```

A memory query is synchronous: the values are held for the duration of the call only, so two requests never see each
other's. `MemoryQueryContext.current()` gives the running context to a helper called from a getter. Reading
`ctx.ambient` in a query asked without one throws (`ctx.hasAmbient()` tells); a static source keeps working without.

## JSON fields and value lists

- `addJson(name, column, sentinel = {})`: the value read is `jsonCopy(value)` — a deep copy normalized as a `jsonb`
  column returns it (a `Date` becomes ISO text, an `undefined` property disappears, a non-finite number becomes `null`).
  Store it with `jsonCopy(value)` too, so the row holds what SQL would hold.
- `addValueListField(name, { table, value, kind?, where, orderBy? })`: the `value` of each child row related by
  `where` (a `MemoryJoin`), ordered by `orderBy` (a column, ascending, or sort keys); null values are left out; no child
  row is `[]`. Projected by a non-empty list (`[PV.i64]`); not in `newProjectionBean` (as the collections).

```ts
qb.addValueListField('productIds', { table: items, value: (r) => r.productId, kind: 'i64', where: { parent: (r) => r.id, child: (r) => r.purchaseId }, orderBy: (r) => r.pos })
```

## Relations: criteria, null keys and missing rows

- **Criteria on a 1:1 relation.** `ProjectionValues.filtered(bean, criteria)` (`criteriaOf` in `wdc-framework-domain`)
  attaches the related entity's criteria to the relation's projection. The query then returns only the rows whose
  related row matches them, translated by the relation's `conditions` (the SQL `EXISTS`) — typically the related
  query's own criterion mappings, `QUERY.applyConditions`; a relation registered without conditions applies none of
  them, and only requires a related row, as an empty criteria does. The same goes for the criteria a collection
  carries. The key-only shortcut is not taken for a filtered relation. A filtered
  relation inside a collection's item projection filters the items the same way; inside a 1:1 relation, the related
  row. `count(criteria, { projection })` and `rows(criteria, projection)` take the projection for the same filter.
- **`MemoryRelationKey`**: a row with a null key column (any of them) has **no** related bean (the field stays unset).
  A key that points to no row (a loose reference, a row deleted without a foreign key) gives the related bean **with
  its key** even when the projection asks for more.

## Aggregates

```ts
const totals = ITEM.aggregate({
  groupBy: { productId: (r) => r.productId }, // a field of the mapping by name, or an expression of the row
  measures: {
    items: Measure.count(),
    amount: Measure.sum('amount'),
    total: Measure.sum((r) => r.price * r.amount, { scale: 2 }), // rounded as NUMERIC(…, 2)
    cheapest: Measure.min('price'),
    dearest: Measure.max('price')
  },
  where: criteria, // or (row) => boolean
  having: (r) => (r.items as number) > 1,
  orderBy: [{ by: 'total', desc: true }]
}, { ambient })
// [{ productId: 1, items: 2, amount: 3, total: 31.5, cheapest: 10.5, dearest: 10.5 }, …]
```

The spec and the result are those of the SQL `JsonQuery.aggregate`, with the same semantics (see the correspondence
below).

## Owned lists: `diffChildren`

```ts
diffChildren({
  table: events,
  oldRows: events.filter((r) => r.visitId === visit.id).sort((a, b) => a.pos - b.pos),
  newItems: visit.events,
  write: (event, i, old) => ({ id: old?.id ?? events.nextId(), visitId: visit.id, pos: i + 1, kind: event.kind })
}) // { inserted, updated, deleted }
```

Position by position: a changed row is **patched** (the columns the new row does not carry — the translations of the
other languages — are kept), an equal one is left alone, the new positions are inserted (`insertAll`) and the missing
ones deleted (first). Every write goes through the table: journaled, and undone with the transaction.
`changed(newRow, oldRow)` overrides the comparison.

## SQL ↔ memory correspondence

A repository written for SQL has a memory twin of the same shape: the same mapping declarations, the same options, the
same results. What differs is only where the data is (a table instance and its columns, or a stored row and its
properties) and who translates the criteria (the SQL repository, in its where clause; the memory mapping itself).

| Feature | `wdc-framework-sql` | `wdc-framework-memory` |
| --- | --- | --- |
| Builder | `new JsonQueryBuilder<Bean, Table>()`, `setAlias`, `setTableFactory`, `setExecutor` | `new MemoryQueryBuilder<Bean, Row>()`, `setTable(table)` or `setTable((ctx) => table)` |
| Field, short form | `.addI64('id', (t) => t.ID)` | `.addI64('id', (r) => r.id)` |
| Field, long form | `.addI64('id', get, set, (t, ctx) => t.ID)` | `.addI64('id', get, set, (r, ctx) => r.id)` |
| Kinds | `addI64/I32/F64/Dec/Str/Bit/Odt/Ldt/Date/Bin/Json` | the same |
| Enum | `addEnm('status', values, column)`; long: `(fn, get, set, sentinel, parser, column)` | `addEnm('status', values, column)`; long: `(name, get, set, column, sentinel)` |
| A kind chosen at run time | `addScalar(fn, get, set, JsonValueKinds.x, sentinel, column)` | `addField(name, get, set, column, sentinel)` |
| Value list | `addValueListField('ids', { table, value, kind, where: (cq) => cq.child.FK.eq(cq.parent.ID), orderBy: (t) => t.POS })` | `addValueListField('ids', { table, value, kind, where: { parent: (r) => r.id, child: (r) => r.fk }, orderBy: (r) => r.pos })` |
| To-one relation | `addBeanField('user', USER, (cq) => cq.child.ID.eq(cq.parent.USER_ID), applyUserConditions, (k) => k.addI64('id', (t) => t.USER_ID))` | `addBeanField('user', USER, { parent: (r) => r.userId, child: (r) => r.id }, USER.applyConditions, (k) => k.addI64('id', (r) => r.userId))` |
| Collections | `addBeanListField` / `addBeanSetField('items', ITEM, join, conditions?)` | the same |
| Relation short form | `(name, query, join, conditions?, key?)`: the related `JsonQuery` | `(name, query, join, conditions?, key?)`: the related `MemoryQuery` |
| Criteria of a relation | explicit: `conditions` — typically the related repository's `applyConditions(cq)` (`cq.criteria`); omitted, none | explicit: `conditions` — typically the related query's `applyConditions` (its criterion mappings); omitted, none |
| Criteria of the root | the repository's where clause (`CriterionTranslator`) | `addCriterion`, `addKeyCriterion`, `addCriterionAny`, `addCriterionCondition` |
| Ambient values | `QueryAmbient` of `wdc-framework-domain`; `{ ambient }` per call; `ctx.ambient` in the callbacks | the same |
| Fetch | `fetch(prj, where, { orderBy, offset, limit, key, ambient, executor })` | `fetch(criteria, prj, { offset, limit, ambient })` (order: `setOrdering`; `RowCap` applied) |
| Count | `fetchCount(where, { projection, ambient, executor })` | `count(criteria, { projection, ambient })` |
| Aggregate | `await Q.aggregate({ groupBy, measures, where, projection, having, orderBy }, { ambient, executor })` | `Q.aggregate({ groupBy, measures, where, projection, having, orderBy }, { ambient })` |
| Aggregate `where` / `having` | a `WhereClause` / `(exprs) => Condition` | the criteria or `(row) => boolean` / `(result) => boolean` |
| Measures | `Measure.count/countDistinct/sum/avg/min/max(over, { kind, scale })` | the same |
| Aggregate result | `[{ <group keys>, <measures> }]`, flat, ordered by the group keys | the same |
| Owned list | `await diffChildren(executor, { table, ownerColumn, ownerKey, positionColumn` or `key, oldItems, newItems, write, changed?, batchSize? })` | `diffChildren({ table, oldRows, newItems, write, changed? })` |
| Owned list result | `{ inserted, updated, deleted }` | the same |
| Multi-row insert | `insertInto(t).values(items, (row, item, i) => …)` | `table.insertAll(rows)` |
| Composite key | `row(a, b).in(…)`; the `key` fetch option | keys are plain values |
| Lookup by key | the database's index | `addKeyCriterion` (`RowSource.get`) |
| Child query accessors | `cq.child`, `cq.parent` (`getChildTable()`, `getSuperTable()`) | `{ parent, child }` of the join |

The same semantics on both sides, checked by the shared conformance suite:

- A relation whose key column is null (any of them) has **no** bean; a key that points to no row (a loose reference)
  gives the bean **with its key**, also when the projection asks for more.
- A relation projected with `ProjectionValues.filtered(bean, criteria)` keeps only the rows whose related row matches
  them — in `fetch`, in `count`/`fetchCount` given the projection, in `aggregate` given the projection, and inside a
  collection.
- A value list leaves null values out, gives `[]` with no child row, and is projected by a non-empty list (`[PV.i64]`),
  as the collections — never by `newProjectionBean`.
- Aggregates: `count` counts rows; the other measures ignore nulls and are `null` over none; `avg` is a number; a `sum`
  over a decimal (`addDec`, or `kind: 'dec'`) is exact text; `scale` rounds a `sum`/`avg`. With group keys, one result
  per group (a null key is a group of its own), none over no row; without, one result even over no row. Ordered by the
  group keys ascending (nulls last) unless `orderBy` says otherwise (descending: nulls first).
- `diffChildren` updates the changed positions, inserts the new ones, deletes those past the new length; a column the
  new row does not write keeps its value.

Left apart on purpose: SQL `fetch` takes a where clause (the repository translates the criteria) where memory takes the
criteria (the mapping translates them); SQL addresses an owned list's rows by owner and position (or key) and writes
columns, memory is given the stored rows and returns whole rows; a to-one join that matches two rows repeats the parent
row in SQL (a lateral join) and takes the first in memory; text orders by the column's collation in SQL and by code
unit in memory (`COLLATE "C"` makes them meet).

## Declaring a mapping

A mapping is read far more often than it is written, so each field and each relation fits on **one line**, and the
block is kept out of Prettier with `// prettier-ignore`, its arguments aligned in columns:

```ts
// prettier-ignore
static readonly QUERY: MemoryQuery<Purchase, PurchaseRow> = new MemoryQueryBuilder<Purchase, PurchaseRow>()
    .setTable(purchases)
    .setOrdering((c) => PurchaseRepository.orderingOf(c))
    .addI64('id',      (r) => r.id)
    .addLdt('buyDate', (r) => r.buyDate)
    .addKeyCriterion('purchaseId', (r) => r.id)
    .addCriterion   ('userId',     (r) => r.userId)
    .lazy((qb) => qb
        .addBeanField    ('user',  UserRepository.QUERY,         { parent: (r) => r.userId, child: (r) => r.id },         UserRepository.QUERY.applyConditions,         (k) => k.addI64('id', (r) => r.userId))
        .addBeanListField('items', PurchaseItemRepository.QUERY, { parent: (r) => r.id,     child: (r) => r.purchaseId }, PurchaseItemRepository.QUERY.applyConditions))
    .build()
```

- **Fields**: the short form `addXxx(name, column)` reads and writes the bean property of the same name; the name is
  type-checked (it must be a property of the bean holding the field's type). The long form
  `addXxx(name, get, set, column)` stays for a property of another name or a computed one.
- **Enums**: `addEnm(name, values, column)` — the values (`['OPEN', 'CLOSED'] as const`, `Object.values(Status)`); the
  first is the projection sentinel.
- **Relations**: `addBeanField(name, query, join, conditions?, key?)`, `addBeanListField(name, query, join,
  conditions?)`, `addBeanSetField(name, query, join, conditions?)` — the other side's query, the correlation, and the
  related entity's conditions (`QUERY.applyConditions`, a `MemoryRelationConditions`) written on the same line:
  omitted, none apply (pass `null` to skip them and give a `key`). The long forms take them too:
  `(name, get, set, query, join, conditions?, key?)`.
- **`lazy((qb) => qb.addBeanField(…).addBeanListField(…))`** registers the relations of mappings that refer to each
  other on first use. A mapping that refers to itself (directly or through another) needs its type written
  (`const PRODUCT: JsonQuery<Product, EnProduct> = …`), as any self-referring TypeScript constant.

## Performance notes

- `IN` looks its values up in a `Set` (by content for dates and bytes) when they are all of one kind; mixed kinds keep
  the linear comparison and its rules. On a 5000-row table, an `IN` of 1000 values went from 7.8 ms (numbers) and
  44 ms (text) to about 0.2 ms.
- An `EQ`/`IN` on the criterion declared with `addKeyCriterion` reads the rows by key (`RowSource.get`) instead of
  scanning, when the query has an ordering: an `IN` of 10 keys over 5000 rows, 0.3 ms → 0.003 ms.
- The root query's slice is cut before projecting (the rows it skips are never projected), and a relation's
  conditions are computed once per query run, not once per row.
- The SQL-only gaps have no memory counterpart: slicing over a composite key (memory slices the matched rows
  directly), JSON parsing, and joins instead of correlated subselects (a to-one relation is an index lookup).

## Tracking the current transaction

Browsers have no `AsyncLocalStorage`, so the service keeps a single flow. That flow is a stack of frames:
`requiresNew` pushes a new transaction over the suspended one, and `notSupported` pushes an empty frame. The top of the
stack is the current transaction.

- A `required` or `requiresNew` started while no flow is running waits in a queue. It then holds the queue until it
  ends, including its after-commit tasks, so only one transaction runs at a time.
- Anything called while that flow runs is treated as part of it.

A request handler that awaits between two transactions needs to hold the queue for the whole request. Otherwise
another flow could start in the gap. To prevent that, route each request through `exclusive`:

```ts
self.addEventListener('fetch', (event) => event.respondWith(tx.exclusive(() => route(event.request))))
```

`exclusive` is not reentrant.

There is no MVCC. A transaction started with `requiresNew` sees the rows of the suspended transaction. If it writes a
row the suspended one wrote, it gets a `TransactionConflictException` (on a database, that would be a lock wait that
never ends).

Writes made outside any transaction apply at once and are journaled on their own, but nothing awaits them.

## Conformance suite

```ts
import { storeConformance } from 'wdc-framework-memory/conformance'

for (const check of storeConformance(() => createStore())) it(check.name, () => check.run())
```

`createStore()` must return an **empty** store: `{ users, products, purchases, purchaseItems, transactions }`. Each
check seeds its own data through the repositories. The rules every backend must keep are documented on the abstract
repositories in `conformance/store.ts`. Text is compared by UTF-16 code unit (the `C` collation), so the seed data
sorts the same way under any collation; one check orders mixed-case and non-ASCII names, which a SQL backend passes
only with `COLLATE "C"` columns. Another check expects prices recorded as `NUMERIC(20, 2)` (`2.675` → `2.68`): a
memory repository rounds with `roundDecimal(value, 2)`, which rounds the shortest decimal text half away from zero,
as PostgreSQL does with the value a driver sends.

Every check runs and passes on memory, on PGlite and on PostgreSQL 19 (see `wdc-framework-sql`). The store example
holds what the checks of JSON fields, loose references, value lists, aggregates and owned lists need: a product's
`details` (a JSON document; on SQL `DETAILS JSONB`) and `replacement` (a reference with no foreign key; on SQL
`REPLACEMENTID BIGINT`), a purchase's `productIds`, `PurchaseRepository.replaceItems`, and
`PurchaseItemRepository.totalsByProduct` and `grandTotal` (see `conformance/store.ts`).

## Changelog

### Unreleased

Behavior changes:

- **A relation with a null key has no bean.** With a `MemoryRelationKey`, a row with a null key column (any of them)
  used to give `{}` when the projection asked only for the key; the field now stays unset. Callers that tested
  `relation?.id != null` keep working; callers that tested `relation != null` now see the truth.
- **A missing related row keeps the key.** A relation projected beyond its key used to stay unset when the key pointed
  to no row; it now gives the bean with the key.
- **The callbacks receive the query context** (`ctx`, with the ambient values): column getters as `(row, ctx)`, the
  row source as `(ctx)`, criterion conditions and orderings as their last argument. Existing one-argument functions are
  unaffected. `MemoryJoin`s do not receive it.
- **A relation applies the related criteria only through its `conditions`.** The criteria a collection or a filtered
  relation carries used to be translated by the related query's criterion mappings implicitly; they are now applied
  by the `conditions` written on the mapping (`QUERY.applyConditions`), and by none when it is omitted. The long forms
  take `conditions` before `key`: `addBeanField(name, get, set, query, join, conditions?, key?)`.
- `MemoryQuery` and `MemoryRelationKey` moved to their own modules (same exports from the package).

Added: the ambient values (`{ ambient }` on `fetch`, `fetchOne`, `count`, `rows`, `aggregate`; `QueryAmbient` of
`wdc-framework-domain`; `MemoryQueryContext`), `setTable((ctx) => source)`, `fetch(criteria, projection, { offset,
limit })` (the positional `offset, limit` still work), `count(criteria, { projection })`, the field short forms
(`addXxx(name, column)`, `addEnm(name, values, column)`) and the relation short forms (`addBeanField(name,
query, join, conditions?, key?)`, the related conditions explicit — `MemoryRelationConditions`,
`MemoryQuery.applyConditions`), `addJson`, `jsonCopy`, `addValueListField(name, spec)`,
relation criteria (`ProjectionValues.filtered`), `addKeyCriterion` and `RowSource.get`, `aggregate(spec)` with
`Measure` (the SQL measures and result), `diffChildren(spec)`, `MemoryTable.insertAll`, `valueKey`, `ValueKindName`,
the `MemoryRelationKey.addF64/addDec/addEnm/addBit/addOdt/addLdt/addDate/addBin` kinds; a `Set` for `IN`.

## License

MIT
