import { Sequence, Table } from 'wdc-persistence-sql'

/**
 * The lab's schema: six tables, declared once for the typed SQL model and once as DDL.
 *
 * A `Table` subclass per table, a typed `Column` per column. An instance is aliasable (`PRODUCT.as('p')`), and the
 * statements render with quoted identifiers and bound parameters — a value is never inlined.
 */

// #region schema
export class CategoryTable extends Table {
    static readonly CATEGORY = new CategoryTable()

    constructor(alias?: string) {
        super('category', alias)
    }

    readonly ID = this.column<number>('id', { primaryKey: true })
    readonly NAME = this.column<string>('name')
    /** The Portuguese name; `NULL` falls back to `name`. */
    readonly NAME_PT = this.column<string | null>('name_pt')
    /** Nullable: a root category has no parent. */
    readonly PARENT_ID = this.column<number | null>('parent_id')
}

export class TagTable extends Table {
    static readonly TAG = new TagTable()

    constructor(alias?: string) {
        super('tag', alias)
    }

    readonly ID = this.column<number>('id', { primaryKey: true })
    readonly NAME = this.column<string>('name')
}

export class ProductTable extends Table {
    static readonly PRODUCT = new ProductTable()

    constructor(alias?: string) {
        super('product', alias)
    }

    readonly ID = this.column<number>('id', { primaryKey: true })
    readonly SKU = this.column<string>('sku')
    readonly NAME = this.column<string>('name')
    readonly NAME_PT = this.column<string | null>('name_pt')
    readonly KIND = this.column<string>('kind')
    /** `NUMERIC(12, 2)`: compared as a number, read as exact text. */
    readonly PRICE = this.column<number | string>('price')
    readonly WEIGHT_KG = this.column<number | null>('weight_kg')
    readonly RATING = this.column<number | null>('rating')
    readonly ACTIVE = this.column<boolean>('active')
    readonly RELEASED_ON = this.column<string | null>('released_on')
    readonly VALID_UNTIL = this.column<string | null>('valid_until')
    readonly CREATED_AT = this.column<Date | string>('created_at')
    /** `TIMESTAMP` without time zone, written in UTC (`toUtcLdt`). */
    readonly UPDATED_AT = this.column<Date | string | null>('updated_at')
    readonly THUMBNAIL = this.column<Uint8Array | null>('thumbnail')
    readonly ATTRIBUTES = this.column<unknown>('attributes')
    readonly CATEGORY_ID = this.column<number | null>('category_id')
    /** No foreign key: a loose reference. */
    readonly REPLACEMENT_ID = this.column<number | null>('replacement_id')
}

/** A composite primary key: (`product_id`, `tag_id`). */
export class ProductTagTable extends Table {
    static readonly PRODUCT_TAG = new ProductTagTable()

    constructor(alias?: string) {
        super('product_tag', alias)
    }

    readonly PRODUCT_ID = this.column<number>('product_id', { primaryKey: true })
    readonly TAG_ID = this.column<number>('tag_id', { primaryKey: true })
}

/** An owned list addressed by position: a composite primary key (`product_id`, `pos`). */
export class ProductNoteTable extends Table {
    static readonly PRODUCT_NOTE = new ProductNoteTable()

    constructor(alias?: string) {
        super('product_note', alias)
    }

    readonly PRODUCT_ID = this.column<number>('product_id', { primaryKey: true })
    readonly POS = this.column<number>('pos', { primaryKey: true })
    readonly TEXT = this.column<string>('text')
    readonly TEXT_PT = this.column<string | null>('text_pt')
}

export class StockMoveTable extends Table {
    static readonly STOCK_MOVE = new StockMoveTable()

    constructor(alias?: string) {
        super('stock_move', alias)
    }

    readonly ID = this.column<number>('id', { primaryKey: true })
    readonly PRODUCT_ID = this.column<number>('product_id')
    /** Positive in, negative out. */
    readonly QUANTITY = this.column<number>('quantity')
    readonly MOVED_AT = this.column<Date | string>('moved_at')
    readonly NOTE = this.column<string | null>('note')
}

