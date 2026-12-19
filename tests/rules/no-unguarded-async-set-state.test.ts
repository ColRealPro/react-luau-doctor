import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-unguarded-async-set-state", {
  valid: [
    {
      name: "results checked against a cleanup flag or a counter, or threads cancelled in cleanup",
      code: dedent`
        local function useTarget(store, id)
          local target, setTarget = React.useState(nil)
          React.useEffect(function()
            local cancelled = false
            local version = 0
            task.spawn(function()
              local result = store.waitFor(id):expect()
              if not cancelled then
                setTarget(result)
              end
            end)
            local thread = task.spawn(function()
              setTarget(store.waitFor(id):expect())
            end)
            local connection = store.Changed:Connect(function(next)
              version += 1
              local current = version
              local result = store.waitFor(next):expect()
              if current ~= version then
                return
              end
              setTarget(result)
            end)
            return function()
              cancelled = true
              task.cancel(thread)
              connection:Disconnect()
            end
          end, { store, id })
          return target
        end
      `,
    },
    {
      name: "threads of effects that run once and setters before the wait",
      code: dedent`
        local function useLoaded(store)
          local value, setValue = React.useState(nil)
          React.useEffect(function()
            task.spawn(function()
              setValue(store.load():expect())
            end)
          end, {})
          React.useEffect(function()
            local connection = store.Changed:Connect(function(next)
              setValue(next)
              task.wait(1)
            end)
            return function() connection:Disconnect() end
          end, { store })
          return value
        end
      `,
    },
  ],
  invalid: [
    {
      name: "handler sets state after waiting",
      code: dedent`
        local function useTarget(store)
          local target, setTarget = React.useState(nil)
          React.useEffect(function()
            local connection = store.Changed:Connect(function(id)
              local result = store.waitFor(id):expect()
              setTarget(result)
            end)
            return function()
              connection:Disconnect()
            end
          end, { store })
          return target
        end
      `,
      errors: [
        {
          line: 6,
          column: 7,
          message: "setTarget runs after store.waitFor(id):expect yields in an event handler, so an outdated result can land after newer state",
          severity: "warning",
          highlights: [{ line: 5, column: 22, endLine: 5, endColumn: 46 }],
        },
      ],
    },
    {
      name: "uncancelled thread of an effect with dependencies sets state after waiting",
      code: dedent`
        local function useHumanoid(player)
          local humanoid, setHumanoid = React.useState(nil)
          React.useEffect(function()
            task.spawn(function()
              local character = player.Character or player.CharacterAdded:Wait()
              setHumanoid(character:WaitForChild("Humanoid"))
            end)
          end, { player })
          return humanoid
        end
      `,
      errors: [
        { line: 6, column: 7, message: "setHumanoid runs after player.CharacterAdded:Wait yields in a thread the effect never cancels, so an outdated result can land after newer state" },
      ],
    },
  ],
});
