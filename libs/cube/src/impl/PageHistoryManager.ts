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
import { HistoryManager, type HistoryEntry, type HistoryUpdateOptions } from './HistoryManager.js'

/**
 * What the framework keeps in the state of each entry it writes: the place of the
 * entry before it, as it was when this one was added, the document that added it, and
 * whether a flip that replaced the place left this entry behind. The place only, never
 * the query: a sealed address stays sealed.
 */
interface EntryStamp {
    readonly prev?: string
    readonly doc?: string
    readonly superseded?: boolean
}

/** The name the stamp has in the state of an entry. */
const STAMP = 'wdcCube'

/** How long a step back may take before the manager stops waiting for it. */
const TRAVERSAL_TIMEOUT = 1000

/** A step back the manager asked the browser for, and what waits for it. */
interface Traversal {
    /** The address to settle on the entry reached, for a return; none for a bounce. */
    readonly entry?: HistoryEntry
    /** The writes asked for meanwhile, made once the step lands. */
    readonly queued: Array<[HistoryEntry, boolean]>
    readonly timer: ReturnType<typeof setTimeout>
}

/**
 * The browser's history: the address bar and the entries Back and Forward reach.
 *
 * Which entry an update pushes, writes over or leaves alone is decided by
 * {@link HistoryManager.foldUpdate} and {@link HistoryManager.publishFolded}, the
 * rule `TestHistoryManager` (wdc-cube-test) keeps too; this class waits out the
 * 16 ms window they fold updates in and writes the entries.
 *
 * The browser does not say what the entry before the one on screen is, so each entry
 * the framework writes carries the place of the one before it in its state; an entry
 * typed or reached by a link gets it when the application follows it. A step back
 * the framework takes - a flip that replaces the place it left, landing where the
 * entry before already is - waits for the browser, which moves asynchronously: what
 * is published meanwhile is written once it lands, and the application is not told of
 * a move it made itself.
 */
export class PageHistoryManager extends HistoryManager {
    private __debounceHandler?: number

    private __history: History

    private __publishing = false

    /** The place of the entry on screen as last seen, for the stamp of the next one. */
    private __lastPath: string

    private __traversal?: Traversal

    /**
     * Whether the entry on screen is the last one: pushed by this manager, or just added
     * by the browser for an address typed or a link followed. Back and Forward land on
     * entries that may have others after them.
     */
    private __newest = false

    /**
     * This document, in the stamps it writes. The entries a page added before it was
     * reloaded belong to the document it was then: stepping back to one of them loads
     * the page again, so the framework steps back only to an entry its own document
     * added after.
     */
    private readonly __doc = Math.random().toString(36).slice(2)

    public constructor(useHash = false) {
        super()
        this.__history = useHash ? createHashHistory() : createBrowserHistory()
        this.__lastPath = this.__history.location.pathname
        this.__history.listen(this.emitOnChanged.bind(this))

        if (this.stampOnScreen()?.superseded) {
            // Loaded on an entry a flip that replaced its place left behind - Forward
            // across a reload: step back over it, as Forward does within the page
            this.stepBack()
        }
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

    protected override entryBefore(): HistoryEntry | undefined {
        const stamp = this.__traversal ? undefined : this.stampOnScreen()
        return stamp?.prev === undefined || stamp.doc !== this.__doc ? undefined : { path: stamp.prev, query: '' }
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

        // Written over, the entry keeps what it knew of the one before it
        const onScreen = this.stampOnScreen()
        const stamp: EntryStamp = replace
            ? { prev: onScreen?.prev, doc: onScreen?.doc }
            : { prev: this.__history.location.pathname, doc: this.__doc }
        this.write(entry, replace, stamp)
    }

    protected override returnTo(entry: HistoryEntry): void {
        // Marked before leaving it, so that Forward steps back over it
        const location = this.__history.location
        const stamp: EntryStamp = { ...this.stampOnScreen(), superseded: true }
        this.write({ path: location.pathname, query: location.search.replace(/^\?/, '') }, true, stamp)
        this.stepBack(entry)
    }

    private stepBack(entry?: HistoryEntry): void {
        const timer = setTimeout(() => this.landed(true), TRAVERSAL_TIMEOUT)
        this.__traversal = { entry, queued: [], timer }
        this.__history.go(-1)
    }

    /**
     * The step back landed - or the browser never took it, and the entry on screen is
     * settled on: written over, as when there is no entry to return to, its mark gone.
     */
    private landed(timedOut = false): void {
        const traversal = this.__traversal
        if (!traversal) {
            return
        }
        this.__traversal = undefined
        clearTimeout(traversal.timer)
        this.__lastPath = this.__history.location.pathname
        this.__newest = timedOut && this.__newest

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
    }

    private stampOnScreen(): EntryStamp | undefined {
        const state = this.__history.location.state as { [STAMP]?: EntryStamp } | null
        return state?.[STAMP]
    }

    private emitOnChanged(update: Update) {
        // Nothing to do for a manager whose application was released - an old page
        // module still listening after a hot reload, say: it would step back over an
        // entry left behind a second time, after the manager in use
        if (this.__publishing || !this.hasChangeListeners) {
            return
        }

        if (update.action === Action.Pop) {
            const traversal = this.__traversal
            if (traversal?.entry) {
                // The step back the framework asked for: the application is already there
                this.landed()
                return
            }
            if (traversal) {
                // A bounce over an entry left behind: the entry reached is the reader's
                this.landed()
            } else if (this.stampOnScreen()?.superseded) {
                // An entry a flip that replaced its place left behind, reached again -
                // by Forward, mostly: step back over it, the application none the wiser
                this.stepBack()
                return
            } else if (globalThis.history && globalThis.history.state == null) {
                // An entry the browser added - an address typed, a link followed - after the
                // one the reader was on: it gets its stamp now, and it says that one
                this.stamp({ prev: this.__lastPath, doc: this.__doc })
                this.__newest = true
            } else {
                // Back or Forward: there may be entries after this one
                this.__newest = false
            }
        }

        this.__lastPath = this.__history.location.pathname
        this.notifyChanges()
    }

    /** Writes `stamp` into the state of the entry on screen, its address as it is. */
    private stamp(stamp: EntryStamp): void {
        const location = this.__history.location
        this.write({ path: location.pathname, query: location.search.replace(/^\?/, '') }, true, stamp)
    }
}
