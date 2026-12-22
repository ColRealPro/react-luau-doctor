import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-derived-state-effect", {
  valid: [
    {
      name: "effect updates a binding instead of derived state",
      code: dedent`
        local RunService = game:GetService("RunService")
        local function AdvancedValid(props)
          local animated, setAnimated = React.useBinding(0)
          React.useEffect(function()
            local connection = RunService.RenderStepped:Connect(function(dt) setAnimated(animated:getValue() + dt) end)
            return function() connection:Disconnect() end
          end, { animated, setAnimated })
        end
      `,
    },
    {
      name: "values from helpers that change things, read values the list leaves out, or live in other modules are not derived",
      code: dedent`
        local Util = require(script.Parent.Util)
        local cache = {}
        local function remember(item)
          cache[item.id] = item
          return item
        end
        local function Component(props)
          local stats, setStats = React.useState(nil)
          local order, setOrder = React.useState(nil)
          local kept, setKept = React.useState(nil)
          local shown, setShown = React.useState(false)
          local function snapshot()
            return #props.items
          end
          React.useEffect(function() setStats(Util.getStats(props.item)) end, { props.item })
          React.useEffect(function() setKept(remember(props.item)) end, { props.item })
          React.useEffect(function() setOrder(snapshot()) end, { props.tab })
          React.useEffect(function()
            if props.active then setShown(true) end
          end, { props.active })
          return React.createElement("TextButton", { [React.Event.Activated] = function() setShown(false) end })
        end
      `,
    },
    {
      name: "values that only exist after commit, feedback loops and records of past events are not derived",
      code: dedent`
        local function Component(props)
          local anchor = React.useRef(nil)
          local ready, setReady = React.useState(false)
          React.useEffect(function() setReady(anchor.current ~= nil and props.enabled) end, { props.enabled })

          local mounted, setMounted = React.useState(false)
          local transition = useTransition(props.open, mounted)
          React.useLayoutEffect(function() setMounted(transition.active) end, { transition.active })

          local hasOpened, setHasOpened = React.useState(false)
          React.useEffect(function() if props.open then setHasOpened(true) end end, { props.open })
          return React.createElement("Frame", { ref = anchor, Visible = ready and mounted and hasOpened })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "values computed by helpers that only calculate are derived state",
      code: dedent`
        local function scaled(value)
          local result = value * 2
          return result
        end
        local function Component(props)
          local size, setSize = React.useState(0)
          local width, setWidth = React.useState(0)
          React.useEffect(function() setSize(scaled(props.size)) end, { props.size })
          React.useEffect(function() setWidth(math.max(props.width, 0)) end, { props.width })
        end
      `,
      errors: [
        { line: 8, message: "setSize() stores a value derived from props inside an effect." },
        { line: 9, message: "setWidth() stores a value derived from props inside an effect." },
      ],
    },
    {
      name: "state copied only while a condition holds keeps its old value afterwards",
      code: dedent`
        local function useEnabled(effects, name)
          local enabled, setEnabled = React.useState(false)
          local shown, setShown = React.useState(false)
          React.useEffect(function()
            if effects then setEnabled(effects[name] ~= nil) end
          end, { effects, name })
          React.useEffect(function()
            if effects.active then setShown(true) end
          end, { effects.active })
          return enabled, shown
        end
      `,
      errors: [
        {
          line: 5,
          severity: "suggestion",
          message: "setEnabled() copies a value derived from effects, name into state only while `effects` holds, so enabled keeps its old value once that stops",
        },
        {
          line: 8,
          severity: "suggestion",
          message: "setShown(true) only runs while `effects.active` holds and nothing resets shown, so it stays that way once the condition stops holding",
        },
      ],
    },
    {
      name: "effect derives state from props",
      code: dedent`
        local function Component(props)
          local expensive, setExpensive = React.useState(0)
          React.useEffect(function() setExpensive(props.value * 2) end, { props })
        end
      `,
      errors: [
        { line: 3, column: 30, message: "setExpensive() stores a value derived from props inside an effect." },
      ],
    },
    {
      name: "code quoted in findings keeps its comments",
      code: dedent`
        local function Counter(props)
          local doubled, setDoubled = React.useState(0)
          React.useEffect(function() setDoubled(props.count --[[ raw ]] * 2) end, { props.count })
        end
      `,
      errors: [
        { line: 3, column: 30, message: "setDoubled() stores a value derived from props inside an effect.", fixPreview: {"kind":"pattern","before":"setDoubled(props.count --[[ raw ]] * 2)","after":"local doubled = props.count --[[ raw ]] * 2","note":"Remove the state pair and the setter call if the effect has no other work. Keep state when the delay is intentional."} },
      ],
    },
  ],
});
