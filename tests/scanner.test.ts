import { expect, test, onTestFinished } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanPath } from "../src/scanner";
import { renderTextReport } from "../src/reporter";
import { dedent, lint } from "./helpers/rule-tester";

test("syntax verification survives diagnostic suppression and cached reports without changing configured findings", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-syntax-verification-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, "Component.luau");
  fs.writeFileSync(filename, dedent`
    local React = require(script.Parent.React)
    return React.createElement("Frame", {
  `);
  const config = { rules: { "react-luau/parse-error": "off" as const } };
  const first = await scanPath(root, { config, parallel: false });
  expect(first.unverifiedFiles).toEqual(["Component.luau"]);
  expect(first.diagnostics.filter(entry => entry.rule === "react-luau/parse-error")).toEqual([]);
  const cached = await scanPath(root, { config, parallel: false });
  expect(cached.unverifiedFiles).toEqual(first.unverifiedFiles);
  fs.writeFileSync(filename, dedent`
    local React = require(script.Parent.React)
    return React.createElement("Frame")
  `);
  const fixed = await scanPath(root, { config, parallel: false });
  expect(fixed.unverifiedFiles).toBe(undefined);
  expect(fixed.diagnostics.length).toBe(0);
});

test("comments and Luau's parse error limit don't change analysis of surrounding code", async () => {
  const report = await lint({
    "Broken.luau": dedent`
      local React = require(script.Parent.React)
      !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!

    `,
    "List.luau": dedent`
      local React = require(script.Parent.React)
      type Items = --[[ by id ]] { -- keyed by id
        [string]: number
      }
      local function List(props: { items: Items })
        local children = {}
        for id, value in pairs(props.items) do
          children[id] = React.createElement("Frame")
        end
        return React.createElement("Frame", nil, children)
      end
      return List
    `,
    "Parent.luau": dedent`
      local React = require(script.Parent.React)
      local Child = React.memo(function() return React.createElement("Frame") end)
      local function Parent(props)
        return React.createElement(Child, { value = props.enabled --[[a]] and { key --[[b]] = 1 } })
      end
      return Parent
    `
  }, {});
  expect(report.diagnostics.filter(d => d.file !== "Broken.luau").map(d => ({ rule: d.rule, file: d.file, line: d.location.line, column: d.location.column, message: d.message, severity: d.severity }))).toEqual([
    {
      rule: "react-luau/rerender-unstable-memo-props",
      file: "Parent.luau",
      line: 4,
      column: 39,
      message: "value is new on every render, so React.memo cannot skip Child",
      severity: "warning"
    }
  ]);
});

