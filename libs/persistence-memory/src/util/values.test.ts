import { describe, expect, it } from 'vitest'

import { roundDecimal } from './values.js'

describe('roundDecimal', () => {
    it('rounds as NUMERIC(…, 2) records the decimal text: half away from zero', () => {
        expect(roundDecimal(2.675, 2)).toBe(2.68)
        expect(roundDecimal(1.005, 2)).toBe(1.01)
        expect(roundDecimal(-2.675, 2)).toBe(-2.68)
        expect(roundDecimal(2.674, 2)).toBe(2.67)
        expect(roundDecimal(10.5, 2)).toBe(10.5)
        expect(roundDecimal(0.001, 2)).toBe(0)
        expect(roundDecimal(-0.001, 2)).toBe(0)
        expect(roundDecimal(9.995, 2)).toBe(10)
        expect(roundDecimal(1e-7, 2)).toBe(0)
        expect(roundDecimal(123456789.125, 2)).toBe(123456789.13)
        expect(roundDecimal(2.5, 0)).toBe(3)
    })
    it('leaves null and non-finite values alone', () => {
        expect(roundDecimal(undefined, 2)).toBe(null)
        expect(roundDecimal(Number.NaN, 2)).toBeNaN()
    })
})
