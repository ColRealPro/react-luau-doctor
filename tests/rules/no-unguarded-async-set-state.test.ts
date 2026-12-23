import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-unguarded-async-set-state", {
  valid: [
    {
      name: "a check at the end of every loop turn also covers the code after the loop",
      code: dedent`
        local function Component(props)
          local flash, setFlash = React.useState(false)
          React.useEffect(function()
            local cancelled = false
            task.spawn(function()
              for index = 1, 3 do
                setFlash(index % 2 == 1)
                task.wait(0.1)
                if cancelled then
                  return
                end
              end
              setFlash(false)
            end)
            return function()
              cancelled = true
            end
          end, { props.id })
          return React.createElement("Frame", { Visible = flash })
        end
      `,
    },
    {
      name: "a live engine property read after the wait is not an old result",
      code: dedent`
        local function useSize()
          local size, setSize = React.useState(nil)
          React.useEffect(function()
            local connection = workspace.CurrentCamera.Changed:Connect(function()
              task.wait()
              setSize(workspace.CurrentCamera.ViewportSize)
            end)
            return function() connection:Disconnect() end
          end, {})
          return size
        end
      `,
    },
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
      name: "a check followed by another wait, and a live value that a newer event turned off",
      code: dedent`
        local function Panel(props)
          local value, setValue = React.useState(nil)
          local target, setTarget = React.useState(nil)
          React.useEffect(function()
            local latest = 0
            local changed = props.changed:Connect(function(id)
              latest += 1
              local version = latest
              task.wait(0.1)
              if version ~= latest then return end
              setValue(workspace.Load:InvokeServer(id))
              local result = workspace.Load:InvokeServer(id)
              setValue(result)
            end)
            local spectate = props.spectate:Connect(function(enabled)
              if not enabled then
                setTarget(nil)
                return
              end
              task.wait(1)
              setTarget(workspace.CurrentCamera.CameraSubject)
            end)
            return function()
              changed:Disconnect()
              spectate:Disconnect()
            end
          end, {})
        end
      `,
      errors: [{ line: 13 }, { line: 21 }],
    },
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
          message: "setTarget can overwrite newer state with an old result from store.waitFor(id):expect",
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
        { line: 6, column: 7, message: "setHumanoid can overwrite newer state with an old result from player.CharacterAdded:Wait" },
      ],
    },
  ],
});
