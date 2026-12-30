## Analyzer

- Fix analyzer issues with generic solutions, never hardcode special cases for specific examples.

## Conventions

- Comment only when it helps contributors understand non-obvious behavior.
- Use scoped Conventional Commits, e.g. `fix(rules): ...`.
- Keep commit messages to the subject line, avoid commit bodies unless absolutely necessary, and keep them very short when used

## Text Conventions
- Do not put periods at the end of comments or user-facing strings

## Tests

- Test with minimal, generic replicas of the issue, not supplied application code.
- Put rule tests in `tests/rules/<rule>.test.ts` using `ruleTester`
- Put cross-rule and scanner behaviour tests in `tests/scanner.test.ts`
- Avoid unnecessary tests. For scanner tests, lean toward regression coverage when uncertain, but avoid redundant cases.
