/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { History, createBrowserHistory, createHashHistory } from 'history'
import { Application } from './Application.js'
import { Place } from './Place.js'
import { HistoryManager, type HistoryEntry, type HistoryUpdateOptions } from './HistoryManager.js'

/**
 * The browser's history: the address bar and the entries Back and Forward reach.
 *
 * Which entry an update pushes, writes over or leaves alone is decided by
 * {@link HistoryManager.foldUpdate} and {@link HistoryManager.publishFolded}, the
 * rule `TestHistoryManager` (wdc-cube-test) keeps too; this class waits out the
 * 16 ms window they fold updates in and writes the entries.
 */
export class PageHistoryManager extends HistoryManager {
    private __debounceHandler?: number

    private __history: History

    private __publishing = false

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
     * all change it without passing through here.
     */
    protected override entryOnScreen(): HistoryEntry {
        const location = this.__history.location
        return { path: location.pathname, query: location.search.replace(/^\?/, '') }
    }

    protected override writeEntry(entry: HistoryEntry, replace: boolean): void {
        const newLocation = {
            pathname: entry.path,
            search: entry.query ? '?' + entry.query : '',
            hash: ''
        }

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

    private emitOnChanged() {
        if (!this.__publishing) {
            this.notifyChanges()
        }
    }
}
