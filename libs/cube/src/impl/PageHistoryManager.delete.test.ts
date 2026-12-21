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
 * A delete dialog over a record, confirmed: one flip to the list that replaces the
 * record, and the page's history steps back over the dialog, the tabs pushed and the
 * record, one entry at a time, marking each one, to the list it was opened from.
 *
 * One application for the file, as in a page.
 */

const Places = { ROOT: UNSET, LIST: UNSET, DETAIL: UNSET, DELETE: UNSET }
const told: string[] = []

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

class DetailPresenter extends Screen {
    public tab?: string

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        this.tab = intent.getParameterAsString('tab')
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.tab) intent.setParameter('tab', this.tab)
    }

    public readonly selectTab = this.action((tab: string) => {
        this.tab = tab
    })
}

class DeletePresenter extends Screen {
    public async confirm() {
        await this.flip(Places.LIST, { params: { tab: null }, replace: Places.DETAIL })
    }
}

{
    Places.ROOT = Place.create('/', Screen)
    Places.LIST = Place.create('/list', Screen, Places.ROOT)
    Places.DETAIL = Place.create('/detail', DetailPresenter, Places.ROOT)
    Places.DELETE = Place.create('/detail/delete', DeletePresenter, Places.DETAIL)
}

window.history.replaceState(null, '', '/')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)
manager.addChangeListener((sender) => told.push(sender.location))

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

const where = () => window.location.pathname + window.location.search

describe('PageHistoryManager and a flip that replaces a record', () => {
    it('steps back over the dialog, the tabs and the record to the list, marking each one', async () => {
        await app.flip(Places.LIST)
        await settled()
        await app.flip(Places.DETAIL)
        await settled()
        const record = app.getPresenter(Places.DETAIL) as DetailPresenter
        record.selectTab('pets')
        await settled()
        await app.flip(Places.DELETE)
        await settled()
        const length = window.history.length
        told.length = 0

        await (app.getPresenter(Places.DELETE) as DeletePresenter).confirm()
        await settled()

        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
        expect(window.history.length).toBe(length)
        // the application was told of nothing: the steps were the framework's
        expect(told).toEqual([])

        // Forward reaches the record's entry, marked, and steps back over it
        window.history.forward()
        await settled()
        expect(where()).toBe('/list')
        expect(app.lastPlace).toBe(Places.LIST)
        window.history.back()
        await settled()
        expect(where()).toBe('/')
    })

    it('keeps the places of the entries before each one in its state, never a query', async () => {
        await app.flip(Places.LIST)
        await settled()
        await app.flip(Places.DETAIL, { params: { tab: 'secret' } })
        await settled()

        const stamp = (window.history.state as { usr: { wdcCube: { before: string[] } } }).usr.wdcCube
        expect(stamp.before.slice(0, 2)).toEqual(['/list', '/'])
        expect(JSON.stringify(stamp)).not.toContain('secret')
    })
})
