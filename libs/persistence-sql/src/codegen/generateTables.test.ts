import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { insertInto, select, type SqlExecutor } from '../sql/Statement.js'
import type { Column, Sequence, Table } from '../sql/Table.js'
import { GENERATED_HEADER, generateTables, type GeneratedFile } from './generateTables.js'

// The classes generateTables writes from a schema's catalog: their text, that they compile with the types the catalog
// gives, and that they read and write the tables.

const SRC = dirname(dirname(fileURLToPath(import.meta.url)))
const PACKAGE = dirname(SRC)

const DDL = `
CREATE SCHEMA shop;
CREATE TYPE shop.mood AS ENUM ('happy', 'sad');
CREATE DOMAIN shop.positive AS integer CHECK (VALUE > 0);
CREATE TABLE shop.order_item (
    order_id integer, line integer, product_id bigint NOT NULL, qty numeric(10, 2), note text,
    PRIMARY KEY (order_id, line));
COMMENT ON TABLE shop.order_item IS 'the lines of an order';
COMMENT ON COLUMN shop.order_item.note IS 'the buyer''s note';
CREATE TABLE shop.customer (
    id serial PRIMARY KEY, name varchar(80) NOT NULL, code bigint GENERATED ALWAYS AS IDENTITY,
    tags text[], mood shop.mood, born date, seen timestamptz, payload jsonb, photo bytea,
    active boolean NOT NULL DEFAULT true, score shop.positive, "Weird Name" text,
    upper_name text GENERATED ALWAYS AS (upper(name)) STORED);
CREATE TABLE shop."index" (id integer PRIMARY KEY);
CREATE TABLE public.elsewhere (id integer PRIMARY KEY);`

