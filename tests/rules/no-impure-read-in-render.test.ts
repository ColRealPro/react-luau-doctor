import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-impure-read-in-render", {
  valid: [
    {
      name: "clock and input reads in handlers, effects, bindings and initial values",
      code: dedent`
        local UserInputService = game:GetService("UserInputService")
        local function tick()
          return 1
        end
        local function Component(props)
          local started = React.useState(os.clock())
          local lazy = React.useState(function() return os.clock() end)
          local ref = React.useRef(os.clock())
          local progress = props.progress:map(function(value)
            return value * os.clock()
          end)
          local day = os.date("%A", props.time)
          local stamp = os.time({ year = 2020, month = 1, day = 1 })
          local count = tick()
          React.useEffect(function()
            print(UserInputService:GetMouseLocation())
          end)
          return React.createElement("TextButton", {
            [React.Event.Activated] = function()
              props.onClick(UserInputService:GetMouseLocation(), os.clock())
            end,
          })
        end
      `,
    },
    {
      name: "components that set their own state every frame",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Countdown(props)
          local _, setFrame = React.useState(0)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function()
              setFrame(os.clock())
            end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("TextLabel", { Text = tostring(props.endTime - workspace:GetServerTimeNow()) })
        end
      `,
    },
    {
      name: "random values picked once",
      code: dedent`
        local function Component(props)
          local seed = React.useState(function() return math.random() end)
          local angle = React.useMemo(function() return math.random(0, 360) end, { props.id })
          return React.createElement("Frame", { Rotation = angle + seed })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "random values picked on every render",
      code: dedent`
        local HttpService = game:GetService("HttpService")
        local function Component(props)
          local id = HttpService:GenerateGUID(false)
          return React.createElement("Frame", { Rotation = math.random(0, 360), Name = id })
        end
      `,
      errors: [{ line: 3, message: /picks a new value on every render/ }, { line: 4 }],
    },
    {
      name: "render reads the mouse and the clock",
      code: dedent`
        local UserInputService = game:GetService("UserInputService")
        local function Menu(props)
          local position = UserInputService:GetMouseLocation()
          local label = React.useMemo(function()
            return tostring(os.clock())
          end, {})
          return React.createElement("TextLabel", {
            Position = UDim2.fromOffset(position.X, position.Y),
            Text = tostring(props.endTime - workspace:GetServerTimeNow()) .. label,
          })
        end
      `,
      errors: [
        { line: 3, column: 20, message: "UserInputService:GetMouseLocation reads live input during render, so the value only updates when something else rerenders", severity: "warning" },
        { line: 5, column: 21, message: "os.clock reads the current time inside a useMemo callback, which runs during render, so the value only updates when something else rerenders" },
        { line: 9, column: 37, message: "workspace:GetServerTimeNow reads the current time during render, so the value only updates when something else rerenders" },
      ],
    },
  ],
});
