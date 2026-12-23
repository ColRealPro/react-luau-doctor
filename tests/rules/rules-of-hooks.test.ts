import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/rules-of-hooks", {
  valid: [
    {
      name: "actions on objects from context, props, a service locator or an unknown module",
      code: dedent`
        local Services = require(script.Parent.Unknown)
        local function Slot(props)
          local inventory = React.useContext(InventoryContext)
          local controller = props.controller
          return React.createElement("TextButton", {
            [React.Event.Activated] = function()
              inventory.useItem(props.id)
              controller:useItem(props.id)
              props.hotbar.useSlot(1)
              Services.Get("Inventory"):useItem(props.id)
              Services:useItem(props.id)
            end,
          })
        end
      `,
    },
    {
      name: "a component written inline in createElement can use hooks",
      code: dedent`
        local children = {
          Input = React.createElement(function()
            local value, setValue = React.useState("")
            return React.createElement("TextBox", { Text = value, PlaceholderText = setValue })
          end),
        }
        return function()
          return React.createElement("Frame", {}, children)
        end
      `,
    },
    {
      name: "a loop over values fixed while the module loads runs the same hooks every render",
      code: dedent`
        local Definitions = require(script.Parent.Definitions)
        local KEYS = Definitions.list()
        local slots = 0
        for _, size in { 2, 4 } do
          slots = math.max(slots, size)
        end
        local function Component(props)
          for index = 1, slots do
            React.useMemo(function() return props.items[index] end, { props.items, index })
          end
          for _, key in KEYS do
            React.useMemo(function() return props.items[key] end, { props.items, key })
          end
          return nil
        end
      `,
    },
    {
      name: "a table function nothing here calls may be rendered by whoever reads the table",
      code: dedent`
        return function(controls)
          return {
            controls = controls,
            story = function(props)
              local value = React.useMemo(function() return props.value end, { props.value })
              return value
            end,
          }
        end
      `,
    },
    {
      name: "actions named like hooks in modules without hooks, and callbacks from props",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Inventory = require(script.Parent.Inventory)
          local useAbility = require(script.Parent.useAbility)
          local function run(abilities)
            for _, ability in abilities do useAbility(ability) end
          end
          local function Component(props)
            return React.createElement("TextButton", {
              [React.Event.Activated] = function()
                Inventory:useItem(props.id)
                props.useItem(props.id)
                run(props.abilities)
              end,
            })
          end
          return Component
        `,
        "Inventory.luau": dedent`
          local Inventory = {}
          function Inventory:useItem(id) print(id) end
          return Inventory
        `,
        "useAbility.luau": dedent`
          return function(ability) print(ability) end
        `,
      },
    },
    {
      name: "actions named like hooks in a table from the same file",
      code: dedent`
        local Inventory = {}
        function Inventory:useItem(id) print(id) end
        local function Component(props)
          return React.createElement("TextButton", {
            [React.Event.Activated] = function() Inventory:useItem(props.id) end,
          })
        end
      `,
    },
    {
      name: "anonymous callbacks outside a component decide their own caller, as renderHook does",
      code: dedent`
        local result = renderHook(function()
          return React.useState(0)
        end)
      `,
    },
    {
      name: "accepts binding-driven animation with owned cleanup",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function GoodCounter()
          local animatedCount, setAnimatedCount = React.useBinding(0)
          React.useEffect(function()
            local connection = RunService.RenderStepped:Connect(function(dt) setAnimatedCount(animatedCount:getValue() + dt) end)
            return function() connection:Disconnect() end
          end, { animatedCount, setAnimatedCount })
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
        local lowerCaseComponent = function(props: { value: number }) local value = useThing(props.value) return createElement("TextLabel", { Text = tostring(value) }) end
        local MemoComponent = memo(function(props: { name: string })
          useEffect(function() print(props.name) end, { props })
          return createElement(lowerCaseComponent, { value = 1 })
        end)
        return MemoComponent
      `,
    },
    {
      name: "handles large-codebase React-Luau patterns without known false positives",
      code: dedent`
        export type Props = { binding: typeof(React.useBinding(0)) }
        local RunService = game:GetService("RunService")
        return function(props: Props)
          local position, setPosition = React.useState(UDim2.fromScale(0, 0))
          React.useEffect(function()
            local connection
            connection = RunService.Heartbeat:Connect(function()
              setPosition(UDim2.fromOffset(1, 1))
              setPosition(UDim2.fromOffset(2, 2))
              local count = 10
              count += 1
            end)
            return function() connection:Disconnect() end
          end, {})
        end
      `,
    },
    {
      name: "rules of hooks accepts iteration over a directly exported static module table",
      files: {
        "Component.luau": dedent`
          local Config = require(script.Parent.Config)
          local function Component()
            local values = {}
            for name, initial in Config.Items do
              local value = React.useState(initial)
              values[name] = value
            end
          end
        `,
        "Config.luau": dedent`
          return {
            Items = {
              First = 1,
              Second = 2,
            },
          }
        `,
      },
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Direct)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Ipairs)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          for i, buttonData in ipairs(BUTTONS) do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Pairs)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          for i, buttonData in pairs(BUTTONS) do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
    },
    {
      name: "capitalized Use calls that are not hook modules are plain calls",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local UseItem = require(script.Parent.UseItem)
          local function Component(props)
            local onActivated = React.useCallback(function()
              UseItem(props.item)
              props.inventory.UseItem(props.item)
              props.inventory:UseItem(props.item)
            end, { props.item })
            return React.createElement("TextButton", { [React.Event.Activated] = onActivated })
          end
          return Component
        `,
        "UseItem.luau": dedent`
          local function UseItem(item)
            item.used = true
          end
          return UseItem
        `,
      },
    },
    {
      name: "rules of hooks ignores an early return guarded only by an impossible nil check on a non-optional parameter",
      code: dedent`
        local function useThing(modifier: React.Binding<number>)
          if not modifier then
            return nil
          end
          return React.useCallback(function() return modifier end, { modifier })
        end
        local function useFlag(enabled: boolean)
          if enabled == nil then
            return nil
          end
          return React.useState(enabled)
        end
      `,
    },
    {
      name: "rules of hooks accepts parameter-controlled hook modes when every call site uses a stable mode",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component()
            local first = useObservedValue(true)
            local second = useObservedValue(false)
            local third = useObservedValue()
            return React.createElement("Frame", { Name = tostring(first) .. tostring(second) .. tostring(third) })
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(binding: boolean?)
            local value
            if binding then
              value = React.useBinding(0)
            else
              value = React.useState(0)
            end
            return value
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks leaves an unknown prop-controlled custom-hook mode unreported",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component(props)
            local value = useObservedValue(props.binding)
            return React.createElement("Frame", { Name = tostring(value) })
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(binding: boolean?)
            local value
            if binding then
              value = React.useBinding(0)
            else
              value = React.useState(0)
            end
            return value
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks leaves an uncalled parameter-controlled hook unreported",
      code: dedent`
        local function useObservedValue(binding: boolean?)
          if binding then
            return React.useBinding(0)
          end
          return React.useState(0)
        end
        return useObservedValue
      `,
    },
    {
      name: "rules of hooks does not assume an options-table prop changes without evidence",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component(props)
            local value = useObservedValue({ binding = props.binding })
            return React.createElement("Frame", { Name = tostring(value) })
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(options)
            if options.binding then
              return React.useBinding(0)
            end
            return React.useState(0)
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks keeps unresolved options-table mode properties unknown",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component(props)
            local options = props.options
            local value = useObservedValue(options)
            return React.createElement("Frame", { Name = tostring(value) })
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(options)
            if options.binding then
              return React.useBinding(0)
            end
            return React.useState(0)
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ComponentProp)",
      code: dedent`
        local function Component(props)
          consume()
          local function Child()
            React.useState(0)
          end
          consume(React.createElement(Wrapper, { component = Child }))
          register(Child)
        end
      `,
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (Conditions)",
      code: dedent`
        local function Component(props)
          consume()
          if React.useState(false) then consume() end
          local choice = if React.useState(false) then 1 else 0
          for i = React.useState(0), 2 do consume() end
        end
      `,
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ElseIfEquivalent)",
      code: dedent`
        local function Component(props)
          consume()
          if props.first then
            React.useState(0)
          elseif props.second then
            React.useState(1)
          else
            React.useState(2)
          end
        end
      `,
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ForwardRef)",
      code: dedent`
        local function Component(props)
          consume()
          local Child = React.forwardRef(function() React.useState(0) end)
          consume(React.createElement(Child))
        end
      `,
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (InlineEquivalent)",
      code: dedent`
        local function Component(props)
          consume()
          local value = if props.enabled then React.useState(0) else React.useState(1)
        end
      `,
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (MemoComponent)",
      code: dedent`
        local function Component(props)
          consume()
          local Child = React.memo(function() React.useState(0) end)
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "rules of hooks accepts module-invariant conditions",
      code: dedent`
        local isLegacy = getLegacyMode()
        local function useThing()
          if isLegacy then
            return React.useState(0)
          else
            return React.useBinding(0)
          end
        end
      `,
    },
    {
      name: "rules of hooks accepts engine flags and compound invariant conditions",
      code: dedent`
        local RunService = game:GetService("RunService")
        local FFlagDefined = game:DefineFastFlag("Defined", false)
        local FIntVariant = game:DefineFastInt("Variant", 0)
        local function Component(props)
          if game:GetFastFlag("Enabled") then React.useState(0) end
          if game:GetEngineFeature("Feature") then React.useState(1) end
          if not RunService:IsStudio() or (FFlagDefined and FIntVariant ~= 0) then React.useState(4) end
          local value = if FFlagDefined == false then React.useMemo(function() return {} end, {}) else nil
          local other = FFlagDefined and not RunService:IsStudio() and React.useRef(nil)
        end
      `,
    },
    {
      name: "rules of hooks accepts functions whose code only returns values fixed at load",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Settings = require(script.Parent.Settings)
          local isShopOpen = Settings.isShopOpen
          local isReady = require(script.Parent.isReady)
          local limit = 3
          local function hasLimit() return limit > 0 end
          local function Component(props)
            local ready = isReady()
            if hasLimit() then React.useState(0) end
            if isShopOpen() then React.useState(1) end
            if Settings.isMapOpen() and Settings.isOpen("Trade") then React.useState(2) end
            if ready then React.useState(3) end
            return React.createElement("Frame")
          end
          return Component
        `,
        "isReady.luau": dedent`
          local root = script.Parent
          local isMapOpen = require(root.Settings).isMapOpen
          local RunService = game:GetService("RunService")
          return function()
            if RunService:IsStudio() then return true end
            return isMapOpen() and game:GetFastFlag("Ready")
          end
        `,
        "Settings.luau": dedent`
          local reader = require(script.Parent.reader)
          local function isOpen(name) return game:GetFastFlag(name) end
          return { isShopOpen = reader("ShopOpen", false), isMapOpen = reader("MapOpen"), isOpen = isOpen }
        `,
        "reader.luau": dedent`
          local function reader(name: string, default: boolean?): () -> boolean
            local success = pcall(function() game:DefineFastFlag(name, default or false) end)
            if not success then
              return function() return name:match("^Debug") == nil end
            end
            return function() return success and game:GetFastFlag(name) end
          end
          return reader
        `,
      },
    },
    {
      name: "rules of hooks treats module locals assigned while the module loads as invariant",
      code: dedent`
        local FFlagChosen = false
        if game:GetEngineFeature("Feature") then
          FFlagChosen = game:GetFastFlag("Chosen")
        end
        local function getMode() return 1 end
        local function Component(props)
          if FFlagChosen then React.useState(0) end
          if getMode then React.useState(1) end
        end
      `,
    },
    {
      name: "rules of hooks ignores local use helpers that call no hooks",
      code: dedent`
        local function useFormatted(value)
          return string.format("%d", value)
        end
        local function Component(props)
          local function useValue(key)
            return props.store and props.store[key] or nil
          end
          local function useLabel(key)
            return useFormatted(useValue(key))
          end
          local current = props.spectating and useValue("Server") or useValue("Local")
          if props.labelled then useLabel("Name") end
          return React.createElement("TextButton", {
            [React.Event.Activated] = function() useValue("Clicked") end,
          })
        end
      `,
    },
    {
      name: "rules of hooks accepts equivalent built-in hook topology across branches",
      code: dedent`
        local function Component(props)
          local value
          if props.alternate then
            value = React.useState(1)
          else
            value = React.useState(2)
          end
        end
      `,
    },
    {
      name: "rules of hooks accepts the same custom hooks in the same order across branches",
      code: dedent`
        local React = require(script.Parent.React)
        local useDelay = require(script.Parent.useDelay)
        local function Component(props)
          local value, setValue
          if props.secondary then
            value, setValue = useDelay(0.1, 0.2)
            Hooks.useTracker(props.id)
          else
            value, setValue = useDelay(0.6, 0.7)
            Hooks.useTracker(nil)
          end
          local label = if props.short then useDelay(1) else useDelay(2)
        end
      `,
    },
    {
      name: "rules of hooks does not propagate topology sensitivity when both custom-hook branches use the same built-in hooks",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component()
            local binding, setBinding = React.useState(true)
            local value = useObservedValue(binding)
            React.useEffect(function() setBinding(false) end, {})
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(binding: boolean?)
            if binding then
              return React.useState(1)
            else
              return React.useState(2)
            end
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks accepts stable modes for an anonymously exported custom hook",
      files: {
        "Component.luau": dedent`
          local useScale = require(script.Parent.useScale)
          local function Component()
            local scale = useScale(1, true)
            return React.createElement("Frame", { Size = scale })
          end
        `,
        "useScale.luau": dedent`
          return function(scale: number?, useBinding: boolean?)
            local value = scale or 1
            if useBinding then
              value = React.useBinding(value)
            end
            return value
          end
        `,
      },
    },
    {
      name: "rules of hooks follows a normalized local mode derived from a stable call-site argument",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component()
            local value = useObservedValue()
            return React.createElement("Frame", { Name = tostring(value) })
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(state: boolean?)
            local useStateValue = if state == nil then true else state
            local value
            if useStateValue then
              value = React.useState(0)
            else
              value = React.useBinding(0)
            end
            return value
          end
          return useObservedValue
        `,
      },
    },
    {
      name: "rules of hooks accepts hook loops over an empty-dependency captured table passed through a local helper",
      code: dedent`
        local React = require(script.Parent.React)
        local useBinding = React.useBinding
        local useMemo = React.useMemo
        local function getStateContainer(defaults)
          local values = {}
          for name, initial in defaults do
            local binding = useBinding(initial)
            values[name] = binding
          end
          return values
        end
        local function useGroupValues(defaults)
          local capturedDefaults = useMemo(function() return defaults end, {})
          return getStateContainer(capturedDefaults)
        end
      `,
    },
    {
      name: "rules of hooks accepts fields of load-time module tables that nothing can rewrite (StableComponent)",
      files: {
        "StableComponent.luau": dedent`
          local Flags = require(script.Parent.Flags)
          local function Component(props)
            local value = if Flags.enabled then React.useMemo(function() return { size = props.size } end, { props.size }) else nil
            if not Flags.other then
              return nil
            end
            local count = React.useState(0)
          end
        `,
        "Flags.luau": dedent`
          local getFlag = require(script.Parent.getFlag)
          return {
            enabled = getFlag("Enabled"),
            other = getFlag("Other"),
          }
        `,
        "Package.luau": dedent`
          local Package = { Flags = require(script.Parent.Flags) }
          Package.Utility = { Flags = require(script.Parent.Flags), other = 1 }
          return Package
        `,
        "Reexport.luau": dedent`
          return require(script.Parent.Flags)
        `,
      },
    },
    {
      name: "hook expression: local left = React.useState(0) and props.enabled",
      code: dedent`
        local function Component(props)
          local left = React.useState(0) and props.enabled
        end
      `,
    },
    {
      name: "hook expression: local sum = React.useState(0) + props.offset",
      code: dedent`
        local function Component(props)
          local sum = React.useState(0) + props.offset
        end
      `,
    },
    {
      name: "hook expression: local stable = enabled and React.useState(0)",
      code: dedent`
        local enabled = getMode()
        local function Component(props)
          local stable = enabled and React.useState(0)
        end
      `,
    },
    {
      name: "project-proven non-React use APIs can be conditional",
      files: {
        "MatterSystem.luau": dedent`
          local React = require(script.Parent.React)
          local useMatterReact = require(script.Parent.useMatterReact)
          local function Child()
            return React.createElement("Frame")
          end
          local function mySystem(enabled)
            if enabled then
              useMatterReact({ Child = Child })
            end
          end
        `,
        "useMatterReact.luau": dedent`
          local Matter = require(script.Parent.Matter)
          local function cleanup(storage)
          end
          local function useMatterReact(discriminator)
            local storage = Matter.useHookState(discriminator, cleanup)
            return storage
          end
          return useMatterReact
        `,
      },
    },
    {
      name: "direct scans of non-React use APIs are valid",
      code: dedent`
        local Matter = require(script.Parent.Matter)
        local function cleanup(storage)
        end
        local function useMatterReact(discriminator)
          local storage = Matter.useHookState(discriminator, cleanup)
          return storage
        end
      `,
    },
    {
      name: "a component stored on a table field inside a factory and rendered by its path is a component",
      code: dedent`
        local function createPage()
          local page = {}
          page.Body = function(props)
            local open, setOpen = React.useState(false)
            return React.createElement("TextButton", { Text = tostring(open) })
          end
          page.element = React.createElement(page.Body, {})
          return page
        end
        return createPage
      `,
    },
    {
      name: "hooks stored on a table",
      code: dedent`
        local Hooks = {
          useOpen = function()
            return React.useState(false)
          end,
        }
        Hooks.useCount = function(start)
          local count = React.useState(start)
          return count
        end
        return Hooks
      `,
    },
  ],
  invalid: [
    {
      name: "loops over bounds and lists that change after the module loads, and a hook in a handler table",
      code: dedent`
        local players = require(script.Parent.Roster)
        local count = 0
        game.Players.PlayerAdded:Connect(function() count += 1 end)
        local function makeActions()
          return { click = function() print(React.useContext(Theme)) end }
        end
        local actions = makeActions()
        local function List()
          for i = 1, count do
            React.useState(i)
          end
          for _, player in players do
            React.useState(player)
          end
          return React.createElement("TextButton", { [React.Event.Activated] = actions.click })
        end
      `,
      errors: [{ line: 5 }, { line: 10 }, { line: 13 }],
    },
    {
      name: "a hook read from an unknown module",
      code: dedent`
        local Hooks = require(script.Parent.Unknown)
        local function Slot(props)
          return React.createElement("TextButton", {
            [React.Event.Activated] = function() Hooks.useItem(props.id) end,
          })
        end
      `,
      errors: [{ line: 4 }],
    },
    {
      name: "a loop over a module table that a function changes",
      code: dedent`
        local KEYS = require(script.Parent.Definitions).list()
        local function add(key)
          table.insert(KEYS, key)
        end
        local function Component(props)
          for _, key in KEYS do
            React.useMemo(function() return props.items[key] end, { props.items, key })
          end
          return React.createElement("Frame", { onClick = add })
        end
      `,
      errors: [{ line: 7, column: 5 }],
    },
    {
      name: "a table function called as a helper",
      code: dedent`
        local function build()
          local helpers = {
            read = function()
              return React.useState(0)
            end,
          }
          return helpers.read()
        end
        return build
      `,
      errors: [{ line: 4, column: 14 }],
    },
    {
      name: "a hook on a table of hooks called in a handler",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Hooks = require(script.Parent.Hooks)
          local function Component()
            return React.createElement("TextButton", {
              [React.Event.Activated] = function() Hooks.useCount() end,
            })
          end
          return Component
        `,
        "Hooks.luau": dedent`
          local React = require(script.Parent.React)
          local Hooks = {}
          function Hooks.useCount() return React.useState(0) end
          return Hooks
        `,
      },
      errors: [{ line: 5, file: "Component.luau" }],
    },
    {
      name: "a hook stored on a table follows the rules too",
      code: dedent`
        local Hooks = {}
        Hooks.useCount = function(start)
          if not start then return 0 end
          local count = React.useState(start)
          return count
        end
        return Hooks
      `,
      errors: [{ line: 4, message: /after an early return/ }],
    },
    {
      name: "hooks in callbacks inside a component are still reported",
      code: dedent`
        local function Component()
          React.useEffect(function()
            React.useState(0)
          end, {})
        end
      `,
      errors: [{ line: 3, message: "Hook React.useState is called inside a callback passed to React.useEffect" }],
    },
    {
      name: "a hook module imported under a capitalized Use name is still a hook",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local UseCount = require(script.Parent.UseCount)
          local function Component(props)
            local items = React.useMemo(function()
              return UseCount(props.start)
            end, { props.start })
            return React.createElement("TextLabel", { Text = tostring(items) })
          end
          return Component
        `,
        "UseCount.luau": dedent`
          local React = require(script.Parent.React)
          local function useCount(start)
            local count = React.useState(start)
            return count
          end
          return useCount
        `,
      },
      errors: [{ line: 5, message: "Hook UseCount is called inside a callback passed to React.useMemo" }],
    },
    {
      name: "hooks with no enclosing component or hook keep the outside message",
      code: dedent`
        local value = React.useState(0)
        local function Component()
          return React.createElement("Frame")
        end
      `,
      errors: [{ line: 1, message: "Hook React.useState is called outside a React component or custom hook" }],
    },
    {
      name: "hook inside a conditional branch",
      code: dedent`
        local function Component(props)
          if props.enabled then
            React.useEffect(function() print(props.title) end, {})
          end
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Hook React.useEffect is inside an if statement, so some renders skip it" },
      ],
    },
    {
      name: "early returns guarded by parameters whose types allow falsy values are reported",
      code: dedent`
        type Flag = boolean?
        local function useEnabled(enabled: boolean)
          if not enabled then
            return 0
          end
          return React.useState(0)
        end
        local function useLimit(limit: number | false)
          if not limit then
            return 0
          end
          return React.useState(limit)
        end
        local function useAliased(flag: Flag)
          if not flag then
            return 0
          end
          return React.useState(0)
        end
        local function useValue<T>(value: T, raw: any)
          if value == nil or raw == nil then
            return 0
          end
          return React.useState(value)
        end
      `,
      errors: [
        { line: 6, message: /after an early return/ },
        { line: 12, message: /after an early return/ },
        { line: 18, message: /after an early return/ },
        { line: 24, message: /after an early return/ },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Alias)",
      code: dedent`
        local React = require(script.Parent.React)
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          local alias = BUTTONS
          alias[1] = nil
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 7, column: 5, message: "Hook React.useCallback is inside a for statement, so the number of calls can change between renders" },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Escape)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          mutate(BUTTONS)
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Insert)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          table.insert(BUTTONS, props.item)
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Mutated)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          BUTTONS[1] = nil
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Reassigned)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          BUTTONS = props.items
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks accepts private module literal loops and keeps unsafe sources flagged (Shadowed)",
      code: dedent`
        local BUTTONS = { { name = "Decks" }, { name = "Loadout" } }
        local function Component(props)
          local BUTTONS = props.items
          for i, buttonData in BUTTONS do
            React.useCallback(function() return buttonData end, { buttonData })
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks still reports loops whose collection shape is runtime-dependent",
      code: dedent`
        local function Component(props)
          for _, initial in props.items do
            React.useState(initial)
          end
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Hook React.useState is inside a for statement, so the number of calls can change between renders", fixPreview: {"kind":"pattern","before":"for _, item in items do\n\tlocal value = React.useState(item)\nend","after":"local function Item(props)\n\tlocal value = React.useState(props.item)\n\treturn renderItem(value)\nend\n\nfor _, item in items do\n\tchildren[item.id] = React.createElement(Item, {\n\t\titem = item,\n\t})\nend"} },
      ],
    },
    {
      name: "rules of hooks reports custom hooks iterated over a vararg-built table",
      code: dedent`
        local function useComponent(entity, component)
          local value = React.useState(0)
          return value
        end
        local function useEntity(entity, ...)
          local components = {...}
          local values = {}
          for i, component in ipairs(components) do
            values[i] = useComponent(entity, component)
          end
          return values
        end
      `,
      errors: [
        { line: 9, column: 17, message: "Hook useComponent is inside a for statement, so the number of calls can change between renders" },
      ],
    },
    {
      name: "rules of hooks keeps early-return diagnostics when the guarded parameter is optional",
      code: dedent`
        local function useThing(modifier: React.Binding<number>?)
          if not modifier then
            return nil
          end
          return React.useCallback(function() return modifier end, { modifier })
        end
      `,
      errors: [
        { line: 5, column: 10, message: "Hook React.useCallback comes after an early return, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks reports a custom-hook mode that is proven to change through state",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component()
            local binding, setBinding = React.useState(true)
            local value = useObservedValue(binding)
            React.useEffect(function() setBinding(false) end, {})
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(binding: boolean?)
            if binding then
              return React.useBinding(0)
            end
            return React.useState(0)
          end
          return useObservedValue
        `,
      },
      errors: [
        { line: 4, column: 34, message: "Hook useObservedValue calls different hooks depending on binding, and binding can change between renders", file: "Component.luau" },
      ],
    },
    {
      name: "rules of hooks tracks topology modes stored in options-table properties",
      files: {
        "Component.luau": dedent`
          local useObservedValue = require(script.Parent.useObservedValue)
          local function Component()
            local binding, setBinding = React.useState(true)
            local value = useObservedValue({ binding = binding })
            React.useEffect(function() setBinding(false) end, {})
          end
        `,
        "useObservedValue.luau": dedent`
          local function useObservedValue(options)
            if options.binding then
              return React.useBinding(0)
            end
            return React.useState(0)
          end
          return useObservedValue
        `,
      },
      errors: [
        { line: 4, column: 46, message: "Hook useObservedValue calls different hooks depending on options.binding, and binding can change between renders", file: "Component.luau" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (Break)",
      code: dedent`
        local function Component(props)
          consume()
          for i = 1, 2 do
            React.useState(0)
            if props.enabled then break end
          end
        end
      `,
      errors: [
        { line: 4, column: 5 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (CapturedShadow)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          local mode = props.enabled
          local function Child()
            if mode then React.useState(0) end
          end
          consume(React.createElement(Child))
        end
      `,
      errors: [
        { line: 6, column: 18, message: "Hook React.useState is inside an if statement, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (Continue)",
      code: dedent`
        local function Component(props)
          consume()
          for i = 1, 2 do
            if props.enabled then continue end
            React.useState(0)
          end
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (DeferredCallback)",
      code: dedent`
        local function Component(props)
          consume()
          task.defer(function() React.useState(0) end)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 3, column: 25, message: "Hook React.useState is called inside a callback passed to task.defer" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (EffectCallback)",
      code: dedent`
        local function Component(props)
          consume()
          React.useEffect(function() React.useState(0) end, {})
        end
      `,
      errors: [
        { line: 3, column: 30 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ElseIf)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          if mode then
            consume()
          elseif props.enabled then
            React.useState(0)
          end
        end
      `,
      errors: [
        { line: 7, column: 5 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ElseIfConditionHook)",
      code: dedent`
        local function Component(props)
          consume()
          if props.first then
            React.useState(0)
          elseif React.useState(false) then
            React.useState(1)
          else
            React.useState(2)
          end
        end
      `,
      errors: [
        { line: 4, column: 5, message: "Hook React.useState and 3 more are inside an if statement, so some renders skip them" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ElseIfTopology)",
      code: dedent`
        local function Component(props)
          consume()
          if props.first then
            React.useState(0)
          elseif props.second then
            React.useBinding(0)
          else
            React.useState(0)
          end
        end
      `,
      errors: [
        { line: 4, column: 5, message: "Hook React.useState and 2 more are inside an if statement, so some renders skip them" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (EventCallback)",
      code: dedent`
        local function Component(props)
          consume()
          local child = React.createElement("TextButton", { [React.Event.Activated] = function() React.useState(0) end })
        end
      `,
      errors: [
        { line: 3, column: 90 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ExclusiveReturn)",
      code: dedent`
        local function Component(props)
          consume()
          if props.enabled then return nil else React.useState(0) end
        end
      `,
      errors: [
        { line: 3, column: 41 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (HookModeElseIf)",
      code: dedent`
        local mode = getMode()
        local function useValue(mode)
          consume()
          local enabled, setEnabled = React.useState(false)
          if mode then
            consume()
          elseif enabled then
            React.useState(0)
          end
          React.useEffect(function() setEnabled(true) end, {})
        end
      `,
      errors: [
        { line: 8, column: 5 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (Inline)",
      code: dedent`
        local function Component(props)
          consume()
          local value = if props.enabled then React.useState(0) else nil
        end
      `,
      errors: [
        { line: 3, column: 39, message: "Hook React.useState is inside an if expression, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (InlineElseIf)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          local value = if mode then nil elseif props.enabled then React.useState(0) else nil
        end
      `,
      errors: [
        { line: 4, column: 60 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (LoopGuardedReturn)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          for _, item in props.items do
            if mode then return nil end
          end
          React.useState(0)
        end
      `,
      errors: [
        { line: 7, column: 3, message: "Hook React.useState comes after an early return, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (LoopReturn)",
      code: dedent`
        local function Component(props)
          consume()
          for i = 1, 2 do
            React.useState(0)
            if props.enabled then return nil end
          end
        end
      `,
      errors: [
        { line: 4, column: 5 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (MemoCallback)",
      code: dedent`
        local function Component(props)
          consume()
          local value = React.useMemo(function() return React.useState(0) end, {})
        end
      `,
      errors: [
        { line: 3, column: 49 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (NamedCallback)",
      code: dedent`
        local function Component(props)
          consume()
          local function calculate()
            return React.useState(0)
          end
          local alias = calculate
          React.useMemo(alias, {})
        end
      `,
      errors: [
        { line: 4, column: 12 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (NestedLoop)",
      code: dedent`
        local function Component(props)
          consume()
          if props.enabled then
            for i = 1, 2 do React.useState(0) end
          end
        end
      `,
      errors: [
        { line: 4, column: 21 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (NestedReturn)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          if props.enabled then
            if mode then return nil end
          end
          React.useState(0)
        end
      `,
      errors: [
        { line: 7, column: 3 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (NestedStatement)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          if props.enabled then
            if mode then React.useState(0) end
          end
        end
      `,
      errors: [
        { line: 5, column: 18 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ReassignedLocal)",
      code: dedent`
        local function Component(props)
          consume()
          local enabled = true
          enabled = props.enabled
          if enabled then React.useState(0) end
        end
      `,
      errors: [
        { line: 5, column: 19 },
      ],
    },
    {
      name: "rules of hooks keeps runtime values inside flag conditions dynamic",
      code: dedent`
        local RunService = game:GetService("RunService")
        local FFlagEnabled = game:DefineFastFlag("Enabled", false)
        local FFlagToggled = false
        local function toggle() FFlagToggled = true end
        local function Component(props, GetFFlagProp)
          if FFlagEnabled and props.enabled then React.useState(0) end
          if game:GetFastFlag(props.flagName) then React.useState(1) end
          if game:GetFastFlag("DFFlagLive") then React.useState(2) end
          if GetFFlagProp() then React.useState(3) end
          if RunService:IsRunning() then React.useState(4) end
          if FFlagToggled then React.useState(5) end
          if FFlagEnabled == props.mode then React.useState(6) end
        end
      `,
      errors: [
        { line: 6, column: 42 },
        { line: 7, column: 44 },
        { line: 8, column: 42 },
        { line: 9, column: 26 },
        { line: 10, column: 34 },
        { line: 11, column: 24 },
        { line: 12, column: 38 },
      ],
    },
    {
      name: "rules of hooks reports functions that can return something else later, whatever their name is",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local GetFFlagMissing = require(script.Parent.GetFFlagMissing)
          local Flags = require(script.Parent.Flags)
          local function Component(props)
            if GetFFlagMissing() then React.useState(0) end
            if Flags.GetFFlagToggled() then React.useState(1) end
            if Flags.GetFFlagTimed() then React.useState(2) end
            if Flags.GetFFlagReplaced() then React.useState(3) end
            if Flags.GetFFlagNamed(props.name) then React.useState(4) end
            if Flags.GetFFlagNamed("DFFlagLive") then React.useState(5) end
            return React.createElement("Frame")
          end
          return Component
        `,
        "Flags.luau": dedent`
          local Flags = {}
          local toggled = false
          function Flags.toggle() toggled = not toggled end
          function Flags.GetFFlagToggled() return toggled end
          function Flags.GetFFlagTimed()
            if os.clock() > 5 then return true end
            return false
          end
          function Flags.GetFFlagReplaced() return true end
          function Flags.replace() Flags.GetFFlagReplaced = function() return false end end
          function Flags.GetFFlagNamed(name) return game:GetFastFlag(name) end
          return Flags
        `,
      },
      errors: [5, 6, 7, 8, 9, 10].map((line) => ({ line, file: "Component.luau" })),
    },
    {
      name: "rules of hooks reports branches that call a hook which picks its hooks from an argument",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useScale = require(script.Parent.useScale)
          local function Component(props)
            local scale
            if props.animated then
              scale = useScale(1, true)
            else
              scale = useScale(1, false)
            end
            local order = if props.first then useOther() else useScale(1, true)
          end
        `,
        "useScale.luau": dedent`
          return function(scale: number?, useBinding: boolean?)
            local value = scale or 1
            if useBinding then
              value = React.useBinding(value)
            end
            return value
          end
        `,
      },
      errors: [
        { line: 6, column: 13, file: "Component.luau", message: /^Hook useScale and 1 more are inside an if statement/ },
        { line: 10, column: 37, file: "Component.luau", message: /^Hook useOther and 1 more are inside an if expression/ },
      ],
    },
    {
      name: "rules of hooks reports local use helpers that reach a hook through another helper",
      code: dedent`
        local function useInner()
          return React.useState(0)
        end
        local function useOuter()
          return useInner()
        end
        local function useLoop()
          return useLoop()
        end
        local function Component(props)
          if props.enabled then useOuter() end
          if props.looping then useLoop() end
        end
      `,
      errors: [
        { line: 11, column: 25 },
        { line: 12, column: 25 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (RedeclaredLocal)",
      code: dedent`
        local function Component(props)
          consume()
          local enabled = true
          local enabled = props.enabled
          if enabled then React.useState(0) end
        end
      `,
      errors: [
        { line: 5, column: 19 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (Repeat)",
      code: dedent`
        local function Component(props)
          consume()
          repeat React.useState(0) until props.enabled
        end
      `,
      errors: [
        { line: 3, column: 10, message: "Hook React.useState is inside a repeat statement, so the number of calls can change between renders" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ShadowedModule)",
      code: dedent`
        local mode = getMode()
        local function Component(props)
          consume()
          local mode = props.enabled
          if mode then React.useState(0) end
        end
      `,
      errors: [
        { line: 5, column: 16 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (ShadowedParameter)",
      code: dedent`
        local mode = getMode()
        local function Component(mode)
          consume()
          if mode then React.useState(0) end
        end
      `,
      errors: [
        { line: 4, column: 16 },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (TableKey)",
      code: dedent`
        local function Component(props)
          consume()
          local value = { [props.enabled and React.useState(0)] = true }
        end
      `,
      errors: [
        { line: 3, column: 38, message: "Hook React.useState is inside an and/or expression, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks checks every guard and reachable exit in Luau control flow (While)",
      code: dedent`
        local function Component(props)
          consume()
          while props.enabled do React.useState(0) end
        end
      `,
      errors: [
        { line: 3, column: 26, message: "Hook React.useState is inside a while statement, so the number of calls can change between renders" },
      ],
    },
    {
      name: "rules of hooks still reports a helper hook loop when its table parameter is not lifetime-captured",
      code: dedent`
        local function getStateContainer(defaults)
          for _, initial in defaults do
            React.useBinding(initial)
          end
        end
        local function useGroupValues(defaults)
          getStateContainer(defaults)
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Hook React.useBinding is inside a for statement, so the number of calls can change between renders" },
      ],
    },
    {
      name: "Roact and RoactCompat namespaces are analyzed as React",
      code: dedent`
        local Roact = require(script.Parent.Roact)
        local useThing = require(script.Parent.useThing)
        local function Component(props)
          if props.enabled then
            useThing()
          end
          return Roact.createElement("Frame")
        end
      `,
      errors: [
        { line: 5, column: 5, message: "Hook useThing is inside an if statement, so some renders skip it" },
      ],
    },
    {
      name: "rules of hooks accepts fields of load-time module tables that nothing can rewrite (EscapedComponent)",
      files: {
        "ExportedComponent.luau": dedent`
          local Flags = require(script.Parent.ExportedFlags)
          local function Component(props)
            local value = if Flags.enabled then React.useMemo(function() return { size = props.size } end, { props.size }) else nil
            if not Flags.other then
              return nil
            end
            local count = React.useState(0)
          end
        `,
        "ExportedFlags.luau": dedent`
          local getFlag = require(script.Parent.getFlag)
          return {
            enabled = getFlag("Enabled"),
            other = getFlag("Other"),
          }
        `,
        "Package.luau": dedent`
          return { Flags = register(require(script.Parent.ExportedFlags)) }
        `,
      },
      errors: [
        { line: 3, column: 39, message: "Hook React.useMemo is inside an if expression, so some renders skip it", file: "ExportedComponent.luau" },
        { line: 7, column: 17, file: "ExportedComponent.luau" },
      ],
    },
    {
      name: "rules of hooks accepts fields of load-time module tables that nothing can rewrite (ModuleComponent)",
      files: {
        "ModuleComponent.luau": dedent`
          local Flags = require(script.Parent.ModuleFlags)
          local function Component(props)
            local value = if Flags.enabled then React.useMemo(function() return { size = props.size } end, { props.size }) else nil
            if not Flags.other then
              return nil
            end
            local count = React.useState(0)
          end
        `,
        "ModuleFlags.luau": dedent`
          local getFlag = require(script.Parent.getFlag)
          local ModuleFlags = { enabled = getFlag("Enabled") }
          ModuleFlags.other = getFlag("Other")
          function ModuleFlags.toggle()
            ModuleFlags.enabled = not ModuleFlags.enabled
          end
          return ModuleFlags
        `,
      },
      errors: [
        { line: 3, column: 39, file: "ModuleComponent.luau" },
      ],
    },
    {
      name: "rules of hooks accepts fields of load-time module tables that nothing can rewrite (WrittenComponent)",
      files: {
        "WrittenComponent.luau": dedent`
          local Flags = require(script.Parent.WrittenFlags)
          local function Component(props)
            local value = if Flags.enabled then React.useMemo(function() return { size = props.size } end, { props.size }) else nil
            if not Flags.other then
              return nil
            end
            local count = React.useState(0)
          end
        `,
        "WrittenFlags.luau": dedent`
          local getFlag = require(script.Parent.getFlag)
          return {
            enabled = getFlag("Enabled"),
            other = getFlag("Other"),
          }
        `,
        "Debug.luau": dedent`
          local WrittenFlags = require(script.Parent.WrittenFlags)
          return function() WrittenFlags.other = true end
        `,
      },
      errors: [
        { line: 7, column: 17, file: "WrittenComponent.luau" },
      ],
    },
    {
      name: "rules-of-hooks explains hooks inside protected calls",
      code: dedent`
        local function Component(props)
          local ok, value = pcall(function() return React.useContext(props.context) end)
          return React.createElement("Frame", { Visible = ok and value })
        end
      `,
      errors: [
        { line: 2, column: 45, message: "Hook React.useContext is inside a pcall callback, so an error can skip it" },
      ],
    },
    {
      name: "hook expression: local first = props.enabled and useState(0)",
      code: dedent`
        local React = require(script.Parent.React)
        local useState = React.useState
        local function Component(props)
          local first = props.enabled and useState(0)
        end
      `,
      errors: [
        { line: 4, column: 35 },
      ],
    },
    {
      name: "hook expression: local second = props.enabled or useValue()",
      code: dedent`
        local function useValue()
          return React.useState(0)
        end
        local function Component(props)
          local second = props.enabled or useValue()
        end
      `,
      errors: [
        { line: 5, column: 35, message: "Hook useValue is inside an and/or expression, so some renders skip it" },
      ],
    },
    {
      name: "hook expression: local nested = props.enabled and (true and React.useState(0))",
      code: dedent`
        local function Component(props)
          local nested = props.enabled and (true and React.useState(0))
        end
      `,
      errors: [
        { line: 2, column: 46 },
      ],
    },
    {
      name: "hook expression: return React.createElement(\"Frame\", {}, {",
      code: dedent`
        local function Component(props)
          return React.createElement("Frame", {}, {
            child = props.enabled and React.createElement("TextButton", { Activated = React.useCallback(function() end, {}) }),
          })
        end
      `,
      errors: [
        { line: 3, column: 79, message: "Hook React.useCallback is inside an and/or expression, so some renders skip it" },
      ],
    },
    {
      name: "hook calls do not turn nested callbacks into components",
      code: dedent`
        local function Component(props)
          local function useLabel(label)
            label.Text = React.useContext(props.context)
          end
          return React.createElement("TextButton", {
            [React.Event.Activated] = function()
              task.spawn(function()
                local label = Instance.new("TextLabel")
                useLabel(label)
                label.Parent = props.container
              end)
            end,
            [React.Event.MouseEnter] = function()
              local hovered = React.useState(false)
              Instance.new("Part").Parent = props.container
            end,
          })
        end
      `,
      errors: [
        { file: "Component.luau", line: 9, column: 9, message: "Hook useLabel is called inside a callback passed to task.spawn", severity: "error" },
        { file: "Component.luau", line: 14, column: 23, message: "Hook React.useState is called inside a nested function", severity: "error" },
      ],
    },
    {
      name: "transitively imported React hooks stay conditional",
      files: {
        "BadReactComponent.luau": dedent`
          local React = require(script.Parent.React)
          local useOuter = require(script.Parent.useOuter)
          local function BadReactComponent(props)
            if props.enabled then
              useOuter()
            end
          end
        `,
        "useInner.luau": dedent`
          local React = require(script.Parent.React)
          local function useInner()
            return React.useState(0)
          end
          return useInner
        `,
        "useOuter.luau": dedent`
          local useInner = require(script.Parent.useInner)
          local function useOuter()
            return useInner()
          end
          return useOuter
        `,
      },
      errors: [
        { file: "BadReactComponent.luau", line: 5, column: 5, message: "Hook useOuter is inside an if statement, so some renders skip it" },
      ],
    },
  ],
});
