import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/rerender-functional-setstate", {
  valid: [
    {
      name: "functional updates receive previous state",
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
      name: "useCallback is not a custom hook that retains the callback",
      code: dedent`
        local useCallback = React.useCallback
        local function Component(props)
          local index, setIndex = React.useState(1)
          local open, setOpen = React.useState(false)
          local onNext = useCallback(function() setIndex(index + 1) end, { index })
          local onToggle = React.useCallback(function() setOpen(not open) end)
          return React.createElement("TextButton", { [React.Event.Activated] = onNext, Visible = open, [React.Event.MouseEnter] = onToggle })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "closure update reads current state",
      code: dedent`
        local function Component(props)
          local count, setCount = React.useState(0)
          React.useEffect(function() setCount(count + 1) end, { count })
          return React.createElement("Frame", { LayoutOrder = count })
        end
      `,
      errors: [
        { line: 3, column: 30, message: "setCount() uses count, which can be out of date by the time this callback runs" },
      ],
    },
    {
      name: "custom hooks may retain the callback across renders",
      code: dedent`
        local function Component(props)
          local enabled, setEnabled = React.useState(false)
          useSignal(props.signal, function() setEnabled(not enabled) end)
          return React.createElement("Frame", { Visible = enabled })
        end
      `,
      errors: [{ line: 3, column: 38, severity: "suggestion" }],
    },
    {
      name: "useCallback whose dependencies leave out the state keeps its first value",
      code: dedent`
        local function Component(props)
          local count, setCount = React.useState(0)
          local onClick = React.useCallback(function() setCount(count + 1) end, {})
          return React.createElement("TextButton", { [React.Event.Activated] = onClick })
        end
      `,
      errors: [{ line: 3, column: 48, severity: "warning" }],
    },
  ],
});
