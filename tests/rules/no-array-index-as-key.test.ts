import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-array-index-as-key", {
  valid: [
    {
      name: "list that never changes order keeps each item at its position",
      code: dedent`
        local function Component(props)
          local children = {}
          for i, item in ipairs(props.items) do
            children[i] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "counted slot loop uses the slot as identity",
      code: dedent`
        local function Component(props)
          local children = {}
          for i = 1, MAX_SLOTS do
            children[i] = React.createElement(Slot, { item = props.items[i] })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "sorted list keyed by item identity",
      code: dedent`
        local function Component(props)
          local sorted = table.clone(props.items)
          table.sort(sorted, function(a, b) return a.score > b.score end)
          local children = {}
          for i, item in sorted do
            children[item.id] = React.createElement(Row, { LayoutOrder = i })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "sorted rows that only render their props cannot carry state to another item",
      code: dedent`
        local function Component(props)
          local sorted = table.clone(props.scores)
          table.sort(sorted, function(a, b) return a.value > b.value end)
          local children = {}
          for i, score in sorted do
            children[i] = React.createElement("TextLabel", { Text = score.name }, {
              Padding = React.createElement("UIPadding"),
            })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "constants sorted the same way on every render keep their order",
      code: dedent`
        local ITEMS = { "b", "a" }
        local function Component()
          local sorted = table.clone(ITEMS)
          table.sort(sorted)
          local children = {}
          for i, item in sorted do
            children[i] = React.createElement(Row, { Text = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "module helper given constants returns the same order on every render",
      code: dedent`
        local function sortedByOrder(list)
          local copy = table.clone(list)
          table.sort(copy, function(a, b) return a.order < b.order end)
          return copy
        end
        local function Component()
          local children = {}
          for i, def in sortedByOrder(DEFINITIONS) do
            children[i] = React.createElement(Row, { def = def })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "local component without per-instance hooks only renders its props",
      code: dedent`
        local function Row(props)
          local theme = React.useContext(ThemeContext)
          return React.createElement("TextLabel", { Text = props.text, TextColor3 = theme.text })
        end
        local function Component(props)
          local sorted = table.clone(props.items)
          table.sort(sorted, function(a, b) return a.score > b.score end)
          local children = {}
          for i, item in sorted do
            children[i] = React.createElement(Row, { text = item.name })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "skipping items keeps the source positions of the rest",
      code: dedent`
        local function Component(props)
          local children = {}
          for i, item in props.items do
            if item.hidden then continue end
            children[i] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "padding empty slots after the list does not move items",
      code: dedent`
        local function Component(props)
          local children = {}
          for _, item in props.items do
            table.insert(children, React.createElement(Row, { item = item }))
          end
          for i = 1, 4 do
            if not children[i] then
              table.insert(children, React.createElement(Row, {}))
            end
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "state that only grows at the end keeps earlier positions",
      code: dedent`
        local function Component()
          local messages, setMessages = React.useState({})
          local function add(message)
            setMessages(function(old)
              local new = table.clone(old)
              table.insert(new, message)
              if #new > 50 then table.remove(new) end
              return new
            end)
          end
          local children = {}
          for i, message in messages do
            children[i] = React.createElement(Message, { message = message })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "filtered dictionaries keep their keys",
      code: dedent`
        local function Component(props)
          local children = {}
          for id, item in Sift.Dictionary.filter(props.items, isVisible) do
            children[id] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "string-keyed lists are not positions",
      code: dedent`
        local function Component(props)
          local items: { [string]: Item } = TableUtil.Filter(props.items, isVisible)
          local children = {}
          for key, item in items do
            children[key] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "helpers named after an unchanged order do not reorder",
      code: dedent`
        local function Component(props)
          local children = {}
          for i, item in ipairs(unsorted(props.items)) do
            children[i] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
    {
      name: "an explicit key prop overrides the position in the children table",
      code: dedent`
        local function Component(props)
          local sorted = table.clone(props.items)
          table.sort(sorted, function(a, b) return a.order < b.order end)
          local children = {}
          for i, item in sorted do
            if item.hidden then continue end
            children[i] = React.createElement(Card, { key = item.id, item = item })
            table.insert(children, React.createElement(Row, { key = item.id, item = item }))
          end
          return React.createElement("Frame", nil, children)
        end
      `,
    },
  ],
  invalid: [
    {
      name: "filtered and sorted list keyed by loop index",
      code: dedent`
        local function Component(props)
          local visible = {}
          for _, item in props.items do
            if not string.find(item.name, props.search) then continue end
            table.insert(visible, item)
          end
          table.sort(visible, function(a, b) return a.rarity > b.rarity end)
          local children = {}
          for i, item in visible do
            children[i] = React.createElement(Card, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [
        {
          line: 10,
          column: 14,
          severity: "warning",
          message: "Loop index i is the child key in a list that gets filtered and sorted",
        },
      ],
    },
    {
      name: "sorted list returned from useMemo",
      code: dedent`
        local createElement = React.createElement
        local function Component(props)
          local sorted = React.useMemo(function()
            local items = table.clone(props.items)
            table.sort(items, function(a, b) return a.rarity > b.rarity end)
            return items
          end, { props.items })
          local children = {}
          for i = 1, #sorted do
            children[i] = createElement(ShopItem, { item = sorted[i] })
          end
          return createElement(React.Fragment, nil, children)
        end
      `,
      errors: [{ line: 10, column: 14, message: "Loop index i is the child key in a list that gets sorted" }],
    },
    {
      name: "explicit key prop from a reordered library helper",
      code: dedent`
        local function Component(props)
          local children = {}
          for i, item in ipairs(Sift.Array.filter(props.items, isVisible)) do
            children[item.id] = React.createElement(Row, { key = i })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [{ line: 4, column: 58, message: "Loop index i is the child key in a list that gets filtered" }],
    },
    {
      name: "state list shifted by inserts at the front",
      code: dedent`
        local function Feed()
          local entries, setEntries = React.useState({})
          React.useEffect(function()
            local connection = onEntry:Connect(function(entry)
              setEntries(function(old)
                local new = table.clone(old)
                table.insert(new, 1, entry)
                table.remove(new, 5)
                return new
              end)
            end)
            return function() connection:Disconnect() end
          end, {})
          local children = {}
          for i, entry in entries do
            children[i] = React.createElement(FeedEntry, { entry = entry })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [{ line: 16, column: 14, message: "Loop index i is the child key in a list that gets shifted by inserts and removals" }],
    },
    {
      name: "elements appended for only some items",
      code: dedent`
        local function Component(props)
          local children = {}
          for _, item in props.items do
            if item.visible then
              table.insert(children, React.createElement(Row, { item = item }))
            end
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [{ line: 5, column: 30, message: "Children are keyed by insertion order in a list that gets filtered" }],
    },
    {
      name: "elements appended in the order of a sorted helper result",
      code: dedent`
        local function sortedByScore(items)
          local copy = table.clone(items)
          table.sort(copy, function(a, b) return a.score > b.score end)
          return copy
        end
        local function Component(props)
          local children = {}
          for _, item in sortedByScore(props.items) do
            children[#children + 1] = React.createElement(Row, { item = item })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [{ line: 9, column: 31, message: "Children are keyed by insertion order in a list that gets sorted" }],
    },
    {
      name: "host element that keeps its own text",
      code: dedent`
        local function Component(props)
          local sorted = table.clone(props.fields)
          table.sort(sorted, function(a, b) return a.order < b.order end)
          local children = {}
          for i, field in sorted do
            children[i] = React.createElement("TextBox", { PlaceholderText = field.label })
          end
          return React.createElement("Frame", nil, children)
        end
      `,
      errors: [{ line: 6, column: 14 }],
    },
  ],
});
