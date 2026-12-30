# Changelog

## 1.0.0-rc.3

### Added

- Added a little guy to keep you company when scanning, beware it may freak out when seeing bad react code...

## 1.0.0-rc.2

### Added

- `react-luau-doctor update --channel next` switches you to release candidates and keeps you on them, and `--channel latest` takes you back to stable

## 1.0.0-rc.1

### Highlights

- 22 new rules, mostly for bugs that are hard to spot, like effects that freeze your UI, countdowns that stop and cleanup that never runs
- Doctor now reads the packages you use, so it knows if your Maid really disconnects what you give it, or if a setter from your spring library ever changes, instead of guessing from names
- `why` explains problems in plain language, and shows the calls that lead to the problem when it's in another file
- `effect-needs-cleanup` catches many more leaks

### Before you update

- The Correctness and Architecture categories are gone. If your config `categories` or `--category` uses them, switch to the new names. Correctness rules are now in Render, State, Components, Bindings, Hooks, Luau or Roblox, and Architecture is part of Components
- A scan that runs out of `--max-duration` now fails, because the files it skipped were never checked. Raise the limit if this fails your CI, or use `--blocking none` to let it pass

### New rules

#### Effects and hooks

- `no-yield-in-effect` catches effects that wait, like on `WaitForChild`, which stops your whole UI from updating until the wait is over
- `no-unguarded-async-set-state` catches effects where an old request can finish late and overwrite newer state
- `no-discarded-cleanup` catches a cleanup function or connection returned to something that ignores it, like `task.spawn`, so it never gets cleaned up
- `no-unparented-instance` catches effects that create a light, post effect or GUI object but never parent it, so it never shows up
- `no-parent-sync-effect` catches effects that only send a prop back to the parent, where several children can overwrite each other
- `no-state-relay-effect` catches state that only exists so an effect can pass it to another function, which costs an extra render and can lose updates
- `no-layout-measurement-restarting-effect` catches animations that start over every time a measured size changes, so they never finish while something resizes
- `no-ref-object-in-deps` catches hooks that list a ref and read `ref.current` right away, since changing `current` never makes the hook run again

#### Render and state

- `no-impure-read-in-render` catches reading the time, the mouse or a random value during render, which is how countdowns freeze and values change for no reason
- `no-derived-state-in-updater` catches state updaters that check a value from the last render, so fast clicks can all pass the same item limit
- `no-element-mutation` catches changing the props of an existing element, which React doesn't notice
- `memo-comparator-missing-prop` catches `React.memo` comparators that forget a prop, so the component doesn't update when it changes

#### Bindings and performance

- `no-binding-as-value` catches bindings used as if they were their value, like `UDim2.fromScale(progress, 1)`
- `no-getvalue-in-binding-map` catches `other:getValue()` inside a `binding:map`, which doesn't update when `other` changes
- `no-expensive-binding-map` catches maps that do heavy work every frame, like rebuilding a `ColorSequence`
- `prefer-store-selector` catches components that read a few fields but rerender whenever anything in the store changes

#### Roblox and Luau

- `no-false-host-prop` catches props like `BackgroundTransparency = hovered and 0.5`, which throw an error when `hovered` is false
- `no-imperative-write-to-managed-prop` catches setting a property through a ref when React also sets it, so your change is lost the next time the prop changes
- `cas-handler-return` catches `ContextActionService` handlers that return nothing, which blocks the input for everything else
- `cas-handler-cancel` catches action handlers that treat `Cancel` as a release, so unmounting while the key is held runs the release action
- `or-default-after-arithmetic` catches defaults that never apply, like `0.5 * props.size or 1`
- `no-truncated-multivalue` catches `{ unpack(a), unpack(b) }`, where Luau only keeps the first value of `a`

### Added

- `react-luau-doctor skill install` teaches coding agents to run Doctor before they commit React-Luau code

### Changed

- `effect-needs-cleanup` also catches Instances that are never destroyed, unsubscribe functions that are never called, `:Once` connections, and connections made inside a spawned task or event handler
- `no-array-index-as-key` is now a warning, and only reports lists that get filtered, sorted or shifted
- `exhaustive-deps` checks your own hooks that take a dependency list, and callbacks passed by name like `useEffect(connect, {})`
- `no-effect-with-fresh-deps` also catches `binding:map(...)` and `React.joinBindings(...)` in a dependency list, which make the hook run again every render
- `no-side-effects-in-render`, `no-task-spawn-in-render` and `no-yield-in-render` also check functions in the same file that you call during render
- `no-side-effects-in-render` also catches firing remotes and playing sounds
- `no-yield-in-render` also catches waiting on promises, like `:expect()`, and more Roblox functions that wait, like `GetTextBoundsAsync`
- `no-prop-mutation` also catches changes through a local, like `local options = props.options` and then `options.count += 1`
- `no-mutating-state-updater` also catches changing the items inside a `table.clone`, since the clone still shares them with the old state
- `rules-of-hooks` reports an early return once instead of once for every hook after it
- One mistake that causes several findings only counts once in your score
- `rules list` is grouped by category

