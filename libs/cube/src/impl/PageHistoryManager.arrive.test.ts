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
 * The page a step back into another document loads: before the application opens, the
 * manager writes over the entry it landed on what the page before left in the tab's
 * storage - so the place it left is never drawn, and no entry is added.
 *
 * One manager for the file, as in a page; the entry and the storage are set up as the
 * page before leaves them.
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

window.history.replaceState(stamped({}, 0), '', '/list?page=1')
window.sessionStorage.setItem(
    RETURN_KEY,
    JSON.stringify({ expect: '/list', entry: { path: '/list', query: 'page=2' }, at: Date.now() })
)
const length = window.history.length
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

describe('PageHistoryManager loaded by a step back into its document', () => {
    it('writes the address left for it over the entry, before the application opens', async () => {
        expect(manager.location).toBe('/list?page=2')
        expect(window.history.length).toBe(length)
        expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull()
        // the stamp the entry had stays
        expect((window.history.state as { usr: { wdcCube: { doc: string } } }).usr.wdcCube.doc).toBe(
            'before-the-reload'
        )

        await app.kickStart(Places.LIST)
        await settled()

        expect(opened).toEqual(['list?page=2'])
        expect(window.history.length).toBe(length)
    })
})
