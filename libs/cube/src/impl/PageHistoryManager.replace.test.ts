// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { PageHistoryManager } from './PageHistoryManager.js'
import type { HistoryCodec } from './HistoryCodec.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { FlipIntent } from './FlipIntent.js'
import { Place } from './Place.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

/**
 * A flip that replaces the place it leaves, in the page's own history: the step back
 * the browser takes asynchronously, the entry left behind that Forward steps back
 * over, a sealed address, and what is published while the browser is on its way.
 *
 * One application for the file, each test going on from where the one before left
 * it: a page has one history, and a second manager would follow the same entries.
 */

const Places = {
    ROOT: UNSET,
    LIST: UNSET,
    FORM: UNSET,
    NEW: UNSET,
    DETAIL: UNSET
}

const counts = { listApplied: 0, formsCreated: 0 }

class ShopApp extends Application {
    constructor(history: PageHistoryManager) {
        super(Places.ROOT, history)
        this.setPlaces(Places)
    }
}

class RootPresenter extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
    }
}

class ListPresenter extends CubePresenter<ShopApp, Scope> {
    public page?: number

    constructor(app: ShopApp) {
        super(app, new Scope())
    }

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        counts.listApplied++
        this.page = intent.getParameterAsNumber('page')
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.page !== undefined) intent.setParameter('page', this.page)
    }

    public readonly goTo = this.action((page: number) => {
        this.page = page
    })
}

class FormPresenter extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
        counts.formsCreated++
    }

    public async save(page?: number) {
        await this.flip(Places.LIST, { params: { page: page ?? null }, replace: true })
    }
}

class NewPresenter extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
    }

    public async save(id: number) {
        await this.flip(Places.DETAIL, { params: { id }, replace: true })
    }
}

class DetailPresenter extends CubePresenter<ShopApp, Scope> {
    public id?: number

    constructor(app: ShopApp) {
        super(app, new Scope())
    }

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        this.id = intent.getParameterAsNumber('id')
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.id !== undefined) intent.setParameter('id', this.id)
    }
}

{
    Places.ROOT = Place.create('/', RootPresenter)
    Places.LIST = Place.create('/list', ListPresenter, Places.ROOT)
    Places.FORM = Place.create('/list/form', FormPresenter, Places.LIST)
    Places.NEW = Place.create('/list/new', NewPresenter, Places.LIST)
    Places.DETAIL = Place.create('/detail', DetailPresenter, Places.ROOT)
}

const toBase64Url = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
const reversing: HistoryCodec = {
    envelope: '_e',
    encode: (query) => toBase64Url([...query].reverse().join('')),
    decode: (payload) => [...Buffer.from(payload, 'base64url').toString('utf8')].reverse().join('')
}

window.history.replaceState(null, '', '/')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)
const told: string[] = []
manager.addChangeListener((sender) => told.push(sender.location))

/** Past the debounce, and past a step back of the browser's, however many turns it takes. */
async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

async function button(direction: 'back' | 'forward') {
    if (direction === 'back') window.history.back()
    else window.history.forward()
    await settled()
}

async function flip(place: Place, params?: Record<string, number>) {
    await app.flip(place, { params })
    await settled()
}

const where = () => window.location.pathname + window.location.search

