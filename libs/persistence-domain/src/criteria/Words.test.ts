import { describe, expect, it } from 'vitest'

import { InvalidRequestException } from '../exception/BusinessException.js'
import { ComparableCriterion, TextCriterion } from './Criterion.js'
import { CriterionCodec, type JsonValue } from './CriterionCodec.js'
import { Operator } from './Operator.js'
import { Words } from './Words.js'

const name = () => new TextCriterion<unknown>(null, 'name')

describe('Words', () => {
    it('folds accents and case, as unaccent and asciifolding do', () => {
        expect(Words.fold('Farmácia São José')).toBe('farmacia sao jose')
        expect(Words.fold('Straße Øster Æsir Łódź')).toBe('strasse oster aesir lodz')
        expect(Words.fold('Ñandú Ünïcödé')).toBe('nandu unicode')
    })

    it('splits on anything that is not a letter or a digit', () => {
        expect(Words.split("Farmácia São-José d'Ávila S.A. 12A")).toEqual([
            'farmacia',
            'sao',
            'jose',
            'd',
            'avila',
            's',
            'a',
            '12a'
        ])
        expect(Words.split('Москва & Café')).toEqual(['москва', 'cafe'])
        expect(Words.split('  ,;-  ')).toEqual([])
        expect(Words.split(null)).toEqual([])
    })

    it('matches when each word asked starts some word of the text, in any order', () => {
        const text = 'Farmácia São José'
        expect(Words.matches(text, ['farm', 'sao'])).toBe(true)
        expect(Words.matches(text, ['jose', 'farmacia'])).toBe(true)
        expect(Words.matches(text, ['arma'])).toBe(false)
        expect(Words.matches(text, ['farm', 'xyz'])).toBe(false)
        expect(Words.matches(text, [])).toBe(false)
        expect(Words.matches(null, ['a'])).toBe(false)
    })
})

describe('TextCriterion.matchingWords', () => {
    it('adds a WORDS request with the text as given', () => {
        const c = name()
        c.matchingWords('Farm São')
        expect(c.predicates().map((p) => [p.operator, p.values])).toEqual([['WORDS', ['Farm São']]])
    })

    it('adds nothing for a text with no word in it', () => {
        const c = name()
        c.matchingWords(null)
        c.matchingWords('')
        c.matchingWords(' -.- ')
        expect(c.isSet()).toBe(false)
    })

    it('WORDS takes one value and never null', () => {
        expect(Operator.arity('WORDS')).toBe(1)
        expect(Operator.comparesWithNull('WORDS')).toBe(false)
    })

    it('restore refuses WORDS on a field that is not text, with null, or with no word', () => {
        const price = new ComparableCriterion<unknown, number>(null, 'price')
        expect(() => price.restore('WORDS', [1])).toThrow(InvalidRequestException)
        expect(() => name().restore('WORDS', [null])).toThrow(InvalidRequestException)
        expect(() => name().restore('WORDS', ['--'])).toThrow(InvalidRequestException)
        expect(() => name().restore('WORDS', [])).toThrow(InvalidRequestException)
    })

    it('travels as any operator does', () => {
        const c = name()
        c.matchingWords('farm sao')
        const json = CriterionCodec.encode(c, CriterionCodec.STRING_OUT)
        expect(json).toEqual({ p: [{ o: 'WORDS', v: ['farm sao'] }] })
        const back = name()
        CriterionCodec.read(json as unknown as JsonValue, back, CriterionCodec.STRING_IN)
        expect(back.predicates().map((p) => [p.operator, p.values])).toEqual([['WORDS', ['farm sao']]])
    })
})
