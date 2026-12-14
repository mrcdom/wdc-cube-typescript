/**
 * Cross-cutting entry points. Everything tied to one module lives behind its own subpath —
 * `wdc-persistence-lab-presentation/chapter`, and so on.
 */

export { registerServices, LabService, type LabPort, type RunAnswer } from './services'
export { CHAPTERS, LIBRARIES, chapterById, type ChapterSpec, type InputSpec, type ScenarioSpec } from './catalog'
export { AlertScope, RootScope, NavItemScope } from './modules/root.scope'
export { RootPresenter } from './modules/root.presenter'
export { RootKeys } from './modules/root.key'
