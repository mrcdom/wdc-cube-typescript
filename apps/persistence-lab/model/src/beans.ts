/**
 * The beans of the lab.
 *
 * Not a system: every table, and every property here, exists because it shows something the persistence libraries
 * do. The comment on each one says what. A bean is a plain object whose properties are all optional, because the
 * same type serves as the result of a query and as its projection — the set properties of a projection are the
 * fields to fetch.
 */

/** A closed set of values, stored as text: an `addEnm` field. */
export const ProductKind = {
    GOOD: 'GOOD',
    SERVICE: 'SERVICE',
    DIGITAL: 'DIGITAL'
} as const
export type ProductKind = (typeof ProductKind)[keyof typeof ProductKind]
export const PRODUCT_KINDS = Object.values(ProductKind)

/**
 * Not a column: computed by the query from the row and the reference day of the request (the ambient `day`).
 *
 * - `INACTIVE` — `active` is false.
 * - `EXPIRED` — `validUntil` is before the day.
 * - `EXPIRING` — `validUntil` is within 30 days of it.
 * - `ACTIVE` — everything else.
 */
export const Situation = {
    ACTIVE: 'ACTIVE',
    EXPIRING: 'EXPIRING',
    EXPIRED: 'EXPIRED',
    INACTIVE: 'INACTIVE'
} as const
export type Situation = (typeof Situation)[keyof typeof Situation]
export const SITUATIONS = Object.values(Situation)

/** How many days ahead of the reference day a product counts as `EXPIRING`. */
export const EXPIRING_WITHIN_DAYS = 30

/** The languages the lab's texts are kept in. The request picks one through the ambient values. */
export const Locale = {
    EN_US: 'en-US',
    PT_BR: 'pt-BR'
} as const
export type Locale = (typeof Locale)[keyof typeof Locale]
export const LOCALES = Object.values(Locale)

/**
 * A category of products.
 *
 * - `name` is translated: the column for the request's language when it has a text, the English one otherwise.
 * - `parent` is a to-one relation whose key column is **nullable**: a root category has no parent, and reads with
 *   the field absent — not as an empty object.
 * - `products` is a one-to-many collection. Its projection carries its own criteria, ordering and slice
 *   (`ProjectionList`): "the three most expensive active products of each category" is one query.
 */
export interface Category {
    id?: number
    name?: string
    parent?: Category
    products?: Product[]
}

/** A tag. Its name is unique (`UNIQUE` in SQL, a unique constraint of the memory table). */
export interface Tag {
    id?: number
    name?: string
}

/** Free attributes of a product, kept as one JSON document (`jsonb`): an `addJson` field. */
export interface ProductAttributes {
    color?: string
    sizes?: string[]
    warrantyMonths?: number
    dimensions?: { width: number; height: number; depth: number }
}

/**
 * A product: the table that carries one column of every kind.
 *
 * | Property      | Kind     | What it shows                                                                    |
 * | ------------- | -------- | -------------------------------------------------------------------------------- |
 * | `id`          | i64      | the key; given by a sequence                                                     |
 * | `sku`         | str      | `UNIQUE` and `VARCHAR(12)`: a duplicate or a longer text is refused              |
 * | `name`        | str      | translated by the request's language (`name_pt`)                                 |
 * | `kind`        | enm      | a closed set of values stored as text                                            |
 * | `price`       | dec      | `NUMERIC(12, 2)`, carried as exact text — never a binary fraction                |
 * | `weightKg`    | f64      | `DOUBLE PRECISION`, nullable                                                     |
 * | `rating`      | i32      | `INTEGER`, nullable                                                              |
 * | `active`      | bit      | `BOOLEAN`                                                                        |
 * | `releasedOn`  | date     | `DATE`, carried as `YYYY-MM-DD` text: a day has no time zone                     |
 * | `validUntil`  | date     | the day `situation` is computed against                                          |
 * | `createdAt`   | odt      | `TIMESTAMPTZ`: an instant                                                        |
 * | `updatedAt`   | ldt      | `TIMESTAMP`: a wall-clock time, kept in UTC                                      |
 * | `thumbnail`   | bin      | `BYTEA`, carried as Base64 inside the row's JSON                                 |
 * | `attributes`  | json     | `JSONB`, read as the value `JSON.parse` would answer                             |
 * | `category`    | to-one   | nullable foreign key                                                             |
 * | `replacement` | to-one   | a **loose** reference: no foreign key, so it may point to a product that is gone |
 * | `tagIds`      | values   | one column of a child table as a list of values (`addValueListField`)            |
 * | `tags`        | set      | a `Set` of beans through the composite-key table `product_tag`                   |
 * | `notes`       | list     | an **owned** list, by position, written with `diffChildren`                      |
 * | `moves`       | list     | a child collection with its own criteria, ordering and slice                     |
 * | `situation`   | computed | an enum computed from the row and the request's reference day                    |
 * | `stock`       | computed | the sum of the stock moves, joined on demand (`JsonJoin`)                        |
 */
export interface Product {
    id?: number
    sku?: string
    name?: string
    kind?: ProductKind
    price?: string
    weightKg?: number
    rating?: number
    active?: boolean
    releasedOn?: string
    validUntil?: string
    createdAt?: Date
    updatedAt?: Date
    thumbnail?: Uint8Array
    attributes?: ProductAttributes
    category?: Category
    replacement?: Product
    tagIds?: number[]
    tags?: Set<Tag>
    notes?: ProductNote[]
    moves?: StockMove[]
    situation?: Situation
    stock?: number
}

/**
 * A note of a product: an owned list addressed by position (`product_id`, `pos` is the primary key — composite).
 *
 * `text` is translated like a name, and a write in one language leaves the other language's column as it was:
 * `diffChildren` writes only the columns the item carries.
 */
export interface ProductNote {
    pos?: number
    text?: string
}

/** A movement of stock: what the aggregates group and sum, and what a product's `stock` adds up. */
export interface StockMove {
    id?: number
    quantity?: number
    movedAt?: Date
    note?: string
    product?: Product
}
