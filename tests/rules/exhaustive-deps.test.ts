import { expect } from "bun:test";
import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/exhaustive-deps", {
  valid: [
    {
      name: "a value only read through the call that is listed",
      code: dedent`
        local function Label(props)
          React.useEffect(function() print(tostring(props.id)) end, { tostring(props.id) })
          React.useEffect(function() print(math.floor(props.size.X)) end, { math.floor(props.size.X) })
        end
      `,
    },
    {
      name: "a call that gives plain text or a number can be listed",
      code: dedent`
        local function Component(props)
          React.useEffect(function()
            print(props.level)
          end, { props.level, tostring(props.level), tonumber(props.level) })
        end
      `,
    },
    {
      name: "recognizes aliases, assigned custom hooks, and memo-wrapped components",
      code: dedent`
        local ReplicatedStorage = game:GetService("ReplicatedStorage")
        local React = require(ReplicatedStorage.Client.Modules.React)
        local createElement = React.createElement
        local memo = React.memo
        local useEffect = React.useEffect
        local useThing = function(value)
          local state, setState = React.useState(value)
          React.useEffect(function() print(state) end, { state })
          return state, setState
        end
        local lowerCaseComponent = function(props) local value = useThing(props.value) return createElement("TextLabel", { Text = tostring(value) }) end
        local MemoComponent = memo(function(props) useEffect(function() print(props.name) end, { props }) return createElement(lowerCaseComponent, { value = 1 }) end)
        return MemoComponent
      `,
    },
    {
      name: "dependency analysis respects nested shadowing and hook bindings are scoped per function",
      code: dedent`
        local function FirstComponent()
          local ref = React.useRef(nil)
        end
        local function SecondComponent(props)
          local value = props.value
          local ref = props.externalRef
          React.useEffect(function()
            local function consume(value)
              print(value)
            end
            consume(1)
            print(props.title)
            print(ref.current)
          end, { props.title, ref.current })
        end
      `,
    },
    {
      name: "dependency analysis ignores generic and annotation-only type identifiers",
      code: dedent`
        local function useTypedMemo<T>(value: T)
          local callback = React.useCallback(function(nextValue: T): T return nextValue end, {})
          return React.useMemo(function(): T
            local copy = value :: T
            callback(copy)
            return copy
          end, { value, callback })
        end
      `,
    },
    {
      name: "dependency tables recognize immutable transparent aliases (Alias)",
      code: dedent`
        local React = require(script.Parent.React)
        local function Alias(props)
          local store = props.store
          React.useMemo(function() return props.store:getState() end, { store })
        end
      `,
    },
    {
      name: "dependency tables recognize immutable transparent aliases (AliasChain)",
      code: dedent`
        local React = require(script.Parent.React)
        local function AliasChain(props)
          local source = props
          local store = source.store
          React.useMemo(function() return props.store:getState() end, { store })
        end
      `,
    },
    {
      name: "dependency tables normalize transparent casts and optional false sentinels (Normalized)",
      code: dedent`
        local function Normalized(plugin: Plugin, menu: PluginMenu?)
          React.useEffect(function() print(plugin, menu) end, { (plugin :: any), menu or false })
        end
      `,
    },
    {
      name: "context memo includes its state dependency",
      code: dedent`
        local StableContext = React.createContext(nil)
        local function AdvancedValid(props)
          local count, setCount = React.useState(0)
          local contextValue = React.useMemo(function() return { count = count } end, { count })
          return React.createElement(StableContext.Provider, { value = contextValue })
        end
      `,
    },
    {
      name: "animation effect includes binding and setter dependencies",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function AdvancedValid(props)
          local animated, setAnimated = React.useBinding(0)
          React.useEffect(function()
            local connection = RunService.RenderStepped:Connect(function(dt) setAnimated(animated:getValue() + dt) end)
            return function() connection:Disconnect() end
          end, { animated, setAnimated })
        end
      `,
    },
    {
      name: "functional event updates do not need dependency tables",
      code: dedent`
        local function buildInitialItems()
          return {}
        end
        local function AdvancedValid(props)
          local count, setCount = React.useState(0)
          local items, setItems = React.useState(function() return buildInitialItems() end)
          local function onActivated()
            setCount(function(previous) return previous + 1 end)
            setItems(function(previous)
              local nextItems = table.clone(previous)
              nextItems[props.id] = props.value
              return nextItems
            end)
          end
          return React.createElement("TextButton", { Text = tostring(count) .. tostring(#items), [React.Event.Activated] = onActivated })
        end
      `,
    },
    {
      name: "dependency table contents: Complete",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query, props.category }
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
    },
    {
      name: "dependency table contents: Conditional",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          if props.enabled then dependencies = {} end
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
    },
    {
      name: "dependency table contents: Escaped",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          updateDependencies(dependencies)
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
    },
    {
      name: "dependency table contents: Mutated",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          table.insert(dependencies, props.category)
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
    },
    {
      name: "dependency table contents: Shadowed",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          do
            local dependencies = { props.query, props.category }
            React.useEffect(function() search(props.query, props.category) end, dependencies)
          end
        end
      `,
    },
    {
      name: "dependency table contents: Written",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          local alias = dependencies
          alias[2] = props.category
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
    },
    {
      name: "useCallback captured by a dependency hook is unobserved only when its captures are stable",
      files: {
        "Component.luau": dedent`
          local function Component(props)
            local open, setOpen = React.useState(false)
            local close = React.useCallback(function() setOpen(false) end, {})
            local notify = React.useCallback(function() props.onClose() end, { props.onClose })
            local reset = React.useCallback(function() setOpen(false) end, { setOpen })
            React.useEffect(function()
              if not props.visible then
                close()
                notify()
                reset()
              end
            end, { props.visible, notify })
          end
        `,
        "Plain.luau": dedent`
          local function Plain(props)
            local open, setOpen = React.useState(false)
            local close = function() setOpen(false) end
            local notify = function() props.onClose() end
            React.useEffect(function()
              if not props.visible then
                close()
                notify()
              end
            end, { props.visible, props.onClose })
          end
          return Plain
        `,
      },
    },
    {
      name: "type annotations in multi-name locals are not treated as declared names",
      code: dedent`
        local function Component()
          local value: Value, setValue = React.useState(0)
          local increment = React.useCallback(function() setValue(1) end, {})
          return React.createElement("TextButton", { Text = tostring(value), [React.Event.Activated] = increment })
        end
      `,
    },
    {
      name: "members of a value a hook memoizes once are stable, also through a table of hooks a module returns",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Flow = require(script.Parent.Flow)
          local useTween = Flow.useTween
          local function Component(props)
            local scale, setScale = useTween(0)
            local _, setOffset = Flow.useTween(0)
            local _, play = Flow.usePlay()
            React.useEffect(function()
              setScale(props.target)
              setOffset(props.target)
              play()
            end, { props.target })
            return React.createElement("UIScale", { Scale = scale })
          end
          return Component
        `,
        "Flow/init.luau": dedent`
          return {
            useTween = require(script.useTween),
            usePlay = require(script.usePlay),
          }
        `,
        "Flow/useTween.luau": dedent`
          local React = require(script.Parent.Parent.React)
          local function useTween(initial)
            local binding, setBinding = React.useBinding(initial)
            local controller = React.useMemo(function()
              return { start = function(value) setBinding(value) end }
            end, {})
            return binding, controller.start
          end
          return useTween
        `,
        "Flow/usePlay.luau": dedent`
          local Flow = require(script.Parent)
          local function usePlay()
            local value, start = Flow.useTween(0)
            local play = start
            return value, play
          end
          return usePlay
        `,
      },
    },
    {
      name: "hook results kept in a table, state without a setter, and locals built from listed varargs need no entry",
      code: dedent`
        local function useSound()
          local play = React.useCallback(function() end, {})
          return { play = play }
        end
        local function useMerged(...)
          local refs = table.pack(...)
          return React.useCallback(function(instance)
            for index = 1, refs.n do
              local ref = refs[index]
              ref.current = instance
            end
          end, { ... })
        end
        local function Component(props)
          local sounds = { click = useSound() }
          local cache = React.useState({})
          React.useEffect(function()
            sounds.click.play()
            print(cache[props.id])
          end, { props.id })
        end
      `,
    },
    {
      name: "custom hooks that hand an argument to React as dependencies are checked where they are called",
      code: dedent`
        local function useSignal(signal, callback, deps)
          React.useEffect(function()
            local connection = signal:Connect(callback)
            return function() connection:Disconnect() end
          end, deps)
        end
        local function Component(props)
          local count, setCount = React.useState(0)
          useSignal(props.signal, function() setCount(count + props.step) end, { count, props.step })
          useSignal(props.signal, function() setCount(count) end)
        end
      `,
    },
    {
      name: "a binding read in a callback, or mapped from another binding, needs no entry",
      code: dedent`
        local useAnimatedBinding = require(script.Parent.useAnimatedBinding)
        local function Component(props)
          local position = useAnimatedBinding(0)
          local base = React.useBinding(0)
          local mapped = base:map(function(value) return value + 1 end)
          local onStart = React.useCallback(function()
            print(position:getValue())
          end, {})
          local style = React.useMemo(function()
            return { ZIndex = mapped }
          end, {})
          return React.createElement("TextButton", { [React.Event.Activated] = onStart, ZIndex = style.ZIndex })
        end
      `,
    },
    {
      name: "a useCallback without a dependency table is followed like a local function",
      code: dedent`
        local function Component(props)
          local count, setCount = React.useState(0)
          local bump = React.useCallback(function()
            setCount(function(value) return value + 1 end)
          end)
          React.useEffect(function()
            local connection = props.signal:Connect(bump)
            return function() connection:Disconnect() end
          end, { props.signal })
          return React.createElement("TextLabel", { Text = tostring(count) })
        end
      `,
    },
    {
      name: "a listed local function covers what it captures, since it changes on every render",
      code: dedent`
        local function Component(props)
          local function show() print(props.value) end
          React.useEffect(function() show() end, { show })
        end
      `,
    },
    {
      name: "an expression in the dependency table covers the values it reads",
      code: dedent`
        local function Component(props)
          local current = props.queue[1]
          local empty = React.useMemo(function()
            return props.items == nil
          end, { props.items == nil })
          React.useEffect(function()
            if current then print(current.key) end
          end, { current and current.key })
          React.useEffect(function()
            print(if props.open then props.title else nil)
          end, { if props.open then props.title else nil })
        end
      `,
    },
    {
      name: "an object handed whole to a helper is covered by the members the table lists",
      code: dedent`
        local function onDrag(props, position)
          props.setRect(props.rect, position)
        end
        local function Component(props)
          local onDragged = React.useCallback(function(position)
            onDrag(props, position)
          end, { props.rect, props.setRect })
          return React.createElement("Frame", { [React.Event.InputChanged] = onDragged })
        end
      `,
    },
    {
      name: "the updater of a pair from a hook in another package is stable",
      code: dedent`
        local Motion = require(Packages.Motion)
        local function Component(props)
          local values, animate = Motion.useMotion(0)
          React.useEffect(function() animate(if props.open then 1 else 0) end, { props.open })
          return React.createElement("Frame", { Size = values })
        end
      `,
    },
    {
      name: "a hook read from an installed package proves that what it returns is stable",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Kit = require(script.Parent.Packages.Kit)
          local function Component(props)
            local position, moveTo, jumpTo = Kit.usePosition(0)
            React.useEffect(function()
              moveTo(props.target)
              jumpTo(props.target)
            end, { props.target })
            return React.createElement("Frame", { Position = position })
          end
          return Component
        `,
        "Packages/Kit.lua": dedent`
          return require(script.Parent._Index["acme_kit@1.0.0"]["kit"])
        `,
        "Packages/_Index/acme_kit@1.0.0/kit/init.luau": dedent`
          return { usePosition = require(script.usePosition) }
        `,
        "Packages/_Index/acme_kit@1.0.0/kit/usePosition.luau": dedent`
          local kit = script:FindFirstAncestor("kit")
          local Packages = kit.Parent
          local React = require(Packages.React)
          local useMover = require(kit.useMover)
          return function(initial)
            local position, setPosition = React.useBinding(initial)
            local moveTo = useMover(setPosition)
            return position, moveTo, setPosition
          end
        `,
        "Packages/_Index/acme_kit@1.0.0/kit/useMover.luau": dedent`
          local React = require(script.Parent.Parent.React)
          return function(onStep)
            local mover = React.useRef(nil)
            local move = React.useRef(nil)
            if not mover.current then
              mover.current = { onStep = onStep }
              move.current = function(goal) onStep(goal) end
            end
            return move.current :: (any) -> ()
          end
        `,
      },
    },
    {
      name: "joining a list lists what it holds",
      code: dedent`
        local function useProperties(names: { string }, onChange)
          return React.useCallback(function(instance)
            for _, name in names do onChange(instance[name]) end
          end, { table.concat(names, ","), onChange })
        end
      `,
    },
    {
      name: "self is the object a method component belongs to",
      code: dedent`
        local Store = {}
        function Store:useValue()
          local value, setValue = React.useState(0)
          React.useEffect(function()
            return self:listen(setValue)
          end, {})
          return value
        end
      `,
    },
  ],
  invalid: [
    {
      name: "a value also read outside the call that is listed",
      code: dedent`
        local function Label(props)
          React.useEffect(function() print(tostring(props.id), props.id) end, { tostring(props.id) })
        end
      `,
      errors: [{ line: 2 }],
    },
    {
      name: "writing a property needs its object, not the property",
      code: dedent`
        local function Component(props)
          local gui = props.gui
          React.useEffect(function()
            gui.Enabled = props.open
          end, { props.open })
        end
      `,
      errors: [{ line: 5, message: "React.useEffect dependency table is missing gui" }],
    },
    {
      name: "hooks aliased several at a time",
      code: dedent`
        local React = require(script.Parent.React)
        local useEffect, useState = React.useEffect, React.useState
        local function Component(props)
          local count = useState(0)
          useEffect(function() print(props.name, count) end, {})
        end
      `,
      errors: [{ line: 5 }],
    },
    {
      name: "a named callback is checked like an inline one",
      code: dedent`
        local function Component(props)
          local function connect()
            print(props.name)
          end
          React.useEffect(connect, {})
        end
      `,
      errors: [{ line: 5, message: /missing props\.name/ }],
    },
    {
      name: "a custom hook's forwarded dependency table must cover its callback, also when left out and defaulted to empty",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useSignal = require(script.Parent.useSignal)
          local useBindingEffect = require(script.Parent.useBindingEffect)
          local function Component(props)
            local visible, setVisible = React.useState(false)
            local health = React.useBinding(1)
            useSignal(props.died, function() setVisible(not visible) end, {})
            useSignal(props.died, function() setVisible(not visible) end)
            useBindingEffect(function(value) setVisible(value > props.limit) end, { health }, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "useSignal.luau": dedent`
          local React = require(script.Parent.React)
          local function useSignal(signal, callback, deps)
            React.useEffect(function()
              local connection = signal:Connect(callback)
              return function() connection:Disconnect() end
            end, deps or {})
          end
          return useSignal
        `,
        "useBindingEffect.luau": dedent`
          local React = require(script.Parent.React)
          local function useBindingEffect(callback, bindings, deps)
            React.useEffect(function()
              callback(bindings[1]:getValue())
            end, { unpack(bindings), unpack(deps or {}) })
          end
          return useBindingEffect
        `,
      },
      errors: [
        { line: 7, file: "Component.luau", message: "useSignal dependency table is missing visible" },
        {
          line: 8,
          file: "Component.luau",
          message: "useSignal dependency table is missing visible",
          help: "Pass { visible } as the third argument of useSignal",
        },
        { line: 9, file: "Component.luau", message: "useBindingEffect dependency table is missing props.limit" },
      ],
    },
    {
      name: "members of a ref's current value or of a memo with changing dependencies are not stable",
      code: dedent`
        local function useTween(initial)
          local controller = React.useMemo(function()
            return { start = function() print(initial) end }
          end, { initial })
          local latest = React.useRef({ start = function() end })
          return controller.start, latest.current.start
        end
        local function useMerged(...)
          local refs = table.pack(...)
          return React.useCallback(function()
            print(refs.n)
          end, {})
        end
        local function Component(props)
          local start, startLatest = useTween(props.initial)
          React.useEffect(function()
            start()
            startLatest()
          end, {})
        end
      `,
      errors: [
        { line: 12, message: "React.useCallback dependency table is missing refs.n" },
        { line: 19, message: "React.useEffect dependency table is missing start, startLatest" },
      ],
    },
    {
      name: "calling a function in the dependency table does not list the function",
      code: dedent`
        local function Component(props)
          local onChange = props.onChange
          React.useEffect(function()
            onChange()
          end, { onChange() })
        end
      `,
      errors: [{ line: 5, severity: "warning", message: /lists the result of onChange\(\)/ }],
    },
    {
      name: "calling a method in the dependency table does not list its receiver",
      code: dedent`
        local function Component(props)
          local store = props.store
          React.useEffect(function()
            print(store.items)
          end, { store:getVersion() })
        end
      `,
      errors: [
        { line: 5, message: /lists the result of store:getVersion\(\)/ },
        { line: 5, message: /missing props\.store/ },
      ],
    },
    {
      name: "chain through a call reports the value it starts from",
      code: dedent`
        local function Component(props)
          local plugin = props.plugin
          React.useEffect(function()
            plugin:GetMouse().Icon = ""
          end, {})
        end
      `,
      errors: [{ line: 5, message: "React.useEffect dependency table is missing plugin" }],
    },
    {
      name: "a hook read from an installed package proves that what it returns changes",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local usePosition = require(script.Parent.Packages.usePosition)
          local function Component(props)
            local position, setPosition = usePosition(props.start)
            React.useEffect(function() setPosition(props.target) end, { props.target })
            return React.createElement("Frame", { Position = position })
          end
          return Component
        `,
        "Packages/usePosition.lua": dedent`
          local React = require(script.Parent.React)
          return function(start)
            local position, set = React.useBinding(start)
            return position, function(target) set(target + start) end
          end
        `,
      },
      errors: [{ line: 5, file: "Component.luau", message: "React.useEffect is missing setPosition, which usePosition creates again on every render" }],
    },
    {
      name: "results of hooks whose source is unavailable are ordinary dependencies, unless they are the updater of a pair",
      code: dedent`
        local useDrag = require(script.Parent.useDrag)
        local useSpring = require(script.Parent.useSpring)
        local useDispatch = require(script.Parent.useDispatch)
        local function Component(props)
          local drag = useDrag()
          local value, setValue = useSpring()
          local dispatch = useDispatch()
          local width, setWidth
          if props.animated then
            width, setWidth = useSpring()
          end
          React.useEffect(function()
            drag.cancel()
            setValue(1)
            dispatch(value)
            setWidth(2)
          end, { value })
        end
      `,
      errors: [{ line: 17, severity: "warning", message: "React.useEffect dependency table is missing dispatch, drag.cancel" }],
    },
    {
      name: "a hook's source shows which returned values are created on every render",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useDrag = require(script.Parent.useDrag)
          local function Component(props)
            local drag = useDrag()
            React.useEffect(function()
              drag.cancel()
              drag.reset()
              drag.setActive(true)
              print(drag.active)
            end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "useDrag.luau": dedent`
          local React = require(script.Parent.React)
          local function useDrag()
            local active, setActive = React.useState(false)
            local function cancel()
              if active then setActive(false) end
            end
            local reset = React.useCallback(function() setActive(false) end, {})
            return { active = active, cancel = cancel, reset = reset, setActive = setActive }
          end
          return useDrag
        `,
      },
      errors: [
        { line: 10, file: "Component.luau", message: /is missing drag\.cancel, which useDrag creates again on every render/ },
        { line: 10, file: "Component.luau", message: "React.useEffect dependency table is missing drag.active" },
      ],
    },
    {
      name: "a hook's plain local value is not mistaken for module scope, even without React in its file",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useScaled = require(script.Parent.useScaled)
          local function Component(props)
            local scaled = useScaled(1)
            React.useEffect(function() print(scaled) end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "useScaled.luau": dedent`
          local useTheme = require(script.Parent.useTheme)
          local function useScaled(value)
            local theme = useTheme()
            local result = value * theme.scale
            return result
          end
          return useScaled
        `,
      },
      errors: [{ line: 5, file: "Component.luau", message: "React.useEffect dependency table is missing scaled" }],
    },
    {
      name: "a function that captures nothing reactive behaves the same from any render",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useLatest = require(script.Parent.useLatest)
          local useLatestAgain = require(script.Parent.useLatestAgain)
          local function Component(props)
            local run = useLatest(props.run)
            local again = useLatestAgain(props.run)
            React.useEffect(function()
              run()
              again()
            end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "useLatest.luau": dedent`
          local React = require(script.Parent.React)
          local function useLatest(callback)
            local ref = React.useRef(callback) :: { current: any }
            React.useEffect(function() ref.current = callback end)
            return function(...) return ref.current(...) end
          end
          return useLatest
        `,
        "useLatestAgain.luau": dedent`
          local useLatest = require(script.Parent.useLatest)
          local function useLatestAgain(callback)
            local run = useLatest(callback)
            return run
          end
          return useLatestAgain
        `,
      },
      errors: [],
    },
    {
      name: "a returned function that reaches a reactive value through another local goes stale",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useApi = require(script.Parent.useApi)
          local function Component(props)
            local api = useApi(props.onEnd)
            React.useEffect(function() api.cancel() end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "useApi.luau": dedent`
          local function useApi(onEnd)
            local function finish() onEnd() end
            local function cancel() finish() end
            return { cancel = cancel }
          end
          return useApi
        `,
      },
      errors: [{ line: 5, file: "Component.luau", message: /is missing api\.cancel, which useApi creates again on every render/ }],
    },
    {
      name: "a hook in the same file is followed the same way",
      code: dedent`
        local function useCounter()
          local count, setCount = React.useState(0)
          return count, setCount
        end
        local function Component()
          local count, setCount = useCounter()
          React.useEffect(function()
            setCount(count)
          end, {})
        end
      `,
      errors: [{ line: 9, message: "React.useEffect dependency table is missing count" }],
    },
    {
      name: "dependency analysis resolves shadowed module locals inside initializers without hiding later reactive reads",
      code: dedent`
        local React = require(script.Parent.React)
        local catalog = require(script.Parent.Catalog)
        local function Component(props)
          local catalog = React.useMemo(function() return catalog[props.id] end, { props.id })
          React.useEffect(function() consume(catalog) end, {})
        end
      `,
      errors: [
        { line: 5, column: 52, message: "React.useEffect dependency table is missing catalog" },
      ],
    },
    {
      name: "effect omits captured state",
      code: dedent`
        local function Component(props)
          local count, setCount = React.useState(0)
          React.useEffect(function() print(count) end, {})
        end
      `,
      errors: [
        { line: 3, column: 48, message: "React.useEffect dependency table is missing count" },
      ],
    },
    {
      name: "effect omits a captured prop",
      code: dedent`
        local function Component(props)
          React.useEffect(function() print(props.title) end, {})
        end
      `,
      errors: [
        { line: 2, column: 54, message: "React.useEffect dependency table is missing props.title" },
      ],
    },
    {
      name: "dependency tables recognize immutable transparent aliases (DerivedValue)",
      code: dedent`
        local React = require(script.Parent.React)
        local function DerivedValue(props)
          local hasStore = props.store ~= nil
          React.useMemo(function() return props.store end, { hasStore })
        end
      `,
      errors: [
        { line: 4, column: 52, message: "React.useMemo dependency table is missing props.store" },
      ],
    },
    {
      name: "dependency tables recognize immutable transparent aliases (MutableAlias)",
      code: dedent`
        local React = require(script.Parent.React)
        local function MutableAlias(props)
          local store = props.store
          store = props.otherStore
          React.useMemo(function() return props.store:getState() end, { store })
        end
      `,
      errors: [
        { line: 5, column: 63 },
      ],
    },
    {
      name: "dependency tables normalize transparent casts and optional false sentinels (UnsafeFallback)",
      code: dedent`
        local function UnsafeFallback(value, fallback)
          React.useEffect(function() print(value) end, { value or fallback })
        end
      `,
      errors: [
        { line: 2, column: 48, message: "React.useEffect dependency table is missing value" },
      ],
    },
    {
      name: "dependency analysis excludes mutable Roblox leaf values, refs, and bindings while keeping reactive identity",
      code: dedent`
        local function DependencyReactivity(props)
          local ref = React.useRef(nil)
          local binding = React.useBinding(0)
          local numberValue = React.useMemo(function() return Instance.new("NumberValue") end, {})
          React.useEffect(function()
            print(ref.current)
            print(binding:getValue())
            print(numberValue.Value)
            numberValue.Changed:Connect(function() print(numberValue.Value) end)
            print(props.Instance.CFrame)
            print(props.value)
            return function() numberValue:Destroy() end
          end, {})
        end
      `,
      errors: [
        { line: 13, column: 8, message: "React.useEffect dependency table is missing props.Instance, props.value" },
      ],
    },
    {
      name: "a property read depends on the Instance only when the code shows it is one",
      code: dedent`
        local function useSync(target, props: { panel: Frame, frame: { Position: number } })
          React.useEffect(function()
            print(target:IsA("Frame") and target.Position, props.panel.Position, props.frame.Position)
          end, {})
        end
      `,
      errors: [
        { line: 4, column: 8, message: "React.useEffect dependency table is missing props.frame.Position, props.panel, target" },
      ],
    },
    {
      name: "dynamic unpack dependency tables are reported as partial-analysis suggestions",
      code: dedent`
        local function useDynamicEffect(callback, bindings)
          React.useEffect(function() callback(bindings) end, { unpack(bindings.list) })
        end
        local function DependencyConfidence(props)
          local memoizedValue = React.useMemo(function() return props.value * 2 end, { props.value })
          local memoizedCallback = React.useCallback(function() print(props.enabled) end, { props.enabled })
          React.useEffect(function()
            print(memoizedValue)
            memoizedCallback()
          end, { props.value, props.enabled })
          React.useEffect(function() print(memoizedValue) end, {})
          local derivedValue = props.value or 0
          local isComplete = props.count >= props.total
          local h, s = props.color:ToHSV()
          React.useEffect(function() print(derivedValue, h, s) end, { props.value, props.color })
          React.useEffect(function() print(isComplete) end, { props.count })
        end
        return {
          useDynamicEffect = useDynamicEffect,
          DependencyConfidence = DependencyConfidence,
        }
      `,
      errors: [
        { line: 2, column: 54, message: "React.useEffect builds its dependency table with unpack(...)", severity: "suggestion" },
        { line: 10, column: 8, message: "React.useEffect does not list memoizedCallback, memoizedValue", severity: "suggestion" },
        { line: 11, column: 56, message: "React.useEffect dependency table is missing memoizedValue", severity: "warning" },
        { line: 16, column: 53, message: "React.useEffect dependency table is missing props.total (from isComplete)", severity: "warning" },
      ],
    },
    {
      name: "dependency table contents: Alias",
      code: dedent`
        local React = require(script.Parent.React)
        local function Component(props)
          local dependencies = { props.query }
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
      errors: [
        { line: 4, column: 71, message: "React.useEffect dependency table is missing props.category" },
      ],
    },
    {
      name: "dependency table contents: Chain",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          local alias = (dependencies :: { any })
          React.useEffect(function() search(props.query, props.category) end, alias)
        end
      `,
      errors: [
        { line: 4, column: 71 },
      ],
    },
    {
      name: "dependency table contents: Inline",
      code: dedent`
        local function Component(props)
          React.useEffect(function() search(props.query, props.category) end, { props.query })
        end
      `,
      errors: [
        { line: 2, column: 71 },
      ],
    },
    {
      name: "dependency table contents: Memo",
      code: dedent`
        local function Component(props)
          local producerDependencies = { props.query }
          local result = React.useMemo(function() return transform(props.query) end, producerDependencies)
          local dependencies = { props.query }
          React.useEffect(function() consume(result) end, dependencies)
        end
      `,
      errors: [
        { line: 5, column: 51, message: "React.useEffect does not list result", severity: "suggestion" },
      ],
    },
    {
      name: "dependency table contents: Reassigned",
      code: dedent`
        local function Component(props)
          local dependencies = {}
          dependencies = { props.query }
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
      errors: [
        { line: 4, column: 71 },
      ],
    },
    {
      name: "dependency table contents: Reused",
      code: dedent`
        local function Component(props)
          local dependencies = { props.query }
          React.useCallback(function() return props.query end, dependencies)
          React.useEffect(function() search(props.query, props.category) end, dependencies)
        end
      `,
      errors: [
        { line: 4, column: 71 },
      ],
    },
    {
      name: "a module that returns an unnamed hook function is followed like a named one",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useLatch = require(script.Parent.useLatch)
          local function Component(props)
            local active, toggle, bump = useLatch()
            React.useEffect(function()
              toggle(true)
              bump()
            end, {})
            return React.createElement("Frame", { Visible = active })
          end
          return Component
        `,
        "useLatch.luau": dedent`
          local React = require(script.Parent.React)
          return function()
            local active, setActive = React.useState(false)
            local toggle = React.useCallback(function(value) setActive(value) end, { setActive })
            local function bump() setActive(not active) end
            return active, toggle, bump
          end
        `,
      },
      errors: [{ line: 8, file: "Component.luau", message: /is missing bump, which useLatch creates again on every render/ }],
    },
    {
      name: "a value reached through a derived local or a helper names that local",
      code: dedent`
        local function Component(props)
          local open = props.selected ~= "" and not props.hidden
          local function report() print(props.id) end
          React.useEffect(function()
            if open then report() end
          end, { props.selected })
        end
      `,
      errors: [{ line: 6, message: "React.useEffect dependency table is missing props.hidden (from open), props.id (from report)" }],
    },
    {
      name: "the preview adds missing values to the table from the code",
      code: dedent`
        local function Component(props)
          React.useEffect(function() print(props.id) end, {})
          React.useEffect(function() print(props.id, props.name) end, { props.id })
          React.useEffect(function() print(props.id, props.name) end, {
            props.id,
          })
          React.useEffect(function() print(props.id, props.name) end, { props.id --[[ kept ]] })
        end
      `,
      errors: [
        { line: 2, fixPreview: expect.objectContaining({ kind: "review", before: "{}", after: "{ props.id }" }) },
        { line: 3, fixPreview: expect.objectContaining({ before: "{ props.id }", after: "{ props.id, props.name }" }) },
        { line: 4, fixPreview: expect.objectContaining({ after: "{\n    props.id,\n    props.name,\n  }" }) },
        { line: 7, fixPreview: undefined },
      ],
    },
  ],
});
