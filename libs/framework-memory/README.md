# wdc-framework-memory

In-memory persistence for the WDC framework. Repositories written against `wdc-framework-domain` work the same way in a
browser or service worker, with no SQL underneath. It is the in-memory counterpart of `wdc-framework-sql`: queries are
declared the same way and answer the same `Criteria`, projections, orderings, slices and `RowCap` rules. A shared
conformance suite checks that both backends behave alike.

- **`MemoryTable<Row, K>`**: rows by primary key, in insertion order. Rows are copied on the way in. Writes support
  insert, `insertAll` (a multi-row insert, checked as a whole before any row is written), update, patch and delete,
  with undo inside transactions. Also: indexes built on demand, unique constraints,
  a version counter, a sequence (`nextId`), plus `load`, `snapshot` and `replay` to restore from a journal.
- **`MemoryQueryBuilder<Bean, Row, Ctx>` → `MemoryQuery`**: the declarations of the SQL `JsonQueryBuilder`.
  - Fields: `addI64/addI32/addF64/addDec/addStr/addBit/addEnm/addOdt/addLdt/addDate/addBin(name, get, set, row => row.column)`;
    `addJson` (a JSON document, copied as `jsonb` gives it back); `addValueListField` (a list of values of a child
    table, ordered — the SQL `json_agg(column ORDER BY …)`).
  - Relations: `addBeanField` (1:1, with the `MemoryRelationKey` and the criteria of a filtered projection),
    `addBeanListField` and `addBeanSetField` (1:N, using the criteria, ordering and slice carried by the projected
    collection).
  - Also `lazy`, `setOrdering`, `setProjectionCheck`.
  - Criteria are matched by criterion **name**, through `addCriterion`, `addKeyCriterion` (the primary key: an
    `EQ`/`IN` looks the rows up by key), `addCriterionAny` or `addCriterionCondition`.
  - `fetch`, `count`, `rows` and `fetchOne` return copies; `withContext(ctx)` runs them with a context;
    `aggregate()` declares a `GROUP BY` over the mapping.
- **`diffChildren(table, current, items, { row })`**: writes an owned list as a positional diff.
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

const PRODUCT = new MemoryQueryBuilder<Product, ProductRow>()
  .setTable(products)
  .setOrdering((c) => [MemoryOrder.asc<ProductRow>((r) => r.id)])
  .addI64(
    'id',
    (b) => b.id,
    (b, v) => (b.id = v),
    (r) => r.id
  )
  .addStr(
    'name',
    (b) => b.name,
    (b, v) => (b.name = v),
    (r) => r.name
  )
  .addF64(
    'price',
    (b) => b.price,
    (b, v) => (b.price = v),
    (r) => r.price
  )
  .addCriterion('productId', (r) => r.id)
  .addCriterion('name', (r) => r.name)
  .addCriterion('price', (r) => r.price)
  .build()

// In a repository:
const PV = ProjectionValues.INSTANCE
const cheap = PRODUCT.fetch(criteria, { id: PV.i64, name: PV.str }, 0, 20)
await tx.required(async () => {
  products.insert({ id: products.nextId(), name: 'Tea', price: 4.25 })
})
```

`src/__tests__/memoryStore.ts` is a complete example: the four store repositories, with relations in both directions,
criteria that are not columns, update/delete rules and projection checks.

## The query context

A mapping is usually static (`static QUERY = new MemoryQueryBuilder<…>()…build()`), shared by every request — and by
every database, when one worker serves several. What a request changes (its database, its language, the reference day
of a derived field) is the query's **context**: the third type parameter of the builder, given per run with
`withContext`, and received as the last argument by the row source, every column getter, every criterion condition and
the ordering. The relations of the query run with the same context.

```ts
interface Ctx {
    db: MemoryDb
    locale: Locale
    day: string
}

static readonly QUERY = new MemoryQueryBuilder<Customer, CustomerRow, Ctx>()
    .setTable((ctx) => ctx.db.customers)
    .setOrdering((criteria, ctx) => [MemoryOrder.asc((r) => translated(r, 'name', ctx.locale))])
    .addStr('name', (b) => b.name, (b, v) => (b.name = v), (r, ctx) => translated(r, 'name', ctx.locale))
    .addEnm('situation', (b) => b.situation, (b, v) => (b.situation = v), (r, ctx) => situationOf(r, ctx.day), 'ACTIVE')
    .addCriterionCondition('overdue', (criterion, ctx) => (r) => r.dueDay < ctx.day)
    .build()

