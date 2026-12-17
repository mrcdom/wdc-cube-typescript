import { ProjectionValues } from 'wdc-persistence-domain'
import {
    PRODUCT_KINDS,
    PRODUCT_ORDERINGS,
    PRODUCT_SHAPE,
    ProductCriteria,
    SITUATIONS,
    writeProjection,
    type Product
} from 'wdc-persistence-lab-model'

/**
 * What the lab teaches, chapter by chapter: the text a page shows, and the inputs a scenario takes.
 *
 * The scenarios themselves live in the back end (`backend/src/demos`), under the same chapter and scenario names. A
 * page never describes what a scenario does in code — the back end sends the regions of its own source that ran.
 */

/** The libraries, as a chapter names them. */
export type Library = 'domain' | 'sql' | 'pglite' | 'elastic' | 'orama'

export const LIBRARIES: Readonly<Record<Library, string>> = {
    domain: 'wdc-persistence-domain',
    sql: 'wdc-persistence-sql',
    pglite: 'wdc-persistence-pglite',
    elastic: 'wdc-persistence-elastic',
    orama: 'wdc-persistence-orama'
}

/** The two kinds of repository the lab shows, each with its own chapters. */
export type TrackId = 'sql' | 'search'

export interface TrackSpec {
    readonly id: TrackId
    readonly title: string
    readonly summary: string
    readonly libraries: readonly Library[]
}

export const TRACKS: readonly TrackSpec[] = [
    {
        id: 'sql',
        title: 'SQL',
        summary:
            'Repositories over PostgreSQL: a projection becomes one statement that returns each bean as JSON, inside ' +
            'transactions.',
        libraries: ['domain', 'sql', 'pglite']
    },
    {
        id: 'search',
        title: 'Search',
        summary:
            'Repositories over a search index, with the same criteria and projections: Elasticsearch, or Orama in ' +
            'the browser.',
        libraries: ['domain', 'elastic', 'orama']
    }
]

export type InputSpec =
    | { kind: 'int'; name: string; label: string; initial: number; min: number; max: number }
    | { kind: 'select'; name: string; label: string; initial: string; options: readonly string[] }
    | { kind: 'text'; name: string; label: string; initial: string }
    /** Comma separated; sent as a list of numbers when `numbers`, of strings otherwise. */
    | { kind: 'list'; name: string; label: string; initial: string; numbers?: boolean }
    /** JSON, edited as text; the presets are written by the model's codecs, in the browser. */
    | { kind: 'json'; name: string; label: string; presets: readonly Preset[] }

export interface Preset {
    readonly label: string
    readonly value: () => unknown
}

export interface ScenarioSpec {
    readonly id: string
    readonly title: string
    /** What to look at, in a paragraph or two. */
    readonly lesson: readonly string[]
    /** Something to try. */
    readonly tryThis?: string
    readonly inputs?: readonly InputSpec[]
    /** The search engine the scenario needs: Orama refuses what it asks (a join), so only the Docker mode runs it. */
    readonly requires?: 'Elasticsearch'
}

export interface ChapterSpec {
    readonly id: string
    readonly title: string
    readonly icon: string
    /** The kind of repository the chapter shows: the SQL one, or the one over a search index. */
    readonly track: TrackId
    readonly summary: string
    readonly intro: readonly string[]
    readonly libraries: readonly Library[]
    readonly scenarios: readonly ScenarioSpec[]
}

const PV = ProjectionValues.INSTANCE

const product = (name = 'productId', initial = 1): InputSpec => ({
    kind: 'int',
    name,
    label: 'Product id',
    initial,
    min: 1,
    max: 120
})

/** A preset of criteria, written by `ProductCriteria.toJson()` — the Java-compatible wire format of CriterionCodec. */
const criteria = (label: string, build: (c: ProductCriteria) => void): Preset => ({
    label,
    value: () => {
        const c = new ProductCriteria()
        build(c)
        return c.toJson()
    }
})

/** A preset of projection, written with the marker of each field's kind. */
const projection = (label: string, bean: Product): Preset => ({
    label,
    value: () => writeProjection(bean, PRODUCT_SHAPE)
})

