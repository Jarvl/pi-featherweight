# The completion gate's decision stays inside its hook

`registerGate` is one long closure with about ten per-prompt variables, and it looks like a candidate for pulling the decision ("pass, send failures back, or give up") into a separate pure function. We decided not to. The gate is already tested through its real interface, the pi hooks, with injected adapters for the check runner, the fingerprint and check detection; a pure decision function would be easy to test but would leave the bugs in the wiring between it and the hook, where no test of the function could see them.

## Considered Options

- **Extract a pure verdict function and test it directly.** Rejected for the reason above. It also adds a second test surface for the same behaviour.
- **Leave the closure and keep testing through the hooks.** Chosen.

## Consequences

- The per-prompt variables stay in the closure for now. If a shared per-prompt lifecycle is introduced for all features, that is the time to revisit how the gate holds its state.
- Dead code in the gate is still fair game; this decision is about the shape, not about cleanups.
