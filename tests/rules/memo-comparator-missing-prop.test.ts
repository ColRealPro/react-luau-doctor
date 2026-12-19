import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/memo-comparator-missing-prop", {
  valid: [
    {
      name: "comparators that compare every rendered prop, leaving out handler callbacks",
      code: dedent`
        local Row = React.memo(function(props)
          return React.createElement("TextButton", {
            Text = props.label,
            [React.Event.Activated] = function()
              if props.select then
                props.select(props.id)
              end
            end,
            [React.Event.MouseEnter] = props.onHover,
          })
        end, function(prev, next)
          return prev.label == next.label and prev.id == next.id
        end)
      `,
    },
    {
      name: "comparators and components Doctor cannot follow",
      code: dedent`
        local Dynamic = React.memo(function(props)
          return React.createElement("TextLabel", { Text = props.text, Size = props.size })
        end, function(prev, next)
          for key, value in next do
            if prev[key] ~= value then return false end
          end
          return true
        end)
        local Spread = React.memo(function(props)
          return React.createElement("Frame", props)
        end, function(prev, next)
          return prev.text == next.text
        end)
      `,
    },
  ],
  invalid: [
    {
      name: "props read through aliases, same-file helpers and render callbacks",
      code: dedent`
        local function body(props)
          return React.createElement("TextLabel", { TextColor3 = props.color, Text = props.renderText(props.amount) })
        end
        local Marker = React.memo(function(markerProps)
          local p = markerProps
          React.useEffect(function()
            print(p.lifetime)
          end, { p.lifetime })
          return body(p)
        end, function(previous, next)
          return previous.amount == next.amount
        end)
      `,
      errors: [
        {
          line: 10,
          column: 6,
          message: "This React.memo comparator never compares lifetime, color, renderText, so Marker does not update when they change",
          help: "Add previous.lifetime == next.lifetime and previous.color == next.color and previous.renderText == next.renderText to the comparator, or remove the comparator to compare every prop",
        },
      ],
    },
  ],
});
