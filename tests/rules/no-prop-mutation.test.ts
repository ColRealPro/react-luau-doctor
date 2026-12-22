import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-prop-mutation", {
  valid: [
    {
      name: "writing to what a ref from props holds, or to an object with methods",
      code: dedent`
        local function Component(props)
          React.useEffect(function()
            props.buttonRef.current.Visible = false
            props.sound.Volume = 1
            props.sound:Play()
          end, { props.sound })
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "source effects follow returned parameters, fresh reassignments, and casts",
      files: {
        "bump.luau": dedent`
          local store = require(script.Parent.store)
          local function bump()
            local current = store.getState()
            current.count += 1
            return current.count
          end
          return bump
        `,
        "Component.luau": dedent`
          local withB = require(script.Parent.withB)
          local markItem = require(script.Parent.markItem)
          local bump = require(script.Parent.bump)
          local function Component(props)
            local frameProps = withB(props, { Size = props.size })
            local items = markItem(props.items, props.value)
            return React.createElement("Frame", frameProps, items, bump())
          end
          return Component
        `,
        "markItem.luau": dedent`
          local function markItem(items, value)
            local result = {}
            for _, item in items do
              local next = item
              if item.id == value then
                next = table.clone(item)
                next.isChecked = true
              end
              table.insert(result, next)
            end
            return result
          end
          return markItem
        `,
        "store.luau": dedent`
          local state = { count = 0 }
          return { getState = function() return state end }
        `,
        "withA.luau": dedent`
          local function withA(props, base)
            base.A = props.a
            return base
          end
          return withA
        `,
        "withB.luau": dedent`
          local withA = require(script.Parent.withA)
          local function withB(props, base)
            local full = withA(props, base) :: any
            full.B = props.b
            local extra: any = nil
            extra = {}
            extra.C = props.c
            return full
          end
          return withB
        `,
      },
    },
    {
      name: "same-scope local redeclaration shadows props",
      code: dedent`
        local function Component(props)
          local props = table.clone(props)
          props.changed = true
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "module-returned mount functions and multi-argument render helpers are not components",
      files: {
        "Panel.story.luau": dedent`
          local React = require(script.Parent.React)
          local ReactRoblox = require(script.Parent.ReactRoblox)
          return function(target)
            target.Name = "Story"
            local root = ReactRoblox.createRoot(target)
            root:render(React.createElement("Frame"))
            return function()
              root:unmount()
            end
          end
        `,
        "renderRow.luau": dedent`
          local React = require(script.Parent.React)
          return function(row, theme)
            row.rendered = true
            return React.createElement("TextLabel", { Text = row.text, TextColor3 = theme.text })
          end
        `,
      },
    },
    {
      name: "properties set on Instances passed in props are not prop mutations",
      code: dedent`
        local React = require(script.Parent.React)
        local ReactRoblox = require(script.Parent.ReactRoblox)
        local function Prompt(props)
          React.useEffect(function()
            for _, child in props.billboard:GetChildren() do
              child.Visible = false
            end
            props.billboard.MaxDistance = 40
          end, { props.billboard })
          return nil
        end
        local function View(props: { gui: ScreenGui, part: BasePart? })
          local gui = props.gui
          gui.DisplayOrder = 10
          props.part.Transparency = 1
          return React.createElement("Frame")
        end
        local function Overlay(props)
          props.container.IgnoreGuiInset = true
          return ReactRoblox.createPortal(React.createElement("Frame"), props.container)
        end
        return { Prompt = Prompt, View = View, Overlay = Overlay }
      `,
    },
    {
      name: "writing a ref object passed through props is not a prop mutation",
      code: dedent`
        local function assignRef(ref, value)
          if ref == nil then
            return
          end
          if type(ref) == "function" then
            ref(value)
          else
            ref.current = value
          end
        end
        local function Component(props)
          local frameRef = props.frameRef
          return React.createElement("Frame", {
            ref = function(instance)
              props.targetRef.current = instance
              assignRef(frameRef, instance)
            end,
          })
        end
        return Component
      `,
    },
  ],
  invalid: [
    {
      name: "assignment mutates props",
      code: dedent`
        local function Component(props)
          props.title = "mutated"
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 2, column: 3, message: "This changes props, which belong to the parent" },
      ],
    },
    {
      name: "parameter mutation summaries follow props through local and imported helpers without flagging fresh copies",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local Mutator = require(script.Parent.Mutator)
          local wrappedMutate = require(script.Parent.Wrapper)
          local function localMutate(value)
            value.changed = true
          end
          local function outer(value)
            localMutate(value)
          end
          local function Component(props)
            local alias = props.data
            outer(alias)
            Mutator.mutate(props.other)
            wrappedMutate(props.third)
            table.insert(props.items, "value")
            local reassigned = props.reassigned
            reassigned = {}
            localMutate(reassigned)
            local cloned = table.clone(props.cloned)
            Mutator.mutate(cloned)
            return React.createElement("Frame")
          end
        `,
        "Mutator.luau": dedent`
          local Mutator = {}
          function Mutator.mutate(value)
            value.changed = true
          end
          return Mutator
        `,
        "Wrapper.luau": dedent`
          local mutate = require(script.Parent.FunctionMutator)
          local function wrappedMutate(value)
            mutate(value)
          end
          return wrappedMutate
        `,
        "FunctionMutator.luau": dedent`
          local function mutate(value)
            table.insert(value, "changed")
          end
          return mutate
        `,
      },
      errors: [
        { line: 12, column: 3, message: "outer changes a table that came from props", file: "Component.luau" },
        { line: 13, column: 3, message: "Mutator.mutate changes a table that came from props", file: "Component.luau" },
        { line: 14, column: 3, message: "wrappedMutate changes a table that came from props", file: "Component.luau" },
        { line: 15, column: 3, message: "table.insert changes a table that came from props", file: "Component.luau" },
      ],
    },
    {
      name: "prop mutation checks include useMemo callbacks and preserve cloned and shadowed inputs",
      code: dedent`
        local useMemo = React.useMemo
        local function Component(props)
          local items = React.useMemo(function()
            table.sort(props.items, function(a, b) return a.rarity > b.rarity end)
            props.changed = true
            local alias = props.items
            table.insert(alias, {})
            local cloned = table.clone(props.items)
            table.sort(cloned)
            return cloned
          end, { props.items })
          local other = useMemo(function()
            table.remove(props.items)
            return items
          end, { props.items })
          local shadowed = React.useMemo(function()
            local props = { items = {} }
            table.sort(props.items)
            props.changed = true
            return props
          end, {})
          local callback = React.useCallback(function() table.sort(props.items) end, { props.items })
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 5, message: "table.sort changes a table that came from props" },
        { line: 5, column: 5 },
        { line: 7, column: 5 },
        { line: 13, column: 5, message: "table.remove changes a table that came from props" },
        { line: 22, column: 49 },
      ],
    },
    {
      name: "prop mutation checks include captured props in named and deferred functions",
      code: dedent`
        local useMemo = React.useMemo
        local function Component(props)
          local sortItems = function()
            table.sort(props.items)
            props.changed = true
            local copy = table.clone(props.items)
            table.sort(copy)
            return copy
          end
          local alias = sortItems
          local items = useMemo(alias, { props.items })
          local function removeItem()
            table.remove(props.items)
            return items
          end
          React.useMemo(removeItem, { props.items })
          local reassigned
          reassigned = function()
            table.clear(props.items)
            return items
          end
          React.useMemo(reassigned, { props.items })
          local function unused()
            table.sort(props.items)
          end
          local function deferred()
            table.sort(props.items)
          end
          React.useCallback(deferred, { props.items })
          local function shadowed()
            table.sort(props.items)
          end
          do
            local shadowed = function() return {} end
            React.useMemo(shadowed, {})
          end
          local function replaced()
            table.sort(props.items)
          end
          replaced = function() return {} end
          React.useMemo(replaced, {})
          local function withParameter(shadowed)
            return React.useMemo(shadowed, {})
          end
          React.useMemo(withParameter, {})
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 5 },
        { line: 5, column: 5 },
        { line: 13, column: 5 },
        { line: 19, column: 5, message: "table.clear changes a table that came from props" },
        { line: 24, column: 5 },
        { line: 27, column: 5 },
        { line: 31, column: 5 },
        { line: 38, column: 5 },
      ],
    },
    {
      name: "prop mutation checks respect nested parameter shadowing and captured aliases",
      code: dedent`
        local React = require(script.Parent.React)
        local function Component(props)
          local items = props.items
          local function shadowed(props, items)
            props.changed = true
            table.sort(props.items)
            table.sort(items)
            local alias = props.items
            table.sort(alias)
          end
          local function captured(props)
            table.sort(items)
          end
          React.useEffect(function()
            props.changed = true
            table.sort(items)
          end, { props.items })
          return React.createElement("TextButton", { [React.Event.Activated] = function() table.sort(props.items) end })
        end
      `,
      errors: [
        { line: 12, column: 5 },
        { line: 15, column: 5 },
        { line: 16, column: 5 },
        { line: 18, column: 83 },
      ],
    },
    {
      name: "module-returned functions that return elements are components",
      code: dedent`
        local React = require(script.Parent.React)
        local defaults = { TextSize = 14 }
        return function(props)
          for key, value in defaults do
            if props[key] == nil then
              props[key] = value
            end
          end
          if not props.Text then
            return nil
          end
          return React.createElement("TextLabel", props)
        end
      `,
      errors: [{ line: 6, column: 7, message: "This changes props, which belong to the parent" }],
    },
    {
      name: "writes through local aliases of props members are prop mutations",
      code: dedent`
        type Options = { count: number }
        local function Component(props: { options: Options, style: { color: Color3 } })
          local options = props.options
          options.count += 1
          local style = props.style
          React.useEffect(function()
            style.color = Color3.new()
          end, { style })
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 3, message: "This changes props, which belong to the parent" },
        { line: 7, column: 5, message: "This changes props, which belong to the parent" },
      ],
    },
    {
      name: "values added to a registry ref passed through props get register advice",
      code: dedent`
        local function Registered(props)
          React.useEffect(function() table.insert(props.registry.current, props.value) end, {})
          return nil
        end
        return Registered
      `,
      errors: [
        { line: 2, column: 30, help: "Give the parent a callback that adds the value and returns a function to remove it. Return that function from the effect", fixPreview: {"kind":"pattern","before":"React.useEffect(function()\n\ttable.insert(props.registry.current, instance)\nend, { instance })","after":"React.useEffect(function()\n\treturn props.register(instance)\nend, { instance })","note":"props.register returns the function that removes the value"} },
      ],
    },
    {
      name: "helpers that write more than ref.current still mutate props",
      code: dedent`
        local function assign(ref, value)
          ref.current = value
          ref.count = 1
        end
        local function Component(props)
          React.useEffect(function() assign(props.frameRef, 1) end, {})
          return nil
        end
        return Component
      `,
      errors: [{ line: 6, column: 30, message: "assign changes a table that came from props" }],
    },
  ],
});
