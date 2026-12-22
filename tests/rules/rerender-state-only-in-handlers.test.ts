import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/rerender-state-only-in-handlers", {
  valid: [
    {
      name: "state that only exists to render again, whatever it is called",
      code: dedent`
        local function Component(props)
          local version, setVersion = React.useState(0)
          local token, setToken = React.useState({})
          local flipped, setFlipped = React.useState(false)
          React.useEffect(function()
            local connection = props.signal:Connect(function()
              setVersion(function(previous) return previous + 1 end)
              setToken({})
              setFlipped(not flipped)
            end)
            return function() connection:Disconnect() end
          end, { props.signal })
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "state is read by render as well as event callbacks",
      code: dedent`
        local function buildInitialItems()
          return {}
        end
        local function AdvancedValid(props)
          local count, setCount = React.useState(0)
          local items, setItems = React.useState(function() return buildInitialItems() end)
          local function onActivated()
            setCount(function(previous) return previous + 1 end)
            setItems(function(previous)
              local nextItems = table.clone(previous)
              nextItems[props.id] = props.value
              return nextItems
            end)
          end
          return React.createElement("TextButton", { Text = tostring(count) .. tostring(#items), [React.Event.Activated] = onActivated })
        end
      `,
    },
    {
      name: "state declared inside a branch is read later in that branch",
      code: dedent`
        local function Component(props)
          if props.compact then
            return React.createElement("Frame")
          else
            local hovered, setHovered = React.useState(false)
            return React.createElement("TextButton", {
              BackgroundTransparency = if hovered then 0 else 1,
              [React.Event.MouseEnter] = function() setHovered(true) end,
            })
          end
        end
      `,
    },
    {
      name: "state read inside a render-prop callback",
      code: dedent`
        local function Component(props)
          local width, setWidth = React.useState(0)
          return Style.withStyle(function(style)
            return React.createElement("Frame", {
              Size = UDim2.fromOffset(width, 0),
              [React.Change.AbsoluteSize] = function(rbx) setWidth(rbx.AbsoluteSize.X) end,
            })
          end)
        end
      `,
    },
  ],
  invalid: [
    {
      name: "a setter named like a rerender still stores a value nothing renders",
      code: dedent`
        local function Component(props)
          local latest, forceUpdate = React.useState(nil)
          React.useEffect(function()
            local connection = props.signal:Connect(function(value) forceUpdate(value) end)
            return function() connection:Disconnect() end
          end, { props.signal })
          return React.createElement("Frame")
        end
      `,
      errors: [{ line: 2, column: 9 }],
    },
    {
      name: "state is read only by an event handler",
      code: dedent`
        local function Component(props)
          local handlerOnly, setHandlerOnly = React.useState(0)
          local function onActivated()
            setHandlerOnly(handlerOnly + 1)
            print(handlerOnly)
          end
          return React.createElement("TextButton", { [React.Event.Activated] = onActivated })
        end
      `,
      errors: [
        { line: 2, column: 9, message: "handlerOnly is updated as React state but is never read by the component's render path or hook arguments" },
      ],
    },
    {
      name: "state only read inside a render Binding:map suggests a binding instead of a ref",
      code: dedent`
        local function Component(props)
          local offset, setOffset = React.useState(0)
          React.useEffect(function() setOffset(props.target) end, { props.target })
          return React.createElement("Frame", {
            Position = props.progress:map(function(value) return UDim2.fromOffset(offset, value) end),
          })
        end
      `,
      errors: [
        { line: 2, column: 9, message: "offset is React state that is only read inside a Binding:map callback", help: "Make this value a binding with React.useBinding and combine it with React.joinBindings so updates skip rerendering. A ref would leave the mapped value stale", fixPreview: {"kind":"pattern","before":"local offset, setOffset = React.useState(initial)\nlocal position = progress:map(function(value)\n\treturn UDim2.fromOffset(offset, value)\nend)","after":"local offset, setOffset = React.useBinding(initial)\nlocal position = React.joinBindings({ progress, offset }):map(function(values)\n\treturn UDim2.fromOffset(values[2], values[1])\nend)","note":"setOffset keeps working the same way, but updates the binding without rerendering"} },
      ],
    },
  ],
});
