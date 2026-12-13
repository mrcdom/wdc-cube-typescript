import { Observable, observe, Scope } from 'wdc-cube'

import type { InputSpec } from '../../catalog'

/** One scenario of the chapter, as a tab. */
@Observable
export class ScenarioTabScope extends Scope {
    @observe() title = ''
    @observe() current = false

    onSelect = Scope.ASYNC_ACTION
}

/** One input of the open scenario. Its value is the text the reader edits; what is sent is read from it. */
@Observable
export class InputScope extends Scope {
    @observe() name = ''
    @observe() label = ''
    @observe() kind: InputSpec['kind'] = 'text'
    @observe() value = ''
    @observe() options: readonly string[] = []
    @observe() presets: readonly string[] = []
    /** Why the value cannot be sent, when it cannot. */
    @observe() invalid?: string

    /** Typing: mirrored without a redraw. */
    onChange = Scope.SYNC_ACTION_STRING
    /** A choice that runs at once: a select, Enter in a field. */
    onCommit = Scope.ASYNC_ACTION
    onPreset = Scope.ASYNC_ACTION_NUMBER
}

/** One statement a backend sent to the database, as the recording session saw it. */
@Observable
export class StatementScope extends Scope {
    /** Its place in the run, from 1. */
    @observe() number = 0
    @observe() sql = ''
    @observe() params = ''
    @observe() rows = 0
    @observe() ms = 0
    @observe() error?: string
    /** Whether the statement opens, ends or undoes a transaction. */
    @observe() control = false
}

/** What one backend did with the scenario. */
@Observable
export class BackendRunScope extends Scope {
    @observe() backend = ''
    @observe() ok = true
    @observe() skipped?: string
    @observe() errorType?: string
    @observe() errorMessage?: string
    @observe() ms = 0
    @observe() result = ''
    @observe() events: string[] = []
    @observe() statements: StatementScope[] = []
}

/** A region of the back end's source that ran. */
@Observable
export class SourceScope extends Scope {
    @observe() name = ''
    @observe() file = ''
    @observe() line = 0
    @observe() code = ''
}

@Observable
export class ChapterScope extends Scope {
    @observe() title = ''
    @observe() summary = ''
    @observe() intro: readonly string[] = []
    @observe() libraries: readonly string[] = []
    @observe() scenarios: ScenarioTabScope[] = []

    @observe() scenarioTitle = ''
    @observe() lesson: readonly string[] = []
    @observe() tryThis?: string
    @observe() inputs: InputScope[] = []

    /** The ambient values of the run on screen. */
    @observe() locale = ''
    @observe() day = ''

    @observe() running = false
    @observe() error?: string
    /** `same`, `different`, `single`, or empty before the first answer. */
    @observe() parity = ''
    @observe() runs: BackendRunScope[] = []
    @observe() source: SourceScope[] = []

    onRun = Scope.ASYNC_ACTION
    onResetInputs = Scope.ASYNC_ACTION
}