### Fixed

- Checks that follow your code between files no longer stop working when two modules have the same name
- Files that take hooks out of React on one line, like `local useEffect, useState = React.useEffect, React.useState`, are now checked by the hook rules
- Components written as `return function(props)` or stored in a table, like `Views.Card`, are recognized
- Packages like `react-ripple`, and modules inside a folder called `React`, are no longer mistaken for React
- Files and configs saved with a byte order mark, which Windows PowerShell adds by default, no longer fail with a parse error
- `why` accepts `file:line:column`, so you can paste a location straight from a scan
- `rules-of-hooks` catches hooks after an early return on a `boolean` parameter
- `rules-of-hooks` allows hooks behind `if game:GetFastFlag("Name") then`, since the flag can't change while the game runs
- `rules-of-hooks` no longer reports hooks in a loop over a list that is built when the module loads and never changes
- `rules-of-hooks` no longer reports game functions that are only named like hooks, like `Inventory:useItem()` or `props.useItem()`
- `effect-needs-cleanup` understands cleanup done in another function, in a loop, in another effect or through a ref that holds the connection
- `exhaustive-deps` no longer asks for setters that never change, like the ones from `useSpring`, and accepts `tostring(value)` in a dependency list
- `no-side-effects-in-render` no longer reports creating `GetTextBoundsParams` to measure text, or helpers that load their data once
- `no-prop-mutation` no longer reports writing to a ref passed as a prop, or setting a property on a prop typed as an Instance, like `humanoid: Humanoid`
- `no-random-key` no longer reports keys that are only made once, like inside `useMemo`
- `no-setter-as-event-handler` no longer reports setters for state that holds an Instance, since events pass the Instance first
- `no-ref-current-in-render` no longer reports keeping the latest value in a ref with `ref.current = value`, or filling several refs on the first render
- `rerender-high-frequency-state` no longer reports state that rarely changes, like a boolean or a countdown in whole seconds

## 0.22.1

### New rules

- `react-luau/no-snapshot-overwriting-edits` catches effects that depend on a hook returning a fresh copy of its store and overwrite state that handlers also edit, so unrelated store changes discard the user's edits

## 0.22.0

### Highlights

- Files are now parsed with the official Luau parser, so modern Luau syntax is supported and parsing is faster
- `--scope changed` and `--scope lines` scans, like the ones CI runs, are about 2-6x faster on large projects, since they now only analyze the code that changed files depend on
- Full scans are about 25% faster on a single thread and 35% faster in parallel
- Scans with a warm cache take about half as long

### New rules

- `react-luau/no-function-host-prop` catches functions set as plain props on host elements, such as `Activated = function() end` instead of `[React.Event.Activated]`
- `react-luau/no-instance-as-event-value` catches `React.Change` and `React.Event` handlers that use their first argument, the Instance, as the changed value or event argument
- `react-luau/no-ref-on-function-component` catches refs passed to function components that do not use `React.forwardRef`, which leaves the ref unset
- `react-luau/no-binding-in-deps` catches hooks that list a binding they read, which never makes the hook run again

### Added

- `--timings` shows how long each analysis stage, parse step, and rule took

### Changed

- `no-prop-mutation` suggests `React.forwardRef` or a callback prop when a component writes to a ref passed through props
- `effect-needs-cleanup` reports effects that return a connection or other resource instead of a cleanup function as errors

### Fixed

- `no-array-index-as-key` no longer flags counted loops that build fixed slots, and tells arrays and dictionaries apart from how a table is filled
- `rerender-state-only-in-handlers` no longer suggests a ref for state read inside a `Binding:map`, which would leave the mapped value stale

## 0.21.2

### Changed

- `no-side-effects-in-render` shows which code in a called function causes the side effect

### Fixed

- `no-side-effects-in-render` no longer flags lookup caches, lazy defaults, or edits to fresh values such as `GetChildren()` results in called code
- Event handlers and other callbacks no longer count as components just because they call a hook or a helper named like one
- `no-prop-mutation` no longer flags helpers that parent a new Instance into a passed Instance

## 0.21.1

### Fixed

- PR review findings no longer get stuck awaiting verification after upgrades or config changes

## 0.21.0

### Added

- `--max-annotations` CI setting to limit or disable annotations
- `--max-review-comments` CI setting to change the inline review comment limit from the default of 20, up to 50

### Changed

- GitHub CI annotations are no longer limited to 10 per step. Run `ci upgrade` to grant the new `checks: write` permission
- GitHub CI follows GitHub's request guidance to avoid rate limits
- `react-luau/prefer-binding-over-state-candidate` is now off by default because its findings were mostly low-value
- Files that use React through `Roact` or `RoactCompat` are now analyzed as React
- `no-side-effects-in-render`, `no-task-spawn-in-render`, and `no-yield-in-render` now check `useMemo` callbacks, which also run during render

### Fixed

