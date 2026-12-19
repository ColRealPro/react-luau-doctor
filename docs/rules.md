# Rules

To list rules or see an explanation with a code example:

```bash
react-luau-doctor rules list
react-luau-doctor rules explain exhaustive-deps
```

The tables show default severities. Some findings use a lower severity when Doctor has less evidence

Add `react-luau/` before the names below when using them in your [config](cli.md#configuration). Set a rule to `off` to disable it

## Hooks

| Rule                              | Default    | What it catches                                            |
| --------------------------------- | ---------- | ---------------------------------------------------------- |
| `rules-of-hooks`                  | error      | Hooks run in a different order between renders             |
| `exhaustive-deps`                 | warning    | A hook callback reads values missing from its dependencies |
| `no-effect-with-fresh-deps`       | error      | A dependency can be a new reference value during render    |
| `no-mutable-in-deps`              | error      | A dependency reads a mutable `ref.current` value           |
| `no-memo-without-deps`            | warning    | `useMemo` or `useCallback` has no dependency table         |
| `no-binding-in-deps`              | warning    | A hook lists a binding it reads, so it never runs again    |
| `no-ref-object-in-deps`           | suggestion | A hook lists a ref object, so it never runs again          |
| `prefer-use-ref-for-mutable-cell` | suggestion | `useMemo` creates a table used like a ref                  |

## Effects

| Rule                            | Default | What it catches                                                                   |
| ------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `effect-needs-cleanup`          | warning | An effect creates a resource or task without cleanup                              |
| `no-discarded-cleanup`          | warning | A callback returns cleanup to something that ignores what its callback returns    |
| `no-unparented-instance`        | warning | An effect sets up a new Instance that is never parented, so it does nothing       |
| `no-derived-state-effect`       | warning | An effect copies a value into state that can be computed during render            |
| `no-self-updating-effect`       | warning | An effect updates state in a way that makes the effect run again                  |
| `no-snapshot-overwriting-edits` | warning | An effect resets state that handlers edit whenever a whole-store snapshot changes |
| `no-yield-in-effect`            | error   | An effect waits before it returns, which stops all of React until it resumes      |
| `no-unguarded-async-set-state`  | warning | A task or handler sets state after waiting without checking the effect is current |
| `no-parent-sync-effect`         | warning | An effect passes a prop straight back to the parent through a prop callback       |
| `no-state-relay-effect`         | warning | State only exists so an effect can pass it to another setter or callback          |
| Rule                                      | Default    | What it catches                                                                   |
| ----------------------------------------- | ---------- | --------------------------------------------------------------------------------- |
| `effect-needs-cleanup`                    | warning    | An effect creates a resource or task without cleanup                              |
| `no-derived-state-effect`                 | warning    | An effect copies a value into state that can be computed during render            |
| `no-self-updating-effect`                 | warning    | An effect updates state in a way that makes the effect run again                  |
| `no-snapshot-overwriting-edits`           | warning    | An effect resets state that handlers edit whenever a whole-store snapshot changes |
| `no-parent-sync-effect`                   | warning    | An effect passes a prop straight back to the parent through a prop callback       |
| `no-state-relay-effect`                   | warning    | State only exists so an effect can pass it to another setter or callback          |
| `no-layout-measurement-restarting-effect` | suggestion | A loop or tween restarts whenever a size or text measurement changes              |

## Correctness

| Rule                            | Default    | What it catches                                                                          |
| ------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| `parse-error`                   | error      | Doctor cannot parse the file                                                             |
| `no-set-state-in-render`        | warning    | A component calls its state setter during render without a condition                     |
| `no-mutating-state-updater`     | error      | A state updater changes the previous state table in place                                |
| `no-derived-state-in-updater`   | warning    | A state updater reads a value computed from its own state, which lags until render       |
| `no-setter-as-event-handler`    | error      | A setter is passed directly as a `React.Change` or `React.Event` handler                 |
| `no-ref-on-function-component`  | error      | A ref is passed to a function component that does not use `React.forwardRef`             |
| `no-call-component-as-function` | warning    | Code calls a component directly instead of creating an element                           |
| `no-create-binding-in-render`   | warning    | `createBinding` creates a new binding on each render                                     |
| `no-binding-getvalue-in-render` | warning    | Render reads a binding snapshot instead of subscribing, except for hook initialization   |
| `no-getvalue-in-binding-map`    | warning    | A binding map reads another binding with `getValue`, so it misses that binding's updates |
| `no-binding-as-value`           | warning    | A binding is used in arithmetic, comparisons, strings or value constructors              |
| `usememo-must-return`           | warning    | A `useMemo` callback has no value to return                                              |
| `no-direct-state-mutation`      | warning    | Code changes a state table in place                                                      |
| `no-ref-current-in-render`      | warning    | Render changes `ref.current`, beyond initialization and latest-value mirrors             |
| `no-create-context-in-render`   | error      | A component creates a new context during render                                          |
| `no-random-key`                 | error      | A child's key changes randomly between renders                                           |
| `no-yield-in-render`            | error      | Render yields execution                                                                  |
| `no-task-spawn-in-render`       | error      | Render schedules asynchronous work                                                       |
| `no-side-effects-in-render`     | error      | Render or a `useMemo` callback creates instances, subscribes, or changes external state  |
| `no-impure-read-in-render`      | warning    | Render reads the clock or live input, so the value only updates on an unrelated rerender |
| `memo-comparator-missing-prop`  | warning    | A `React.memo` comparator skips a prop the component reads, so changes to it are dropped |
| `no-prop-mutation`              | error      | A component changes its props                                                            |
| `no-element-mutation`           | error      | Code changes the props of an existing React element instead of cloning it                |
| `no-static-name-prop`           | warning    | A child uses a static `Name` prop instead of a child table key                           |
| `no-array-index-as-key`         | warning    | A child is keyed by its position in a list that gets filtered, sorted, or shifted        |
| `no-array-index-as-key`         | suggestion | A child uses its position in a changing list as its identity                             |
| `no-truncated-multivalue`       | warning    | `unpack(...)` or `...` before the end of a table or argument list keeps one value        |
| `or-default-after-arithmetic`   | warning    | An `or` default follows arithmetic or `..`, so it never applies                          |
| `no-imperative-write-to-managed-prop` | warning | Code writes a property through a ref that the element also sets as a changing prop |

## Performance

| Rule                                  | Default    | What it catches                                                                |
| ------------------------------------- | ---------- | ------------------------------------------------------------------------------ |
| `prefer-binding-over-state`           | warning    | Frequent external state updates only change properties that could use bindings |
| `prefer-binding-over-state-candidate` | off        | A state value might suit a binding, but its consumers need a closer look       |
| `rerender-unstable-memo-props`        | warning    | Fresh reference props can prevent a memoized child from skipping renders       |
| `rerender-high-frequency-state`       | warning    | Frame callbacks update state that rerenders an expensive component tree        |
| `no-expensive-binding-map`            | suggestion | A map of a binding that updates every frame loops or rebuilds sequences        |
| `rerender-unnecessary-usememo`        | warning    | `useMemo` caches a simple calculation                                          |
| `rerender-unnecessary-usecallback`    | warning    | Nothing uses the stable identity of a `useCallback` result                     |
| `rerender-static-discovery-in-render` | warning    | Render repeatedly looks up the same instance or module                         |
| `rerender-repeated-collection-scan`   | warning    | Render repeatedly scans the same collection                                    |
| `rerender-static-state`               | warning    | A state setter is never used                                                   |
| `rerender-functional-setstate`        | warning    | A deferred callback updates state from a captured old value                    |
| `rerender-lazy-state-init`            | warning    | Render repeats expensive work passed to `useState`                             |
| `rerender-lazy-ref-init`              | warning    | Render repeats expensive work passed to `useRef`                               |
| `rerender-state-only-in-handlers`     | warning    | Only callbacks read a state value                                              |
| `prefer-store-selector`               | warning    | A component reads a few fields of a hook that returns the whole store          |
| `unstable-context-value`              | warning    | A provider can receive a reference value created during render                 |

## Architecture

| Rule                             | Default | What it catches                                                  |
| -------------------------------- | ------- | ---------------------------------------------------------------- |
| `no-nested-component-definition` | warning | A component defines another component inside its render function |

## Roblox

| Rule                         | Default | What it catches                                      |
| ---------------------------- | ------- | ---------------------------------------------------- |
| `no-create-root-in-render`   | error   | A component creates a ReactRoblox root during render |
| `no-function-host-prop`      | error   | A host element sets a plain prop to a function       |
| `no-instance-as-event-value` | error   | A handler uses the Instance as the event value       |
| `no-false-host-prop`         | error   | A host prop is `condition and value` with no `or`, so it can become false |
| `cas-handler-return` | suggestion | A ContextActionService handler returns nothing, so it sinks the input |
| `cas-handler-cancel` | suggestion | An action handler treats Cancel as a release, and cleanup unbinding it runs the release |
