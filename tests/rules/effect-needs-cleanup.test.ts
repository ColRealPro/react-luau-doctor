import { dedent, ruleTester } from "../helpers/rule-tester";

const store = dedent`
  local listeners = {}
  local Store = {}
  function Store.subscribe(listener)
  	listeners[listener] = true
  	local function unsubscribe()
  		listeners[listener] = nil
  	end
  	return unsubscribe
  end
  function Store.select(selector)
  	return function() return selector(listeners) end
  end
  function Store.flash(signal)
  	local connection
  	local function stop()
  		connection:Disconnect()
  	end
  	connection = signal:Connect(function() stop() end)
  	return stop
  end
  return Store
`;

ruleTester("react-luau/effect-needs-cleanup", {
  valid: [
    {
      name: "Instances kept in a table that cleanup destroys",
      code: dedent`
        local function Sound(props)
          React.useEffect(function()
            local effects = { sound = Instance.new("Sound", workspace) }
            return function() effects.sound:Destroy() end
          end, { props.id })
          React.useEffect(function()
            local effects = { sound = Instance.new("Sound", workspace) }
            return function() for _, effect in effects do effect:Destroy() end end
          end, { props.id })
        end
      `,
    },
    {
      name: "a component function that releases a ref",
      code: dedent`
        local function Clock(props)
          local connection = React.useRef(nil)
          local thread = React.useRef(nil)
          local function stop()
            if connection.current then
              connection.current:Disconnect()
              connection.current = nil
            end
          end
          local cancel = React.useCallback(function()
            if thread.current then task.cancel(thread.current) end
          end, {})
          React.useEffect(function()
            connection.current = RunService.Heartbeat:Connect(props.step)
            return stop
          end, { props.step })
          React.useEffect(function()
            thread.current = task.delay(5, props.hide)
            return function() cancel() end
          end, { props.hide })
        end
      `,
    },
    {
      name: "a connection kept in a ref or a table in a ref is released through it",
      code: dedent`
        local function Component(props)
          local connection = React.useRef(nil)
          local watched = React.useRef(nil)
          React.useEffect(function()
            local changed = props.item.Changed:Connect(props.onChange)
            connection.current = changed
            return function()
              connection.current:Disconnect()
            end
          end, { props.item, props.onChange })
          React.useEffect(function()
            watched.current = { connection = props.item.Removed:Connect(props.onRemove) }
          end, {})
          React.useEffect(function()
            return function()
              watched.current.connection:Disconnect()
            end
          end, {})
        end
      `,
    },
    {
      name: "destroying the objects an effect made releases their connections",
      code: dedent`
        local function Component(props)
          React.useEffect(function()
            local actions = {}
            for _, name in props.names do
              local action = props.menu:AddAction(name)
              action.Triggered:Connect(props.onTriggered)
              table.insert(actions, action)
            end
            return function()
              for _, action in actions do
                action:Destroy()
              end
            end :: any
          end, { props.names, props.menu, props.onTriggered })
        end
      `,
    },
    {
      name: "a flag kept in a list stops the task",
      code: dedent`
        local function Component(props)
          React.useEffect(function()
            local live = { true }
            task.delay(1, function()
              if live[1] then
                props.onDone()
              end
            end)
            return function()
              live[1] = false
            end
          end, { props.onDone })
        end
      `,
    },
    {
      name: "a mounted flag set by another effect stops a task that starts once",
      code: dedent`
        local function Component(props)
          local mounted = React.useRef(true)
          React.useEffect(function()
            return function()
              mounted.current = false
            end
          end, {})
          React.useEffect(function()
            task.delay(1, function()
              if mounted.current then
                props.onDone()
              end
            end)
          end, {})
        end
      `,
    },
    {
      name: "a class from a package that is not installed",
      code: dedent`
        local React = require(script.Parent.React)
        local Bag = require(script.Parent.Packages.Bag)
        local function Component(props)
          React.useEffect(function()
            local tasks = Bag.new()
            tasks:Add(workspace.ChildAdded:Connect(print))
            return function() tasks:Destroy() end
          end, {})
        end
      `,
    },
    {
      name: "every way to loop over connections releases them",
      code: dedent`
        local function Component()
          React.useEffect(function()
            local connections = {}
            table.insert(connections, workspace.ChildAdded:Connect(print))
            return function() for i = 1, #connections do connections[i]:Disconnect() end end
          end, {})
          React.useEffect(function()
            local connections = {}
            table.insert(connections, workspace.ChildAdded:Connect(print))
            return function() for _, connection: RBXScriptConnection in connections do (connection :: any):Disconnect() end end
          end, {})
          React.useEffect(function()
            local connections = {}
            table.insert(connections, workspace.ChildAdded:Connect(print))
            return function() for _, connection in next, connections do if connection.Connected then print(connection) end connection:Disconnect() end end
          end, {})
          React.useEffect(function()
            local connections = {}
            table.insert(connections, workspace.ChildAdded:Connect(print))
            return function() while #connections > 0 do table.remove(connections):Disconnect() end end
          end, {})
        end
      `,
    },
    {
      name: "stale guards in a table field or a counter",
      code: dedent`
        local function Component(props)
          local run = React.useRef(0)
          React.useEffect(function()
            local state = { alive = true }
            task.delay(1, function() if state.alive then props.onDone() end end)
            return function() state.alive = false end
          end, { props.onDone })
          React.useEffect(function()
            local current = run.current
            task.delay(1, function() if run.current == current then props.onDone() end end)
            return function() run.current += 1 end
          end, { props.onDone })
        end
      `,
    },
    {
      name: "Instances that destroy themselves and connections of a cancelled tween",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Component(props)
          React.useEffect(function()
            local sound = Instance.new("Sound")
            sound.Parent = workspace
            sound.Ended:Connect(function() sound:Destroy() end)
            sound:Play()
          end, {})
          React.useEffect(function()
            local tween = TweenService:Create(props.frame, TweenInfo.new(1), { Transparency = 1 })
            tween.Completed:Connect(print)
            tween:Play()
            return function() tween:Cancel() end
          end, { props.frame })
        end
      `,
    },
    {
      name: "an owner kept in a ref",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Bag = require(script.Parent.Bag)
          local function Component()
            local bagRef = React.useRef(nil)
            if not bagRef.current then bagRef.current = Bag.new() end
            React.useEffect(function()
              local bag = bagRef.current
              bag:Add(workspace.ChildAdded:Connect(print))
              return function() bagRef.current:Clean() end
            end, {})
            React.useEffect(function()
              bagRef.current:Add(workspace.ChildRemoved:Connect(print))
            end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new() return setmetatable({ items = {} }, Bag) end
          function Bag:Add(item) table.insert(self.items, item) end
          function Bag:Clean() for _, item in self.items do item:Disconnect() end end
          return Bag
        `,
      },
    },
    {
      name: "cleanup through a class and a subscribe function declared next to the component",
      code: dedent`
        local Bag = {}
        Bag.__index = Bag
        function Bag.new()
          return setmetatable({ items = {} }, Bag)
        end
        function Bag:Add(item)
          table.insert(self.items, item)
        end
        function Bag:Clean()
          for _, item in self.items do item:Disconnect() end
        end
        function Bag:Forget()
          table.clear(self.items)
        end
        local listeners = {}
        local function subscribe(listener)
          listeners[listener] = true
          return function() listeners[listener] = nil end
        end
        local function Component(props)
          React.useEffect(function()
            local tasks = Bag.new()
            tasks:Add(workspace.ChildAdded:Connect(print))
            return function() tasks:Clean() end
          end, {})
          React.useEffect(function()
            return subscribe(print)
          end, {})
          React.useEffect(function()
            return if props.paused then nil else subscribe(print)
          end, { props.paused })
          React.useEffect(function()
            local unsubscribe = subscribe(print)
            return function() pcall(unsubscribe) end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup recognizes named cleanup functions and Maid-style ownership: local connection = RunService.Heartbeat:Connect(function()",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function CleanupPatterns(props)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.value) end)
            local function cleanup()
              connection:Disconnect()
            end
            return cleanup
          end, { props })
        end
      `,
    },
    {
      name: "effect cleanup recognizes destroying a proven Instance as connection cleanup",
      code: dedent`
        local function InstanceDestroyCleanup()
          local numberValue = React.useMemo(function() return Instance.new("NumberValue") end, {})
          local transparencyValue = React.useMemo(function()
            local value = Instance.new("NumberValue")
            return value
          end, {})
          React.useEffect(function()
            local createdInsideEffect = Instance.new("BindableEvent")
            createdInsideEffect.Event:Connect(function() print("inside") end)
            numberValue.Changed:Connect(function(value) print(value) end)
            transparencyValue:GetPropertyChangedSignal("Value"):Connect(function() print(transparencyValue.Value) end)
            return function()
              createdInsideEffect:Destroy()
              numberValue:Destroy()
              transparencyValue:Destroy()
            end
          end, { numberValue, transparencyValue })
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: task.spawn(function()",
      code: dedent`
        local function EffectLifetimeValid(props)
          React.useEffect(function() task.spawn(function() print("finishes immediately") end) end, {})
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: local thread",
      code: dedent`
        local function EffectLifetimeValid(props)
          React.useEffect(function()
            local thread
            thread = task.spawn(function()
              task.wait(1)
              print("later")
            end)
            return function() pcall(task.cancel, thread) end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: local cancelled = false",
      code: dedent`
        local function EffectLifetimeValid(props)
          React.useEffect(function()
            local cancelled = false
            task.spawn(function()
              while not cancelled do
                task.wait()
              end
            end)
            return function() cancelled = true end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: local cancelled = false",
      code: dedent`
        local function EffectLifetimeValid(props)
          React.useEffect(function()
            local cancelled = false
            task.spawn(function()
              task.wait(1)
              if not cancelled then
                print("still mounted")
              end
            end)
            return function() cancelled = true end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: ContextActionService:BindActivate(Enum.UserInputType.Gamepad1, Enum.KeyCode.ButtonA)",
      code: dedent`
        local ContextActionService = game:GetService("ContextActionService")
        local function EffectLifetimeValid(props)
          React.useEffect(function()
            ContextActionService:BindActivate(Enum.UserInputType.Gamepad1, Enum.KeyCode.ButtonA)
            return function()
              ContextActionService:UnbindActivate(Enum.UserInputType.Gamepad1, Enum.KeyCode.ButtonA)
            end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup tracks outliving tasks and paired Roblox binding APIs: local connection = RunService:BindToSimulation(function()",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function EffectLifetimeValid(props)
          React.useEffect(function()
            local connection = RunService:BindToSimulation(function() print("simulation") end)
            return function() connection:Disconnect() end
          end, {})
        end
      `,
    },
    {
      name: "handles large-codebase React-Luau patterns without known false positives",
      code: dedent`
        local RunService = game:GetService("RunService")
        return function(props)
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
      name: "effect cleanup follows connections stored in ref fields and collections (useConnections)",
      code: dedent`
        local function useConnections(instance, names)
          local listener = React.useRef(nil)
          local named = React.useRef({})
          React.useEffect(function()
            local connections = {}
            table.insert(connections, instance.Changed:Connect(print))
            listener.current = instance.Destroying:Connect(print)
            for _, name in names do
              named.current[name] = instance:GetPropertyChangedSignal(name):Connect(print)
            end
            return function()
              for _, connection in connections do
                connection:Disconnect()
              end
              listener.current:Disconnect()
              for _, connection in pairs(named.current) do
                connection:Disconnect()
              end
            end
          end, { instance, names })
        end
      `,
    },
    {
      name: "effect cleanup accepts destroying an ancestor of a connected Instance (useAncestor)",
      code: dedent`
        local function useLength(setLength)
          React.useEffect(function()
            local container = Instance.new("Folder")
            local sound = Instance.new("Sound")
            sound.Parent = container
            sound:GetPropertyChangedSignal("TimeLength"):Connect(function() setLength(sound.TimeLength) end)
            return function() container:Destroy() end
          end, {})
        end
      `,
    },
    {
      name: "effect cleanup accepts tasks that check a flag the cleanup changes (useCancelled)",
      code: dedent`
        local function useLoaded(id)
          local loaded, setLoaded = React.useState(false)
          React.useEffect(function()
            local cancelled = false
            task.spawn(function()
              task.wait(1)
              if cancelled then return end
              setLoaded(true)
            end)
            return function() cancelled = true end
          end, { id })
          return loaded
        end
      `,
    },
    {
      name: "effect cleanup accepts tasks that check a flag the cleanup changes (useMounted)",
      code: dedent`
        local function useLoaded(id)
          local loaded, setLoaded = React.useState(false)
          React.useEffect(function()
            local isMounted = true
            task.spawn(function()
              task.wait(1)
              if isMounted and id then setLoaded(true) end
            end)
            return function() isMounted = false end
          end, { id })
          return loaded
        end
      `,
    },
    {
      name: "binding animation owns its connection cleanup",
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
      name: "a class whose cleanup method disconnects what it holds owns the connection, whatever the owner is called",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Bag = require(script.Parent.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		tasks:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
          		tasks:Connect(props.changed, function() print("changed") end)
          		return function() tasks:Destroy() end
          	end, { props.value })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          	return item
          end
          function Bag:Connect(signal, fn)
          	return self:Add(signal:Connect(fn))
          end
          function Bag:Clean()
          	for _, item in self.items do
          		item:Disconnect()
          	end
          	table.clear(self.items)
          end
          Bag.Destroy = Bag.Clean
          return Bag
        `,
      },
    },
    {
      name: "a connection kept in a local is owned by the class it is handed to, and a method cleans everything when its optional argument is left out",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Bag = require(script.Parent.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		local connection = RunService.Heartbeat:Connect(function() print(props.value) end)
          		tasks:Add(connection)
          		return function() tasks:Clean() end
          	end, { props.value })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          end
          function Bag:Clean(index)
          	if index then
          		self.items[index]:Disconnect()
          	else
          		for _, item in self.items do
          			item:Disconnect()
          		end
          	end
          end
          return Bag
        `,
      },
    },
    {
      name: "packages are found where the Rojo project maps them, whatever their folder is called",
      config: { ignore: ["vendor/"] },
      files: {
        "default.project.json": JSON.stringify({
          name: "game",
          tree: { $className: "DataModel", ReplicatedStorage: { Packages: { $path: "vendor/wally" } } },
        }),
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Packages = game:GetService("ReplicatedStorage").Packages
          local Bag = require(Packages.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		tasks:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
          		return function() tasks:Destroy() end
          	end, { props.value })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "vendor/wally/Bag.lua": dedent`
          return require(script.Parent._Index["acme_bag@1.0.0"]["bag"])
        `,
        "vendor/wally/_Index/acme_bag@1.0.0/bag/init.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          end
          function Bag:Destroy()
          	for _, item in self.items do
          		item:Disconnect()
          	end
          end
          return Bag
        `,
      },
    },
    {
      name: "classes from installed packages are read through a project module and the package link that re-export them",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Bag = require(script.Parent.Shared.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		tasks:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
          		return function() tasks:Destroy() end
          	end, { props.value })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "Shared/Bag.luau": dedent`
          return require(game:GetService("ReplicatedStorage").Packages.Bag)
        `,
        "Packages/Bag.lua": dedent`
          return require(script.Parent._Index["acme_bag@1.0.0"]["bag"])
        `,
        "Packages/_Index/acme_bag@1.0.0/bag/init.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          	return item
          end
          function Bag:Connect(signal, fn)
          	return self:Add(signal:Connect(fn))
          end
          function Bag:Clean()
          	for _, item in self.items do
          		item:Disconnect()
          	end
          	table.clear(self.items)
          end
          Bag.Destroy = Bag.Clean
          return Bag
        `,
      },
    },
    {
      name: "a function handed to an owner the cleanup releases runs as cleanup",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Bag = require(script.Parent.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		if props.enabled then
          			RunService:BindToRenderStep("Spin", 1, function() end)
          			tasks:Add(function()
          				RunService:UnbindFromRenderStep("Spin")
          			end)
          		end
          		return function() tasks:Destroy() end
          	end, { props.enabled })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          end
          function Bag:Destroy()
          	for _, item in self.items do
          		if type(item) == "function" then item() else item:Disconnect() end
          	end
          end
          return Bag
        `,
      },
    },
    {
      name: "cleanup reaches threads through the collection they were inserted into and connections through the local functions it calls",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Marker(props)
          React.useEffect(function()
            local threads = {}
            local connection
            for _, item in props.items do
              local thread = task.delay(1, function() print(item) end)
              table.insert(threads, thread)
            end
            connection = RunService.RenderStepped:Connect(function() end)
            local function stop()
              connection:Disconnect()
            end
            return function()
              for _, thread in threads do
                if coroutine.status(thread) ~= "dead" then task.cancel(thread) end
              end
              stop()
            end
          end, { props.items })
        end
      `,
    },
    {
      name: "a thread kept in a ref is cancelled by the unmount cleanup of another effect",
      code: dedent`
        local function Pulse(props)
          local pending = React.useRef(nil)
          local leaving = React.useRef({})
          React.useEffect(function()
            return function()
              if pending.current then task.cancel(pending.current) end
              for _, thread in leaving.current do task.cancel(thread) end
            end
          end, {})
          React.useEffect(function()
            if pending.current then task.cancel(pending.current) end
            pending.current = task.delay(1, function() pending.current = nil end)
            table.insert(leaving.current, task.delay(2, function() print(props.value) end))
          end, { props.value })
        end
      `,
    },
    {
      name: "a spawned task that only preloads assets touches nothing the component owns",
      code: dedent`
        local ContentProvider = game:GetService("ContentProvider")
        local function Icons(props)
          React.useEffect(function()
            task.spawn(function()
              ContentProvider:PreloadAsync({ props.icon })
            end)
          end, { props.icon })
        end
      `,
    },
    {
      name: "nested functions may connect to Instances they create and schedule short work from handlers",
      code: dedent`
        local function Burst(props)
          React.useEffect(function()
            local connection = props.signal:Connect(function()
              local light = Instance.new("PointLight")
              light.Changed:Connect(print)
              task.defer(print, "next frame")
              task.delay(1, light.Destroy, light)
            end)
            return function() connection:Disconnect() end
          end, { props.signal })
        end
      `,
    },
    {
      name: "Instances the effect destroys, hands off, nests in its own Instances or leaves to the component's host",
      code: dedent`
        local Debris = game:GetService("Debris")
        local function Preview(props)
          local viewportRef = React.useRef(nil)
          local model, setModel = React.useState(nil)
          React.useEffect(function()
            local world = Instance.new("WorldModel")
            local rig = props.character:Clone()
            local humanoid = rig:FindFirstChildOfClass("Humanoid")
            local animator = Instance.new("Animator")
            animator.Parent = humanoid
            rig.Parent = world
            world.Parent = viewportRef.current
            local spark = props.spark:Clone()
            spark.Parent = workspace
            local fade = task.delay(1, function() spark:Destroy() end)
            local hit = props.hit:Clone()
            hit.Parent = workspace
            Debris:AddItem(hit, 2)
            local copy = props.template:Clone()
            copy.Parent = workspace
            setModel(copy)
            return function()
              world:Destroy()
              task.cancel(fade)
            end
          end, { props.character })
          React.useEffect(function()
            local glow = Instance.new("Highlight")
            glow.Parent = viewportRef.current
          end, {})
          return React.createElement("ViewportFrame", { ref = viewportRef }, { Model = model and React.createElement(props.render, { model = model }) })
        end
      `,
    },
    {
      name: "a clone kept in state is destroyed by the effect that parents it",
      code: dedent`
        local function Viewer(props)
          local model, setModel = React.useState(nil)
          React.useEffect(function()
            setModel(props.template:Clone())
          end, { props.template })
          React.useEffect(function()
            if not model then return end
            model.Parent = workspace
            return function() model:Destroy() end
          end, { model })
        end
      `,
    },
    {
      name: "global settings the cleanup puts back",
      code: dedent`
        local StarterGui = game:GetService("StarterGui")
        local UserInputService = game:GetService("UserInputService")
        local function Match(props)
          React.useEffect(function()
            StarterGui:SetCoreGuiEnabled(Enum.CoreGuiType.PlayerList, not props.inMatch)
            UserInputService.MouseIconEnabled = false
            return function()
              StarterGui:SetCoreGuiEnabled(Enum.CoreGuiType.PlayerList, true)
              UserInputService.MouseIconEnabled = true
            end
          end, { props.inMatch })
        end
      `,
    },
    {
      name: "tweens on the component's own Instances, or ones it cancels",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local Lighting = game:GetService("Lighting")
        local function Zoom(props)
          local frameRef = React.useRef(nil)
          local fovTween = React.useRef(nil)
          React.useEffect(function()
            TweenService:Create(frameRef.current, TweenInfo.new(1), { Size = props.size }):Play()
            local camera = workspace.CurrentCamera
            if fovTween.current then fovTween.current:Cancel() end
            local tween = TweenService:Create(camera, TweenInfo.new(1), { FieldOfView = props.fov })
            fovTween.current = tween
            tween:Play()
            local fade = TweenService:Create(Lighting, TweenInfo.new(1), { ExposureCompensation = 1 })
            fade:Play()
            return function() fade:Cancel() end
          end, { props.size, props.fov })
          return React.createElement("Frame", { ref = frameRef })
        end
      `,
    },
    {
      name: "the function a subscription returns is called in cleanup, and functions that return a getter or release themselves are not subscriptions",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Store = require(script.Parent.Store)
          local function Component(props)
          	React.useEffect(function()
          		local unsubscribe = Store.subscribe(props.onChange)
          		Store.select(props.selector)
          		Store.flash(props.signal)
          		return function() unsubscribe() end
          	end, { props.onChange, props.selector, props.signal })
          	return nil
          end
          return Component
        `,
        "Store.luau": store,
      },
    },
    {
      name: "lowercase disconnect releases a connection",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Ticker(props)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
            return function() connection:disconnect() end
          end, { props.id })
          return nil
        end
      `,
    },
    {
      name: "a task that checks a ref flag the cleanup clears",
      code: dedent`
        local function Poller(props)
          local mounted = React.useRef(true)
          React.useEffect(function()
            task.spawn(function()
              while mounted.current do
                task.wait(1)
                props.poll()
              end
            end)
            return function() mounted.current = false end
          end, {})
          return nil
        end
      `,
    },
    {
      name: "a delayed task that only destroys what the effect made is cleanup itself",
      code: dedent`
        local function Spark(props)
          React.useEffect(function()
            local spark = script.Spark:Clone()
            spark.Parent = workspace
            task.delay(2, function()
              if spark.Parent then
                spark:Destroy()
              end
            end)
          end, { props.hit })
          return nil
        end
      `,
    },
    {
      name: "cleanup returned on every path after the connection is made, or released before the effect ends without one",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Ticker(props)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
            if props.flag then
              return function() connection:Disconnect() end
            else
              return function()
                connection:Disconnect()
                print("done")
              end
            end
          end, { props.flag })
          React.useEffect(function()
            if props.flag then
              local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
              return function() connection:Disconnect() end
            end
          end, { props.flag })
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
            if props.flag then
              return function() connection:Disconnect() end
            end
            connection:Disconnect()
          end, { props.flag })
          return nil
        end
      `,
    },
    {
      name: "cleanup guarded by the resource it releases, or by the condition that made it",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Animated(props)
          React.useEffect(function()
            local connection
            if props.onStep then
              connection = RunService.RenderStepped:Connect(props.onStep)
            end
            if connection then
              return function() connection:Disconnect() end
            end
            return function() end
          end, { props.onStep })
          React.useEffect(function()
            local connection
            if props.onStep then
              connection = RunService.RenderStepped:Connect(props.onStep)
            end
            if props.onStep then
              return function() connection:Disconnect() end
            end
          end, { props.onStep })
          return nil
        end
      `,
    },
  ],
  invalid: [
    {
      name: "a parented Instance kept in a table next to a released connection",
      code: dedent`
        local function Sound(props)
          React.useEffect(function()
            local effects = {
              sound = Instance.new("Sound", workspace),
              connection = workspace.Changed:Connect(print),
            }
            effects.sound:Play()
            return function() effects.connection:Disconnect() end
          end, { props.id })
        end
      `,
      errors: [{ line: 4, message: "Effect creates parented Instance without cleaning it up" }],
    },
    {
      name: "a component function that releases another ref",
      code: dedent`
        local function Clock(props)
          local connection = React.useRef(nil)
          local other = React.useRef(nil)
          local function stop() other.current:Disconnect() end
          React.useEffect(function()
            connection.current = RunService.Heartbeat:Connect(props.step)
            return stop
          end, { props.step })
        end
      `,
      errors: [{ line: 6 }],
    },
    {
      name: "a mounted flag set by another effect does not stop the task of an earlier run",
      code: dedent`
        local function Component(props)
          local mounted = React.useRef(true)
          React.useEffect(function()
            return function()
              mounted.current = false
            end
          end, {})
          React.useEffect(function()
            task.spawn(function()
              while mounted.current do
                task.wait(1)
                props.onTick()
              end
            end)
          end, { props.onTick })
        end
      `,
      errors: [{ line: 9, column: 5 }],
    },
    {
      name: "cleanup that looks similar but releases nothing",
      code: dedent`
        local function Component()
          React.useEffect(function()
            local connections = {}
            table.insert(connections, workspace.ChildAdded:Connect(print))
            return function() for i = 1, #connections do print(connections[i]) end end
          end, {})
          React.useEffect(function()
            local state = { alive = true }
            task.delay(1, function() print("done") end)
            return function() state.alive = false end
          end, {})
        end
      `,
      errors: [{ line: 4 }, { line: 9 }],
    },
    {
      name: "an owner kept in a ref that is cleaned only on unmount while the effect runs again",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Bag = require(script.Parent.Bag)
          local function Component(props)
            local bagRef = React.useRef(nil)
            if not bagRef.current then bagRef.current = Bag.new() end
            React.useEffect(function()
              bagRef.current:Add(props.signal:Connect(print))
            end, { props.signal })
            React.useEffect(function()
              return function() bagRef.current:Clean() end
            end, {})
            return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new() return setmetatable({ items = {} }, Bag) end
          function Bag:Add(item) table.insert(self.items, item) end
          function Bag:Clean() for _, item in self.items do item:Disconnect() end end
          return Bag
        `,
      },
      errors: [{ line: 7, file: "Component.luau" }],
    },
    {
      name: "an effect passed through a custom hook",
      code: dedent`
        local function useMount(effect)
          React.useEffect(effect, {})
        end
        local function Component(props)
          useMount(function()
            props.signal:Connect(props.onChange)
          end)
          return React.createElement("Frame")
        end
      `,
      errors: [{ line: 6 }],
    },
    {
      name: "a subscription whose returned unsubscribe function is thrown away",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Store = require(script.Parent.Store)
          local function Component(props)
          	local value, setValue = React.useBinding(0)
          	React.useEffect(function()
          		Store.subscribe(props.onChange)
          		React.__subscribeToBinding(props.binding, setValue)
          	end, { props.onChange, props.binding })
          	return nil
          end
          return Component
        `,
        "Store.luau": store,
      },
      errors: [{ line: 6, file: "Component.luau", message: "Effect creates subscription without cleaning it up", highlights: [{ line: 6, column: 3, endLine: 6, endColumn: 18 }, { line: 7, column: 3, endLine: 7, endColumn: 29 }] }],
    },
    {
      name: "a tween on the camera keeps running after the effect runs again or unmounts",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Zoom(props)
          React.useEffect(function()
            TweenService:Create(workspace.CurrentCamera, TweenInfo.new(1), { FieldOfView = props.fov }):Play()
          end, { props.fov })
        end
      `,
      errors: [{ line: 4, column: 5, severity: "suggestion", message: "Effect creates tween on a shared Instance without cleaning it up" }],
    },
    {
      name: "global settings an effect changes and never restores",
      code: dedent`
        local GamepadService = game:GetService("GamepadService")
        local StarterGui = game:GetService("StarterGui")
        local UserInputService = game:GetService("UserInputService")
        local function Menu(props)
          React.useEffect(function()
            StarterGui:SetCoreGuiEnabled(Enum.CoreGuiType.Backpack, false)
            UserInputService.MouseBehavior = Enum.MouseBehavior.Default
            task.defer(function()
              GamepadService:EnableGamepadCursor(props.first)
            end)
          end, { props.first })
        end
      `,
      errors: [
        { line: 6, column: 5, severity: "suggestion", message: "Effect changes whether Enum.CoreGuiType.Backpack is shown but its cleanup never changes it back" },
        { line: 7, column: 5, severity: "suggestion", message: "Effect changes UserInputService.MouseBehavior but its cleanup never changes it back" },
        { line: 8, column: 5, severity: "suggestion", message: "Effect creates deferred task without cleaning it up" },
        { line: 9, column: 7, severity: "suggestion", message: "Effect changes the gamepad cursor but its cleanup never changes it back" },
      ],
    },
    {
      name: "an effect parents a new Instance its cleanup never destroys",
      code: dedent`
        local function Ping(props)
          React.useEffect(function()
            local marker = props.template:Clone()
            marker.Position = props.position
            marker.Parent = workspace
          end, { props.position })
        end
      `,
      errors: [{ line: 3, column: 20, severity: "warning", message: "Effect creates parented Instance without cleaning it up" }],
    },
    {
      name: "a new Instance kept in state or a ref and parented by the component is never destroyed",
      code: dedent`
        local Lighting = game:GetService("Lighting")
        local function Viewer(props)
          local model, setModel = React.useState(nil)
          local blurRef = React.useRef(nil)
          React.useEffect(function()
            local copy = props.template:Clone()
            setModel(copy)
          end, { props.template })
          React.useEffect(function()
            if model then model.Parent = workspace end
          end, { model })
          React.useEffect(function()
            blurRef.current = Instance.new("BlurEffect")
            blurRef.current.Parent = Lighting
          end, {})
        end
      `,
      errors: [
        { line: 6, column: 18, message: "Effect keeps a new Instance in state as model and the component parents it, but nothing destroys it" },
        { line: 13, column: 23, message: "Effect keeps a new Instance in blurRef.current and the component parents it, but nothing destroys it" },
      ],
    },
    {
      name: "connections a nested function drops cannot be released by the cleanup",
      code: dedent`
        local function useHealth(player, signal)
          local health, setHealth = React.useState(0)
          React.useEffect(function()
            local function onCharacter(character)
              local humanoid = character:WaitForChild("Humanoid")
              humanoid:GetPropertyChangedSignal("Health"):Connect(function() setHealth(humanoid.Health) end)
            end
            local connection = player.CharacterAdded:Connect(onCharacter)
            local thread = task.spawn(function()
              signal:Wait()
              signal:Connect(setHealth)
            end)
            return function()
              connection:Disconnect()
              task.cancel(thread)
            end
          end, { player, signal })
          return health
        end
      `,
      errors: [
        {
          line: 6,
          column: 7,
          severity: "warning",
          message: "Effect cleanup cannot reach the connection/subscription made in this nested function",
          highlights: [{ line: 6, column: 7, endLine: 6, endColumn: 58 }, { line: 11, column: 7, endLine: 11, endColumn: 21 }],
        },
      ],
    },
    {
      name: "work scheduled from a task the cleanup cancels keeps running once the outer task has run",
      code: dedent`
        local function Marker(props)
          React.useEffect(function()
            local thread = task.delay(1, function()
              task.delay(2, function() props.onExpired() end)
            end)
            return function() task.cancel(thread) end
          end, { props.amount })
        end
      `,
      errors: [{ line: 4, column: 7, severity: "warning", message: /Effect cleanup cannot reach the delayed task/ }],
    },
    {
      name: "a connection handed to an object the cleanup never cleans",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function CleanupPatterns(props)
          React.useEffect(function()
            props.maid:GiveTask(RunService.Heartbeat:Connect(function() print(props.value) end))
            props.trove:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
            local animationMaid = props.maid
            animationMaid:Add(task.spawn(function() task.wait(1) end))
          end, { props })
        end
      `,
      errors: [
        { line: 4, column: 25, message: "Effect hands a connection/subscription to props.maid, but its cleanup never cleans props.maid" },
        { line: 5, column: 21, message: "Effect hands a connection/subscription to props.trove, but its cleanup never cleans props.trove" },
        { line: 7, column: 23, message: "Effect hands a yielding spawned task to animationMaid, but its cleanup never cleans animationMaid" },
      ],
    },
    {
      name: "cleanup methods that only store more or call stored functions do not release what the class holds",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local RunService = game:GetService("RunService")
          local Bag = require(script.Parent.Bag)
          local function Component(props)
          	React.useEffect(function()
          		local tasks = Bag.new()
          		tasks:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
          		return function() tasks:Add(nil) tasks:Fire() end
          	end, { props.value })
          	return React.createElement("Frame")
          end
          return Component
        `,
        "Bag.luau": dedent`
          local Bag = {}
          Bag.__index = Bag
          function Bag.new()
          	return setmetatable({ items = {} }, Bag)
          end
          function Bag:Add(item)
          	table.insert(self.items, item)
          	return item
          end
          function Bag:Fire()
          	for key in self.items do
          		self.items[key]()
          	end
          end
          function Bag:Clean()
          	for _, item in self.items do
          		item:Disconnect()
          	end
          	table.clear(self.items)
          end
          Bag.Destroy = Bag.Clean
          return Bag
        `,
      },
      errors: [
        { line: 7, file: "Component.luau", message: "Effect hands a connection/subscription to tasks, but tasks:Add, tasks:Fire in its cleanup do not release what tasks holds" },
      ],
    },
    {
      name: "a class and a subscribe function declared next to the component are read like required ones",
      code: dedent`
        local Bag = {}
        Bag.__index = Bag
        function Bag.new()
          return setmetatable({ items = {} }, Bag)
        end
        function Bag:Add(item)
          table.insert(self.items, item)
        end
        function Bag:Clean()
          for _, item in self.items do item:Disconnect() end
        end
        function Bag:Forget()
          table.clear(self.items)
        end
        local listeners = {}
        local function subscribe(listener)
          listeners[listener] = true
          return function() listeners[listener] = nil end
        end
        local function Component(props)
          React.useEffect(function()
            local tasks = Bag.new()
            tasks:Add(workspace.ChildAdded:Connect(print))
            return function() tasks:Forget() end
          end, {})
          React.useEffect(function()
            subscribe(print)
          end, {})
        end
      `,
      errors: [
        { line: 23, message: "Effect hands a connection/subscription to tasks, but tasks:Forget in its cleanup does not release what tasks holds" },
        { line: 27, message: "Effect creates subscription without cleaning it up" },
      ],
    },
    {
      name: "connection outlives its effect",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.title) end)
          end, { props.title })
        end
      `,
      errors: [
        { line: 4, column: 24, endLine: 4, endColumn: 52, message: "Effect creates connection/subscription without cleaning it up", highlights: [{"line":4,"column":24,"endLine":4,"endColumn":52}] },
      ],
    },
    {
      name: "arbitrary Destroy method does not prove connection ownership",
      code: dedent`
        local function UnprovenDestroy(props)
          React.useEffect(function()
            props.customSignal.Changed:Connect(function() print("custom") end)
            return function() props.customSignal:Destroy() end
          end, { props })
        end
      `,
      errors: [
        { line: 3, column: 5 },
      ],
    },
    {
      name: "arbitrary Add method does not prove cleanup ownership",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function CleanupManagerInvalid(props)
          React.useEffect(function()
            props.list:Add(RunService.Heartbeat:Connect(function() print("not a cleanup manager") end))
          end, { props })
        end
      `,
      errors: [
        { line: 4, column: 20 },
      ],
    },
    {
      name: "effect cleanup downgrades low-risk one-shot scheduled work but keeps outliving tasks as warnings: task.spawn(function()",
      code: dedent`
        local function EffectLifetimeInvalid()
          React.useEffect(function()
            task.spawn(function()
              task.wait(1)
              print("outlives effect")
            end)
          end, {})
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Effect creates yielding spawned task without cleaning it up", severity: "warning", help: "The task keeps running after the effect because it yields at task.wait. Cancel the task in the effect's cleanup" },
      ],
    },
    {
      name: "effect cleanup downgrades low-risk one-shot scheduled work but keeps outliving tasks as warnings: task.defer(function()",
      code: dedent`
        local function EffectLifetimeInvalid()
          React.useEffect(function() task.defer(function() print("deferred") end) end, {})
        end
      `,
      errors: [
        { line: 2, column: 30, message: "Effect creates deferred task without cleaning it up", severity: "suggestion", help: "The task runs after the effect has finished. Cancel the task in the effect's cleanup" },
      ],
    },
    {
      name: "effect cleanup downgrades low-risk one-shot scheduled work but keeps outliving tasks as warnings: task.delay(1, function()",
      code: dedent`
        local function EffectLifetimeInvalid()
          React.useEffect(function() task.delay(1, function() print("delayed") end) end, {})
        end
      `,
      errors: [
        { line: 2, column: 30, message: "Effect creates delayed task without cleaning it up", severity: "warning", help: "The task runs after the effect has finished. Cancel the task in the effect's cleanup" },
      ],
    },
    {
      name: "effect cleanup downgrades low-risk one-shot scheduled work but keeps outliving tasks as warnings: ContextActionService:BindActivate(Enum.UserInputType.Gamepad1, Enum.KeyCode.ButtonA)",
      code: dedent`
        local ContextActionService = game:GetService("ContextActionService")
        local function EffectLifetimeInvalid()
          React.useEffect(function()
            ContextActionService:BindActivate(Enum.UserInputType.Gamepad1, Enum.KeyCode.ButtonA)
          end, {})
        end
      `,
      errors: [
        { line: 4, column: 5, message: "Effect creates ContextAction activation binding without cleaning it up", severity: "warning", help: "Call UnbindActivate with the same input type in the effect's cleanup" },
      ],
    },
    {
      name: "effect cleanup downgrades low-risk one-shot scheduled work but keeps outliving tasks as warnings: RunService:BindToSimulation(function()",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function EffectLifetimeInvalid()
          React.useEffect(function() RunService:BindToSimulation(function() print("simulation") end) end, {})
        end
      `,
      errors: [
        { line: 3, column: 30, message: "Effect creates BindToSimulation connection without cleaning it up", severity: "warning", help: "Disconnect it in the effect's cleanup" },
      ],
    },
    {
      name: "effect cleanup follows connections stored in ref fields and collections (useLeak)",
      code: dedent`
        local function useLeak(instance)
          local listener = React.useRef(nil)
          React.useEffect(function()
            listener.current = instance.Changed:Connect(print)
            return function() listener:Disconnect() end
          end, { instance })
        end
      `,
      errors: [
        { line: 4, column: 24 },
      ],
    },
    {
      name: "effect cleanup accepts destroying an ancestor of a connected Instance (useUnrelated)",
      code: dedent`
        local function useLength(setLength)
          React.useEffect(function()
            local container = Instance.new("Folder")
            local sound = Instance.new("Sound")
            sound.Parent = container
            sound:GetPropertyChangedSignal("TimeLength"):Connect(function() setLength(sound.TimeLength) end)
            return function() Instance.new("Folder"):Destroy() end
          end, {})
        end
      `,
      errors: [
        { line: 6, column: 5 },
      ],
    },
    {
      name: "effect cleanup accepts tasks that check a flag the cleanup changes (useIgnored)",
      code: dedent`
        local function useLoaded(id)
          local loaded, setLoaded = React.useState(false)
          React.useEffect(function()
            local done = false
            task.spawn(function()
              task.wait(1)
              done = true
              setLoaded(true)
            end)
            return function() done = true end
          end, { id })
          return loaded
        end
      `,
      errors: [
        { line: 5, column: 5 },
      ],
    },
    {
      name: "effects that return a resource instead of a cleanup function are errors",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Direct()
          React.useEffect(function() return RunService.Heartbeat:Connect(function() end) end, {})
          return nil
        end
        local function Named()
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() end)
            return connection
          end, {})
          return nil
        end
        return { Direct = Direct, Named = Named }
      `,
      errors: [
        { line: 3, column: 37, message: "Effect returns a connection/subscription instead of a cleanup function", severity: "error", fixPreview: {"kind":"pattern","before":"return signal:Connect(onChanged)","after":"local connection = signal:Connect(onChanged)\n\nreturn function()\n\tconnection:Disconnect()\nend","note":"React calls the returned function on unmount and before the effect runs again"} },
        { line: 8, column: 24, severity: "error", fixPreview: {"kind":"pattern","before":"return signal:Connect(onChanged)","after":"local connection = signal:Connect(onChanged)\n\nreturn function()\n\tconnection:Disconnect()\nend","note":"React calls the returned function on unmount and before the effect runs again"} },
      ],
    },
    {
      name: "a lowercase connect is a connection too",
      code: dedent`
        local function Listener(props)
          React.useEffect(function()
            props.store.changed:connect(function(state) props.onChange(state) end)
          end, { props.store })
          return nil
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Effect creates connection/subscription without cleaning it up" },
      ],
    },
    {
      name: "a one-shot connection still fires after the effect runs again or unmounts",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function DeathWatcher(props)
          React.useEffect(function()
            props.humanoid.Died:Once(function() props.onDied() end)
          end, { props.humanoid })
          React.useEffect(function()
            RunService.Heartbeat:Once(function() props.onFrame() end)
          end, { props.onFrame })
          React.useEffect(function()
            local connection = props.humanoid.Died:Once(function() props.onDied() end)
            return function() connection:Disconnect() end
          end, { props.humanoid })
          return nil
        end
      `,
      errors: [
        { line: 4, column: 5, message: "Effect creates connection/subscription without cleaning it up", severity: "warning" },
        { line: 7, column: 5, severity: "suggestion" },
      ],
    },
    {
      name: "a coroutine started with coroutine.wrap outlives the effect like a spawned task",
      code: dedent`
        local function Ticker(props)
          React.useEffect(function()
            coroutine.wrap(function()
              while true do
                task.wait(1)
                props.tick()
              end
            end)()
          end, {})
          React.useEffect(function()
            local alive = true
            coroutine.wrap(function()
              while alive do
                task.wait(1)
                props.tick()
              end
            end)()
            return function() alive = false end
          end, {})
          return nil
        end
      `,
      errors: [
        { line: 3, column: 5, message: "Effect creates yielding spawned task without cleaning it up", severity: "warning" },
      ],
    },
    {
      name: "a tween that repeats forever on an Instance the component does not own",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Pulse(props)
          local ref = React.useRef(nil)
          React.useEffect(function()
            local tween = TweenService:Create(props.part, TweenInfo.new(1, Enum.EasingStyle.Sine, Enum.EasingDirection.InOut, -1, true), { Transparency = 1 })
            tween:Play()
          end, { props.part })
          React.useEffect(function()
            TweenService:Create(ref.current, TweenInfo.new(1, Enum.EasingStyle.Sine, Enum.EasingDirection.InOut, -1), { Rotation = 360 }):Play()
          end, { props.speed })
          React.useEffect(function()
            TweenService:Create(props.part, TweenInfo.new(1), { Transparency = 1 }):Play()
          end, { props.part })
          return React.createElement("Frame", { ref = ref })
        end
      `,
      errors: [
        {
          line: 5,
          column: 19,
          message: "Effect creates looping tween without cleaning it up",
          severity: "warning",
          help: "The tween never stops changing props.part. Cancel the tween in the effect's cleanup",
        },
      ],
    },
    {
      name: "a helper that returns a connection hands it to the effect",
      code: dedent`
        local UserInputService = game:GetService("UserInputService")
        local function bindInput(callback)
          return UserInputService.InputBegan:Connect(callback)
        end
        local function Input(props)
          local function subscribe()
            return UserInputService.InputEnded:Connect(function() props.onEnd() end)
          end
          React.useEffect(function()
            subscribe()
            bindInput(function() props.onInput() end)
          end, { props.onInput })
          React.useEffect(function()
            local connection = bindInput(function() props.onInput() end)
            return function() connection:Disconnect() end
          end, { props.onInput })
          return nil
        end
      `,
      errors: [
        { line: 10, column: 5, message: "Effect creates connection/subscription without cleaning it up" },
      ],
    },
    {
      name: "cleanup returned on only some of the paths after the connection is made",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Ticker(props)
          React.useEffect(function()
            if not props.enabled then return end
            local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
            if props.flag then
              return function() connection:Disconnect() end
            end
          end, { props.enabled, props.flag })
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(props.id) end)
            if props.paused then
              return
            end
            return function() connection:Disconnect() end
          end, { props.paused })
          return nil
        end
      `,
      errors: [
        {
          line: 5,
          column: 24,
          message: "Effect only cleans up its connection/subscription on some paths",
          severity: "warning",
          help: "Return the cleanup on every path",
        },
        { line: 11, column: 24, message: "Effect only cleans up its connection/subscription on some paths" },
      ],
    },
  ],
});
