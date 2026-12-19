import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-ref-object-in-deps", {
  valid: [
    {
      name: "refs read later, read by useCallback, or listed by their current value are left alone",
      code: dedent`
        local function Component(props)
          local ref = React.useRef(nil)
          local play = React.useCallback(function() ref.current:Play() end, { ref })
          React.useEffect(function()
            local connection = props.signal:Connect(function() print(ref.current) end)
            return function() connection:Disconnect() end
          end, { ref, props.signal })
          React.useEffect(function() print(ref.current) end, { ref.current })
          return React.createElement("Frame", { ref = ref })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "effects and memos that read a listed ref's current value right away",
      code: dedent`
        local function Component(props)
          local frameRef = React.useRef(nil)
          React.useEffect(function()
            if frameRef.current then frameRef.current.Visible = props.visible end
          end, { frameRef, props.visible })
          React.useLayoutEffect(function()
            print(frameRef.current)
          end, { frameRef })
          local size = React.useMemo(function()
            return frameRef.current and frameRef.current.AbsoluteSize
          end, { frameRef })
          return React.createElement("Frame", { ref = frameRef })
        end
      `,
      errors: [
        {
          line: 5,
          severity: "suggestion",
          message: "frameRef is a ref object, which never changes, so this useEffect does not run again when frameRef.current changes and keeps what it read the first time",
          explanation: undefined,
        },
        { line: 8, explanation: "The list only has refs, so useLayoutEffect runs once as if the list were empty" },
        { line: 11, message: /^frameRef is a ref object, which never changes, so this memo keeps what frameRef\.current held during its first render/ },
      ],
    },
  ],
});
