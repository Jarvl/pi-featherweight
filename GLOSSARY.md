# pi-featherweight

Behaviours that keep what a small local model is sent short and on track while it works through a coding job in pi.

## Language

### The session

**Prompt**:
One message from the user, together with everything the agent does in response until it stops.
_Avoid_: Using "prompt" for the model's input; that is a **Request**.

**Turn**:
One assistant message within a **Prompt**, with the tool calls it makes and their results.
_Avoid_: Step, round, using "turn" to mean a whole **Prompt**.

**Transcript**:
The messages of a session as pi holds them, before featherweight changes anything. Each **Request** is built from it.
_Avoid_: Context, history, conversation.

**Request**:
One call to the model: the full list of messages sent for a single **Turn**.
_Avoid_: Prompt, context, using "request" for what the user asked; that is the **Task**.

**Task**:
The user's own wording of what they want done in the current **Prompt**.
_Avoid_: Request, goal, instruction.

**Plan**:
The agent's ordered list of steps for the current **Task**, each marked todo, doing or done.
_Avoid_: Todo list, checklist.

### Keeping the request small

**Window**:
The model's context size in tokens.
_Avoid_: Context length, context limit.

**Fill**:
The share of the **Window** the next **Request** is estimated to use.
_Avoid_: Usage, context percentage.

**Budget**:
The number of tokens one part of a **Request** may use, set as a fraction of the **Window**.
_Avoid_: Limit, cap, allowance.

**Cap**:
Cutting a single tool result down to its **Budget**.
_Avoid_: Using "cap" for any other **Budget**; truncation.

**Masking**:
Replacing tool results the model has already replied to with **Placeholders** in a **Request**, largest first.
_Avoid_: Observation masking, hiding, trimming, Masking boundary (results are no longer masked by age).

**Masking batch**:
The one moment **Masking** changes what is masked: it masks several results at once and strips the thinking of older **Turns**, so the **Request** changes rarely.
_Avoid_: Batch on its own, sweep, pass.

**Request rewrite**:
Building a **Request** from the **Transcript**: **Masking**, then cutting the unread results kept after a **Handoff**, then placing the **Anchor**.
_Avoid_: Context hook, pipeline.

**Placeholder**:
The one-line stand-in left in a **Request** where **Masking** removed a tool result, pointing to its **Saved output**.
_Avoid_: Stub, mask, marker.

**Saved output**:
The full text of a tool result or **Completion check** run, kept on disk when the **Request** carries only part of it or a **Placeholder**.
_Avoid_: Full output, outputs file, dump.

**Anchor**:
A short block restating the **Task**, the **Plan** and any unread file ranges, placed at the end of a **Request**.
_Avoid_: Tail anchor, task anchor, reminder.

**Handoff**:
Replacing the older **Turns** of a **Transcript** with a **Handoff note** when the **Window** fills.
_Avoid_: Compaction (pi's own mechanism), summarising.

**Handoff note**:
The structured record of **Task**, **Plan**, files and findings that stands in for the **Turns** a **Handoff** replaced.
_Avoid_: Summary, compaction summary, note.

### Tools

**Built-in tool**:
A tool that pi itself provides, such as read, edit, write or bash. featherweight never changes what one is given, what it does or what it returns, apart from the **Cap**.
_Avoid_: Core tool, internal tool, native tool.

**Own tool**:
A tool that featherweight provides itself.
_Avoid_: Custom tool, lean tool.

**Allowlist**:
The tools offered to the model from the start of every session.
_Avoid_: Whitelist, core tools, direct tools.

**Load**:
Turning on a tool that is not on the **Allowlist**, for the current session only, after the model searched for it.
_Avoid_: Activate, enable, **Promote**.

**Unload**:
Turning a **Loaded** tool off again in the same session after it has gone unused.
_Avoid_: Deactivate, **Demote**.

**Promote**:
Adding a tool to the **Allowlist**, so that every later session starts with it on.
_Avoid_: Using "promote" for a **Load**.

**Demote**:
Removing a tool from the **Allowlist**.
_Avoid_: Using "demote" for an **Unload**.

### Finishing the work

**Completion gate**:
The step that runs the **Completion checks** when the agent gives a final answer, and sends new failures back instead of letting the **Prompt** end.
_Avoid_: Gate on its own in prose, verifier.

**Completion check**:
A command the repo's AGENTS.md lists as required to pass before work counts as done.
_Avoid_: Check on its own, "test" when the command is not a test.

**Pre-existing failure**:
A **Completion check** failure that was already there before the agent's first edit in the **Prompt**. The **Completion gate** never sends one back.
_Avoid_: Baseline, known failure.

**Send-back**:
One occasion on which the **Completion gate** returns new failures to the agent instead of letting the **Prompt** end. The number allowed per **Prompt** is limited.
_Avoid_: Round, retry.

### Measuring

**Telemetry record**:
One line in the log describing one thing that happened in a session, such as a model call, a tool call or a feature acting.
_Avoid_: Event, log entry.

**Benchmark arm**:
One of the two things a benchmark compares: stock pi, or pi with featherweight.
_Avoid_: Setup, baseline, variant.

**Benchmark run**:
One model working one benchmark task under one **Benchmark arm**.
_Avoid_: Run on its own.
