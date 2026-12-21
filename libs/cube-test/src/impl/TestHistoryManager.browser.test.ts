import { afterEach, describe, expect, it } from 'vitest'
import { ApplicationPresenter, CubePresenter, FlipIntent, Place, Scope } from 'wdc-cube'

import { TestHistoryManager } from './TestHistoryManager.js'
import { settle } from './settle.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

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
//                 ├─ customers ─┬─ list ─┬─ form  (a dialog over the list: saved, back to it)
//                 │               │        └─ new   (saved, on to the record created)
//                 │               └─ detail
//                 ├─ admin        (no permission: off to home)
//                 └─ panel        (a first load by deliver, a filter, a map callback)
//
// The root is no screen: at its own address it goes to the sign-in, or to the store
// for a reader signed in. The store and the customers are concepts: they go to their
// default screen.

const Places = {
    ROOT: UNSET,
    SIGNIN: UNSET,
    STORE: UNSET,
    HOME: UNSET,
    CUSTOMERS: UNSET,
    LIST: UNSET,
    FORM: UNSET,
    NEW: UNSET,
    DETAIL: UNSET,
    DELETE: UNSET,
    ADMIN: UNSET,
    PANEL: UNSET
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

/** A list with a page in its address. */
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

/** A form over the list: saved, it goes back to the list, on its first page. */
class FormPresenter extends Screen {
    public async save(page?: number) {
        await this.flip(Places.LIST, { params: { page: page ?? null }, replace: true })
    }
}

/** A new record: saved, it goes to the record created. */
class NewPresenter extends Screen {
    public async save(id: number) {
        const intent = this.app.newFlipIntent(Places.DETAIL)
        intent.setParameter('id', id)
        intent.replace = true
        await this.flipToIntent(intent)
    }
}

class DetailPresenter extends Screen {
    public id?: number
    public tab?: string

    /** A tab pushed as an entry of its own, as an application that does not write it over does. */
    public readonly selectTab = this.action((tab: string) => {
        this.tab = tab
    })

    public override async applyParameters(intent: FlipIntent): Promise<boolean> {
        if (intent.getParameterRawValue('fail') !== undefined) {
            throw new Error('no such record')
        }
        this.id = intent.getParameterAsNumber('id')
        this.tab = intent.getParameterAsString('tab')
        return true
    }

    public override publishParameters(intent: FlipIntent): void {
        if (this.id !== undefined) intent.setParameter('id', this.id)
        if (this.tab !== undefined) intent.setParameter('tab', this.tab)
    }
}

/** A delete dialog over the record: confirmed, the record is gone, and so is its place in the history. */
class DeletePresenter extends Screen {
    public async confirm() {
        await this.flip(Places.LIST, { params: { id: null, tab: null }, replace: Places.DETAIL })
    }
}

class PanelPresenter extends Screen {
    public status = ''
    public year?: number

    public override async applyParameters(intent: FlipIntent, initialization: boolean): Promise<boolean> {
        this.status = intent.getParameterAsString('status') ?? ''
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
    Places.LIST = place('store/customers/list', ListPresenter, Places.CUSTOMERS)
    Places.FORM = place('store/customers/list/form', FormPresenter, Places.LIST)
    Places.NEW = place('store/customers/list/new', NewPresenter, Places.LIST)
    Places.DETAIL = place('store/customers/detail', DetailPresenter, Places.CUSTOMERS)
    Places.DELETE = place('store/customers/detail/delete', DeletePresenter, Places.DETAIL)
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

    it('steps back to the screen a concept typed over it sends the reader to', async () => {
        const app = await open('store/home')
        await app.flip(Places.LIST)
        await settle()

        await type(app, 'store/customers')

        // the same screen: one stop for Back, not two; the entry typed stays ahead, stepped over
        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
        expect(app.history.ahead).toEqual([])
        expect(app.history.allEntries).toEqual(['store/home', 'store/customers/list', 'store/customers'])
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
    })

    it('still adds an entry when the application asks for a flip that redirects', async () => {
        const app = await open('store/customers/list')

        await app.flip(Places.STORE)
        await settle()

        expect(app.history.entries).toEqual(['store/customers/list', 'store/home'])
    })
})

describe('an address with a name the application does not know', () => {
    it('keeps the screen as it was and steps back to its entry: Back and Forward neither stick nor erase', async () => {
        const app = await open('store/home')
        await app.flip(Places.PANEL)
        await settle()
        const panel = app.getPresenter(Places.PANEL) as PanelPresenter
        panel.filter('draft')
        await settle()
        const there = ['store/home', 'store/panel?year=2026', 'store/panel?status=draft&year=2026']
        expect(app.history.entries).toEqual(there)

        await type(app, 'store/nowhere')

        // the same screen, as it was - the filter included - and the entries it had
        expect(app.lastPlace).toBe(Places.PANEL)
        expect(app.getPresenter(Places.PANEL)).toBe(panel)
        expect(panel.status).toBe('draft')
        expect(app.history.entries).toEqual(there)
        expect(app.history.ahead).toEqual([])
        // the browser keeps the entry typed, which Forward steps back over
        expect(app.history.allEntries).toEqual([...there, 'store/nowhere'])
        await forward(app)
        expect(app.history.location).toBe('store/panel?status=draft&year=2026')

        await back(app)
        expect(app.history.location).toBe('store/panel?year=2026')
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
        await forward(app)
        await forward(app)
        expect(app.lastPlace).toBe(Places.PANEL)
        expect(app.history.location).toBe('store/panel?status=draft&year=2026')
        await forward(app)
        expect(app.history.location).toBe('store/panel?status=draft&year=2026')
    })

    it('is written over with the address of the screen when Back reaches it from another place', async () => {
        // an entry on an unknown name, left by a build that pushed after it
        const history = new TestHistoryManager('store/home')
        history.navigate('store/nowhere')
        history.navigate('store/customers/list')
        const app = await open('store/customers/list', true, history)

        await back(app)

        // the entry before it is another place: written over, the list stays on screen
        expect(app.lastPlace).toBe(Places.LIST)
        expect(history.entries).toEqual(['store/home', 'store/customers/list'])
        expect(history.ahead).toEqual(['store/customers/list'])
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
    })

    it('is written over when Back reaches it, though the entry before is the same screen: Forward keeps what it had', async () => {
        // the list, an unknown name and the list again, left by a build that pushed after it
        const history = new TestHistoryManager('store/customers/list')
        history.navigate('store/nowhere')
        history.navigate('store/customers/list?page=2')
        const app = await open('store/customers/list?page=2', true, history)

        await back(app)

        expect(app.lastPlace).toBe(Places.LIST)
        expect(history.entries).toEqual(['store/customers/list', 'store/customers/list?page=2'])
        expect(history.ahead).toEqual(['store/customers/list?page=2'])
        await forward(app)
        expect(history.location).toBe('store/customers/list?page=2')
    })

    it('is written over when the application opens on it', async () => {
        const history = new TestHistoryManager('nowhere')
        running = new ShopApp('nowhere', false, history)
        // a root that stays where it is when the address is not its own
        running.applyParameters = async () => true
        await running.kickStart(Places.HOME)
        await settle()

        expect(history.entries).toEqual(['/'])
    })

    it("takes the root's own name for the root", async () => {
        const app = await open('store/customers/list')

        await type(app, '/')

        // the root sent the reader to the store's home, over the entry typed
        expect(app.lastPlace).toBe(Places.HOME)
        expect(app.history.entries).toEqual(['store/customers/list', 'store/home'])
    })
})

describe('a flip that replaces the place it leaves', () => {
    async function openForm(from: string) {
        const app = await open(from)
        await app.flip(Places.LIST)
        await settle()
        await app.flip(Places.FORM)
        await settle()
        return { app, form: app.getPresenter(Places.FORM) as FormPresenter }
    }

    it('steps back to the list the form was opened from: Back leaves it, Forward does not reopen the form', async () => {
        const { app, form } = await openForm('store/home')
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list', 'store/customers/list/form'])

        await form.save()
        await settle()

        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
        expect(app.history.ahead).toEqual([])
        // the browser keeps the form's entry; neither Back nor Forward stops on it
        expect(app.history.allEntries).toEqual(['store/home', 'store/customers/list', 'store/customers/list/form'])

        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.getPresenter(Places.FORM)).toBeUndefined()

        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.history.location).toBe('store/customers/list')
    })

    it("writes the destination's parameters over the list it steps back to", async () => {
        const app = await open('store/home')
        await app.flip(Places.LIST, { params: { page: 3 } })
        await settle()
        await app.flip(Places.FORM)
        await settle()
        expect(app.history.entries).toEqual([
            'store/home',
            'store/customers/list?page=3',
            'store/customers/list/form?page=3'
        ])

        await (app.getPresenter(Places.FORM) as FormPresenter).save(1)
        await settle()

        expect(app.history.entries).toEqual(['store/home', 'store/customers/list?page=1'])
        expect((app.getPresenter(Places.LIST) as ListPresenter).page).toBe(1)
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
    })

    it('writes over the entry of a new record when it goes on to the record created', async () => {
        const app = await open('store/home')
        await app.flip(Places.LIST)
        await settle()
        await app.flip(Places.NEW)
        await settle()

        await (app.getPresenter(Places.NEW) as NewPresenter).save(7)
        await settle()

        expect(app.lastPlace).toBe(Places.DETAIL)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list', 'store/customers/detail?id=7'])
        await back(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await forward(app)
        expect(app.lastPlace).toBe(Places.DETAIL)
    })

    it('writes over the entry of a form opened by an address typed', async () => {
        const app = await open('store/home')

        await type(app, 'store/customers/list/form')
        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        await settle()

        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
    })

    it('writes over the entry when it lands on the same place', async () => {
        const app = await open('store/home')
        await app.flip(Places.LIST, { params: { page: 2 } })
        await settle()

        await app.flip(Places.LIST, { params: { page: 3 }, replace: true })
        await settle()

        expect(app.history.entries).toEqual(['store/home', 'store/customers/list?page=3'])
    })

    it('reads the option from the intent', async () => {
        const { app } = await openForm('store/home')
        const intent = app.newFlipIntent(Places.LIST)

        intent.replace = true
        await app.flipToIntent(intent)
        await settle()

        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
    })

    it('publishes nothing new when it fails', async () => {
        const app = await open('store/home')
        await app.flip(Places.LIST)
        await settle()
        await app.flip(Places.NEW)
        await settle()
        const intent = app.newFlipIntent(Places.DETAIL)
        intent.setParameter('fail', 1)
        intent.replace = true

        await expect(app.flipToIntent(intent)).rejects.toThrow('no such record')
        await settle()

        expect(app.lastPlace).toBe(Places.NEW)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list', 'store/customers/list/new'])
    })

    it('still adds an entry for an ordinary flip from the list after it', async () => {
        const { app, form } = await openForm('store/home')
        await form.save()
        await settle()

        await app.flip(Places.NEW)
        await settle()

        // the form's entry gave way to the new one, as a push does
        expect(app.history.allEntries).toEqual(['store/home', 'store/customers/list', 'store/customers/list/new'])
        await back(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await forward(app)
        expect(app.lastPlace).toBe(Places.NEW)
    })

    it('gives a gesture right after it an entry of its own, in the window of the page', async () => {
        const history = new TestHistoryManager('store/home', { debounce: 16 })
        const app = await open('store/home', true, history)
        await app.flip(Places.LIST)
        history.flush()
        await app.flip(Places.FORM)
        history.flush()

        await (app.getPresenter(Places.FORM) as FormPresenter).save()
        const list = app.getPresenter(Places.LIST) as ListPresenter
        list.action(() => (list.page = 2))()
        await new Promise((resolve) => setTimeout(resolve, 40))

        expect(history.entries).toEqual(['store/home', 'store/customers/list', 'store/customers/list?page=2'])
    })
})

describe('a flip that replaces a place with everything under it', () => {
    async function atRecord() {
        const app = await open('store/home')
        await app.flip(Places.LIST)
        await settle()
        await app.flip(Places.DETAIL, { params: { id: 7 } })
        await settle()
        return app
    }

    it('confirmed in a delete dialog over the record, steps back over the dialog and the record to the list', async () => {
        const app = await atRecord()
        const record = app.getPresenter(Places.DETAIL) as DetailPresenter
        record.selectTab('pets')
        await settle()
        record.selectTab('history')
        await settle()
        await app.flip(Places.DELETE)
        await settle()
        expect(app.history.entries).toHaveLength(6)

        await (app.getPresenter(Places.DELETE) as DeletePresenter).confirm()
        await settle()

        expect(app.lastPlace).toBe(Places.LIST)
        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
        expect(app.history.ahead).toEqual([])
        await forward(app)
        expect(app.lastPlace).toBe(Places.LIST)
        await back(app)
        expect(app.lastPlace).toBe(Places.HOME)
    })

    it("replacing the place it leaves, steps over that place's own entries too (tabs pushed)", async () => {
        const app = await atRecord()
        const record = app.getPresenter(Places.DETAIL) as DetailPresenter
        record.selectTab('pets')
        await settle()

        await app.flip(Places.LIST, { params: { id: null, tab: null }, replace: true })
        await settle()

        expect(app.history.entries).toEqual(['store/home', 'store/customers/list'])
    })

    it('does not step back over an entry outside the place it replaces: a list in between stays', async () => {
        // a record, the list opened from the menu, a new record saved from it
        const app = await open('store/home')
        await app.flip(Places.DETAIL, { params: { id: 5 } })
        await settle()
        await app.flip(Places.LIST, { params: { id: null } })
        await settle()
        await app.flip(Places.NEW)
        await settle()

        await (app.getPresenter(Places.NEW) as NewPresenter).save(7)
        await settle()

        expect(app.history.entries).toEqual([
            'store/home',
            'store/customers/detail?id=5',
            'store/customers/list',
            'store/customers/detail?id=7'
        ])
    })

    it('writes over the entry when no entry of the destination comes before the place it replaces', async () => {
        const app = await open('store/home')
        await app.flip(Places.DETAIL, { params: { id: 7 } })
        await settle()
        await app.flip(Places.DELETE)
        await settle()

        await (app.getPresenter(Places.DELETE) as DeletePresenter).confirm()
        await settle()

        // the record stays a stop for Back: nothing said where it was opened from
        expect(app.history.entries).toEqual(['store/home', 'store/customers/detail?id=7', 'store/customers/list'])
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
