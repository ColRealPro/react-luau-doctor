import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-side-effects-in-render", {
  valid: [
    {
      name: "module helpers that load once or change the table a string method returned",
      files: {
        "Component.luau": dedent`
          local words = require(script.Parent.words)
          local lookup = require(script.Parent.lookup)
          local function Component(props)
            local parts = words(props.text)
            return React.createElement("Frame", { Name = lookup(props.text) }, parts)
          end
          return Component
        `,
        "words.luau": dedent`
          local function words(text)
            local parts = text:split(" ")
            table.insert(parts, "end")
            return parts
          end
          return words
        `,
        "lookup.luau": dedent`
          local cache = {}
          local loaded = false
          local function load()
            if loaded then
              return
            end
            loaded = true
            cache.first = 1
          end
          local function lookup(text)
            load()
            return cache[text]
          end
          return lookup
        `,
      },
    },
    {
      name: "a custom hook that keeps values in a ref under another name",
      files: {
        "Component.luau": dedent`
          local useStored = require(script.Parent.useStored)
          local function Component(props)
            local stored = useStored(props.value)
            return React.createElement("Frame", { Name = stored })
          end
          return Component
        `,
        "useStored.luau": dedent`
          local React = require(script.Parent.React)
          local useRef = React.useRef
          local function useStored(value)
            local ref = useRef({})
            local values = ref.current
            values.latest = value
            return values.latest
          end
          return useStored
        `,
      },
    },
    {
      name: "a PascalCase factory that builds elements but is only called directly is not a component",
      code: dedent`
        local function CreateMenu(parent)
          local menu = {}
          menu.Frame = Instance.new("Frame")
          menu.Frame.Parent = parent
          menu.element = React.createElement("TextLabel", { Text = "Menu" })
          return menu
        end
        local menu = CreateMenu(game:GetService("CoreGui"))
        return menu
      `,
    },
    {
      name: "handles large-codebase React-Luau patterns without known false positives",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function BuildObject()
          local folder = Instance.new("Folder")
          task.spawn(function() folder.Name = "Built" end)
          return folder
        end
        local function Component()
          local position, setPosition = React.useState(UDim2.fromScale(0, 0))
          React.useEffect(function()
            local folder = BuildObject()
            local connection = RunService.Heartbeat:Connect(function()
              setPosition(UDim2.fromOffset(1, 1))
              setPosition(UDim2.fromOffset(2, 2))
              local count = 10
              count += 1
            end)
            return function()
              folder:Destroy()
              connection:Disconnect()
            end
          end, {})
        end
      `,
    },
    {
      name: "source effect inference keeps fresh receiver and argument mutation local to render",
      files: {
        "Component.luau": dedent`
          local Mutator = require(script.Parent.Mutator)
          local function Component(props)
            local localValue = {}
            Mutator.mutateArgument(localValue)
            local instance = Mutator.make()
            instance:flushAll()
            return React.createElement("Frame", { Name = tostring(props.value) })
          end
        `,
        "Mutator.luau": dedent`
          local Mutator = {}
          function Mutator.make()
            return setmetatable({ items = { "value" } }, Mutator)
          end
          function Mutator:flushAll()
            self.items[1] = nil
          end
          function Mutator.mutateArgument(value)
            value.changed = true
          end
          return Mutator
        `,
      },
    },
    {
      name: "source effect inference does not confuse function-local imports or shadowed aliases",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local performWork = require(script.Parent.Wrapper)
          local function Component()
            performWork()
            return React.createElement("Frame")
          end
        `,
        "Wrapper.luau": dedent`
          local run = require(script.Parent.Impure)
          local function performWork()
            local run = require(script.Parent.Safe)
            run()
          end
          return performWork
        `,
        "Impure.luau": dedent`
          local stored = {}
          local function mutate()
            stored.changed = true
          end
          return mutate
        `,
        "Safe.luau": dedent`
          local function run()
            return 1
          end
          return run
        `,
      },
    },
    {
      name: "unknown opaque methods are not assumed to be render side effects",
      code: dedent`
        local function Component(props)
          props.service:DoSomething()
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "render side-effect source bindings respect lexical shadowing and sibling scopes",
      files: {
        "Component.luau": dedent`
          local Cleaner = require(script.Parent.Cleaner)
          local function useScale()
            return React.useBinding(1)
          end
          local function First()
            local scale = Cleaner.make()
            return React.createElement("Frame")
          end
          local function Second()
            local scale = useScale()
            scale:flushAll()
            return React.createElement("Frame")
          end
          local function Third()
            local Cleaner = { flushAll = function() return 1 end }
            Cleaner.flushAll()
            return React.createElement("Frame")
          end
          local function Reassigned()
            local scale = Cleaner.make()
            scale = useScale()
            scale:flushAll()
            return React.createElement("Frame")
          end
        `,
        "Cleaner.luau": dedent`
          local Cleaner = {}
          local function clearStoredItems(self)
            local items = self._items
            items[1] = nil
          end
          function Cleaner.make(): Cleaner
            return setmetatable({ _items = { "value" } }, Cleaner)
          end
          function Cleaner:flushAll()
            clearStoredItems(self)
          end
          return Cleaner
        `,
      },
    },
    {
      name: "opaque render methods are not treated as side effects by name alone",
      code: dedent`
        local function Component(props)
          local text = props.formatter:render(props.value)
          return React.createElement("TextLabel", { Text = text })
        end
      `,
    },
    {
      name: "source effect inference treats locally constructed tables as owned values",
      files: {
        "Component.luau": dedent`
          local Factory = require(script.Parent.Factory)
          local function Component()
            local value = Factory.new()
            return React.createElement("Frame", { Name = tostring(value.value) })
          end
        `,
        "Factory.luau": dedent`
          local Factory = {}
          function Factory.new()
            local self = setmetatable({}, Factory)
            self.value = 1
            return self
          end
          return Factory
        `,
      },
    },
    {
      name: "source effect inference does not escalate useRef latest-value mirrors at hook call sites",
      files: {
        "Component.luau": dedent`
          local useLatest = require(script.Parent.useLatest)
          local function Component(props)
            local latest = useLatest(props.value)
            return React.createElement("Frame", { Name = tostring(latest) })
          end
        `,
        "useLatest.luau": dedent`
          local function useLatest(value)
            local ref = React.useRef(value)
            ref.current = value
            return ref
          end
          return useLatest
        `,
      },
    },
    {
      name: "hook calls do not turn nested callbacks into components",
      code: dedent`
        local function Component(props)
          local function useLabel(label)
            label.Text = props.text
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
    },
    {
      name: "scratch Instances that only feed engine queries are not render side effects",
      code: dedent`
        local TextService = game:GetService("TextService")
        local function measure(text)
          local params = Instance.new("GetTextBoundsParams")
          params.Text = text
          pcall(function()
            params.RichText = true
          end)
          return TextService:GetTextBoundsAsync(params)
        end
        local function Component(props)
          local params = Instance.new("GetTextBoundsParams")
          params.Width = props.width
          local ok, size = pcall(TextService.GetTextBoundsAsync, TextService, params)
          task.spawn(measure, props.text)
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "source effects ignore one-time setup in a branch that fills an empty slot",
      files: {
        "Component.luau": dedent`
          local Text = require(script.Parent.Text)
          local function Component(props)
            return React.createElement("TextLabel", { Text = Text.format(props.key) .. Text.localized(props.key) })
          end
        `,
        "Text.luau": dedent`
          local Players = game:GetService("Players")
          local Text = {}
          local folder = nil
          local player = nil
          local connection = nil
          local function createFolder()
            local created = Instance.new("Folder")
            created.Parent = workspace
            return created
          end
          function Text.format(key)
            if folder == nil or folder.Parent == nil then
              folder = createFolder()
            end
            return key .. folder.Name
          end
          function Text.localized(key)
            if not connection then
              player = Players.LocalPlayer
              if player then
                connection = player:GetPropertyChangedSignal("LocaleId"):Connect(function() end)
              end
            end
            return key
          end
          return Text
        `,
      },
    },
    {
      name: "source effects ignore a hook updating the table it keeps in its own ref",
      files: {
        "Component.luau": dedent`
          local useTracker = require(script.Parent.useTracker)
          local function Component(props)
            local ref = useTracker(props.onChanged)
            return React.createElement("Frame", { ref = ref })
          end
        `,
        "useTracker.luau": dedent`
          local function useTracker(onChanged)
            local trackerRef = React.useRef(nil)
            if trackerRef.current == nil then
              trackerRef.current = { onChanged = onChanged }
            end
            trackerRef.current.onChanged = onChanged
            return React.useCallback(function(instance)
              trackerRef.current.instance = instance
            end, {})
          end
          return useTracker
        `,
      },
    },
    {
      name: "Instances kept outside the game until an effect parents them",
      code: dedent`
        local function Component(props)
          local container = React.useMemo(function()
            local frame = Instance.new("Frame")
            frame.BackgroundTransparency = 1
            return frame
          end, {})
          local folderRef = React.useRef(nil)
          if folderRef.current == nil then
            local folder = Instance.new("Folder")
            folder.Name = "Cards"
            folderRef.current = folder
          end
          React.useEffect(function()
            folderRef.current.Parent = props.parent
            container.Parent = folderRef.current
          end, {})
          return nil
        end
      `,
    },
  ],
  invalid: [
    {
      name: "sorting a field of what a readable function returns",
      files: {
        "Panel.luau": dedent`
          local React = require(script.Parent.React)
          local getFirst = require(script.Parent.getFirst)
          local function Panel()
            return React.createElement("TextLabel", { Text = getFirst() })
          end
          return Panel
        `,
        "getFirst.luau": dedent`
          local store = require(script.Parent.store)
          return function()
            local items = store:getState().items
            table.sort(items)
            return items[1]
          end
        `,
        "store.luau": dedent`
          local state = { items = { 3, 1, 2 } }
          local store = {}
          function store:getState() return state end
          return store
        `,
      },
      errors: [{ file: "Panel.luau", line: 4 }],
    },
    {
      name: "a function in a module's returned table that changes module state",
      files: {
        "Component.luau": dedent`
          local store = require(script.Parent.store)
          local function Component(props)
            store.visit(props.name)
            return React.createElement("Frame")
          end
          return Component
        `,
        "store.luau": dedent`
          local visits = 0
          return {
            visit = function(name)
              visits += 1
              print(name, visits)
            end,
          }
        `,
      },
      errors: [{ line: 3, column: 3 }],
    },
    {
      name: "render parents a memoized Instance, fires remotes, plays sounds and listens once",
      code: dedent`
        local function Component(props)
          local attachment = React.useMemo(function()
            local attachment = Instance.new("Attachment")
            attachment.Parent = workspace
            return attachment
          end, {})
          props.remote:FireServer("opened")
          props.click:Play()
          props.signal:Once(function() end)
          return React.createElement("BillboardGui", { Adornee = attachment })
        end
      `,
      errors: [{ line: 3 }, { line: 7, message: /FireServer is a side effect/ }, { line: 8 }, { line: 9 }],
    },
    {
      name: "functions stored on table fields and rendered by their path are components",
      code: dedent`
        local RunService = game:GetService("RunService")
        local Components = {
          Badge = function(props)
            RunService.Heartbeat:Connect(props.onStep)
            return React.createElement("Frame")
          end,
        }
        local function createPage()
          local page = {}
          page.Body = function(props)
            local marker = Instance.new("Folder")
            marker.Parent = props.parent
            return React.createElement(Components.Badge, props)
          end
          page.element = React.createElement(page.Body, {})
          return page
        end
        return createPage
      `,
      errors: [
        { line: 4, column: 5, message: "RunService.Heartbeat:Connect is a side effect, but it runs during render" },
        { line: 11, column: 20, message: "Instance.new is a side effect, but it runs during render" },
      ],
    },
    {
      name: "render connects a frame callback",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          RunService.RenderStepped:Connect(function() print(props.title) end)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 3, column: 3, message: "RunService.RenderStepped:Connect is a side effect, but it runs during render" },
      ],
    },
    {
      name: "render follows same-file functions it calls and reports at the call",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function attach(frame, parent)
          frame.Parent = parent
          local marker = Instance.new("Folder")
          marker.Parent = frame
          return marker
        end
        local function Component(props)
          local ref = React.useRef(nil)
          local function animate()
            local copy = ref.current:Clone()
            TweenService:Create(copy, TweenInfo.new(1), {}):Play()
            attach(copy, props.parent)
          end
          local function label()
            local params = Instance.new("GetTextBoundsParams")
            params.Text = props.text
            return params.Text
          end
          if props.selected then
            animate()
          end
          pcall(animate)
          local ok = pcall(function()
            animate()
          end)
          local text = label()
          return React.createElement("Frame", { ref = ref, [React.Event.Activated] = animate })
        end
      `,
      errors: [
        { line: 21, column: 5, message: "animate has a side effect during render because it calls TweenService:Create", explanation: "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown", highlights: [{ line: 12, column: 5, endLine: 12, endColumn: 24 }, { line: 4, column: 18, endLine: 4, endColumn: 30 }] },
        { line: 23, column: 9, message: "animate has a side effect during render because it calls TweenService:Create" },
        { line: 25, column: 5, message: "animate has a side effect during render because it calls TweenService:Create" },
      ],
    },
    {
      name: "render creates an Instance",
      code: dedent`
        local function Component(props)
          Instance.new("Frame")
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 2, column: 3, message: "Instance.new is a side effect, but it runs during render" },
      ],
    },
    {
      name: "render creates a tween",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Component(props)
          local tween = TweenService:Create(workspace, TweenInfo.new(1), {})
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 3, column: 17, message: "TweenService:Create is a side effect, but it runs during render" },
      ],
    },
    {
      name: "render plays an existing tween",
      code: dedent`
        local Animator = game:GetService("TweenService")
        local fade = Animator:Create(workspace, TweenInfo.new(1), {})
        local function Component(props)
          fade:Play()
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 3, message: "fade:Play is a side effect, but it runs during render" },
      ],
    },
    {
      name: "source effect inference flags mutation of persistent factory instances",
      files: {
        "Component.luau": dedent`
          local Mutator = require(script.Parent.Mutator)
          local function Component()
            local instance = React.useMemo(function() return Mutator.make() end, {})
            instance:flushAll()
            return React.createElement("Frame")
          end
        `,
        "Mutator.luau": dedent`
          local Mutator = {}
          local function clearStoredItems(value)
            value.items[1] = nil
          end
          function Mutator.make()
            return setmetatable({ items = { "value" } }, Mutator)
          end
          function Mutator:flushAll()
            clearStoredItems(self)
          end
          return Mutator
        `,
      },
      errors: [
        { line: 4, column: 3, message: "instance:flushAll changes something outside this component during render", file: "Component.luau" },
      ],
    },
    {
      name: "source effect inference propagates through imported source-visible functions",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local performWork = require(script.Parent.Wrapper)
          local function Component()
            performWork({
              amount = 1,
            })
            return React.createElement("Frame")
          end
        `,
        "Wrapper.luau": dedent`
          local mutateStored = require(script.Parent.Mutator)
          local function performWork()
            mutateStored()
          end
          return performWork
        `,
        "Mutator.luau": dedent`
          local stored = {}
          local function mutateStored()
            stored.changed = true
          end
          return mutateStored
        `,
      },
      errors: [
        { line: 4, column: 3, message: "performWork changes something outside this component during render", file: "Component.luau", fixPreview: { kind: "pattern", before: "performWork({\n  amount = 1,\n})", after: "local function handleChange()\n\tperformWork({\n\t  amount = 1,\n\t})\nend", note: "Connect it to the event that should cause the change" } },
      ],
    },
    {
      name: "source-visible custom hooks are only flagged when they directly perform render-time effects",
      files: {
        "Component.luau": dedent`
          local useSafeValue = require(script.Parent.useSafeValue)
          local useImpureValue = require(script.Parent.useImpureValue)
          local function Component()
            useSafeValue()
            useImpureValue()
            return React.createElement("Frame")
          end
        `,
        "useImpureValue.luau": dedent`
          local shared = {}
          local function useImpureValue()
            shared.renderCount = (shared.renderCount or 0) + 1
            return shared.renderCount
          end
          return useImpureValue
        `,
        "useSafeValue.luau": dedent`
          local function useSafeValue()
            local value, setValue = React.useState(0)
            React.useEffect(function() setValue(1) end, {})
            return value
          end
          return useSafeValue
        `,
      },
      errors: [
        { line: 5, column: 3, message: "useImpureValue changes something outside this component during render", file: "Component.luau" },
      ],
    },
    {
      name: "render side effect rules check useMemo callbacks as render code",
      code: dedent`
        local function Component(props)
          local folder = React.useMemo(function() return Instance.new("Folder", workspace) end, {})
          local label = React.useMemo(function() return string.upper(props.text) end, { props.text })
          local create = React.useCallback(function() return Instance.new("Folder") end, {})
          React.useEffect(function() return function() folder:Destroy() end end, { folder })
          return React.createElement("TextButton", { Text = label, [React.Event.Activated] = create })
        end
      `,
      errors: [
        { line: 2, column: 50, message: "Instance.new is a side effect, but it runs inside useMemo" },
      ],
    },
    {
      name: "source effects ignore writes that only fill an empty cache slot",
      files: {
        "Component.luau": dedent`
          local Lookup = require(script.Parent.Lookup)
          local function Component(props)
            local entry = Lookup.get(props.key)
            local shared = Lookup.shared()
            local count = Lookup.count()
            local wrapped = Lookup.wrap(props.key)
            return React.createElement("TextLabel", { Text = entry.key .. tostring(shared) .. count .. tostring(wrapped) })
          end
        `,
        "Lookup.luau": dedent`
          local cache = {}
          local shared = nil
          local count = 0
          local Lookup = {}
          function Lookup.get(key)
            local cached = cache[key]
            if cached then
              return cached
            end
            cached = { key = key }
            cache[key] = cached
            return cached
          end
          function Lookup.shared()
            if shared == nil then
              shared = {}
            end
            return shared
          end
          function Lookup.count()
            count += 1
            return count
          end
          local byKey = setmetatable({}, { __mode = "k" })
          local live = 0
          function Lookup.wrap(key)
            if byKey[key] then
              return byKey[key]
            end
            local entry = { key = key }
            if key.live then
              live += 1
            end
            byKey[key] = entry
            return entry
          end
          function Lookup.liveCount()
            return live
          end
          return Lookup
        `,
      },
      errors: [
        { line: 5, column: 17, message: "Lookup.count changes something outside this component during render", file: "Component.luau" },
      ],
    },
    {
      name: "source effects ignore private tables only filled by memoizing lookups",
      files: {
        "Component.luau": dedent`
          local Registry = require(script.Parent.Registry)
          local function Component(props)
            local label = React.useMemo(function()
              local entry = Registry.getByGroup(props.group, props.key)
              local recent = Registry.recentFor(props.group)
              Registry.markSeen(props.key)
              return tostring(entry) .. tostring(recent)
            end, { props.group, props.key })
            return React.createElement("TextLabel", { Text = label })
          end
        `,
        "Registry.luau": dedent`
          local byKey = setmetatable({}, { __mode = "k" })
          local keyByEntry = setmetatable({}, { __mode = "k" })
          local byGroup = {}
          local recent = {}
          local seen = {}
          local log = {}
          local Registry = {}
          function Registry.fromKey(key)
            if byKey[key] then
              return byKey[key]
            end
            local entry = { key = key }
            byKey[key] = entry
            keyByEntry[entry] = key
            if key.Group ~= nil then
              byGroup[key.Group] = byGroup[key.Group] or {}
              table.insert(byGroup[key.Group], entry)
            end
            return entry
          end
          function Registry.getByGroup(group, key)
            local list = byGroup[group]
            if not list then
              return Registry.fromKey(key)
            end
            for index = #list, 1, -1 do
              if not keyByEntry[list[index]].Parent then
                table.remove(list, index)
              end
            end
            if #list == 0 then
              byGroup[group] = nil
              return Registry.fromKey(key)
            end
            return list[1]
          end
          function Registry.track(group, entry)
            recent[group] = recent[group] or {}
            table.insert(recent[group], entry)
          end
          function Registry.recentFor(group)
            local list = recent[group]
            if list and #list > 10 then
              table.remove(list, 1)
            end
            return list
          end
          function Registry.markSeen(key)
            if seen[key] then
              return
            end
            seen[key] = true
            table.insert(log, key)
          end
          return Registry
        `,
      },
      errors: [
        { line: 5, column: 20, message: "Registry.recentFor changes something outside this component during render", file: "Component.luau" },
        { line: 6, column: 5, message: "Registry.markSeen changes something outside this component during render", file: "Component.luau" },
      ],
    },
    {
      name: "source effects ignore fresh engine values and lazy defaults but not parenting or world writes",
      files: {
        "Component.luau": dedent`
          local Lib = require(script.Parent.Lib)
          local function Component(props)
            Lib.sortedPlayers()
            Lib.decode(props.json)
            Lib.withParent(props.parent)
            Lib.getShared()
            Lib.lookup(props.key)
            Lib.makeLabel(props.text)
            Lib.mountLabel(props.text, props.parent)
            Lib.create("Frame", { Parent = props.parent })
            Lib.renameTarget()
            return React.createElement("Frame")
          end
        `,
        "Lib.luau": dedent`
          local Players = game:GetService("Players")
          local HttpService = game:GetService("HttpService")
          local Lib = {}
          local shared = nil
          local byKey = {}
          function Lib.sortedPlayers()
            local players = Players:GetPlayers()
            table.sort(players, function(a, b) return a.Name < b.Name end)
            return players
          end
          function Lib.decode(text)
            local data = HttpService:JSONDecode(text)
            data.decoded = true
            return data
          end
          function Lib.withParent(parent)
            local list = parent:GetChildren()
            table.insert(list, parent)
            return list
          end
          function Lib.getShared()
            shared = shared or {}
            return shared
          end
          function Lib.lookup(key)
            byKey[key] = byKey[key] or { key = key }
            return byKey[key]
          end
          function Lib.makeLabel(text)
            local label = Instance.new("TextLabel")
            label.Text = text
            return label
          end
          function Lib.mountLabel(text, parent)
            local label = Instance.new("TextLabel")
            label.Text = text
            label.Parent = parent
            return label
          end
          function Lib.create(className, properties)
            local object = Instance.new(className)
            for key, value in properties do
              object[key] = value
            end
            return object
          end
          local function renameWorld()
            local target = workspace:FindFirstChild("Target")
            target.Name = "Renamed"
          end
          function Lib.renameTarget()
            renameWorld()
          end
          return Lib
        `,
      },
      errors: [
        { file: "Component.luau", line: 9, column: 3, message: "Lib.mountLabel changes something outside this component during render", severity: "error", explanation: "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown" },
        { file: "Component.luau", line: 10, column: 3, message: "Lib.create changes something outside this component during render", severity: "error", explanation: "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown" },
        { file: "Component.luau", line: 11, column: 3, message: "Lib.renameTarget changes something outside this component during render", severity: "error", explanation: "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown", callPath: [{ at: "Component.luau:11", verb: "calls", code: "Lib.renameTarget" }, { at: "Lib.luau:52", verb: "calls", code: "renameWorld" }, { at: "Lib.luau:49", verb: "runs", code: `target.Name = "Renamed"` }] },
      ],
    },
    {
      name: "source effects follow returned parameters, fresh reassignments, and casts",
      files: {
        "bump.luau": dedent`
          local store = require(script.Parent.store)
          local function bump()
            local current = store.getState()
            current.count += 1
            return current.count
          end
          return bump
        `,
        "Component.luau": dedent`
          local withB = require(script.Parent.withB)
          local markItem = require(script.Parent.markItem)
          local bump = require(script.Parent.bump)
          local function Component(props)
            local frameProps = withB(props, { Size = props.size })
            local items = markItem(props.items, props.value)
            return React.createElement("Frame", frameProps, items, bump())
          end
          return Component
        `,
        "markItem.luau": dedent`
          local function markItem(items, value)
            local result = {}
            for _, item in items do
              local next = item
              if item.id == value then
                next = table.clone(item)
                next.isChecked = true
              end
              table.insert(result, next)
            end
            return result
          end
          return markItem
        `,
        "store.luau": dedent`
          local state = { count = 0 }
          return { getState = function() return state end }
        `,
        "withA.luau": dedent`
          local function withA(props, base)
            base.A = props.a
            return base
          end
          return withA
        `,
        "withB.luau": dedent`
          local withA = require(script.Parent.withA)
          local function withB(props, base)
            local full = withA(props, base) :: any
            full.B = props.b
            local extra: any = nil
            extra = {}
            extra.C = props.c
            return full
          end
          return withB
        `,
      },
      errors: [
        { file: "Component.luau", line: 7, column: 58, message: "bump changes something outside this component during render", severity: "error" },
      ],
    },
  ],
});
