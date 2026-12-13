import { CubeKeys, NOOP_VOID, Place, ScopeSlot } from 'wdc-cube'
import { DEFAULT_AMBIENT, LOCALES, type Locale } from 'wdc-persistence-lab-model'

import type { RootPresenter } from './root.presenter'

/** Prefix for the names in this file - unique in the application. */
const PREFIX = 'rt'

/** Parameters: they go into the address. */
const P = {
    Locale: `${PREFIX}-lang`,
    Day: `${PREFIX}-day`
} as const

/** Attributes: they travel with the intent and never reach the address. */
const A = {
    parentSlot: `${PREFIX}-parent-slot`
} as const

/**
 * The base every other module's keys extend, and the ambient values of every query.
 *
 * The language and the reference day are parameters of the root: every chapter runs with them, so they belong to the
 * place every chapter stands inside — and a link to a scenario carries the language and day it was run with.
 */
export class RootKeys extends CubeKeys<RootPresenter> {
    static readonly place = Place.ROOT

    // :: locale

    public get locale(): Locale {
        const value = this._intent.getParameterAsString(P.Locale)
        return LOCALES.includes(value as Locale) ? (value as Locale) : DEFAULT_AMBIENT.locale
    }

    public set locale(value: Locale) {
        // The default is absent rather than spelled out: a plain link reads plainly.
        this._intent.setParameter(P.Locale, value === DEFAULT_AMBIENT.locale ? undefined : value)
    }

    // :: day

    public get day(): string {
        const value = this._intent.getParameterAsString(P.Day)
        return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : DEFAULT_AMBIENT.day
    }

    public set day(value: string) {
        this._intent.setParameter(P.Day, value === DEFAULT_AMBIENT.day ? undefined : value)
    }

    // :: Slots

    public get parentSlot() {
        return this._intent.getScopeSlot(A.parentSlot) ?? NOOP_VOID
    }

    public set parentSlot(value: ScopeSlot) {
        this._intent.setScopeSlot(A.parentSlot, value)
    }
}
