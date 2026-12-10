# wdc-framework-memory

In-memory persistence for the WDC framework. Repositories written against `wdc-framework-domain` work the same way in a
browser or service worker, with no SQL underneath. It is the in-memory counterpart of `wdc-framework-sql`: queries are
declared the same way and answer the same `Criteria`, projections, orderings, slices and `RowCap` rules. A shared
conformance suite checks that both backends behave alike.

- **`MemoryTable<Row, K>`**: rows by primary key, in insertion order. Rows are copied on the way in. Writes support
  insert, update, patch and delete, with undo inside transactions. Also: indexes built on demand, unique constraints,
  a version counter, a sequence (`nextId`), plus `load`, `snapshot` and `replay` to restore from a journal.
- **`MemoryQueryBuilder<Bean, Row>` → `MemoryQuery`**: the declarations of the SQL `JsonQueryBuilder`.
  - Fields: `addI64/addI32/addF64/addDec/addStr/addBit/addEnm/addOdt/addLdt/addDate/addBin(name, get, set, row => row.column)`.
  - Relations: `addBeanField` (1:1, with the `MemoryRelationKey` shortcut), `addBeanListField` and `addBeanSetField`
    (1:N, using the criteria, ordering and slice carried by the projected collection).
  - Also `lazy`, `setOrdering`, `setProjectionCheck`.
  - Criteria are matched by criterion **name**, through `addCriterion`, `addCriterionAny` or `addCriterionCondition`.
  - `fetch`, `count`, `rows` and `fetchOne` return copies.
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

## License

MIT
