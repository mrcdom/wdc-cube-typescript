import { CubePresenter, FlipIntent, Logger, Scope, untracked } from 'wdc-cube'
import type { Locale, ScenarioRun, StatementRecord } from 'wdc-persistence-lab-model'

import { CHAPTERS, LIBRARIES, chapterById, type ChapterSpec, type InputSpec, type ScenarioSpec } from '../../catalog'
import { LabService, type RunAnswer } from '../../services'
import type { RootPresenter } from '../root.presenter'
import { ChapterKeys } from './chapter.key'
import { ChapterScope, InputScope, RunScope, ScenarioTabScope, SourceScope, StatementScope } from './chapter.scope'

const LOG = Logger.get('Lab.ChapterPresenter')

// @Inject
const service = LabService.INSTANCE

/** Where the chapter stands: what the address says, and what the last run was asked for. */
interface Where {
    readonly chapter: string
    readonly scenario: string
    /** Each input as canonical text: JSON compact, everything else as typed. */
    readonly inputs: Readonly<Record<string, string>>
    readonly locale: Locale
    readonly day: string
}

/**
 * One chapter: its scenarios as tabs, the open scenario's inputs, and the answer of the last run.
 *
 * Arriving by address and pressing Run end in the same place, {@link moveTo}: show what is asked, run it, and only
 * then become it — so the address names the run on screen, and a run that fails leaves the last good one in place.
 */
export class ChapterPresenter extends CubePresenter<RootPresenter, ChapterScope> {
    // Journaled: a flip changes it, and a flip that fails puts it back (rule 18 of the skill).
    private readonly at = Scope.property<Where | undefined>(this.scope, undefined)
    /** What the last answer was for, so an identical re-entry does not run again. */
    private readonly lastRun = Scope.property<string | undefined>(this.scope, undefined)
    /** Which request is still allowed to speak. Never put back by a failed flip. */
    private pending = 0
    /** Where the runs go, as the run card names it: it follows the chapter's track, so a flip journals it. */
    private readonly backend = Scope.property<string>(this.scope, '')

    public constructor(app: RootPresenter) {
        super(app, new ChapterScope())
    }

    public override async applyParameters(intent: FlipIntent, initialization: boolean): Promise<boolean> {
        const keys = new ChapterKeys(this.app, intent)

        if (initialization) {
            this.scope.onRun = this.action(this.onRun)
            this.scope.onResetInputs = this.action(this.onResetInputs)
            LOG.info('Initialized')
        }

        const chapter = chapterById(keys.chapter) ?? CHAPTERS[0]!
        const scenario = chapter.scenarios.find((s) => s.id === keys.scenario) ?? chapter.scenarios[0]!
        const inputs: Record<string, string> = {}
        for (const input of scenario.inputs ?? []) {
            inputs[input.name] = canonical(input, keys.input(input.name) ?? initialText(input))
        }

        this.app.markCurrent(chapter.id)
        // The slot first, so the chapter is on screen while the scenario runs.
        keys.parentSlot(this.scope)

        await this.moveTo({ chapter: chapter.id, scenario: scenario.id, inputs, locale: keys.locale, day: keys.day })
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        const at = this.at()
        if (!at) return
        const keys = new ChapterKeys(this.app, intent)
        keys.chapter = at.chapter
        const chapter = chapterById(at.chapter)
        const scenario = chapter?.scenarios.find((s) => s.id === at.scenario)
        keys.scenario = scenario === chapter?.scenarios[0] ? undefined : at.scenario
        for (const input of scenario?.inputs ?? []) {
            const value = at.inputs[input.name]
            keys.setInput(input.name, value === canonical(input, initialText(input)) ? undefined : value)
        }
    }

    // ========== MOVING ==========

    /** A change made here, which is not a journey: run it, then write the address. */
    private async go(target: Where) {
        await this.moveTo(target)
        this.updateHistory()
    }

