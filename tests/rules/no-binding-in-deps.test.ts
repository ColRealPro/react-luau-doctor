import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-binding-in-deps", {
  valid: [
    {
      name: "callbacks that run later read the current value",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local size, setSize = React.useBinding(0)
          local onDrag = React.useCallback(function() print(size:getValue()) end, { size })
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function() print(size:getValue()) end)
            return function() connection:Disconnect() end
          end, { size })
          return React.createElement("Frame", { [React.Event.Activated] = onDrag })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "sees through a cast on the dependency table",
      code: dedent`
        local function Component()
          local value = React.useBinding(0)
          React.useEffect(function()
            print(value:getValue())
          end, { value } :: { unknown })
        end
      `,
      errors: [{ line: 5 }],
    },
    {
      name: "bindings read inside a hook are reported when listed as dependencies",
      code: dedent`
        local function Component(props)
          local size, setSize = React.useBinding(0)
          local count, setCount = React.useState(0)
          React.useEffect(function() print(size:getValue()) end, { size })
          React.useEffect(function() props.onBinding(size) end, { size })
          React.useMemo(function() return count + 1 end, { count })
          return nil
        end
      `,
      errors: [
        { line: 4, column: 60, message: "size is a binding, so this useEffect does not run again when size changes" },
      ],
    },
  ],
});
