import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-false-host-prop", {
  valid: [
    {
      name: "fallbacks, nil-only conditions, boolean props and components",
      code: dedent`
        local function Card(props)
          local hovered, setHovered = React.useState(false)
          return React.createElement("Frame", {
            BackgroundTransparency = hovered and 0.5 or 0,
            Size = props.size and UDim2.fromScale(1, 1),
            Visible = hovered and props.visible,
            Position = if hovered then UDim2.fromScale(0, 1) else nil,
          }, {
            Child = React.createElement(props.component, { Text = hovered and "Hover" }),
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "boolean state and comparisons gate non-boolean values",
      code: dedent`
        local SELECTED = Color3.fromRGB(255, 0, 0)
        local function Card(props)
          local hovered, setHovered = React.useState(false)
          local selected = props.id == props.selectedId
          return React.createElement("TextButton", {
            BackgroundTransparency = hovered and 0.5,
            BackgroundColor3 = selected and SELECTED,
            Font = not props.plain and Enum.Font.GothamBold,
          })
        end
      `,
      errors: [
        {
          line: 6,
          column: 5,
          message: "BackgroundTransparency becomes false when hovered is false, and Roblox cannot assign false to a TextButton's BackgroundTransparency",
          fixPreview: { kind: "exact", before: "BackgroundTransparency = hovered and 0.5", after: "BackgroundTransparency = if hovered then 0.5 else nil" },
        },
        { line: 7, column: 5, message: /^BackgroundColor3 becomes false when selected is false/ },
        { line: 8, column: 5, message: /^Font becomes false when not props.plain is false/ },
      ],
    },
    {
      name: "a prop typed as boolean gates a number",
      code: dedent`
        type Props = { empty: boolean, size: UDim2? }
        local function Slot(props: Props)
          return React.createElement("Frame", {
            BackgroundTransparency = props.empty and 0.8,
            Size = props.size and UDim2.fromScale(1, 1),
          })
        end
      `,
      errors: [{ line: 4, column: 5, message: /^BackgroundTransparency becomes false when props.empty is false/ }],
    },
  ],
});
