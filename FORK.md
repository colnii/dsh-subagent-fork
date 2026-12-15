# Fork notes

Upstream: [1373700184/dsh-subagent](https://github.com/1373700184/dsh-subagent) (MIT)
Base version: 1.1.12 (commit `9b0b5ac`)
Fork version: 1.1.12-dsh.1
This repository: https://github.com/colnii/dsh-subagent-fork

The package name stays `dsh-subagent` so the upstream bundle patch, profile
bundle list, and loader row keep working unchanged.

## Install

```sh
dsh plugin --profile web add github:colnii/dsh-subagent-fork
```

Requirements: dsh `>=0.2.1-rc.2 <0.4.0` (verified on 0.3.0-rc.2), Node `^22.19.0 || >=24`,
and the backend CLI installed and signed in (`qodercli` for Qoder).

## Deltas from upstream

All edits are in `lib/index.js` (the package ships authored, unminified lib
code), plus one small dependency-free helper module `lib/delegation-options.js`
(shared by the provider run chain, the delegation tools, and the unit tests).

1. `stopHandles` registry (after the imports): `run id -> cancel closure`. Each
   provider `start()` registers `{ cancelled = true; currentRun.dispose() }`
   and the returned handle's `result` removes the entry when it settles.
2. New agent tool `qoder_stop` (registered in `apply`, next to
   `sub_agent_status`): cancels a live run through its abort path, so the run
   chain does not treat it as a model failure and retry the next model. When
   `run_id` is omitted it lists running ids.
3. `stopRecoveredRun(runId)` fallback for runs recovered from the on-disk
   ledger after a dsh restart (no in-process closure): reads
   `$DSH_HOME/storages/dsh-subagent/runs/index.json`, verifies
   `/proc/<pid>/cmdline` mentions `qodercli`, then signals the detached process
   group (`SIGTERM`, `SIGKILL` after 5s). Windows uses `taskkill /T /F`.
4. `#killTree()` now signals the whole process group on POSIX
   (`process.kill(-pid, 'SIGKILL')`) instead of only the qodercli leader. The
   CLI is spawned `detached: true`, so a leader-only kill left shell children
   (e.g. a `sleep`/test job started by Qoder's Bash tool) running as orphans.
5. Stale completion notices on reload: an in-process terminal write now records
   `notified: true`, and `resumePersistedRuns` only replays the "finished while
   dsh was down" notice for records that were still `running` in the index;
   already-terminal records are marked notified silently. Before this, every
   plugin reload/upgrade re-notified the parent about runs whose result had
   already been delivered hours earlier.

6. Tool naming follows the official bundles: the delegation tool is
   `subagent_<provider>` (`subagent_qoder`) instead of the bare provider name,
   with an optional `toolName` config override. The `/sub_qoder` slash command
   keeps its name.

7. Queue behaviour: waiting for a provider slot can be cancelled immediately
   (`ProviderScheduler.acquire` accepts an `isCancelled` predicate and the
   provider passes its `cancelled` flag), and the run digest reports queue
   position and waited seconds (`activity.queue`, shown by `sub_agent_status`).

8. Per-delegation model/reasoning (#2) and model listing (#3): the delegation
   tool is no longer a `dsh-tool-subagent` instance (its `modelSelection` needs
   an in-process provider; external CLIs would fail the LLM preflight with
   NO_ADAPTER) but a self-registered tool with the same parameters, output
   shape (`kind: "activation"`, `started subagent <id>` render,
   presentationMeta) and `tool:subagent` guidance section, plus optional
   `model` / `reasoning_effort` args. The provider declares
   `capabilities.agentOptions` (`EXTERNAL_START_CAPABILITIES`) and maps
   `request.agentOptions` to the driver args in `delegationChain`
   (`lib/delegation-options.js`): an explicit model runs alone (no fallback to
   the configured `models` chain), an explicit effort overrides the config
   value. Each backend also gets a `list_models_<provider>` tool running the
   driver's `modelArgs` (`qodercli --list-models`) through `listModelsFor`,
   with a 5-minute cache and diagnosable errors; the name deliberately avoids
   `list_subagent_models` (owned by the standard preset's spawn tool).
9. Run mirroring (#7): each finished run is folded into a persistent read-only
   DSH session (`lib/mirror-session.js`: CLI stream-json → turn/step/
   request-header/user/assistant/tool events), created through
   `ctx.sessionData` + `ctx.sessions` without a live agent. The session header
   is `origin: "subagent"` + `parentSession` + `delegationDepth` (plus a
   `subagent/descriptor` one-shot event) so it stays out of the ordinary
   sidebar list; no parent `subagent/catalog` entry is written because the
   runtime already records the external run. The new session id is stored as
   `mirrorSessionId` in the run ledger. Controlled by per-provider
   `mirrorSessions` (default true); mirroring is best-effort and never changes
   the delegation result.


## Upgrading from a newer upstream

1. Copy the new upstream package over this directory (keep `NOTICE`, `LICENSE`,
   `FORK.md`, `lib/delegation-options.js`, `lib/mirror-session.js`, `test/delegation-options.test.mjs`).
2. Re-apply the nine deltas above: the code is small and anchored by the
   `SharedProviderGate` import (registry), `const onAbort = () => {` (register
   cancel), the `subprocessRunHandle({` return block (cleanup + `return handle`),
   the `sub_agent_status` tool block (insert `qoder_stop` before it),
   `#killTree()`, the terminal `upsertRunIndex` / `resumePersistedRuns`
   notify conditions, and the `delegationToolDefinition` / `registerModelsTool`
   helpers plus the `EXTERNAL_START_CAPABILITIES` capability override.
3. Bump the version suffix and reinstall the package in the profile
   (`dsh plugin --profile web add <this repo or path>`). A linked package whose
   files change is picked up at the next profile recomposition.

## Permission modes (Qoder CLI, headless `-p`, tested 2026-12-15)

| `permissionMode` | File edits | Bash / shell | Verdict |
|---|---|---|---|
| `default` | refused | refused | no approval UI in headless mode, tools are denied |
| `dont_ask` | refused | refused | same: approval needed, never asked |
| `accept_edits` | allowed | refused | safe for read/edit-only tasks, breaks test/build commands |
| `auto` | allowed | allowed | full tool use |
| `bypass_permissions` | allowed | allowed | full tool use (current default) |

Decision (#11): keep `bypass_permissions` as the default because delegation tasks
routinely need Bash (tests, builds, git). Set `permissionMode: accept_edits` per
backend when a task should only edit files, and note that shell commands will be
denied in headless mode.

## Upgrade / rollback

```sh
# upgrade (linked local checkout)
cd ~/.dsh/plugins/dsh-subagent-fork && git pull
# or from GitHub
dsh plugin --profile web add github:colnii/dsh-subagent-fork@main
# rollback to a tag
dsh plugin --profile web add github:colnii/dsh-subagent-fork#v1.1.12-dsh.1
```

After either step, reload the plugin (profile recomposition or restart `dsh`),
then run `node --check lib/index.js` and a smoke delegation (`subagent_qoder`
with "reply ok") to confirm the profile still loads.

## Known gaps (not done here)

- Queue visibility: the plugin writes a ledger record only after a concurrency
  slot is acquired, so queued delegations never appear in `sub_agent_status`.
- Structured output: Qoder CLI has no JSON-schema output mode.
- Host-authorized model selection: the official `modelSelection` setting
  (allowlist + `list_subagent_models`) cannot apply to external CLIs (no
  in-process LLM provider); per-call `model`/`reasoning_effort` is
  unrestricted instead.
