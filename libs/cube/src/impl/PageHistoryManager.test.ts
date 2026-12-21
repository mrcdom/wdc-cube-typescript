// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { PageHistoryManager } from './PageHistoryManager.js'
import { BACKGROUND_UPDATE, FLIP_UPDATE, REDIRECT_UPDATE } from './HistoryManager.js'
import type { HistoryCodec } from './HistoryCodec.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { FlipIntent } from './FlipIntent.js'
import { Place } from './Place.js'
import { Scope } from './Scope.js'

/** A place not yet set: the table below is filled once every class is declared. */
const UNSET = Place.createDetached('unset')

const toBase64Url = (text: string) =>
    Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const fromBase64Url = (payload: string) => Buffer.from(payload, 'base64url').toString('utf8')

const reversing: HistoryCodec = {
    envelope: '_e',
    encode: (query) => toBase64Url([...query].reverse().join('')),
    decode: (payload) => [...fromBase64Url(payload)].reverse().join('')
}
/**
 * The seam where it actually lives, rather than through a probe.
 *
 * `PageHistoryManager` is what encodes on the way out and decodes on the way
 * back, and what decides whether an address changed. These assert the two
 * failures the plan predicted for a non-deterministic codec: a history entry per
 * update, and `location` never agreeing with itself.
 */
describe('PageHistoryManager', () => {
    it('reads back plain text from an encoded address', () => {
        // The address is set first: `createBrowserHistory` reads the location
        // when it is built, and a later `replaceState` does not reach it.
        const encoded = toBase64Url([...'state=todo&page=2'].reverse().join(''))
        window.history.replaceState(null, '', `/todos?_e=${encoded}`)

        const manager = new PageHistoryManager()
        manager.codec = reversing

        expect(manager.location).toBe('/todos?state=todo&page=2')
    })

    it('reads back an address that was never encoded', () => {
        window.history.replaceState(null, '', '/todos?state=todo')

        const manager = new PageHistoryManager()
        manager.codec = reversing

        // A bookmark saved before the codec existed, which has to keep opening.
        expect(manager.location).toBe('/todos?state=todo')
    })

    it('agrees with itself under a codec that never repeats an envelope', () => {
        let n = 0
        const shifting: HistoryCodec = {
            envelope: '_e',
            encode: (query) => toBase64Url(`${n++}.${query}`),
            decode: (payload) => {
                const text = fromBase64Url(payload)
                return text.slice(text.indexOf('.') + 1)
            }
        }

        const first = shifting.encode('state=todo')!
        window.history.replaceState(null, '', `/todos?_e=${first}`)
        const once = new PageHistoryManager()
        once.codec = shifting
        const readFirst = once.location

        const second = shifting.encode('state=todo')!
        expect(second).not.toBe(first)
        window.history.replaceState(null, '', `/todos?_e=${second}`)
        const twice = new PageHistoryManager()
        twice.codec = shifting

        // Two different envelopes, one address. Comparing envelopes would call
        // these two different states and navigate in circles.
        expect(twice.location).toBe(readFirst)
        expect(twice.location).toBe('/todos?state=todo')
    })
})

/**
 * Turning a codec on and off while the application runs.
 *
 * Found in a browser rather than here, which is why it is here now: the switch
 * in the showcase changed nothing in the address, because the state had not
 * moved and that was all the comparison looked at.
 */
