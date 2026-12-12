import type { Locale } from './beans.js'

/**
 * The ambient values of a query: what a request changes that a static mapping needs.
 *
 * Declared **once**, here, for both backends: `wdc-persistence-sql` and `wdc-persistence-memory` read the same
 * interface (`QueryAmbient` of `wdc-persistence-domain`), so a column getter, a criterion or an ordering receives
 * `ctx.ambient.locale` and `ctx.ambient.day` typed, on either side.
 */
declare module 'wdc-persistence-domain' {
    interface QueryAmbient {
        /** The language of the translated texts (`name`, a note's `text`). */
        readonly locale: Locale
        /** The reference day, `YYYY-MM-DD`: what `situation` is computed against. */
        readonly day: string
    }
}

/** The day the seed data was written around: a lab opened any day shows the same situations. */
export const DEFAULT_DAY = '2026-12-12'

export interface LabAmbient {
    readonly locale: Locale
    readonly day: string
}

export const DEFAULT_AMBIENT: LabAmbient = { locale: 'en-US', day: DEFAULT_DAY }
