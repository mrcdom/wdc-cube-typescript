/**
 * Copyright © 2017-2026 WeDoCode Consultoria e Soluções Avançadas LTDA.
 * Licensed under the MIT License. See LICENSE in the project root.
 *
 * Author: Marcelo Domingos
 * Source: https://github.com/mrcdom/wdc-cube-typescript
 */

import { Place } from './Place.js'
import { FlipIntent, ValidParamTypes } from './FlipIntent.js'
import { Scope, ScopeConstructor } from './Scope.js'
import { ActionQueue } from './ActionQueue.js'
import { BACKGROUND_UPDATE, type HistoryUpdateOptions } from './HistoryManager.js'

export type AlertSeverity = 'error' | 'success' | 'info' | 'warning'

export interface IDisposable {
    get isReleasing(): boolean

    get isReleased(): boolean

    release(): void
}

export interface IUpdateManager extends IDisposable {
    get scope(): Scope

    isAutoUpdateEnabled(): boolean
    disableAutoUpdate(): void
    emitBeforeScopeUpdate(): void

    hint(scopeCtor: ScopeConstructor, scope: Scope, maxUpdate: number): void
    update(optionalScope?: Scope): void

    addOnBeforeScopeUpdateListener(listener: () => void): void
    removeOnBeforeScopeUpdateListener(listener: () => void): void
}

export interface IPresenterOwner {
    updateHistory(options?: HistoryUpdateOptions): void
    unexpected(message: string, error: unknown): void

    alert(severity: AlertSeverity, title: string, message: string, onClose?: () => Promise<void>): void
}

export interface IPresenter extends IPresenterOwner, IDisposable {
    get scope(): Scope

    get updateManager(): IUpdateManager

    updateHistory(options?: HistoryUpdateOptions): void

    update(optionalScope?: Scope): void

    updateIfNotDirty(scope: Scope): void

    onBeforeScopeUpdate(): void
}

export interface ICubePresenter extends IPresenter {
    applyParameters(intent: FlipIntent, initialization: boolean, last?: boolean): Promise<boolean>

    publishParameters?(intent: FlipIntent): void

    updateHistory(options?: HistoryUpdateOptions): void

    flip(
        place: Place,
        args?: { params?: Record<string, ValidParamTypes>; attrs?: Record<string, unknown>; replace?: boolean }
    ): Promise<void>

    flipToIntent(intent: FlipIntent): Promise<void>

    flipToIntentString(sIntent: string): Promise<void>
}

/* oxlint-disable typescript/no-explicit-any */

/**
 * Guards `fn` as an action of `me`: `me` is whose turn, release and error reporting the
 * action goes by. `name` labels it in error reports; without it, the function's own
 * name, and `action` for a lambda, which has none.
 */
export function mkAction<T extends (...args: any[]) => any>(me: IPresenter, fn: T, name?: string): T {
    const fnName = `${me.constructor.name}.${name ?? (stripBound(fn.name) || 'action')}`

    // A turn of its own: it waits for whatever is running - a flip included - and is
    // dropped if its presenter was released meanwhile. See ActionQueue.
    const actionFn = function (...args: any[]) {
        return ActionQueue.singleton().run(me, fnName, () => runGuarded(me, fnName, fn, args))
    }

    return actionFn as unknown as T
}

/**
 * What `deliver` waits for: an answer already asked for, or the function that asks.
 * A function may await as much as it needs, one request after another, and return
 * everything the `apply` writes; it runs outside the turns and writes nothing itself.
 */
export type DeliverAnswer<T> = PromiseLike<T> | (() => PromiseLike<T>)

/** The `deliver` waiting under each key of a presenter: a newer one under the same key replaces it. */
const DELIVERIES = new WeakMap<IPresenter, Map<string, object>>()

/**
 * Waits for `answer` outside the turns, then applies it as an action: in its own turn,
 * after any flip in progress, and not at all if the presenter was released meanwhile.
 * A rejection goes to `fail` the same way, or is reported through `unexpected`. Under
 * a `key`, only the last one asked for is applied; {@link dropDelivery} drops it.
 */
