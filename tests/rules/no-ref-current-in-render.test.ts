import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-ref-current-in-render", {
  valid: [
    {
      name: "refs filled together behind the check of one of them",
      code: dedent`
        local function useOffset()
          local bindingRef = React.useRef(nil)
          local setterRef = React.useRef(nil)
          if bindingRef.current == nil then
            local binding, setter = React.createBinding(0)
            bindingRef.current = binding
            setterRef.current = setter
          end
          return bindingRef.current, setterRef.current
        end
      `,
    },
    {
      name: "guarded lazy ref initialization is allowed",
      code: dedent`
        local function AdvancedValid(props)
          local frameRef = React.useRef(nil)
          if frameRef.current == nil then
            frameRef.current = {}
          end
          return React.createElement("Frame", { ref = frameRef })
        end
      `,
    },
    {
      name: "same-scope local redeclaration shadows ref",
      code: dedent`
        local function Component(props)
          local ref = React.useRef(nil)
          local ref = { current = nil }
          ref.current = 123
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "top-level latest-value mirrors are allowed, also in hooks reached through call sites",
      files: {
        "Component.luau": dedent`
          local useLatest = require(script.Parent.useLatest)
          local function Component(props)
            local latest = useLatest(props.value)
            local onDone = React.useRef(props.onDone)
            onDone.current = props.onDone
            React.useEffect(function() onDone.current() end, {})
            return React.createElement("Frame", { Name = tostring(latest) })
          end
        `,
        "useLatest.luau": dedent`
          local function useLatest(value)
            local ref = React.useRef(value)
            ref.current = value
            return ref
          end
          return useLatest
        `,
      },
    },
    {
      name: "mirrors of computed values, functions and tables, and of one field, are allowed",
      code: dedent`
        local function Component(props)
          local active = React.useRef(false)
          local handlers = React.useRef({ step = props.step })
          local notify = React.useRef(nil)
          local tracker = React.useRef(nil)
          active.current = (props.state == "active")
          handlers.current = { step = props.step }
          notify.current = function() props.onDone() end
          if tracker.current == nil then
            tracker.current = { onChange = props.onChange }
          end
          tracker.current.onChange = props.onChange
          React.useEffect(function() print(active.current, handlers.current, notify.current, tracker.current) end, {})
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "a lazy initialization guard can check other values too",
      code: dedent`
        local function Component(props)
          local cache = React.useRef(nil)
          if props.enabled and cache.current == nil then
            cache.current = {}
          end
          return React.createElement("Frame", { ref = cache })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "counters and table calls that change the ref on every render",
      code: dedent`
        local function Component(props)
          local renders = React.useRef(0)
          local history = React.useRef({})
          renders.current = renders.current + 1
          table.insert(history.current, props.value)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, message: "renders.current is changed during component render" },
        { line: 5, message: "history.current is changed during component render" },
      ],
    },
    {
      name: "matching factory initializer is a render-time ref mirror",
      code: dedent`
        local function buildCache() return { created = true } end
        local function Component(props)
          local cacheRef = React.useRef(buildCache())
          cacheRef.current = buildCache()
          React.useEffect(function() print(cacheRef.current) end, { cacheRef.current })
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 3, message: "cacheRef.current is written and read during render", severity: "suggestion" },
      ],
    },
    {
      name: "render-computed refs used only by later callbacks are suggestions, while render-read ref writes remain warnings",
      code: dedent`
        local function RefMirrorPatterns(props)
          local mirrored = React.useRef(nil)
          local imperative = React.useRef(nil)
          for _, item in props.items do
            if item.selected then
              mirrored.current = item.id
            end
          end
          if imperative.current then
            imperative.current = props.value
          end
          React.useEffect(function() print(mirrored.current) end, {})
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 6, column: 7, message: "mirrored.current is set to the latest value during render", severity: "suggestion" },
        { line: 10, column: 5, message: "imperative.current is changed during component render", severity: "warning" },
      ],
    },
    {
      name: "no-ref-current-in-render allows nested branches inside a nil-guarded lazy initialization",
      code: dedent`
        local function Component(props)
          local id = React.useRef(nil)
          if id.current == nil then
            if props.id then
              id.current = props.id
            else
              id.current = props.nextId()
            end
          else
            id.current = props.id
          end
          return React.createElement("TextLabel", { Text = id.current })
        end
      `,
      errors: [
        { line: 10, column: 5, message: "id.current is changed during component render" },
      ],
    },
    {
      name: "a top-level mirror that render reads back stays a suggestion",
      code: dedent`
        local function Component(props)
          local latest = React.useRef(nil)
          latest.current = props.value
          return React.createElement("TextLabel", { Text = latest.current })
        end
      `,
      errors: [
        { line: 3, column: 3, message: "latest.current is written and read during render", severity: "suggestion" },
      ],
    },
  ],
});