test("specific Binding warning supersedes generic high-frequency state warning", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local RunService = game:GetService("RunService")

      local function Component()
        local position, setPosition = React.useState(Vector2.zero)
        React.useEffect(function()
          local connection = RunService.RenderStepped:Connect(function()
            setPosition(getPosition())
          end)
          return function()
            connection:Disconnect()
          end
        end, {})

        return React.createElement("Frame", {
          Position = UDim2.fromOffset(position.X, position.Y),
        })
      end

      return Component
    `
  }, {});
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/prefer-binding-over-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "position only sets properties, so it can be a binding",
      severity: "warning"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule))).toHaveLength(1);
});

test("high-frequency state warning remains when React reconciliation is required", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local RunService = game:GetService("RunService")

      local function Component()
        local position, setPosition = React.useState(Vector2.zero)
        React.useEffect(function()
          local connection = RunService.RenderStepped:Connect(function()
            setPosition(getPosition())
          end)
          return function()
            connection:Disconnect()
          end
        end, {})

        if position.X > 0 then
          return React.createElement("Frame")
        end
        return nil
      end

      return Component
    `
  }, {});
  expect(report.diagnostics.filter(d => ["react-luau/rerender-high-frequency-state", "react-luau/prefer-binding-over-state"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/rerender-high-frequency-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "setPosition() runs every frame",
      severity: "warning"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/rerender-high-frequency-state", "react-luau/prefer-binding-over-state"].includes(d.rule))).toHaveLength(1);
});

test("mixed high-frequency state keeps generic warning and Binding candidate", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local RunService = game:GetService("RunService")

      local function Component()
        local position, setPosition = React.useState(Vector2.zero)
        React.useEffect(function()
          local connection = RunService.RenderStepped:Connect(function()
            setPosition(getPosition())
          end)
          return function()
            connection:Disconnect()
          end
        end, {})

        local children = {}
        if position.X > 0 then
          children.Marker = React.createElement("Frame")
        end

        return React.createElement("Frame", {
          Position = UDim2.fromOffset(position.X, position.Y),
        }, children)
      end

      return Component
    `
  }, {
    config: {
      rules: {
        "react-luau/prefer-binding-over-state-candidate": "suggestion"
      }
    }
  });
  expect(report.diagnostics.filter(d => ["react-luau/rerender-high-frequency-state", "react-luau/prefer-binding-over-state", "react-luau/prefer-binding-over-state-candidate"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/rerender-high-frequency-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "setPosition() runs every frame",
      severity: "warning"
    },
    {
      rule: "react-luau/prefer-binding-over-state-candidate",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "Some uses of position only set properties and can use a binding",
      severity: "suggestion"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/rerender-high-frequency-state", "react-luau/prefer-binding-over-state", "react-luau/prefer-binding-over-state-candidate"].includes(d.rule))).toHaveLength(2);
});

test("a lower-severity Binding diagnostic does not hide a stronger high-frequency warning", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local RunService = game:GetService("RunService")

      local function Component()
        local position, setPosition = React.useState(Vector2.zero)
        React.useEffect(function()
          local connection = RunService.RenderStepped:Connect(function()
            setPosition(getPosition())
          end)
          return function()
            connection:Disconnect()
          end
        end, {})

        return React.createElement("Frame", {
          Position = UDim2.fromOffset(position.X, position.Y),
        })
      end

      return Component
    `
  }, {
    config: {
      rules: {
        "react-luau/prefer-binding-over-state": "suggestion"
      }
    }
  });
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/rerender-high-frequency-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "setPosition() runs every frame",
      severity: "warning"
    },
    {
      rule: "react-luau/prefer-binding-over-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "position only sets properties, so it can be a binding",
      severity: "suggestion"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule))).toHaveLength(2);
});

