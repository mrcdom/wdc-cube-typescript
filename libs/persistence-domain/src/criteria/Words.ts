/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

/**
 * Letters that lose no mark under canonical decomposition but are folded by the databases' accent removal
 * (PostgreSQL `unaccent`, Lucene `asciifolding`): `ß` is `ss` there, `ø` is `o`.
 */
const FOLDS: Readonly<Record<string, string>> = {
    ß: 'ss',
    ẞ: 'ss',
    æ: 'ae',
    Æ: 'ae',
    œ: 'oe',
    Œ: 'oe',
    ø: 'o',
    Ø: 'o',
    đ: 'd',
    Đ: 'd',
    ð: 'd',
    Ð: 'd',
    ł: 'l',
    Ł: 'l',
    þ: 'th',
    Þ: 'th',
    ı: 'i'
}

const MARKS = /\p{M}/gu
const NOT_A_WORD = /[^\p{L}\p{N}]+/u
const FOLDED = new RegExp(`[${Object.keys(FOLDS).join('')}]`, 'gu')

/**
 * The rule of a word for {@link TextCriterion.matchingWords}, the same in every backend.
 *
 * **A word is a longest run of letters and digits, once accents and case are gone.** A text matches when **each**
 * word asked for is the start of **some** word of the field: `farm sao` matches `Farmácia São José`; `s.a.` asks for
 * `s` and `a`; `São-José` has the words `sao` and `jose`.
 *
 * The rule is the library's, not the engine's: left to themselves the engines split differently (PostgreSQL keeps
 * `s.a` and `sao-jose` as words, Elasticsearch's standard tokenizer keeps `d'avila`), and the same criteria would
 * answer differently in each. Each backend indexes with this rule — PostgreSQL through the functions of
 * `wdc-persistence-sql`'s words DDL, Elasticsearch through the analyzer `wdc-persistence-elastic` declares — and this
 * module is the rule in JavaScript, for the backends that split on the client side and to tell a text with no word.
 */
export const Words = {
    /** The text without accents and in lower case: `Farmácia São` → `farmacia sao`, `Straße` → `strasse`. */
    fold(text: string): string {
        return text
            .normalize('NFD')
            .replace(MARKS, '')
            .replace(FOLDED, (ch) => FOLDS[ch] ?? ch)
            .toLowerCase()
    },

    /** The words of the text, folded, in order, repeats kept: `Farmácia São-José 12A` → `farmacia sao jose 12a`. */
    split(text: string | null | undefined): string[] {
        if (text == null) {
            return []
        }
        return Words.fold(text)
            .split(NOT_A_WORD)
            .filter((word) => word.length > 0)
    },

    /**
     * `true` when the text matches the words asked for: each of them starts some word of the text. No word asked for
     * matches nothing — the criterion never asks with none.
     */
    matches(text: string | null | undefined, asked: readonly string[]): boolean {
        if (asked.length === 0) {
            return false
        }
        const own = Words.split(text)
        return asked.every((word) => own.some((candidate) => candidate.startsWith(word)))
    }
} as const
