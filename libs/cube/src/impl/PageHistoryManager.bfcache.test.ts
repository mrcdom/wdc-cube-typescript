// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { PageHistoryManager } from './PageHistoryManager.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { FlipIntent } from './FlipIntent.js'
import { Place } from './Place.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

/**
 * The browser's cache of pages. A page put away with a step back on its way: the step
 * never lands there, and restored, the page must not take a `popstate` for that step's
 * landing, nor let its timer write over the entry it is restored on. jsdom has no cache
 * of pages: the events are dispatched as a browser does, in either order the standard
 * allows (Chromium restores only onto the entry the page was put away on, with no
 * `popstate`; measured in the pet shop's probe).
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

class ListPresenter extends Screen {
    public page?: number

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        this.page = intent.getParameterAsNumber('page')
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.page !== undefined) intent.setParameter('page', this.page)
    }
}

class FormPresenter extends Screen {
    public async save() {
        await this.flip(Places.LIST, { params: { page: 2 }, replace: true })
    }
}

{
    Places.ROOT = Place.create('/', Screen)
    Places.LIST = Place.create('/list', ListPresenter, Places.ROOT)
    Places.FORM = Place.create('/list/form', FormPresenter, Places.LIST)
}

window.history.replaceState(null, '', '/')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

function transition(type: 'pagehide' | 'pageshow') {
    const event = new Event(type)
    Object.defineProperty(event, 'persisted', { value: true })
    window.dispatchEvent(event)
}

const where = () => window.location.pathname + window.location.search

/** Saves the form with a browser that never takes the step back: the page is put away first. */
async function saveAndPutAway() {
    await app.flip(Places.LIST, { params: { page: 1 } })
    await settled()
    await app.flip(Places.FORM)
    await settled()
    const go = window.history.go
    window.history.go = () => undefined
    try {
        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await new Promise((resolve) => setTimeout(resolve, 40))
        transition('pagehide')
    } finally {
        window.history.go = go
    }
}

describe('PageHistoryManager and the cache of pages', () => {
    it('drops a step back on its way when the page is put away; restored, nothing is written over', async () => {
        await saveAndPutAway()
        // restored onto the entry it was put away on, as Chromium does: no popstate
        transition('pageshow')
        await new Promise((resolve) => setTimeout(resolve, 1200))

        // the form's entry, marked, is where the page is; the timer wrote nothing over it
        expect(where()).toBe('/list/form?page=1')
    })

    it('does not take the popstate of a restoration onto another entry for the landing of that step', async () => {
        await saveAndPutAway()
        // restored onto the entry before - a popstate first, then the pageshow
        window.history.back()
        await settled()
        transition('pageshow')
        await new Promise((resolve) => setTimeout(resolve, 1200))

        // the application was told of the move, as of any Back: not settled as the step's return
        expect(where()).toBe('/list?page=1')
        expect(app.lastPlace).toBe(Places.LIST)
        expect((app.getPresenter(Places.LIST) as ListPresenter).page).toBe(1)
    })
})