test("disabling the specific Binding rule preserves the high-frequency warning", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local RunService = game:GetService("RunService")

      local function Component()
        local position, setPosition = React.useState(Vector2.zero)
        React.useEffect(function()
          local connection = RunService.RenderStepped:Connect(function()
            setPosition(getPosition())
          end)
          return function()
            connection:Disconnect()
          end
        end, {})

        return React.createElement("Frame", {
          Position = UDim2.fromOffset(position.X, position.Y),
        })
      end

      return Component
    `
  }, {
    config: {
      rules: {
        "react-luau/prefer-binding-over-state": "off"
      }
    }
  });
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/rerender-high-frequency-state",
      file: "Component.luau",
      line: 5,
      column: 33,
      message: "setPosition() runs every frame",
      severity: "warning"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/prefer-binding-over-state", "react-luau/rerender-high-frequency-state"].includes(d.rule))).toHaveLength(1);
});

test("configuration can disable rules and override severities", async () => {
  const report = await lint(dedent`
    local React = require(script.Parent.React)
    local function Component(props)
      props.value = 1
      React.useEffect(function() print(props.value) end, { unpack(props.dependencies) })
      return React.createElement("Frame")
    end
    return Component
  `, { config: { rules: {
    "react-luau/no-prop-mutation": "off",
    "react-luau/exhaustive-deps": "error",
  } } });
  expect(report.diagnostics.filter(d => d.rule === "react-luau/no-prop-mutation")).toEqual([]);
  expect(report.diagnostics.filter(d => d.rule === "react-luau/exhaustive-deps")).toMatchObject([
    { severity: "error" },
  ]);
  expect(report.diagnostics.filter(d => d.rule === "react-luau/exhaustive-deps")).toHaveLength(1);
});

test("accepts modern Luau const, export-by-value, attributes, type functions, explicit type arguments, and integer literals", async () => {
  const report = await lint(dedent`
    local React = require(script.Parent.React)
    type function IdentityType(value)
      return value
    end
    declare extern type NativeHandle with
      read Id: number
    end
    @[deprecated { reason = "legacy helper" }]
    local function identity<T>(value: T): T
      return value
    end
    export const Component = @native function(props)
      const integers = { 123i, 1_000i, 0xABABi, 0b1000_1000i }
      const value: number = React.useMemo(function() return identity<<number>>(props.value) end, { props.value })
      props.value = value
      return React.createElement("Frame")
    end
  `, { filename: "Modern.luau" });
  expect(report.unverifiedFiles).toBeUndefined();
  expect(report.diagnostics).toMatchObject([{
    rule: "react-luau/no-prop-mutation",
    file: "Modern.luau",
    location: { line: 15, column: 3 },
    message: "This changes props, which belong to the parent",
    severity: "error",
  }]);
  expect(report.diagnostics).toHaveLength(1);
  expect(report.scannedFiles).toBe(1);
});

test("typed hook syntax parses and diagnostics after non-ASCII text keep source columns", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local function Component<T...>(props: { label: string }, ...: T...): React.Element
        local greeting: typeof(props.label) = "héllo 😀"; props.label = greeting
        local value = React.useMemo(function() return nil :: { hasValue: true } | nil end, {})
        return React.createElement("TextLabel", { Text = tostring(value) })
      end
      return Component
    `
  }, {});
  expect(report.diagnostics.filter(d => ["react-luau/parse-error", "react-luau/no-prop-mutation"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([
    {
      rule: "react-luau/no-prop-mutation",
      file: "Component.luau",
      line: 3,
      column: 53,
      message: "This changes props, which belong to the parent",
      severity: "error"
    }
  ]);
  expect(report.diagnostics.filter(d => ["react-luau/parse-error", "react-luau/no-prop-mutation"].includes(d.rule))).toHaveLength(1);
  expect(report.unverifiedFiles).toBeUndefined();
});

test("scans of part of a project keep transitive effects without caching a partial effect set", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "react-luau-doctor-scoped-effects-"));
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "react-luau-doctor-scoped-effects-cache-"));
  const previousCache = process.env.REACT_LUAU_DOCTOR_CACHE_DIR;
  process.env.REACT_LUAU_DOCTOR_CACHE_DIR = cacheDirectory;

  onTestFinished(() => {
    if (previousCache === undefined) delete process.env.REACT_LUAU_DOCTOR_CACHE_DIR;
    else process.env.REACT_LUAU_DOCTOR_CACHE_DIR = previousCache;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });

  for (const area of ["First", "Second"]) {
    fs.mkdirSync(path.join(root, area));

    fs.writeFileSync(path.join(root, area, `${area}Mutator.luau`), dedent`
      local stored = {}
      local function mutateStored()
        stored.changed = true
      end
      return mutateStored

    `);

    fs.writeFileSync(path.join(root, area, `${area}Wrapper.luau`), dedent`
      local mutateStored = require(script.Parent.${area}Mutator)
      local function performWork()
        mutateStored()
      end
      return performWork
    `);

    fs.writeFileSync(path.join(root, area, `${area}Component.luau`), dedent`
      local React = require(script.Parent.React)
      local performWork = require(script.Parent.${area}Wrapper)
      local function Component()
        performWork()
        return React.createElement("Frame")
      end
      return Component
    `);
  }

  for (const area of ["First", "Second"]) {
    const report = await scanPath(path.join(root, area), { projectRoot: root, parallel: false });

    expect(report.diagnostics.filter(entry => entry.rule === "react-luau/no-side-effects-in-render")
      .map(entry => ({ file: entry.file, line: entry.location.line, column: entry.location.column, message: entry.message }))).toEqual([{
        file: `${area}/${area}Component.luau`,
        line: 4,
        column: 3,
        message: "performWork changes something outside this component during render",
      }]);
  }
});