describe('PageHistoryManager and a flip that replaces the place it leaves', () => {
    it('steps back to the list the form came from, without telling the application or applying it again', async () => {
        await flip(Places.LIST)
        await flip(Places.FORM)
        const length = window.history.length
        const applied = counts.listApplied
        told.length = 0

        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await settled()

        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
        // the form's entry is still there, ahead; nothing was added
        expect(window.history.length).toBe(length)
        // the flip applied the list once; the step back was the framework's own
        expect(counts.listApplied).toBe(applied + 1)
        expect(told).toEqual([])
    })

    it('steps back over the form when Forward reaches it again', async () => {
        const forms = counts.formsCreated

        await button('forward')

        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
        expect(counts.formsCreated).toBe(forms)

        await button('back')
        expect(where()).toBe('/')
        expect(app.lastPlace).toBe(Places.ROOT)
        await button('forward')
        expect(app.lastPlace).toBe(Places.LIST)
        await button('forward')
        expect(where()).toBe('/list')
        expect(counts.formsCreated).toBe(forms)
    })

    it('writes the parameters of the list over the entry it steps back to, sealed', async () => {
        manager.codec = reversing
        await flip(Places.LIST, { page: 3 })
        await flip(Places.FORM)
        const length = window.history.length
        expect(manager.location).toBe('/list/form?page=3')

        await (app.getPresenter(Places.FORM) as FormPresenter).save(1)
        await settled()

        expect(manager.location).toBe('/list?page=1')
        expect(window.location.search).toMatch(/^\?_e=/)
        expect(window.history.length).toBe(length)
        await button('back')
        expect(manager.location).toBe('/list')
        manager.codec = undefined
    })

    it('writes what is published while the browser steps back once it lands', async () => {
        await flip(Places.LIST, { page: 4 })
        await flip(Places.FORM)

        // a browser slow to step back, and the writes made while it is on its way
        const history = window.history
        const { go, pushState, replaceState } = history
        let stepping = false
        const writtenWhileStepping: string[] = []
        history.go = (delta?: number) => {
            stepping = true
            setTimeout(() => {
                stepping = false
                go.call(history, delta)
            }, 80)
        }
        history.pushState = (...args: Parameters<History['pushState']>) => {
            if (stepping) writtenWhileStepping.push(String(args[2]))
            pushState.apply(history, args)
        }
        history.replaceState = (...args: Parameters<History['replaceState']>) => {
            if (stepping) writtenWhileStepping.push(String(args[2]))
            replaceState.apply(history, args)
        }
        try {
            // saved, and a page picked before the browser is back on the list
            await (app.getPresenter(Places.FORM) as FormPresenter).save()
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(stepping).toBe(true)
            ;(app.getPresenter(Places.LIST) as ListPresenter).goTo(5)
            await new Promise((resolve) => setTimeout(resolve, 150))
            await settled()
        } finally {
            history.go = go
            history.pushState = pushState
            history.replaceState = replaceState
        }

        expect(writtenWhileStepping).toEqual([])
        expect(where()).toBe('/list?page=5')
        await button('back')
        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('writes over the form when the browser does not step back', async () => {
        await flip(Places.LIST)
        await flip(Places.FORM)
        const length = window.history.length
        const go = window.history.go
        window.history.go = () => undefined
        try {
            await (app.getPresenter(Places.FORM) as FormPresenter).save()
            await new Promise((resolve) => setTimeout(resolve, 1100))
        } finally {
            window.history.go = go
        }

        expect(where()).toBe('/list')
        expect(window.history.length).toBe(length)
        // written over, unmarked: nothing steps back over it
        expect((window.history.state as { usr: { wdcCube: object } }).usr.wdcCube).not.toHaveProperty('superseded')
        await button('back')
        expect(where()).toBe('/list')
        await button('forward')
        expect(where()).toBe('/list')
    })

    it('writes over the entry of a new record when it goes on to the record created', async () => {
        await flip(Places.LIST)
        await flip(Places.NEW)
        const length = window.history.length

        await (app.getPresenter(Places.NEW) as NewPresenter).save(7)
        await settled()

        expect(where()).toBe('/detail?id=7')
        expect(window.history.length).toBe(length)
        await button('back')
        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('leaves out a manager whose application was released', async () => {
        // an old page module still listening, as after a hot reload
        const stale = new ShopApp(new PageHistoryManager())
        stale.release()
        await flip(Places.LIST)
        await flip(Places.FORM)
        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await settled()

        const go = window.history.go
        let steps = 0
        window.history.go = (delta?: number) => {
            steps++
            go.call(window.history, delta)
        }
        try {
            await button('forward')
        } finally {
            window.history.go = go
        }

        // one step back over the form, not one per manager
        expect(steps).toBe(1)
        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
    })
})
