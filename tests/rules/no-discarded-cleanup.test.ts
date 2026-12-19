import { dedent, ruleTester } from "../helpers/rule-tester";

const useWatch = dedent`
  local React = require(script.Parent.React)
  local function useWatch(callback, values)
  	React.useEffect(function()
  		if not callback then return end
  		callback(values)
  		local connection = values.Changed:Connect(function()
  			callback(values)
  		end)
  		return function() connection:Disconnect() end
  	end, { values })
  end
  return useWatch
`;

ruleTester("react-luau/no-discarded-cleanup", {
  valid: [
    {
      name: "callers that keep what the callback returns, and returns that are not cleanup",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useCleanup = require(script.Parent.useCleanup)
          local function Component(props)
          	useCleanup(function()
          		return function() print("cleaned") end
          	end)
          	React.useEffect(function()
          		task.spawn(function()
          			if props.skip then return end
          			return props.value
          		end)
          	end, { props.skip, props.value })
          	return nil
          end
          return Component
        `,
        "useCleanup.luau": dedent`
          local React = require(script.Parent.React)
          local function useCleanup(callback)
          	React.useEffect(function()
          		local cleanup = callback()
          		return cleanup
          	end, {})
          end
          return useCleanup
        `,
      },
    },
  ],
  invalid: [
    {
      name: "a spawned task that returns its connection or cleanup",
      code: dedent`
        local function useThing(signal, fetch)
          local value, setValue = React.useState(nil)
          React.useEffect(function()
            local thread = task.spawn(function()
              signal:Wait()
              return signal:Connect(setValue)
            end)
            task.defer(function()
              local request = fetch()
              return function() request:cancel() end
            end)
            return function() task.cancel(thread) end
          end, { signal, fetch })
          return value
        end
      `,
      errors: [
        { line: 6, column: 14, message: "task.spawn ignores what its callback returns, so the connection is never disconnected" },
        { line: 10, column: 7, message: "task.defer ignores what its callback returns, so the cleanup never runs" },
      ],
    },
    {
      name: "a hook that calls its callback without using what it returns",
      files: {
        "Component.luau": dedent`
          local React = require(script.Parent.React)
          local useWatch = require(script.Parent.useWatch)
          local function Component(props)
          	useWatch(function(values)
          		local thread = task.delay(1, print, values)
          		return function() task.cancel(thread) end
          	end, props.values)
          	return nil
          end
          return Component
        `,
        "useWatch.luau": useWatch,
      },
      errors: [{ line: 6, file: "Component.luau", message: "useWatch ignores what its callback returns, so the cleanup never runs" }],
    },
  ],
});