    private async moveTo(target: Where) {
        const chapter = chapterById(target.chapter)!
        const scenario = chapter.scenarios.find((s) => s.id === target.scenario)!
        this.showRequest(chapter, scenario, target)

        const signature = JSON.stringify(target)
        if (signature === this.lastRun()) {
            this.at(target)
            return
        }

        const engines = await service.engines().catch(() => undefined)
        // The chapter's own engine first: a search scenario reads the index, and SQL only to write it.
        this.backend(
            !engines
                ? ''
                : chapter.track === 'sql'
                  ? `SQL · ${engines.database}`
                  : `search · ${engines.search.engine} · SQL · ${engines.database}`
        )
        if (scenario.requires && engines && engines.search.engine !== scenario.requires) {
            // Not sent: the engine would refuse it. The page says where it runs instead.
            this.scope.unavailable =
                `This scenario needs ${scenario.requires}; the lab runs on ${engines.search.engine} here. ` +
                'Start it in the Docker mode (`pnpm start:lab:docker`) to run it.'
            this.lastRun(signature)
            this.at(target)
            return
        }
        this.scope.unavailable = undefined

        const params = this.paramsOf(scenario, target)
        if (!params) {
            // An input cannot be sent: it says why, and nothing runs.
            this.at(target)
            return
        }

        const token = ++this.pending
        this.scope.running = true
        this.scope.error = undefined
        try {
            const answer = await service.run({ chapter: chapter.id, scenario: scenario.id, params })
            if (token !== this.pending) return
            this.lastRun(signature)
            this.at(target)
            this.showAnswer(answer)
        } catch (caught) {
            if (token !== this.pending) return
            this.scope.error = caught instanceof Error ? caught.message : String(caught)
            this.at(target)
        } finally {
            if (token === this.pending) this.scope.running = false
        }
    }

    // ========== DRAWING ==========

    /** Everything that describes the request, at once: the reader pressed something and should see it register. */
    private showRequest(chapter: ChapterSpec, scenario: ScenarioSpec, target: Where) {
        const at = this.at()
        if (at?.chapter !== chapter.id) {
            this.scope.title = chapter.title
            this.scope.summary = chapter.summary
            this.scope.intro = chapter.intro
            this.scope.libraries = chapter.libraries.map((library) => LIBRARIES[library])
            this.scope.scenarios = chapter.scenarios.map((s) => this.buildTab(chapter, s))
            this.clearAnswer()
        }
        for (const [index, tab] of this.scope.scenarios.entries()) {
            tab.current = chapter.scenarios[index]?.id === scenario.id
        }
        if (at?.chapter !== chapter.id || at.scenario !== scenario.id) {
            this.scope.scenarioTitle = scenario.title
            this.scope.lesson = scenario.lesson
            this.scope.tryThis = scenario.tryThis
            this.scope.inputs = (scenario.inputs ?? []).map((input) => this.buildInput(input))
            this.clearAnswer()
        }
        for (const input of this.scope.inputs) {
            const spec = scenario.inputs?.find((i) => i.name === input.name)
            const value = target.inputs[input.name] ?? ''
            input.value = spec?.kind === 'json' ? pretty(value) : value
        }
        this.scope.locale = target.locale
        this.scope.day = target.day
    }

    private clearAnswer() {
        this.scope.run = undefined
        this.scope.source = []
        this.scope.error = undefined
    }

    private showAnswer(answer: RunAnswer) {
        this.scope.run = this.buildRun(answer.run)
        this.scope.source = answer.source.map((region) => {
            const scope = new SourceScope()
            scope.identity = region.name
            scope.name = region.name
            scope.file = region.file
            scope.line = region.line
            scope.code = region.code
            scope.update = this.update
            return scope
        })
    }

    private buildTab(chapter: ChapterSpec, scenario: ScenarioSpec): ScenarioTabScope {
        const scope = new ScenarioTabScope()
        scope.identity = scenario.id
        scope.title = scenario.title
        scope.onSelect = this.action(async () => {
            const at = this.at()
            await this.go({
                chapter: chapter.id,
                scenario: scenario.id,
                inputs: initialInputs(scenario),
                locale: at?.locale ?? 'en-US',
                day: at?.day ?? ''
            })
        })
        scope.update = this.update
        return scope
    }

    private buildInput(spec: InputSpec): InputScope {
        const scope = new InputScope()
        scope.identity = spec.name
        scope.name = spec.name
        scope.label = spec.label
        scope.kind = spec.kind
        scope.options = spec.kind === 'select' ? spec.options : []
        scope.presets = spec.kind === 'json' ? spec.presets.map((preset) => preset.label) : []
        // Mirrored without an update: a redraw per keystroke would take the caret with it.
        scope.onChange = (value: string) => untracked(() => (scope.value = value))
        scope.onCommit = this.action(this.onRun)
        scope.onPreset = this.action(async (index: number) => {
            const preset = spec.kind === 'json' ? spec.presets[index] : undefined
            if (!preset) return
            scope.value = JSON.stringify(preset.value(), null, 2)
            await this.onRun()
        })
        scope.update = this.update
        return scope
    }

    private buildRun(run: ScenarioRun): RunScope {
        const scope = new RunScope()
        scope.backend = this.backend()
        scope.ok = run.ok
        scope.errorType = run.error?.type
        scope.errorMessage = run.error?.message
        scope.ms = Math.round(run.ms * 10) / 10
        scope.result = run.ok && run.result !== undefined ? JSON.stringify(run.result, null, 2) : ''
        scope.events = run.events
        scope.statements = run.statements.map((statement, index) => this.buildStatement(statement, index))
        scope.update = this.update
        return scope
    }

