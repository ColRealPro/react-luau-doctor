import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/or-default-after-arithmetic", {
  valid: [
    {
      name: "defaults applied to the operand and ternary idioms",
      code: dedent`
        local function Bar(props)
          local width = 0.5 * (props.size or 1)
          local label = props.visible and props.count + 1 or 0
          local offset = (props.offset or 0) - 2
          return React.createElement("Frame", { Size = UDim2.fromScale(width, offset), Name = label })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "arithmetic and unary minus before or",
      code: dedent`
        local function Bar(props)
          local width = 0.5 * props.size or 1
          local offset = -props.offset or 0
          return React.createElement("Frame", { Size = UDim2.fromScale(width, offset) })
        end
      `,
      errors: [
        {
          line: 2,
          column: 17,
          message: "or 1 never applies because * runs first, so a nil props.size errors instead of falling back",
          fixPreview: { before: "0.5 * props.size or 1", after: "0.5 * (props.size or 1)" },
        },
        { line: 3, column: 18, message: "or 0 never applies because - runs first, so a nil props.offset errors instead of falling back" },
      ],
    },
    {
      name: "concatenation of a call result before or",
      code: dedent`
        local function Label(props)
          return React.createElement("TextLabel", { Text = "Level " .. tostring(props.level) or "" })
        end
      `,
      errors: [{ line: 2, column: 52, message: 'or "" never applies because .. runs first and its result is never nil' }],
    },
  ],
});