test("typeof types and casts before comparisons parse cleanly", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local Base = require(script.Parent.Base)

      local context = React.createContext(nil :: Base | typeof(Base))

      local function render(component: typeof(Base) | string, value: typeof(Base.value)?): typeof(Base)
        return component :: typeof(Base)
      end

      local function Component(props)
        local ref = React.useRef(nil :: typeof(props.value)?)
        if ref.current :: number <= 0 and typeof(props.value) == "number" then
          return nil
        end
        return React.createElement("Frame", { Name = render("Frame", nil) })
      end

      return Component :: typeof(Component)

    `
  }, {});
  expect(report.diagnostics.filter(d => ["react-luau/parse-error"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([]);
  expect(report.diagnostics.filter(d => ["react-luau/parse-error"].includes(d.rule))).toHaveLength(0);
  expect(report.unverifiedFiles).toBeUndefined();
});

test("typeof in type brackets, commented unions, and builtin-named function type parameters parse cleanly", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      local Base = require(script.Parent.Base)

      export type Variant =
        typeof(Base.A)
        -- Deprecated
        | typeof(Base.B)

      export type Props = Readonly<
        {
          value: number,
        }
      >

      local renderers: { [typeof("Frame") | string]: (number: number, string: string) -> () } = {}

      local function Component(props)
        local ref = nil :: Ref<typeof(Base)> | nil
        local kind = renderers[typeof(props.value)]
        return React.createElement("Frame", { Name = tostring(ref) .. tostring(kind) })
      end

      return Component

    `
  }, {});
  expect(report.diagnostics.filter(d => ["react-luau/parse-error"].includes(d.rule)).map(({ location, ...d }) => ({ ...d, line: location.line, column: location.column }))).toMatchObject([]);
  expect(report.diagnostics.filter(d => ["react-luau/parse-error"].includes(d.rule))).toHaveLength(0);
  expect(report.unverifiedFiles).toBeUndefined();
});

test("directory scans skip non-React Luau files automatically", async () => {
  const report = await lint({
    "Component.luau": dedent`
      local React = require(script.Parent.React)
      return React.createElement("Frame")
    `,
    "Utility.luau": dedent`
      local value = {}
      value.changed = true
      return value
    `,
  });
  expect(report.candidateFiles).toBe(2);
  expect(report.scannedFiles).toBe(1);
  expect(report.diagnostics).toEqual([]);
});

test("inline suppressions can hide exact rules and audit mode can ignore suppressions", async () => {
  const code = dedent`
    local React = require(script.Parent.React)
    local function Component(props)
      -- react-luau-doctor-disable-next-line no-prop-mutation
      props.value = 1
      -- react-luau-doctor-disable react-luau/no-prop-mutation
      props.other = 2
      -- react-luau-doctor-enable react-luau/no-prop-mutation
      props.third = 3
      return React.createElement("Frame")
    end
    return Component
  `;
  const normal = await lint(code);
  const audit = await lint(code, { respectInlineDisables: false });
  const lines = (report: typeof normal) => report.diagnostics.filter(d => d.rule === "react-luau/no-prop-mutation").map(d => d.location.line);
  expect(lines(normal)).toEqual([8]);
  expect(lines(audit)).toEqual([4, 6, 8]);
});

test("project-aware memo analysis still resolves unchanged memoized modules in scoped file scans", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-scoped-memo-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "Child.luau"), dedent`
    local React = require(script.Parent.React)
    return React.memo(function() return React.createElement("Frame") end)
  `);
  const source = dedent`
    local React = require(script.Parent.React)
    local Child = require(script.Parent.Child)
    local function Component() return React.createElement(Child, { value = {} }) end
    return Component
  `;
  const file = path.join(root, "Component.luau");
  fs.writeFileSync(file, source);
  await scanPath(root, { parallel: false });
  const report = await scanPath(root, { parallel: false, files: [{ absolutePath: file, relativePath: "Component.luau" }] });
  expect(report.diagnostics).toMatchObject([{ rule: "react-luau/rerender-unstable-memo-props", file: "Component.luau", location: { line: 3, column: 64 } }]);
  expect(report.diagnostics).toHaveLength(1);
});

