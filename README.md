# K10 Local Operational Agent

A Windows-hosted MCP gateway that gives a K10/XiaoZhi session a controlled task interface to a separate local coding agent. Inference and project file operations stay on the host; the K10-facing tools return job metadata rather than source contents.

## Architecture

- `gateway.mjs` connects to the XiaoZhi MCP endpoint and proxies configured MCP servers.
- `mcp-servers/local-agent/src/server.mjs` is a first-party local MCP child process.
- The local agent calls Ollama through loopback (`127.0.0.1`) and defaults to `qwen2.5-coder:3b`.
- `K10_FILESYSTEM_ROOT` defines the project boundary. The startup script defaults it to `./workspace`; set it locally to another directory before launch if required.
- The generic filesystem MCP server is disabled by default. Keep it disabled when the local agent is intended to protect project contents from the remote session.
- The local agent restricts file operations to its configured root and uses an allowlist for local development commands.

This is application-level confinement, not an operating-system sandbox. Child processes run with the current Windows account's permissions. Review generated changes and do not run untrusted code through the agent.

## Requirements

- Windows PowerShell
- Node.js (current LTS recommended)
- Ollama for Windows
- The configured local model (default: `qwen2.5-coder:3b`)
- A XiaoZhi/K10 MCP endpoint URL and token

## Start

Stop any other gateway already connected to the same XiaoZhi endpoint, then run:

```powershell
Set-Location .\agent-gateway
.\start-host.ps1
```

The script starts Ollama bound to loopback, disables Ollama cloud features for that process, checks the listener and model, then prompts for the XiaoZhi endpoint URL. The endpoint is passed to the gateway through stdin and is not written to a config file. Do not put endpoint URLs or tokens in source control.

After connecting, start a fresh K10 session so it refreshes its available tools.

## Local-agent workflow

1. Call `local_agent_submit` with a concrete implementation task.
2. Save the returned `job_id`.
3. Poll `local_agent_status` with that ID.
4. Review the local report and changes on the Windows host.
5. Use `local_agent_cancel` to stop an active job when needed.

Jobs and reports are stored under `.k10-agent/` inside the configured project root.

## Verify

```powershell
node gateway.mjs --self-test
node test-workspace.mjs
node --check mcp-servers/local-agent/src/server.mjs
```

## Security notes

- Keep the inference endpoint loopback-only.
- Do not enable the generic filesystem MCP server if remote sessions must not read project files.
- Do not expose local agent file contents, diffs, stack traces, model output, or report contents through K10-facing tools.
- Keep endpoint credentials out of logs, command history, source files, and Git.
- Treat the command allowlist as defense in depth, not a sandbox.

## Repository hygiene

Personal workspaces, runtime logs, local dependency trees, backups, generated reports, and machine-specific agent instructions are intentionally excluded from version control.