- CI annotations and file links on push runs now point to the right files when `--directory` scans a subfolder
- `react-luau/prefer-binding-over-state-candidate` no longer suggests splitting measurement state when an analyzed child component still needs the value through React state, such as in effect dependencies or hook arguments
- `rules-of-hooks` accepts hooks behind conditions on module fields that are set at load time and never written or re-exported elsewhere in the project
- `exhaustive-deps` no longer requires `useCallback` and `useMemo` values whose dependencies are all stable, such as callbacks that only capture state setters
- `rerender-unnecessary-usecallback` only skips callbacks captured by another hook when the callback has reactive dependencies
- `effect-needs-cleanup` follows connections stored in ref fields and collections to their cleanup
- `no-side-effects-in-render` follows side effects through returned parameters, reassigned values, and type casts
- Type annotations in multi-name `local` declarations are no longer treated as declared variables
- `typeof` types and type casts before comparisons no longer cause parse errors
- `typeof` inside generic and indexer types, multi-line generic type aliases, comments between union members, and function type parameters named after builtin types no longer cause parse errors
- `effect-needs-cleanup` accepts any task that checks a flag the cleanup changes, such as `if isMounted then` or `if cancelled then return end`
- `effect-needs-cleanup` accepts destroying an ancestor that a connected Instance was parented to in the effect
- `rules-of-hooks` explains hooks inside `pcall` and `xpcall` callbacks instead of reporting them as outside a component
- `no-side-effects-in-render` no longer treats lazy caches and one-time initialization in called code as side effects, such as filling `cache[key]` only when it is empty
- `no-ref-current-in-render` accepts nil-guarded lazy ref initialization that picks the initial value through nested branches

## 0.20.4

### New rules

- `react-luau/no-memo-without-deps` catches `useMemo` and `useCallback` calls without a dependency table, which recompute or return a new function on every render
- `react-luau/no-setter-as-event-handler` catches state and binding setters passed directly as `React.Change` or `React.Event` handlers, which store the Instance instead of a value

## 0.20.3

### Fixed

- Improved PR summary footer wording
- Inline reviews are now scoped to only findings introduced by the latest PR push again

## 0.20.2

### Changed

- Cleaned up existing CI reporting, added individual fixed issues to PR summaries, and improved inline review progress and reliability

### Fixed

- `no-binding-getvalue-in-render` now allows snapshots in initialization arguments to `useState`, `useBinding`, and `useReducer`, alongside `useRef`
- Fixed GitLab changed-scope scans by installing Git in generated jobs and using the merge-request diff baseline

## 0.20.1

### Fixed

- `rules-of-hooks` now correctly catches hooks in conditional expressions and callbacks
- Improved detection of tables, functions, and objects recreated during render in memoized props, hook dependencies, and context values

## 0.20.0

### Added

- VS Code extension with live diagnostics and hover explanations, requiring no CLI or Bun installation
- Quick fixes to explain findings, add inline disables, or disable rules in project config
- Optional background scanning of unopened files
- Autocomplete and validation for `react-luau-doctor.config.json`, with a schema in both packages

### New rules

- `react-luau/no-mutating-state-updater` catches mutations of previous state in updater callbacks
- `react-luau/no-call-component-as-function` catches direct calls to component functions
- `react-luau/no-create-binding-in-render` catches bindings recreated during render
- `react-luau/no-binding-getvalue-in-render` catches binding snapshots read during render, except for ref initialization
- `react-luau/usememo-must-return` catches memo callbacks that return no value
- `react-luau/no-static-name-prop` suggests child table keys instead of static Roblox `Name` props

### Fixed

- Restored per-file CLI progress while parsing effects and sped up worker shutdown
- `no-set-state-in-render` catches setters in prop expressions and local initializers, including aliases
- `exhaustive-deps` follows dependency table aliases and handles shadowed module locals correctly
- `no-prop-mutation` catches prop mutations in nested functions and callbacks
- `no-array-index-as-key` uses collection shapes and types to distinguish array positions from dictionary keys
- `rules-of-hooks` accepts loops over provably static module tables
- `prefer-binding-over-state` skips custom component props proven incompatible with bindings

## 0.19.1

### Changed

- Made `rules-of-hooks` stability-aware for custom hook topology, including React-Luau Binding/state modes, while still catching variable-length custom hook loops.
- Improved React hook ownership detection so unrelated `use*` APIs are not treated as React hooks.

### Fixed

- Added parser compatibility for modern typed Luau patterns used by React libraries.
- Detected no-dependency effects that unconditionally update state and cause render loops.
- Improved `exhaustive-deps` accuracy for type-only identifiers, cast/fallback dependency expressions, and transparent local aliases.

## 0.19.0

### Added

- Added release notes to `react-luau-doctor update --check`.

### Changed

- Improved `prefer-binding-over-state` to distinguish external presentation mirrors from normal React state.
- Expanded Binding detection across custom hooks, subscriptions, Roblox property updates, and high-frequency input.
- Improved cache invalidation to automatically clear entries when analyzer code changes.
- Automatic update notices now point to `react-luau-doctor update --check`.
