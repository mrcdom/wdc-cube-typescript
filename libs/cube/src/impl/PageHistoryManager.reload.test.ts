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
 * A flip that replaces its place, after the page was reloaded on the form. By the HTML
 * standard, a reload gives the entries of the document (its fragment and `pushState`
 * ones) the new document, so stepping back to the list stays in the page - measured in
 * Chromium, Firefox and WebKit. What the manager needs is the stamp the entries keep in
 * their state, which a reload keeps too.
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

/** The state `history` keeps, with the stamp the page wrote before it was reloaded. */
const stamped = (stamp: object, idx: number) => ({
    usr: { wdcCube: stamp },
    key: `k${idx}`,
    idx
})

async function settled() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

// the list, then the form, and the page reloaded on the form
window.history.replaceState(stamped({}, 0), '', '/list?page=1')
window.history.pushState(stamped({ before: ['/list'] }, 1), '', '/list/form')
const manager = new PageHistoryManager()
const app = new ShopApp(manager)

describe('PageHistoryManager across a reload', () => {
    it('steps back to the list the stamps of the entries name, as without the reload', async () => {
        await app.kickStart(Places.LIST)
        await settled()
        const length = window.history.length

        await (app.getPresenter(Places.FORM) as FormPresenter).save(2)
        await settled()

        expect(window.location.pathname + window.location.search).toBe('/list?page=2')
        expect(window.history.length).toBe(length)

        // the form's entry is ahead, and Forward steps back over it
        window.history.forward()
        await settled()
        expect(window.location.pathname + window.location.search).toBe('/list?page=2')
        expect(opened.filter((o) => o === 'form')).toHaveLength(1)
    })
})
