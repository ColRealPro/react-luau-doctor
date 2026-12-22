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
        { line: 2, column: 3, message: "task.spawn schedules work during component render" },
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
        { line: 8, column: 3, message: "start runs during render and calls task.delay, which schedules work", explanation: "start calls later at line 6, then later calls task.delay at line 2. React can run a render more than once or throw it away, so this can happen twice, or for a component that never shows up" },
      ],
    },
  ],
});
