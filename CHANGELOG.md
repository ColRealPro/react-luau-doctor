# Changelog

## Unreleased

### New rules

- `react-luau/no-derived-state-in-updater` catches state updaters that read a value computed from the same state with `useMemo` or an effect. That value only refreshes after a render, so fast repeated updates all check the same old value and can pass limits like a max item count
- `react-luau/no-ref-object-in-deps` catches effects and memos that list a `useRef` object and read `ref.current` right away. The ref is the same object every render, so the hook never runs again when the ref points to a different instance and keeps using the old one
- `react-luau/no-discarded-cleanup` catches cleanup returned to something that throws it away, like a connection returned from a `task.spawn` function, or a cleanup function returned to a custom hook that never calls it. Doctor reads your hook to check that it really ignores what the callback returns
- `react-luau/no-unparented-instance` catches effects that create and set up an Instance like a `ColorCorrectionEffect`, a light or a GUI object but never set its `Parent`, so it never shows. Doctor follows the Instance into refs and the other effects that use them
- `react-luau/no-yield-in-effect` catches effects that wait before they return, like `WaitForChild` or `CharacterAdded:Wait()` in the effect body or in a function it calls. React runs effects on one thread, so nothing else in your UI updates until the wait ends
- `react-luau/no-unguarded-async-set-state` catches threads and event handlers started by an effect that wait and then set state without checking the effect is still current. If the dependencies change or another event finishes first, the outdated result lands last
- `react-luau/no-impure-read-in-render` catches render code and `useMemo` callbacks that read the clock or live input, like `os.clock()`, `workspace:GetServerTimeNow()` or `UserInputService:GetMouseLocation()`. The value only changes when something unrelated rerenders, so a countdown freezes or a menu jumps to the mouse
- `react-luau/memo-comparator-missing-prop` catches `React.memo` comparators that never compare a prop the component uses, so changing that prop doesn't update it. Callback props like `onClick` that are only called from handlers are left out, since skipping those is usually on purpose
- `react-luau/no-getvalue-in-binding-map` catches `other:getValue()` inside a `binding:map` callback. The mapped value doesn't update when `other` changes, so join it with `React.joinBindings` instead
- `react-luau/no-binding-as-value` catches a binding used as if it were its value, like `UDim2.fromScale(progress, 1)`, `scale * 2` inside another map, or `"x" .. label`. It also knows about bindings returned by your own hooks
- `react-luau/no-expensive-binding-map` points out `binding:map` callbacks that loop or rebuild a `ColorSequence` or `NumberSequence` from keypoints when the binding updates every frame, like one set from `Heartbeat`. It's a suggestion, since the fix is usually animating a cheaper property instead
- `react-luau/no-element-mutation` catches code that changes an element's props in place, like `child.props.index = key` on `props.children` or on elements kept in state. React doesn't see the change, so use `React.cloneElement` instead
- `react-luau/no-parent-sync-effect` catches effects that only hand a prop back to the parent through a prop callback, like `props.setActive(props.index)` when `props.open` changes. Every child that gets the same prop makes the call, so they overwrite each other and the last one wins. Make the call in the click or other handler that changes the prop instead
- `react-luau/no-state-relay-effect` catches state that only exists so an effect can pass it to another setter or callback. Each update costs an extra render, and setting the same value twice never runs the effect, so that update is lost. Call the target directly where you set the state
- `react-luau/no-layout-measurement-restarting-effect` suggests a ref when a loop, tween or timer restarts whenever a measured `AbsoluteSize`, `AbsolutePosition` or `TextBounds` changes. Those change every frame while a parent's UIScale or size animates, so the animation keeps starting over
- `react-luau/prefer-store-selector` catches components that read one to three fields from a hook that returns the whole store, which rerenders them on every store change. It also catches selectors that return the whole state. When the project has a matching selector hook, like `useStoreSelector` next to `useStore`, the help names it
- `react-luau/no-truncated-multivalue` catches `unpack(...)` or `...` that isn't the last item of a table or argument list. Luau keeps only its first value there, so `{ unpack(a), unpack(b) }` drops most of `a`, and in a dependency table those values never rerun the hook when they change
- `react-luau/or-default-after-arithmetic` catches defaults like `0.5 * props.size or 1`. Math and `..` run before `or`, so the default never applies and a missing `props.size` errors instead
- `react-luau/no-false-host-prop` catches host props like `BackgroundTransparency = hovered and 0.5` with no `or`. When the condition is false the prop becomes `false`, and Roblox throws because it can't assign `false` to a number, string or UDim2 property
- `react-luau/cas-handler-return` points out `ContextActionService` handlers in components and hooks that return nothing. Roblox treats that as sinking the input, so other bindings and the default controls never see it
- `react-luau/cas-handler-cancel` catches action handlers that treat every state other than `Begin` as a release when an effect cleanup unbinds them. Unbinding a held input calls the handler with `Cancel`, so unmounting runs the release action without a real release
- `react-luau/no-imperative-write-to-managed-prop` catches effects and handlers that set a property through `ref.current` when the element also sets that property from props or state. The next render that changes the prop overwrites what the code wrote

