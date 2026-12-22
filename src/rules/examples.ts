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
    note: "Copy nested tables too if you change them",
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
    note: "#previous already includes every earlier click",
  },

  "react-luau/no-call-component-as-function": {
    before: `local child = Child({ value = value })`,
    after: `local child = React.createElement(Child, { value = value })`,
    note: "React now keeps Child's state and hooks separate from the caller's",
  },

  "react-luau/no-create-binding-in-render": {
    before: `local value, setValue = React.createBinding(0)`,
    after: `local value, setValue = React.useBinding(0)`,
    note: "value is the same binding on every render",
  },

  "react-luau/no-binding-getvalue-in-render": {
    before: `Text = tostring(value:getValue())`,
    after: `Text = value:map(function(current)
\treturn tostring(current)
end)`,
    note: "The property now follows the binding without a render",
  },

  "react-luau/usememo-must-return": {
    before: `local result = React.useMemo(function()
\tcalculateValue(input)
end, { input })`,
    after: `local result = React.useMemo(function()
\treturn calculateValue(input)
end, { input })`,
    note: "Without the return, result is always nil",
  },

  "react-luau/no-memo-without-deps": {
    before: `local sorted = React.useMemo(function()
\treturn sortItems(items)
end)`,
    after: `local sorted = React.useMemo(function()
\treturn sortItems(items)
end, { items })`,
    note: "The list is now only sorted again when items changes",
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
    note: "This props table was never closed",
  },

  "react-luau/rules-of-hooks": {
    before: `if props.open then
\tlocal size, setSize = React.useState(0)
end`,
    after: `local size, setSize = React.useState(0)

if props.open then
\t-- use size here
end`,
    note: "The hook now runs on every render, and only its result is conditional",
  },

  "react-luau/exhaustive-deps": {
    before: `React.useEffect(function()
\tprint(props.score)
end, {})`,
    after: `React.useEffect(function()
\tprint(props.score)
end, { props.score })`,
    note: "The effect now runs again when the score changes",
  },

  "react-luau/effect-needs-cleanup": {
    before: `React.useEffect(function()
\tsignal:Connect(onChanged)
end, { signal, onChanged })`,
    after: `React.useEffect(function()
\tlocal connection = signal:Connect(onChanged)

\treturn function()
\t\tconnection:Disconnect()
\tend
end, { signal, onChanged })`,
    note: "React runs the returned function before the effect runs again and when the component unmounts",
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
    note: "task.spawn drops what its function returns, so the connection is kept where the cleanup can reach it",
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
    note: "The effect now finishes right away, and the cleanup stops the wait if the player changes first",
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
    note: "Only the newest request sets the state",
  },

  "react-luau/no-derived-state-effect": {
    before: `local fullName, setFullName = React.useState("")

React.useEffect(function()
\tsetFullName(props.first .. " " .. props.last)
end, { props.first, props.last })`,
    after: `local fullName = props.first .. " " .. props.last`,
    note: "The name is always up to date, and the component renders once instead of twice",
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
    note: "Every call now reaches setProgress, even when the value is the same as last time",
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

React.useEffect(function()
\tlatestBounds.current = bounds
end, { bounds })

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
    note: "The loop keeps running while the text resizes and always reads the newest size",
  },

  "react-luau/no-self-updating-effect": {
    before: `React.useEffect(function()
\tsetCount(count + 1)
end, { count })`,
    after: `[React.Event.Activated] = function()
\tsetCount(function(previous)
\t\treturn previous + 1
\tend)
end,`,
    note: "The count now goes up once per click instead of over and over",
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
    note: "The effect now only runs when enabled changes",
  },

  "react-luau/no-mutable-in-deps": {
    before: `React.useEffect(function()
\tinputRef.current:CaptureFocus()
end, { inputRef.current })`,
    after: `React.useEffect(function()
\tinputRef.current:CaptureFocus()
end, {})`,
    note: "Effects run after React sets the ref, so it is ready to read. Keep listing any other values the effect uses",
  },

  "react-luau/prefer-binding-over-state": {
    before: `local position, setPosition = React.useState(0)

return React.createElement("Frame", {
\tPosition = UDim2.fromOffset(position, 0),
})`,
    after: `local position, setPosition = React.useBinding(0)

return React.createElement("Frame", {
\tPosition = position:map(function(value)
\t\treturn UDim2.fromOffset(value, 0)
\tend),
})`,
    note: "setPosition works the same way, but the component no longer rerenders",
  },

  "react-luau/prefer-binding-over-state-candidate": {
    before: `local health, setHealth = React.useState(1)

return React.createElement("Frame", {
\tSize = UDim2.fromScale(health, 1),
})`,
    after: `local health, setHealth = React.useBinding(1)

return React.createElement("Frame", {
\tSize = health:map(function(value)
\t\treturn UDim2.fromScale(value, 1)
\tend),
})`,
    note: "setHealth works the same way, but the component no longer rerenders",
  },

  "react-luau/rerender-unstable-memo-props": {
    before: `return React.createElement(MemoizedButton, {
\tonClick = function()
\t\tselect(props.id)
\tend,
})`,
    after: `local onClick = React.useCallback(function()
\tselect(props.id)
end, { props.id })

return React.createElement(MemoizedButton, {
\tonClick = onClick,
})`,
    note: "Use React.useMemo the same way for tables. Every prop has to stay the same for the memo to skip a render",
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
    note: "The property still updates every frame, but the component no longer rerenders",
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
    note: "The ColorSequence is built once, and only a Vector2 is made each frame",
    kind: "pattern",
  },

  "react-luau/rerender-unnecessary-usememo": {
    before: `local doubled = React.useMemo(function()
\treturn value * 2
end, { value })`,
    after: `local doubled = value * 2`,
    note: "Numbers, strings and booleans are equal when their values are, so they do not need a memo to stay the same",
  },

  "react-luau/rerender-unnecessary-usecallback": {
    before: `local onActivated = React.useCallback(function()
\topenMenu()
end, {})`,
    after: `local function onActivated()
\topenMenu()
end`,
    note: "Keep useCallback when the function goes to a memoized child or a dependency table",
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
    note: "The search now runs once when the module loads",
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
    note: "One loop does both jobs",
  },

  "react-luau/rerender-static-state": {
    before: `local width, setWidth = React.useState(props.columns * 40)
-- setWidth is never used`,
    after: `local width = props.columns * 40`,
    note: "width now follows props.columns. To keep the first value on purpose, write local width = React.useState(...)",
  },

  "react-luau/prefer-use-ref-for-mutable-cell": {
    before: `local cell = React.useMemo(function()
\treturn { current = initialValue }
end, {})`,
    after: `local cell = React.useRef(initialValue)`,
    note: "cell.current works the same way",
  },

  "react-luau/rerender-functional-setstate": {
    before: `setCount(count + 1)`,
    after: `setCount(function(previous)
\treturn previous + 1
end)`,
    note: "previous is always the newest value, even when the callback was made in an earlier render",
  },

  "react-luau/rerender-lazy-state-init": {
    before: `local value, setValue = React.useState(buildExpensiveValue())`,
    after: `local value, setValue = React.useState(function()
\treturn buildExpensiveValue()
end)`,
    note: "React only runs the function on the first render",
  },

  "react-luau/rerender-lazy-ref-init": {
    before: `local valueRef = React.useRef(buildExpensiveValue())`,
    after: `local valueRef = React.useRef(nil)
if valueRef.current == nil then
\tvalueRef.current = buildExpensiveValue()
end`,
    note: "buildExpensiveValue only runs while the ref is empty",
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
    before: `local pressedAt, setPressedAt = React.useState(0)

local function onPress()
\tsetPressedAt(os.clock())
end

local function onRelease()
\tprint(os.clock() - pressedAt)
end`,
    after: `local pressedAt = React.useRef(0)

local function onPress()
\tpressedAt.current = os.clock()
end

local function onRelease()
\tprint(os.clock() - pressedAt.current)
end`,
    note: "Pressing no longer rerenders the component",
  },

  "react-luau/no-set-state-in-render": {
    before: `local total, setTotal = React.useState(0)
setTotal(props.price * props.count)`,
    after: `local total = props.price * props.count`,
    note: "To start over when a prop changes, give the component a key that changes with it instead of setting state",
  },

  "react-luau/no-direct-state-mutation": {
    before: `items[index] = nextItem
setItems(items)`,
    after: `local nextItems = table.clone(items)
nextItems[index] = nextItem
setItems(nextItems)`,
    note: "Copy nested tables too if you change them",
  },

  "react-luau/no-ref-current-in-render": {
    before: `latest.current = value`,
    after: `React.useEffect(function()
\tlatest.current = value
end, { value })`,
    note: "The ref now only holds values that reached the screen",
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
    note: "Every render now uses the same context",
  },

  "react-luau/no-nested-component-definition": {
    before: `local function List(props)
\tlocal function Row()
\t\treturn React.createElement("TextLabel", { Text = props.title })
\tend

\treturn React.createElement(Row)
end`,
    after: `local function Row(props)
\treturn React.createElement("TextLabel", { Text = props.title })
end

local function List(props)
\treturn React.createElement(Row, { title = props.title })
end`,
    note: "Row is now the same component on every render, so it keeps its Instances and state",
  },

  "react-luau/no-random-key": {
    before: `React.createElement(Row, {
\tkey = HttpService:GenerateGUID(false),
})`,
    after: `React.createElement(Row, {
\tkey = item.id,
})`,
    note: "The row keeps its key for as long as the item exists",
  },

  "react-luau/no-yield-in-render": {
    before: `local function Username(props)
\tlocal name = Players:GetNameFromUserIdAsync(props.userId)

\treturn React.createElement("TextLabel", { Text = name })
end`,
    after: `local function Username(props)
\tlocal name, setName = React.useState("...")

\tReact.useEffect(function()
\t\tlocal thread = task.spawn(function()
\t\t\tsetName(Players:GetNameFromUserIdAsync(props.userId))
\t\tend)

\t\treturn function()
\t\t\ttask.cancel(thread)
\t\tend
\tend, { props.userId })

\treturn React.createElement("TextLabel", { Text = name })
end`,
    note: "The label shows ... right away and updates when the name arrives. The cleanup stops an old request if userId changes first",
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
\t\t\ttask.cancel(thread)
\t\tend
\tend, {})

