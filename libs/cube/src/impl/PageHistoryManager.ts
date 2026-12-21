/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Action, History, createBrowserHistory, createHashHistory, type Update } from 'history'
import { Application } from './Application.js'
import { Place } from './Place.js'
import { HistoryManager, PLACES_BEFORE, type HistoryEntry, type HistoryUpdateOptions } from './HistoryManager.js'

/**
 * What the framework keeps in the state of each entry it writes: the places of the
 * entries before it, nearest first (up to {@link PLACES_BEFORE}), and whether a flip
 * that replaced a place left this entry behind. Places only, never a query: a sealed
 * address stays sealed.
 */
interface EntryStamp {
    readonly before?: readonly string[]
    readonly superseded?: boolean
}

/** The name the stamp has in the state of an entry. */
const STAMP = 'wdcCube'

/** How long one step back may take before the manager stops waiting for it. */
const TRAVERSAL_TIMEOUT = 1000

/** A step back the manager asked the browser for, and what waits for it. */
interface Traversal {
    /** The address to settle on the entry reached, for a return; none for a bounce. */
    readonly entry?: HistoryEntry
    /** The steps still to take, the one on its way included. */
    remaining: number
    /** The writes asked for meanwhile, made once the step lands. */
    readonly queued: Array<[HistoryEntry, boolean]>
    timer: ReturnType<typeof setTimeout>
    /** Asked for before the page was put away in the browser's cache of pages. */
    hidden?: boolean
}

/**
 * The browser's history: the address bar and the entries Back and Forward reach.
 *
 * Which entry an update pushes, writes over or leaves alone is decided by
 * {@link HistoryManager.foldUpdate} and {@link HistoryManager.publishFolded}, the
 * rule `TestHistoryManager` (wdc-cube-test) keeps too; this class waits out the
 * 16 ms window they fold updates in and writes the entries.
 *
 * The browser does not say what the entries before the one on screen are, so each
 * entry the framework writes carries the places of those before it in its state; an
 * entry typed or reached by a link gets them when the application follows it. They
 * stay with the entries across a reload: by the HTML standard, a reload gives the
 * entries of the document - its fragment and `pushState` ones - the new document, so
 * stepping back to one of them stays in the page (measured in Chromium, Firefox and
 * WebKit). A step back the framework takes - a flip that replaces a place - waits for
 * the browser, which moves asynchronously, one entry at a time, marking each one it
 * leaves: what is published meanwhile is written once it lands, and the application is
 * not told of a move it made itself.
 */
export class PageHistoryManager extends HistoryManager {
    private __debounceHandler?: number

    private __history: History

    private __publishing = false

    /** The place of the entry on screen as last seen, for the stamp of the next one. */
    private __lastPath: string

    /** The places before the entry on screen as last seen, for the stamp of the next one. */
    private __lastBefore: readonly string[] = []

    private __traversal?: Traversal

    /**
     * Whether the entry on screen is the last one: pushed by this manager, or just added
     * by the browser for an address typed or a link followed. Back and Forward land on
     * entries that may have others after them.
     */
    private __newest = false

    /** What the application's opening waits for: a step back taken while the page loads. */
    private __settling?: { promise: Promise<void>; resolve: () => void }

    public constructor(useHash = false) {
        super()
        this.__history = useHash ? createHashHistory() : createBrowserHistory()
        this.__lastPath = this.__history.location.pathname
        this.__lastBefore = this.stampOnScreen()?.before ?? []
        this.__history.listen(this.emitOnChanged.bind(this))

        if (this.stampOnScreen()?.superseded) {
            // Loaded on an entry a flip that replaced a place left behind - a session
            // restored, the page loaded again there: step back over it, as Forward does
            // within the page, and the opening waits, so that place is not drawn meanwhile
            this.waitForSettling()
            this.stepBack()
        }

        // Put away in the browser's cache of pages with a step back on its way: the step
        // never lands in this page, and its timer must not write over the entry the page
        // is restored on. An entry left behind it is restored on is stepped back over by
        // the `popstate` the browser fires for it, as any other.
        globalThis.addEventListener?.('pagehide', (event) => {
            if ((event as PageTransitionEvent).persisted && this.__traversal) {
                this.__traversal.hidden = true
            }
        })
        globalThis.addEventListener?.('pageshow', (event) => {
            if ((event as PageTransitionEvent).persisted) {
                this.dropHiddenTraversal()
            }
        })
    }

