import { describe, expect, it } from 'vitest'

import { Place } from './Place.js'
import { HistoryManager, type HistoryUpdateOptions } from './HistoryManager.js'
import { Application } from './Application.js'
import { CubePresenter } from './CubePresenter.js'
import { Scope } from './Scope.js'
import { ActionQueue } from './ActionQueue.js'

/**
 * What reaches the presentation from outside runs one turn at a time: a view's
 * action, a move in the history, an answer handed over with `deliver`. A flip runs
 * inside the turn that asked for it, and what arrives meanwhile waits for it.
 */

class MemoryHistory extends HistoryManager {
    public current = ''

    public override get location() {
        return this.current
    }

    // how each publish was asked for: a gesture's (nothing), or a background one
    public readonly asked: string[] = []

    public override update(app: Application, place: Place, options?: HistoryUpdateOptions): void {
        this.current = app.newFlipIntent(place).toString()
        this.asked.push(this.isBackgroundUpdate(options) ? 'background' : options?.replace ? 'replace' : 'plain')
    }

    public navigate(location: string) {
        this.current = location
        this.notifyChanges()
    }
}

// root ─┬─ home
//       └─ slow   (waits for the gate on the way in)

const Places = { ROOT: Place.UNKNOWN, HOME: Place.UNKNOWN, SLOW: Place.UNKNOWN }

class QueueApp extends Application {
    public gate?: Promise<void>
    public readonly log: string[] = []

    constructor() {
        super(Places.ROOT, new MemoryHistory())
        this.setPlaces(Places)
    }

    get history() {
        return this.historyManager as MemoryHistory
    }

    presenterAt<P>(place: Place) {
        return this.getPresenter(place) as P
    }
}

class RootPresenter extends CubePresenter<QueueApp, Scope> {
    public readonly note = this.action((what: string) => {
        this.app.log.push(what)
    })

    constructor(app: QueueApp) {
        super(app, new Scope())
    }
}

class HomePresenter extends CubePresenter<QueueApp, Scope> {
    // the redraws at the end of each turn of this presenter
    public redraws = 0

    public override updateIfNotDirty(scope: Scope) {
        this.redraws++
        super.updateIfNotDirty(scope)
    }

    public readonly note = this.action((what: string) => {
        this.app.log.push(what)
        return what
    })

    public readonly noteTwice = this.action((what: string) => {
        // Before this turn awaits anything: the call runs within it.
        this.note(`${what} (inner)`)
        this.app.log.push(what)
    })

    public readonly goSlow = this.action(async () => {
        await this.flip(Places.SLOW)
        this.app.log.push('arrived at slow')
    })

    constructor(app: QueueApp) {
        super(app, new Scope())
    }
}

class SlowPresenter extends CubePresenter<QueueApp, Scope> {
    constructor(app: QueueApp) {
        super(app, new Scope())
    }

    public override async applyParameters(): Promise<boolean> {
        this.app.log.push('slow: in')
        await this.app.gate
        this.app.log.push('slow: done')
        return true
    }
}

{
    Places.ROOT = Place.create('root', RootPresenter)
    Places.HOME = Place.create('home', HomePresenter, Places.ROOT)
    Places.SLOW = Place.create('slow', SlowPresenter, Places.ROOT)
}

function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((r) => (resolve = r))
    return { promise, resolve }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

async function atHome() {
    const app = new QueueApp()
    await app.flip(Places.HOME)
    return { app, home: app.presenterAt<HomePresenter>(Places.HOME) }
}

