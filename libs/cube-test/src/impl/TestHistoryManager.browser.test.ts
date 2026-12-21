import { afterEach, describe, expect, it } from 'vitest'
import { ApplicationPresenter, CubePresenter, FlipIntent, Place, Scope } from 'wdc-cube'

import { TestHistoryManager } from './TestHistoryManager.js'
import { settle } from './settle.js'

/** What a flip publishes, without needing an application to make one. */
function publish(manager: TestHistoryManager, token: string): void {
    const cut = token.indexOf('?')
    const place = { name: cut < 0 ? token : token.slice(0, cut) } as never
    const query = cut < 0 ? '' : token.slice(cut + 1)
    const app = { newFlipIntent: () => ({ toString: () => token, getQueryString: () => query }) } as never
    manager.update(app, place)
}

describe('TestHistoryManager as the browser', () => {
    it('starts with the address it opened on as its only entry', () => {
        const history = new TestHistoryManager('todos?state=todo')

        expect(history.entries).toEqual(['todos?state=todo'])
        expect(history.ahead).toEqual([])
    })

    it('pushes a new state, and publishes nothing for the same one', () => {
        const history = new TestHistoryManager('todos')
        publish(history, 'todos?state=todo')
        publish(history, 'todos?state=todo')
        publish(history, 'todos/detail?id=7')

        expect(history.entries).toEqual(['todos', 'todos?state=todo', 'todos/detail?id=7'])
    })

    it('adds an entry for an address typed, and tells the application', () => {
        const history = new TestHistoryManager('todos')
        let told = 0
        history.addChangeListener(() => told++)

        history.navigate('todos/detail?id=7')

        expect(history.entries).toEqual(['todos', 'todos/detail?id=7'])
        expect(history.location).toBe('todos/detail?id=7')
        expect(told).toBe(1)
    })

    it('moves between the entries with back() and forward(), telling the application each time', () => {
        const history = new TestHistoryManager('a')
        history.navigate('b')
        history.navigate('c')
        const told: string[] = []
        history.addChangeListener((sender) => told.push(sender.location))

        history.back()
        history.back()
        expect(history.location).toBe('a')
        expect(history.ahead).toEqual(['b', 'c'])
        expect(() => history.back()).toThrow('There is no entry to go back to')

        history.forward()
        expect(history.entries).toEqual(['a', 'b'])
        expect(told).toEqual(['b', 'a', 'b'])
    })

    it('drops what Forward reached when a new entry is added after going back', () => {
        const history = new TestHistoryManager('a')
        history.navigate('b')
        history.back()

        publish(history, 'c')

        expect(history.entries).toEqual(['a', 'c'])
        expect(history.ahead).toEqual([])
        expect(() => history.forward()).toThrow('There is no entry to go forward to')
    })

    it('writes over the entry on screen when location is set', () => {
        const history = new TestHistoryManager('a')
        history.navigate('b')

        history.location = 'c'

        expect(history.entries).toEqual(['a', 'c'])
    })

    it('folds the updates of its debounce into one publish, flushed on demand', () => {
        const history = new TestHistoryManager('todos', { debounce: 16 })
        publish(history, 'todos?state=todo')
        publish(history, 'todos?state=done')
        expect(history.entries).toEqual(['todos'])
        // the tokens are recorded as they come
        expect(history.tokens).toEqual(['todos?state=todo', 'todos?state=done'])

        history.flush()

        expect(history.entries).toEqual(['todos', 'todos?state=done'])
    })
})

// :: An application, under the history a reader has
//
// root ─┬─ signin
//       └─ store ─┬─ home
//                 ├─ customers ── list
//                 ├─ admin        (no permission: off to home)
//                 └─ panel        (a first load by deliver, a filter, a map callback)
//
// The root is no screen: at its own address it goes to the sign-in, or to the store
// for a reader signed in. The store and the customers are concepts: they go to their
// default screen.

const Places = {
    ROOT: Place.UNKNOWN,
    SIGNIN: Place.UNKNOWN,
    STORE: Place.UNKNOWN,
    HOME: Place.UNKNOWN,
    CUSTOMERS: Place.UNKNOWN,
    LIST: Place.UNKNOWN,
    ADMIN: Place.UNKNOWN,
    PANEL: Place.UNKNOWN
}

class ShopApp extends ApplicationPresenter<Scope> {
    public signedIn: boolean

    constructor(location: string, signedIn: boolean, history = new TestHistoryManager(location)) {
        super(history, new Scope())
        this.signedIn = signedIn
        this.setPlaces(Places)
    }

    get history() {
        return this.historyManager as TestHistoryManager
    }

    public override async applyParameters(intent: FlipIntent, initialization: boolean, last: boolean) {
        if (initialization && this.newIntentFromString(this.history.location).place !== this.rootPlace) {
            return false
        }
        if (last) {
            await this.flipToIntent(intent.redirect(this.signedIn ? Places.STORE : Places.SIGNIN))
            return false
        }
        return true
    }
}

class Screen extends CubePresenter<ShopApp, Scope> {
    constructor(app: ShopApp) {
        super(app, new Scope())
    }
}

