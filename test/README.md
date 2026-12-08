# Tests

Jest with ts-jest, in ESM mode. `yarn test` runs everything; `yarn test:watch` and `yarn test:coverage` also exist. `yarn typecheck` type-checks `src/` and `test/` (ts-jest only reports type errors in files it loads).

## Layout

- `test/unit/<folder>/`: tests for `src/<folder>/`, one `<module>.test.ts` per module (see [docs/architecture.md](../docs/architecture.md) for the folders).
- `test/unit/layers.test.ts`: fails when a folder imports from a higher layer.
- `test/helpers/`: shared fakes, e.g. `paneRunner` (a fake iTerm that answers pane reads) and `fakeRemoteAgent`.
- `test/fixtures/`: captured pane screens and team-file text the tests compare against.

## Adding a test

1. Put `<module>.test.ts` in the folder that mirrors the module's.
2. Import from `@jest/globals` and the module with a `.js` suffix (`../../../src/terminal/applescript.js`).
3. Inject, don't mock modules. Classes that run AppleScript take a `RunAppleScript` function and those that run `ps` take a fake `ProcessTracker`, so a test passes in a stub and checks the script it was given. Use `paneRunner` when a test needs pane contents.

## Keeping tests fast

Don't wait on real time. Use `jest.useFakeTimers()` with `await jest.advanceTimersByTimeAsync(ms)` for sleeps and polling, shrink the timing options the code takes (`pollMs`, `timeoutMs`, `quitWaitMs`), or skew `Date.now` with `jest.spyOn`. Set `ITERM_MCP_AGENT_COMMAND` in tests that launch agents, or the launcher runs a real `ps` to find the orchestrator's CLI.
