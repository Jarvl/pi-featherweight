# Context design for small models: research

A small model's output quality depends more on what is left out of its context than on what is put in. Across the studies below, the same pattern repeats: shorter, cleaner context that ends with the task beats long context, and smaller models lose quality faster as context, instructions or tools pile up. Harness-run checks beat prompt instructions.

The five rules with the strongest evidence:

1. **Keep live context short.** Agents compacted to a median of 7K to 9K live tokens matched full-history accuracy on SWE-bench Verified. Focused 300-token inputs beat full 113K-token histories on the same questions.
2. **End every call with the task and the plan.** Accuracy depends on position. Once a prompt passes about half the window, the end is the only reliable spot.
3. **Show fewer tools and fewer rules.** Offering only the relevant tools roughly tripled tool selection accuracy in one study. Small models drop from near-perfect to about 50% to 75% when given 50 instructions at once.
4. **Hide old tool output instead of summarizing it.** Replacing old observations with placeholders halved cost and matched LLM summarization on solve rate.
5. **Verify with the harness, not the prompt.** Executable completion checks added 0.15 to a small-model harness's task score. A "verify your work" instruction did not close that gap.

## Design rules

Strength reflects how direct the evidence is for a 9B model doing agent work: strong means measured on agents or small models, moderate means measured on related tasks, weak means one report or a failed replication.

