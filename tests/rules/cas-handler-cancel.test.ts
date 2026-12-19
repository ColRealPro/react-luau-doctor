import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/cas-handler-cancel", {
  valid: [
    {
      name: "handlers that check End or Cancel, reset state, or are never unbound by cleanup",
      code: dedent`
        local ContextActionService = game:GetService("ContextActionService")
        local function useCharge(name, props)
          local held, setHeld = React.useState(false)
          React.useEffect(function()
            ContextActionService:BindAction(name, function(_, state)
              if state == Enum.UserInputState.Begin then
                props.onStart()
              elseif state == Enum.UserInputState.End then
                props.onRelease()
              end
              return Enum.ContextActionResult.Pass
            end, false, Enum.KeyCode.E)
            ContextActionService:BindAction(name .. "Hold", function(_, state)
              if state == Enum.UserInputState.Begin then
                setHeld(true)
              else
                setHeld(false)
              end
              return Enum.ContextActionResult.Pass
            end, false, Enum.KeyCode.Q)
            return function()
              ContextActionService:UnbindAction(name)
              ContextActionService:UnbindAction(name .. "Hold")
            end
          end, { name })
          React.useEffect(function()
            ContextActionService:BindAction("Toggle", function(_, state)
              if state ~= Enum.UserInputState.Begin then
                props.onRelease()
              end
              return Enum.ContextActionResult.Pass
            end, false, Enum.KeyCode.R)
          end, {})
          return held
        end
      `,
    },
  ],
  invalid: [
    {
      name: "else branch fires a release action on Cancel",
      code: dedent`
        local ContextActionService = game:GetService("ContextActionService")
        local function useCharge(name, props)
          React.useEffect(function()
            local function onAction(_, state)
              if state == Enum.UserInputState.Begin then
                props.onStart()
              else
                props.onRelease()
              end
              return Enum.ContextActionResult.Pass
            end
            ContextActionService:BindAction(name, onAction, false, Enum.KeyCode.E)
            return function()
              ContextActionService:UnbindAction(name)
            end
          end, { name })
        end
      `,
      errors: [
        {
          line: 5,
          column: 10,
          message: "The effect cleanup unbinds this action, which calls the handler with Cancel while the input is held, and this branch then runs props.onRelease as if it were released",
        },
      ],
    },
  ],
});
