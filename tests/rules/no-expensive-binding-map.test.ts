import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-expensive-binding-map", {
  valid: [
    {
      name: "cheap per-frame maps and expensive maps of bindings that do not update every frame",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local time, setTime = React.useBinding(0)
          local selected, setSelected = React.useBinding(0)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() setTime(os.clock()) end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("UIGradient", {
            Offset = time:map(function(now) return Vector2.new(now % 1, 0) end),
            Color = time:map(function(now)
              return ColorSequence.new({ ColorSequenceKeypoint.new(0, Color3.new()), ColorSequenceKeypoint.new(now % 1, Color3.new(1, 1, 1)) })
            end),
            Transparency = selected:map(function(value)
              local keypoints = {}
              for index = 0, 9 do
                table.insert(keypoints, NumberSequenceKeypoint.new(index / 9, value))
              end
              return NumberSequence.new(keypoints)
            end),
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "maps of a frame binding from a required hook that loop or build sequences",
      files: {
        "Component.luau": dedent`
          local useTime = require(script.Parent.useTime)
          local function Component(props)
            local time = useTime()
            local phase = time:map(function(now) return now % 1 end)
            return React.createElement("UIGradient", {
              Color = phase:map(function(value)
                local keypoints = {}
                for index = 0, 19 do
                  table.insert(keypoints, ColorSequenceKeypoint.new(index / 19, props.sample(index / 19 - value)))
                end
                return ColorSequence.new(keypoints)
              end),
              Transparency = React.joinBindings({ time, props.fade }):map(function(values)
                local keypoints = props.buildKeypoints(values[1], values[2])
                return NumberSequence.new(keypoints)
              end),
            })
          end
        `,
        "useTime.luau": dedent`
          local RunService = game:GetService("RunService")
          return function()
            local time, setTime = React.useBinding(0)
            React.useEffect(function()
              local thread = task.spawn(function()
                while true do
                  setTime(os.clock())
                  RunService.RenderStepped:Wait()
                end
              end)
              return function() task.cancel(thread) end
            end, {})
            return time
          end
        `,
      },
      errors: [
        { file: "Component.luau", line: 6, column: 19, message: "This map of a binding that updates every frame runs a loop each time it runs" },
        { file: "Component.luau", line: 13, column: 61, message: "This map of a binding that updates every frame builds a NumberSequence from keypoints each time it runs" },
      ],
    },
  ],
});
