import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-getvalue-in-binding-map", {
  valid: [
    {
      name: "bindings the map already joins or maps",
      code: dedent`
        local function Component(props)
          local a, setA = React.useBinding(0)
          local b, setB = React.useBinding(0)
          return React.createElement("Frame", {
            Size = React.joinBindings({ a, b }):map(function(values)
              return UDim2.fromScale(values[1], a:getValue())
            end),
            Rotation = b:map(function(value) return value + b:getValue() end),
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "another binding read with getValue inside a map",
      code: dedent`
        local function Component(props)
          local position, setPosition = React.useBinding(0)
          local selected, setSelected = React.useBinding(0)
          return React.createElement("Frame", {
            Position = React.joinBindings({ position }):map(function(values)
              return UDim2.fromScale(values[1] + selected:getValue(), 0)
            end),
          })
        end
      `,
      errors: [
        {
          line: 6,
          column: 42,
          message: "selected:getValue() reads a snapshot inside a binding map, so the mapped value does not update when selected changes",
        },
      ],
    },
    {
      name: "a map that recomputes every frame is only a suggestion",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local b, setB = React.useBinding(0)
          local time, setTime = React.useBinding(0)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() setTime(os.clock()) end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("Frame", {
            Rotation = time:map(function(now) return now * b:getValue() end),
          })
        end
      `,
      errors: [{ line: 10, column: 52, severity: "suggestion" }],
    },
  ],
});
