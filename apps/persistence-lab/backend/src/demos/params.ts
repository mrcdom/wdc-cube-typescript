import { InvalidRequestException, ProjectionValues } from 'wdc-persistence-domain'
import type { Product } from 'wdc-persistence-lab-model'

import type { Params } from '../lab.js'

/**
 * The parameters of a scenario come from the page — from the address, ultimately: outside input, read with a floor,
 * a ceiling and an allowlist.
 */

export function int(params: Params, name: string, fallback: number, min: number, max: number): number {
    const value = Number(params[name])
    if (!Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(value)))
}

export function oneOf<T extends string>(params: Params, name: string, allowed: readonly T[], fallback: T): T {
    const value = params[name]
    return allowed.includes(value as T) ? (value as T) : fallback
}

export function text(params: Params, name: string, fallback = ''): string {
    const value = params[name]
    return typeof value === 'string' ? value : fallback
}

export function ints(params: Params, name: string): number[] {
    const value = params[name]
    if (!Array.isArray(value)) return []
    return value.map(Number).filter((n) => Number.isInteger(n) && n > 0)
}

export function strings(params: Params, name: string): string[] {
    const value = params[name]
    if (!Array.isArray(value)) return []
    return value.map((v) => String(v).trim()).filter((v) => v.length > 0)
}

export function json(params: Params, name: string): unknown {
    const value = params[name]
    if (value === undefined) throw new InvalidRequestException(`'${name}' is missing`)
    return value
}

const PV = ProjectionValues.INSTANCE

/** Every scalar of a product, the computed ones included: one column of each kind. */
export const ALL_SCALARS: Product = {
    id: PV.i64,
    sku: PV.str,
    name: PV.str,
    kind: 'GOOD',
    price: PV.bDec,
    weightKg: PV.f64,
    rating: PV.i32,
    active: PV.bool,
    releasedOn: PV.localDate,
    validUntil: PV.localDate,
    createdAt: PV.offsetDateTime,
    updatedAt: PV.offsetDateTime,
    thumbnail: PV.bin,
    attributes: {},
    situation: 'ACTIVE',
    stock: PV.i32
}

/** What a list of products shows. */
export const LIST: Product = { id: PV.i64, sku: PV.str, name: PV.str, kind: 'GOOD', price: PV.bDec, rating: PV.i32 }
