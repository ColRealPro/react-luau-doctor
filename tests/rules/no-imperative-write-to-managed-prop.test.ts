import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-imperative-write-to-managed-prop", {
  valid: [
    {
      name: "text the player edits has to be set back by hand",
      code: dedent`
        local function Component(props)
          local box = React.useRef(nil)
          return React.createElement("TextBox", {
            ref = box,
            Text = props.text,
            [React.Event.FocusLost] = function()
              box.current.Text = ""
            end,
          })
        end
      `,
    },
    {
      name: "constant and binding props, and properties the element leaves alone",
      code: dedent`
        local START = UDim2.fromScale(0, 0)
        local function Title(props)
          local ref = React.useRef(nil)
          local size = UDim2.fromScale(1, 0)
          local transparency, setTransparency = React.useBinding(0)
          React.useEffect(function()
            local label = ref.current
            label.Position = UDim2.fromOffset(props.offset, 0)
            label.Size = UDim2.fromScale(1, props.height)
            label.BackgroundTransparency = props.faded and 1 or 0
            label.Rotation = props.rotation
          end, { props.offset, props.height, props.faded, props.rotation })
          return React.createElement("TextLabel", {
            ref = ref,
            Position = START,
            Size = size,
            BackgroundTransparency = transparency,
            Text = props.text,
          })
        end
      `,
    },
    {
      name: "writes that match the prop or go into the state it reads",
      code: dedent`
        local function Field(props)
          local ref = React.useRef(nil)
          local text, setText = React.useState("")
          local label = props.label or "Search"
          local function onChanged(rbx)
            local trimmed = string.sub(rbx.Text, 1, 20)
            setText(trimmed)
            ref.current.Text = trimmed
            ref.current.PlaceholderText = label
          end
          return React.createElement("TextBox", {
            ref = ref,
            Text = text,
            PlaceholderText = label,
            [React.Change.Text] = onChanged,
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "an effect writes a prop that follows props and state",
      code: dedent`
        local function Title(props)
          local ref = React.useRef(nil)
          local hovered, setHovered = React.useState(false)
          React.useEffect(function()
            if ref.current then
              ref.current.Position = UDim2.fromOffset(props.offset, 0)
              ref.current.TextColor3 = Color3.new(1, 1, 1)
            end
          end, { props.offset })
          return React.createElement("TextLabel", {
            ref = ref,
            Position = props.position or UDim2.fromScale(0.5, 0.5),
            TextColor3 = if hovered then Color3.new(1, 0, 0) else Color3.new(0, 0, 0),
          })
        end
      `,
      errors: [
        {
          line: 6,
          column: 7,
          message: "Position is set here and as a prop on the TextLabel",
          highlights: [{ line: 12, column: 5, endLine: 12, endColumn: 13 }],
        },
        { line: 7, column: 7, message: /^TextColor3 is set here and as a prop/ },
      ],
    },
  ],
});
