# One pi extension, not one per behaviour

The original design said each behaviour would be its own pi extension, so any one could be turned off, measured and replaced. We ship one extension instead, with one module per behaviour wired together in `createFeatherweight`. The behaviours need a fixed handler order on shared pi events and share state (the Masking boundary, where Anchors were placed, the turn count), and a change that rewrites earlier context has to share one prompt rebuild with the others: the SWE-bench run showed featherweight reprocessing 6 to 8 times as many prompt tokens as stock pi when they did not.

## Considered Options

- **One extension per behaviour.** Rejected. pi does run handlers in extension load order, but the order would then live in the package's extension list, and shared state would have to cross extensions through `pi.events`. Issue #27 found the order recorded only in a comment and a Handoff detected five different ways.
- **One extension, one module per behaviour.** Chosen. Each module keeps its own settings block and on/off switch.

## Consequences

- "Turn it off and measure" still holds, through each module's switch. "Replace it" does not: there is no way to swap one behaviour for another implementation short of editing the wiring.
- A behaviour cannot be installed on its own.