### Added

- `react-luau-doctor skill install` adds a skill to `.agents/skills` that tells coding agents how to run Doctor before committing React-Luau code and to tell you when an update is available
- `why` and editor hovers label fixes written for your code that may not keep every behavior as "Suggested change, check before applying"

### Changed

- Rules are regrouped so no category is a catch-all. Correctness is split into Render, State, Components, Bindings and Luau, Architecture is folded into Components, and Roblox-specific rules moved to Roblox. If your config `categories` or `--category` used Correctness or Architecture, switch to the new names, which the error now lists
- `why` shows the reported line first, explains in plain language what goes wrong and how to fix it, and drops the sections that only repeated the rule
- `why` lists the calls that lead from the reported line to the code that causes the problem, when that code is inside another function
- Explanations, fixes and examples are rewritten in plain language and follow React's own advice. Several fixes now use your code, like the dependency table with the missing values added, or a wait in render moved into an effect
- Every finding in a scan now says how to fix it
- `rules list` groups rules under a heading for each category, shows whether each severity comes from the defaults or your project config, and keeps each description to one line
- If several findings come from the same mistake, the score only counts it once. You still see every finding, and the summary tells you how many were grouped
- Scanning a folder now skips hidden folders like `.worktrees`
- `no-array-index-as-key` is now a warning that only reports position keys in lists your code filters, sorts, shuffles, or shifts with inserts and removals, including state lists changed by their setters and children added with `table.insert`. It no longer reports fixed slots, lists that never change order, dictionaries, or children that only render their props, and it points at the line that moves the items
- `no-side-effects-in-render`, `no-task-spawn-in-render` and `no-yield-in-render` now also check functions in the same file that render calls, also through `pcall`, up to two calls deep. The finding is on the call in render and highlights what the function does
- `no-yield-in-render` now knows more APIs that wait, like `TextService:GetTextBoundsAsync`, `RemoteFunction:InvokeServer`, `MarketplaceService:UserOwnsGamePassAsync` and the newer `*Async` versions of `Players` and `Humanoid` methods. `WaitForChild` and `Event:Wait()` now count on any object, and so does the old global `wait`
- `effect-needs-cleanup` no longer assumes a connection is cleaned up just because it's given to something named `maid` or `trove`. Doctor now reads the actual class, even from your installed packages, and checks that your cleanup really disconnects it. Giving a connection to a Maid your cleanup never cleans, like one passed in through props, is now reported
- `rules-of-hooks` now says when a hook is called inside a callback, like one passed to `useMemo` or `task.spawn`, instead of saying it is outside a component
- `exhaustive-deps` and `no-effect-with-fresh-deps` now check custom hooks that take a dependency list and pass it on to React, like `useSignal(signal, callback, deps)`. A callback that reads a value its list leaves out is reported where you call the hook, including when the list is left out and the hook falls back to `{}`. The hook itself no longer gets a "dynamic unpack" suggestion for unpacking the list it was given
- `no-effect-with-fresh-deps` now reports bindings made during render, like `binding:map(...)` or `React.joinBindings(...)`, in a dependency list. They're a new binding every render, so the hook runs again every time
- `no-derived-state-effect` now also reports values computed by a helper in the same file that only calculates, or by functions like `math.max`, when the effect lists everything the helper reads
- `no-derived-state-effect` now suggests a fix for effects that only copy a value into state while a condition holds, like `if props.active then setShown(true) end`. Nothing sets the state back, so it stops following its source. This is a suggestion, since keeping the last value on purpose, for example for an exit animation, is fine
- `effect-needs-cleanup` now reports connections made inside a spawned task or an event handler in an effect and then thrown away, like a `Humanoid` signal connected from a `CharacterAdded` handler. Nothing can disconnect them, and cancelling the task doesn't either. It also reports a `task.delay` scheduled from inside a task the cleanup cancels, since cancelling the outer task doesn't stop work it already scheduled
- `effect-needs-cleanup` now reports Instances an effect creates or clones and parents without destroying them, so a copy is left behind each time the effect runs again and after unmount. It also reports a new Instance kept in state or a ref that the component parents but never destroys. Instances handed to a Maid or `Debris`, destroyed by the effect's own delayed task, or placed inside another Instance the effect cleans up are not reported
- `effect-needs-cleanup` now reports subscriptions whose unsubscribe function is thrown away or never called in cleanup, like `store.subscribe(listener)` or `React.__subscribeToBinding`. Doctor reads the module to check that the function really returns an unsubscribe, so other functions that return a function are left alone
- `effect-needs-cleanup` now suggests cancelling tweens an effect plays on things the component doesn't own, like `workspace.CurrentCamera` or `Lighting`. They keep running after the effect runs again or unmounts and fight other code that sets the same properties. A tween kept in a ref and cancelled before the next one starts counts as handled
- `effect-needs-cleanup` now suggests restoring client-wide settings an effect changes, like `GamepadService:EnableGamepadCursor`, `StarterGui:SetCoreGuiEnabled`, and `UserInputService.MouseBehavior` or `MouseIconEnabled`, when the cleanup never sets them back
- `rules-of-hooks` now reports a condition, loop or early return once and says how many hooks it affects, instead of repeating the finding for every hook below it. Editors still underline each hook
- `effect-needs-cleanup` now also reports `:Once` connections, threads started with `coroutine.wrap`, tweens that repeat forever on something the component doesn't own, connections returned by a function in the same file, cleanup returned on only some paths, and effects passed to your own hooks like `useMount(function() ... end)`
- `exhaustive-deps` now checks callbacks passed by name, like `useEffect(connect, {})`, and says which local a missing value is reached through
- `rerender-unstable-memo-props` now also checks children, props merged with a join, and props written onto a table after it is created
- `no-side-effects-in-render` now also reports `FireServer`, `InvokeServer`, `SetCore`, `:Once` and playing sounds during render, and no longer reports `TweenService:Create(...):Play()` twice
- `no-yield-in-render` now reports waiting on a promise with `:expect()` or `:await()`, `no-task-spawn-in-render` reports the old global `spawn` and `delay`, and `no-create-root-in-render` checks `useMemo` callbacks
- `no-impure-read-in-render` now reports `math.random` and `GenerateGUID` when they pick a new value on every render
- `no-set-state-in-render` now checks custom hooks, and `no-ref-current-in-render` now reports `table.insert` and similar calls on a ref during render
- `no-direct-state-mutation`, `no-instance-as-event-value`, `no-random-key`, `no-function-host-prop`, `no-nested-component-definition`, `unstable-context-value`, `no-state-relay-effect` and the `ContextActionService` rules catch more ways of writing the same mistake
- Messages no longer end with a period
- `rerender-high-frequency-state` now also reports state set in a `while` or `repeat` loop in a spawned thread that waits about a frame each pass, like `task.wait()` or `RunService.Heartbeat:Wait()`

