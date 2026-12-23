import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-yield-in-effect", {
  valid: [
    {
      name: "a function of the same name on an object from a prop",
      code: dedent`
        local function Shop(props)
          local api = props.api
          React.useEffect(function() print(api.stock:GetAsync(), pcall(api.GetAsync, api)) end, { api })
        end
      `,
    },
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
      name: "remotes reached through a local, a cast, a player or pcall",
      code: dedent`
        local ReplicatedStorage = game:GetService("ReplicatedStorage")
        local Players = game:GetService("Players")
        local Remotes = ReplicatedStorage.Remotes
        local getProfile = Remotes.GetProfile :: RemoteFunction
        local LocalPlayer = Players.LocalPlayer
        local function Shop(props)
          React.useEffect(function() print(Remotes.GetStock:InvokeServer()) end, {})
          React.useEffect(function() print(getProfile:InvokeServer()) end, {})
          React.useEffect(function() print(LocalPlayer:GetFriendsOnlineAsync()) end, {})
          React.useEffect(function() print(pcall(Players.GetNameFromUserIdAsync, Players, props.id)) end, { props.id })
        end
      `,
      errors: [{ line: 7 }, { line: 8 }, { line: 9 }, { line: 10, message: "Players.GetNameFromUserIdAsync yields inside an effect" }],
    },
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
        { line: 4, column: 43, message: "player.CharacterAdded:Wait yields inside an effect", severity: "error" },
        { line: 5, column: 17, message: "character:WaitForChild yields inside an effect" },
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
          message: "onCharacter yields inside an effect because it ends up calling character:WaitForChild",
          highlights: [{ line: 2, column: 16, endLine: 2, endColumn: 38 }],
          callPath: [
            { at: "line 12", verb: "calls", code: "onCharacter" },
            { at: "line 9", verb: "calls", code: "build" },
            { at: "line 2", verb: "calls", code: "character:WaitForChild" },
          ],
        },
      ],
    },
  ],
});
