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
 * The page loaded on an entry a flip that replaced its place left behind - Forward
 * across a reload: the manager steps back over it, and the application's opening waits
 * for the step, so the place left behind is never opened.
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

// the list, then the form a flip that replaced its place left behind, and the page
// loaded on it; a pending return of another step, stale, is not taken for this one
window.history.replaceState(stamped({}, 0), '', '/list?page=2')
window.history.pushState(stamped({ prev: '/list', superseded: true }, 1), '', '/list/form')
window.sessionStorage.setItem(
    RETURN_KEY,
    JSON.stringify({ expect: '/list/form', entry: { path: '/list/form', query: 'x=1' }, at: Date.now() - 120_000 })
)
// a browser steps back asynchronously, after the page has gone on opening
const go = window.history.go
window.history.go = (delta?: number) => void setTimeout(() => go.call(window.history, delta), 30)
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

describe('PageHistoryManager loaded on an entry left behind', () => {
    it('steps back over it, and the application opens where it lands, never on the form', async () => {
        await app.kickStart(Places.LIST)
        await settled()

        expect(window.location.pathname + window.location.search).toBe('/list?page=2')
        expect(opened).toEqual(['list?page=2'])
        expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull()
    })
})
