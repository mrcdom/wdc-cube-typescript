// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { PageHistoryManager } from './PageHistoryManager.js'
import { ApplicationPresenter } from './ApplicationPresenter.js'
import { CubePresenter } from './CubePresenter.js'
import { FlipIntent } from './FlipIntent.js'
import { Place } from './Place.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

/**
 * A flip that replaces its place, after the page was reloaded on the form: the list
 * before it belongs to the document the page was then, and the browser would load the
 * page again to step back to it. Before stepping back, the manager leaves in the tab's
 * storage what the page it lands on has to write over the list's entry; here, jsdom
 * steps back within the page, and the manager settles the return itself.
 *
 * One manager for the file, as in a page; the entries are set up as a reload leaves them.
 */

const Places = { LIST: UNSET, FORM: UNSET }
const opened: string[] = []

class ShopApp extends ApplicationPresenter<Scope> {
    constructor(history: PageHistoryManager) {
        super(history, new Scope())
        this.setPlaces(Places)
    }
}

class ListPresenter extends CubePresenter<ShopApp, Scope> {
    public page?: number

    constructor(app: ShopApp) {
        super(app, new Scope())
    }

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        this.page = intent.getParameterAsNumber('page')
        opened.push(`list?page=${this.page ?? ''}`)
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.page !== undefined) intent.setParameter('page', this.page)
    }
}

class FormPresenter extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
        opened.push('form')
    }

    public async save(page: number) {
        await this.flip(Places.LIST, { params: { page }, replace: true })
    }
}

{
    Places.LIST = Place.create('/list', ListPresenter)
    Places.FORM = Place.create('/list/form', FormPresenter, Places.LIST)
}

/** The state `history` keeps, with a stamp a document before this one wrote. */
const stamped = (stamp: object, idx: number) => ({
    usr: { wdcCube: { doc: 'before-the-reload', ...stamp } },
    key: `k${idx}`,
    idx
})

const RETURN_KEY = 'wdc-cube:history-return'

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

// the list, then the form, and the page reloaded on the form
window.history.replaceState(stamped({}, 0), '', '/list?page=1')
window.history.pushState(stamped({ prev: '/list' }, 1), '', '/list/form')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

describe('PageHistoryManager across a reload', () => {
    it('steps back to the list of the document before, leaving what the page that loads has to do', async () => {
        await app.kickStart(Places.LIST)
        await settled()
        const length = window.history.length
        const left: Array<string | null> = []
        const go = window.history.go
        window.history.go = (delta?: number) => {
            left.push(window.sessionStorage.getItem(RETURN_KEY))
            go.call(window.history, delta)
        }
        try {
            await (app.getPresenter(Places.FORM) as FormPresenter).save(2)
            await settled()
        } finally {
            window.history.go = go
        }

        // what a page loaded on the list would have written over its entry
        expect(left).toHaveLength(1)
        expect(JSON.parse(left[0]!)).toMatchObject({ expect: '/list', entry: { path: '/list', query: 'page=2' } })
        // landed in this page after all: written here, and nothing left behind for another
        expect(window.location.pathname + window.location.search).toBe('/list?page=2')
        expect(window.history.length).toBe(length)
        expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull()

        // the form's entry is ahead, and Forward steps back over it
        window.history.forward()
        await settled()
        expect(window.location.pathname + window.location.search).toBe('/list?page=2')
        expect(opened.filter((o) => o === 'form')).toHaveLength(1)
    })
})
