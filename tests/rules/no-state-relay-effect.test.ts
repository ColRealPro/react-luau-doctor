import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-state-relay-effect", {
  valid: [
    {
      name: "a flag only matters when it flips",
      code: dedent`
        local function Tabs(props)
          local stuck, setStuck = React.useState(false)
          local scale, setScale = useTween({ target = 1 })
          React.useEffect(function() setScale({ target = if stuck then 0.9 else 1 }) end, { stuck })
          return React.createElement("ScrollingFrame", {
            [React.Change.CanvasPosition] = function(frame) setStuck(frame.CanvasPosition.Y > 100) end,
          })
        end
      `,
    },
    {
      name: "an effect that combines several inputs is not a relay",
      code: dedent`
        local function Card(props)
          local hovered, setHovered = React.useState(0)
          local color, setColor = useTween({ target = 0 })
          React.useEffect(function() setColor({ target = if props.selected then 1 else hovered }) end, { props.selected, hovered })
          return React.createElement("TextButton", { [React.Event.MouseEnter] = function() setHovered(0.5) end })
        end
      `,
    },
    {
      name: "a call that needs the rendered instance waits for the effect",
      code: dedent`
        local function List(props)
          local target, setTarget = React.useState(0)
          local frameRef = React.useRef(nil)
          React.useEffect(function() frameRef.current:ScrollToIndex(target) end, { target })
          return React.createElement("ScrollingFrame", { ref = frameRef, [React.Event.MouseWheelForward] = function() setTarget(props.index) end })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "listing the function the effect calls does not make it an input",
      code: dedent`
        local function Progress(props)
          local goal, setGoal = React.useState(0)
          React.useEffect(function() props.onGoal(goal) end, { goal, props.onGoal })
          return React.createElement("TextButton", { [React.Event.Activated] = function() setGoal(props.next) end })
        end
      `,
      errors: [{ line: 2, message: "goal only exists so an effect can pass it to props.onGoal()" }],
    },
    {
      name: "a target set from a task only reaches the tween through an effect",
      code: dedent`
        local function Progress(props)
          local goal, setGoal = React.useState(props.start)
          local progress, setProgress = useTween({ target = props.start })
          React.useEffect(function()
            local thread = task.delay(1, function() setGoal(props.value) end)
            return function() task.cancel(thread) end
          end, { props.value })
          React.useEffect(function() setProgress({ target = goal }) end, { goal })
          return React.createElement("Frame", { Size = progress })
        end
      `,
      errors: [
        {
          line: 2,
          column: 9,
          message: "goal only exists so an effect can pass it to setProgress()",
          help: "Call setProgress() directly where setGoal() is called and remove goal and the effect",
        },
      ],
    },
  ],
});
