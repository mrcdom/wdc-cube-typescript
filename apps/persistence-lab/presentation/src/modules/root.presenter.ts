import {
    ApplicationPresenter,
    FlipIntent,
    HistoryManager,
    Logger,
    NOOP_PROMISE_VOID,
    Scope,
    SingletonServices,
    type AlertSeverity
} from 'wdc-cube'
import { LOCALES, type LabAmbient, type Locale } from 'wdc-persistence-lab-model'

import { LIBRARIES, TRACKS, chaptersOf } from '../catalog'
import { LabService } from '../services'
import { ChapterKeys } from './chapter/chapter.key'
import { OverviewKeys } from './overview/overview.key'
import { RootKeys } from './root.key'
import { AlertScope, NavItemScope, NavTrackScope, RootScope } from './root.scope'

const LOG = Logger.get('Lab.RootPresenter')

// @Inject
const service = LabService.INSTANCE

/**
 * The shell: the sidebar of chapters, the ambient values, and the database the lab runs on.
 *
 * It knows the chapters only as a list of names — the catalog — and marks the one the reader stands on when the
 * place below says which it is.
 */
export class RootPresenter extends ApplicationPresenter<RootScope> {
    private readonly bodySlot = this.setBodySlot.bind(this)

    private stopServices = NOOP_PROMISE_VOID

    // Journaled: a flip changes it, and a flip that fails puts it back (rule 18 of the skill).
    private readonly ambient = Scope.property<LabAmbient | undefined>(this.scope, undefined)

    public constructor(historyManager: HistoryManager) {
        super(historyManager, new RootScope())
        this.setPlaces([OverviewKeys.place, ChapterKeys.place])
    }

    public initialize() {
        let initialized = false

        const bootstrap = async () => {
            try {
                await this.kickStart(RootKeys.place)
                initialized = true
            } catch (error) {
                LOG.error('Initializing', error)
                this.release()
            }
        }

        bootstrap().catch(LOG.caught)

        return () => {
            if (initialized) {
                this.release()
            }
        }
    }

    public override release() {
        this.stopServices().catch(() => undefined)
        super.release()
    }

    public override async applyParameters(
        intent: FlipIntent,
        initialization: boolean,
        last?: boolean
    ): Promise<boolean> {
        const keys = new RootKeys(this, intent)

        if (initialization) {
            await this.initializeState()

            // Somewhere deeper is asked for: kickStart travels there once this returns.
            const target = this.newIntentFromString(this.historyManager.location)
            if (target.place !== this.rootPlace) {
                this.applyAmbient(new RootKeys(this, target))
                return false
            }
        }

        this.applyAmbient(keys)

        if (last) {
            // Nowhere deeper was asked for: the overview.
            this.bodySlot(undefined)
            await new OverviewKeys(this).flip()
            return false
        }

        keys.parentSlot = this.bodySlot
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        const keys = new RootKeys(this, intent)
        const ambient = this.ambient()
        if (ambient) {
            keys.locale = ambient.locale
            keys.day = ambient.day
        }
    }

    private applyAmbient(keys: RootKeys) {
        const ambient = this.ambient()
        if (ambient?.locale !== keys.locale || ambient.day !== keys.day) {
            this.ambient({ locale: keys.locale, day: keys.day })
            this.scope.locale = keys.locale
            this.scope.day = keys.day
        }
    }

    private async initializeState() {
        this.stopServices = await SingletonServices.start()

        this.scope.onLocale = this.action(this.onLocale)
        this.scope.onDay = this.action(this.onDay)
        this.scope.onReset = this.action(this.onReset)

        this.scope.overview = this.buildNavItem('Overview', 'home', '', () => new OverviewKeys(this).flip())
        this.scope.tracks = TRACKS.map((track) => {
            const scope = new NavTrackScope()
            scope.title = track.title
            scope.hint = `${track.summary} ${track.libraries.map((library) => LIBRARIES[library]).join(', ')}.`
            scope.chapters = chaptersOf(track.id).map((chapter) =>
                this.buildNavItem(chapter.title, chapter.icon, chapter.summary, async () => {
                    const keys = new ChapterKeys(this)
                    keys.chapter = chapter.id
                    keys.scenario = undefined
                    await keys.flip()
                })
            )
            scope.update = this.update
            return scope
        })

        // Inside the opening, so what it writes belongs to this flip: written later, a failed or rehearsed flip
        // would take it back with it.
        await this.loadInfo()

        LOG.info('Initialized')
    }

    private async loadInfo() {
        try {
            const info = await service.fetchInfo()
            this.scope.database = info.database
            this.scope.version = info.version
            const [sql, search] = this.scope.tracks
            if (sql) sql.engine = info.database
            if (search) search.engine = `${info.search.engine} ${info.search.version}`
        } catch (caught) {
            this.scope.database = 'unreachable'
            this.scope.version = caught instanceof Error ? caught.message : String(caught)
        }
    }

    // ========== THE AMBIENT ==========

    /** The ambient values the runs carry, as the address has them. */
    public get currentAmbient(): LabAmbient | undefined {
        return this.ambient()
    }

    /** Which entry of the sidebar the reader stands on: a chapter's id, `overview`, or none. */
    public markCurrent(id: string | undefined) {
        if (this.scope.overview) {
            this.scope.overview.current = id === 'overview'
        }
        TRACKS.forEach((track, t) => {
            chaptersOf(track.id).forEach((chapter, index) => {
                const item = this.scope.tracks[t]?.chapters[index]
                if (item) {
                    item.current = chapter.id === id
                }
            })
        })
    }

    private buildNavItem(label: string, icon: string, hint: string, onSelect: () => Promise<void>): NavItemScope {
        const scope = new NavItemScope()
        scope.label = label
        scope.icon = icon
        scope.hint = hint
        scope.onSelect = this.action(onSelect)
        scope.update = this.update
        return scope
    }

    // ========== ALERTS ==========

    public override unexpected(message: string, error: unknown) {
        super.unexpected(message, error)
        this.alert('error', 'Something went wrong', message)
    }

    public override alert(severity: AlertSeverity, title: string, message: string, onClose?: () => Promise<void>) {
        const scope = new AlertScope()
        scope.severity = severity
        scope.title = title
        scope.message = message
        scope.onClose = this.action(this.onCloseAlert.bind(this, onClose))
        scope.update = this.update
        this.scope.alert = scope
    }

    // ========== SLOTS ==========

    protected setBodySlot(scope: Scope | undefined | null) {
        this.scope.body = scope ?? undefined
    }

    // ========== ACTIONS ==========

    protected async onCloseAlert(onClose?: () => Promise<void>) {
        this.scope.alert = undefined
        if (onClose) {
            await onClose()
        }
    }

    /**
     * Another language or day: a journey to where the reader is, with the root's parameter changed — the place below
     * reads the new ambient values from the address and runs again.
     */
    protected async onLocale(value: string) {
        if (!LOCALES.includes(value as Locale)) return
        const intent = this.newFlipIntent(this.lastPlace)
        new RootKeys(this, intent).locale = value as Locale
        await this.flipToIntent(intent)
    }

    protected async onDay(value: string) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return
        const intent = this.newFlipIntent(this.lastPlace)
        new RootKeys(this, intent).day = value
        await this.flipToIntent(intent)
    }

    protected async onReset() {
        this.scope.resetting = true
        try {
            await service.reset()
            this.alert('success', 'Seed restored', 'The tables hold the seed again.')
        } finally {
            this.scope.resetting = false
        }
    }
}
