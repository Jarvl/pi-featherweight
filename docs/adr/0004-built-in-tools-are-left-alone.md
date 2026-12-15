# Built-in tools are left alone

pi's hooks let an extension rewrite a Built-in tool's arguments, undo what it wrote and add to what it returns, and featherweight used them to repair the model's edits: fixing indentation, undoing edits that broke a file's syntax, warning about duplicated lines, and hinting at the right call after a failure. We decided to stop. featherweight never changes what a Built-in tool is given, what it does on disk or what it returns. If the model needs a better tool, featherweight builds it as an Own tool. A harness that quietly alters pi's tools is hard to reason about, and the alterations had real hazards: the on-disk undo could erase a second edit to the same file made in the same message.

The rule leaves featherweight free to choose which tools are offered, to stop a run, and to shape what is sent to the model in the Request, because none of these changes a tool. Replacing a Built-in tool outright with an Own tool is also allowed: featherweight's `tool_search` takes the place of pi's, which cannot reach tools from installed packages.

## Considered Options

- **Repair Built-in tools through hooks.** We did this and dropped it. It was added because a small model made bad edits in every test run of the time, so edit quality may fall until Own tools exist.
- **Leave Built-in tools alone; build Own tools when better ones are needed.** Chosen. Own tools are out of scope for now.

## Consequences

- **The Cap is the one exception.** It replaces a Built-in tool's result when the result is over its Budget, because nothing else can bound a result the model has not read yet: Masking only acts on results already read.
- **Two notes on pi's own errors stay**, because no tool ran: the correct argument shape when a call fails validation, and "this tool is off, search for it" when the model names a tool that is not Loaded. Neither ever points at a tool the model did not name.
- The file map, which replaced an oversized whole-file read with an outline, goes with the rest. It saved 20 to 62% of prompt tokens on three test files with no change in accuracy, and can return inside an Own read tool.
- The design's "lean tool interface" (numbered read chunks, names-only search, an edit that lints) can only be built as Own tools.