test("reports Luau parse errors before downstream analysis", async () => {
  const report = await lint(dedent`
    local React = require(script.Parent.React)

    local function BrokenComponent(props
        return React.createElement("Frame")
    end

    return BrokenComponent

  `);
  expect(report.unverifiedFiles).toEqual(["Component.luau"]);
  expect(report.diagnostics.map(({ rule, location, message, severity }) => ({ rule, location, message, severity }))).toEqual([
    {
      "rule": "react-luau/parse-error",
      "location": {
        "line": 4,
        "column": 5,
        "endLine": 4,
        "endColumn": 11
      },
      "message": "Expected ')' (to close '(' at line 3), got 'return'",
      "severity": "error"
    }
  ]);
});

test("diagnostics have deterministic file and source order", async () => {
  const code = dedent`
    local React = require(script.Parent.React)
    local function Component(props)
      props.first = 1
      props.second = 2
      return React.createElement("Frame")
    end
    return Component
  `;
  const first = await lint({ "Z.luau": code, "A.luau": code });
  const second = await lint({ "A.luau": code, "Z.luau": code });
  expect(first.diagnostics.map(d => [d.file, d.location.line, d.rule])).toEqual([
    ["A.luau", 3, "react-luau/no-prop-mutation"],
    ["A.luau", 4, "react-luau/no-prop-mutation"],
    ["Z.luau", 3, "react-luau/no-prop-mutation"],
    ["Z.luau", 4, "react-luau/no-prop-mutation"],
  ]);
  expect(first.diagnostics.map(d => d.id)).toEqual(second.diagnostics.map(d => d.id));
});

const COUNTER_MODULE = dedent`
  local count = 0
  local function counter()
    count += 1
    return count
  end
  return counter
`;

const COUNTER_VIEW = dedent`
  local React = require("@pkg/React")
  local counter = require("@root/Common/counter")
  local function View()
    return React.createElement("Frame", { LayoutOrder = counter() })
  end
  return View
`;

test(".luaurc aliases resolve the module next to each package when module names collide", async () => {
  const report = await lint({
    "a/.luaurc": JSON.stringify({ aliases: { root: "./src" } }),
    "a/src/Common/counter.luau": COUNTER_MODULE,
    "a/src/View.luau": COUNTER_VIEW,
    "b/.luaurc": JSON.stringify({ aliases: { root: "./src" } }),
    "b/src/Common/counter.luau": COUNTER_MODULE,
    "b/src/View.luau": COUNTER_VIEW,
  });
  expect(report.diagnostics.filter(d => d.rule === "react-luau/no-side-effects-in-render").map(d => d.file).sort()).toEqual([
    "a/src/View.luau",
    "b/src/View.luau",
  ]);
});

test("relative string and instance requires resolve the exact module when names collide", async () => {
  const view = (target: string) => dedent`
    local React = require(script.Parent.React)
    local counter = require(${target})
    local function View()
      return React.createElement("Frame", { LayoutOrder = counter() })
    end
    return View
  `;
  const report = await lint({
    "a/counter.luau": COUNTER_MODULE,
    "a/View.luau": view('"./counter"'),
    "b/counter.luau": "return function() return 1 end",
    "b/View.luau": view("script.Parent.counter"),
    "c/counter.luau": COUNTER_MODULE,
    "c/View/init.luau": view('"@self/../counter"'),
  });
  expect(report.diagnostics.filter(d => d.rule === "react-luau/no-side-effects-in-render").map(d => d.file).sort()).toEqual([
    "a/View.luau",
    "c/View/init.luau",
  ]);
});

test("copies of the project in hidden folders are not scanned and do not hide cross-file findings", async () => {
  const project = {
    ".luaurc": JSON.stringify({ aliases: { root: "./src" } }),
    "src/Common/counter.luau": COUNTER_MODULE,
    "src/View.luau": COUNTER_VIEW,
  };
  const report = await lint({
    ...project,
    ...Object.fromEntries(Object.entries(project).map(([file, code]) => [`.worktrees/copy/${file}`, code])),
  });
  expect(report.diagnostics.map(d => [d.file, d.rule])).toEqual([["src/View.luau", "react-luau/no-side-effects-in-render"]]);
});

