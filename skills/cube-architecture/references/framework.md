# The framework, piece by piece

A summary of `wdc-cube/docs/architecture.md` and of the `libs/*` READMEs, with what matters
for writing code. When in doubt, the source is `libs/cube/src/impl` and `Cube.test.ts`.

## Contents

1. Packages
2. tsconfig
3. Navigation and lifecycle
4. Intent: parameters and attributes
5. Slots
6. Scopes and the update pipeline
7. Collections: `ObservableArray` and hints
8. Actions
9. Services
10. The address: `HistoryManager` and codec
11. View bindings
12. Tests

---

## 1. Packages

Published on the public JavaScript package registry and installed with the project's
package manager. Check which one in the `packageManager` field of `package.json` and in the
lockfile; `wdc-cube` itself uses **pnpm** (via `corepack`). Installing with another manager
ignores the lockfile and breaks the workspace.

| Package | What it has |
|---|---|
| `wdc-cube` | places, intents, presenters, scopes, actions, update, services, history. No view |
| `wdc-cube/codec` | address codec (AES-SIV + deflate). Optional peers `@noble/ciphers`, `fflate` |
| `wdc-cube-solid` | `ViewFactory`, `ViewSlot`, `bindScope`, `useSolidScopes` |
| `wdc-cube-react` | `ViewFactory`, `ViewSlot`, `FCClass`, `classToFComponent` |
| `wdc-cube-angular`, `wdc-cube-webc` | the same two duties, in Angular and custom elements |
| `wdc-cube-test` | `TestHistoryManager`, `settle`, `presenterOf`, `ScopeUpdateRecorder` |

The boundary with the view has only two duties: answer `scope.forceUpdate()` and resolve
scope → component. A second view technology is a second binding package, not a second
framework.

**A new optional peer splits `wdc-cube` into two copies.** pnpm resolves per set of
peers: if only the presentation declares `@noble/ciphers`, it points to one copy and the
renderer to another. Two `Scope`s, two decorator registries, and the bridge stops
recognizing the scopes - the application opens blank. Give both packages the same set of
peers and check with `readlink */node_modules/wdc-cube`.

## 2. tsconfig

In the PRESENTATION layer (where the scopes are):

```jsonc
"experimentalDecorators": true,      // required: @observe and @Observable are legacy decorators
"useDefineForClassFields": false      // recommended: without it each scope costs ~3x to build
```

The renderer needs neither: a view has no decorators. In a Solid renderer, configuring a
decorator plugin in Babel BREAKS it.

## 3. Navigation and lifecycle

- `flipToIntent(intent)` is the only way to navigate. `await new XxxKeys(app).flip()` is
  the usual form (keys with no intent start one from the state); `this.flip(place)` is the
  shortcut without parameters. The browser's Back arrives through the `HistoryManager` and
  takes the same path.
- `applyParameters(intent, initialization, last)`: called on each place of the path, from
  the root to the leaf. Returning `false` stops the walk.
- Commit: whoever is on the new path stays; the rest get `release()`, and with each one
  the `ChildPresenter`s it owns.
- Failure: the flip rejects to whoever asked, and the composition is EXACTLY what it was.
  The presenters the attempt created are released; every observed value it changed
  (`@observe`, `Scope.property`, `ObservableArray`) is put back from a journal. No
  `applyParameters` runs on the way back. Rule 18 of the skill says what this asks of a
  presenter.
- `this.afterCommit(effect)`: runs once the flip in progress commits, never if it fails, at
  once when none is running. For what a failure could not take back. It belongs to the
  presenter (or child) that asked: one the commit releases - a redirect took the trip
  elsewhere - takes its effects along unrun, so their requests are never sent.
- `@observe({ kept: true })`: a value a failed flip leaves as set (a notice for the user).
- `untracked(() => write)`: a write outside the journal (what the user types, mirrored by a
  view handler), which a failed flip in the meantime does not take back.
- Turns: a guarded action, a move in the history and `this.deliver(answer, apply, fail?)`
  run one at a time. A flip runs inside the turn that asked for it; what arrives meanwhile
  waits, and is dropped if its presenter was released. An action never awaits another
  action. Rule 19 of the skill.
- `this.deliver(key?, answer, apply, fail?)`: `answer` is a promise or a function that makes
  the requests, awaiting one after another outside the turns, and returns what `apply`
  writes. Under a key, only the last one asked for is applied. (`loadInSteps` is gone in
  2.0.0: its body becomes such a function, the scope writes move into `apply`.)
- `this.dropDelivery(key)`: drops the keyed `deliver` in flight (answer and failure), with no
  turn and no publish - a search cleared, a selection taken away. Not
  `deliver(key, Promise.resolve(), () => undefined)`.
