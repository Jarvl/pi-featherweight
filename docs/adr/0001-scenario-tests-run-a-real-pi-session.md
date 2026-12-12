# Scenario tests run a real pi session, not a fake pi

Tests that cover more than one feature build a real in-memory pi session through pi's SDK, with `pi-ai`'s faux provider scripted to play the model and the whole extension loaded. We chose this because the bugs we cannot see today are in handler order and shared state between features, and only pi's own agent loop fires events in the true order with the true result protocol. A hand-written fake is a second model of pi that drifts from it silently.

## Considered Options

- **A hand-written fake pi that models the event protocol** (`test/fake-pi.ts`, upgraded). We had the simple version and dropped it for new tests: each test file ended up re-creating the piece of the protocol it needed, and nothing would tell us when pi's behaviour changed.
- **pi's `ExtensionRunner` alone.** Rejected: its action methods throw until a session binds them, so using it without a session means writing a fake anyway.
- **Both a real session and the fake, permanently.** Rejected: two test surfaces for the same hooks. The fake stays only until its existing tests are replaced.

## Consequences

- A pi upgrade can break tests, including through SDK renames. The pi dev dependency is kept in step with the pi release actually in use.
- A single odd event cannot be fired in isolation; every state is reached by scripting model responses. A Handoff is placed by size: pi's `compaction.reserveTokens` is set so pi compacts at featherweight's own threshold, and the scripted tool calls fill the Transcript up to it.
- Scenarios assert only on what crosses the extension's interface: the Request the model receives, telemetry records and saved-output files.