\treturn React.createElement("Frame")
end`,
    note: "The work now starts once, after the component shows up, and stops when it unmounts",
  },

  "react-luau/no-side-effects-in-render": {
    before: `local connection = signal:Connect(onChanged)`,
    after: `React.useEffect(function()
\tlocal connection = signal:Connect(onChanged)

\treturn function()
\t\tconnection:Disconnect()
\tend
end, { signal, onChanged })`,
    note: "The effect connects once the component shows up, and disconnects when it unmounts",
  },

  "react-luau/no-create-root-in-render": {
    before: `local function Component()
\tlocal root = ReactRoblox.createRoot(container)
\troot:render(element)
end`,
    after: `local root = ReactRoblox.createRoot(container)
root:render(element)`,
    note: "The root is made once, when the UI starts",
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
    before: `local text = React.useMemo(function()
\treturn tostring(size:getValue())
end, { size })`,
    after: `local text = size:map(function(value)
\treturn tostring(value)
end)`,
    note: "text is now a binding too, so pass it straight to a prop",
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
\tLabel = React.createElement("TextLabel", {
\t\tName = "Label",
\t}),
})`,
    after: `return React.createElement("Frame", {}, {
\tLabel = React.createElement("TextLabel"),
})`,
    note: "The Instance is still named Label, after its key",
  },

  "react-luau/no-prop-mutation": {
    before: `props.value = normalize(props.value)`,
    after: `local value = normalize(props.value)`,
    note: "The parent's table stays as it was",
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
    note: "Compare every prop the component renders from",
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
    note: "Only render sets the property now, so nothing overwrites it",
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
    note: "The value now only changes when user or theme does",
  },
};

export function fixExampleForRule(ruleId: string): FixPreview | undefined {
  const example = examples[ruleId];

  return example ? { ...example, kind: example.kind ?? "pattern" } : undefined;
}