- History entries, decided by the framework with nothing to ask for: the end of a `deliver`'s
  `apply`, and of a flip that follows the browser (Back, Forward, an address typed or
  opened), write the address over the entry while the place stays the same, so a value the
  screen opens with costs neither Back nor Forward; an ordinary update in the same publish
  keeps its entry if it moved the address, and one that moved nothing does not count - a view
  callback such as a map telling it mounted is an action like any other, nothing to choose.
  A flip is never folded with a gesture right after it: the flip waiting out the 16 ms
  debounce is published first when an ordinary update moves the address again (a filter
  clicked on the screen's first frame is its own Back step); its first `deliver` and what
  moves nothing still join the flip's entry.
  A flip that follows the browser and ends in a redirect (one asked for from inside
  `applyParameters`: a root or a concept that sends the reader to its default screen, a
  screen without permission, the sign-in; and the flip the root asks for while it opens)
  writes over the browser's entry even when the place changes (typed over the screen it lands
  on, the history steps back to that screen's entry instead): that entry was never a state
  to visit, and Back and Forward afterwards neither stick nor erase. A redirect done before
  the flip, rewriting the address text in `newIntentFromString`, leaves no entry either. A
  flip the application asks for adds one. So a redirect writes over only when asked for
  from inside `applyParameters` of a flip that follows the browser (the opening, an address
  typed, Back, Forward); one made outside it - after `kickStart`, from an action - is an
  ordinary flip that adds an entry, and Back gets stuck on the screen that redirects again.
  The root's default screen is asked for from inside the root's `applyParameters`. An address with a name the application does not
  know (`#/store/nowhere`) keeps the screen as it is and is published as a redirect to it:
  typed, the history steps back to the screen's entry; reached by Back or Forward, it is
  written over - Back and Forward never stop on the same screen twice. The root's own
  name (`/`) is the root's, listed in `setPlaces` or not. The choices left to a presenter are
  `updateHistory({ replace: true })`, after a gesture that completes the address, and a
  flip that replaces the place it leaves (below).
- A flip that replaces the place it leaves - a form saved, on its way to the list it came
  from or to the record it created: `intent.replace = true`, `this.flip(place, { params,
  replace: true })` or `keys.flip({ replace: true })`. The framework decides: when the entry
  before the one on screen is already the place landed on (list → form → saved), the
  history steps back to it and writes the address over it if it differs - one entry, the
  list, and Back leaves it; otherwise (list → new → saved → record, or a form reached by an
  address typed) the address is written over the form's entry. The screen does not need to
  know how the reader got to the form. The form's entry stays ahead, as the browser keeps
  it, but Forward steps back over it (the form does not reopen, the screen does not change),
  and the next push removes it; the Forward button stays enabled until then - a browser
  limitation: a page can drop the entries ahead only by pushing one. After a reload (F5 on
  the form, then save), the entry before may belong to another document: the framework steps
  back anyway; where the browser reloads the page for it (Chromium does not, for hash
  entries), the destination's parameters are left in `sessionStorage` and written over the
  list's entry before the application opens, so the result is the same, at the cost of that
  load. Use it for
  every save that flips to another place; not for a flip the reader asked for (a menu, a
  link), which is a step for Back. Use it for every close and cancel of a
  dialog too, and write a record's tabs over the record's entry (`updateHistory({ replace:
  true })`), so the record is one stop for Back and a deletion returns to the list.
- `publishParameters(intent)`: each live presenter writes what it shows. The URL is the sum.
- `this.updateHistory()`: republishes the URL from the state, without navigating. It is
  what you call after changing the state of your own place. It adds a history entry when
  the state changed; `this.updateHistory({ replace: true })` writes over the current one
  instead, for a value that completes the address already on screen (one the presenter
  only learned after opening): pushed, Back would land on the incomplete address, which
  the presenter does not open again. The request survives the 16 ms debounce, so the
  ordinary update that ends every action does not turn it back into a push, but it holds
  only while the place on screen stays the same: folded with a flip elsewhere, the flip
  is still pushed.
- `intent.redirect(place)`: a new intent for another place, copying the parameters and
  attributes of the intent at hand. Use it to redirect DURING a flip.
- `app.newFlipIntent(place)`: a new intent already filled in by the live presenters.
- `app.lastPlace`, `app.hasNavigated`: where you came from, and whether there has been a
  navigation yet (false on cold start).
- Places are declared by the keys classes (`CubeKeys` subclasses):
  `static readonly place = Parent.place.child(segment, factory)`, where the root keys hold
  `Place.ROOT` and the factory is usually `async` with a dynamic import of the presenter
  (a static one is an import cycle: the presenter imports its children's keys, which
  extend its own). `CubeBuilder`, `Place.creator` and `Place.UNKNOWN` are gone in 2.0.0.
- `RootPresenter extends ApplicationPresenter`: calls `this.setPlaces([XxxKeys.place, ...])`
  in the constructor (only the listed places can be reached by address; a repeated name
  is warned about) and `kickStart(RootKeys.place)` at startup. `kickStart` calls the root's
  `applyParameters` with `initialization = true` and `last = true` EVEN when the address
  points somewhere deep, and then travels to the address. That is why the root, on
  initialization, rereads `historyManager.location` (the only legitimate rereading of the
  address): if the destination is not the root, it returns `false` and lets `kickStart`
  travel. Flipping itself produces TWO flips to the same address, and the second reapplies
  the opening parameters over what the reader did during the load.

## 4. Intent: parameters and attributes

| | Goes to the URL? | API | What for |
|---|---|---|---|
| Parameter | yes | `getParameterAsString/AsNumber`, `setParameter` | addressable state |
| Attribute | no | `attributes.get/set`, `getScopeSlot/setScopeSlot` | slots, data already at hand, reference to the owner |

`setParameter(name, undefined)` removes the parameter from the address. Write the default
value as `undefined`: less noise in the URL.

**Names are unique across the whole application, parameters AND attributes.** An attempt
to flip the face passes the same intent, in sequence, through every `applyParameters` from
the root to the tip. Along the way, a presenter can redirect to another face, and the
attempt can go back to the starting state (rollback, usually because of an exception). A
name repeated between two presenters makes one overwrite the other's value during that
walk, and the recomposed state comes out wrong without any error. Therefore:

- each `xxx.key.ts` declares its names in a local table, and every name starts with the
  file's two-letter prefix, unique in the application. Global uniqueness becomes a
  per-file decision, and a test that scans the keys guarantees no prefix repeats. (The
  tutorial follows this rule, with a test,
  `apps/cube-tutorial/presentation-test/src/key-names.test.ts`, that scans the keys files.)
- parameters have no exception. The only one, among attributes, is deliberate: the
  composition slots (`parentSlot`, `dialogSlot`). Each level fits into the place its
  parent gave it and takes on visual parenthood, republishing the slot under the same name
  so the next level fits where it decides. The presenter reads the slot on every
  `applyParameters` precisely because it was written by whoever is right above it, in that
  attempt.

## 5. Slots

The parent, when it is not the leaf, offers slots in the intent (`keys.parentSlot =
this.bodySlot`). It is a handing of the baton of visual parenthood: `main` offers the page
body; the shell fits into it and offers, under the SAME name, its content area; the screen
fits into that area and can offer, again under the same name, a place for what comes
below it. The child reads the slot - and any other attribute of the intent - on EVERY
`applyParameters`, and not only on `initialization`, and publishes:
`keys.parentSlot(this.scope)`. What decides the slot is
a rule in some presenter above in the composition, and the child that survives a trip
does not know whether it changed. So the slot is not a field of the presenter: it is used
straight from the keys. A level that also offers a slot below reads its own into a local
first, since it rewrites the same name; and a slot used outside `applyParameters` (a
`release()` that empties a dialog) is the one kept in a field, refreshed on every call. The parent
keeps the received scope in an `@observe()` field and its view draws it with `<ViewSlot>`.

This lets a child appear in the body or in a dialog without knowing where it landed. When
the parent IS the leaf, it clears its own body slot (`this.bodySlot(undefined)`).

## 6. Scopes and the update pipeline

- `@Observable` on the class; `@observe()` on the fields the view reads. The accessor
  compares, stores and calls `scope.update(scope)`. An equal value does not trigger.
- `@Observable` returns a subclass (`ObservableXxxScope`); `instanceof` still holds.
- A chain of scope classes can carry `@Observable` at every level, an abstract base
  included: each level instruments the `@observe()` fields it declares, and those of
  undecorated classes between it and the nearest `@Observable` ancestor.
- Actions on the scope are plain fields with a placeholder: `Scope.ASYNC_ACTION`,
  `ASYNC_ACTION_STRING/NUMBER/BOOLEAN/DATE`, `ASYNC_ACTION_ONE<T>()`, `_TWO`, `_THREE`, and
  the `SYNC_*` versions. The placeholder is a **no-op** that only logs in debug.
- A getter derived from `@observe()` fields changes along with them: a good place for a
  display rule (`get pageWindow()`), instead of a function the view calls.
- `update()` with no argument marks the presenter's root scope; `update(child)` marks a
  child.
- A single flush every ~16 ms (`CallbackManager`). `onBeforeScopeUpdate` runs before the
  flush: the place for derived state computed once, seeing all the changes.

## 7. Collections

The simplest style, and the most common: rebuild and reassign (`this.scope.rows =
items.map(buildRow)`). It dirties the parent once. It costs allocating all the children on
every change.

When N has no ceiling and the list changes little:

- `readonly items = new ObservableArray<ItemScope>(this)` - no `@observe()`; structural
  mutations (`push`, `set`, `assign`, `sort`, `removeBy*`) dirty the parent, and
  `set`/`assign` only dirty if the identity changed. It only saves anything if the
  INSTANCES are reused.
- `this.updateManager.hint(ItemScope, this.scope, 10)` - above 10 dirty items in the same
  flush, redraw the parent instead of each one. Measured: it gained nothing in React or in
  Solid in a thousand-item case; it only makes sense after reusing instances.

The order, if you ever need to optimize: first reuse instances (or `ObservableArray` with
`set`), only then `hint`. `hint` alone is dead code.

## 8. Actions

`this.action(fn)` wraps the function: it catches and reports through `unexpected()`,
updates the scope and publishes the history at the end, synchronous or asynchronous.
Building it at the binding site makes visible what is guarded and what is not.
The action belongs to the presenter that builds it - its turn, its release, its
`unexpected` - so there is no parameter to hand it to another one: a segment with
actions of its own is a `ChildPresenter`. A lambda works as well as a method
(`readonly onReset = this.action(() => ..., 'onReset')`); the second argument names it
in error reports, since a lambda has no name of its own.
(The `@action()` decorator is gone in 2.0.0.) `ScopeUtils.bind(scope, source)` binds in
bulk every `onSomething` to the method of the same name.

A child presenter (`ChildPresenter`) guards its own: `this.action(this.onX)` is bound to
the child, takes the owner's turns, reports through the owner and is dropped once the
child or its owner is released. Never `owner.action(this.onX.bind(this))`.

Do not guard the typing mirror (`onNameChanged`): it must not update the URL nor create
history on every keystroke. Debounce and search stay in the presenter.

## 9. Services

`SingletonServices` holds singletons with a lifecycle (`postConstruct`, `preDestroy`),
started in the `RootPresenter` (`SingletonServices.start()`). Presenters take them as plain
references (`const api = OrdersApi.INSTANCE`), and the test registers a test double or
does `vi.spyOn` on the method.

## 10. The address

- `HistoryManager.location` ALWAYS returns plain text.
- `historyManager.codec = createHistoryCodec(key)` encrypts only the QUERY; the path is
  never transformed (the guard needs to know where the reader was going).
- Install the codec BEFORE `kickStart`, which reads `location` on its first line.
  Installed later, the sealed address arrives as a meaningless parameter and the screen
  opens empty.
- Swapping the codec while the application is running: assign it and call
  `app.updateHistory()`. A change of form alone (the same state, now sealed or now
  plain) writes over the current entry instead of adding one, so a codec that can only
  seal an address later — a signature that arrives from a server — does not make Back
  stop at the same place twice.
- An address without an envelope is returned as it came (an old bookmark opens); an
  unreadable payload opens the place in its default state.
- The key goes in `sessionStorage`, never `localStorage`.
- Sealing does NOT replace validating on arrival, and it is not authorization.

## 11. View bindings

**Solid**: `useSolidScopes()` before any scope exists (an instrumentation file imported
first). Each field becomes a signal; the component runs once. `ViewSlot` calls
`bindScope` on entry; the root is bound by hand. The instrumentation is global: one page,
one binding. `wdc-cube-solid` requires SolidJS 2 (1.5.x was the last for Solid 1.9).

**React**: `FCClass` + `classToFComponent`, named export. `ViewSlot` renders the view
directly, with no wrapper, passing on `className`/`style`. A controlled input loses
keystrokes: use an uncontrolled one with `onAfterRender`. `wdc-cube-react` requires
React 19.

**Registration**: `ViewFactory.register(Scope, View)` per module; each binding has its own
registry (a private symbol), so a scope can have a React view and an Angular view at the
same time. A scope with no registered view is a blank screen.

## 12. Tests (`wdc-cube-test`)

No DOM, no renderer, no mocking framework:

- `TestHistoryManager(address)` - a writable `location` to start anywhere;
  `token`/`tokens` keep every published address. It behaves as the browser: `entries`
  (what Back reaches, ending with the one on screen) and `ahead` (what Forward reaches),
  `navigate(address)` adds an entry as an address typed does, `back()`/`forward()`, and
  the same push / write-over / step-back rule as `PageHistoryManager` (one method of
  `HistoryManager` both use). An entry a flip that replaced its place left behind is in
  `allEntries`, not in `entries` or `ahead`: `back()`/`forward()` step over it as the page
  does. Each update is published at once; `{ debounce: 16 }` folds them as the page
  does (`flush()` publishes now).
- `settle()` - drains the batch of updates, repeating while there are any; throws if it
  never settles.
- `presenterOf(app, place)` - the mounted presenter, typed, failing loudly.
- `ScopeUpdateRecorder` - counts redraws: proves "changing one item redrew one item".
- Actions swallow exceptions: wrap `unexpected` at the top so the test fails loudly.
- What it does not cover: the view and its appearance. That needs the browser.