| # | Rule | Evidence | Strength |
| --- | --- | --- | --- |
| 1 | Keep live context short; compact early and often | NVIDIA: compacting to a 7K to 9K median kept SWE-bench Verified at 70.2% vs 70.0% for full history ([paper](https://arxiv.org/pdf/2611.05306)). Chroma: all 18 models tested got less reliable as input grew, even on trivial tasks ([report](https://www.trychroma.com/research/context-rot)) | Strong |
| 2 | Put the task, plan and current step at the end of every call | Past about 50% of the window, accuracy for early information falls steeply and the end becomes the only reliable position ([Veseli et al.](https://arxiv.org/html/2508.07479v1)). Manus rewrites a todo file each step to push the plan to the end ([post](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)) | Strong |
| 3 | Keep the system prompt to a short list of rules | Small models fall from about 95% at 10 instructions to 51% to 78% at 50 (gpt-4.1-nano, claude-3.5-haiku). Earlier instructions are followed more than later ones ([IFScale](https://arxiv.org/html/2507.11538v1)) | Strong |
| 4 | Offer only the tools the task needs | Dynamic tool subsets raised success for 1.5B to 8B models and cut latency up to 80% ([Less is More](https://arxiv.org/html/2411.15399v1)). Retrieving tools tripled selection accuracy, 13.6% to 43.1% ([RAG-MCP](https://arxiv.org/abs/2505.03275)) | Strong |
| 5 | Hide old tool output behind a placeholder; keep the last 10 turns whole | Observation masking halved cost and matched LLM summarization on SWE-bench Verified across Qwen3 and Gemini ([Complexity Trap](https://arxiv.org/html/2508.21433v3)) | Strong |
| 6 | Write handoff notes with a near-verbatim task, status, plan and pointers | The notes that preserved the most accuracy had exactly those parts ([NVIDIA](https://arxiv.org/pdf/2611.05306)). One verbose open model collapsed from 53% to 3.6% because it filled the window between compactions | Strong |
| 7 | Read big inputs in bounded windows and return compact tool output | SWE-agent's ablations favoured a 100-line file viewer, search results as file lists only, lint-on-edit and an explicit message for empty output ([ACI](https://princeton-nlp.github.io/SWE-agent/background/aci)). NVIDIA capped reads at 6K to 8K characters | Strong |
| 8 | Let the harness check completion, not the prompt | Executable completion gates added +0.152 for 2B to 9B models; a "verify your work" prompt did not close the gap ([Mingbird](https://arxiv.org/pdf/2610.02001)) | Strong |
| 9 | Constrain tool-call format; let the model reason before it | Constrained decoding raised Qwen3.5-9B's JSON parse rate from 60.4% to 99.3%. Free reasoning and then a constrained answer beat reasoning inside JSON ([paper](https://arxiv.org/pdf/2610.35328)) | Strong |
| 10 | Remove irrelevant and near-miss content | One irrelevant sentence dropped math accuracy from 95% to 72% ([Shi et al.](https://ar5iv.labs.arxiv.org/html/2302.00093)). Near-miss distractors caused the most confident wrong answers (Chroma) | Moderate |
| 11 | Teach tools with one canonical example, injected when needed | Three examples took a 1.3B model from 7% to 89% parsable tool calls ([Small Models, Big Tasks](https://arxiv.org/html/2504.19277v1)). Repeated identical examples make agents copy patterns blindly (Manus) | Moderate |
| 12 | Use thinking, but cap it | Overthinking lowers agent success, smaller models overthink more, and native function calling reduces it ([Cuadron et al.](https://arxiv.org/pdf/2502.08235)) | Moderate |
| 13 | Keep the prefix byte-stable and the history append-only | A one-token change invalidates the KV cache from that point. Changing the tool list mid-run also confuses the model about earlier calls (Manus) | Moderate |
| 14 | Keep errors in context, briefly | Seeing failed actions stops the model repeating them (Manus). Mingbird adds a repetition ladder that escalates from a nudge to disabling a tool | Moderate |
| 15 | Grow a lessons file by small itemized edits, never full rewrites | Full rewrites suffer brevity bias and context collapse; itemized updates gained +10.6% on agent benchmarks ([ACE](https://arxiv.org/abs/2510.04618)) | Moderate |
| 16 | Repeat the user's request at the end of the prompt | Reported gains for non-reasoning models ([Google](https://arxiv.org/abs/2512.14982v1)), but an independent replication found about 2% | Weak |

## How a call is laid out

Stable material first for the cache, and the task last for attention.

1. **System prompt.** Who the agent is, plus 12 rules or fewer. Byte-identical across calls.
2. **Tool schemas** for the allowlisted tools, with terse descriptions.
3. **Skill index, capped AGENTS.md, and the top items of the lessons file.**
4. **Handoff note**, if the session has compacted.
5. **Working turns.** The last 10 turns stay whole. Older tool output is replaced with a one-line placeholder that points to the saved output file.
6. **Tail anchor.** Rebuilt on every call and never saved into history. It holds the task near-verbatim, the plan with each step's state, the current step, any tool card a rule triggered, and the last error.

The model then thinks within a capped budget and emits a tool call that the server constrains to valid JSON.

Two rules pull against each other: fewer tools (rule 4) versus a stable prefix (rule 13). The fix is to keep the tool set fixed for a session and change it only between sessions. Masking has the same tension; masking in batches means the cache breaks once per batch instead of on every turn.

Measured on a local server, rule 13 wins below half the window. In a SWE-bench Verified run (Ornith-1.5-35B-A3B and Qwen 4, stock pi vs featherweight), a tail anchor rebuilt at the end of every call and masking every 5 turns made the server reprocess 6 to 8 times as many prompt tokens as stock, and runs took about twice as long. The studies behind rules 2 and 5 do not cover this cost: position effects appear past about half the window, and masking's savings were counted in billed tokens, while a local prefix cache makes cached tokens nearly free. So the anchor is appended once and kept (append-only), and both it and masking start only past a fill level. Thinking, which both models keep in the history, was most of the context, so masked turns drop it too.

## What to test

Most of these studies used larger models than a 9B, so each rule needs checking on the target setup.

- [ ] **Is thinking on?** llama.cpp turns thinking off by default for Qwen3.5 9B and smaller. Enable it with `--chat-template-kwargs '{"enable_thinking":true}'` ([Unsloth](https://unsloth.ai/docs/models/qwen3.5.md)). Compare task scores with it off, and on with a cap.
- [ ] **Sampling.** Qwen's preset for precise coding with thinking: temperature 0.6, top_p 0.95, top_k 20, presence penalty 0.
- [ ] **Window size.** Run the task set at 16K, 32K and 64K. Some open models break at 16K.
- [ ] **Masking window.** Try keeping 5, 10 and 15 turns whole. 10 was best on 32B and larger models.
- [ ] **Tail anchor.** Measure with and without it.
- [ ] **Cache behaviour.** Check that prompt processing per turn stays small with the tail anchor and batched masking. Qwen3.5's hybrid attention may limit prefix reuse in llama.cpp.

## Sources

- [You don't need long context](https://arxiv.org/pdf/2611.05306), NVIDIA, 2026
- [Context Rot](https://www.trychroma.com/research/context-rot), Chroma, 2025
- [Positional Biases Shift as Inputs Approach Context Window Limits](https://arxiv.org/html/2508.07479v1), Veseli et al., 2025
- [How Many Instructions Can LLMs Follow at Once?](https://arxiv.org/html/2507.11538v1) (IFScale), 2025
- [Less is More: Optimizing Function Calling for LLM Execution on Edge Devices](https://arxiv.org/html/2411.15399v1), 2024
- [RAG-MCP: Mitigating Prompt Bloat in LLM Tool Selection](https://arxiv.org/abs/2505.03275), 2025
- [The Complexity Trap: Observation Masking vs LLM Summarization](https://arxiv.org/html/2508.21433v3), 2025
- [SWE-agent Agent-Computer Interface](https://princeton-nlp.github.io/SWE-agent/background/aci), Princeton
- [Mingbird: A Local-First Agent Harness for Small Open Models](https://arxiv.org/pdf/2610.02001), 2026
- [Constrained Decoding: Harmful or Beneficial?](https://arxiv.org/pdf/2610.35328), 2026
- [Large Language Models Can Be Easily Distracted by Irrelevant Context](https://ar5iv.labs.arxiv.org/html/2302.00093), Shi et al., 2023
- [Small Models, Big Tasks](https://arxiv.org/html/2504.19277v1), 2025
- [The Danger of Overthinking](https://arxiv.org/pdf/2502.08235), Cuadron et al., 2025
- [Agentic Context Engineering (ACE)](https://arxiv.org/abs/2510.04618), 2025
- [Prompt Repetition Improves Non-Reasoning LLMs](https://arxiv.org/abs/2512.14982v1), Google, 2025
- [Context Engineering for AI Agents: Lessons from Building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), Anthropic
- [Qwen3.5 run guide](https://unsloth.ai/docs/models/qwen3.5.md), Unsloth