describe('PageHistoryManager when the codec changes under it', () => {
    const place = { name: '/todos' } as Place
    const app = {
        newFlipIntent: () => ({ getQueryString: () => 'state=todo' })
    } as unknown as Application

    /** `update` is debounced by 16ms; this is how a test gets past that. */
    function updateNow(manager: PageHistoryManager) {
        vi.useFakeTimers()
        try {
            manager.update(app, place)
            vi.advanceTimersByTime(20)
        } finally {
            vi.useRealTimers()
        }
    }

    it('republishes the address when a codec is installed', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()

        manager.codec = reversing
        updateNow(manager)

        // The state is the same state. What travels is not, and the address on
        // screen has to say so.
        expect(window.location.search).toBe(`?_e=${toBase64Url('odot=etats')}`)
        expect(manager.location).toBe('/todos?state=todo')
    })

    it('republishes the address when a codec is dropped', () => {
        window.history.replaceState(null, '', `/todos?_e=${toBase64Url('odot=etats')}`)
        const manager = new PageHistoryManager()
        manager.codec = reversing

        manager.codec = undefined
        updateNow(manager)

        expect(window.location.search).toBe('?state=todo')
    })

    it('still says nothing happened when neither the state nor the form moved', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        updateNow(manager)

        // The guard the whole comparison exists for: a scope update that
        // changes nothing must not push a history entry.
        expect(window.history.length).toBe(before)
    })
})

/**
 * Writing over the current entry instead of adding one.
 *
 * Two cases need it. A codec that seals an address only once it can — a
 * signature that arrives from a server after the address is already on screen —
 * changes the form of the same state; and a presenter that completes its own
 * address after opening asks for it, so that Back does not stop at the
 * incomplete one.
 */
