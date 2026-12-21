import { describe, expect, it } from 'vitest'

import { Place } from './Place.js'
import { HistoryManager } from './HistoryManager.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { ChildPresenter } from './ChildPresenter.js'
import { FlipIntent } from './FlipIntent.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

/**
 * What a presenter asks to run once the flip commits belongs to it: when the flip
 * commits without that presenter, the effect is dropped, and a request it would make
 * is never sent.
 */

class MemoryHistory extends HistoryManager {
    public current = ''

    public override get location() {
        return this.current
    }

    public override update(app: Application, place: Place): void {
        this.current = app.newFlipIntent(place).toString()
    }
}

// root ─┬─ detour   (asks for its data, then sends the trip on to target)
//       ├─ target
//       └─ screen   (a child asks for its data; the screen may swap it for another)

const Places = { ROOT: UNSET, DETOUR: UNSET, TARGET: UNSET, SCREEN: UNSET }

class EffectsApp extends Application {
    public readonly sent: string[] = []
    public swapChild = false

    constructor() {
        super(Places.ROOT, new MemoryHistory())
        this.setPlaces(Places)
    }

    public presenterAt<P>(place: Place) {
        return this.getPresenter(place) as P
    }
}

class RootPresenter extends CubePresenter<EffectsApp, Scope> {
    constructor(app: EffectsApp) {
        super(app, new Scope())
    }
}

class DetourPresenter extends CubePresenter<EffectsApp, Scope> {
    constructor(app: EffectsApp) {
        super(app, new Scope())
    }

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        this.afterCommit(() => this.app.sent.push('detour'))
        await this.app.flipToIntent(intent.redirect(Places.TARGET))
        return false
    }
}

class TargetPresenter extends CubePresenter<EffectsApp, Scope> {
    constructor(app: EffectsApp) {
        super(app, new Scope())
    }

    public override async applyParameters(): Promise<boolean> {
        this.afterCommit(() => this.app.sent.push('target'))
        return true
    }
}

class PanelPresenter extends ChildPresenter<ScreenPresenter, Scope> {
    constructor(
        owner: ScreenPresenter,
        public readonly name: string
    ) {
        super(owner, new Scope())
        this.afterCommit(() => this.owner.app.sent.push(name))
    }
}

class ScreenPresenter extends CubePresenter<EffectsApp, Scope> {
    public panel?: PanelPresenter

    constructor(app: EffectsApp) {
        super(app, new Scope())
    }

    public override async applyParameters(): Promise<boolean> {
        this.afterCommit(() => this.app.sent.push('screen'))
        this.panel = new PanelPresenter(this, 'first panel')
        if (this.app.swapChild) {
            this.panel.release()
            this.panel = new PanelPresenter(this, 'second panel')
        }
        return true
    }
}

{
    Places.ROOT = Place.create('root', RootPresenter)
    Places.DETOUR = Place.create('detour', DetourPresenter, Places.ROOT)
    Places.TARGET = Place.create('target', TargetPresenter, Places.ROOT)
    Places.SCREEN = Place.create('screen', ScreenPresenter, Places.ROOT)
}

describe('afterCommit', () => {
    it('drops the effect of a presenter the flip committed without', async () => {
        const app = new EffectsApp()

        await app.flip(Places.DETOUR)

        expect(app.lastPlace).toBe(Places.TARGET)
        expect(app.sent).toEqual(['target'])
    })

    it("drops the effect of a child released before the commit, and keeps its owner's", async () => {
        const app = new EffectsApp()
        app.swapChild = true

        await app.flip(Places.SCREEN)

        expect(app.sent).toEqual(['screen', 'second panel'])
    })

    it('runs the effects of the presenters the place reached', async () => {
        const app = new EffectsApp()

        await app.flip(Places.SCREEN)

        expect(app.sent).toEqual(['screen', 'first panel'])
    })

    it('runs at once, outside a flip, for a presenter still in place, and not for a released one', async () => {
        const app = new EffectsApp()
        await app.flip(Places.SCREEN)
        const screen = app.presenterAt<ScreenPresenter>(Places.SCREEN)
        app.sent.length = 0

        screen.afterCommit(() => app.sent.push('now'))
        expect(app.sent).toEqual(['now'])

        await app.flip(Places.TARGET)
        app.sent.length = 0
        screen.afterCommit(() => app.sent.push('too late'))
        expect(app.sent).toEqual([])
    })
})