test("only the package itself or its port counts as React", async () => {
  const report = await lint({
    "Port.luau": dedent`
      local Core = require(script.Parent.Parent["react-lua"])
      local function Port(props)
        Core.useEffect(function() print(props.value) end, {})
      end
      return Port
    `,
    "Other.luau": dedent`
      local Spring = require(script.Parent.Parent["react-spring"])
      local function Other(props)
        Spring.useEffect(function() print(props.value) end, {})
      end
      return Other
    `,
    "Folder.luau": dedent`
      local Effects = require(script.Parent.React.Effects)
      local function Folder(props)
        Effects.useEffect(function() print(props.value) end, {})
      end
      return Folder
    `,
  });
  expect(report.diagnostics.filter(d => d.rule === "react-luau/exhaustive-deps").map(d => d.file)).toEqual(["Port.luau"]);
});

test("findings from one root cause keep every call site but count once in the score", async () => {
  const views = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [
    `src/View${index}.luau`,
    COUNTER_VIEW,
  ]));
  const report = await lint({
    ".luaurc": JSON.stringify({ aliases: { root: "./src" } }),
    "src/Common/counter.luau": COUNTER_MODULE,
    ...views,
  });
  const single = await lint({
    ".luaurc": JSON.stringify({ aliases: { root: "./src" } }),
    "src/Common/counter.luau": COUNTER_MODULE,
    "src/View0.luau": COUNTER_VIEW,
  });
  expect(report.diagnostics.length).toBe(5);
  expect(new Set(report.diagnostics.map(d => d.rootCause))).toEqual(new Set(["src/Common/counter.luau:3"]));
  expect(report.score).toBeGreaterThan(single.score);
  expect(renderTextReport(report, true, false, false)).toContain("5 findings come from 1 root cause, each counted once in the score");
  expect(renderTextReport(report, true, false, false)).toContain("5 call sites reach the same code at src/Common/counter.luau:3");
});

test("changing a .luaurc alias does not reuse results resolved through the old one", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-luaurc-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, code: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  };
  write(".luaurc", JSON.stringify({ aliases: { root: "./src" } }));
  write("src/Common/counter.luau", COUNTER_MODULE);
  write("other/Common/counter.luau", "return function() return 1 end");
  write("src/View.luau", COUNTER_VIEW);
  const options = { cache: true, parallel: false };
  expect((await scanPath(root, options)).diagnostics.length).toBe(1);
  write(".luaurc", JSON.stringify({ aliases: { root: "./other" } }));
  expect((await scanPath(root, options)).diagnostics.length).toBe(0);
  write(".luaurc", JSON.stringify({ aliases: { root: "./src" } }));
  expect((await scanPath(root, options)).diagnostics.length).toBe(1);
});

test("installing or editing a package does not reuse results from before the change", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-packages-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, code: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  };
  const cleanupFindings = async () =>
    (await scanPath(root, { cache: true, parallel: false })).diagnostics.filter((diagnostic) => diagnostic.rule === "react-luau/effect-needs-cleanup");
  write("Component.luau", dedent`
    local React = require(script.Parent.React)
    local RunService = game:GetService("RunService")
    local Bag = require(script.Parent.Packages.Bag)
    local function Component(props)
      React.useEffect(function()
        local tasks = Bag.new()
        tasks:Add(RunService.Heartbeat:Connect(function() print(props.value) end))
        return function() tasks:Destroy() end
      end, { props.value })
      return React.createElement("Frame")
    end
    return Component
  `);
  expect(await cleanupFindings()).toHaveLength(0);
  const writeBag = (destroy: string) => write("Packages/_Index/acme_bag@1.0.0/bag/init.luau", dedent`
    local Bag = {}
    Bag.__index = Bag
    function Bag.new() return setmetatable({ items = {} }, Bag) end
    function Bag:Add(item) table.insert(self.items, item) end
    function Bag:Destroy() ${destroy} end
    return Bag
  `);
  write("Packages/Bag.lua", `return require(script.Parent._Index["acme_bag@1.0.0"]["bag"])`);
  writeBag("table.clear(self.items)");
  expect(await cleanupFindings()).toHaveLength(1);
  // Editing a file deep inside the package leaves every folder listing as it was
  // Some package managers restore the modified time, so an edit of the same length can keep both
  writeBag("for _, item in self.items do item:Disconnect() end");
  const file = path.join(root, "Packages/_Index/acme_bag@1.0.0/bag/init.luau");
  const { atime, mtime } = fs.statSync(file);
  expect(await cleanupFindings()).toHaveLength(0);
  writeBag("for _, item in self.items do item:disconnecT() end");
  fs.utimesSync(file, atime, mtime);
  expect(await cleanupFindings()).toHaveLength(1);
});

