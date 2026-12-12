import { type AlertSeverity, Observable, observe, Scope } from 'wdc-cube'
import { LOCALES, type Locale } from 'wdc-persistence-lab-model'

@Observable
export class AlertScope extends Scope {
    @observe() severity: AlertSeverity = 'info'
    @observe() title?: string
    @observe() message?: string

    onClose = Scope.ASYNC_ACTION
}

/** One entry of the sidebar, and whether the reader is standing on it. */
@Observable
export class NavItemScope extends Scope {
    @observe() label = ''
    @observe() icon = ''
    @observe() hint = ''
    @observe() current = false

    onSelect = Scope.ASYNC_ACTION
}

@Observable
export class RootScope extends Scope {
    /** `PGlite` or `PostgreSQL`, and its version — empty until the server answers. */
    @observe() database = ''
    @observe() version = ''
    @observe() twoSessions = false

    @observe() overview?: NavItemScope
    @observe() chapters: NavItemScope[] = []

    /** The ambient values every run carries. */
    @observe() locale: Locale = 'en-US'
    @observe() day = ''
    readonly locales: readonly Locale[] = LOCALES

    @observe() resetting = false

    @observe() body?: Scope
    // Kept: an alert explains a failure, and a failed flip must not take it back with it.
    @observe({ kept: true }) alert?: AlertScope

    onLocale = Scope.ASYNC_ACTION_STRING
    onDay = Scope.ASYNC_ACTION_STRING
    onReset = Scope.ASYNC_ACTION
}
