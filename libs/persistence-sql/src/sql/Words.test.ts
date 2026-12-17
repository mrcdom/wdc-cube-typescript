import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TextCriterion, Words } from 'wdc-persistence-domain'

import { CriterionTranslator } from '../json/CriterionTranslator.js'
import { or, type Condition } from './Field.js'
import { renderSql } from './Sql.js'
import { Table } from './Table.js'
import { foldIndex, trigramDdl, wordsDdl, wordsIndex } from './Words.js'

type Rows = Record<string, unknown>[]

/** A database to check the DDL on: statements with parameters, and scripts. */
interface Db {
    query(sql: string, params?: unknown[]): Promise<Rows>
    exec(sql: string): Promise<void>
}

class EnPerson extends Table {
    constructor(alias?: string) {
        super('PERSON', alias)
    }
    readonly NAME = this.column<string>('NAME')
    readonly CITY = this.column<string>('CITY')
}

const PERSON = new EnPerson()

/** Every code point but the surrogates and NUL, which no text holds. */
function everyCodePoint(): string[] {
    const all: string[] = []
    for (let cp = 1; cp <= 0x10ffff; cp++) {
        if (cp < 0xd800 || cp > 0xdfff) all.push(String.fromCodePoint(cp))
    }
    return all
}

/** The condition the framework writes for a request on a text column. */
function asked(build: (c: TextCriterion<unknown>) => void, column = PERSON.NAME): Condition {
    const criterion = new TextCriterion<unknown>(null, 'x')
    build(criterion)
    return CriterionTranslator.translate(column, criterion)!
}

const FIRST = ['José', 'João', 'Ana', 'Márcia', 'Antônio', 'Luís', 'Conceição', 'Sérgio', 'Inês', 'Fábio']
const LAST = [
    'Silva',
    'Araújo',
    'Magalhães',
    'Brandão',
    'Simões',
    'Gonçalves',
    'São Thiago',
    'Falcão',
    'Æsir',
    'Straße'
]

/** `count` rows: a name of three parts and a number, and a city. */
function people(count: number): { name: string; city: string }[] {
    return Array.from({ length: count }, (_, i) => ({
        name: `${FIRST[i % 10]} ${LAST[Math.floor(i / 10) % 10]} ${LAST[(i * 7) % 10]} ${i}`,
        city: LAST[(i * 3) % 10]!
    }))
}