// In the repository:
QUERY.withContext({ db: this.db, locale: this.locale, day }).fetch(criteria, projection, offset, limit)
```

A memory query is synchronous: the context is held for the duration of the call only, so two requests never see each
other's. `MemoryQueryContext.current()` gives it to a helper called from a getter. Without `withContext` the context
is `undefined` (a static source keeps working as before).

## JSON fields and value lists

- `addJson(name, get, set, column, sentinel = {})`: the value read is `jsonCopy(value)` — a deep copy normalized as a
  `jsonb` column returns it (a `Date` becomes ISO text, an `undefined` property disappears, a non-finite number becomes
  `null`). Store it with `jsonCopy(value)` too, so the row holds what SQL would hold.
- `addValueListField(name, get, set, source, join, value, orderBy?)`: the `value` of each child row related by `join`,
  ordered by `orderBy` (sort keys); null values stay as `null`; no child row is `[]`. Projected by a non-empty iterable
  (`[PV.i64]`); not in `newProjectionBean` (as the collections).

## Relations: criteria, null keys and missing rows

- **Criteria on a 1:1 relation.** `ProjectionValues.filtered(bean, criteria)` (`criteriaOf` in `wdc-framework-domain`)
  attaches the related entity's criteria to the relation's projection. The query then returns only the rows whose
  related row matches them, translated by the **child query's** criterion mapping (the SQL `EXISTS`): an empty
  criteria still requires a related row. The key-only shortcut is not taken for a filtered relation. A filtered
  relation inside a collection's item projection filters the items the same way; inside a 1:1 relation, the related
  row. `count(criteria, projection)` and `rows(criteria, projection)` take the projection for the same filter.
- **`MemoryRelationKey`**: a row whose key columns are all null has **no** related bean (the field stays unset, as a
  null column). A key that points to no row (a loose reference, a row deleted without a foreign key) gives the related
  bean **with its key** even when the projection asks for more.

## Aggregates

```ts
static readonly TOTALS = ITEM_QUERY.aggregate()
    .groupBy('productId', (r) => r.productId) // a column, or the name of a scalar field of the mapping
    .count('items') // count(*); count('priced', 'price') counts non-null values
    .sum('amount', 'amount')
    .sum('total', (r) => r.price * r.amount, { scale: 2 }) // rounded as NUMERIC(…, 2)
    .min('cheapest', 'price')
    .max('dearest', 'price')
    .having((r) => r.items > 1)
    .build()

TOTALS.withContext(ctx).fetch(criteria) // [{ productId, items, amount, total, cheapest, dearest }, …]
```

SQL semantics: the rows are those of the criteria's conditions; `sum`/`min`/`max` ignore nulls and are `null` over
none; with group keys, one result per group (a null key is a group), ordered by the keys ascending, nulls last, and no
row gives no result; without group keys, one result even over no row (`count` 0).

## Owned lists: `diffChildren`

```ts
const current = events.filter((r) => r.visitId === visit.id).sort((a, b) => a.pos - b.pos)
diffChildren(events, current, visit.events, {
  row: (event, i, stored) => ({ id: childKey(visit.id, i + 1), visitId: visit.id, pos: i + 1, kind: event.kind })
}) // { inserted, updated, deleted }
```

Position by position: a changed row is **patched** (the columns the new row does not carry — the translations of the
other languages — are kept), an equal one is left alone, the new positions are inserted and the missing ones deleted
(first). Every write goes through the table: journaled, and undone with the transaction. `same(current, wanted)`
overrides the comparison.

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

The suite passes on memory, on PGlite and on PostgreSQL 19 (see `wdc-framework-sql`).

The checks for JSON fields, value lists, relation criteria, null relations, aggregates and the child diff need, on the SQL side, two nullable columns on the product — `DETAILS JSONB` and
`REPLACEMENTID BIGINT` (no foreign key: a loose reference) — and the repository methods `PurchaseRepository.replaceItems`,
`PurchaseItemRepository.totalsByProduct` and `grandTotal` (see `conformance/store.ts`).

## Changelog

### Unreleased

Behavior changes:

- **A relation with a null key has no bean.** With a `MemoryRelationKey`, a row whose key columns are all null used
  to give `{}` when the projection asked only for the key; the field now stays unset. Callers that tested
  `relation?.id != null` keep working; callers that tested `relation != null` now see the truth.
- **A missing related row keeps the key.** A relation projected beyond its key used to stay unset when the key pointed
  to no row; it now gives the bean with the key.
- **Getters receive the query context** as a second argument (`(row, ctx)`), criterion conditions and orderings as
  their last one: existing one-argument functions are unaffected. `MemoryJoin`s do not receive it.
- `MemoryQuery` and `MemoryRelationKey` moved to their own modules (same exports from the package).
- `rows`, `count` take an optional projection (relation criteria).

Added: `withContext`, `MemoryQueryContext`, `setTable((ctx) => source)`, `addJson`, `jsonCopy`,
`addValueListField`, relation criteria (`ProjectionValues.filtered`), `addKeyCriterion` and `RowSource.get`,
`aggregate()` (`MemoryAggregateBuilder` / `MemoryAggregate`), `diffChildren`, `MemoryTable.insertAll`, `valueKey`,
the `MemoryRelationKey.addF64/addDec/addEnm/addBit/addOdt/addLdt/addDate/addBin` kinds; a `Set` for `IN`.

## License

MIT
