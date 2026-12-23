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
      name: "text and numbers calculated for the prop",
      code: dedent`
        local function Badge(props)
          return React.createElement("TextLabel", {
            Text = props.count > 1 and tostring(props.count),
            Name = props.count > 1 and "x" .. props.count,
            ToolTip = props.count > 1 and string.format("%d", props.count),
            TextSize = props.count > 1 and #props.items * 2,
          })
        end
      `,
      errors: [{ line: 3 }, { line: 4 }, { line: 5 }, { line: 6 }],
    },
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
          message: "BackgroundTransparency is set to false when hovered is false",
          fixPreview: { kind: "exact", before: "BackgroundTransparency = hovered and 0.5", after: "BackgroundTransparency = if hovered then 0.5 else nil" },
        },
        { line: 7, column: 5, message: /^BackgroundColor3 is set to false when selected is false/ },
        { line: 8, column: 5, message: /^Font is set to false when not props.plain is false/ },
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
      errors: [{ line: 4, column: 5, message: /^BackgroundTransparency is set to false when props.empty is false/ }],
    },
  ],
});