    private buildStatement(statement: StatementRecord, index: number): StatementScope {
        const scope = new StatementScope()
        scope.identity = index
        scope.number = index + 1
        scope.command = statement.command
        scope.sql = statement.sql
        scope.params = statement.params.length === 0 ? '' : JSON.stringify(statement.params)
        scope.rows = statement.rows ?? 0
        scope.ms = Math.round(statement.ms * 10) / 10
        scope.error = statement.error
        scope.control =
            statement.command === undefined &&
            /^(BEGIN|COMMIT|ROLLBACK|SET|SAVEPOINT|RELEASE)\b/i.test(statement.sql.trim())
        scope.update = this.update
        return scope
    }

    // ========== READING THE INPUTS ==========

    /** The params of the request, or `undefined` when an input cannot be sent (it then says why). */
    private paramsOf(scenario: ScenarioSpec, target: Where): Record<string, unknown> | undefined {
        const params: Record<string, unknown> = { locale: target.locale, day: target.day }
        let valid = true
        for (const spec of scenario.inputs ?? []) {
            const text = target.inputs[spec.name] ?? ''
            const input = this.scope.inputs.find((i) => i.name === spec.name)
            try {
                params[spec.name] = valueOf(spec, text)
                if (input) input.invalid = undefined
            } catch (caught) {
                valid = false
                if (input) input.invalid = caught instanceof Error ? caught.message : String(caught)
            }
        }
        return valid ? params : undefined
    }

    /** What the inputs say now, as the reader left them. */
    private readInputs(scenario: ScenarioSpec): Record<string, string> {
        const inputs: Record<string, string> = {}
        for (const spec of scenario.inputs ?? []) {
            const input = this.scope.inputs.find((i) => i.name === spec.name)
            inputs[spec.name] = canonical(spec, input?.value ?? initialText(spec))
        }
        return inputs
    }

    // ========== ACTIONS ==========

    protected async onRun() {
        const at = this.at()
        if (!at) return
        const scenario = chapterById(at.chapter)?.scenarios.find((s) => s.id === at.scenario)
        if (!scenario) return
        // Pressing Run asks again even when nothing changed: the point is to watch it run.
        this.lastRun(undefined)
        await this.go({ ...at, inputs: this.readInputs(scenario) })
    }

    protected async onResetInputs() {
        const at = this.at()
        if (!at) return
        const scenario = chapterById(at.chapter)?.scenarios.find((s) => s.id === at.scenario)
        if (!scenario) return
        await this.go({ ...at, inputs: initialInputs(scenario) })
    }
}

// :: Inputs as text

function initialText(spec: InputSpec): string {
    switch (spec.kind) {
        case 'int':
            return String(spec.initial)
        case 'json':
            return JSON.stringify(spec.presets[0]?.value() ?? null)
        default:
            return spec.initial
    }
}

function initialInputs(scenario: ScenarioSpec): Record<string, string> {
    const inputs: Record<string, string> = {}
    for (const spec of scenario.inputs ?? []) {
        inputs[spec.name] = canonical(spec, initialText(spec))
    }
    return inputs
}

/** The text an input is kept as: JSON compact when it parses, everything else trimmed. */
function canonical(spec: InputSpec, text: string): string {
    if (spec.kind === 'json') {
        try {
            return JSON.stringify(JSON.parse(text))
        } catch {
            return text
        }
    }
    return spec.kind === 'text' ? text : text.trim()
}

function pretty(text: string): string {
    try {
        return JSON.stringify(JSON.parse(text), null, 2)
    } catch {
        return text
    }
}

/** The value sent for an input, or an error saying why there is none. */
function valueOf(spec: InputSpec, text: string): unknown {
    switch (spec.kind) {
        case 'int': {
            const value = Number(text)
            if (!Number.isInteger(value)) throw new Error('a whole number')
            if (value < spec.min || value > spec.max) throw new Error(`from ${spec.min} to ${spec.max}`)
            return value
        }
        case 'json':
            try {
                return JSON.parse(text)
            } catch (caught) {
                throw new Error(`not JSON: ${caught instanceof Error ? caught.message : String(caught)}`, {
                    cause: caught
                })
            }
        case 'list': {
            const items = text
                .split(',')
                .map((item) => item.trim())
                .filter((item) => item !== '')
            if (!spec.numbers) return items
            const numbers = items.map(Number)
            if (numbers.some((n) => !Number.isInteger(n))) throw new Error('whole numbers, comma separated')
            return numbers
        }
        default:
            return text
    }
}
