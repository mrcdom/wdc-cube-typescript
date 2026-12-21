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
 * The entries a page added before it was reloaded: they belong to the document it was
 * then, and stepping back to one of them loads the page again. A flip that replaces its
 * place writes over the entry instead; an entry left behind, loaded again, is stepped
 * back over.
 *
 * One manager for the file, as in a page; the entries are set up as a reload leaves them.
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

/** The state `history` keeps, with a stamp a document before this one wrote. */
const stamped = (stamp: object, idx: number) => ({
    usr: { wdcCube: { doc: 'before-the-reload', ...stamp } },
    key: `k${idx}`,
    idx
})

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

// the list, then the form, and the page reloaded on the form
window.history.replaceState(stamped({}, 0), '', '/list')
window.history.pushState(stamped({ prev: '/list' }, 1), '', '/list/form')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

describe('PageHistoryManager across a reload', () => {
    it('writes over the entry when the one before it belongs to the document before the reload', async () => {
        await app.flipToIntentString('/list/form')
        await settled()
        const length = window.history.length

        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await settled()

        expect(window.location.pathname).toBe('/list')
        expect(window.history.length).toBe(length)
        // nothing stepped back: the list before it is still a stop for Back
        window.history.back()
        await settled()
        expect(window.location.pathname).toBe('/list')
        expect(window.history.state).toEqual(stamped({}, 0))
    })
})
