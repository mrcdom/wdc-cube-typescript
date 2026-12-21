// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { PageHistoryManager } from './PageHistoryManager.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { Place } from './Place.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

/**
 * An address typed in a page that keeps its places in the hash: the entry the browser
 * adds for it carries no state of the framework's, and gets it when the application
 * follows it - so a flip that replaces its place still knows the entry before it.
 *
 * One application for the file, as in a page.
 */

const Places = { ROOT: UNSET, LIST: UNSET, FORM: UNSET }

class ShopApp extends Application {
    constructor(history: PageHistoryManager) {
        super(Places.ROOT, history)
        this.setPlaces(Places)
    }
}

class Screen extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
    }
}

class FormPresenter extends Screen {
    public async save() {
        await this.flip(Places.LIST, { replace: true })
    }
}

{
    Places.ROOT = Place.create('/', Screen)
    Places.LIST = Place.create('/list', Screen, Places.ROOT)
    Places.FORM = Place.create('/list/form', FormPresenter, Places.LIST)
}

window.history.replaceState(null, '', '/#/list')
const manager = new PageHistoryManager(true)
const app = new ShopApp(manager)

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

async function type(hash: string) {
    window.location.hash = hash
    await settled()
}

describe('PageHistoryManager and an address typed', () => {
    it('stamps the entry the browser added with the place before it, for a flip that replaces its place', async () => {
        await app.flipToIntentString('/list')
        await settled()
        const length = window.history.length

        await type('#/list/form')
        expect(app.lastPlace).toBe(Places.FORM)
        expect(window.history.length).toBe(length + 1)
        expect((window.history.state as { usr?: { wdcCube?: { before?: string[] } } }).usr?.wdcCube?.before?.[0]).toBe(
            '/list'
        )

        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await settled()

        expect(window.location.hash).toBe('#/list')
        expect(app.lastPlace).toBe(Places.LIST)

        // Forward steps back over the form
        window.history.forward()
        await settled()
        expect(window.location.hash).toBe('#/list')
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('steps back from a name the application does not know to the screen it was typed on', async () => {
        await app.flipToIntentString('/list')
        await settled()
        const list = app.getPresenter(Places.LIST)
        const told: string[] = []
        const stop = manager.addChangeListener((sender) => told.push(sender.location))

        await type('#/nowhere')

        expect(window.location.hash).toBe('#/list')
        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.getPresenter(Places.LIST)).toBe(list)
        // told of the address typed; not of the step back the framework took
        expect(told).toEqual(['/nowhere'])

        // Forward steps back over the entry typed
        window.history.forward()
        await settled()
        expect(window.location.hash).toBe('#/list')
        stop()
    })
})
