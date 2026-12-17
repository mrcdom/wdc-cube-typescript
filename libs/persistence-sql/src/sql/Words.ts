/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Words } from 'wdc-persistence-domain'

/** Where {@link trigramDdl} creates `pg_trgm`, and where {@link foldIndex} finds it. */
export interface TrigramDdlOptions {
    /** Schema of the `pg_trgm` extension; `public` by default. */
    readonly trigramSchema?: string
}

/**
 * The words of this many characters or more are left out of `wdc_words` and `wdc_words_query`: 511 characters take at
 * most 2044 bytes in UTF8, within the 2047 of a lexeme. `to_tsvector` too left out, with a notice, a word over 2047
 * bytes.
 */
const MAX_WORD = 512

function identifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`
}

function text(value: string): string {
    return `'${value.replaceAll("'", "''")}'`
}

/** A text with backslashes (a regular expression, a replacement), the same whatever `standard_conforming_strings`. */
function escapedText(value: string): string {
    return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/** A code point as an escape of PostgreSQL's regular expressions: `\u0301`, `\U0001d165`. */
function escaped(cp: number): string {
    return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, '0')}` : `\\U${cp.toString(16).padStart(8, '0')}`
}

/**
 * The code points the test accepts, as the ranges of a bracket expression (`\u0300-\u036f\u0483-\u0489…`), from the
 * JavaScript rule itself: whatever Unicode version the engine knows, the SQL says the same.
 */
function codePoints(accepts: RegExp): string {
    const ranges: [number, number][] = []
    for (let cp = 0; cp <= 0x10ffff; cp++) {
        if (cp === 0xd800) {
            cp = 0xdfff // no surrogate is a character of a text
            continue
        }
        if (!accepts.test(String.fromCodePoint(cp))) {
            continue
        }
        const last = ranges.at(-1)
        if (last !== undefined && last[1] === cp - 1) {
            last[1] = cp
        } else {
            ranges.push([cp, cp])
        }
    }
    return ranges.map(([from, to]) => (from === to ? escaped(from) : `${escaped(from)}-${escaped(to)}`)).join('')
}

let rule: { readonly marks: string; readonly notAWord: string } | undefined

/** The two classes of the rule, built once: about 1 100 000 code points tested, some tens of milliseconds. */
function classes() {
    rule ??= {
        marks: `[${codePoints(Words.MARK)}]`,
        notAWord: `[^${codePoints(Words.WORD_CHARACTER)}]+`
    }
    return rule
}

/**
 * `Words.fold` in SQL, over the expression `arg`: the canonical decomposition, the marks removed, the lower case, then
 * the letters of `Words.FOLDS` (one `translate` for those that become one letter, a `replace` for each of the others).
 * `Words.fold` folds the letters before the lower case; here the lower case comes first, so that only the lower-case
 * letters of `Words.FOLDS` are looked for — four `replace` instead of eight, 15% of the cost — with the same result
 * (the lower case of each upper-case letter of `Words.FOLDS` is one of them). The lower case is the one of the
 * collation `pg_unicode_fast`, the full mapping of Unicode as `toLowerCase`, whatever the collation of the column: under
 * `"C"`, `lower` changes only the ASCII letters. Every name is qualified (see {@link wordsDdl}).
 */
function foldSql(arg: string): string {
    const lower = Object.entries(Words.FOLDS).filter(([from]) => from === from.toLowerCase())
    const single = lower.filter(([, to]) => to.length === 1)
    const multi = lower.filter(([, to]) => to.length > 1)
    const decomposed = `pg_catalog.normalize(${arg}, 'NFD')`
    const unmarked = `pg_catalog.regexp_replace(${decomposed}, ${escapedText(classes().marks)}, '', 'g')`
    const lowered = `pg_catalog.lower(${unmarked} COLLATE pg_catalog.pg_unicode_fast)`
    const from = text(single.map(([letter]) => letter).join(''))
    const to = text(single.map(([, folded]) => folded).join(''))
    const translated = `pg_catalog.translate(${lowered}, ${from}, ${to})`
    return multi.reduce((acc, [from, to]) => `pg_catalog.replace(${acc}, ${text(from)}, ${text(to)})`, translated)
}

/**
 * A word of {@link MAX_WORD} characters or more, with the space before it: `(?:^| )(?:[^ ]{128}){4}[^ ]*` (a bound of
 * PostgreSQL's regular expressions is at most 255).
 */
const LONG_WORD = `(?:^| )(?:[^ ]{${MAX_WORD / 4}}){4}[^ ]*`

/**
 * The words of the folded text `arg`, separated by one space, with none at either end, and none of
 * {@link MAX_WORD} characters or more (a lexeme of `tsvector` and `tsquery` takes at most 2047 bytes, and a word longer
 * than that would fail the cast, so the `INSERT` of its row).
 */
function wordsSql(arg: string): string {
    const cut = `pg_catalog.regexp_replace(${foldSql(arg)}, ${escapedText(classes().notAWord)}, ' ', 'g')`
    return `pg_catalog.btrim(pg_catalog.regexp_replace(${cut}, ${escapedText(LONG_WORD)}, '', 'g'))`
}

/**
 * The PostgreSQL functions behind `TextCriterion.matchingWords` (operator `WORDS`) and the folded patterns (operator
 * `FLIKE`), to run once per database or schema, before the indexes that use them:
 *
 * - `wdc_fold(text) → text`: the text without accents and in lower case, `Words.fold` of `wdc-persistence-domain`:
 *   what `FLIKE` and `distinctValues` compare.
 * - `wdc_words(text) → tsvector`: the words of a text, by the library's rule (`Words.split`): folded, then cut at
 *   anything that is not a letter or a digit.
 * - `wdc_words_query(text) → tsquery`: the same words, each one as a prefix, all required (`'farm':* & 'sao':*`).
 *
 * No extension: the fold is the rule of `Words.fold` written in SQL — `normalize(t, 'NFD')`, the combining marks
 * removed by a class of every mark code point, the letters of `Words.FOLDS`, `lower` — and the classes of marks and of
 * word characters are generated here from the same regular expressions as `Words`, so the two rules cannot drift. The
 * words are taken as they are (`tsvector` and `tsquery` from their text), not by a text search parser, whose idea of a
 * letter follows the locale. Every code point folds and cuts in SQL as in JavaScript (`Words.test.ts`). One difference:
 * a word of 512 characters or more (a hash, a base64 with no separator) is neither indexed nor asked for, since a
 * lexeme takes at most 2047 bytes; the other words of the text are.
 *
 * The functions are created in the first schema of the `search_path`, and the translation calls them unqualified, so
 * the session finds them through the same path. Inside, every name is qualified: since PostgreSQL 17 an index build
 * runs its expressions with a `search_path` of `pg_catalog` alone. They are `IMMUTABLE`, so they can index, and the
 * planner inlines them (one expression, not a call per row), in the query and in the index alike, so that an index on
 * `wdc_words(column)` answers `wdc_words(column) @@ …`.
 *
 * Needs PostgreSQL 18 or later (the collation `pg_unicode_fast`) and a database in UTF8 (`normalize`). The DDL text
 * is built on the first call, from about a million code points: some tens of milliseconds, once.
 */
export function wordsDdl(): string {
    const prefix = escapedText("'\\&':*") // each word quoted, as a prefix
    return `CREATE OR REPLACE FUNCTION wdc_fold(t text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT ${foldSql('t')} $$;
CREATE OR REPLACE FUNCTION wdc_words(t text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT (${wordsSql('t')})::pg_catalog.tsvector $$;
CREATE OR REPLACE FUNCTION wdc_words_query(t text) RETURNS tsquery
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT pg_catalog.replace(pg_catalog.regexp_replace(${wordsSql('t')}, '[^ ]+', ${prefix}, 'g'), ' ', ' & ')::pg_catalog.tsquery $$;
`
}

/**
 * The index that answers `matchingWords` on a column: `CREATE INDEX … USING gin (wdc_words(column))`. Without it the
 * search still answers right, reading every row.
 */
export function wordsIndex(index: string, table: string, column: string): string {
    return `CREATE INDEX ${identifier(index)} ON ${identifier(table)} USING gin (wdc_words(${identifier(column)}));`
}

/** The `pg_trgm` extension, for {@link foldIndex}: `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA …`. */
export function trigramDdl(options: TrigramDdlOptions = {}): string {
    return `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA ${identifier(options.trigramSchema ?? 'public')};\n`
}

/**
 * The index that answers the folded patterns on a column (`flike`, `containingFolded`, `startingWithFolded`: the
 * condition `wdc_fold(column) LIKE wdc_fold($1)`) and the text of `distinctValues`: a trigram index of the folded text,
 * `CREATE INDEX … USING gin (wdc_fold(column) gin_trgm_ops)`. Needs {@link wordsDdl} and {@link trigramDdl}.
 *
 * The planner inlines `wdc_fold` in the index and in the condition alike, so the two match, in custom and generic
 * plans, and inside an `OR` of fields that each have one (a `BitmapOr`). A pattern narrows the rows by its runs of
 * three characters or more: with less (`%sa%`), or with a pattern most rows match, or on a small table, the planner
 * reads the table, and the answer is the same.
 */
export function foldIndex(index: string, table: string, column: string, options: TrigramDdlOptions = {}): string {
    const ops = `${identifier(options.trigramSchema ?? 'public')}.gin_trgm_ops`
    return `CREATE INDEX ${identifier(index)} ON ${identifier(table)} USING gin (wdc_fold(${identifier(column)}) ${ops});`
}
