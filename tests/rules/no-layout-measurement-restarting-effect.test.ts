import { dedent, ruleTester } from "../helpers/rule-tester";

const measureHook = dedent`
  local function useMeasure(ref, property, binding)
    local value, setValue
    if binding then
      value, setValue = React.useBinding(nil)
    else
      value, setValue = React.useState(nil)
    end
    React.useLayoutEffect(function()
      local connection = ref.current:GetPropertyChangedSignal(property):Connect(function()
        setValue(ref.current[property])
      end)
      return function() connection:Disconnect() end
    end, { ref, property })
    return value
  end
  return useMeasure
`;

ruleTester("react-luau/no-layout-measurement-restarting-effect", {
  valid: [
    {
      name: "a tween to the measured size",
      code: dedent`
        local TweenService = game:GetService("TweenService")
        local function Component()
          local ref = React.useRef(nil)
          local height, setHeight = React.useState(0)
          React.useEffect(function()
            local size = UDim2.fromOffset(100, height)
            local tween = TweenService:Create(ref.current, TweenInfo.new(1), { Size = size })
            tween:Play()
            return function() tween:Cancel() end
          end, { height })
          return React.createElement("Frame", { ref = ref }, {
            Content = React.createElement("Frame", { [React.Change.AbsoluteSize] = function(rbx) setHeight(rbx.AbsoluteSize.Y) end }),
          })
        end
      `,
    },
    {
      name: "a one-off recompute can restart on resize",
      code: dedent`
        local function Grid(props)
          local size, setSize = React.useState(Vector2.zero)
          React.useEffect(function()
            local thread = task.defer(function() props.onLayout(size) end)
            return function() task.cancel(thread) end
          end, { size })
          return React.createElement("Frame", {
            [React.Change.AbsoluteSize] = function(frame) setSize(frame.AbsoluteSize) end,
          })
        end
      `,
    },
    {
      name: "a flag from a measurement only changes at its threshold",
      code: dedent`
        local function Label(props)
          local overflowing, setOverflowing = React.useState(false)
          React.useEffect(function()
            local tween = TweenService:Create(props.label, TweenInfo.new(1), { Position = UDim2.new() })
            tween:Play()
            return function() tween:Cancel() end
          end, { overflowing })
          return React.createElement("TextLabel", {
            [React.Change.TextBounds] = function(label) setOverflowing(label.TextBounds.X > 100) end,
          })
        end
      `,
    },
    {
      name: "a hook in binding mode does not rerender",
      files: {
        "Marquee.luau": dedent`
          local useMeasure = require(script.Parent.useMeasure)
          local function Marquee(props)
            local textRef = React.useRef(nil)
            local bounds = useMeasure(textRef, "TextBounds", true)
            React.useEffect(function()
              local thread = task.spawn(function()
                while true do task.wait(1) end
              end)
              return function() task.cancel(thread) end
            end, { bounds })
            return React.createElement("TextLabel", { ref = textRef })
          end
        `,
        "useMeasure.luau": measureHook,
      },
    },
  ],
  invalid: [
    {
      name: "a scrolling loop restarts whenever the measured text changes",
      files: {
        "Marquee.luau": dedent`
          local useMeasure = require(script.Parent.useMeasure)
          local function Marquee(props)
            local textRef = React.useRef(nil)
            local bounds = useMeasure(textRef, "TextBounds") or Vector2.zero
            local distance = bounds.X - 10
            React.useEffect(function()
              local running = true
              local thread = task.spawn(function()
                while running do
                  props.setOffset(task.wait() * distance)
                end
              end)
              return function()
                running = false
                task.cancel(thread)
              end
            end, { distance })
            return React.createElement("TextLabel", { ref = textRef })
          end
        `,
        "useMeasure.luau": measureHook,
      },
      errors: [
        {
          line: 17,
          column: 10,
          message: "This effect restarts its task whenever distance changes",
        },
      ],
    },
    {
      name: "a tween restarts whenever a Change handler stores the size",
      code: dedent`
        local function Pulse(props)
          local size, setSize = React.useState(Vector2.zero)
          React.useEffect(function()
            local tween = TweenService:Create(props.value, TweenInfo.new(size.X / 100), { Value = 1 })
            tween:Play()
            return function() tween:Cancel() end
          end, { size })
          return React.createElement("Frame", {
            [React.Change.AbsoluteSize] = function(frame) setSize(frame.AbsoluteSize) end,
          })
        end
      `,
      errors: [{ line: 7, column: 10, message: "This effect restarts its tween whenever size changes" }],
    },
  ],
});
