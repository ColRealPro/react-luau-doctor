import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-direct-state-mutation", {
  valid: [
    {
      name: "callback local shadows state with the same name",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function Component(props)
          local count, setCount = React.useState(0)
          React.useEffect(function()
            local connection = RunService.Heartbeat:Connect(function()
              local count = 10
              count += 1
            end)
            return function() connection:Disconnect() end
          end, {})
          return React.createElement("Frame", { LayoutOrder = count })
        end
      `,
    },
    {
      name: "functional updater mutates a cloned state table",
      code: dedent`
        local function buildInitialItems()
          return {}
        end
        local function AdvancedValid(props)
          local count, setCount = React.useState(0)
          local items, setItems = React.useState(function() return buildInitialItems() end)
          local function onActivated()
            setCount(function(previous) return previous + 1 end)
            setItems(function(previous)
              local nextItems = table.clone(previous)
              nextItems[props.id] = props.value
              return nextItems
            end)
          end
          return React.createElement("TextButton", { Text = tostring(count) .. tostring(#items), [React.Event.Activated] = onActivated })
        end
      `,
    },
    {
      name: "same-scope local redeclaration shadows state",
      code: dedent`
        local function Component(props)
          local state, setState = React.useState({ changed = false })
          local state = table.clone(state)
          state.changed = true
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "state from a prop that is changed in place without being set again may be a mutable object",
      code: dedent`
        local function Component(props)
          local controller, setController = React.useState(props.controller)
          local function onActivated()
            controller.active = true
            table.insert(controller.queue, 1)
          end
          return React.createElement("TextButton", { [React.Event.Activated] = onActivated })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "state table field is assigned directly",
      code: dedent`
        local function Component(props)
          local items, setItems = React.useState({})
          items.latest = props.value
          return React.createElement("Frame", { Name = tostring(items) })
        end
      `,
      errors: [
        { line: 3, column: 3, message: "items is React state backed by a table and is mutated in place" },
      ],
    },
    {
      name: "table.insert mutates state directly",
      code: dedent`
        local function Component(props)
          local items, setItems = React.useState({})
          table.insert(items, props.value)
          return React.createElement("Frame", { Name = tostring(items) })
        end
      `,
      errors: [
        { line: 3, column: 3 },
      ],
    },
    {
      name: "parameter mutation summaries follow table state through helper calls without flagging cloned state",
      files: {
        "Component.luau": dedent`
          local Mutator = require(script.Parent.Mutator)
          local function Component()
            local state, setState = React.useState({ changed = false })
            local alias = state
            Mutator.mutate(alias)
            local cloned = table.clone(state)
            Mutator.mutate(cloned)
            return React.createElement("Frame", { Name = tostring(state.changed) })
          end
        `,
        "Mutator.luau": dedent`
          local Mutator = {}
          function Mutator.mutate(value)
            value.changed = true
          end
          return Mutator
        `,
      },
      errors: [
        { line: 5, column: 3, message: "state is React state backed by a table and is mutated in place", file: "Component.luau" },
      ],
    },
    {
      name: "lazy initializers and props read back through the setter are table state",
      code: dedent`
        local function Component(props)
          local items, setItems = React.useState(function() return {} end)
          local selected, setSelected = React.useState(props.defaultSelected)
          local function onActivated(id)
            table.insert(items, id)
            setItems(items)
            selected[id] = not selected[id]
            setSelected(table.clone(selected))
          end
          return React.createElement("TextButton", { [React.Event.Activated] = onActivated })
        end
      `,
      errors: [
        { line: 5, column: 5, message: "items is React state backed by a table and is mutated in place" },
        { line: 7, column: 5, message: "selected is React state backed by a table and is mutated in place" },
      ],
    },
    {
      name: "a function in another module that builds a new table gives table state",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Lists = require(script.Parent.Lists)
          local function Component(props)
            local points, setPoints = React.useState(Lists.gather(props.first, props.second))
            local shape = React.useState(Lists.wrap(props.first))
            local unknown = React.useState(Lists.missing(props.first))
            local function onActivated(id)
              table.insert(points, id)
              table.insert(shape, id)
              table.insert(unknown, id)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = onActivated })
          end
          return Component
        `,
        "Lists.luau": dedent`
          local Lists = {}
          function Lists.copy(list)
            local result = {}
            for index, item in list do result[index] = item end
            return result
          end
          function Lists.append(...)
            local result = Lists.copy(...)
            return result
          end
          function Lists.wrap(list)
            local result = {}
            setmetatable(result, { __index = list })
            return result
          end
          Lists.gather = Lists.append
          return Lists
        `,
      },
      errors: [
        { line: 8, column: 5, message: "points is React state backed by a table and is mutated in place" },
      ],
    },
  ],
});