### Fixed

- `why` accepts `file:line:column`, so you can paste a location straight from the scan output or your editor
- Two modules with the same name, which is common in monorepos, no longer switch off the checks that follow your code between files. Requires now point to the right file whether they use `.luaurc` aliases, `@self`, relative paths or `script.Parent`
- Packages named like `react-lua` are now recognized as React, and packages that just start with `react-`, like `react-ripple`, aren't anymore
- Dependency lists and props wrapped in a type cast (`::`) are now checked instead of skipped
- `exhaustive-deps` no longer assumes a custom hook's result never changes just because it's named something like `setValue` or `spring`. Doctor now reads the hook itself when it can find it. Values that really never change can be left out, functions the hook recreates every render get a warning explaining why, and anything else is reported as missing
- `exhaustive-deps` now warns about function calls inside the dependency list, like `{ drag.isActive() }`
- `exhaustive-deps` no longer asks you to list setters from animation hooks like `useTween` or `useSpring` that hand back a function from a `useMemo` that never reruns. This also works when the hook comes from a module that returns a table of hooks, like `Flow.useTween` or `local useTween = Flow.useTween`
- `exhaustive-deps` no longer asks you to list hook results kept in a table, like `sounds.click.play` from `local sounds = { click = useSound() }`, state read without its setter, or a local built from `...` when the list already has `{ ... }`
- `exhaustive-deps` now says `plugin` is the missing dependency instead of `plugin:GetMouse().Icon`
- `no-side-effects-in-render` no longer reports `Instance.new` for a throwaway object that never joins the game or leaves the function, like `GetTextBoundsParams` passed to `TextService`
- `no-side-effects-in-render` no longer reports lookups that fill a cache on their first call and also count or record the new entry
- `rules-of-hooks` no longer reports hooks in a function passed to something outside a component, like `renderHook(function() ... end)` in tests. This matches React's own rule, and the same code inside a component is still reported
- `rules-of-hooks` now reports hooks after an early return like `if not enabled then return end` when `enabled` is typed as `boolean`, `any` or another type that can be `false` or `nil`. Before, any type without `?` was treated as never empty
- `rules-of-hooks` now checks hooks imported under a capitalized name like `local UseStore = require(...)` when the module is a hook. Calls like `UseItem(item)` to modules that aren't hooks are still left alone
- Components written as `return function(props) ... end` that return an element are now recognized even when they call no hooks, so checks like `no-prop-mutation` now cover them. Story files that mount into a target and helpers that take more than one argument still aren't treated as components
- `no-prop-mutation` now follows locals that point at a prop, so `local options = props.options` followed by `options.count += 1` is reported
- `no-prop-mutation` no longer reports setting properties on a Roblox Instance passed in props, like `props.billboard.MaxDistance = 40`. Doctor knows a prop is an Instance from its type, such as `gui: ScreenGui`, or from how the component uses it, such as calling `GetChildren` or `IsA` on it or using it as a portal target
- `effect-needs-cleanup` now sees cleanup that happens in a local function your cleanup calls, in a function you give to a Maid your cleanup cleans, in a loop over a list of threads, or in another effect's cleanup when the thread is kept in a ref. A spawned task that only preloads assets is no longer reported
- `no-mutating-state-updater` now catches changes to tables reached by looping over the previous state or a shallow copy of it, like `for _, item in table.clone(previous) do item.count += 1 end`
- `no-ref-current-in-render` no longer reports `ref.current = value` at the top of a component or hook, the usual way to keep the latest value for effects and handlers. This includes computed values, functions, tables and single fields like `ref.current.onChange = onChange`. Conditional writes and refs that render reads back are still reported
- `rules-of-hooks` no longer reports hooks behind feature flags that can't change while the game runs, like `game:GetFastFlag(...)`, a flags module your package re-exports, or several flags combined with `and`, `or` and `not`. Functions like `isShopOpen()` count too when their code only returns values that can't change, whatever they are called. It also allows the same custom hooks in every branch and local `use` helpers that call no hooks, and recognizes hooks stored on a table, like `Hooks.useCount = function(start)`
- `exhaustive-deps` reads the hooks in your installed packages to see which results stay the same, so it no longer asks for the setters they return. It also no longer asks for the function in pairs like `local value, animate = Motion.useMotion()` when Doctor can't read the hook, bindings made with `:map`, `self`, or values a listed expression like `props.item == nil` already covers
- Functions named like a component but only ever called directly, like `CreateSettingsHub()`, are no longer treated as components. Components stored on a table, like `Views.Card = function(props)`, now are
- `effect-needs-cleanup` now understands lowercase `connect` and `disconnect`, cancel flags kept in a ref, and delays that only destroy or disconnect something
- `no-side-effects-in-render` no longer reports setup that only runs once, or Instances kept in `useMemo` or a ref that render never parents
- `no-prop-mutation` no longer reports writing to a ref passed through props, like `props.innerRef.current = instance`
- `rerender-unnecessary-usememo` no longer calls a memo trivial when it keeps a table the same between renders behind a cast, parentheses or an `if` expression
- `rerender-state-only-in-handlers` and `rerender-static-state` no longer lose track of values declared inside a branch or read in a render callback
- `rerender-high-frequency-state` no longer reports per-frame updates that rarely change the state, like a boolean, a fixed string or a countdown in whole seconds
- `rerender-repeated-collection-scan` no longer counts loops in branches that can't both run
- `no-derived-state-effect` no longer reports values read from a ref, state that feeds back into its own source, or state set once to a fixed value like `setHasOpened(true)`, which records that something happened
- Doctor now decides what your code does by reading it instead of going by names like `frame`, `clone`, `filter`, `onStep` or `forceUpdate`. Helpers are recognized whatever they are called, and things that only share a name with something else are left alone. If Doctor can't find a helper's source, it no longer guesses what it does
- `no-direct-state-mutation` and `rerender-unstable-memo-props` now read table helpers like `Dictionary.join` from your packages or your own modules to see what they return, instead of knowing a few libraries by name
- Packages are now found when you scan a folder like `src` that sits next to them, and through paths like `script:FindFirstAncestor("Game").Packages`
- Cached results are now refreshed when a file changes that is only required inline, like `return require(script.Settings).isOpen`
- `no-self-updating-effect` no longer reports an effect that returns early once the state settles
- `no-mutable-in-deps` no longer reports refs that render writes itself, and `no-binding-in-deps` no longer reports callbacks that read the binding when they run
- `no-static-name-prop` only reports a `Name` that repeats the child's key
- `no-array-index-as-key` respects an explicit `key`, `no-random-key` ignores `key` fields that aren't on elements, `no-create-binding-in-render` allows lazy setup with more than one condition, and `rerender-functional-setstate` no longer treats `useCallback` as a custom hook
- `no-function-host-prop` allows callback members like `OnInvoke` on a `BindableFunction`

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