export const CHAPTERS: readonly ChapterSpec[] = [
    {
        id: 'fields',
        title: 'Fields and value kinds',
        icon: 'columns',
        track: 'sql',
        summary: 'One mapping, one column of every kind, each read as the value it is.',
        libraries: ['sql'],
        intro: [
            'A repository answers beans, never rows. The mapping says, field by field, where each value comes from: a ' +
                'column of the table, an expression the query computes, or a related table.',
            'The product table carries one column of each kind the libraries map: a bigint, text, an enum kept as ' +
                'text, an exact NUMERIC (read as a string, so 0.10 stays 0.10), a double, booleans, dates, a ' +
                'timestamp with a time zone and one without, bytes and a JSON document.'
        ],
        scenarios: [
            {
                id: 'one',
                title: 'Every scalar of one product',
                lesson: [
                    'The SQL statement is one SELECT that builds the JSON of the bean in the database: no row is ' +
                        'mapped in JavaScript.',
                    '`situation` and `stock` are not columns: the query computes them — the first against the ' +
                        "request's reference day, the second by summing the stock moves."
                ],
                tryThis: 'Product 9 has expired; 13 is inactive; services and digital products have no stock.',
                inputs: [product()]
            }
        ]
    },
    {
        id: 'projections',
        title: 'Projections',
        icon: 'eye',
        track: 'sql',
        summary: 'The caller says which fields it wants; the statement reads only those.',
        libraries: ['domain', 'sql'],
        intro: [
            'A projection is a bean whose fields hold markers (`ProjectionValues`): the fields present are the ones ' +
                'to read, and the marker says the kind. A field absent from the projection is absent from the SQL.',
            'Projections travel: the page writes this one with the model’s codec, and the back end — in its worker, ' +
                'as a server would — reads it back with the same shape. What comes back is exactly what was asked — try removing a field.'
        ],
        scenarios: [
            {
                id: 'fetch',
                title: 'Fetch with a projection',
                lesson: [
                    'Edit the JSON: remove a field, add `"rating": 1`, or ask for `category` with its `parent`. ' +
                        'Watch the statement grow and shrink with the projection.'
                ],
                inputs: [
                    {
                        kind: 'json',
                        name: 'projection',
                        label: 'Projection',
                        presets: [
                            projection('A list row', { id: PV.i64, sku: PV.str, name: PV.str, price: PV.bDec }),
                            projection('With its category', {
                                id: PV.i64,
                                name: PV.str,
                                category: { id: PV.i64, name: PV.str, parent: { id: PV.i64, name: PV.str } }
                            }),
                            projection('Dates and JSON', {
                                id: PV.i64,
                                releasedOn: PV.localDate,
                                createdAt: PV.offsetDateTime,
                                attributes: {}
                            }),
                            projection('Collections', {
                                id: PV.i64,
                                tagIds: [PV.i64],
                                tags: new Set([{ id: PV.i64, name: PV.str }]),
                                notes: [{ pos: PV.i32, text: PV.str }]
                            })
                        ]
                    },
                    { kind: 'int', name: 'limit', label: 'Limit', initial: 3, min: 1, max: 20 }
                ]
            }
        ]
    },
    {
        id: 'criteria',
        title: 'Criteria',
        icon: 'filter',
        track: 'sql',
        summary: 'Typed filters, written once, translated to SQL conditions.',
        libraries: ['domain', 'sql'],
        intro: [
            'A criteria class lists what can be asked about a bean, field by field, each with its operators: ' +
                '`eq`, `ne`, `in`, `lt`, `between`, `isNull`, `startingWith`, `containing`…',
            'The SQL repository translates each field into a condition (`CriterionTranslator`). The criteria ' +
                'travel as JSON in the format the Java implementation reads (`CriterionCodec`).'
        ],
        scenarios: [
            {
                id: 'filter',
                title: 'Criteria from the wire',
                lesson: [
                    'The presets are built in the browser with `ProductCriteria` and written with `toJson()`. The ' +
                        'back end reads them with `ProductCriteria.fromJson` and runs a count and a fetch.',
                    '`text` is a criterion of its own over two columns — the name and the sku — the way a search box ' +
                        'is offered without exposing alternative groups.'
                ],
                inputs: [
                    {
                        kind: 'json',
                        name: 'criteria',
                        label: 'Criteria',
                        presets: [
                            criteria('Goods under 20', (c) => {
                                c.kind().eq('GOOD')
                                c.price().lt(20)
                            }),
                            criteria('Name starts with “Blue”', (c) => c.name().startingWith('Blue')),
                            criteria('Released in 2025', (c) => c.releasedOn().between('2025-01-01', '2025-12-31')),
                            criteria('In Pens or Paper', (c) => c.categoryId().in([6, 7])),
                            criteria('Without a category', (c) => c.categoryId().isNull()),
                            criteria('Tagged “eco”', (c) => c.tagId().eq(1)),
                            criteria('Searching “pan”', (c) => c.text().containing('pan')),
                            criteria('Expiring soon', (c) => c.situation().eq('EXPIRING'))
                        ]
                    },
                    { kind: 'int', name: 'limit', label: 'Limit', initial: 10, min: 1, max: 50 }
                ]
            },
            {
                id: 'anyOf',
                title: 'Alternative groups (anyOf)',
                lesson: [
                    'Two groups ORed, and a condition outside them ANDed: (a GOOD named “Blue…” or anything priced 300 ' +
                        'or more) and active. The groups are built in the back end, where a server would build them.'
                ]
            },
            {
                id: 'anyOfOnTheWire',
                title: 'anyOf does not travel',
                lesson: [
                    'Writing alternative groups to the wire is refused with `InvalidRequestException`: which columns ' +
                        'a client may combine is the server’s decision. A search over several columns is a criteria ' +
                        'field of its own, like `text`.'
                ]
            }
        ]
    },
    {
        id: 'paging',
        title: 'Ordering, paging and the cap',
        icon: 'pages',
        track: 'sql',
        summary: 'A page is a count and a slice; no query brings more than a thousand rows.',
        libraries: ['domain', 'sql'],
        intro: [
            '`fetchPage` answers a `Page`: the items, the page, the total of pages and of items. The slice is cut ' +
                'over the keys first — ordered by the criteria’s order — and only then are the rows projected.',
            '`fetchAndCount` brings the slice and the total in one go, and `fetchPage` goes through it: one ' +
                'statement, the count a scalar subquery of the page’s select list.',
            '`RowCap` guards every fetch: a slice may not ask for more than 1000 rows, and a fetch without a ' +
                'limit fails instead of silently cutting a list that has more.'
        ],
        scenarios: [
            {
                id: 'page',
                title: 'A page of products',
                lesson: [
                    'Each ordering ends with the key, so pages never overlap. `CATEGORY_NAME` and `STOCK_LOW_FIRST` ' +
                        'order by another table: see the chapter on joins.',
                    'One statement on SQL: the page and, in its select list, `(SELECT count(*) …) AS _total`.'
                ],
                inputs: [
                    { kind: 'select', name: 'orderBy', label: 'Order by', initial: 'ID', options: PRODUCT_ORDERINGS },
                    { kind: 'int', name: 'page', label: 'Page (from 0)', initial: 0, min: 0, max: 100 },
                    { kind: 'int', name: 'pageSize', label: 'Page size', initial: 10, min: 1, max: 100 }
                ]
            },
            {
                id: 'fetchAndCount',
                title: 'The slice and the total at once',
                lesson: [
                    'First the two questions apart — `count`, then `fetch` — and then `fetchAndCount`: the same answer, ' +
                        'one statement instead of two. Look at the third statement: beside the JSON of each row, its ' +
                        'select list has `(SELECT count(*) FROM product … WHERE <the same conditions>) AS _total`.',
                    'That count has the conditions of the criteria and nothing of the slice — no ORDER BY, LIMIT or ' +
                        'OFFSET, and its own alias. It does not depend on the row it sits in, so the database runs it ' +
                        'once and plans it apart from the page: each keeps its best plan. Every row carries the same ' +
                        'total, and the repository reads it from the first. One statement also means one snapshot, so ' +
                        'the total agrees with the rows.',
                    'A slice that starts past the last row brings no row to carry the total: only then is the count ' +
                        'asked again.'
                ],
                tryThis: 'Set the offset past the end (there are 84 goods) and watch the second statement appear.',
                inputs: [
                    { kind: 'select', name: 'kind', label: 'Kind', initial: 'GOOD', options: PRODUCT_KINDS },
                    { kind: 'int', name: 'offset', label: 'Offset', initial: 0, min: 0, max: 1000 },
                    { kind: 'int', name: 'limit', label: 'Limit', initial: 5, min: 1, max: 100 }
                ]
            },
            {
                id: 'overTheCap',
                title: 'Over the cap',
                lesson: [
                    'There are about 1500 stock moves. Without a limit (0) the fetch fails; with a limit up to 1000 ' +
                        'it answers; above 1000 the request itself is refused.'
                ],
                tryThis: 'Try 0, 500 and 1001.',
                inputs: [{ kind: 'int', name: 'limit', label: 'Limit (0 = none)', initial: 0, min: 0, max: 5000 }]
            }
        ]
    },
    {
        id: 'relations',
        title: 'Relations',
        icon: 'link',
        track: 'sql',
        summary: 'To-one, loose keys, filtered relations, collections with their own criteria, sets and value lists.',
        libraries: ['domain', 'sql'],
        intro: [
            'A relation is projected like any field: `category: { id }` reads only the foreign key, with no join; ' +
                'asking for more reads the related row through a lateral join.',
            'Collections — a list, a set, a list of plain values — are projected with one element that is itself ' +
                'the projection of each item, and may carry criteria, an ordering and a slice of their own.'
        ],
        scenarios: [
            {
                id: 'keyOnly',
                title: 'Only the key',
                lesson: ['`category: { id }` is read from the product row itself. Product 17 has no category: null.']
            },
            {
                id: 'beyondKey',
                title: 'Beyond the key',
                lesson: ['The category and its parent, two levels down — still one statement.']
            },
            {
                id: 'loose',
                title: 'A key without a foreign key',
                lesson: [
                    '`replacement_id` has no constraint: products 5, 25 and 45 point to ids that never existed. The ' +
                        'relation keeps its key, read from the row, and has no name.'
                ]
            },
            {
                id: 'filtered',
                title: 'A filtered relation',
                lesson: [
                    '`PV.filtered(projection, criteria)`: only products whose category matches the criteria come ' +
                        'back, and the count agrees with the fetch.'
                ]
            },
            {
                id: 'collection',
                title: 'A collection with its own criteria',
                lesson: [
                    'For each root category, its three most expensive active products: a `ProjectionList` with ' +
                        'criteria, an ordering and a limit — in the same statement.'
                ]
            },
            {
                id: 'setAndValues',
                title: 'Sets, value lists and an ordered list',
                lesson: [
                    '`tagIds` is one column of a child table read as a list of values; `tags` a Set of beans through ' +
                        'a table with a composite key; `notes` an owned list ordered by position.'
                ]
            }
        ]
    },
    {
        id: 'ambient',
        title: 'Ambient values',
        icon: 'globe',
        track: 'sql',
        summary: 'The request’s language and reference day reach every query without a parameter.',
        libraries: ['domain', 'sql'],
        intro: [
            '`QueryAmbient` is a typed bag of values the application declares (here: `locale` and `day`) and every ' +
                'query of a request reads. A static mapping uses them: the name in the request’s language, with ' +
                'English as the fallback; a situation computed against the reference day.',
            'Change the language and the day at the top of the page: every chapter runs with them.'
        ],
        scenarios: [
            {
                id: 'read',
                title: 'Read in a language, on a day',
                lesson: [
                    'Switch to pt-BR: names come translated, except where there is no translation (the Software ' +
                        'category). Move the day forward a year: products expire.'
                ]
            },
            {
                id: 'bySituation',
                title: 'Filter on a computed value',
                lesson: [
                    'The situation is a CASE over the reference day; filtering on it puts the same CASE in the ' +
                        'where clause, with the day as a bound parameter.'
                ],
                inputs: [
                    { kind: 'select', name: 'situation', label: 'Situation', initial: 'EXPIRING', options: SITUATIONS }
                ]
            }
        ]
    },
    {
        id: 'joins',
        title: 'Joins on demand',
        icon: 'merge',
        track: 'sql',
        summary: 'A join is added only to the statements that need it.',
        libraries: ['sql'],
        intro: [
            'A `JsonJoin` is declared once — the category of a product, the stock summed per product — and a ' +
                'getter, a condition or an ordering asks for it with `ctx.join(t, JOIN)`. The join appears only in the ' +
                'statements that read it, once, however many fields use it.'
        ],
        scenarios: [
            {
                id: 'order',
                title: 'Ordered by another table',
                lesson: [
                    'By the category’s name or by the stock: the join is in the select of the keys, which orders and ' +
                        'cuts the slice. Order by name and it disappears.'
                ],
                inputs: [
                    {
                        kind: 'select',
                        name: 'orderBy',
                        label: 'Order by',
                        initial: 'CATEGORY_NAME',
                        options: ['CATEGORY_NAME', 'STOCK_LOW_FIRST', 'NAME']
                    },
                    { kind: 'int', name: 'offset', label: 'Offset', initial: 0, min: 0, max: 200 }
                ]
            },
            {
                id: 'filter',
                title: 'Filtered by a derived table',
                lesson: ['Products with at most N units in stock: the stock join is added to the count too.'],
                inputs: [{ kind: 'int', name: 'maxStock', label: 'Max stock', initial: 0, min: -1000, max: 1000 }]
            }
        ]
    },
    {
        id: 'aggregates',
        title: 'Aggregates',
        icon: 'sigma',
        track: 'sql',
        summary:
            'Group, count, sum, average, minimum and maximum, by ranges, a top-N per group — exact decimals included.',
        libraries: ['sql'],
        intro: [
            '`aggregate` takes the criteria’s conditions, a grouping and measures (`Measure.count`, `sum`, `avg`, ' +
                '`min`, `max`, with a having). Sums of NUMERIC columns stay exact text; nulls are left out of every ' +
                'measure but the count.'
        ],
        scenarios: [
            {
                id: 'products',
                title: 'Products by group',
                lesson: ['Group by kind, category (with a null group: no category) or the computed situation.'],
                inputs: [
                    {
                        kind: 'select',
                        name: 'grouping',
                        label: 'Group by',
                        initial: 'KIND',
                        options: ['KIND', 'CATEGORY', 'SITUATION', 'NONE']
                    },
                    { kind: 'select', name: 'kind', label: 'Only kind', initial: '', options: ['', ...PRODUCT_KINDS] }
                ]
            },
            {
                id: 'bands',
                title: 'Price bands, and the dearest per kind',
                lesson: [
                    'Two aggregates. The first groups by kind and by **ranges** of the price (`Group.ranges`): each ' +
                        'product counts in the band it falls in, the bands in their declared order. Its ' +
                        "`Measure.first('name', 'price')` is the name of the cheapest product of each band.",
                    'The second is a **top-N inside each group**: the `top` dearest products of each kind, with ' +
                        "`limit` and `per: ['kind']` — SQL’s `row_number() OVER (PARTITION BY …)`, cut outside the " +
                        'grouped query.'
                ],
                inputs: [
                    { kind: 'select', name: 'kind', label: 'Only kind', initial: '', options: ['', ...PRODUCT_KINDS] },
                    { kind: 'int', name: 'top', label: 'Dearest per kind', initial: 3, min: 1, max: 10 }
                ]
            },
            {
                id: 'moves',
                title: 'Stock moves by month',
                lesson: ['Ins and outs, the balance, the first and last move — with a having on the number of moves.'],
                inputs: [
                    {
                        kind: 'select',
                        name: 'grouping',
                        label: 'Group by',
                        initial: 'MONTH',
                        options: ['MONTH', 'PRODUCT', 'NONE']
                    },
                    { kind: 'int', name: 'productId', label: 'Product (0 = all)', initial: 0, min: 0, max: 120 },
                    { kind: 'int', name: 'minMoves', label: 'At least N moves', initial: 1, min: 1, max: 1000 }
                ]
            }
        ]
    },
    {
        id: 'writes',
        title: 'Writes',
        icon: 'pencil',
        track: 'sql',
        summary: 'Insert, update what changed, owned lists, links and deletes — each rolled back at the end.',
        libraries: ['domain', 'sql'],
        intro: [
            'Every scenario here writes for real, reads the result back inside its transaction, and marks the ' +
                'transaction rollback-only: the statements are in the log, and the data stays the seed’s.',
            'Errors are typed: a duplicate key is a `ConstraintViolationException`, a value the column cannot ' +
                'hold an `InvalidRequestException`: `DataGuard` translates the database’s error.'
        ],
        scenarios: [
            {
                id: 'insert',
                title: 'Insert',
                lesson: [
                    'The price is written with three decimals and read back as the NUMERIC(12,2) column keeps it.'
                ],
                tryThis: 'Use the sku OFF-0001 (taken), a sku longer than 12 characters, or the price “abc”.',
                inputs: [
                    { kind: 'text', name: 'sku', label: 'Sku', initial: 'LAB-NEW-1' },
                    { kind: 'text', name: 'name', label: 'Name', initial: 'Lab notebook' },
                    { kind: 'select', name: 'kind', label: 'Kind', initial: 'GOOD', options: PRODUCT_KINDS },
                    { kind: 'text', name: 'price', label: 'Price', initial: '12.345' }
                ]
            },
            {
                id: 'update',
                title: 'Update what changed',
                lesson: [
                    '`update(new, old, projection)` writes only the projected fields whose value changed. The same ' +
                        'update a second time sends no statement at all.'
                ],
                tryThis: 'Leave every field empty: nothing changes, nothing is written.',
                inputs: [
                    product('productId', 3),
                    { kind: 'text', name: 'name', label: 'New name', initial: '' },
                    { kind: 'text', name: 'price', label: 'New price', initial: '19.99' },
                    { kind: 'text', name: 'rating', label: 'New rating (1–5)', initial: '' }
                ]
            },
            {
                id: 'notes',
                title: 'An owned, ordered list',
                lesson: [
                    '`diffChildren`: position by position, the changed ones are updated, the new tail inserted in one ' +
                        'statement, the rest deleted. Only the request’s language column is written — switch to pt-BR ' +
                        'and the English text of a position survives.'
                ],
                inputs: [
                    product(),
                    { kind: 'list', name: 'notes', label: 'Notes (comma separated)', initial: 'First, Second' }
                ]
            },
            {
                id: 'tags',
                title: 'A many-to-many link',
                lesson: [
                    'The tags become this set: the removed ones in one delete, the added ones in one multi-row insert ' +
                        'into a table whose key is (product_id, tag_id).'
                ],
                inputs: [
                    product(),
                    { kind: 'list', name: 'tagIds', label: 'Tag ids (1–8)', initial: '1, 3, 5', numbers: true }
                ]
            },
            {
                id: 'delete',
                title: 'Delete',
                lesson: ['The key criterion is required; the product’s tags, notes and moves go with it.'],
                inputs: [product()]
            },
            {
                id: 'deleteWithoutKey',
                title: 'Delete without the key',
                lesson: ['A delete with no key criterion would empty the table: it is refused before any write.']
            }
        ]
    },
    {
        id: 'transactions',
        title: 'Transactions',
        icon: 'shield',
        track: 'sql',
        summary: 'One contract over the database session: propagation, rollback, after-commit tasks.',
        libraries: ['domain', 'pglite'],
        intro: [
            '`TransactionService` is the contract: `required`, `requiresNew`, `mandatory`, `supports`, ' +
                '`notSupported`, `never`, and `afterCommit`. `wdc-persistence-pglite` implements it over PGlite’s ' +
                'one session, running one flow at a time.',
            'Look at the statements: BEGIN, COMMIT and ROLLBACK are in the log, beside the statements they enclose.'
        ],
        scenarios: [
            {
                id: 'commit',
                title: 'Commit',
                lesson: ['The work’s normal end commits; the row is there afterwards.']
            },
            {
                id: 'throwRollsBack',
                title: 'An error rolls back',
                lesson: ['The error reaches the caller intact, and the write is gone.']
            },
            {
                id: 'rollbackOnly',
                title: 'Rollback-only',
                lesson: ['`setRollbackOnly()` undoes the work without an error: the block still returns its result.']
            },
            {
                id: 'participantFails',
                title: 'A failing participant dooms the transaction',
                lesson: [
                    'A nested `required` joins the outer transaction. If it fails, the transaction is doomed even ' +
                        'when the caller catches the error: the owner rolls back and throws ' +
                        '`TransactionSystemException` instead of reporting as done a write that was undone.'
                ]
            },
            {
                id: 'requiresNew',
                title: 'requiresNew',
                lesson: [
                    '`requiresNew` opens a transaction of its own, which commits or rolls back on its own. Beside an ' +
                        'open transaction it needs a second session. In the Docker mode a pool lends one ' +
                        '(`wdc-persistence-node`), and the inner transaction commits before the outer one.',
                    'PGlite has one session: in the page, `wdc-persistence-pglite` refuses it with ' +
                        '`TransactionSystemException` instead of waiting forever. The refusal does not doom the outer ' +
                        'transaction, which commits; with no transaction open, `requiresNew` runs.'
                ]
            },
            {
                id: 'afterCommit',
                title: 'After-commit tasks',
                lesson: [
                    'A task scheduled in a transaction that rolls back is discarded; one in a transaction that ' +
                        'commits runs after the commit, outside any transaction.'
                ]
            },
            {
                id: 'propagation',
                title: 'Propagation',
                lesson: ['What each propagation finds outside a transaction, and inside one.']
            }
        ]
    },
    {
        id: 'sql',
        title: 'The typed SQL model',
        icon: 'code',
        track: 'sql',
        summary: 'Under the repositories: statements built from tables and columns, with bound parameters.',
        libraries: ['sql'],
        intro: [
            'The repositories are written on a small typed model of SQL: a `Table` class per table, a `Column` per ' +
                'column, aliasable; `select`, `insertInto`, `update`, `deleteFrom`; conditions that only bind values, ' +
                'never concatenate them. Each scenario shows the SQL it rendered, its parameters, and the rows.'
        ],
        scenarios: [
            {
                id: 'select',
                title: 'Select, join, where, order, limit',
                lesson: ['Two aliased tables, a left join, two conditions, an ordering and a limit.'],
                inputs: [{ kind: 'int', name: 'minPrice', label: 'Minimum price', initial: 100, min: 0, max: 1000 }]
            },
            {
                id: 'groupBy',
                title: 'Group by and having',
                lesson: ['The categories with at least N products, and the exact sum of their prices.'],
                inputs: [
                    { kind: 'int', name: 'minProducts', label: 'At least N products', initial: 12, min: 1, max: 100 }
                ]
            },
            {
                id: 'exists',
                title: 'Not exists',
                lesson: ['A correlated subquery: products that never had a stock move.']
            },
            {
                id: 'rowValue',
                title: 'A composite key compared as a row',
                lesson: ['`row(a, b).in(select …)`: the links of the cheapest product of each tag.']
            },
            {
                id: 'lateral',
                title: 'Lateral join',
                lesson: ['For each category, its most recent stock move: a correlated subquery read as a table.']
            },
            {
                id: 'insertReturning',
                title: 'Insert many rows, returning',
                lesson: ['Three rows in one INSERT, ids from the sequence, RETURNING what was written — rolled back.']
            }
        ]
    },
    {
        id: 'search',
        title: 'A search index',
        icon: 'search',
        track: 'search',
        summary: 'The products again, in an index written from the rows, read with the same criteria as SQL.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'The database keeps the products; a search index holds a copy shaped for reading — one document per ' +
                'product, with its category’s and its tags’ names copied in, both languages side by side. In the ' +
                'page, the index is Orama, beside PGlite; in the Docker mode, it is Elasticsearch.',
            'Either way, `wdc-persistence-elastic` builds the request: a mapping (`DocMappingBuilder`) says where ' +
                'each field of the bean is in the document, and the repository translates the same `ProductCriteria` ' +
                'the SQL repository reads. On Orama, `wdc-persistence-orama` answers that request, and refuses by ' +
                'name what Orama cannot do. Each request the index received is shown, as the SQL statements are.'
        ],
        scenarios: [
            {
                id: 'index',
                title: 'From the rows to the documents',
                lesson: [
                    'Three statements read every product with its category, its tags and its notes; one `bulk` ' +
                        'writes the documents. The Portuguese texts fall back to English here, once, and not at ' +
                        'every read.',
                    'The answer ends with one document as the index holds it.'
                ],
                inputs: [product()]
            },
            {
                id: 'same',
                title: 'One criteria, two engines',
                lesson: [
                    'The criteria arrive as JSON and run twice: on the SQL repository and on the search repository. ' +
                        'The two answers are compared: the same products, in the same order.',
                    'A criterion the index does not hold — the tag, the situation, the stock, which SQL computes ' +
                        'against the day and the moves — is refused with `InvalidRequestException`. On Orama, a ' +
                        'pattern (`startingWith`) is refused too, as `UnsupportedOperationException`.'
                ],
                inputs: [
                    {
                        kind: 'json',
                        name: 'criteria',
                        label: 'Criteria',
                        presets: [
                            criteria('Goods of 100 or more, dearest first', (c) => {
                                c.kind().eq('GOOD')
                                c.price().ge(100)
                                c.withOrderBy('PRICE_HIGH_FIRST')
                            }),
                            criteria('In Pens or Paper, by name', (c) => {
                                c.categoryId().in([6, 7])
                                c.withOrderBy('NAME')
                            }),
                            criteria('Released in 2025, newest first', (c) => {
                                c.releasedOn().between('2025-01-01', '2025-12-31')
                                c.withOrderBy('NEWEST_RELEASE')
                            }),
                            criteria('Without a category', (c) => c.categoryId().isNull()),
                            criteria('Best rated, inactive', (c) => {
                                c.active().eq(false)
                                c.withOrderBy('BEST_RATED')
                            }),
                            criteria('Name starts with “Blue”', (c) => c.name().startingWith('Blue')),
                            criteria('Tagged “eco” (not in the index)', (c) => c.tagId().eq(1))
                        ]
                    },
                    { kind: 'int', name: 'limit', label: 'Limit', initial: 10, min: 1, max: 50 }
                ]
            }
        ]
    },
    {
        id: 'search-words',
        title: 'Words and filter panels',
        icon: 'filter',
        track: 'search',
        summary: 'Words that ignore accents and case, and the values a panel of filters still offers.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'The rule of a word is the domain’s, so SQL, Elasticsearch and Orama find the same products. A filter ' +
                'panel asks the index for the values of a field among the documents the other filters keep.'
        ],
        scenarios: [
            {
                id: 'words',
                title: 'Words, accents and case aside',
                lesson: [
                    '`matchingWords`: each word asked starts some word of the name, accents and case aside. The rule ' +
                        'of a word is the domain’s (`Words`), so SQL, Elasticsearch and Orama find the same products: ' +
                        'the answer shows the count of both.',
                    'The name read is the request’s language: switch to Portuguese and search “cad” or “cafe”.'
                ],
                tryThis: 'In Portuguese: “cad”, “caneta az”, “cafe”. In English: “blue”, “st”.',
                inputs: [{ kind: 'text', name: 'words', label: 'Words', initial: 'blue m' }]
            },
            {
                id: 'facets',
                title: 'A filter panel',
                lesson: [
                    '`distinctValues`: the values of a field among the documents the filters keep, with their counts ' +
                        'and the blank first — the kinds, the categories and the tags a panel still offers, in the ' +
                        'order of the library (accents and case aside), not the bytes of the engine.',
                    'Each field leaves out its own filter, with `Criteria.without`: choose a kind, and the kind field ' +
                        'still offers every kind. A text makes it an autocomplete: the exact one, then those that ' +
                        'start with it, then those that have it.'
                ],
                inputs: [
                    { kind: 'text', name: 'words', label: 'Words in the name', initial: '' },
                    {
                        kind: 'select',
                        name: 'kind',
                        label: 'Kind',
                        initial: 'GOOD',
                        options: ['(any)', 'GOOD', 'SERVICE', 'DIGITAL']
                    },
                    { kind: 'text', name: 'category', label: 'Category typed', initial: 'ki' }
                ]
            }
        ]
    },
    {
        id: 'search-paging',
        title: 'Cursor and streams',
        icon: 'pages',
        track: 'search',
        summary: 'Pages by cursor with the total, and every document a step at a time.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'A search has no OFFSET worth using past the first pages: the cursor carries the sort values of the last ' +
                'document, and a stream reads the index as it was when the reading began.'
        ],
        scenarios: [
            {
                id: 'cursor',
                title: 'Pages by cursor, with the total',
                lesson: [
                    '`fetchAfterAndCount`: the documents after the cursor and the total, in one search. The cursor ' +
                        'holds the sort values of the last document (`search_after`) and a signature of the order: ' +
                        'one of another order is refused.',
                    'The library ends every order with the id, so ties never repeat or skip a document.'
                ],
                inputs: [
                    {
                        kind: 'select',
                        name: 'orderBy',
                        label: 'Order',
                        initial: 'PRICE_HIGH_FIRST',
                        options: PRODUCT_ORDERINGS.filter((o) => o !== 'STOCK_LOW_FIRST')
                    },
                    { kind: 'int', name: 'size', label: 'Page size', initial: 5, min: 1, max: 20 }
                ]
            },
            {
                id: 'export',
                title: 'An export, step by step',
                lesson: [
                    '`stream`: every document in order, a step at a time, over a point in time — the index as it was ' +
                        'when the reading began. The point is closed when the reading ends, also when it stops early.'
                ],
                inputs: [{ kind: 'int', name: 'batch', label: 'Step', initial: 25, min: 5, max: 100 }]
            }
        ]
    },
    {
        id: 'search-relations',
        title: 'Parents and children',
        icon: 'link',
        track: 'search',
        summary: 'Products and their moves as documents of one index, searched by each other.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'A search index has no joins at reading time: a relation is written into the documents. Here the moves ' +
                'are children of their product, in its shard, and each side is searched by the other.'
        ],
        scenarios: [
            {
                id: 'children',
                title: 'Parents by their children',
                lesson: [
                    'Parents and children in one index: the products, and their stock moves as documents of their ' +
                        'own, each in its product’s shard (`setJoin`, `addChildList`, `addParent`). A move is ' +
                        'written alone, with its product’s id as `parent`; the product is not written again.',
                    "`children('moves').where(...)` is `has_child`: the products that received a delivery of at " +
                        'least N units; with `{ min: 2 }`, at least two of them. A `ProjectionList` with criteria ' +
                        'and `withLimit(3)` brings each product’s three largest deliveries in the same search ' +
                        '(`inner_hits`).',
                    'The index is written from SQL the first time one of these scenarios runs. Orama has no join.'
                ],
                inputs: [{ kind: 'int', name: 'atLeast', label: 'Delivery of at least', initial: 38, min: 1, max: 40 }],
                requires: 'Elasticsearch'
            },
            {
                id: 'parent',
                title: 'Children by their parent',
                lesson: [
                    "`parent('product').where(...)` is `has_parent`: the moves of the products of a category, the " +
                        'latest first. The product projected in the move is read in the same search (`inner_hits`), ' +
                        'not looked up again.'
                ],
                inputs: [
                    {
                        kind: 'select',
                        name: 'category',
                        label: 'Category',
                        initial: 'Kitchen',
                        options: ['Office', 'Kitchen', 'Garden', 'Paper', 'Pens', 'Cookware', 'Tools']
                    }
                ],
                requires: 'Elasticsearch'
            }
        ]
    },
    {
        id: 'search-aggregates',
        title: 'Aggregates in the index',
        icon: 'sigma',
        track: 'search',
        summary: 'Groups and measures read by the search engine, not by SQL.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'The same `Group` and `Measure` of the SQL chapter, answered by Elasticsearch aggregations. In the ' +
                'browser, `wdc-persistence-orama` computes the same aggregations in memory, over the documents that ' +
                'match, with the same answers; it refuses by name only what Orama cannot do (a map tile, a script ' +
                'other than `sumOf`’s).'
        ],
        scenarios: [
            {
                id: 'months',
                title: 'Groups by kind and month',
                lesson: [
                    '`aggregate`: the products by kind and month of release, how many, and the sum of the prices of ' +
                        'the active ones — a measure with a filter of its own. A composite aggregation: Elasticsearch ' +
                        'answers it, and Orama computes it in memory; the requests shown are the same.'
                ]
            }
        ]
    },
    {
        id: 'search-writes',
        title: 'Writes and synchronization',
        icon: 'pencil',
        track: 'search',
        summary: 'The document follows the row after the commit; a stale write is refused.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'The index is a copy: the SQL transaction is the truth, and the document is written again after it ' +
                'commits. Each document carries a version, so two writers cannot overwrite each other unseen.'
        ],
        scenarios: [
            {
                id: 'sync',
                title: 'The row changes; the document follows',
                lesson: [
                    'The price changes in a SQL transaction, and the document is written again in an `afterCommit` ' +
                        'task: after the commit, never before — and not at all if the transaction rolls back. The ' +
                        'answer shows the price the index had before and after.',
                    'The row and the document are put back afterwards.'
                ]
            },
            {
                id: 'versions',
                title: 'Optimistic concurrency',
                lesson: [
                    'Two readers read the same document, with its version. The first writes; the second writes over ' +
                        'what it read, which is no longer the document — `ConcurrentUpdateException`.'
                ]
            }
        ]
    },
    {
        id: 'dashboard',
        title: 'A dashboard',
        icon: 'chart',
        track: 'search',
        summary: 'Facts and a catalog in one index, and what a panel of filters, series and rankings asks of them.',
        libraries: ['domain', 'elastic', 'orama'],
        intro: [
            'The stock moves again, now as the facts of a dashboard: one document per move, with its product’s and ' +
                'its category’s names copied in, and the categories as a catalog in the same index. The index is ' +
                'written from SQL the first time one of these scenarios runs.',
            'Every scenario runs on Orama too: the filters, the catalog and the cache by its index, the series and ' +
                'the rankings by aggregations computed in memory, with the same answers as Elasticsearch.'
        ],
        scenarios: [
            {
                id: 'kinds',
                title: 'Two kinds in one index',
                lesson: [
                    "Two mappings over the same index, told apart by a discriminator (`setDiscriminator('type', " +
                        "'move')`): every search of a kind starts with its term, and every write adds it. The " +
                        'index is created from the moves’ mapping with the categories’ merged over it.',
                    'The answer counts each kind and shows one document of each. The first move is of a product ' +
                        'without a category, and without a note: the blanks of the panel.'
                ]
            },
            {
                id: 'semijoin',
                title: 'A catalog, then the facts',
                lesson: [
                    "The categories are searched by words in either language; `values('id', …)` reads the ids they " +
                        'found (with a `max`, never cut), and `inValues` turns them into a criterion of the moves. ' +
                        'Two searches; a memo keeps the first for the rest of the request.'
                ],
                tryThis: 'Try “pa”: Paper and Panelas (Cookware) both start with it.',
                inputs: [{ kind: 'text', name: 'words', label: 'Category words', initial: 'cozinha' }]
            },
            {
                id: 'panel',
                title: 'A panel with labels and blanks',
                lesson: [
                    'The notes are ORed — `(blank)` stands for none, `isBlank` — and ANDed with a category. Each ' +
                        'field offers its values among the moves the other filter keeps.',
                    'The category is offered by its id, labelled by its name (`label`): the values come in the order ' +
                        'of the labels. The blank comes first, with its count: the moves of the products without a ' +
                        'category.'
                ],
                inputs: [
                    { kind: 'list', name: 'notes', label: 'Notes (comma separated)', initial: 'sale, (blank)' },
                    {
                        kind: 'select',
                        name: 'category',
                        label: 'Category',
                        initial: 'Kitchen',
                        options: [
                            '(any)',
                            '(blank)',
                            'Office',
                            'Kitchen',
                            'Garden',
                            'Paper',
                            'Pens',
                            'Cookware',
                            'Tools'
                        ]
                    }
                ]
            },
            {
                id: 'months',
                title: 'A series by month, in and out',
                lesson: [
                    'Groups by month and by named conditions (`Group.cases`): each move falls in the first case it ' +
                        'meets. The units, and how many distinct products moved — exact, since the product’s field ' +
                        'is declared with `partitions`: a `cardinality` per partition, each below its precision, ' +
                        'summed, in the same reading as the groups.'
                ],
                inputs: [{ kind: 'int', name: 'months', label: 'Months', initial: 4, min: 1, max: 12 }]
            },
            {
                id: 'rankings',
                title: 'Bands and rankings',
                lesson: [
                    '`Group.ranges`: bands of the quantity, in the order declared — `from` in, `to` out. Then the ' +
                        'products that sent out the most units in each category: a top-N per group (`per`), over ' +
                        'every group read, so exact; and the products with the most moves, exact and with ' +
                        '`approximate: true` — one `terms` aggregation, approximate across shards (on Orama, one ' +
                        'index in memory, the exact answer).'
                ],
                inputs: [{ kind: 'int', name: 'top', label: 'Top per category', initial: 3, min: 1, max: 10 }]
            },
            {
                id: 'cache',
                title: 'A cache by id',
                lesson: [
                    'A summary per product, in an index of its own, keyed by `_id` only (a field declared at the ' +
                        'path `_id`). Read it; when it is missing or older than its validity, make it from SQL and ' +
                        '`save` it. Then keep it, or invalidate it (`deleteById`).'
                ],
                tryThis: 'Run it twice: the second answer comes from the cache. Then invalidate it.',
                inputs: [
                    product('productId', 7),
                    { kind: 'int', name: 'validForSeconds', label: 'Valid for (s)', initial: 60, min: 1, max: 3600 },
                    { kind: 'select', name: 'then', label: 'Then', initial: 'keep', options: ['keep', 'invalidate'] }
                ]
            }
        ]
    }
]

export function chaptersOf(track: TrackId): readonly ChapterSpec[] {
    return CHAPTERS.filter((chapter) => chapter.track === track)
}

export function chapterById(id: string | undefined): ChapterSpec | undefined {
    return CHAPTERS.find((chapter) => chapter.id === id)
}
