import type { FixPreview } from "../types";

const examples: Record<string, FixPreview> = {
  "react-luau/no-mutating-state-updater": {
    before: `setItems(function(previous)
\ttable.insert(previous, item)
\treturn previous
end)`,
    after: `setItems(function(previous)
\tlocal nextItems = table.clone(previous)
\ttable.insert(nextItems, item)
\treturn nextItems
end)`,
    note: "Copy any nested table being changed as well",
  },

  "react-luau/no-derived-state-in-updater": {
    before: `local count = React.useMemo(function()
\treturn #items
end, { items })

local function addItem(item)
\tsetItems(function(previous)
\t\tif count >= MAX_ITEMS then
\t\t\treturn previous
\t\tend
\t\treturn appendItem(previous, item)
\tend)
end`,
    after: `local function addItem(item)
\tsetItems(function(previous)
\t\tif #previous >= MAX_ITEMS then
\t\t\treturn previous
\t\tend
\t\treturn appendItem(previous, item)
\tend)
end`,
    note: "Fast clicks run several updaters before the next render. They all saw the same count, so the limit could be passed. #previous counts every earlier click",
  },

  "react-luau/no-call-component-as-function": {
    before: `local child = Child({ value = value })`,
    after: `local child = React.createElement(Child, { value = value })`,
    note: "Give the child its own component identity and hook lifecycle",
  },

  "react-luau/no-create-binding-in-render": {
    before: `local value, setValue = React.createBinding(0)`,
    after: `local value, setValue = React.useBinding(0)`,
    note: "Keep the binding and updater stable across renders",
  },

  "react-luau/no-binding-getvalue-in-render": {
    before: `Text = tostring(value:getValue())`,
    after: `Text = value:map(function(current)
\treturn tostring(current)
end)`,
    note: "Map the binding so later updates reach the prop",
  },

  "react-luau/usememo-must-return": {
    before: `local result = React.useMemo(function()
\tcalculateValue(input)
end, { input })`,
    after: `local result = React.useMemo(function()
\treturn calculateValue(input)
end, { input })`,
    note: "Return the calculated value instead of discarding it",
  },

  "react-luau/no-memo-without-deps": {
    before: `local sorted = React.useMemo(function()
\treturn sortItems(items)
end)`,
    after: `local sorted = React.useMemo(function()
\treturn sortItems(items)
end, { items })`,
    note: "List every value the callback reads so the result only changes when they do",
  },

  "react-luau/no-setter-as-event-handler": {
    before: `return React.createElement("TextBox", {
\t[React.Change.Text] = setText,
})`,
    after: `return React.createElement("TextBox", {
\t[React.Change.Text] = function(rbx)
\t\tsetText(rbx.Text)
\tend,
})`,
    note: "React-Luau passes the Instance as the first handler argument",
  },

  "react-luau/parse-error": {
    before: `return React.createElement("Frame", {
\tVisible = true,
)`,
    after: `return React.createElement("Frame", {
\tVisible = true,
})`,
    note: "Close the props table before closing the call. Parse errors can also come from unsupported syntax. Inspect the reported location before applying a repair.",
  },

  "react-luau/rules-of-hooks": {
    before: `if enabled then
\tlocal value = React.useMemo(function()
\t\treturn computeValue()
\tend, {})
end`,
    after: `local value = React.useMemo(function()
\treturn computeValue()
end, {})

if enabled then
\t-- use value here
end`,
    note: "Keep hook calls at the top level, then branch on their results.",
  },

  "react-luau/exhaustive-deps": {
    before: `React.useEffect(function()
\tprint(value)
end, {})`,
    after: `React.useEffect(function()
\tprint(value)
end, { value })`,
    note: "Make the dependency table match the reactive values captured by the hook callback.",
  },

  "react-luau/effect-needs-cleanup": {
    before: `React.useEffect(function()
\tlocal connection = signal:Connect(onChanged)
end, { signal, onChanged })`,
    after: `React.useEffect(function()
\tlocal connection = signal:Connect(onChanged)
\treturn function()
\t\tconnection:Disconnect()
\tend
end, { signal, onChanged })`,
    note: "Return cleanup from the same effect that creates the owned resource.",
  },

  "react-luau/no-discarded-cleanup": {
    before: `React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\tlocal store = waitForStore()
\t\treturn store.Changed:Connect(onChanged)
\tend)
\treturn function()
\t\ttask.cancel(thread)
\tend
end, {})`,
    after: `React.useEffect(function()
\tlocal connection
\tlocal thread = task.spawn(function()
\t\tlocal store = waitForStore()
\t\tconnection = store.Changed:Connect(onChanged)
\tend)
\treturn function()
\t\ttask.cancel(thread)
\t\tif connection then
\t\t\tconnection:Disconnect()
\t\tend
\tend
end, {})`,
    note: "task.spawn drops what its function returns, so keep the connection where the effect cleanup can reach it",
  },

  "react-luau/no-unparented-instance": {
    before: `React.useEffect(function()
\tlocal effect = Instance.new("ColorCorrectionEffect")
\teffect.Saturation = -1
\treturn function()
\t\teffect:Destroy()
\tend
end, {})`,
    after: `React.useEffect(function()
\tlocal effect = Instance.new("ColorCorrectionEffect")
\teffect.Saturation = -1
\teffect.Parent = Lighting
\treturn function()
\t\teffect:Destroy()
\tend
end, {})`,
    note: "Post effects, lights and GUI objects only apply once they are parented",
  },

  "react-luau/no-yield-in-effect": {
    before: `React.useEffect(function()
\tlocal character = player.Character or player.CharacterAdded:Wait()
\tsetHumanoid(character:WaitForChild("Humanoid"))
end, { player })`,
    after: `React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\tlocal character = player.Character or player.CharacterAdded:Wait()
\t\tsetHumanoid(character:WaitForChild("Humanoid"))
\tend)
\treturn function()
\t\ttask.cancel(thread)
\tend
end, { player })`,
    note: "The effect returns right away, and cleanup stops the wait if the player changes first",
  },

  "react-luau/no-unguarded-async-set-state": {
    before: `React.useEffect(function()
\tlocal connection = store.Changed:Connect(function(id)
\t\tsetTarget(store.load(id):expect())
\tend)
\treturn function()
\t\tconnection:Disconnect()
\tend
end, { store })`,
    after: `React.useEffect(function()
\tlocal latest = 0
\tlocal connection = store.Changed:Connect(function(id)
\t\tlatest += 1
\t\tlocal request = latest
\t\tlocal result = store.load(id):expect()
\t\tif request == latest then
\t\t\tsetTarget(result)
\t\tend
\tend)
\treturn function()
\t\tlatest += 1
\t\tconnection:Disconnect()
\tend
end, { store })`,
    note: "Only the newest request sets state, and cleanup makes any request still waiting outdated",
  },

  "react-luau/no-derived-state-effect": {
    before: `local value, setValue = React.useState(0)

React.useEffect(function()
\tsetValue(input * scale)
end, { input, scale })`,
    after: `local value = input * scale`,
    note: "Compute render-known derived values during render instead of synchronizing another state cell.",
  },

  "react-luau/no-snapshot-overwriting-edits": {
    before: `local data = usePlayerData()
local draft, setDraft = React.useState({})

React.useEffect(function()
\tsetDraft(data.Loadout or {})
end, { data })`,
    after: `local data = usePlayerData()
local draft, setDraft = React.useState({})

React.useEffect(function()
\tsetDraft(data.Loadout or {})
end, { data.Loadout })`,
    note: "The draft now only resets when the saved loadout changes",
  },

  "react-luau/no-parent-sync-effect": {
    before: `React.useEffect(function()
\tif props.open then
\t\tprops.setActive(props.index)
\telse
\t\tprops.setActive(nil)
\tend
end, { props.open })`,
    after: `[React.Event.Activated] = function()
\tprops.setActive(if props.open then nil else props.index)
end`,
    note: "Only the row that was clicked makes the call, so other rows no longer overwrite it",
  },

  "react-luau/no-state-relay-effect": {
    before: `local goal, setGoal = React.useState(0)

React.useEffect(function()
\tsetProgress({ target = goal })
end, { goal })

task.delay(1, function()
\tsetGoal(props.value)
end)`,
    after: `task.delay(1, function()
\tsetProgress({ target = props.value })
end)`,
    note: "Every call now reaches the tween, even when the value is the same as last time",
  },

  "react-luau/no-layout-measurement-restarting-effect": {
    before: `local bounds = useMeasure(textRef, "TextBounds")

React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\twhile true do
\t\t\tscroll(bounds.X)
\t\t\ttask.wait()
\t\tend
\tend)
\treturn function()
\t\ttask.cancel(thread)
\tend
end, { bounds })`,
    after: `local bounds = useMeasure(textRef, "TextBounds")
local latestBounds = React.useRef(bounds)
latestBounds.current = bounds

React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\twhile true do
\t\t\tscroll(latestBounds.current.X)
\t\t\ttask.wait()
\t\tend
\tend)
\treturn function()
\t\ttask.cancel(thread)
\tend
end, {})`,
    note: "The loop keeps running while the text resizes and reads the newest size each frame",
  },

  "react-luau/no-self-updating-effect": {
    before: `React.useEffect(function()
\tsetCount(count + 1)
end, { count })`,
    after: `local function increment()
\tsetCount(function(previous)
\t\treturn previous + 1
\tend)
end`,
    note: "Move the update to the event that owns it, or add a real convergence guard when an effect is required.",
  },

  "react-luau/no-effect-with-fresh-deps": {
    before: `local options = { enabled = enabled }

React.useEffect(function()
\tapplyOptions(options)
end, { options })`,
    after: `React.useEffect(function()
\tlocal options = { enabled = enabled }
\tapplyOptions(options)
end, { enabled })`,
    note: "Depend on stable reactive inputs rather than an object or function recreated every render.",
  },

  "react-luau/no-mutable-in-deps": {
    before: `React.useEffect(function()
\tuseValue(ref.current)
end, { ref.current })`,
    after: `React.useEffect(function()
\tuseValue(ref.current)
end, {})`,
    note: "This effect reads the ref after mount only. A ref mutation cannot schedule another effect. Use state or a subscription if changes must trigger work. Keep other reactive dependencies in the table.",
  },

  "react-luau/prefer-binding-over-state": {
    before: `local value, setValue = React.useState(0)`,
    after: `local value, setValue = React.useBinding(0)`,
    note: "Use a Binding when updates only need to flow into Binding-aware visual consumers.",
  },

  "react-luau/prefer-binding-over-state-candidate": {
    before: `local value, setValue = React.useState(0)
signal:Connect(setValue)
-- value is used for presentation`,
    after: `local value, setValue = React.useBinding(0)
signal:Connect(setValue)
-- keep separate React state too if structure depends on it`,
    note: "Use a Binding when this is really an external presentation stream. Keep or split React state when the event represents semantic UI state or needs reconciliation.",
  },

  "react-luau/rerender-unstable-memo-props": {
    before: `return React.createElement(MemoizedButton, {
\tonClick = function()
\t\tdoSomething()
\tend,
})`,
    after: `local onClick = React.useCallback(function()
\tdoSomething()
end, {})

return React.createElement(MemoizedButton, {
\tonClick = onClick,
})`,
    note: "Stabilize identity only when the memoized child is worth skipping. Moving construction into the child or removing ineffective memoization can also be better.",
  },

  "react-luau/rerender-high-frequency-state": {
    before: `local transparency, setTransparency = React.useState(0)
React.useEffect(function()
\tlocal connection = RunService.RenderStepped:Connect(function()
\t\tsetTransparency(readTransparency())
\tend)
\treturn function() connection:Disconnect() end
end, { readTransparency })
return React.createElement("Frame", {
\tBackgroundTransparency = transparency,
})`,
    after: `local transparency, setTransparency = React.useBinding(0)
React.useEffect(function()
\tlocal connection = RunService.RenderStepped:Connect(function()
\t\tsetTransparency(readTransparency())
\tend)
\treturn function() connection:Disconnect() end
end, { readTransparency })
return React.createElement("Frame", {
\tBackgroundTransparency = transparency,
})`,
    note: "A Binding updates this host property without scheduling component renders. Keep state for values that control child structure, and keep the subscription cleanup.",
  },

  "react-luau/no-expensive-binding-map": {
    before: `Color = time:map(function(now)
\tlocal keypoints = {}
\tfor index = 0, 19 do
\t\ttable.insert(keypoints, ColorSequenceKeypoint.new(index / 19, sample(index / 19 - now % 1)))
\tend
\treturn ColorSequence.new(keypoints)
end)`,
    after: `Color = colors,
Offset = time:map(function(now)
\treturn Vector2.new(now % 1, 0)
end)`,
    note: "Build the ColorSequence once and move the gradient with Offset, which only needs a Vector2 each frame",
    kind: "pattern",
  },

  "react-luau/rerender-unnecessary-usememo": {
    before: `local doubled = React.useMemo(function()
\treturn value * 2
end, { value })`,
    after: `local doubled = value * 2`,
    note: "Compute cheap derived values directly when stable identity is not observed.",
  },

  "react-luau/rerender-unnecessary-usecallback": {
    before: `local functionName = React.useCallback(function()
\tdoSomething()
end, {})`,
    after: `local function functionName()
\tdoSomething()
end`,
    note: "Use a normal local function when nothing observes the callback's identity.",
  },

  "react-luau/rerender-static-discovery-in-render": {
    before: `local function Component()
\tlocal modules = ReplicatedStorage.Modules:GetChildren()
\treturn renderModules(modules)
end`,
    after: `local modules = ReplicatedStorage.Modules:GetChildren()

local function Component()
\treturn renderModules(modules)
end`,
    note: "Move truly static discovery to module scope. If the source can change, cache or subscribe to the real changing input instead.",
  },

  "react-luau/rerender-repeated-collection-scan": {
    before: `for _, item in items do
\tbuildRow(item)
end

for _, item in items do
\tbuildLookup(item)
end`,
    after: `for _, item in items do
\tbuildRow(item)
\tbuildLookup(item)
end`,
    note: "Combine passes when they iterate the same collection and can safely share one traversal.",
  },

  "react-luau/rerender-static-state": {
    before: `local value, setValue = React.useState(computeValue())
-- setValue is never used`,
    after: `local valueRef = React.useRef(nil)
if valueRef.current == nil then
\tvalueRef.current = computeValue()
end
local value = valueRef.current`,
    note: "This preserves a pure, non-nil initial value without a state setter. Derive a local value directly only when recomputing on every render is intended.",
  },

  "react-luau/prefer-use-ref-for-mutable-cell": {
    before: `local cell = React.useMemo(function()
\treturn { current = initialValue }
end, {})`,
    after: `local cell = React.useRef(initialValue)`,
    note: "useRef directly expresses a stable mutable current cell.",
  },

  "react-luau/rerender-functional-setstate": {
    before: `setCount(count + 1)`,
    after: `setCount(function(previous)
\treturn previous + 1
end)`,
    note: "Use the previous value supplied by React when a retained callback computes the next state from old state.",
  },

  "react-luau/rerender-lazy-state-init": {
    before: `local value, setValue = React.useState(buildExpensiveValue())`,
    after: `local value, setValue = React.useState(function()
\treturn buildExpensiveValue()
end)`,
    note: "Pass a lazy initializer function so expensive construction only runs when the state is first created.",
  },

  "react-luau/rerender-lazy-ref-init": {
    before: `local valueRef = React.useRef(buildExpensiveValue())`,
    after: `local valueRef = React.useRef(nil)
if valueRef.current == nil then
\tvalueRef.current = buildExpensiveValue()
end`,
    note: "Use nil-guarded lazy initialization only for pure construction. Owned resources with cleanup usually belong in an effect.",
  },

  "react-luau/prefer-store-selector": {
    before: `local state = useStore()

return React.createElement(Banner, {
\tshown = state.Teleporting,
})`,
    after: `local teleporting = useStoreSelector(function(state)
\treturn state.Teleporting
end)

return React.createElement(Banner, {
\tshown = teleporting,
})`,
    note: "The component now only rerenders when Teleporting changes",
  },

  "react-luau/rerender-state-only-in-handlers": {
    before: `local value, setValue = React.useState(0)

local function onInput()
\tprint(value)
end`,
    after: `local valueRef = React.useRef(0)

local function onInput()
\tprint(valueRef.current)
end`,
    note: "Use a ref when updates do not need to participate in rendering or hook dependencies.",
  },

  "react-luau/no-set-state-in-render": {
    before: `local value, setValue = React.useState(0)
setValue(nextValue)`,
    after: `local value, setValue = React.useState(0)

React.useEffect(function()
\tsetValue(nextValue)
end, { nextValue })`,
    note: "Move the update to the event or effect that owns it. Prefer deriving the value directly when no state synchronization is needed.",
  },

  "react-luau/no-direct-state-mutation": {
    before: `items[index] = nextItem
setItems(items)`,
    after: `local nextItems = table.clone(items)
nextItems[index] = nextItem
setItems(nextItems)`,
    note: "Create a new table identity before updating React state.",
  },

  "react-luau/no-ref-current-in-render": {
    before: `latest.current = value`,
    after: `React.useEffect(function()
\tlatest.current = value
end, { value })`,
    note: "When committed-versus-uncommitted values matter, update the latest-value ref after commit.",
  },

  "react-luau/no-create-context-in-render": {
    before: `local function Component()
\tlocal Context = React.createContext(nil)
\treturn React.createElement(Context.Provider)
end`,
    after: `local Context = React.createContext(nil)

local function Component()
\treturn React.createElement(Context.Provider)
end`,
    note: "Create the Context once at module scope so its identity is stable.",
  },

  "react-luau/no-nested-component-definition": {
    before: `local function Parent()
\tlocal function Child()
\t\treturn React.createElement("Frame")
\tend
\treturn React.createElement(Child)
end`,
    after: `local function Child()
\treturn React.createElement("Frame")
end

local function Parent()
\treturn React.createElement(Child)
end`,
    note: "Move component definitions out of render so React sees a stable component identity.",
  },

  "react-luau/no-random-key": {
    before: `React.createElement(Row, {
\tkey = HttpService:GenerateGUID(false),
})`,
    after: `React.createElement(Row, {
\tkey = item.id,
})`,
    note: "Use identity that remains stable for the lifetime of the logical item.",
  },

  "react-luau/no-yield-in-render": {
    before: `local function Component(props)
\tlocal result = props.remote:InvokeServer()
\treturn React.createElement("TextLabel", { Text = tostring(result) })
end`,
    after: `local function Component(props)
\tlocal result, setResult = React.useState("Loading...")
\tReact.useEffect(function()
\t\tlocal active = true
\t\ttask.spawn(function()
\t\t\tlocal ok, value = pcall(function()
\t\t\t\treturn props.remote:InvokeServer()
\t\t\tend)
\t\t\tif active then
\t\t\t\tsetResult(if ok then tostring(value) else "Request failed")
\t\t\tend
\t\tend)
\t\treturn function() active = false end
\tend, { props.remote })
\treturn React.createElement("TextLabel", { Text = result })
end`,
    note: "Start yielding work after commit and ignore stale results after cleanup. This does not cancel the server request. Production data loading may also need retries or request deduplication.",
  },

  "react-luau/no-impure-read-in-render": {
    before: `local function Menu(props)
\tlocal position = UserInputService:GetMouseLocation()
\treturn React.createElement("Frame", { Position = UDim2.fromOffset(position.X, position.Y) })
end`,
    after: `local function Menu(props)
\tlocal position, setPosition = React.useState(Vector2.zero)
\treturn React.createElement("TextButton", {
\t\tPosition = UDim2.fromOffset(position.X, position.Y),
\t\t[React.Event.MouseButton2Click] = function()
\t\t\tsetPosition(UserInputService:GetMouseLocation())
\t\tend,
\t})
end`,
    note: "The menu stays where it opened instead of jumping to the mouse on every rerender",
  },

  "react-luau/no-task-spawn-in-render": {
    before: `local function Component()
\ttask.spawn(doWork)
\treturn React.createElement("Frame")
end`,
    after: `local function Component()
\tReact.useEffect(function()
\t\tlocal thread = task.spawn(doWork)
\t\treturn function()
\t\t\tif coroutine.status(thread) ~= "dead" then
\t\t\t\ttask.cancel(thread)
\t\t\tend
\t\tend
\tend, { doWork })
\treturn React.createElement("Frame")
end`,
    note: "Schedule work from the effect or event that owns the side effect, not while rendering.",
  },

  "react-luau/no-side-effects-in-render": {
    before: `local connection = signal:Connect(onChanged)`,
    after: `React.useEffect(function()
\tlocal connection = signal:Connect(onChanged)
\treturn function()
\t\tconnection:Disconnect()
\tend
end, { signal, onChanged })`,
    note: "Move imperative work into an owned effect with cleanup. Disconnect subscriptions, destroy owned Instances, and cancel tweens. Prefer React.createElement for React-owned Instances.",
  },

  "react-luau/no-create-root-in-render": {
    before: `local function Component()
\tlocal root = ReactRoblox.createRoot(container)
\troot:render(element)
end`,
    after: `local root = ReactRoblox.createRoot(container)
root:render(element)`,
    note: "Create and own roots outside component render. A component should not imperatively create another React root while rendering.",
  },

  "react-luau/no-function-host-prop": {
    before: `React.createElement("TextButton", {
\tActivated = function(rbx)
\t\tonActivated()
\tend,
})`,
    after: `React.createElement("TextButton", {
\t[React.Event.Activated] = function(rbx)
\t\tonActivated()
\tend,
})`,
    note: "Use React.Change instead when the handler should run when a property changes",
  },

  "react-luau/no-instance-as-event-value": {
    before: `React.createElement("TextBox", {
\t[React.Change.Text] = function(text)
\t\tsetText(text)
\tend,
})`,
    after: `React.createElement("TextBox", {
\t[React.Change.Text] = function(rbx)
\t\tsetText(rbx.Text)
\tend,
})`,
    note: "Event arguments start at the second parameter, such as function(rbx, input)",
  },

  "react-luau/no-ref-on-function-component": {
    before: `local function Child(props)
\treturn React.createElement("Frame", {})
end`,
    after: `local Child = React.forwardRef(function(props, ref)
\treturn React.createElement("Frame", { ref = ref })
end)`,
    note: "Pass the Instance to the parent through a callback prop instead when it only needs it at certain moments",
  },

  "react-luau/no-binding-in-deps": {
    before: `React.useEffect(function()
\tprint(size:getValue())
end, { size })`,
    after: `local sizeText = size:map(function(value)
\treturn tostring(value)
end)`,
    note: "Keep the value in state instead if the hook must run again when it changes",
  },

  "react-luau/no-ref-object-in-deps": {
    before: `local frameRef = React.useRef(nil)
React.useEffect(function()
\tlocal frame = frameRef.current
\tlocal connection = frame:GetPropertyChangedSignal("AbsoluteSize"):Connect(update)
\treturn function() connection:Disconnect() end
end, { frameRef })`,
    after: `local frame, setFrame = React.useState(nil)
React.useEffect(function()
\tif not frame then return end
\tlocal connection = frame:GetPropertyChangedSignal("AbsoluteSize"):Connect(update)
\treturn function() connection:Disconnect() end
end, { frame })`,
    note: "Pass setFrame as the ref so the effect runs again when the frame changes",
  },

  "react-luau/no-static-name-prop": {
    before: `return React.createElement("Frame", {}, {
\tChild = React.createElement("TextLabel", {
\t\tName = "Label",
\t}),
})`,
    after: `return React.createElement("Frame", {}, {
\tLabel = React.createElement("TextLabel"),
})`,
    note: "The child table key names a static instance. Keep Name in props when the name must change dynamically.",
  },

  "react-luau/no-prop-mutation": {
    before: `props.value = normalize(props.value)`,
    after: `local value = normalize(props.value)`,
    note: "Treat props as immutable and derive a local value or update state in the owner.",
  },

  "react-luau/no-getvalue-in-binding-map": {
    before: `Position = position:map(function(value)
\treturn value + offset:getValue()
end)`,
    after: `Position = React.joinBindings({ position, offset }):map(function(values)
\treturn values[1] + values[2]
end)`,
    note: "The joined binding recomputes when either binding changes",
  },

  "react-luau/no-binding-as-value": {
    before: `Size = UDim2.fromScale(progress, 1)`,
    after: `Size = progress:map(function(value)
\treturn UDim2.fromScale(value, 1)
end)`,
    note: "Inside another map, join the binding with React.joinBindings instead of reading it directly",
  },

  "react-luau/memo-comparator-missing-prop": {
    before: `local Marker = React.memo(function(props)
\treturn React.createElement("TextLabel", {
\t\tText = tostring(props.amount),
\t\tTextColor3 = props.color,
\t})
end, function(prev, next)
\treturn prev.amount == next.amount
end)`,
    after: `local Marker = React.memo(function(props)
\treturn React.createElement("TextLabel", {
\t\tText = tostring(props.amount),
\t\tTextColor3 = props.color,
\t})
end, function(prev, next)
\treturn prev.amount == next.amount and prev.color == next.color
end)`,
    note: "Comparing a prop that never changes costs nothing, so compare every prop the component renders from",
  },

  "react-luau/no-element-mutation": {
    before: `for key, child in props.children do
\tchild.props.index = key
end`,
    after: `local children = {}
for key, child in props.children do
\tchildren[key] = React.cloneElement(child, { index = key })
end`,
    note: "cloneElement returns a new element with merged props and leaves the original unchanged",
  },

  "react-luau/no-array-index-as-key": {
    before: `table.sort(sorted, byScore)
for index, item in sorted do
\tchildren[index] = React.createElement(Row, { item = item })
end`,
    after: `table.sort(sorted, byScore)
for index, item in sorted do
\tchildren[item.id] = React.createElement(Row, {
\t\titem = item,
\t\tLayoutOrder = index,
\t})
end`,
    note: "Key each child by its item so its state follows the item when the list moves. LayoutOrder keeps the sorted order",
  },

  "react-luau/no-truncated-multivalue": {
    before: `local values = { unpack(first), unpack(second) }`,
    after: `local values = table.clone(first)
table.move(second, 1, #second, #values + 1, values)`,
    note: "Only the last item of a list expands to every value, so append the rest with table.move",
  },

  "react-luau/or-default-after-arithmetic": {
    before: `Size = UDim2.fromScale(0.5 * props.scale or 1, 1)`,
    after: `Size = UDim2.fromScale(0.5 * (props.scale or 1), 1)`,
    note: "Put the default on the operand that can be missing so it applies before the math",
  },

  "react-luau/no-false-host-prop": {
    before: `BackgroundTransparency = hovered and 0.5`,
    after: `BackgroundTransparency = if hovered then 0.5 else nil`,
    note: "nil leaves the property at its default, while false makes Roblox throw",
  },

  "react-luau/cas-handler-return": {
    before: `ContextActionService:BindAction(actionName, function(_, state)
\tif state == Enum.UserInputState.Begin then
\t\tonPress()
\tend
end, false, Enum.KeyCode.E)`,
    after: `ContextActionService:BindAction(actionName, function(_, state)
\tif state == Enum.UserInputState.Begin then
\t\tonPress()
\tend
\treturn Enum.ContextActionResult.Pass
end, false, Enum.KeyCode.E)`,
    note: "Return Sink instead if blocking the input is intended",
  },

  "react-luau/cas-handler-cancel": {
    before: `if state == Enum.UserInputState.Begin then
\tonPress()
else
\tonRelease()
end`,
    after: `if state == Enum.UserInputState.Begin then
\tonPress()
elseif state == Enum.UserInputState.End then
\tonRelease()
end`,
    note: "Cancel arrives when the action is unbound or another binding takes over the held input",
  },

  "react-luau/no-imperative-write-to-managed-prop": {
    before: `React.useEffect(function()
\tref.current.Position = UDim2.fromOffset(props.offset, 0)
end, { props.offset })

return React.createElement("TextLabel", {
\tref = ref,
\tPosition = props.position,
})`,
    after: `return React.createElement("TextLabel", {
\tref = ref,
\tPosition = props.position + UDim2.fromOffset(props.offset, 0),
})`,
    note: "Give the property one owner, either render or the imperative code",
  },

  "react-luau/unstable-context-value": {
    before: `return React.createElement(Context.Provider, {
\tvalue = { user = user, theme = theme },
})`,
    after: `local contextValue = React.useMemo(function()
\treturn { user = user, theme = theme }
end, { user, theme })

return React.createElement(Context.Provider, {
\tvalue = contextValue,
})`,
    note: "Memoize the provider value when consumer updates depend on table identity.",
  },
};

export function fixExampleForRule(ruleId: string): FixPreview | undefined {
  const example = examples[ruleId];

  return example ? { ...example, kind: example.kind ?? "pattern" } : undefined;
}