export function deliverAnswer<T>(
    me: IPresenter,
    key: string | undefined,
    answer: DeliverAnswer<T>,
    apply: (value: T) => unknown,
    fail?: (caught: unknown) => unknown
): Promise<void> {
    const name = `${me.constructor.name}.deliver${key === undefined ? '' : `(${key})`}`
    const queue = ActionQueue.singleton()

    const ticket = {}
    if (key !== undefined) {
        let deliveries = DELIVERIES.get(me)
        if (!deliveries) {
            DELIVERIES.set(me, (deliveries = new Map()))
        }
        deliveries.set(key, ticket)
    }
    // Under a key, only the last one asked for is applied: an old answer never writes
    // over a new one
    const current = () => key === undefined || DELIVERIES.get(me)?.get(key) === ticket
    const done = () => {
        if (key !== undefined && DELIVERIES.get(me)?.get(key) === ticket) {
            DELIVERIES.get(me)!.delete(key)
        }
    }
    const handOver = (fn: (...args: any[]) => any, arg: unknown) =>
        // One dropped meanwhile, or replaced, does not even take a turn
        current()
            ? queue.run(me, name, () => {
                  if (current()) {
                      done()
                      return runGuarded(me, name, fn, [arg], BACKGROUND_UPDATE)
                  }
                  return undefined
              })
            : Promise.resolve()

    let pending: PromiseLike<T>
    try {
        pending = typeof answer === 'function' ? answer() : answer
    } catch (caught) {
        pending = Promise.reject(caught)
    }

    return Promise.resolve(pending).then(
        async (value) => {
            await handOver(apply, value)
        },
        async (caught: unknown) => {
            const handle = fail ?? ((error: unknown) => actionOnCatch(me, name, error))
            await handOver(handle, caught)
        }
    )
}

/**
 * Drops the `deliver` of `me` in flight under `key`: its answer, or its failure, is not
 * applied when it arrives. Opens no turn and publishes nothing; with nothing in flight
 * under the key, it does nothing.
 */
export function dropDelivery(me: IPresenter, key: string): void {
    DELIVERIES.get(me)?.delete(key)
}

/**
 * Waits for one answer of a load, outside the turns, and resolves to it inside a turn
 * of its own. See `CubePresenter.loadInSteps`.
 */
export type LoadStep = <T>(answer: PromiseLike<T>) => Promise<T>

/** The body of a load: what runs between its steps writes to the scope. */
export type LoadBody = (step: LoadStep) => unknown

/** The load running under each key of a presenter: a newer one under the same key replaces it. */
const LOADS = new WeakMap<IPresenter, Map<string, object>>()

/**
 * Runs `body` as a load of `me`: the part up to its first step in the turn of whoever
 * called, when that is a turn, or in a turn of its own; each step lets go of the turn
 * while the answer is on its way, and the part after it runs in a turn of its own, as
 * the `apply` of a `deliver` does, with the redraw and the address of a turn's end.
 *
 * It stops at its next step, running nothing more, once `me` is released, or once a
 * newer load under the same `key` has started: the last one asked for wins, and an
 * old answer never writes over a new one. An error, in any part, is reported as an
 * action's is. The promise settles when the load has ended or stopped; whoever called
 * from inside a turn does not wait for it, for the same reason an action does not
 * await another one.
 */
