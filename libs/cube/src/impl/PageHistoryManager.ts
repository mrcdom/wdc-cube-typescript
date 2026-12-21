/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { History, createBrowserHistory, createHashHistory, Path } from 'history'
import { Application } from './Application.js'
import { Place } from './Place.js'
import { HistoryManager, type HistoryUpdateOptions } from './HistoryManager.js'

export class PageHistoryManager extends HistoryManager {
    private __debounceHandler?: number

    private __history: History

    private __publishing = false

    /** Whether one of the updates waiting out the debounce asked to replace the entry. */
    private __replacePending = false

    /** Whether the updates waiting out the debounce came only from turns no gesture started. */
    private __backgroundPending = false

    /** Whether one of the updates waiting out the debounce was a flip that followed the browser into a redirect. */
    private __redirectPending = false

    /** Whether one of the updates waiting out the debounce was an ordinary one that moved the address. */
    private __plainPending = false

    /** The address, in plain text, as the last update waiting out the debounce left it. */
    private __pendingState?: string

    public constructor(useHash = false) {
        super()
        this.__history = useHash ? createHashHistory() : createBrowserHistory()
        this.__history.listen(this.emitOnChanged.bind(this))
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
        // Sticky until it is published: the debounce folds several updates into
        // one, and the ordinary update every action ends with
        // (`actionOnFinally`) would otherwise turn a requested replace back into
        // a push.
        //
        // An ordinary update counts as a move only if it moved the address: the
        // one every action ends with changes nothing there when the action did
        // not, and a callback of the view - a map telling it has mounted - is no
        // move at all. Folded with a background update, it would otherwise turn
        // the entry the background one completes into a second one.
        const state = this.stateOf(app, place)
        const before = this.__pendingState ?? this.stateOnScreen()
        this.__pendingState = state
        if (options?.replace) {
            this.__replacePending = true
        } else if (this.isBackgroundUpdate(options)) {
            this.__backgroundPending = true
            this.__redirectPending ||= this.isRedirectUpdate(options)
        } else if (state !== before) {
            this.__plainPending = true
        }
        this.__debounceHandler = setTimeout(this.doUpdate.bind(this, app, place), 16)
    }

    /** The address `place` would publish now, in plain text. */
    private stateOf(app: Application, place: Place): string {
        return `${place.name}?${app.newFlipIntent(place).getQueryString()}`
    }

    /** The address on screen, in plain text, in the same form as {@link stateOf}. */
    private stateOnScreen(): string {
        const location = this.__history.location
        return `${location.pathname}?${this.decodeQuery(location.search.replace(/^\?/, ''))}`
    }

    private clearDebounceHandler() {
        if (this.__debounceHandler) {
            clearTimeout(this.__debounceHandler)
            this.__debounceHandler = undefined
        }
    }

    private doUpdate(app: Application, place: Place): void {
        // A background update writes over the entry only when nothing else was
        // folded into it: an ordinary update is a gesture's, or a flip's, and
        // keeps the entry it would have had.
        const replaceAsked = this.__replacePending || (this.__backgroundPending && !this.__plainPending)
        // A redirect from the entry the browser is on writes over it wherever it
        // landed, on the same terms
        const redirectAsked = this.__redirectPending && !this.__plainPending
        this.__replacePending = false
        this.__backgroundPending = false
        this.__redirectPending = false
        this.__plainPending = false
        this.__pendingState = undefined

        const currentUri = app.newFlipIntent(place)
        const oldLocation = this.__history.location

        const query = currentUri.getQueryString()
        const encoded = this.encodeQuery(query)

        const newLocation: Partial<Path> = {
            pathname: place.name,
            search: encoded ? '?' + encoded : '',
            hash: ''
        }

        // Compared as plain text on both sides, and that is not a detail: a
        // codec may legitimately produce a different envelope for the same
        // state, and comparing envelope with envelope would push a history
        // entry on every scope update, forever.
        //
        // The one on screen is decoded rather than remembered, because a
        // remembered value goes stale — Back, Forward and an address edited by
        // hand all change it without passing through here. One decode costs
        // microseconds against the 16ms this call is already debounced by.
        const wasSearch = oldLocation.search.replace(/^\?/, '')
        const wasQuery = this.decodeQuery(wasSearch)

        // The state, and separately the form it is in. An application may
        // install or drop a codec while running — signing in and out are the
        // obvious moments — and then the state is the same while what should
        // travel is not. Asking *whether* there is an envelope stays stable for
        // a codec that never repeats one; asking which envelope would not.
        const stateChanged = newLocation.pathname !== oldLocation.pathname || query !== wasQuery
        const formChanged = this.isEnvelope(wasSearch) !== this.isEnvelope(encoded)

        if (stateChanged || formChanged) {
            // Only the form changed: the same state, now sealed or now plain. It
            // writes over the entry it belongs to — a new one would make Back
            // stop at the same place twice.
            //
            // A requested replace holds only while the place on screen stays the
            // same. The debounce can fold it together with a flip, either way
            // round: a presenter completing its address and then a move
            // elsewhere, or a move here and then the opened presenter completing
            // an address that was never published. Both are moves, and written
            // over they would take the previous place out of Back. Except a
            // redirect from the entry the browser is on: that entry was never a
            // state, and the previous place is the entry before it.
            const samePlace = newLocation.pathname === oldLocation.pathname
            const replace = (replaceAsked && samePlace) || redirectAsked || !stateChanged

            // `history` tells its listeners about a push too, synchronously. That
            // is the application's own address coming back, not the user moving,
            // and while a flip runs the application would take it for a move made
            // during the flip and travel there once the flip landed.
            this.__publishing = true
            try {
                if (replace) {
                    this.__history.replace(newLocation)
                } else {
                    this.__history.push(newLocation)
                }
            } finally {
                this.__publishing = false
            }
        }
    }

    private emitOnChanged() {
        if (!this.__publishing) {
            this.notifyChanges()
        }
    }
}