describe('the action queue', () => {
    it('runs an action at once, and synchronously, when nothing is running', async () => {
        const { app, home } = await atHome()

        const result = home.note('now')

        expect(result).toBe('now')
        expect(app.log).toEqual(['now'])
    })

    it('runs an action called from inside a turn, before it awaits, within that turn', async () => {
        const { app, home } = await atHome()

        // Typed as the synchronous function it wraps; it returns a promise when it waits
        await Promise.resolve(home.noteTwice('outer'))

        expect(app.log).toEqual(['outer (inner)', 'outer'])
    })

    it('makes an action that arrives during a flip wait for it to land', async () => {
        const { app, home } = await atHome()
        const gate = deferred()
        app.gate = gate.promise

        // The root stays on every path, so its action survives the flip
        const root = app.presenterAt<RootPresenter>(Places.ROOT)
        const going = home.goSlow()
        await tick()
        const clicked = root.note('clicked meanwhile')
        await tick()
        expect(app.log).toEqual(['slow: in'])

        gate.resolve()
        await going
        await Promise.resolve(clicked)

        expect(app.log).toEqual(['slow: in', 'slow: done', 'arrived at slow', 'clicked meanwhile'])
    })

    it('drops an action whose presenter the flip released before its turn', async () => {
        const { app, home } = await atHome()
        const gate = deferred()
        app.gate = gate.promise

        // home is not on the path to slow, so the flip releases it
        const going = home.goSlow()
        await tick()
        const late = home.note('for a screen that is gone')
        gate.resolve()
        await going

        expect(await Promise.resolve(late)).toBeUndefined()
        expect(home.isReleased).toBe(true)
        expect(app.log).not.toContain('for a screen that is gone')
    })

    it('makes a flip asked for from outside any action a turn too', async () => {
        const { app, home } = await atHome()
        const gate = deferred()
        app.gate = gate.promise

        const flipping = app.flip(Places.SLOW)
        await tick()
        const clicked = home.note('clicked meanwhile')
        await tick()
        expect(app.log).toEqual(['slow: in'])

        gate.resolve()
        await flipping
        await Promise.resolve(clicked)

        // Released by the flip it waited for
        expect(app.log).toEqual(['slow: in', 'slow: done'])
    })

    it('follows a move in the history after the action that is running', async () => {
        const { app, home } = await atHome()
        const gate = deferred()
        app.gate = gate.promise

        const going = home.goSlow()
        await tick()
        app.history.navigate('home')
        gate.resolve()
        await going
        await tick()
        await tick()

        expect(app.lastPlace).toBe(Places.HOME)
    })
})

/** An answer that arrives when the test says so. */
function answerOf<T>() {
    let resolve!: (value: T) => void
    let reject!: (caught: unknown) => void
    const promise = new Promise<T>((ok, ko) => ((resolve = ok), (reject = ko)))
    return { promise, resolve, reject }
}

