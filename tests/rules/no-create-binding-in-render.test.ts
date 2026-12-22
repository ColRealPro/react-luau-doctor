import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-create-binding-in-render", {
  valid: [
    {
      name: "a binding kept in a ref behind not ref.current",
      code: dedent`
        local function Component()
          local ref = React.useRef(nil)
          if not ref.current then
            ref.current = React.createBinding(0)
          end
          return React.createElement("Frame", { LayoutOrder = ref.current })
        end
      `,
    },
    {
      name: "binding creation in guarded lazy ref initialization",
      code: dedent`
        local createBinding = React.createBinding
        local shared = createBinding(0)
        local function Component()
          local handle = React.useRef(nil)
          if handle.current == nil then
            handle.current = createBinding(0)
          else
            print("already initialized")
          end
          React.useEffect(function() createBinding(0) end, {})
          return React.createElement("TextButton", { Text = value })
        end
      `,
    },
    {
      name: "binding creation in a compound lazy ref initialization through locals",
      code: dedent`
        local function Component(props)
          local measurement = React.useRef(nil)
          if props.measure and measurement.current == nil then
            local height, setHeight = React.createBinding(0)
            measurement.current = { height = height, setHeight = setHeight }
          end
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "binding creation in an effect",
      code: dedent`
        local createBinding = React.createBinding
        local shared = createBinding(0)
        local function Component()
          React.useEffect(function() createBinding(0) end, {})
          return React.createElement("TextButton", { Text = value })
        end
      `,
    },
    {
      name: "binding creation in an event callback",
      code: dedent`
        local createBinding = React.createBinding
        local shared = createBinding(0)
        local function Component()
          return React.createElement("TextButton", {
            Text = value,
            [React.Event.Activated] = function() createBinding(0) end,
          })
        end
      `,
    },
    {
      name: "shadowed React createBinding method",
      code: dedent`
        local function Other(React)
          React.useState(0)
          local binding = React.createBinding(0)
          return React.createElement("Frame")
        end
      `,
    },
  ],
  invalid: [
    {
      name: "createBinding during render",
      code: dedent`
        local createBinding = React.createBinding
        local shared = createBinding(0)
        local function Component()
          local value = createBinding(0)
          return React.createElement("TextButton", { Text = value })
        end
      `,
      errors: [
        { line: 4, column: 17, message: "React.createBinding creates a new binding on every render" },
      ],
    },
    {
      name: "binding creation guarded by a ref the block does not fill",
      code: dedent`
        local function Component(props)
          local measurement = React.useRef(nil)
          if props.measure or measurement.current == nil then
            measurement.current = React.createBinding(0)
          end
          if measurement.current == nil then
            local height = React.createBinding(0)
            if props.ready then
              measurement.current = height
            end
          end
          return React.createElement("Frame")
        end
      `,
      errors: [{ line: 4, column: 27 }, { line: 7, column: 20 }],
    },
  ],
});
