import { dedent, ruleTester } from "../helpers/rule-tester";

ruleTester("react-luau/no-truncated-multivalue", {
  valid: [
    {
      name: "expansions at the end of a list keep every value",
      code: dedent`
        local function useValues(first, ...)
          React.useEffect(function() end, { first, unpack(first) })
          print(first, ...)
          return { first, table.unpack(first) }
        end
      `,
    },
    {
      name: "parenthesized and named expansions are left alone",
      code: dedent`
        local function useValues(first, ...)
          React.useEffect(function() end, {})
          return { (unpack(first)), n = select("#", ...), ... }
        end
      `,
    },
    {
      name: "a local function named unpack is not table.unpack",
      code: dedent`
        local function unpack(value)
          return value
        end
        local function useValues(first)
          React.useEffect(function() end, {})
          return { unpack(first), first }
        end
      `,
    },
  ],
  invalid: [
    {
      name: "unpack before another item in a dependency table",
      code: dedent`
        local function useAll(callback, bindings, deps)
          React.useEffect(callback, { unpack(bindings), unpack(deps or {}) })
        end
      `,
      errors: [
        {
          line: 2,
          column: 31,
          message: "unpack(bindings) is not the last dependency, so only its first value enters the useEffect dependency table and changes to the rest are never noticed",
        },
      ],
    },
    {
      name: "aliased table.unpack and varargs in the middle of a list",
      code: dedent`
        local unpackAll = table.unpack
        local function useValues(first, ...)
          React.useEffect(function() end, {})
          print(..., first)
          return { unpackAll(first), first }
        end
      `,
      errors: [
        { line: 4, column: 9, message: "... is not the last argument, so only its first value is passed" },
        { line: 5, column: 12, message: "unpackAll(first) is not the last item of this table, so it adds only its first value" },
      ],
    },
  ],
});
