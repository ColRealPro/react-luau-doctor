import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-element-mutation", {
  valid: [
    {
      name: "copies of an element with their own props table can change",
      code: dedent`
        local function List(props)
          local items = {}
          for key, child in props.children do
            local copy = table.clone(child)
            copy.props = table.clone(child.props)
            copy.props.removing = true
            items[key] = copy
          end
          return React.createElement("Frame", {}, items)
        end
      `,
    },
    {
      name: "a component's own props and other tables with a props field are not elements",
      code: dedent`
        local function Row(props)
          local config = { props = {} }
          config.props.size = 1
          for _, entry in props.entries do
            entry.props.visible = true
          end
          return React.createElement("Frame")
        end
      `,
    },
  ],
  invalid: [
    {
      name: "children, created elements and shallow element copies have shared props",
      code: dedent`
        local function List(props)
          local children = props.children
          for key, child in pairs(children) do
            child.props.index = key
          end
          local header = React.createElement("TextLabel", { Text = "Title" })
          header.props.Text = props.title
          local copy = table.clone(header)
          copy.props["LayoutOrder"] = 1
          return React.createElement("Frame", {}, children)
        end
      `,
      errors: [
        { line: 4, column: 5, message: "This changes child.props, the props of an existing React element" },
        { line: 7, column: 3, message: "This changes header.props, the props of an existing React element" },
        { line: 9, column: 3, message: "This changes copy.props, the props of an existing React element" },
      ],
    },
    {
      name: "elements kept in state are changed in place from an effect",
      code: dedent`
        local function Feed(props)
          local items, setItems = React.useState({})
          React.useEffect(function()
            for _, item in items do
              item.props.index -= 1
            end
          end, { items })
          return React.createElement("Frame", {}, items)
        end
      `,
      errors: [{ line: 5, column: 7 }],
    },
  ],
});
