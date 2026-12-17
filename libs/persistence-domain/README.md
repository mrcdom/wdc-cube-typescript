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
- **Cursors and exports**: `fetchAfter(criteria, cursor, limit)` answers a `Slice` (`{ items, next }`): the rows after
  the cursor in the criteria's order, and the cursor of the next ones (`null` when none is left). `stream(criteria,
options)` reads the rows a step at a time, for an export on the server: with `{ max }` every row, throwing
  `ResultTooLargeException` before the first one when more than `max` match; with `{ first }` only the first rows of
  the order, by choice (the first N of a download), with no count. A step asks for `batch` rows, up to
  `RowCap.MAX_BATCH` (10 000); a step of `fetchAfter`, which may reach a client, stays within `RowCap.MAX_ROWS`
  (1000), so the default `stream`, which reads by `fetchAfter`, reads a larger batch in steps of 1000, unless the
  backend gives it a larger step its own cursor takes (`ReadOnlyRepository.stream(repo, criteria, options,
  largestStep)`, as `wdc-persistence-sql` does). Leaving the
  loop early ends the reading. The defaults carry an offset; a backend that can carries the values of the last
  row instead (`wdc-persistence-sql` does). `Cursor` writes and checks the cursors: a cursor of another order, or edited,
  is refused with `InvalidRequestException`.
- **Aggregates**: `AggregatingRepository.aggregate(criteria, spec)`, a capability a repository declares by implementing
  it, takes an `AggregateSpec` — group keys and `Measure`s (`count`, `countDistinct`, `sum`, `sumOf`, `avg`, `min`,
  `max`, `first`, `last`) over the bean's fields by name, an order and a `limit` (a top-N, or with `per` a top-N inside
  each group of outer keys) — and answers one flat row per group. A group key is a field, a period of a date field
  (`Group.day`, `Group.month`, `Group.year`), ranges of a value (`Group.ranges`), named criteria (`Group.cases`, the
  first a row meets) or the map tile of a point (`Group.tile`, where a backend has points). `Measure.first(f, by)` is
  the value of `f` in the row with the lowest `by`; `Measure.filtered(measure, criteria)` computes a measure over the
  rows of the group that match criteria too, and `Aggregates.mapWhere` lets a backend turn the criteria of a filtered
  measure or a case key into its own condition. A backend answers every spec alike, refuses what it has no index for
  (`UnsupportedOperationException`), and may take more (`wdc-persistence-sql` also takes expressions of its tables).

  ```ts
  await PRODUCTS.aggregate(criteria, {
      groupBy: { kind: 'kind', band: Group.ranges('price', { cheap: { to: 20 }, dear: { from: 20 } }) },
      measures: { n: Measure.count(), cheapest: Measure.first('name', 'price') }
  })
  // [{ kind: 'GOOD', band: 'cheap', n: 7, cheapest: 'Notebook' }, …] — the bands in their declared order

  await PRODUCTS.aggregate(criteria, {
      groupBy: { kind: 'kind', name: 'name' },
      measures: { price: Measure.max('price') },
      orderBy: [{ by: 'kind' }, { by: 'price', desc: true }],
      limit: 3,
      per: ['kind'] // the 3 dearest of each kind
  })
  ```
- **Transactions**: `TransactionService` (one method per propagation: `required`, `requiresNew`, `mandatory`,
  `supports`, `notSupported`, `never`, plus `afterCommit`), `TransactionContext` and `AfterCommitTasks`.
- **Exceptions**: `BusinessException`, `InvalidRequestException`, `NotFoundException`,
  `ConstraintViolationException`, `ConcurrentUpdateException` (a write over data that changed since it was read),
  `UnsupportedOperationException` (a feature the backend does not implement), the
  transaction exceptions and others. They are plain `Error` subclasses and do not
  know about HTTP.

The package has no runtime dependencies and uses no Node APIs, so it runs in browsers, service workers and Node.
Implementations live elsewhere: `wdc-persistence-sql` (PostgreSQL), and the transactions of `wdc-persistence-node`
(on Node) and `wdc-persistence-pglite` (PGlite, in the browser).

To see these contracts at work, open the [persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/): every page runs a real query on PostgreSQL in the browser and shows the SQL. [Criteria from the wire](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=criteria&ch-run=filter) and [Fetch with a projection](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/#/chapter?ch-id=projections&ch-run=fetch) are good first stops.

For how the packages fit together, see [the persistence architecture](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-architecture.md); to
build an application step by step, [the usage guide](https://github.com/mrcdom/wdc-cube-typescript/blob/master/docs/persistence-guide.md).

## Install

```sh
npm install wdc-persistence-domain
```

Node 20.19 or later, or a modern browser. It has no dependencies.

## Usage

```ts
import {
  AbstractRepository,
  ComparableCriterion,
  Criteria,
  TextCriterion,
  CriterionCodec,
  ProjectionValues,
  type Criterion,
  type DistinctValuesRepository,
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

// A cursor: the rows after the last one seen, in the criteria's order; pass `next` back to continue
async function allNames(products: AbstractRepository<Product, ProductCriteria, number>) {
  const names: (string | undefined)[] = []
  let cursor: string | null = null
  do {
    const slice = await products.fetchAfter(criteria, cursor, 500)
    names.push(...slice.items.map((p) => p.name))
    cursor = slice.next
  } while (cursor !== null)
  return names
}

// Word search: every word asked for starts some word of the name, accents and case aside
// ("farm sao" matches "Farmácia São João"). Sent as {"o":"WORDS","v":["farm sao"]}.
new ProductCriteria().name().matchingWords('farm sao')

// A filter panel where each condition on a field is "and", "or" or "not": every unmarked request, at least one
// either(), and none of the not() ones. A not() lets the rows without the field through — "does not contain fever"
// keeps the rows with no text — where ne() leaves them out, as SQL does.
// name ILIKE '%ana%' AND (name = 'Ana Maria' OR name = 'Mariana') AND NOT (name ILIKE 'Z%')
const panelFilter = new ProductCriteria()
panelFilter.name().containing('ana')
panelFilter.name().either().eq('Ana Maria')
panelFilter.name().either().eq('Mariana')
panelFilter.name().not().startingWith('Z')
// On the wire, the marked requests under keys of their own:
// {"p":[{"o":"ILIKE","v":["%ana%"]}],"either":[…],"not":[{"o":"ILIKE","v":["Z%"]}]}

// A pattern without accents or case on either side: "sao" and "São" both find "SÃO PAULO" (the FLIKE operator)
new ProductCriteria().name().containingFolded('sao')
new ProductCriteria().name().startingWithFolded('São')

// A filter panel: the values of a field among the rows the OTHER filters keep, with their counts, the blank first
// ({ value: null }). With a text, an autocomplete: the exact one, then those that start with it, then the rest.
async function panel(products: DistinctValuesRepository<ProductCriteria>) {
  const names = await products.distinctValues('name', Criteria.without(criteria, 'name'), { limit: 20 })
  const typed = await products.distinctValues('name', Criteria.without(criteria, 'name'), { limit: 5, text: 'caf' })
  return { names, typed } // { values: [{ value: 'Café', count: 3 }, …], more: false }
}

// A code labelled by its name: in the order of the names, a text looked for in the name
// await cities.distinctValues('code', null, { limit: 5, label: 'name', text: 'sao' })
// { values: [{ value: '3550308', label: 'São Paulo - SP', count: 12 }, …], more: true }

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

Added: `Words.FOLDS`, `Words.MARK` and `Words.WORD_CHARACTER`, the pieces of the rule of a word — the letters folded
after the marks, a combining mark, a character of a word — so that a backend that folds by itself builds its rule from
them: the words DDL of `wdc-persistence-sql` generates its SQL from them, and cannot drift from `Words.fold`.

Added: `Measure.sumOf([f, g])`, the sum of several fields of each row as one measure — the sum of their sums, a field
without a value counting 0, `null` when no row has a value in any — so that it orders the groups, as the sum of two
measures cannot. A new `AggregateFunction`, `'sumOf'`, over `Measure.of`: a backend that does not know it fails to
compile rather than sum one field.

Changed: the limit of `distinctValues` goes from 1 to `DistinctValuesRule.MAX_LIMIT` (10 000), above `RowCap.MAX_ROWS`,
so a whole domain comes in one call; `more` still tells when it does not.

Added: `DistinctValuesRule.answer` takes the text of a candidate a text is looked for in, when it is not the whole
label (the first part of a label of several fields).

Added: `Criterion.not()` and `Criterion.either()`, which mark the next request of a field: excluded (a row that
matches it is left out, and a row without the field passes, where `ne` leaves it out), or one of the field's
alternatives. A field holds when every unmarked request holds, at least one alternative holds (if there is one), and no
excluded request matches; `Criterion.sets()` gives the three sets, `Predicate.join` the mark, and `restore` takes it.
On the wire the marked requests go under `"either"` and `"not"`, beside `"p"`: an older reader skips those keys, and
its filter is looser, never inverted.

Added: the `FLIKE` operator, a `LIKE` with accents and case aside on both sides, and `TextCriterion.flike`,
`containingFolded` and `startingWithFolded`.

Added: `DistinctValuesOptions.label`, another text field that labels each value — a code and its name. The values
come in the order of their labels, a `text` is looked for in the label, and each `DistinctValue` carries its `label`
(`null` for a value without one, which comes after the labelled ones). `DistinctValuesRule.answer` takes `labelled`.

Changed: a cursor encodes with the platform's `btoa`/`atob` instead of a codec of its own; the text is the same.

Added: more of the aggregate contract. Group keys by ranges of a value (`Group.ranges`, the bands in their declared
order, a value in none the null group), by named criteria (`Group.cases`, the first a row meets) and by map tile
(`Group.tile`); the measures `Measure.first(over, by)` and `Measure.last(over, by)`, the value of the row with the
lowest or highest `by`; and `per`, the `limit` counted inside each value of outer keys (a top-N per group).
`Aggregates.mapWhere` translates the criteria of the case keys too; `Aggregates.ranges` and `Aggregates.per` hold the
checks every backend makes. Breaking: `GroupKey` takes the type of a case's condition.

Added: `DistinctValuesRepository.distinctValues(field, criteria, options)`, the domain of a field — its values with
their counts, the blank first — for a filter panel; with a `text`, the values that have it, accents and case aside, for
an autocomplete (the exact one, then those that start with it, then the rest). `DistinctValuesRule` holds the rule
every backend follows: the checks, the candidates to read and the order, so that each answers alike. A list past the
limit says so (`more`), never cut in silence.

Added: `Criteria.without(criteria, ...names)`, a view of a criteria without the named fields: the slice of a panel's
field, whose values are those of the rows the other filters keep. The alternative groups (`anyOf`) are kept whole, as
the server's restrictions they are. `Criteria` is now a value as well as a type.

Added: `ReadOnlyRepository.stream` takes the largest step a backend's cursor reads (`largestStep`, `RowCap.MAX_ROWS`
by default): a backend whose cursor runs on the server reads a `batch` up to `RowCap.MAX_BATCH` in one step.

