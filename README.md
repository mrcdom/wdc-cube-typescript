# wdc-cube

**Cube** is a front-end architecture that keeps application logic out of the view
layer. Screens are described by three collaborating pieces:

| Piece         | Role                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Place**     | A node in the navigation tree. Places form a hierarchy, and a URL is a path through it.                                |
| **Presenter** | Owns the logic of a place: loads data, reacts to user actions, decides what to navigate to. Knows nothing about React. |
| **Scope**     | The observable state a presenter publishes for a view to render. Mutating an observed field schedules an update.       |

Navigation happens through a **FlipIntent** — a serializable description of "go
to this place with these parameters" that maps one-to-one to the browser URL. A
presenter never touches the router: it fills an intent and flips to it, and the
URL follows.

Because presenters and scopes are plain TypeScript, they can be unit-tested
without a DOM, and the React binding is a thin layer that renders a scope and
forwards user events back to it.

This repository holds the framework and two applications that exercise it: a
tutorial drawn four times over by four view technologies, and a showcase — an
issue tracker with a backend, latency and screens the size of real ones, which
is [live here](https://mrcdom.github.io/wdc-cube-typescript/).

It also holds the **persistence libraries**, a port of the Java WDC framework's
persistence: criteria with a JSON wire format, projections that say what to read
or write, and repositories that answer each projection with one SQL statement on
PostgreSQL, on a server or in the browser. The
[persistence lab](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/) is their hands-on tour: every
page runs a real query on PostgreSQL and on a search index inside your browser tab,
and shows the SQL and the requests they received; `pnpm start:lab:docker` runs the
same pages on PostgreSQL and Elasticsearch. See its [README](apps/persistence-lab/README.md). [The persistence
architecture](docs/persistence-architecture.md) explains how the pieces fit, and
[the usage guide](docs/persistence-guide.md) builds an application step by step, then goes on
[on SQL](docs/persistence-guide-sql.md) and [on a search index](docs/persistence-guide-search.md).

## Packages

| Path                                                                         | Package                     | What it is                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [libs/cube](libs/cube)                                                       | `wdc-cube`                  | The framework core: `Place`, `Presenter`, `CubePresenter`, `ApplicationPresenter`, `Scope`, `FlipIntent`, `CubeKeys`, `PageHistoryManager`, plus utilities. No view technology in it. See its [README](libs/cube/README.md).                                   |
| [libs/cube-react](libs/cube-react)                                           | `wdc-cube-react`            | React bindings: `ViewFactory`/`ViewSlot` to resolve a scope to its view, `classToFComponent` and `bindUpdate` to connect a scope to a component. See its [README](libs/cube-react/README.md).                                                                  |
| [libs/cube-angular](libs/cube-angular)                                       | `wdc-cube-angular`          | Angular bindings: `bindScope` to answer `scope.forceUpdate()`, `ViewFactory` and the `*cubeViewSlot` directive to resolve a scope to a component.                                                                                                              |
| [libs/cube-webc](libs/cube-webc)                                             | `wdc-cube-webc`             | Custom-element bindings: `CubeElement` is the view and the element at once, `Dom` declares a tree by nesting, `ViewFactory` maps a scope to a tag. No framework underneath. See its [README](libs/cube-webc/README.md).                                        |
| [libs/cube-solid](libs/cube-solid)                                           | `wdc-cube-solid`            | SolidJS bindings: an instrumentation that gives every observed field a signal of its own, plus `ViewFactory`/`ViewSlot`. See its [README](libs/cube-solid/README.md).                                                                                          |
| [libs/cube-test](libs/cube-test)                                             | `wdc-cube-test`             | Test helpers for driving a presentation layer with no view attached. See its [README](libs/cube-test/README.md).                                                                                                                                               |
| [apps/cube-tutorial/presentation](apps/cube-tutorial/presentation)           | `…-tutorial-presentation`   | The example, minus anything that draws: places, keys, presenters, scopes and services. Depends on `wdc-cube` only, so a renderer in any technology can drive it. See its [README](apps/cube-tutorial/presentation/README.md).                                  |
| [apps/cube-tutorial/presentation-test](apps/cube-tutorial/presentation-test) | `…-presentation-test`       | That presentation layer exercised with nothing drawing it, beside the three projects that render it. See its [README](apps/cube-tutorial/presentation-test/README.md).                                                                                         |
| [apps/cube-tutorial/renderer-react](apps/cube-tutorial/renderer-react)       | `…-renderer-react`          | The same presentation drawn by React and MUI, and a runnable app. See its [README](apps/cube-tutorial/renderer-react/README.md).                                                                                                                               |
| [apps/cube-tutorial/renderer-angular](apps/cube-tutorial/renderer-angular)   | `…-renderer-angular`        | The same presentation drawn by Angular and Angular Material, so the two differ only in the binding. See its [README](apps/cube-tutorial/renderer-angular/README.md).                                                                                           |
| [apps/cube-tutorial/renderer-webc](apps/cube-tutorial/renderer-webc)         | `…-renderer-webc`           | The same presentation drawn by custom elements and Spectrum Web Components — no framework underneath. See its [README](apps/cube-tutorial/renderer-webc/README.md).                                                                                            |
| [apps/cube-tutorial/renderer-solid](apps/cube-tutorial/renderer-solid)       | `…-renderer-solid`          | The same presentation drawn by SolidJS: the component runs once and a signal per field wakes one expression. See its [README](apps/cube-tutorial/renderer-solid/README.md).                                                                                    |
| [apps/cube-showcase/api](apps/cube-showcase/api)                             | `…-showcase-api`            | The showcase's backend: the data it runs on and the endpoints that answer for it, served by a worker rather than a server.                                                                                                                                     |
| [apps/cube-showcase/presentation](apps/cube-showcase/presentation)           | `…-showcase-presentation`   | The showcase, minus anything that draws. Every filter, page and open dialog is a place, so the address bar carries them.                                                                                                                                       |
| [apps/cube-showcase/renderer-solid](apps/cube-showcase/renderer-solid)       | `…-showcase-renderer-solid` | The showcase drawn by SolidJS, with Kobalte, TanStack Table and pragmatic-drag-and-drop. See the example's [README](apps/cube-showcase/README.md).                                                                                                             |
| [libs/persistence-domain](libs/persistence-domain)                           | `wdc-persistence-domain`    | The persistence contracts: criteria and their JSON wire format, projections, repositories, pages, the row cap. See its [README](libs/persistence-domain/README.md).                                                                                            |
| [libs/persistence-sql](libs/persistence-sql)                                 | `wdc-persistence-sql`       | The repositories on PostgreSQL: one statement per projection, each bean as JSON, plus a small typed SQL model. See its [README](libs/persistence-sql/README.md).                                                                                               |
| [libs/persistence-node](libs/persistence-node)                               | `wdc-persistence-node`      | Transactions on Node, over a pool of connections, with an adapter for `pg`. See its [README](libs/persistence-node/README.md).                                                                                                                                 |
| [libs/persistence-pglite](libs/persistence-pglite)                           | `wdc-persistence-pglite`    | Transactions over PGlite, so the SQL repositories run in a browser. See its [README](libs/persistence-pglite/README.md).                                                                                                                                       |
| [libs/persistence-elastic](libs/persistence-elastic)                         | `wdc-persistence-elastic`   | The repositories on Elasticsearch 9: the same criteria and projections as one search, read as beans. See its [README](libs/persistence-elastic/README.md).                                                                                                     |
| [libs/persistence-orama](libs/persistence-orama)                             | `wdc-persistence-orama`     | The Elasticsearch repositories answered by Orama, in the browser, with what Orama cannot do refused by name. See its [README](libs/persistence-orama/README.md).                                                                                               |
| [libs/persistence-conformance](libs/persistence-conformance)                 | (private)                   | The conformance suites every persistence backend passes, over a store example. See its [README](libs/persistence-conformance/README.md).                                                                                                                       |
| [apps/persistence-lab](apps/persistence-lab)                                 | `…-lab-*`                   | The persistence libraries' hands-on tour, [live here](https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/): every page runs a real query in the browser and shows the SQL and the search requests. See its [README](apps/persistence-lab/README.md). |

The example packages are prefixed `wdc-cube-tutorial-`, `wdc-cube-showcase-` and
`wdc-persistence-lab-`, elided as `…` above. The twelve libraries are published; the
conformance suites (`wdc-persistence-conformance`, used by the tests only) and the example projects are private.

## Requirements

- **Node** 22.22.2+ or 24.15+ to work in this repository: the test suites run on
  jsdom 31, which asks for it. The published packages still run on Node 20.19+.
- **pnpm** — the version is pinned in `packageManager`, so `corepack enable pnpm`
  is enough; no global install needed.

## Getting started

```bash
corepack enable pnpm  # once per machine
pnpm install
pnpm compile          # builds the libraries and the presentation layer
pnpm start            # runs the React tutorial at http://localhost:3000
pnpm start:angular    # runs the Angular tutorial at http://localhost:3001
pnpm start:webc       # runs the custom-element tutorial at http://localhost:3002
pnpm start:solid      # runs the SolidJS tutorial at http://localhost:3003
pnpm start:showcase   # runs the showcase at http://localhost:3004
pnpm start:lab        # runs the persistence lab at http://localhost:3005
pnpm start:lab:docker # the same, on PostgreSQL and Elasticsearch in Docker
```

The showcase is also published at <https://mrcdom.github.io/wdc-cube-typescript/>, and the
persistence lab at <https://mrcdom.github.io/wdc-cube-typescript/persistence-lab/>. Both are
possible because they are static all the way down: they route on the hash, so no server
rewrites are needed, the showcase's API is a service worker and the lab's database runs in a
Web Worker, so there is no server at all.

## Commands

Run from the workspace root:

```bash
pnpm compile        # tsc -b: builds libs/* into their lib/ folders
pnpm build          # compile + each workspace's own build
pnpm test           # vitest across every package that has tests
pnpm lint           # oxlint, type-aware (tsgolint), whole workspace
pnpm format         # prettier --write
pnpm format:check   # prettier --check
pnpm start          # dev server for the React tutorial (port 3000)
pnpm start:angular  # dev server for the Angular tutorial (port 3001)
pnpm start:webc     # dev server for the custom-element tutorial (port 3002)
pnpm start:solid    # dev server for the SolidJS tutorial (port 3003)
pnpm start:showcase # dev server for the showcase (port 3004)
pnpm clean          # removes lib/, dist/, build/, coverage/, *.tsbuildinfo
```

## Repository layout

```
libs/cube/src/
    index.ts                        public API
    impl/                           implementation
    impl/utils/                     Logger, SingletonServices, query-string, reflection
libs/cube-react/src/                React bindings
libs/cube-angular/src/              Angular bindings
libs/cube-webc/src/                 custom-element bindings
libs/cube-solid/src/                SolidJS bindings
libs/cube-test/src/                 test helpers, for a presentation layer with no view
libs/persistence-domain/src/        persistence contracts: criteria, projections, repositories
libs/persistence-sql/src/           the repositories on PostgreSQL, and a typed SQL model
libs/persistence-node/src/          transactions on Node
libs/persistence-pglite/src/        transactions over PGlite, in the browser
libs/persistence-elastic/src/       the repositories on Elasticsearch
libs/persistence-orama/src/         the Elasticsearch repositories over Orama, in the browser
libs/persistence-conformance/src/   the conformance suites of the persistence backends
apps/cube-tutorial/                 one example, one folder per project
    presentation/                   places, keys, presenters, scopes, services
    presentation-test/              the same presentation, drawn by nothing
    renderer-react/                 the same presentation, drawn by React
    renderer-angular/               the same presentation, drawn by Angular
    renderer-webc/                  the same presentation, drawn by the platform alone
    renderer-solid/                 the same presentation, drawn by SolidJS
apps/cube-showcase/                 the other example: an issue tracker
    api/                            its backend, answered by a worker
    presentation/                   places, keys, presenters, scopes, services
    renderer-solid/                 drawn by SolidJS
apps/persistence-lab/               the persistence libraries' hands-on tour
    model/                          beans, criteria and contracts shared by page and back end
    backend/                        schema, seed, index, repositories and scenarios, run in a worker
    server/                         the same back end on Node, for the Docker mode
    presentation/                   the catalog of chapters, places, presenters, scopes
    renderer-solid/                 drawn by SolidJS, and the worker
skills/cube-architecture/           how to write Cube code, as a Claude Code skill
.oxlintrc.json                      one lint config for the whole workspace
.prettierrc.json                    one formatting config for the whole workspace
tsconfig.json                       shared compiler options
tsconfig.build.json                 project references used by `pnpm compile`
```

The libraries compile to `lib/` and declare `exports`, `files` and
`sideEffects`, so they are publishable as-is. Build output is not tracked in git.

The workspace builds with TypeScript 7, except for the two Angular packages
(`libs/cube-angular` and `apps/cube-tutorial/renderer-angular`). The Angular
compiler only accepts TypeScript 6.0, so those two pin `typescript` 6.0.3 in
their own `package.json`. pnpm resolves each package's own version, and
`libs/cube-angular` is built by `ng-packagr` rather than by the root `tsc -b`.
Once Angular supports TypeScript 7, remove the two pins.

The example is split so that the framework's own separation is visible in the
file tree, and the names sort by layer. `presentation/` holds the places,
presenters and scopes and imports no view technology at all; `presentation-test/`
drives it with nothing attached; the four `renderer-*/` projects hold only views
and a bootstrap, with no `view/` level inside them since each package is entirely
the view layer.

Adding the second renderer, the third and the fourth needed no change to the
presentation layer — which is the claim the example exists to demonstrate. It
compiles to `lib/` like the libraries do, and exposes one subpath per module —
`wdc-cube-tutorial-presentation/todo-mvc` and the rest — so a module's names
only have to be unique within it.

That second example is `cube-showcase/`, which is why the tutorial's projects are
gathered in a folder of their own rather than named by prefix. It splits the same
way with one addition: `api/` is a package because answering HTTP is not a
rendering concern, and a second renderer of the showcase should be able to have a
backend without importing the SolidJS project.

The two examples make different arguments. The tutorial shows one presentation
layer driven by four view technologies — the boundary is technology-neutral. The
showcase shows that same boundary carrying an application's weight: a backend
with latency, a dashboard, a drag-and-drop board, a third-party table told to
keep no state, and a filter, a page and an open dialog that are all places, so a
link carries them. See its [README](apps/cube-showcase/README.md).

## How the pieces fit

A short tour follows; [The Cube architecture](docs/architecture.md) covers the
same ground in depth — the navigation lifecycle, presenter reuse and release,
slots, the update pipeline and hints, and what a new view technology has to
provide.

A minimal picture of one navigation:

```
URL  ──parse──▶  FlipIntent  ──▶  Application walks the Place tree
                                     │
                                     ▼
                          Presenter.applyParameters(intent, …)
                                     │  loads data, mutates
                                     ▼
                                   Scope  ──ViewFactory──▶  React view
```

Going the other way, a user event calls an action on the scope, the presenter
handles it, and `publishParameters` writes the presenter's state back into the
URL.

**Actions.** Handlers that a presenter exposes on a scope should be wrapped with
a guard, which reports failures through `unexpected()`, triggers the scope
update and refreshes the URL. Build the guard where you attach the method to the
scope:

```ts
this.scope.onSave = this.action(this.onSave)
```

That form makes it visible at the binding site which handlers are guarded and
which are deliberately not. (The `@action()` decorator that did the same is gone in
2.0.0: see the migration in `libs/cube/README.md`.)

## What a consuming application needs

Two compiler settings, carrying different weight. Each package's README says the
same thing, because that is the page npm shows.

```jsonc
{
  "compilerOptions": {
    // Required: `@observe()` and `@Observable` are legacy decorators.
    "experimentalDecorators": true,
    // Recommended: a native class field shadows the accessor `@observe()`
    // installs, and undoing that costs a `delete` per scope built.
    "useDefineForClassFields": false
  }
}
```

A renderer needs neither. Scopes live in the presentation layer, compiled by
`tsc`, and a view holds no decorator — which is why the SolidJS example
configures no Babel decorator plugin.

## Trying a version that is not published

An application that tries a branch of the framework before it is on npm must end
up with one copy of `wdc-cube` and of its view library, not two. `link:` gives it
two: Node resolves the adapter's `react` or `solid-js`, and its `wdc-cube`, from
the framework's folder, where the workspace installed its own. Two Reacts break
hooks and give type errors by the hundred; two `wdc-cube`s keep two action
queues and fail `instanceof`. `tsconfig` paths and the bundler's `dedupe` patch
it one tool at a time. Two ways avoid it:

**Packed tarballs.** Pack what the application uses, on the branch to try, and
point the application at the tarballs, overriding every request for them —
the adapter's peer `wdc-cube` included:

```bash
# in the framework
pnpm compile
pnpm --filter wdc-cube --filter wdc-cube-solid --filter wdc-cube-test pack --pack-destination ../tarballs
```

```yaml
# the application's pnpm-workspace.yaml (npm: "overrides" in package.json)
overrides:
  wdc-cube: file:../tarballs/wdc-cube-1.8.0.tgz
  wdc-cube-solid: file:../tarballs/wdc-cube-solid-1.8.0.tgz
  wdc-cube-test: file:../tarballs/wdc-cube-test-1.8.0.tgz
```

A tarball carries no `node_modules`, so its peers come from the application.
It is also what the registry would hand out, `files` and all. pnpm keeps the
tarball its lockfile recorded, `--force` or not: after packing again under the
same version, pack into a new folder (`--pack-destination ../tarballs/2`) and
point the overrides there.

**Injected folders (pnpm).** `file:` to the package's folder, with
`dependenciesMeta.<package>.injected: true`, makes pnpm copy the folder into the
application's `node_modules` and resolve its peers there, instead of linking
it:

```jsonc
{
  "dependencies": {
    "wdc-cube": "file:../wdc-cube-typescript/libs/cube",
    "wdc-cube-solid": "file:../wdc-cube-typescript/libs/cube-solid"
  },
  "dependenciesMeta": {
    "wdc-cube": { "injected": true },
    "wdc-cube-solid": { "injected": true }
  }
}
```

The copy is taken when it is installed, and a later `pnpm install`, `--force`
or not, keeps it: compile the framework first, and after compiling it again
remove the application's `node_modules` and install again.

Both rely on the adapters declaring `react`, `react-dom`, `solid-js`,
`@angular/*` and `wdc-cube` as `peerDependencies`, never as dependencies: that
is what lets the application's own copy serve them, and it is kept so.

## A skill for coding agents

[skills/cube-architecture](skills/cube-architecture/SKILL.md) is a
[Claude Code skill](https://docs.claude.com/en/docs/claude-code/skills): the
rules for writing, reviewing and debugging Cube code, with templates for the
common kinds of presenter and a table that maps symptoms to causes. Most of its
rules exist because breaking them fails silently, so it is worth reading even
without an agent.

To use it in an application that depends on `wdc-cube`, copy the folder into
that project's `.claude/skills/` (or into `~/.claude/skills/` to have it
everywhere). It is maintained against a production application and copied here
by hand, so it can trail that version.

## Conventions

These are recommendations, not lint rules. Where the code already disagrees,
prefer the convention for new code rather than rewriting what is there.

**Prefer named exports for components.** React itself takes no side — its docs
say "do what works best for you", and note only that anonymous defaults like
`export default () => {}` hurt debugging. The reason to pick one here is
consistency: with a default export the name is invented at each import site, so
nothing stops the same component from being imported under two names, or a name
from drifting away from its file. A named export has to match, which is also
what makes rename, find-references and auto-import reliable. Both published
packages already export only named symbols.

Two cases legitimately need a default export: a Next.js route file, and
`React.lazy(() => import('./x'))` — and even that one takes a wrapper:

```ts
const X = lazy(() => import('./v-x').then((m) => ({ default: m.XView })))
```

**Write views as classes over `FCClass`.** `classToFComponent` memoises the
instance for the component's lifetime, so methods are stable references and
handlers need no `useCallback`. `FCClass<P>` already declares `scope`, typed
from the props, so views do not redeclare it.

**Guard actions at the binding site**, as shown above.

## License

MIT © WeDoCode Consultoria e Soluções Avançadas LTDA. See [LICENSE](LICENSE).