    /**
     * Drops a step back that was on its way when the page was put away: restored, the
     * page is wherever the browser restored it, and that step never lands. Chromium
     * restores a page only onto the entry it was put away on; the standard lets a browser
     * restore it onto another entry of the page, with a `popstate` before or after the
     * `pageshow` - either way, the step is dropped first.
     */
    private dropHiddenTraversal(): void {
        const traversal = this.__traversal
        if (traversal?.hidden) {
            clearTimeout(traversal.timer)
            this.__traversal = undefined
            this.endSettling()
        }
    }

    protected override settling(): Promise<void> | undefined {
        return this.__settling?.promise
    }

    private waitForSettling(): void {
        let resolve!: () => void
        const promise = new Promise<void>((done) => (resolve = done))
        this.__settling = { promise, resolve }
    }

    private endSettling(): void {
        this.__settling?.resolve()
        this.__settling = undefined
    }

    /**
     * The address in the form the framework reads it, always plain.
     *
     * The path comes through untouched; only the query is handed to the codec,
     * and a query that is not an envelope comes back as it went in.
     */
    public get location() {
        const location = this.__history.location
        const query = this.decodeQuery(location.search.replace(/^\?/, ''))
        return location.pathname + (query ? '?' + query : '')
    }

    public override update(app: Application, place: Place, options?: HistoryUpdateOptions): void {
        this.clearDebounceHandler()
        this.foldUpdate(app, place, options)
        this.__debounceHandler = setTimeout(() => this.publishFolded(), 16)
    }

    private clearDebounceHandler() {
        if (this.__debounceHandler) {
            clearTimeout(this.__debounceHandler)
            this.__debounceHandler = undefined
        }
    }

    /**
     * The entry on screen, read from the browser rather than remembered: a
     * remembered value goes stale — Back, Forward and an address edited by hand
     * all change it without passing through here. While a step back is on its way,
     * the entry it will settle on.
     */
    protected override entryOnScreen(): HistoryEntry {
        const pending = this.__traversal?.entry
        if (pending) {
            return pending
        }
        const location = this.__history.location
        return { path: location.pathname, query: location.search.replace(/^\?/, '') }
    }

    /** The places the stamp of the entry on screen keeps; nothing while a step is on its way. */
    protected override placesBefore(): readonly string[] | undefined {
        return this.__traversal ? undefined : this.stampOnScreen()?.before
    }

    protected override isNewestEntry(): boolean {
        return this.__newest && !this.__traversal
    }

    protected override writeEntry(entry: HistoryEntry, replace: boolean): void {
        const traversal = this.__traversal
        if (traversal) {
            // A write before the browser lands would be made on the entry it is leaving
            traversal.queued.push([entry, replace])
            return
        }

        // Written over, the entry keeps what it knew of those before it
        const location = this.__history.location
        const stamp: EntryStamp = replace
            ? { before: this.stampOnScreen()?.before }
            : { before: [location.pathname, ...(this.stampOnScreen()?.before ?? [])].slice(0, PLACES_BEFORE) }
        this.write(entry, replace, stamp)
    }

    protected override returnTo(entry: HistoryEntry, steps: number): void {
        this.markSuperseded()
        this.stepBack(entry, steps)
    }

    /** Marks the entry on screen as left behind, its address as it is. */
    private markSuperseded(): void {
        const location = this.__history.location
        const stamp: EntryStamp = { ...this.stampOnScreen(), superseded: true }
        this.write({ path: location.pathname, query: location.search.replace(/^\?/, '') }, true, stamp)
    }

    private stepBack(entry?: HistoryEntry, steps = 1): void {
        const timer = setTimeout(() => this.landed(true), TRAVERSAL_TIMEOUT)
        this.__traversal = { entry, remaining: steps, queued: [], timer }
        this.__history.go(-1)
    }

