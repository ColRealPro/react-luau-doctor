import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-create-root-in-render", {
  valid: [
    {
      name: "creating elements during render does not create a root",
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
      name: "a PascalCase function that mounts elements into a root and returns nothing is not a component",
      code: dedent`
        local ReactRoblox = require(script.Parent.ReactRoblox)
        local function MountHint(container, text)
          local root = ReactRoblox.createRoot(container)
          root:render(React.createElement("TextLabel", { Text = text }))
        end
        return MountHint
      `,
    },
  ],
  invalid: [
    {
      name: "a useMemo callback runs during render",
      code: dedent`
        local function Component(props)
          local root = React.useMemo(function() return ReactRoblox.createRoot(props.container) end, {})
          return React.createElement("Frame", { ref = root })
        end
      `,
      errors: [{ line: 2 }],
    },
    {
      name: "root created during render",
      code: dedent`
        local ReactRoblox = require(script.Parent.ReactRoblox)
        local function Component(props)
          ReactRoblox.createRoot(props.target)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 3, column: 3, message: "ReactRoblox.createRoot() is called during component render." },
      ],
    },
  ],
});
