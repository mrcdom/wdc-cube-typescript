/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/** Where the words functions find `unaccent`. */
export interface WordsDdlOptions {
    /** Schema of the `unaccent` extension; `public` by default. The DDL creates it there when missing. */
    readonly unaccentSchema?: string
}

function identifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`
}

/**
 * The PostgreSQL functions behind `TextCriterion.matchingWords` (operator `WORDS`), to run once per database or
 * schema, before the indexes that use them:
 *
 * - `wdc_words(text) → tsvector`: the words of a text, by the library's rule (`Words` of `wdc-persistence-domain`):
 *   accents and case removed by `unaccent` and `lower`, then cut at anything that is not a letter or a digit.
 * - `wdc_words_query(text) → tsquery`: the same words, each one as a prefix, all required (`farm:* & sao:*`).
 * - `wdc_fold(text) → text`: the text without accents and in lower case, as `Words.fold`: what `distinctValues`
 *   compares a text with.
 *
 * The functions are created in the first schema of the `search_path`, and the translation calls them unqualified, so
 * the session finds them through the same path. Inside, every name is qualified: since PostgreSQL 17 an index build
 * runs its expressions with a `search_path` of `pg_catalog` alone, and an unqualified `unaccent` there fails the
 * `CREATE INDEX`. `unaccent` is not `IMMUTABLE` (it reads a dictionary); called with its dictionary named, inside a
 * function declared `IMMUTABLE`, it can index.
 *
 * Needs the `unaccent` extension (contrib; in PGlite, `@electric-sql/pglite/contrib/unaccent`).
 */
export function wordsDdl(options: WordsDdlOptions = {}): string {
    const ext = identifier(options.unaccentSchema ?? 'public')
    const fold = (arg: string) =>
        `regexp_replace(lower(${ext}.unaccent('${ext}.unaccent'::regdictionary, ${arg})), '[^[:alnum:]]+', ' ', 'g')`
    return `CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA ${ext};
CREATE OR REPLACE FUNCTION wdc_words(t text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT to_tsvector('simple'::regconfig, ${fold('t')}) $$;
CREATE OR REPLACE FUNCTION wdc_words_query(t text) RETURNS tsquery
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT to_tsquery('simple'::regconfig, coalesce(string_agg(w || ':*', ' & '), ''))
          FROM regexp_split_to_table(btrim(${fold('t')}), ' ') AS w
          WHERE w <> '' $$;
CREATE OR REPLACE FUNCTION wdc_fold(t text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT lower(${ext}.unaccent('${ext}.unaccent'::regdictionary, t)) $$;
`
}

/**
 * The index that answers `matchingWords` on a column: `CREATE INDEX … USING gin (wdc_words(column))`. Without it the
 * search still answers right, reading every row.
 */
export function wordsIndex(index: string, table: string, column: string): string {
    return `CREATE INDEX ${identifier(index)} ON ${identifier(table)} USING gin (wdc_words(${identifier(column)}));`
}