describe('generateTables — PGlite', () => {
    let pglite: PGlite
    let executor: SqlExecutor
    let dir: string
    let files: GeneratedFile[]
    let importFrom: string

    beforeAll(async () => {
        pglite = await PGlite.create()
        await pglite.exec(DDL)
        executor = {
            query: async (text, params) => {
                const r = await pglite.query<Record<string, unknown>>(text, params as unknown[])
                return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }
            }
        }
        // in the package, where the test runner compiles TypeScript (ignored by git, deleted after)
        await mkdir(join(PACKAGE, '.test-work'), { recursive: true })
        dir = await mkdtemp(join(PACKAGE, '.test-work', 'tables-'))
        importFrom = relative(dir, join(SRC, 'index.js'))
        files = await generateTables(executor, { schema: 'shop', importFrom })
        for (const f of files) await writeFile(join(dir, f.path), f.source)
    }, 60_000)

    afterAll(async () => {
        await pglite?.close()
        if (dir !== undefined) await rm(dir, { recursive: true, force: true })
        // the folder too, once no other run holds a file in it
        await rmdir(join(PACKAGE, '.test-work')).catch(() => undefined)
    })

    it('a file a table of the schema, named by its class, and an index; public left out', () => {
        expect(files.map((f) => f.path)).toEqual(['Customer.ts', 'IndexTable.ts', 'OrderItem.ts', 'index.ts'])
        expect(files.every((f) => f.source.startsWith(GENERATED_HEADER))).toBe(true)
        expect(files.at(-1)!.source).toContain(
            "export * from './Customer.js'\nexport * from './IndexTable.js'\nexport * from './OrderItem.js'\n"
        )
    })

    it('the columns in order, typed, nullable unless NOT NULL, the composite primary key marked', () => {
        expect(files.find((f) => f.path === 'OrderItem.ts')!.source).toBe(
            [
                `${GENERATED_HEADER} from the schema shop: run it again after a migration, do not edit.`,
                '',
                `import { Table } from '${importFrom}'`,
                '',
                '/** shop.order_item: the lines of an order */',
                'export class OrderItem extends Table {',
                '    static readonly ORDER_ITEM = new OrderItem()',
                '',
                '    constructor(alias?: string) {',
                "        super('order_item', alias, 'shop')",
                '    }',
                '',
                '    /** integer, not null, primary key */',
                "    readonly ORDER_ID = this.column<number>('order_id', { primaryKey: true })",
                '',
                '    /** integer, not null, primary key */',
                "    readonly LINE = this.column<number>('line', { primaryKey: true })",
                '',
                '    /** bigint, not null */',
                "    readonly PRODUCT_ID = this.column<number>('product_id')",
                '',
                '    /** numeric(10,2) */',
                "    readonly QTY = this.column<number | null>('qty')",
                '',
                "    /** text, the buyer's note */",
                "    readonly NOTE = this.column<string | null>('note')",
                '}',
                '',
                'export const ORDER_ITEM = OrderItem.ORDER_ITEM',
                ''
            ].join('\n')
        )
        const customer = files.find((f) => f.path === 'Customer.ts')!.source
        for (const line of [
            `import { Sequence, Table } from '${importFrom}'`,
            "    readonly ID = this.column<number>('id', { primaryKey: true })",
            "    readonly NAME = this.column<string>('name')",
            '    /** bigint, not null, generated always as identity */',
            "    readonly TAGS = this.column<string[] | null>('tags')",
            "    readonly MOOD = this.column<'happy' | 'sad' | null>('mood')",
            "    readonly BORN = this.column<string | null>('born')",
            "    readonly PAYLOAD = this.column<unknown | null>('payload')",
            "    readonly PHOTO = this.column<Uint8Array | null>('photo')",
            '    /** boolean, not null, has a default */',
            "    readonly SCORE = this.column<number | null>('score')",
            "    readonly WEIRD_NAME = this.column<string | null>('Weird Name')",
            '    /** text, generated, not written */',
            "export const CUSTOMER_ID_SEQ = new Sequence('customer_id_seq', 'shop')",
            "export const CUSTOMER_CODE_SEQ = new Sequence('customer_code_seq', 'shop')"
        ]) {
            expect(customer).toContain(line)
        }
    })

    it('compiles, with the types of the catalog', async () => {
        // each column of the exact type: a Column<T> is invariant (it is read and compared)
        const check = [
            "import type { Column } from '" + importFrom.replace(/index\.js$/, 'sql/Table.js') + "'",
            "import { CUSTOMER, CUSTOMER_ID_SEQ, ORDER_ITEM, IndexTable } from './index.js'",
            'const id: Column<number> = CUSTOMER.ID',
            'const name: Column<string> = CUSTOMER.NAME',
            "const mood: Column<'happy' | 'sad' | null> = CUSTOMER.MOOD",
            'const tags: Column<string[] | null> = CUSTOMER.TAGS',
            'const qty: Column<number | null> = ORDER_ITEM.QTY',
            'const product: Column<number> = ORDER_ITEM.PRODUCT_ID',
            '// @ts-expect-error a nullable column is not a Column<string>',
            'const note: Column<string> = ORDER_ITEM.NOTE',
            'const seq: string = CUSTOMER_ID_SEQ.name',
            'export const all = [id, name, mood, tags, qty, product, note, seq, new IndexTable()]'
        ].join('\n')
        await writeFile(join(dir, 'check.ts'), check + '\n')
        await writeFile(
            join(dir, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    target: 'ES2024',
                    lib: ['ES2024'],
                    module: 'ESNext',
                    moduleResolution: 'Bundler',
                    types: [],
                    skipLibCheck: true
                },
                files: [...files.map((f) => f.path), 'check.ts']
            })
        )
        const run = promisify(execFile)
        const result = await run('pnpm', ['exec', 'tsc', '-p', join(dir, 'tsconfig.json')], { cwd: PACKAGE }).catch(
            (error: { stdout?: string; stderr?: string }) => ({
                stdout: error.stdout ?? '',
                stderr: error.stderr ?? 'failed'
            })
        )
        expect(result.stdout + result.stderr).toBe('')
    }, 120_000)

    it('the classes read and write the tables, the schema named', async () => {
        const generated = (await import(pathToFileURL(join(dir, 'index.ts')).href)) as {
            CUSTOMER: Table & { [column: string]: Column }
            ORDER_ITEM: Table & { [column: string]: Column }
            CUSTOMER_ID_SEQ: Sequence
        }
        const { CUSTOMER: c, ORDER_ITEM: o, CUSTOMER_ID_SEQ } = generated
        expect(c.qualifiedName).toBe('"shop"."customer"')
        expect(o.primaryKey().map((k) => k.name)).toEqual(['order_id', 'line'])
        expect(c.fields().map((k) => k.name)).toEqual([
            'id',
            'name',
            'code',
            'tags',
            'mood',
            'born',
            'seen',
            'payload',
            'photo',
            'active',
            'score',
            'Weird Name',
            'upper_name'
        ])
        const written = await insertInto(c)
            .set(c['NAME']!, 'Ana')
            .set(c['MOOD']!, 'happy')
            .set(c['WEIRD_NAME']!, 'w')
            .returning(c['ID']!, c['CODE']!, c['UPPER_NAME']!, c['ACTIVE']!)
            .fetch(executor)
        expect(written).toEqual([{ id: 1, code: 1, upper_name: 'ANA', active: true }])
        const next = await select(CUSTOMER_ID_SEQ.nextval().as('n')).fetchOne(executor)
        expect(next).toEqual({ n: 2 })
        await insertInto(o)
            .set(o['ORDER_ID']!, 1)
            .set(o['LINE']!, 1)
            .set(o['PRODUCT_ID']!, 7)
            .onConflict(o['ORDER_ID']!, o['LINE']!)
            .doNothing()
            .execute(executor)
        const a = o.as('a')
        expect(await select(a['PRODUCT_ID']!, a['QTY']!).from(a).fetch(executor)).toEqual([
            { product_id: 7, qty: null }
        ])
    })

    it('public by default: the schema left to the search_path, unless qualify', async () => {
        const plain = await generateTables(executor)
        expect(plain.map((f) => f.path)).toEqual(['Elsewhere.ts', 'index.ts'])
        expect(plain[0]!.source).toContain("super('elsewhere', alias)")
        expect(plain[0]!.source).toContain("from 'wdc-persistence-sql'")
        const qualified = await generateTables(executor, { qualify: true, tables: (name) => name === 'elsewhere' })
        expect(qualified[0]!.source).toContain("super('elsewhere', alias, 'public')")
    })
})
