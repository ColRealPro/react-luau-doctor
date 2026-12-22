import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-yield-in-render", {
  valid: [
    {
      name: "opaque client DoAsync stays conservative",
      code: dedent`
        local function YieldingEngineApis(props)
          local promise = props.client:DoAsync()
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "opaque cache GetAsync stays conservative",
      code: dedent`
        local function YieldingEngineApis(props)
          local custom = props.cache:GetAsync("key")
          return React.createElement("Frame")
        end
      `,
    },
    {
      name: "yields inside tasks or handlers started from helpers do not run during render",
      code: dedent`
        local function load(player)
          task.spawn(function()
            player.CharacterAdded:Wait()
          end)
        end
        local function Component(props)
          load(props.player)
          return React.createElement("TextButton", {
            [React.Event.Activated] = function()
              props.player.CharacterAdded:Wait()
            end,
          })
        end
      `,
    },
  ],
  invalid: [
    {
      name: "render waits for a promise",
      code: dedent`
        local function Component(props)
          local data = props.load():expect()
          return React.createElement("TextLabel", { Text = data })
        end
      `,
      errors: [{ line: 2, message: /yields during render/ }],
    },
    {
      name: "render waits on a yielding API",
      code: dedent`
        local function Component(props)
          task.wait()
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 2, column: 3, message: "task.wait yields during render" },
      ],
    },
    {
      name: "proven DataStore GetAsync yields",
      code: dedent`
        local DataStoreService = game:GetService("DataStoreService")
        local store = DataStoreService:GetDataStore("doctor-yield-test")
        local function YieldingEngineApis(props)
          local value = store:GetAsync("key")
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 4, column: 17, message: "store:GetAsync yields during render" },
      ],
    },
    {
      name: "proven ContentProvider PreloadAsync yields",
      code: dedent`
        local ContentProvider = game:GetService("ContentProvider")
        local function YieldingEngineApis(props)
          ContentProvider:PreloadAsync({})
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 3, column: 3, message: "ContentProvider:PreloadAsync yields during render" },
      ],
    },
    {
      name: "useMemo yields through a module-level helper",
      code: dedent`
        local TextService = game:GetService("TextService")
        local function measure(text)
          local params = Instance.new("GetTextBoundsParams")
          params.Text = text
          return TextService:GetTextBoundsAsync(params)
        end
        local function Component(props)
          local size = React.useMemo(function()
            return measure(props.text)
          end, { props.text })
          local direct = TextService:GetTextBoundsAsync(props.params)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 9, column: 12, message: "measure calls TextService:GetTextBoundsAsync inside useMemo, which yields", explanation: "useMemo callbacks run during render. In dev mode React-Luau throws an error when a render yields. In a live game nothing stops it, and because React does one thing at a time, no part of your UI can update until the wait is over\nmeasure → TextService:GetTextBoundsAsync (line 5)", fixPreview: {"kind":"pattern","before":"local size = React.useMemo(function()\n\treturn measure(props.text)\nend, { props.text })","after":"local size, setSize = React.useState(nil)\n\nReact.useEffect(function()\n\tlocal thread = task.spawn(function()\n\t\tsetSize(measure(props.text))\n\tend)\n\n\treturn function()\n\t\ttask.cancel(thread)\n\tend\nend, { props.text })","note":"size is nil until the wait is over"} },
        { line: 11, column: 18, message: "TextService:GetTextBoundsAsync yields during render" },
      ],
    },
    {
      name: "render yields on Instance children and signals from any receiver",
      code: dedent`
        local function Component(props)
          local humanoid = props.character:WaitForChild("Humanoid")
          props.player.CharacterAdded:Wait()
          wait(1)
          return React.createElement("Frame")
        end
      `,
      errors: [
        { line: 2, column: 20, message: "props.character:WaitForChild yields during render" },
        { line: 3, column: 3, message: "props.player.CharacterAdded:Wait yields during render" },
        { line: 4, column: 3, message: "wait yields during render" },
      ],
    },
  ],
});
