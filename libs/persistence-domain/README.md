# wdc-persistence-domain

The domain contracts of the WDC persistence framework, ported from the Java module `br.com.wdc.framework.domain`:

- **Criteria**: `Criterion`, `ComparableCriterion` and `TextCriterion` (fluent filters per field), `Operator`, the
  `Criteria` contract, and `CriterionCodec`. Its JSON wire format is identical to the Java one, so a TypeScript client
  and a Java server can talk to each other.
- **Projections**: a projection is a bean whose fields that are set mark what to fetch or write. `ProjectionValues`
  supplies the marker values. `ProjectionList`/`ProjectionSet` carry 1:N children together with their criteria and
  slice, `ProjectionValues.filtered(bean, criteria)` (`criteriaOf`) a to-one relation's criteria, and
  `ProjectionCollectionCodec` sends those on the wire.
- **Shared with the implementations**: `QueryAmbient`, the ambient values of a query (language, reference day…), which
  an application augments once (`declare module 'wdc-persistence-domain'`) for `wdc-persistence-sql`; and
  `BeanKeys<B, V>`, the properties of a bean holding a `V`, which type-checks the short
  form of their field declarations (`addI64('id', column)`).
- **Repositories**: `ReadOnlyRepository` and `Repository` (all async), their `Abstract*` base classes, `Page`,
  `Counted`, `RowCap` (the row cap and the slice rules) and `Repository.changed`. `fetchAndCount(criteria, offset,
  limit)` answers a slice and the total that match (`{ items, totalItems }`); its default asks `count` and then
  `fetch`, a backend that can ask both at once overrides it, and `fetchPage` goes through it.
- **Transactions**: `TransactionService` (one method per propagation: `required`, `requiresNew`, `mandatory`,
  `supports`, `notSupported`, `never`, plus `afterCommit`), `TransactionContext` and `AfterCommitTasks`.
- **Exceptions**: `BusinessException`, `InvalidRequestException`, `NotFoundException`,
  `ConstraintViolationException`, the transaction exceptions and others. They are plain `Error` subclasses and do not
  know about HTTP.

The package has no runtime dependencies and uses no Node APIs, so it runs in browsers, service workers and Node.
Implementations live elsewhere: `wdc-persistence-sql` (PostgreSQL), and the transactions of `wdc-persistence-node`
(on Node) and `wdc-persistence-pglite` (PGlite, in the browser).

To see these contracts at work, open the [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/): every page runs a real query on PostgreSQL in the browser and shows the SQL. [Criteria from the wire](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=criteria&ch-run=filter) and [Fetch with a projection](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=projections&ch-run=fetch) are good first stops.

For how the packages fit together, see [the persistence architecture](../../docs/persistence-architecture.md); to
build an application step by step, [the usage guide](../../docs/persistence-guide.md).

## Usage

```ts
import {
  AbstractRepository,
  ComparableCriterion,
  TextCriterion,
  CriterionCodec,
  ProjectionValues,
  type Criteria,
  type Criterion,
  type TransactionService
} from 'wdc-persistence-domain'

interface Product {
  id?: number
  name?: string
  price?: string // decimal as exact text
}

class ProductCriteria implements Criteria {
  #name?: TextCriterion<ProductCriteria>
  #price?: ComparableCriterion<ProductCriteria, string>

  name() {
    return (this.#name ??= new TextCriterion(this, 'name'))
  }
  price() {
    return (this.#price ??= new ComparableCriterion(this, 'price'))
  }
  criterions() {
    return [this.#name, this.#price].filter((c) => c !== undefined) as Criterion<unknown, unknown>[]
  }
  anyOf() {
    return []
  }
}

// Filter: (name ILIKE 'CAFE%' OR name ILIKE 'CHA%') AND price >= '10'
const criteria = new ProductCriteria()
criteria.name().or().startingWith('CAFE')
criteria.name().startingWith('CHA')
criteria.price().between('10', null)

// On the wire: {"name":{"or":true,"p":[{"o":"ILIKE","v":["CAFE%"]},{"o":"ILIKE","v":["CHA%"]}]}}
const wire = {}
CriterionCodec.write(wire, 'name', criteria.name(), CriterionCodec.STRING_OUT)

// Projection: fetch only id and name
const PV = ProjectionValues.INSTANCE
const projection: Product = { id: PV.i64, name: PV.str }

// A business rule only sees the contracts
async function rename(tx: TransactionService, products: AbstractRepository<Product, ProductCriteria, number>) {
  await tx.required(async () => {
    const old = await products.fetchById(1, projection)
    if (old) await products.update({ ...old, name: 'Café' }, old)
  })
}
```

## Changelog

### Unreleased

Added: `ProjectionValues.filtered`/`criteriaOf` (criteria of a to-one relation), `QueryAmbient`, `BeanKeys`,
`beanGetter`/`beanSetter`.

## License

MIT