test("a byte order mark at the start of a component or the config is ignored", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-bom-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "react-luau-doctor.config.json"), `\uFEFF${JSON.stringify({ rules: { "react-luau/no-prop-mutation": "off" } })}`);
  fs.writeFileSync(path.join(root, "Card.luau"), `\uFEFF${dedent`
    local React = require(script.Parent.React)
    local function Card(props)
      props.title = "Card"
      if props.hidden then
        return nil
      end
      local open = React.useState(false)
      return React.createElement("Frame", { Visible = open })
    end
    return Card
  `}`);
  const report = await scanPath(root, { cache: false, parallel: false });
  expect(report.diagnostics.map(({ rule, location }) => [rule, location.line, location.column])).toEqual([["react-luau/rules-of-hooks", 7, 16]]);
});

test("scanning a folder below the Rojo project follows its packages", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-rojo-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write("default.project.json", JSON.stringify({ name: "game", tree: { $className: "DataModel", ReplicatedStorage: { Packages: { $path: "vendor" } } } }));
  write("vendor/Bag.luau", dedent`
    local Bag = {}
    Bag.__index = Bag
    function Bag.new() return setmetatable({ items = {} }, Bag) end
    function Bag:Add(item) table.insert(self.items, item) end
    function Bag:Reset() table.clear(self.items) end
    function Bag:Clean() for _, item in self.items do item:Disconnect() end end
    return Bag
  `);
  write("src/Component.luau", dedent`
    local React = require(script.Parent.React)
    local Bag = require(game.ReplicatedStorage.Packages.Bag)
    return function()
      React.useEffect(function()
        local bag = Bag.new()
        bag:Add(workspace.Changed:Connect(print))
        return function() bag:Reset() end
      end, {})
      return React.createElement("Frame")
    end
  `);
  const report = await scanPath(path.join(root, "src"), { cache: false, parallel: false });
  expect(report.diagnostics.map((diagnostic) => diagnostic.rule)).toEqual(["react-luau/effect-needs-cleanup"]);
});

test("a file nested too deeply to parse is reported instead of skipped", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-nesting-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "Deep.luau"), `local React = require(script.Parent.React)\nreturn ${"(".repeat(3000)}1${")".repeat(3000)}\n`);
  const report = await scanPath(root, { cache: false, parallel: false });
  expect(report.diagnostics.map((diagnostic) => diagnostic.rule)).toEqual(["react-luau/parse-error"]);
});

test("editing a function that decides a hook condition refreshes the files that call it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-conditions-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, code: string) => fs.writeFileSync(path.join(root, file), code);
  const hookFindings = async () =>
    (await scanPath(root, { cache: true, parallel: false })).diagnostics.filter((diagnostic) => diagnostic.rule === "react-luau/rules-of-hooks");
  write("Component.luau", dedent`
    local React = require(script.Parent.React)
    local isOpen = require(script.Parent.isOpen)
    local function Component()
      if isOpen() then React.useState(0) end
      return React.createElement("Frame")
    end
    return Component
  `);
  write("isOpen.luau", `return require(script.Parent.Settings).isOpen`);
  write("Settings.luau", `return { isOpen = function() return game:GetFastFlag("Open") end }`);
  expect(await hookFindings()).toHaveLength(0);
  write("Settings.luau", `return { isOpen = function() return os.clock() > 5 end }`);
  expect(await hookFindings()).toHaveLength(1);
});
