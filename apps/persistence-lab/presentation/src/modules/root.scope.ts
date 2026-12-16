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

/** A track of the sidebar: its chapters, and the engine that answers them in this mode. */
@Observable
export class NavTrackScope extends Scope {
    @observe() title = ''
    /** `PGlite 17.5` or `Orama 3` — empty until the back end answers. */
    @observe() engine = ''
    @observe() hint = ''
    @observe() chapters: NavItemScope[] = []
}

@Observable
export class RootScope extends Scope {
    /** `PGlite` and its version — empty until the back end answers. */
    @observe() database = ''
    @observe() version = ''

    @observe() overview?: NavItemScope
    @observe() tracks: NavTrackScope[] = []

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