export const CATEGORY = CategoryTable.CATEGORY
export const TAG = TagTable.TAG
export const PRODUCT = ProductTable.PRODUCT
export const PRODUCT_TAG = ProductTagTable.PRODUCT_TAG
export const PRODUCT_NOTE = ProductNoteTable.PRODUCT_NOTE
export const STOCK_MOVE = StockMoveTable.STOCK_MOVE

export const SQ_CATEGORY = new Sequence('sq_category')
export const SQ_TAG = new Sequence('sq_tag')
export const SQ_PRODUCT = new Sequence('sq_product')
export const SQ_STOCK_MOVE = new Sequence('sq_stock_move')
// #endregion schema

/**
 * The DDL. Text columns are `COLLATE "C"`: text orders by code point, as the memory backend orders it, whatever the
 * server's locale — so the two backends can be compared row by row.
 */
// #region ddl
export const LAB_DDL = `
CREATE TABLE category (
    id        BIGINT PRIMARY KEY,
    name      VARCHAR(80) COLLATE "C" NOT NULL,
    name_pt   VARCHAR(80) COLLATE "C",
    parent_id BIGINT REFERENCES category (id)
);

CREATE TABLE tag (
    id   BIGINT PRIMARY KEY,
    name VARCHAR(40) COLLATE "C" NOT NULL,
    CONSTRAINT uk_tag_name UNIQUE (name)
);

CREATE TABLE product (
    id             BIGINT PRIMARY KEY,
    sku            VARCHAR(12) COLLATE "C" NOT NULL,
    name           VARCHAR(120) COLLATE "C" NOT NULL,
    name_pt        VARCHAR(120) COLLATE "C",
    kind           VARCHAR(10) COLLATE "C" NOT NULL,
    price          NUMERIC(12, 2) NOT NULL,
    weight_kg      DOUBLE PRECISION,
    rating         INTEGER,
    active         BOOLEAN NOT NULL,
    released_on    DATE,
    valid_until    DATE,
    created_at     TIMESTAMPTZ NOT NULL,
    updated_at     TIMESTAMP,
    thumbnail      BYTEA,
    attributes     JSONB,
    category_id    BIGINT REFERENCES category (id),
    replacement_id BIGINT,
    CONSTRAINT uk_product_sku UNIQUE (sku)
);
CREATE INDEX ix_product_category ON product (category_id);

CREATE TABLE product_tag (
    product_id BIGINT NOT NULL REFERENCES product (id),
    tag_id     BIGINT NOT NULL REFERENCES tag (id),
    PRIMARY KEY (product_id, tag_id)
);

CREATE TABLE product_note (
    product_id BIGINT NOT NULL REFERENCES product (id),
    pos        INTEGER NOT NULL,
    text       VARCHAR(200) COLLATE "C" NOT NULL,
    text_pt    VARCHAR(200) COLLATE "C",
    PRIMARY KEY (product_id, pos)
);

CREATE TABLE stock_move (
    id         BIGINT PRIMARY KEY,
    product_id BIGINT NOT NULL REFERENCES product (id),
    quantity   INTEGER NOT NULL,
    moved_at   TIMESTAMP NOT NULL,
    note       VARCHAR(80) COLLATE "C"
);
CREATE INDEX ix_stock_move_product ON stock_move (product_id);

CREATE SEQUENCE sq_category;
CREATE SEQUENCE sq_tag;
CREATE SEQUENCE sq_product;
CREATE SEQUENCE sq_stock_move;
`
// #endregion ddl

/** Drops what {@link LAB_DDL} creates, so a reset starts from nothing. */
export const LAB_DROP = `
DROP TABLE IF EXISTS stock_move, product_note, product_tag, product, tag, category CASCADE;
DROP SEQUENCE IF EXISTS sq_category, sq_tag, sq_product, sq_stock_move;
`

/** The tables in the order the overview lists them. */
export const LAB_TABLES = ['category', 'tag', 'product', 'product_tag', 'product_note', 'stock_move'] as const
