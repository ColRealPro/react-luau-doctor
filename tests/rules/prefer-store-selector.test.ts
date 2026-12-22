import { dedent, ruleTester } from "../helpers/rule-tester";

const storeHook = dedent`
  local function useStore(asState)
    local value, setValue
    if asState then
      value, setValue = React.useState({})
    else
      value, setValue = React.useBinding({})
    end
    React.useEffect(function()
      local connection = Store.Changed:Connect(function() setValue(table.clone(Store.State)) end)
      return function() connection:Disconnect() end
    end, {})
    return value
  end
  return useStore
`;

const selectorHook = dedent`
  local function useStoreSelector(selector)
    local value, setValue = React.useState(selector(Store.State))
    React.useEffect(function()
      local connection = Store.Changed:Connect(function() setValue(selector(Store.State)) end)
      return function() connection:Disconnect() end
    end, {})
    return value
  end
  return useStoreSelector
`;

ruleTester("react-luau/prefer-store-selector", {
  valid: [
    {
      name: "a helper named clone that returns the same table",
      files: {
        "Screen.luau": dedent`
          local useStore = require(script.Parent.useStore)
          local function Screen()
            local state = useStore()
            return React.createElement(Details, { shown = state.Shown })
          end
        `,
        "useStore.luau": dedent`
          local function clone(source) return source.Current end
          local function useStore()
            local value, setValue = React.useState({})
            React.useEffect(function()
              local connection = Store.Changed:Connect(function() setValue(clone(Store)) end)
              return function() connection:Disconnect() end
            end, {})
            return value
          end
          return useStore
        `,
      },
    },
    {
      name: "a component that passes the whole store along needs all of it",
      files: {
        "Screen.luau": dedent`
          local useStore = require(script.Parent.useStore)
          local function Screen(props)
            local state = useStore(true)
            return React.createElement(Details, { state = state, shown = state.Shown })
          end
        `,
        "useStore.luau": storeHook,
      },
    },
    {
      name: "reading many fields depends on most of the store",
      files: {
        "Screen.luau": dedent`
          local useStore = require(script.Parent.useStore)
          local function Screen(props)
            local state = useStore(true)
            return React.createElement(Details, { a = state.A, b = state.B, c = state.C, d = state.D })
          end
        `,
        "useStore.luau": storeHook,
      },
    },
  ],
  invalid: [
    {
      name: "a component that reads two fields subscribes to the whole store",
      files: {
        "Screen.luau": dedent`
          local useStore = require(script.Parent.useStore)
          local function Screen(props)
            local state = useStore(true)
            if not state then return nil end
            return React.createElement(Details, { shown = state.Shown, name = state and state.Name })
          end
        `,
        "useStore.luau": storeHook,
        "useStoreSelector.luau": selectorHook,
      },
      errors: [
        {
          line: 3,
          column: 9,
          message: "This component only reads state.Shown and state.Name but rerenders on every useStore() store change",
          help: "Read each field through a selector, for example with useStoreSelector, so it only updates when the selected value changes",
        },
      ],
    },
    {
      name: "a hook that stores what its callback returns takes a selector, whatever it is called",
      files: {
        "Screen.luau": dedent`
          local useStoreField = require(script.Parent.useStoreField)
          local function Screen(props)
            local state = useStoreField(function(value) return value end)
            return React.createElement(Details, { shown = state.Shown })
          end
        `,
        "useStoreField.luau": selectorHook.replaceAll("useStoreSelector", "useStoreField"),
      },
      errors: [{ line: 3, column: 39, message: "This selector returns the whole state, so useStoreField() updates on every store change" }],
    },
    {
      name: "a hook that stores a deep copy made by a helper in another module",
      files: {
        "Screen.luau": dedent`
          local useStore = require(script.Parent.useStore)
          local function Screen()
            local state = useStore()
            return React.createElement(Details, { shown = state.Shown })
          end
        `,
        "useStore.luau": dedent`
          local duplicate = require(script.Parent.duplicate)
          local function useStore()
            local value, setValue = React.useState({})
            React.useEffect(function()
              return Store.subscribe(function() setValue(duplicate(Store.State)) end)
            end, {})
            return value
          end
          return useStore
        `,
        "duplicate.luau": dedent`
          local function duplicate(source)
            local new = {}
            for key, value in source do
              new[key] = if type(value) == "table" then duplicate(value) else value
            end
            return new
          end
          return duplicate
        `,
      },
      errors: [{ file: "Screen.luau", line: 3, message: "This component only reads state.Shown but rerenders on every useStore() store change" }],
    },
  ],
});