describe('deliver', () => {
    it('applies an answer that arrives during a flip once the flip has landed', async () => {
        const { app } = await atHome()
        const root = app.presenterAt<RootPresenter>(Places.ROOT)
        const gate = deferred()
        app.gate = gate.promise
        const answer = deferred()

        const delivered = root.deliver(answer.promise, () => app.log.push('answer applied'))
        const flipping = app.flip(Places.SLOW)
        await tick()
        answer.resolve()
        await tick()
        expect(app.log).toEqual(['slow: in'])

        gate.resolve()
        await flipping
        await delivered

        expect(app.log).toEqual(['slow: in', 'slow: done', 'answer applied'])
    })

    it('drops an answer for a presenter released before it arrived', async () => {
        const { app, home } = await atHome()
        const answer = deferred()

        const delivered = home.deliver(answer.promise, () => app.log.push('answer applied'))
        await app.flip(Places.SLOW)
        answer.resolve()
        await delivered

        expect(app.log).not.toContain('answer applied')
    })

    it('hands a rejection to fail, or to unexpected when there is none', async () => {
        const { app, home } = await atHome()
        const reported: string[] = []
        app.unexpected = (message: string) => reported.push(message)

        await home.deliver(
            Promise.reject(new Error('down')),
            () => undefined,
            (caught) => app.log.push(String(caught))
        )
        await home.deliver(Promise.reject(new Error('down again')), () => undefined)

        expect(app.log).toEqual(['Error: down'])
        expect(reported).toEqual(['During execution of HomePresenter.deliver action'])
    })

    it('runs a function that makes its requests one after another, outside the turns, and applies what it returns', async () => {
        const { app, home } = await atHome()
        const months = answerOf<string[]>()
        const summaries: string[] = []

        const delivered = home.deliver(
            async () => {
                const got = await months.promise
                // the next request depends on the last answer, read from a local
                const month = got.includes('03') ? '03' : 'ALL'
                summaries.push(month)
                return { got, month, summary: await Promise.resolve(`summary of ${month}`) }
            },
            ({ got, month, summary }) => app.log.push(`${got.join(',')} ${month} ${summary}`)
        )
        await tick()
        // nothing holds the turn while the function waits: an action runs at once
        expect(ActionQueue.singleton().busy).toBe(false)
        home.note('a gesture meanwhile')

        months.resolve(['01', '03'])
        await delivered

        expect(summaries).toEqual(['03'])
        expect(app.log).toEqual(['a gesture meanwhile', '01,03 03 summary of 03'])
        expect(home.redraws).toBeGreaterThan(0)
    })

    it('hands a function that throws before its first await to fail', async () => {
        const { app, home } = await atHome()

        await home.deliver(
            () => {
                throw new Error('no service')
            },
            () => app.log.push('applied'),
            (caught) => app.log.push(String(caught))
        )

        expect(app.log).toEqual(['Error: no service'])
    })

    it('applies, under a key, only the last one asked for, and drops the failure of an older one', async () => {
        const { app, home } = await atHome()
        const reported: string[] = []
        app.unexpected = (message: string) => reported.push(message)
        const first = answerOf<string>()
        const second = answerOf<string>()
        const third = answerOf<string>()

        const one = home.deliver('page', first.promise, (value) => app.log.push(`page ${value}`))
        const two = home.deliver(
            'page',
            () => second.promise,
            (value) => app.log.push(`page ${value}`)
        )
        // another key, and no key, are not affected
        const other = home.deliver('side', third.promise, (value) => app.log.push(`side ${value}`))
        const free = home.deliver(Promise.resolve('free'), (value) => app.log.push(value))

        second.resolve('2')
        first.reject(new Error('late failure'))
        third.resolve('3')
        await Promise.all([one, two, other, free])

        expect(app.log).toEqual(['free', 'page 2', 'side 3'])
        expect(reported).toEqual([])

        // once applied, the key is free again
        await home.deliver('page', Promise.resolve('4'), (value) => app.log.push(`page ${value}`))
        expect(app.log.at(-1)).toBe('page 4')
    })

    it('drops, with dropDelivery, the answer and the failure in flight under a key, with no turn and no publish', async () => {
        const { app, home } = await atHome()
        const reported: string[] = []
        app.unexpected = (message: string) => reported.push(message)
        const page = answerOf<string>()
        const failing = answerOf<string>()
        const side = answerOf<string>()
        const asked = app.history.asked
        asked.length = 0
        const redraws = home.redraws

        const one = home.deliver('page', page.promise, (value) => app.log.push(`page ${value}`))
        const two = home.deliver(
            'search',
            failing.promise,
            () => app.log.push('search applied'),
            () => app.log.push('search failed')
        )
        const other = home.deliver('side', side.promise, (value) => app.log.push(`side ${value}`))

        home.dropDelivery('page')
        home.dropDelivery('search')
        // nothing in flight under the key: nothing to drop
        home.dropDelivery('none')
        expect(ActionQueue.singleton().busy).toBe(false)
        expect(asked).toEqual([])

        page.resolve('1')
        failing.reject(new Error('late failure'))
        side.resolve('2')
        await Promise.all([one, two, other])

        // only the one not dropped took a turn: one publish, one redraw
        expect(app.log).toEqual(['side 2'])
        expect(reported).toEqual([])
        expect(asked).toEqual(['background'])
        expect(home.redraws).toBe(redraws + 1)

        // a deliver asked for under the key afterwards runs as usual
        await home.deliver('page', Promise.resolve('3'), (value) => app.log.push(`page ${value}`))
        expect(app.log.at(-1)).toBe('page 3')
    })

    it('lets dropDelivery be called from inside an action, dropping only what was in flight', async () => {
        const { app, home } = await atHome()
        const page = answerOf<string>()

        const one = home.deliver('page', page.promise, (value) => app.log.push(`page ${value}`))
        const clear = home.action(() => {
            home.dropDelivery('page')
            app.log.push('cleared')
        })
        clear()
        page.resolve('1')
        await one

        expect(app.log).toEqual(['cleared'])
    })
})