Added: `UnsupportedOperationException`, a feature of the contract a backend does not implement, with the feature and
the backend.

Added: `ConcurrentUpdateException`, for a write over data that changed since it was read (a backend with optimistic
concurrency: the version read with the data goes with the write).

Added: `ReadOnlyRepository.fetchAfter` and `stream`, with `Slice`, `StreamOptions`, `Cursor` and
`ResultTooLargeException`; `AbstractReadOnlyRepository` and the `ReadOnlyRepository` defaults implement them over
`fetch` and `count`. An implementation of `ReadOnlyRepository` that is not a subclass delegates them to the defaults.

Added: `StreamOptions` takes one of `max` (every row, refused past it) and `first` (the first rows of the order);
`RowCap.MAX_BATCH` (10 000), the most rows a step of `stream` asks for; `ReadOnlyRepository.checkStream`, the check a
backend's own `stream` shares. Breaking: `StreamOptions` is a union, and a `stream` without `max` or `first` is
refused.

Added: the aggregate contract — `AggregatingRepository`, `AggregateSpec`, `Measure`, `AggregateOrder`, `AggregateRow`,
`AggregateValue` — moved here from `wdc-persistence-sql`, with `limit`.

Added: filtered measures (`Measure.filtered`, the `where` of a `Measure`), periods of a date field as group keys
(`Group`, `TimeGroup`, `TimeUnit`, `GroupKey`) and `Aggregates.mapWhere`. Breaking: `Measure` and `AggregateSpec` take
the type of a filtered measure's condition (`Measure<O, W>`, `AggregateSpec<G, M, W>`), and
`AggregatingRepository<C>.aggregate` takes a spec whose filtered measures hold its criteria `C`.

Added: `TextCriterion.matchingWords(text)` and the `WORDS` operator, with `Words` (`fold`, `split`, `matches`), the
rule every backend follows: a word is a longest run of letters and digits once accents and case are folded, and each
word asked for must be the start of some word of the field. A text with no word adds no condition; `WORDS` restored
from the wire is refused on a field that is not text, and when its value has no word.

Added: `ProjectionValues.filtered`/`criteriaOf` (criteria of a to-one relation), `QueryAmbient`, `BeanKeys`,
`beanGetter`/`beanSetter`.

## License

MIT
