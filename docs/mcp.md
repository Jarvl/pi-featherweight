# Using MCP servers with pi-featherweight

pi 1.8 connects MCP servers on its own. pi-featherweight only decides which of their tools the model sees, so set servers up in pi's `mcp.json` the usual way, with one change: give each server `deferred` exposure.

## Why `deferred`

Each server tool becomes `mcp__<server>__<tool>`. Its exposure decides what it costs:

| Exposure | Effect with pi-featherweight | Context cost |
| --- | --- | --- |
| `deferred` (recommended) | Off until the model finds it with `tool_search`, then loaded until it sits idle for a while, when it is unloaded again (a resumed session keeps what it had loaded) | None until loaded |
| `codemode` (pi's default) | Also found by `tool_search`. pi also turns on its `codemode` tool, which lists servers in its description | Codemode's schema and server list |
| `direct` | Declared like a built-in. pi-featherweight still turns it off unless it is on the allowlist | Full schema, every call |
| `hidden` | Never reachable | None |

`codemode` has the model write JavaScript that calls tools. That works well for large models but is one more thing for a 9B model to get wrong, so `deferred` is the better default here.

## Example

`~/.pi/agent/mcp.json`:

```json
{
  "autoEnableCodemode": false,
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "exposure": "deferred",
      "toolExposure": { "delete_*": "hidden" }
    }
  }
}
```

`autoEnableCodemode: false` stops pi from turning on `codemode` when a server connects. `toolExposure` hides tools you never want the model to reach.

## When a server's tools never show up

If a server fails to connect, for example because an API key it reads from an environment variable isn't set in the shell pi runs in, pi shows no message during the session. `tool_search` just finds nothing from that server and may fall back to other tools. Run `pi mcp list` to see each server's connection state and error.

## Keeping a tool always on

If you use one MCP tool in almost every session, add it to the allowlist in `~/.pi/featherweight/settings.json` instead of changing its exposure. Patterns work too:

```json
{
  "tools": {
    "allow": ["read", "bash", "edit", "write", "grep", "find", "ls", "tool_search", "plan", "mcp__github__search_code"]
  }
}
```

The allowlist replaces the default list, so name every tool you want, including `plan` (leave it out and the plan tool is turned off). Tools loaded with `tool_search` are unloaded again after `tools.idleTurns` turns without a call; allowlisted tools never are. `/fw-stats` shows each declared tool with its schema size, so you can see what a tool costs before you keep it on.
