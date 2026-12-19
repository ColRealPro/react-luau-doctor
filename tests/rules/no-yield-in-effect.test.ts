import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-yield-in-effect", {
  valid: [
    {
      name: "yields in threads, handlers and cleanup run outside the effect body",
      code: dedent`
        local function useHumanoid(player)
          local humanoid, setHumanoid = React.useState(nil)
          React.useEffect(function()
            local thread = task.spawn(function()
              local character = player.CharacterAdded:Wait()
              setHumanoid(character:WaitForChild("Humanoid"))
            end)
            local connection = player.CharacterAdded:Connect(function(character)
              setHumanoid(character:WaitForChild("Humanoid"))
            end)
            return function()
              task.cancel(thread)
              connection:Disconnect()
            end
          end, { player })
          return humanoid
        end
      `,
    },
  ],
  invalid: [
    {
      name: "effect body waits on a signal and a child",
      code: dedent`
        local function useHumanoid(player)
          local humanoid, setHumanoid = React.useState(nil)
          React.useEffect(function()
            local character = player.Character or player.CharacterAdded:Wait()
            setHumanoid(character:WaitForChild("Humanoid"))
          end, { player })
          return humanoid
        end
      `,
      errors: [
        { line: 4, column: 43, message: "player.CharacterAdded:Wait can yield inside an effect", severity: "error" },
        { line: 5, column: 17, message: "character:WaitForChild can yield inside an effect" },
      ],
    },
    {
      name: "effect body yields through same-file functions",
      code: dedent`
        local function build(character)
          local root = character:WaitForChild("HumanoidRootPart")
          return root:Clone()
        end
        local function Preview(props)
          React.useEffect(function()
            local model
            local function onCharacter(character)
              model = build(character)
            end
            if props.player.Character then
              onCharacter(props.player.Character)
            end
            local connection = props.player.CharacterAdded:Connect(onCharacter)
            return function()
              connection:Disconnect()
            end
          end, { props.player })
          return React.createElement("ViewportFrame")
        end
      `,
      errors: [
        {
          line: 12,
          column: 7,
          message: "onCharacter runs inside an effect and calls character:WaitForChild, which can yield",
          explanation: "Doctor followed the code behind this call. onCharacter calls build at line 9, then build calls character:WaitForChild at line 2. React runs effects one after another on its scheduler's thread, so while this effect waits, no other effect, update or render in the app can run. The effect's cleanup is not registered until it resumes, and development builds that catch yields throw an error instead",
          highlights: [{ line: 2, column: 16, endLine: 2, endColumn: 38 }],
        },
      ],
    },
  ],
});
