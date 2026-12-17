/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

// The stock suite of the conformance (`wdc-persistence-conformance`) over SQL — the reference the search engines are
// checked against: the levels are a child table, a condition on one level is an `EXISTS` over it, and the order by
// the unit's stock a correlated subquery. Test-only: not compiled into `lib/`.

import {
    AbstractReadOnlyRepository,
    Aggregates,
    ProjectionValues,
    RowCap,
    type AggregateSpec,
    type AggregatingRepository,
    type StreamOptions,
    type TransactionService
} from 'wdc-persistence-domain'
import type { Stock, StockCriteria, StockedProduct, StockLevel } from 'wdc-persistence-conformance'

import { CriterionTranslator } from '../json/CriterionTranslator.js'
import type { JsonQuery } from '../json/JsonQuery.js'
import { JsonQueryBuilder } from '../json/JsonQueryBuilder.js'
import { exists, noCondition, sql, subquery, val, type Condition, type SortField } from '../sql/Field.js'
import { insertInto, select, selectOne, type SqlExecutor } from '../sql/Statement.js'
import { Table } from '../sql/Table.js'

export class EnStockItem extends Table {
    static readonly EN_STOCKITEM = new EnStockItem()

    constructor(alias?: string) {
        super('EN_STOCKITEM', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly NAME = this.column<string>('NAME')
}

export class EnStockLevel extends Table {
    static readonly EN_STOCKLEVEL = new EnStockLevel()

    constructor(alias?: string) {
        super('EN_STOCKLEVEL', alias)
    }

    readonly ID = this.column<number>('ID', { primaryKey: true })
    readonly ITEMID = this.column<number>('ITEMID')
    readonly UNITID = this.column<number>('UNITID')
    readonly QUANTITY = this.column<number>('QUANTITY')
    readonly MINIMUM = this.column<number>('MINIMUM')
    readonly STATUS = this.column<string>('STATUS')
    readonly COUNTED = this.column<string>('COUNTED')
}

const EN_STOCKITEM = EnStockItem.EN_STOCKITEM
const EN_STOCKLEVEL = EnStockLevel.EN_STOCKLEVEL

/** The tables of the stock suite: the products, and their levels per unit (a product may have two in a unit). */
export const STOCK_DDL = `
CREATE TABLE "EN_STOCKITEM" (
    "ID" BIGINT NOT NULL,
    "NAME" VARCHAR(255) COLLATE "C" NOT NULL,
    CONSTRAINT "PK_STOCKITEM" PRIMARY KEY ("ID")
);
CREATE TABLE "EN_STOCKLEVEL" (
    "ID" BIGINT NOT NULL,
    "ITEMID" BIGINT NOT NULL,
    "UNITID" INTEGER NOT NULL,
    "QUANTITY" INTEGER NOT NULL,
    "MINIMUM" INTEGER NOT NULL,
    "STATUS" VARCHAR(20) COLLATE "C" NOT NULL,
    "COUNTED" DATE,
    CONSTRAINT "PK_STOCKLEVEL" PRIMARY KEY ("ID"),
    CONSTRAINT "FK_STOCKLEVEL_ITEM" FOREIGN KEY ("ITEMID") REFERENCES "EN_STOCKITEM" ("ID")
);
CREATE INDEX "IX_STOCKLEVEL_ITEM" ON "EN_STOCKLEVEL" ("ITEMID", "UNITID");
`

/** Empties the stock tables: each check starts from an empty stock. */
export const STOCK_RESET = `TRUNCATE "EN_STOCKLEVEL", "EN_STOCKITEM";`

/** The stock over SQL: `executor` runs the statements, `transactions` drives the writes of `add`. */
export function createSqlStock(executor: SqlExecutor, transactions: TransactionService): Stock {
    const PV = ProjectionValues.INSTANCE

    /** The unit's levels of the item: `SELECT agg FROM levels WHERE item = t.ID AND unit = u`. */
    const ofUnit = (t: EnStockItem, unit: number | undefined, agg: (l: EnStockLevel) => unknown) => {
        const l = EN_STOCKLEVEL.as('sl')
        return subquery<number>(
            select(sql`${agg(l)}`)
                .from(l)
                .where(l.ITEMID.eq(t.ID))
                .and(l.UNITID.eq(val(unit ?? null)))
        )
    }
    const stockOf = (t: EnStockItem, unit: number | undefined) => ofUnit(t, unit, (l) => sql`sum(${l.QUANTITY})`)
    const minimumOf = (t: EnStockItem, unit: number | undefined) => ofUnit(t, unit, (l) => sql`max(${l.MINIMUM})`)

    const ordering = (t: EnStockItem, c: StockCriteria | null | undefined): SortField[] => {
        const unit = c?.unit
        switch (c?.orderBy) {
            case 'STOCK_LOW_FIRST':
                return [stockOf(t, unit).asc(), t.ID.asc()]
            case 'STOCK_HIGH_FIRST':
                return [stockOf(t, unit).desc(), t.ID.asc()]
            case 'STOCK_LOW_FIRST_NONE_AS_ZERO':
                return [sql<number>`coalesce(${stockOf(t, unit)}, 0)`.asc(), t.ID.asc()]
            case 'STOCK_HIGH_FIRST_NONE_AS_ZERO':
                return [sql<number>`coalesce(${stockOf(t, unit)}, 0)`.desc(), t.ID.asc()]
            case 'MINIMUM_HIGH_FIRST':
                return [minimumOf(t, unit).desc(), t.ID.asc()]
            case 'MINIMUM_HIGH_FIRST_NONE_LAST':
                return [minimumOf(t, unit).desc().nullsLast(), t.ID.asc()]
            default:
                return [t.ID.asc()]
        }
    }

    /** A level of the unit (of any unit, without one) with the status asked: one level, both conditions. */
    const conditions = (t: EnStockItem, c: StockCriteria | null | undefined): Condition => {
        if (c == null) return noCondition()
        const l = EN_STOCKLEVEL.as('sw')
        const status = CriterionTranslator.translate(l.STATUS, c.status())
        if (status === null) return noCondition()
        const onUnit = c.unit === undefined ? null : l.UNITID.eq(c.unit)
        return exists(
            selectOne()
                .from(l)
                .where(l.ITEMID.eq(t.ID))
                .and(CriterionTranslator.and([onUnit, status]))
        )
    }

    // prettier-ignore
    const ITEM: JsonQuery<StockedProduct, EnStockItem> = new JsonQueryBuilder<StockedProduct, EnStockItem>()
        .setAlias('si')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_STOCKITEM.as(alias))
        .setExecutor(() => executor)
        .addI64('id',   (t) => t.ID)
        .addStr('name', (t) => t.NAME)
        .build()

    /** A level of the unit (when given) with the status asked: the levels an aggregate reads. */
    const levelConditions = (l: EnStockLevel, c: StockCriteria | null | undefined): Condition => {
        if (c == null) return noCondition()
        const onUnit = c.unit === undefined ? null : l.UNITID.eq(c.unit)
        return CriterionTranslator.and([onUnit, CriterionTranslator.translate(l.STATUS, c.status())])
    }

    // prettier-ignore
    const LEVEL: JsonQuery<StockLevel, EnStockLevel> = new JsonQueryBuilder<StockLevel, EnStockLevel>()
        .setAlias('sl')
        .setBeanFactory(() => ({}))
        .setTableFactory((alias) => EN_STOCKLEVEL.as(alias))
        .setExecutor(() => executor)
        .addI32 ('unitId',   (t) => t.UNITID)
        .addI32 ('quantity', (t) => t.QUANTITY)
        .addI32 ('minimum',  (t) => t.MINIMUM)
        .addStr ('status',   (t) => t.STATUS)
        .addDate('counted',  (t) => t.COUNTED)
        .build()

    /** The aggregates over the levels: the rows of the child table, the criteria over one row. */
    const levels: AggregatingRepository<StockCriteria> = {
        aggregate<G extends string = never, M extends string = never>(
            criteria: StockCriteria,
            spec: AggregateSpec<G, M, StockCriteria>
        ) {
            const mapped = Aggregates.mapWhere(spec, (c) => (l: EnStockLevel) => levelConditions(l, c))
            return LEVEL.aggregate({ ...mapped, where: (l, q) => q.where(levelConditions(l, criteria)) })
        }
    }

    const projection = (c: StockCriteria | null | undefined): StockedProduct =>
        c?.projection ? { ...c.projection, id: PV.i64 } : { id: PV.i64, name: PV.str }

    class SqlStockRepository extends AbstractReadOnlyRepository<StockedProduct, StockCriteria, number> {
        newProjection(): StockedProduct {
            return { id: PV.i64, name: PV.str }
        }
        count(criteria: StockCriteria) {
            return ITEM.fetchCount((t, q) => q.where(conditions(t, criteria)))
        }
        async fetch(criteria: StockCriteria, offset = 0, limit = 0) {
            const rows = await ITEM.fetch(projection(criteria), (t, q) => q.where(conditions(t, criteria)), {
                orderBy: (t) => ordering(t, criteria),
                limit: RowCap.queryLimit(offset, limit),
                offset
            })
            return RowCap.fetched(limit, rows)
        }
        override fetchAfter(criteria: StockCriteria, cursor: string | null, limit: number) {
            return ITEM.fetchAfter(projection(criteria), (t, q) => q.where(conditions(t, criteria)), {
                orderBy: (t) => ordering(t, criteria),
                after: cursor,
                limit
            })
        }
        override stream(criteria: StockCriteria, options: StreamOptions) {
            return ITEM.stream(projection(criteria), (t, q) => q.where(conditions(t, criteria)), {
                ...options,
                orderBy: (t) => ordering(t, criteria)
            })
        }
        async fetchById(id: number, prj?: StockedProduct | null) {
            const found = await ITEM.fetch(prj ?? this.newProjection(), (t, q) => q.where(t.ID.eq(id)), { limit: 1 })
            return found[0] ?? null
        }
    }

    let nextItem = 1
    let nextLevel = 1
    return {
        products: new SqlStockRepository(),
        levels,
        add: (products) =>
            transactions.required(async () => {
                const ids: number[] = []
                for (const p of products) {
                    const id = nextItem++
                    await insertInto(EN_STOCKITEM)
                        .set(EN_STOCKITEM.ID, id)
                        .set(EN_STOCKITEM.NAME, p.name ?? '')
                        .execute(executor)
                    for (const l of p.levels ?? []) {
                        await insertInto(EN_STOCKLEVEL)
                            .set(EN_STOCKLEVEL.ID, nextLevel++)
                            .set(EN_STOCKLEVEL.ITEMID, id)
                            .set(EN_STOCKLEVEL.UNITID, l.unitId ?? 0)
                            .set(EN_STOCKLEVEL.QUANTITY, l.quantity ?? 0)
                            .set(EN_STOCKLEVEL.MINIMUM, l.minimum ?? 0)
                            .set(EN_STOCKLEVEL.STATUS, l.status ?? '')
                            .set(EN_STOCKLEVEL.COUNTED, l.counted ?? null)
                            .execute(executor)
                    }
                    ids.push(id)
                }
                return ids
            })
    }
}