    /**
     * The step back landed - or the browser never took it, and the entry on screen is
     * settled on: written over, as when there is no entry to return to.
     */
    private landed(timedOut = false): void {
        const traversal = this.__traversal
        if (!traversal) {
            return
        }
        this.__traversal = undefined
        clearTimeout(traversal.timer)
        this.__lastPath = this.__history.location.pathname
        this.__lastBefore = this.stampOnScreen()?.before ?? []
        this.__newest = timedOut && this.__newest
        this.endSettling()

        if (traversal.entry && timedOut) {
            this.writeEntry(traversal.entry, true)
        } else if (traversal.entry) {
            this.settleReturn(traversal.entry)
        }
        for (const [entry, replace] of traversal.queued) {
            this.writeEntry(entry, replace)
        }
    }

    private write(entry: HistoryEntry, replace: boolean, stamp: EntryStamp): void {
        const newLocation = {
            pathname: entry.path,
            search: entry.query ? '?' + entry.query : '',
            hash: ''
        }
        const state = { [STAMP]: stamp }

        // `history` tells its listeners about a push too, synchronously. That
        // is the application's own address coming back, not the user moving,
        // and while a flip runs the application would take it for a move made
        // during the flip and travel there once the flip landed.
        this.__publishing = true
        try {
            if (replace) {
                this.__history.replace(newLocation, state)
            } else {
                this.__history.push(newLocation, state)
                this.__newest = true
            }
        } finally {
            this.__publishing = false
        }
        this.__lastPath = entry.path
        this.__lastBefore = stamp.before ?? []
    }

    private stampOnScreen(): EntryStamp | undefined {
        const state = this.__history.location.state as { [STAMP]?: EntryStamp & { prev?: string } } | null
        const stamp = state?.[STAMP]
        // A stamp of an earlier build kept the place right before only
        return stamp && !stamp.before && stamp.prev ? { ...stamp, before: [stamp.prev] } : stamp
    }

    private emitOnChanged(update: Update) {
        if (this.__publishing) {
            return
        }
        // A `popstate` of a page restored from the cache of pages, before its `pageshow`
        this.dropHiddenTraversal()

        const traversal = update.action === Action.Pop ? this.__traversal : undefined
        if (traversal?.entry) {
            if (traversal.remaining > 1) {
                // On the way back over an entry of the place replaced: marked, and on
                traversal.remaining--
                this.markSuperseded()
                clearTimeout(traversal.timer)
                traversal.timer = setTimeout(() => this.landed(true), TRAVERSAL_TIMEOUT)
                this.__history.go(-1)
                return
            }
            // The step back the framework asked for: the application is already there
            this.landed()
            return
        }

        // Nothing more to do for a manager whose application was released - an old page
        // module still listening after a hot reload, say: it would step back over an
        // entry left behind a second time, after the manager in use
        if (!this.hasChangeListeners && !traversal) {
            return
        }

        if (update.action === Action.Pop) {
            if (traversal) {
                // A bounce over an entry left behind: the entry reached is the reader's
                this.landed()
            } else if (this.stampOnScreen()?.superseded) {
                // An entry a flip that replaced a place left behind, reached again - by
                // Forward, mostly: step back over it, the application none the wiser
                this.stepBack()
                return
            } else if (globalThis.history && globalThis.history.state == null) {
                // An entry the browser added - an address typed, a link followed - after the
                // one the reader was on: it gets its stamp now, and it says that one
                const before = [this.__lastPath, ...this.__lastBefore].slice(0, PLACES_BEFORE)
                this.stamp({ before })
                this.__newest = true
            } else {
                // Back or Forward: there may be entries after this one
                this.__newest = false
            }
        }

        this.__lastPath = this.__history.location.pathname
        this.__lastBefore = this.stampOnScreen()?.before ?? []
        this.notifyChanges()
    }

    /** Writes `stamp` into the state of the entry on screen, its address as it is. */
    private stamp(stamp: EntryStamp): void {
        const location = this.__history.location
        this.write({ path: location.pathname, query: location.search.replace(/^\?/, '') }, true, stamp)
    }
}
