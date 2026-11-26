# Contributing

1. Ensure Node.js `>=22.0.0` is installed.
2. Create a feature branch from `main` before editing.
3. Keep runtime dependencies at zero (`dependencies` must stay empty unless explicitly discussed).
4. Add unit or CLI tests in `test/` for any new policy rule, RPC check, or challenge parser edge case.
5. Run `npm run check` and verify all tests and TypeScript checks pass before opening a pull request.
