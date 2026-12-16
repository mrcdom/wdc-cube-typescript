/**
 * Cross-cutting entry points. Everything tied to one module lives behind its own subpath —
 * `wdc-persistence-lab-presentation/chapter`, and so on.
 */

export { registerServices, LabService, type LabPort, type RunAnswer } from './services'
export {
    CHAPTERS,
    LIBRARIES,
    TRACKS,
    chapterById,
    chaptersOf,
    type ChapterSpec,
    type InputSpec,
    type ScenarioSpec,
    type TrackId,
    type TrackSpec
} from './catalog'
export { AlertScope, NavItemScope, NavTrackScope, RootScope } from './modules/root.scope'
export { RootPresenter } from './modules/root.presenter'
export { RootKeys } from './modules/root.key'