export function runLoad(me: IPresenter, key: string | undefined, body: LoadBody): Promise<void> {
    const name = `${me.constructor.name}.loadInSteps${key === undefined ? '' : `(${key})`}`
    const queue = ActionQueue.singleton()

    const ticket = {}
    if (key !== undefined) {
        let loads = LOADS.get(me)
        if (!loads) {
            LOADS.set(me, (loads = new Map()))
        }
        loads.set(key, ticket)
    }
    const live = () => !me.isReleased && (key === undefined || LOADS.get(me)?.get(key) === ticket)

    let finish!: () => void
    const finished = new Promise<void>((resolve) => (finish = resolve))
    let ended = false
    const end = () => {
        if (ended) {
            return
        }
        ended = true
        if (key !== undefined && LOADS.get(me)?.get(key) === ticket) {
            LOADS.get(me)!.delete(key)
        }
        finish()
    }

    // The part running now. Closing it ends its turn, with what an action's end does;
    // the first part, when it ran in the caller's turn, leaves that to the caller.
    let close: (() => void) | undefined
    const open = (turn: (() => void) | undefined, run: () => void) => {
        close = () => {
            if (turn) {
                actionOnFinally(me, BACKGROUND_UPDATE)
                turn()
            }
        }
        run()
    }

    // A part after a step: a turn of its own, or nothing at all when the load has stopped.
    const resume = (run: () => void) => {
        queue.open(name, (turn) => {
            // Not an error: the screen is gone, a newer load took over, or the body has
            // already ended - it did not await this step - and nothing waits for the answer
            if (ended || !live()) {
                turn()
                end()
                return
            }
            open(turn, run)
        })
    }

    const settle = (caught: unknown, failed: boolean) => {
        if (failed) {
            actionOnCatch(me, name, caught)
        }
        const closing = close
        close = undefined
        closing?.()
        end()
    }

    const step: LoadStep = <T>(answer: PromiseLike<T>) => {
        const closing = close
        if (!closing) {
            return Promise.reject(
                new Error(`${name}: a step while another is waiting; wrap requests in flight together in one step`)
            )
        }
        close = undefined
        // The turn ends here, so nothing asked for after this step joins it
        closing()
        return new Promise<T>((resolve, reject) => {
            Promise.resolve(answer).then(
                (value) => resume(() => resolve(value)),
                (caught: unknown) => resume(() => reject(caught))
            )
        })
    }

    const begin = () => {
        let result: unknown
        try {
            result = body(step)
        } catch (caught) {
            settle(caught, true)
            return
        }
        Promise.resolve(result).then(
            () => settle(undefined, false),
            (caught: unknown) => settle(caught, true)
        )
    }

    if (queue.within) {
        // Called from a turn before it awaited: the first part is part of that turn
        open(undefined, begin)
    } else {
        queue.open(name, (turn) => {
            if (!live()) {
                turn()
                end()
                return
            }
            open(turn, begin)
        })
    }

    return finished
}

/** `fn.bind` names the result `bound fn`: the report says what the code says. */
function stripBound(name: string): string {
    return name.replace(/^(bound )+/, '')
}

function runGuarded(
    me: IPresenter,
    fnName: string,
    fn: (...args: any[]) => any,
    args: any[],
    history?: HistoryUpdateOptions
) {
    try {
        const result = fn.call(me, ...args) as unknown

        // Asynchronous action: chained so the rejection is handled here and
        // the caller is not left holding a rejected promise with no handler
        if (isPromiseLike(result)) {
            return (result as Promise<unknown>)
                .catch((caught) => actionOnCatch(me, fnName, caught))
                .finally(() => actionOnFinally(me, history))
        }

        // Synchronous action
        actionOnFinally(me, history)
        return result
    } catch (caught) {
        actionOnCatch(me, fnName, caught)
        actionOnFinally(me, history)
        return undefined
    }
}

export function isPromiseLike(value: unknown): value is Promise<unknown> {
    const candidate = value as Promise<unknown> | undefined
    return !!candidate && typeof candidate.then === 'function' && typeof candidate.finally === 'function'
}

export function actionOnCatch(me: IPresenter, name: string, caught: unknown) {
    me.unexpected(`During execution of ${name} action`, caught)
}

export function actionOnFinally(me: IPresenter, history?: HistoryUpdateOptions) {
    const updateManager = me.updateManager
    if (updateManager.isAutoUpdateEnabled()) {
        me.updateIfNotDirty(me.scope)
        updateManager.emitBeforeScopeUpdate()
    }
    me.updateHistory(history)
}
