import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/rerender-high-frequency-state", {
  valid: [
    {
      name: "a named constant or a whole number of the clock changes rarely",
      code: dedent`
        local RunService = game:GetService("RunService")
        local Mode = { Idle = 0, Moving = 1 }
        local function Component()
          local mode, setMode = React.useState(Mode.Idle)
          local step, setStep = React.useState(1)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function()
              local current = math.floor(os.clock() % 4) + 1
              setMode(Mode.Moving)
              setStep(current)
            end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("Frame", { LayoutOrder = mode + step })
        end
      `,
    },
    {
      name: "high-frequency state ignores a provable one-shot guard",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component()
          local pulsing, setPulsing = React.useState(false)
          React.useEffect(function()
            local didPulse = false
            local connection = RunService.Heartbeat:Connect(function()
              if shouldPulse() and not didPulse then
                didPulse = true
                setPulsing(true)
              end
            end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("Frame", { Visible = pulsing })
        end
      `,
    },
    {
      name: "frame callback updates only when the edge changes",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function PerformanceValid(props)
          local edge, setEdge = React.useState("None")
          RunService.RenderStepped:Connect(function()
            local nextEdge = props.edge
            if edge ~= nextEdge then
              setEdge(nextEdge)
            end
          end)
          return React.createElement("Frame", { Name = edge })
        end
      `,
    },
    {
      name: "high-frequency state requires a real RunService source",
      code: dedent`
        local function Component(props)
          local value, setValue = React.useState(0)
          React.useEffect(function()
            return props.Heartbeat:Connect(function(nextValue) setValue(nextValue) end)
          end, { props.Heartbeat })
          return React.createElement("Frame", { Rotation = value })
        end
      `,
      config: {"rules":{"react-luau/prefer-binding-over-state-candidate":"suggestion"}},
    },
    {
      name: "a spawned loop that waits longer than a frame is not per-frame",
      code: dedent`
        local function Component(props)
          local remaining, setRemaining = React.useState(10)
          React.useEffect(function()
            local thread = task.spawn(function()
              while true do
                setRemaining(props.readRemaining())
                task.wait(1)
              end
            end)
            return function() task.cancel(thread) end
          end, {})
          return React.createElement("TextLabel", { Text = tostring(remaining) })
        end
      `,
    },
    {
      name: "values that stay the same on most frames",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function elapsed(start) return os.clock() - start end
        local function Component(props)
          local side, setSide = React.useState("")
          local offscreen, setOffscreen = React.useState(false)
          local seconds, setSeconds = React.useState(0)
          local waited, setWaited = React.useState(0)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function()
              setWaited(math.floor(elapsed(props.startedAt)))
              local remaining = props.endsAt - os.clock()
              setSide("Left")
              setOffscreen(not props.visible)
              setSeconds(math.ceil(remaining))
            end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("TextLabel", { Text = side .. seconds .. waited, Visible = offscreen })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "frame callback updates unguarded state",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local currentTime, setCurrentTime = React.useState(0)
          RunService.RenderStepped:Connect(function(dt) setCurrentTime(currentTime + dt) end)
          return React.createElement("Frame", { LayoutOrder = currentTime })
        end
      `,
      errors: [
        { line: 3, column: 39, message: "setCurrentTime() runs every frame", category: "Performance" },
      ],
    },
    {
      name: "spawned loops that wait about one frame per pass update state every frame",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local progress, setProgress = React.useState(0)
          local angle, setAngle = React.useState(0)
          React.useEffect(function()
            local first = task.spawn(function()
              while props.isLoading() do
                setProgress(props.readProgress())
                task.wait()
              end
            end)
            local refill = task.spawn(function()
              while props.isRefilling() do
                setProgress(props.readProgress())
                task.wait(1 / 60)
              end
            end)
            local second = task.spawn(function()
              repeat
                setAngle(os.clock() * 90)
                RunService.Heartbeat:Wait()
              until false
            end)
            return function()
              task.cancel(first)
              task.cancel(refill)
              task.cancel(second)
            end
          end, {})
          return React.createElement("Frame", { Size = UDim2.fromScale(progress, 1), Rotation = angle })
        end
      `,
      errors: [
        { line: 3, message: "setProgress() runs every frame" },
        { line: 4, message: /^setAngle\(\) runs every frame/ },
      ],
    },
  ],
});