describe('PageHistoryManager replacing the entry', () => {
    const place = { name: '/todos' } as Place

    function appWith(query: () => string) {
        return { newFlipIntent: () => ({ getQueryString: query }) } as unknown as Application
    }

    function flush() {
        vi.advanceTimersByTime(20)
    }

    it('writes over the entry when only the form changes', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            manager.codec = reversing
            manager.update(
                appWith(() => 'state=todo'),
                place
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe(`?_e=${toBase64Url('odot=etats')}`)
        expect(window.history.length).toBe(before)
    })

    it('still adds an entry when the state moves', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            manager.update(
                appWith(() => 'state=done'),
                place
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=done')
        expect(window.history.length).toBe(before + 1)
    })

    it('writes over the entry when the update asks for it', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            manager.update(
                appWith(() => 'state=todo&page=2'),
                place,
                { replace: true }
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=todo&page=2')
        expect(window.history.length).toBe(before)
    })

    it('keeps a requested replace when an ordinary update follows inside the debounce', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const app = appWith(() => 'state=todo&page=2')

        vi.useFakeTimers()
        try {
            // what a presenter asks, then the update every action ends with
            manager.update(app, place, { replace: true })
            manager.update(app, place)
            flush()
            // and the request does not outlive the update it was folded into
            manager.update(
                appWith(() => 'state=todo&page=3'),
                place
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=todo&page=3')
        expect(window.history.length).toBe(before + 1)
    })

    it('does not let a requested replace swallow a move to another place inside the debounce', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            // a presenter completes its address, and a flip lands elsewhere
            // before the debounce publishes it
            manager.update(
                appWith(() => 'state=todo&page=2'),
                place,
                { replace: true }
            )
            manager.update(
                appWith(() => 'id=7'),
                { name: '/detail' } as Place
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        // the move is a move: Back has to return to the list
        expect(window.location.pathname).toBe('/detail')
        expect(window.history.length).toBe(before + 1)
    })

    it('adds an entry for a place that completes its address in the same debounce it opened in', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const detail = { name: '/detail' } as Place

        vi.useFakeTimers()
        try {
            // the flip's own update, then the opened presenter filling in a value
            manager.update(
                appWith(() => 'id=7'),
                detail
            )
            manager.update(
                appWith(() => 'id=7&tab=2'),
                detail,
                { replace: true }
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        // the incomplete address was never published, so there is nothing to
        // write over — and writing over would lose the list's entry
        expect(window.location.pathname).toBe('/detail')
        expect(window.location.search).toBe('?id=7&tab=2')
        expect(window.history.length).toBe(before + 1)
    })

    it('writes over the entry for an update no gesture started', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            // two parts of one load, each publishing on its own
            manager.update(
                appWith(() => 'state=todo&year=2026'),
                place,
                BACKGROUND_UPDATE
            )
            flush()
            manager.update(
                appWith(() => 'state=todo&year=2025'),
                place,
                BACKGROUND_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=todo&year=2025')
        expect(window.history.length).toBe(before)
    })

    it('lets an ordinary update folded with a background one keep its entry', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            // a load's answer applied, and a gesture before the debounce publishes it,
            // either way round
            manager.update(
                appWith(() => 'state=todo&year=2026'),
                place,
                BACKGROUND_UPDATE
            )
            manager.update(
                appWith(() => 'state=done&year=2026'),
                place
            )
            flush()
            manager.update(
                appWith(() => 'state=todo&year=2026'),
                place
            )
            manager.update(
                appWith(() => 'state=todo&year=2025'),
                place,
                BACKGROUND_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=todo&year=2025')
        expect(window.history.length).toBe(before + 2)
    })

    it('does not let an ordinary update that moved nothing turn a background one into a new entry', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const completed = appWith(() => 'state=todo&year=2026')

        vi.useFakeTimers()
        try {
            // the flip that followed the browser completes the address, and a callback
            // of the view - an action that writes nothing to the address - ends right after
            manager.update(completed, place, BACKGROUND_UPDATE)
            manager.update(completed, place)
            flush()
            // and the other way round: an action that moved nothing, then an answer
            manager.update(completed, place)
            manager.update(
                appWith(() => 'state=todo&year=2025'),
                place,
                BACKGROUND_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=todo&year=2025')
        expect(window.history.length).toBe(before)
    })

    it('still lets an ordinary update that moved the address after a background one keep its entry', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            manager.update(
                appWith(() => 'state=todo&year=2026'),
                place,
                BACKGROUND_UPDATE
            )
            // the same address once more, then a gesture that moves it
            manager.update(
                appWith(() => 'state=todo&year=2026'),
                place
            )
            manager.update(
                appWith(() => 'state=done&year=2026'),
                place
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?state=done&year=2026')
        expect(window.history.length).toBe(before + 1)
    })

    it('adds an entry when a background update lands on another place', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            manager.update(
                appWith(() => 'id=7'),
                { name: '/detail' } as Place,
                BACKGROUND_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.pathname).toBe('/detail')
        expect(window.history.length).toBe(before + 1)
    })

    it('writes over the entry for a flip that followed the browser into a redirect, on any place', async () => {
        window.history.replaceState(null, '', '/store')
        const manager = new PageHistoryManager()
        const before = window.history.length

        vi.useFakeTimers()
        try {
            // the concept the browser is on sent the reader to its default screen
            manager.update(
                appWith(() => 'page=1'),
                { name: '/store/customers' } as Place,
                REDIRECT_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.pathname).toBe('/store/customers')
        expect(window.history.length).toBe(before)
    })

    it('lets an ordinary update that moved the address keep its entry over a redirect', async () => {
        window.history.replaceState(null, '', '/store')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const customers = { name: '/store/customers' } as Place

        vi.useFakeTimers()
        try {
            // a gesture's update folded into the same publish, before the redirect
            manager.update(
                appWith(() => 'tab=2'),
                { name: '/store' } as Place
            )
            manager.update(
                appWith(() => 'page=1'),
                customers,
                REDIRECT_UPDATE
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.pathname).toBe('/store/customers')
        expect(window.history.length).toBe(before + 1)
    })

    it('publishes a flip on its own before an ordinary update that moves the address again', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const campaigns = { name: '/campaigns' } as Place

        vi.useFakeTimers()
        try {
            // a menu flip, and a filter clicked on the first frame the screen is drawn
            manager.update(
                appWith(() => ''),
                campaigns,
                FLIP_UPDATE
            )
            manager.update(
                appWith(() => 'status=draft'),
                campaigns
            )
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.pathname).toBe('/campaigns')
        expect(window.location.search).toBe('?status=draft')
        expect(window.history.length).toBe(before + 2)
    })

    it('still folds into a flip the updates that complete its address or move nothing', () => {
        window.history.replaceState(null, '', '/todos?state=todo')
        const manager = new PageHistoryManager()
        const before = window.history.length
        const panel = { name: '/panel' } as Place
        const completed = appWith(() => 'year=2026')

        vi.useFakeTimers()
        try {
            // the flip, the panel's first load applied, then a map telling it has mounted
            manager.update(
                appWith(() => ''),
                panel,
                FLIP_UPDATE
            )
            manager.update(completed, panel, BACKGROUND_UPDATE)
            manager.update(completed, panel)
            flush()
        } finally {
            vi.useRealTimers()
        }

        expect(window.location.search).toBe('?year=2026')
        expect(window.history.length).toBe(before + 1)
    })
})

/**
 * The debounce under a running application: the flip's publish, an answer applied
 * and the actions of a view, as they come, rather than one call at a time.
 */
describe('PageHistoryManager under an application', () => {
    const Places = { ROOT: UNSET, PANEL: UNSET }

    class PanelApp extends Application {
        constructor(history: PageHistoryManager) {
            super(Places.ROOT, history)
            this.setPlaces(Places)
        }
    }

    class RootPresenter extends CubePresenter<PanelApp, Scope> {
        constructor(app: PanelApp) {
            super(app, new Scope())
        }
    }

    class PanelPresenter extends CubePresenter<PanelApp, Scope> {
        public status = ''
        public year?: number

        constructor(app: PanelApp) {
            super(app, new Scope())
        }

        public override async applyParameters(intent: FlipIntent, initialization: boolean): Promise<boolean> {
            if (initialization) {
                // the first load, applied as soon as the flip has landed: it completes the address
                void this.deliver('page', Promise.resolve(2026), (year) => (this.year = year))
            }
            return true
        }

        public override publishParameters(intent: FlipIntent): void {
            if (this.status) intent.setParameter('status', this.status)
            if (this.year !== undefined) intent.setParameter('year', this.year)
        }

        /** A filter: a gesture that moves the address. */
        public readonly filter = this.action((status: string) => {
            this.status = status
        })

        /** A map telling it has mounted: an action that writes nothing to the address. */
        public readonly mapMounted = this.action(() => undefined)
    }

    {
        Places.ROOT = Place.create('/', RootPresenter)
        Places.PANEL = Place.create('panel', PanelPresenter, Places.ROOT)
    }

    const pastTheDebounce = () => new Promise((resolve) => setTimeout(resolve, 40))

    it('gives a gesture right after a flip an entry of its own', async () => {
        window.history.replaceState(null, '', '/')
        const app = new PanelApp(new PageHistoryManager())
        const before = window.history.length

        await app.flip(Places.PANEL)
        const panel = app.getPresenter(Places.PANEL) as PanelPresenter
        panel.filter('draft')
        await pastTheDebounce()

        expect(window.location.pathname).toBe('/panel')
        expect(new URLSearchParams(window.location.search).get('status')).toBe('draft')
        expect(window.history.length).toBe(before + 2)
        app.release()
    })

    it('keeps one entry for a flip, its first load by deliver and a map callback in the same window', async () => {
        window.history.replaceState(null, '', '/')
        const app = new PanelApp(new PageHistoryManager())
        const before = window.history.length

        await app.flip(Places.PANEL)
        const panel = app.getPresenter(Places.PANEL) as PanelPresenter
        await new Promise((resolve) => setTimeout(resolve, 0))
        panel.mapMounted()
        await pastTheDebounce()

        expect(window.location.pathname).toBe('/panel')
        expect(window.location.search).toBe('?year=2026')
        expect(window.history.length).toBe(before + 1)
        app.release()
    })
})
