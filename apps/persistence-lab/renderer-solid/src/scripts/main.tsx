// First, and deliberately: it decides how every scope reports its changes, and it has to run before one exists.
import './instrumentation'

import { render } from '@solidjs/web'
import { onSettled } from 'solid-js'
import { PageHistoryManager } from 'wdc-cube'
import { bindScope } from 'wdc-cube-solid'
import { LabService, registerServices } from 'wdc-persistence-lab-presentation'
import { RootPresenter } from 'wdc-persistence-lab-presentation/root'

import { HttpPort } from './http-port'
import { RootView } from './modules'
import { registerAllViews } from './modules/ViewCatalog'

import './styles/index.scss'

/**
 * In development every flip is first rehearsed — run to its commit, failed there and rolled back — and whatever the
 * way back did not restore is reported in the console. A production build leaves the probe out.
 */
type Probe = typeof import('wdc-cube-test').UndoProbe
let undoProbe: Probe | undefined

function App() {
    const presenter = new RootPresenter(new PageHistoryManager(true))
    const probe = undoProbe
    if (probe) {
        probe.install(presenter, {
            onReport: (report) => console.warn(probe.format(report)),
            // Request tokens only count up: a failed flip leaves them as they are, by rule.
            ignore: ['ChapterPresenter.pending', 'OverviewPresenter.pending']
        })
    }
    onSettled(() => presenter.initialize())

    // The root has no slot above it, so it is bound here, once.
    const scope = bindScope(presenter.scope)
    return <RootView scope={scope} />
}

async function boot() {
    if (import.meta.env.VITE_LAB_BACKEND === 'http') {
        // The Docker mode: the dev server runs the back end, over PostgreSQL and Elasticsearch.
        LabService.INSTANCE.connect(new HttpPort('lab'))
    } else {
        // The back end — PGlite, Orama, the repositories, the scenarios — runs in a worker of its own.
        LabService.INSTANCE.connect(new Worker(new URL('./lab.worker.ts', import.meta.url), { type: 'module' }))
    }

    registerServices()
    registerAllViews()

    if (import.meta.env.DEV) {
        undoProbe = (await import('wdc-cube-test')).UndoProbe
    }

    const root = document.getElementById('root')
    if (root) {
        render(() => <App />, root)
    }
}

boot().catch((caught) => {
    document.body.textContent = `The lab could not start: ${String(caught)}`
})
