import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-random-key", {
  valid: [
    {
      name: "keys made once, for a memo or by an event do not change with each render",
      code: dedent`
        local HttpService = game:GetService("HttpService")
        local id = HttpService:GenerateGUID(false)
        local function Component(props)
          local child = React.useMemo(function()
            return React.createElement("Frame", { key = math.random() })
          end, {})
          local function add()
            props.add(React.createElement("Frame", { key = HttpService:GenerateGUID(false) }))
          end
          return React.createElement("TextButton", { key = id, [React.Event.Activated] = add }, child)
        end
      `,
    },
    {
      name: "stable identifiers are component keys",
      code: dedent`
        local function buildInitialItems()
          return {}
        end
        local function Card(props)
          return React.createElement("TextLabel", { Text = props.text })
        end
        local function AdvancedValid(props)
          local count, setCount = React.useState(0)
          local items, setItems = React.useState(function() return buildInitialItems() end)
          return React.createElement(Card, { key = props.id, id = props.id, text = tostring(count) .. ":" .. tostring(#items) })
        end
      `,
    },
    {
      name: "a key field in a data table is not an element key",
      code: dedent`
        local HttpService = game:GetService("HttpService")
        local function Toasts(props)
          local toasts, setToasts = React.useState({})
          local startedAt = React.useRef(os.clock())
          local function push(message)
            setToasts(function(previous)
              local nextToasts = table.clone(previous)
              table.insert(nextToasts, { key = HttpService:GenerateGUID(false), message = message })
              return nextToasts
            end)
          end
          local children = {}
          for _, toast in toasts do
            children[toast.key] = React.createElement("TextLabel", { key = startedAt, Text = toast.message })
          end
          return React.createElement("TextButton", { [React.Event.Activated] = function() push("hi") end }, children)
        end
      `,
    },
  ],
  invalid: [
    {
      name: "fresh keys in functions that render calls",
      code: dedent`
        local function row()
          return React.createElement("Frame", { key = math.random() })
        end
        local function Component(props)
          return React.createElement("Frame", nil, {
            row(),
            React.createElement(props.List, { renderItem = function() return React.createElement("Frame", { key = tick() }) end }),
          })
        end
      `,
      errors: [{ line: 2 }, { line: 7 }],
    },
    {
      name: "random value used as a key",
      code: dedent`
        local HttpService = game:GetService("HttpService")
        local function Component(props)
          return React.createElement("Frame", { key = HttpService:GenerateGUID(false) })
        end
      `,
      errors: [
        { line: 3, column: 47, message: "This key comes from HttpService:GenerateGUID(), which changes on every render" },
      ],
    },
    {
      name: "fresh values used as children table keys",
      code: dedent`
        local HttpService = game:GetService("HttpService")
        local function Feed(props)
          local children = {}
          for _, item in props.items do
            children[HttpService:GenerateGUID(false)] = React.createElement("TextLabel", { Text = item.text })
            local id = HttpService:GenerateGUID(false)
            children[id] = React.createElement("TextLabel", { Text = item.text })
            children["item" .. tick()] = React.createElement("TextLabel", { Text = item.text })
            table.insert(children, React.createElement("TextLabel", { key = tostring(id), Text = item.text }))
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [
        { line: 5, column: 14, message: "This key comes from HttpService:GenerateGUID(), which changes on every render" },
        { line: 7, column: 14 },
        { line: 8, column: 14, message: "This key comes from tick(), which changes on every render" },
        { line: 9, column: 69 },
      ],
    },
  ],
});
