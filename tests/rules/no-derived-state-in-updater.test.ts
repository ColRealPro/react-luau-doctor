import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-derived-state-in-updater", {
  valid: [
    {
      name: "deriving from the previous state",
      files: {
        "Component.luau": dedent`
          local function Component()
            local items, setItems = React.useState({})
            local blocked = React.useMemo(function()
              return getBlocked(items)
            end, { items })
            local add = function(item)
              setItems(function(previous)
                if getBlocked(previous)[item] then
                  return previous
                end
                return append(previous, item)
              end)
            end
            return React.createElement("TextButton", { Text = tostring(blocked), [React.Event.Activated] = add })
          end
        `,
      },
    },
    {
      name: "effect that resets other state without reading the dependency",
      files: {
        "Component.luau": dedent`
          local function Component()
            local items, setItems = React.useState({})
            local selected, setSelected = React.useState(nil)
            React.useEffect(function()
              setSelected(nil)
            end, { items })
            local add = function(item)
              setItems(function(previous)
                if selected == item then
                  return previous
                end
                return append(previous, item)
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = add })
          end
        `,
      },
    },
    {
      name: "value derived from different state",
      files: {
        "Component.luau": dedent`
          local function Component(props)
            local items, setItems = React.useState({})
            local limit, setLimit = React.useState(0)
            local maxLimit = React.useMemo(function()
              return limit * 2
            end, { limit })
            local add = function(item)
              setItems(function(previous)
                if #previous >= maxLimit then
                  return previous
                end
                return append(previous, item)
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = add })
          end
        `,
      },
    },
    {
      name: "comparing the latest state with the rendered state",
      files: {
        "Component.luau": dedent`
          local function Component()
            local current, setCurrent = React.useState(nil)
            local rendered = current
            local clear = function()
              setCurrent(function(latest)
                if latest == rendered or latest == current then
                  return nil
                end
                return latest
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = clear })
          end
        `,
      },
    },
    {
      name: "updater parameter shadows the state value",
      files: {
        "Component.luau": dedent`
          local function Component()
            local items, setItems = React.useState({})
            local add = function(item)
              setItems(function(items)
                return append(items, item)
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = add })
          end
        `,
      },
    },
  ],
  invalid: [
    {
      name: "state synced from the updated state by an effect",
      files: {
        "Component.luau": dedent`
          local function Component(props)
            local items, setItems = React.useState({})
            local blocked, setBlocked = React.useState({})
            React.useEffect(function()
              if not items then
                return
              end
              local next = getBlocked(items, props.rules)
              setBlocked(next or {})
            end, { items })
            local add = function(item)
              setItems(function(previous)
                if blocked[item] then
                  return previous
                end
                return append(previous, item)
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = add })
          end
        `,
      },
      errors: [
        { line: 13, column: 10, message: "blocked can be out of date here because it is only recomputed from items after a render", help: "Compute it from previous inside the updater: getBlocked(previous, props.rules) or {}", fixPreview: { kind: "review", before: "blocked[item]", after: "(getBlocked(previous, props.rules) or {})[item]", note: "The code that computes blocked also does other work, such as returning early, so check this still covers those cases" } },
      ],
    },
    {
      name: "memoized value derived from the updated state",
      files: {
        "Component.luau": dedent`
          local function Component()
            local items, setItems = React.useState({})
            local count = React.useMemo(function()
              local size = #items
              return size
            end, { items })
            local update = setItems
            local add = function(item)
              update(function(previous)
                if count >= 3 then
                  return previous
                end
                return append(previous, item)
              end)
            end
            return React.createElement("TextButton", { [React.Event.Activated] = add })
          end
        `,
      },
      errors: [
        { line: 10, column: 10, message: "count can be out of date here because it is only recomputed from items after a render", help: "Compute it from previous inside the updater: #previous", fixPreview: { kind: "exact", before: "count >= 3", after: "#previous >= 3" } },
      ],
    },
  ],
});
