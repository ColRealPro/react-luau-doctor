import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-parent-sync-effect", {
  valid: [
    {
      name: "a bare notification is an event the parent subscribes to",
      code: dedent`
        local function Panel(props)
          React.useEffect(function()
            if props.open then props.onOpened() end
          end, { props.open })
        end
      `,
    },
    {
      name: "local state the parent does not own can be reported upward",
      code: dedent`
        local function Picker(props)
          local value, setValue = React.useState(0)
          React.useEffect(function() props.onChange(value) end, { value })
          return React.createElement("TextButton", { [React.Event.Activated] = function() setValue(value + 1) end })
        end
      `,
    },
    {
      name: "an effect with cleanup is more than a sync",
      code: dedent`
        local function Row(props)
          React.useEffect(function()
            props.setActive(props.index)
            return function() props.setActive(nil) end
          end, { props.index })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "every row passes the shared prop back to the parent",
      code: dedent`
        local function Row(props)
          local setActive = props.setActive
          React.useEffect(function()
            if props.open then
              setActive(props.index)
            else
              setActive(nil)
            end
          end, { props.open })
        end
      `,
      errors: [
        {
          line: 5,
          column: 7,
          message: "This effect passes props.open back to the parent through props.setActive after render",
          help: "Call props.setActive in the event handler that changes props.open and remove this effect",
        },
      ],
    },
  ],
});
