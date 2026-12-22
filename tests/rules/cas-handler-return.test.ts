import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/cas-handler-return", {
  valid: [
    {
      name: "handlers that return a result, and bindings outside components",
      code: dedent`
        local ContextActionService = game:GetService("ContextActionService")
        ContextActionService:BindAction("Global", function() end, false, Enum.KeyCode.E)
        local function useAction(name, callback)
          local function onAction(_, state)
            if state ~= Enum.UserInputState.Begin then
              return Enum.ContextActionResult.Pass
            end
            callback()
            return Enum.ContextActionResult.Sink
          end
          React.useEffect(function()
            ContextActionService:BindAction(name, onAction, false, Enum.KeyCode.E)
            return function()
              ContextActionService:UnbindAction(name)
            end
          end, { name })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "a memoized handler bound through a table of services",
      files: {
        "useAction.luau": dedent`
          local React = require(script.Parent.React)
          local Services = require(script.Parent.Services)
          local function useAction(props)
            local onAction = React.useCallback(function() props.onAction() end, { props.onAction })
            React.useEffect(function()
              Services.Actions:BindAction("Jump", onAction, false, Enum.KeyCode.E)
              return function() Services.Actions:UnbindAction("Jump") end
            end, { onAction })
          end
          return useAction
        `,
        "Services.luau": dedent`
          return { Actions = game:GetService("ContextActionService") }
        `,
      },
      errors: [{ line: 6, file: "useAction.luau" }],
    },
    {
      name: "a handler with no return value",
      code: dedent`
        local function useAction(name, callback)
          React.useEffect(function()
            game:GetService("ContextActionService"):BindActionAtPriority(name, function(_, state)
              if state == Enum.UserInputState.Begin then
                callback()
              end
              return nil
            end, false, 2000, Enum.KeyCode.E)
          end, { name })
        end
      `,
      errors: [
        {
          line: 3,
          column: 5,
          message: "This action handler returns nothing, so it sinks the input and other bindings and default controls never see it",
        },
      ],
    },
  ],
});
