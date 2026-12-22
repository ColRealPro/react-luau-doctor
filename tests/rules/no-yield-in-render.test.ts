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
      errors: [{ line: 2, message: /can yield during component render/ }],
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
        { line: 2, column: 3, message: "task.wait can yield during component render" },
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
        { line: 4, column: 17, message: "store:GetAsync can yield during component render" },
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
        { line: 3, column: 3, message: "ContentProvider:PreloadAsync can yield during component render" },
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
        { line: 9, column: 12, message: "measure runs inside a useMemo callback, which runs during render, and calls TextService:GetTextBoundsAsync, which can yield", explanation: "measure calls TextService:GetTextBoundsAsync at line 5. React renders everything on one thread, so your whole UI stops updating until this is done waiting", fixPreview: {"kind":"pattern","before":"local size = React.useMemo(function()\n\treturn measure(props.text)\nend, { props.text })","after":"local size, setSize = React.useState(nil)\n\nReact.useEffect(function()\n\tlocal thread = task.spawn(function()\n\t\tsetSize(measure(props.text))\n\tend)\n\n\treturn function()\n\t\ttask.cancel(thread)\n\tend\nend, { props.text })","note":"size is nil until the wait is over, so render a placeholder until then"} },
        { line: 11, column: 18, message: "TextService:GetTextBoundsAsync can yield during component render" },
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
        { line: 2, column: 20, message: "props.character:WaitForChild can yield during component render" },
        { line: 3, column: 3, message: "props.player.CharacterAdded:Wait can yield during component render" },
        { line: 4, column: 3, message: "wait can yield during component render" },
      ],
    },
  ],
});