describe('loadInSteps', () => {
    it("runs up to its first step in the caller's turn, and lets go of the turn while it waits", async () => {
        const { app, home } = await atHome()
        const months = answerOf<string[]>()
        let loading!: Promise<void>

        const ask = home.action(() => {
            loading = home.loadInSteps(async (step) => {
                app.log.push('asked for the months')
                const got = await step(months.promise)
                app.log.push(`months: ${got.join(',')}`)
            })
            app.log.push('the caller goes on')
        })
        ask()

        // the first part ran within the caller's turn, before the caller went on
        expect(app.log).toEqual(['asked for the months', 'the caller goes on'])
        await tick()
        // nothing holds the turn while the answer is on its way: an action runs at once
        expect(ActionQueue.singleton().busy).toBe(false)
        expect(home.note('clicked while waiting')).toBe('clicked while waiting')

        months.resolve(['jan', 'feb'])
        await loading
        expect(app.log).toEqual([
            'asked for the months',
            'the caller goes on',
            'clicked while waiting',
            'months: jan,feb'
        ])
    })

    it('runs each part after a step in a turn of its own, redrawn at its end', async () => {
        const { home } = await atHome()
        const months = answerOf<string[]>()
        const summary = answerOf<string>()
        const scope = { months: [] as string[], month: 'mar', summary: '' }
        const asked: string[] = []

        const loading = home.loadInSteps('page', async (step) => {
            scope.months = await step(months.promise)
            // what the next request asks depends on what the last part wrote
            if (!scope.months.includes(scope.month)) scope.month = 'ALL'
            asked.push(scope.month)
            scope.summary = await step(summary.promise)
        })
        await tick()
        const before = home.redraws

        months.resolve(['jan', 'feb'])
        await tick()
        expect(asked).toEqual(['ALL'])
        expect(home.redraws).toBe(before + 1)
        expect(ActionQueue.singleton().busy).toBe(false)

        summary.resolve('the summary of ALL')
        await loading
        expect(scope.summary).toBe('the summary of ALL')
        expect(home.redraws).toBe(before + 2)
    })

    it('applies an answer that arrives during a flip once the flip has landed', async () => {
        const { app } = await atHome()
        const root = app.presenterAt<RootPresenter>(Places.ROOT)
        const gate = deferred()
        app.gate = gate.promise
        const answer = answerOf<string>()

        const loading = root.loadInSteps(async (step) => app.log.push(await step(answer.promise)))
        const flipping = app.flip(Places.SLOW)
        await tick()
        answer.resolve('answer applied')
        await tick()
        expect(app.log).toEqual(['slow: in'])

        gate.resolve()
        await flipping
        await loading
        expect(app.log).toEqual(['slow: in', 'slow: done', 'answer applied'])
    })

    it('makes an action that arrives during a part wait for that part to end', async () => {
        const { app, home } = await atHome()
        const answer = answerOf<string>()
        const inside = deferred()

        const loading = home.loadInSteps(async (step) => {
            app.log.push(await step(answer.promise))
            // an await that is not a step keeps the turn, as in an action
            await inside.promise
            app.log.push('the part ends')
        })
        answer.resolve('the part begins')
        await tick()
        const clicked = home.note('clicked meanwhile')
        await tick()
        expect(app.log).toEqual(['the part begins'])

        inside.resolve()
        await loading
        await Promise.resolve(clicked)
        expect(app.log).toEqual(['the part begins', 'the part ends', 'clicked meanwhile'])
    })

    it('stops at its next step once its presenter is released, running nothing more', async () => {
        const { app, home } = await atHome()
        const answer = answerOf<string>()

        const loading = home.loadInSteps(async (step) => {
            app.log.push(await step(answer.promise))
            app.log.push('the rest')
        })
        await app.flip(Places.SLOW)
        answer.resolve('for a screen that is gone')
        await loading

        expect(home.isReleased).toBe(true)
        expect(app.log).toEqual(['slow: in', 'slow: done'])
    })

    it('never settles the step it stopped at, so a finally in its body does not run', async () => {
        const { app, home } = await atHome()
        const answer = answerOf<string>()

        const loading = home.loadInSteps(async (step) => {
            try {
                app.log.push(await step(answer.promise))
            } finally {
                app.log.push('finally')
            }
        })
        await app.flip(Places.SLOW)
        answer.resolve('for a screen that is gone')
        await loading
        await new Promise((resolve) => setTimeout(resolve, 0))

        // the load settled; its body is left waiting on the step for good
        expect(app.log).toEqual(['slow: in', 'slow: done'])
    })

    it('lets the last load under a key win: an older one stops at its next step', async () => {
        const { app, home } = await atHome()
        const old = answerOf<string>()
        const fresh = answerOf<string>()
        const other = answerOf<string>()
        const scope = { summary: '', other: '' }

        const first = home.loadInSteps('page', async (step) => (scope.summary = await step(old.promise)))
        const second = home.loadInSteps('page', async (step) => (scope.summary = await step(fresh.promise)))
        const elsewhere = home.loadInSteps('other', async (step) => (scope.other = await step(other.promise)))

        fresh.resolve('new')
        await second
        // the old answer arrives last, and writes nothing
        old.resolve('old')
        await first
        other.resolve('a key of its own')
        await elsewhere

        expect(scope).toEqual({ summary: 'new', other: 'a key of its own' })
        expect(app.log).toEqual([])
    })

    it('leaves no turn open when the body ends without awaiting a step', async () => {
        const { home } = await atHome()
        const late = answerOf<string>()

        await home.loadInSteps((step) => {
            void step(late.promise)
        })
        late.resolve('nobody waits for this')
        await tick()

        expect(ActionQueue.singleton().busy).toBe(false)
        expect(home.note('still answers')).toBe('still answers')
    })

    it('lets loads without a key all run', async () => {
        const { home } = await atHome()
        const got: string[] = []

        await Promise.all([
            home.loadInSteps(async (step) => got.push(await step(Promise.resolve('one')))),
            home.loadInSteps(async (step) => got.push(await step(Promise.resolve('two'))))
        ])

        expect(got.sort()).toEqual(['one', 'two'])
    })

    it("reports an error in any part as an action's, and hands a failed answer to the body", async () => {
        const { app, home } = await atHome()
        const reported: string[] = []
        app.unexpected = (message: string, error: unknown) => reported.push(`${message}: ${String(error)}`)

        await home.loadInSteps('page', async (step) => {
            try {
                await step(Promise.reject(new Error('down')))
            } catch (caught) {
                app.log.push(`handled ${String(caught)}`)
            }
            await step(Promise.resolve(1))
            throw new Error('broken after a step')
        })
        await home.loadInSteps(() => {
            throw new Error('broken at once')
        })

        expect(app.log).toEqual(['handled Error: down'])
        expect(reported).toEqual([
            'During execution of HomePresenter.loadInSteps(page) action: Error: broken after a step',
            'During execution of HomePresenter.loadInSteps action: Error: broken at once'
        ])
    })

    it('refuses a second step while one is waiting', async () => {
        const { app, home } = await atHome()
        const reported: string[] = []
        app.unexpected = (message: string, error: unknown) => reported.push(String(error))

        await home.loadInSteps(async (step) => {
            await Promise.all([step(Promise.resolve(1)), step(Promise.resolve(2))])
        })
        await tick()

        // the first step's answer arrived after the body had ended: no turn is left open
        expect(ActionQueue.singleton().busy).toBe(false)
        expect(home.note('still answers')).toBe('still answers')
        expect(reported).toEqual([
            'Error: HomePresenter.loadInSteps: a step while another is waiting; wrap requests in flight together in one step'
        ])
    })
})

describe('the address of a turn no gesture started', () => {
    it('is published as a background update by a deliver and by the parts of a load after a step', async () => {
        const { app, home } = await atHome()
        const asked = app.history.asked
        asked.length = 0

        home.note('a gesture')
        expect(asked).toEqual(['plain'])

        await home.deliver(Promise.resolve(1), () => app.log.push('applied'))
        expect(asked).toEqual(['plain', 'background'])

        await home.deliver(
            Promise.reject(new Error('down')),
            () => undefined,
            () => undefined
        )
        expect(asked).toEqual(['plain', 'background', 'background'])

        asked.length = 0
        let loading!: Promise<void>
        const open = home.action(() => {
            loading = home.loadInSteps(async (step) => {
                await step(Promise.resolve('years'))
                await step(Promise.resolve('summary'))
            })
        })
        open()
        await loading
        // the caller's turn is a gesture's; each part after a step is not
        expect(asked).toEqual(['plain', 'background', 'background'])
    })
})
