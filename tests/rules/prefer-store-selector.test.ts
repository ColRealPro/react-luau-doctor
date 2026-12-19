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
      name: "a selector that returns its argument selects the whole store",
      files: {
        "Screen.luau": dedent`
          local useStoreSelector = require(script.Parent.useStoreSelector)
          local function Screen(props)
            local state = useStoreSelector(function(value) return value end)
            return React.createElement(Details, { shown = state.Shown })
          end
        `,
        "useStoreSelector.luau": selectorHook,
      },
      errors: [{ line: 3, column: 42, message: "This selector returns the whole state, so useStoreSelector() updates on every store change" }],
    },
  ],
});
