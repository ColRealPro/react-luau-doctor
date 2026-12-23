import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-binding-as-value", {
  valid: [
    {
      name: "checking that a binding exists before using it",
      code: dedent`
        local function Sheet(props)
          local height = React.useBinding(0)
          local size = if height then height:map(tostring) else nil
          return React.createElement("TextLabel", { Text = size, TextSize = height and height:map(math.floor) })
        end
      `,
    },
    {
      name: "values read through map, nil checks and bindings passed as props",
      code: dedent`
        local function Component(props)
          local scale, setScale = React.useBinding(1)
          local optional = props.enabled and scale or nil
          if props.scale then
            print("has binding")
          end
          local same = scale == props.other
          return React.createElement("UIScale", {
            Scale = scale:map(function(scale) return scale * 2 end),
            Visible = scale ~= nil,
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "conditions that are always true",
      code: dedent`
        local function Button(props)
          local hovered, setHovered = React.useBinding(false)
          return React.createElement("TextButton", {
            BackgroundTransparency = if hovered then 0 else 1,
            TextSize = hovered and 20 or 14,
            Active = not hovered,
          })
        end
      `,
      errors: [{ line: 4, column: 33, message: "hovered is a binding, so this checks the binding instead of its value" }, { line: 5 }, { line: 6 }],
    },
    {
      name: "arithmetic, formatting and value constructors on bindings",
      code: dedent`
        local function Component(props)
          local progress, setProgress = React.useBinding(0)
          local label = progress:map(function(value) return tostring(value) end)
          local function reset() progress.current = 0 end
          return React.createElement("Frame", {
            Size = UDim2.fromScale(progress, 1),
            Name = "Bar" .. label,
            Visible = progress > 0.5,
          })
        end
      `,
      errors: [
        { line: 4, column: 26, message: "progress is a binding, so this sets .current on the binding instead of its value", help: "Change the value with the setter that came with progress" },
        { line: 6, column: 28, message: "progress is a binding, so this passes the binding to UDim2.fromScale instead of its value" },
        { line: 7, column: 21, message: "label is a binding, so this joins the binding into a string instead of its value" },
        { line: 8, column: 15, message: "progress is a binding, so this compares the binding instead of its value" },
      ],
    },
    {
      name: "a binding from a required hook used as a number inside a joined map",
      files: {
        "Component.luau": dedent`
          local useScale = require(script.Parent.useScale)
          local function Component(props)
            local scale = useScale()
            local a, setA = React.useBinding(1)
            local b, setB = React.useBinding(0)
            return React.createElement("UIScale", {
              Scale = React.joinBindings({ a, b }):map(function(values)
                return (values[1] - values[2]) * scale
              end),
            })
          end
        `,
        "useScale.luau": dedent`
          local function useScale()
            local scale, setScale = React.useBinding(1)
            return scale
          end
          return useScale
        `,
      },
      errors: [
        {
          file: "Component.luau",
          line: 8,
          column: 40,
          message: "scale is a binding, so this does arithmetic with the binding instead of its value",
          help: "Add scale to React.joinBindings and use its joined value",
        },
      ],
    },
    {
      name: "hooks re-exported through a module table and anonymous hook exports",
      files: {
        "Component.luau": dedent`
          local Motion = require(script.Parent.Motion)
          local useTime = require(script.Parent.useTime)
          local useSpring = Motion.useSpring
          local function Component(props)
            local spring, start = useSpring(0)
            local time = useTime()
            return React.createElement("Frame", { Rotation = -spring, Name = \`t{time}\` })
          end
        `,
        "Motion/init.luau": dedent`
          return {
            useSpring = require(script.useSpring),
          }
        `,
        "Motion/useSpring.luau": dedent`
          local function useSpring(initial)
            local value, setValue = React.useBinding(initial)
            local function start(target) setValue(target) end
            return value, start
          end
          return useSpring
        `,
        "useTime.luau": dedent`
          return function()
            local time, setTime = React.useBinding(0)
            return time
          end
        `,
      },
      errors: [
        { file: "Component.luau", line: 7, column: 53, message: /^spring is a binding/ },
        { file: "Component.luau", line: 7, column: 71, message: /^time is a binding/ },
      ],
    },
  ],
});