/** Sends the reader on to `target` when it is the place asked for. */
function concept(target: () => Place) {
    return class Concept extends Screen {
        public override async applyParameters(_intent: FlipIntent, _initialization: boolean, last?: boolean) {
            if (last) {
                await this.flip(target())
                return false
            }
            return true
        }
    }
}

class PanelPresenter extends Screen {
    public status = ''
    public year?: number

    public override async applyParameters(_intent: FlipIntent, initialization: boolean): Promise<boolean> {
        if (initialization) {
            void this.deliver('page', Promise.resolve(2026), (year) => (this.year = year))
        }
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.status) intent.setParameter('status', this.status)
        if (this.year !== undefined) intent.setParameter('year', this.year)
    }

    public readonly filter = this.action((status: string) => {
        this.status = status
    })

    public readonly mapMounted = this.action(() => undefined)
}

{
    const place = Place.create
    Places.ROOT = Place.ROOT
    Places.SIGNIN = place('signin', Screen, Places.ROOT)
    Places.STORE = place(
        'store',
        concept(() => Places.HOME),
        Places.ROOT
    )
    Places.HOME = place('store/home', Screen, Places.STORE)
    Places.CUSTOMERS = place(
        'store/customers',
        concept(() => Places.LIST),
        Places.STORE
    )
    Places.LIST = place('store/customers/list', Screen, Places.CUSTOMERS)
    Places.ADMIN = place(
        'store/admin',
        concept(() => Places.HOME),
        Places.STORE
    )
    Places.PANEL = place('store/panel', PanelPresenter, Places.STORE)
}

let running: ShopApp | undefined

async function open(location: string, signedIn = true, history?: TestHistoryManager) {
    running = new ShopApp(location, signedIn, history)
    await running.kickStart(Places.HOME)
    await settle()
    return running
}

async function back(app: ShopApp) {
    app.history.back()
    await settle()
}

async function forward(app: ShopApp) {
    app.history.forward()
    await settle()
}

async function type(app: ShopApp, location: string) {
    app.history.navigate(location)
    await settle()
}

afterEach(() => {
    running?.release()
    running = undefined
})

describe('an address the browser is on that redirects', () => {
    it('is written over when typed: Back and Forward afterwards neither stick nor erase', async () => {
        const app = await open('store/home')

        await type(app, 'store/customers')
        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])

        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.ahead).toEqual(['store/customers/list'])

        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)

        await type(app, 'store')
        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list', 'store/home'])

        await back(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.ahead).toEqual(['store/customers/list', 'store/home'])
    })

    it('is written over when a screen without permission sends the reader elsewhere', async () => {
        const app = await open('store/customers/list')

        await type(app, 'store/admin')

        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.entries).toEqual(['store/customers/list', 'store/home'])
        await back(app)
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('is written over when the application opens on it: Back leaves from the first screen', async () => {
        const app = await open('')

        // the root sent the reader to the store, and the store to its home
        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.entries).toEqual(['store/home'])

        await app.flip(Places.LIST)
        await settle()
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])

        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
        expect(() => app.history.back()).toThrow('There is no entry to go back to')
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('is written over by the sign-in the root sends a reader to', async () => {
        const app = await open('', false)

        expect(app.lastPlace).toBe(Places.SIGNIN)
        expect(app.history.entries).toEqual(['signin'])
    })

    it('is written over when Back reaches it, and Forward keeps what it had', async () => {
        // an entry on a concept, left by a build that pushed the redirect
        const history = new TestHistoryManager('store/home')
        history.navigate('store')
        history.navigate('store/customers/list')
        const app = await open('store/customers/list', true, history)

        await back(app)

        expect(app.lastPlace).toBe(Places.HOME)
        expect(history.entries).toEqual(['store/home', 'store/home'])
        expect(history.ahead).toEqual(['store/customers/list'])
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
    })

    it('still adds an entry when the application asks for a flip that redirects', async () => {
        const app = await open('store/customers/list')

        await app.flip(Places.STORE)
        await settle()

        expect(app.history.entries).toEqual(['store/customers/list', 'store/home'])
    })
})

describe('a flip and what comes right after it, in the window of the page', () => {
    const pastTheDebounce = () => new Promise((resolve) => setTimeout(resolve, 40))

    it('gives a gesture right after a flip an entry of its own', async () => {
        const history = new TestHistoryManager('store/home', { debounce: 16 })
        const app = await open('store/home', true, history)

        await app.flip(Places.PANEL)
        const panel = app.getPresenter(Places.PANEL) as PanelPresenter
        panel.filter('draft')
        await pastTheDebounce()

        expect(history.entries).toEqual(['store/home', 'store/panel?year=2026', 'store/panel?status=draft&year=2026'])
    })

    it('keeps one entry for a flip, its first load by deliver and a map callback', async () => {
        const history = new TestHistoryManager('store/home', { debounce: 16 })
        const app = await open('store/home', true, history)

        await app.flip(Places.PANEL)
        await settle()
        const panel = app.getPresenter(Places.PANEL) as PanelPresenter
        panel.mapMounted()
        await pastTheDebounce()

        expect(history.entries).toEqual(['store/home', 'store/panel?year=2026'])
    })
})