/** The checks of the words DDL, over a database that has `pg_trgm`. */
function wordsChecks(open: () => Promise<Db>) {
    let db: Db

    beforeAll(async () => {
        db = await open()
        await db.exec(trigramDdl())
        await db.exec(wordsDdl())
        await db.exec(`CREATE TABLE "PERSON" ("ID" INTEGER PRIMARY KEY, "NAME" TEXT COLLATE "C", "CITY" TEXT)`)
        const rows = people(4000)
        await db.query(
            'INSERT INTO "PERSON" SELECT i, n, c FROM unnest($1::int[], $2::text[], $3::text[]) AS r(i, n, c)',
            [rows.map((_, i) => i), rows.map((r) => r.name), rows.map((r) => r.city)]
        )
        await db.exec(wordsIndex('IX_PERSON_NAME_WORDS', 'PERSON', 'NAME'))
        await db.exec(foldIndex('IX_PERSON_NAME_FOLD', 'PERSON', 'NAME'))
        await db.exec(foldIndex('IX_PERSON_CITY_FOLD', 'PERSON', 'CITY'))
        await db.exec('ANALYZE "PERSON"')
    }, 60_000)

    it('folds every code point as Words.fold, whatever the collation', async () => {
        const all = everyCodePoint()
        for (const collation of ['default', 'C']) {
            const rows = await db.query(`SELECT wdc_fold(c COLLATE "${collation}") AS f FROM unnest($1::text[]) c`, [
                all
            ])
            const wrong = all.filter((c, i) => rows[i]!['f'] !== Words.fold(c))
            expect(wrong.map((c) => `U+${c.codePointAt(0)!.toString(16)}`)).toEqual([])
        }
        expect(await db.query(`SELECT wdc_fold('ΟΔΟΣ Straße ǅemal İstanbul Æsir ŁÓDŹ') AS f`)).toEqual([
            { f: Words.fold('ΟΔΟΣ Straße ǅemal İstanbul Æsir ŁÓDŹ') }
        ])
    }, 60_000)

    it('cuts the words as Words.split', async () => {
        // every code point, in texts of 40 neighbours: letters, digits, marks and separators side by side
        const all = everyCodePoint()
        const texts: string[] = ["Farmácia São-José d'Ávila S.A. 12A", 'Москва & Café ½ ²', '  ,;-  ']
        for (let i = 0; i < all.length; i += 40) texts.push(all.slice(i, i + 40).join(''))
        const rows = await db.query(
            `SELECT tsvector_to_array(wdc_words(t COLLATE "C")) AS w FROM unnest($1::text[]) WITH ORDINALITY AS u(t, n) ORDER BY n`,
            [texts]
        )
        const wrong = texts.filter((t, i) => {
            const own = [...(rows[i]!['w'] as string[])].sort()
            return JSON.stringify(own) !== JSON.stringify([...new Set(Words.split(t))].sort())
        })
        expect(wrong).toEqual([])
    }, 60_000)

    it('asks each word as a prefix, all of them required', async () => {
        const [row] = await db.query(
            `SELECT wdc_words_query('Farm, SÃO!')::text AS q,
                    wdc_words('Farmácia São José') @@ wdc_words_query('farm sao') AS a,
                    wdc_words('Farmácia São José') @@ wdc_words_query('jose FARMACIA') AS b,
                    wdc_words('Farmácia São José') @@ wdc_words_query('arma') AS c,
                    wdc_words('Farmácia São José') @@ wdc_words_query('farm xyz') AS d`
        )
        expect(row).toEqual({ q: "'farm':* & 'sao':*", a: true, b: true, c: false, d: false })
    })

    it('leaves out a word too long for a lexeme, and writes its row', async () => {
        const kept = '𠀀'.repeat(511) // 2044 bytes, the longest a word of 4-byte letters can be
        const dropped = '𠀀'.repeat(512)
        const ascii = 'b'.repeat(3000)
        await db.exec(`CREATE TABLE "LONG_WORDS" ("T" TEXT)`)
        await db.exec(wordsIndex('IX_LONG_WORDS', 'LONG_WORDS', 'T'))
        const texts = [`Farmácia ${ascii} São`, `${dropped} x ${kept}`, ascii, `${kept}-${dropped}`]
        await db.query('INSERT INTO "LONG_WORDS" SELECT t FROM unnest($1::text[]) AS t', [texts])
        const rows = await db.query(
            `SELECT tsvector_to_array(wdc_words(t)) AS w FROM unnest($1::text[]) WITH ORDINALITY AS u(t, n) ORDER BY n`,
            [texts]
        )
        expect(rows.map((r) => [...(r['w'] as string[])].sort())).toEqual([
            ['farmacia', 'sao'],
            [kept, 'x'].sort(),
            [],
            [kept]
        ])
        const [row] = await db.query(
            `SELECT wdc_words_query($1)::text AS q,
                    (SELECT count(*)::int FROM "LONG_WORDS" WHERE wdc_words("T") @@ wdc_words_query($1)) AS n`,
            [`farm ${ascii}`]
        )
        expect(row).toEqual({ q: "'farm':*", n: 1 })
        await db.exec(`DROP TABLE "LONG_WORDS"`)
    })

    it('answers a folded pattern and the words through their indexes, in custom and generic plans', async () => {
        const cases: [string, Condition, (p: { name: string; city: string }) => boolean][] = [
            [
                'containingFolded',
                asked((c) => c.containingFolded('BRANDÃO 12')),
                (p) => Words.fold(p.name).includes('brandao 12')
            ],
            [
                'startingWithFolded',
                asked((c) => c.startingWithFolded('josé araujo')),
                (p) => Words.fold(p.name).startsWith('jose araujo')
            ],
            ['flike', asked((c) => c.flike('%strasse%sao%')), (p) => /strasse.*sao/.test(Words.fold(p.name))],
            [
                'an OR of two fields',
                or(
                    asked((c) => c.containingFolded('falcão 33')),
                    asked((c) => c.containingFolded('ÆSIR'), PERSON.CITY)
                ),
                (p) => Words.fold(p.name).includes('falcao 33') || Words.fold(p.city).includes('aesir')
            ],
            ['matchingWords', asked((c) => c.matchingWords('stras 12')), (p) => Words.matches(p.name, ['stras', '12'])]
        ]
        await db.exec('SET enable_seqscan = off')
        try {
            for (const [label, condition, expected] of cases) {
                const { sql, params } = renderSql(condition)
                const select = `SELECT "ID" AS id FROM "PERSON" WHERE ${sql} ORDER BY "ID"`
                const ids = (await db.query(select, params)).map((r) => r['id'])
                const want = people(4000).flatMap((p, i) => (expected(p) ? [i] : []))
                expect(ids, label).toEqual(want)
                expect(want.length, label).toBeGreaterThan(0)

                const custom = await db.query(`EXPLAIN (COSTS OFF) ${select}`, params)
                const name = `words_${label.replace(/\W/g, '_')}`
                await db.exec(`PREPARE ${name} AS ${select}`)
                await db.exec('SET plan_cache_mode = force_generic_plan')
                const literals = params.map((p) => `'${String(p).replaceAll("'", "''")}'`).join(', ')
                const generic = await db.query(`EXPLAIN (COSTS OFF) EXECUTE ${name}(${literals})`)
                await db.exec(`RESET plan_cache_mode; DEALLOCATE ${name}`)
                for (const plan of [custom, generic]) {
                    const text = plan.map((r) => r['QUERY PLAN']).join('\n')
                    expect(text, label).toMatch(/Bitmap Index Scan on "IX_PERSON_(NAME|CITY)_(FOLD|WORDS)"/)
                    expect(text, label).not.toMatch(/Seq Scan/)
                }
            }
        } finally {
            await db.exec('RESET enable_seqscan')
        }
    }, 60_000)
}

describe('wordsDdl — PGlite', () => {
    let pglite: PGlite
    afterAll(() => pglite?.close())
    wordsChecks(async () => {
        pglite = await PGlite.create({ extensions: { pg_trgm } })
        return {
            query: async (sql, params) => (await pglite.query<Record<string, unknown>>(sql, params)).rows,
            exec: async (sql) => {
                await pglite.exec(sql)
            }
        }
    })
})

const PG_URL = process.env.WDC_PG_URL

describe.skipIf(!PG_URL)('wordsDdl — PostgreSQL (WDC_PG_URL)', () => {
    const schema = `wdc_words_${process.pid}_${Date.now()}`
    let client: pg.Client
    afterAll(async () => {
        await client?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        await client?.end()
    })
    wordsChecks(async () => {
        client = new pg.Client({ connectionString: PG_URL })
        await client.connect()
        await client.query(`CREATE SCHEMA "${schema}"`)
        await client.query(`SET search_path = "${schema}", public`)
        return {
            query: async (sql, params) => (await client.query<Record<string, unknown>>(sql, params)).rows,
            exec: async (sql) => {
                await client.query(sql)
            }
        }
    })
})
