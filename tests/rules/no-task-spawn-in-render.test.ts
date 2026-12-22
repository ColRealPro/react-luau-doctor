import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-task-spawn-in-render", {
  valid: [
    {
      name: "uncalled helper may spawn deferred work",
      code: dedent`
        local function BuildObject()
          local folder = Instance.new("Folder")
          task.spawn(function() folder.Name = "Built" end)
          return folder
        end
        local function Component(props)
          return React.createElement("Frame")
        end
      `,
    },
  ],
  invalid: [
    {
      name: "the global scheduler functions schedule work too",
      code: dedent`
        local function Component(props)
          delay(1, props.onReady)
          return React.createElement("Frame")
        end
      `,
      errors: [{ line: 2 }],
    },
    {
      name: "render spawns a task",
      code: dedent`
        local function Component(props)
          task.spawn(function() print("work") end)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 2, column: 3, message: "task.spawn starts background work during render" },
      ],
    },
    {
      name: "render reaches a task through same-file helpers two calls deep",
      code: dedent`
        local function later(callback)
          task.delay(1, callback)
        end
        local function Component(props)
          local function start()
            later(props.onDone)
          end
          start()
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 8, column: 3, message: "start calls task.delay during render, which starts background work", explanation: "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown\nstart → later (line 6) → task.delay (line 2)" },
      ],
    },
  ],
});
