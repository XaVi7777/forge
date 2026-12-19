# Forge

Platform for autonomous software development: an orchestrator drives AI agents through a ten-gate pipeline from PRD to pull requests. This repository is the **platform repository**.

State: build stage 1 (design 12.3) plus most of stage 2. The orchestrator works on several tickets at a time (`limits.parallel`): executor, ticket gate, verifier (gate 6, without e2e scenarios, rules and pitfalls), merge queue (gate 7, without e2e scenarios), one commit per ticket, event journal, restart recovery through beads leases. The agent and the gate commands run in a Docker container whose network is closed except for an allowlist of hosts (design 12.1). Every agent call runs on an account from a pool that remembers limits and rejected tokens (design 11.2); when all accounts are paused the run waits for the reset and resumes by itself (design section 5). A data folder has one orchestrator at a time (a lock), and it removes the containers a dead predecessor left. No branch protection, scheduler ceilings (FR-10, FR-11) or Linear yet. Update this file when that changes.

Stack: TypeScript on Node 24, run directly (type stripping, so erasable syntax only and `.ts` in imports). Built-in `node:test` and `node:sqlite`; the only runtime dependency is `yaml`. Tickets live in beads (`bd` CLI, version 1.4.0). Agents run on Claude subscriptions only, no API keys.

## Layout

- `src/orchestrator.ts` — the outer loop. `src/tracker.ts` (beads), `src/workspace.ts` (git), `src/gate.ts`, `src/verifier.ts` (verdict), `src/journal.ts` (SQLite), `src/sandbox.ts` (Docker), `src/lock.ts` (one orchestrator per data folder).
- `src/accounts.ts` — the account pool. `src/adapter.ts` — the provider boundary. `src/adapters/` — the only provider-specific code.
- `config/settings.yaml` — limits, account pool pause, model tiers, sandbox network allowlist, gate steps. `roles/*.yaml` — roles as data. `schemas/` — role result schemas.
- `docker/agent/` — the sandbox image (`npm run agent-image`). `docker/proxy/` — the allowlist proxy of the sandbox network.
- `test/` — integration tests on real beads, git and Docker with a scripted agent.

## Source of truth

- `docs/forge-platform-spec-v1.md` — WHAT: requirements (`FR-n`, `NFR-n`), Definition of Done, risks.
- `docs/forge-technical-design-v1.md` — HOW: repositories, branches, roles, gates, formats, build stages.

Read the relevant section before working on a topic. Do not restate their content here or in code comments; link to it.

- Code and docs must agree. If a change contradicts a doc, stop and say so; never diverge silently.
- The two docs must agree with each other. A change in one means checking the other.
- Cite requirement codes (`FR-19`) in commits and PRs that implement them.
- Use the terms from spec section 2 exactly (run, ticket, epic, gate, role, pitfall, signal, project profile). No synonyms.

## Language

- Chat with the user: Russian.
- Code, comments, commits, docs, this file: English. `README.ru.md` mirrors `README.md`; change both together.

## How to work

### 1. Think before coding

- State assumptions. If unsure, ask instead of guessing.
- Several interpretations: present them, do not pick one silently.
- A simpler way exists: say so, push back.
- Mark anything not verified as an assumption, in the docs' style: `(proposed)` for numbers, `(to verify)` for facts.

### 2. Simplicity first

- Minimum code that solves the current build stage. Nothing for later stages, V1.1 or V2.
- No abstractions for single-use code, no configurability nobody asked for.
- Exception, required by the spec: the provider adapter boundary and the stack-agnostic core. Those are not speculative.

### 3. Surgical changes

- Touch only what the task needs. Match the existing style.
- Do not refactor, reformat or "improve" neighbouring code or prose.
- Remove only what your own change made unused. Mention other dead code, do not delete it.

### 4. Goal-driven execution

- Turn the task into a check that can fail: a test, a command, an acceptance test from spec 9.1.
- Loop until the check passes. Report what was verified and what was not.
- Never weaken a check to pass it (the platform forbids it for its agents, FR-22; the same applies here).

## Engineering practices

- **Vertical slices.** Build a thin end-to-end path first, then widen. Each build stage in design 12.3 ends with a working result; keep it that way.
- **TDD.** One failing test, minimal code to pass, refactor. Test behaviour through public interfaces, not implementation details.
- **Deep modules.** Small interface, large implementation. Prefer a few deep modules over many shallow ones.
- **Feedback loops.** Typecheck, tests and lint run before a task is reported as done.
- **Small steps.** One task fits in one session and one reviewable diff.

## Architecture invariants

Breaking one of these is a design change: stop and ask.

- Provider-specific code lives only in the provider adapter (FR-26, NFR-5).
- The core knows nothing about a product's language, framework or stack (NFR-4).
- The orchestrator owns the outer loop and all state; state lives in git and the data folder, never only in process memory (FR-1, FR-2).
- Roles, specializations, rules and reason codes are data, not code (FR-28).
- Restrictions are enforced by the environment, not by prompt text (FR-29).
- Numbers marked `(proposed)` live in settings, never hardcoded (spec 6).
- Secrets never reach git, logs, prompts or reports (NFR-6).

## Plans and reports

- Be concise. Lead with the result.
- End every plan with a list of unresolved questions, if any.
- Say plainly what failed or was skipped.

## Git

Git flow, the same model Forge applies to products (design section 2):

| Branch | From | Merges into | How |
|---|---|---|---|
| `main` | | | Releases only. Every merge is tagged `vX.Y.Z`; projects pin this version (FR-43) |
| `dev` | `main` | | Integration branch. Always green: typecheck and tests pass |
| `feature/<topic>`, `fix/<topic>` | `dev` | `dev` | Pull request, squash merge |
| `release/<version>` | `dev` | `main` and `dev` | Pull request, merge commit, then the tag |
| `hotfix/<topic>` | `main` | `main` and `dev` | Pull request, merge commit, then the tag |

- Never commit directly to `main` or `dev`. Never force-push them.
- The flow is enforced, not just described: git hooks in `.githooks/` (enabled by `npm install`) refuse wrong branches and direct pushes. Never bypass them: no `--no-verify`, no editing or disabling hooks, no changing `core.hooksPath`. If a hook stops you, the action is wrong, not the hook.
- This applies to every agent and subagent working in this repository. When delegating work, pass these rules on.
- Start every task on a new branch from an up-to-date `dev`.
- Commit and push only when asked. Merging a pull request is the user's decision.
- Small commits, imperative subject, requirement codes in the body.

## Commands

- `npm install` — dependencies.
- `npm run typecheck` — types.
- `npm test` — all tests (about 8 minutes: each test creates a real beads database, and one waits for a real 5-minute beads lease to run out). One file: `node --test test/<name>.test.ts`.
- `npm run agent-image` — builds the sandbox image; needed before a real run and after changing `docker/agent/`.
- `npm run forge -- run --service <service repo> --data <data dir> --epic <beads epic id>` — a run with the real Claude executor. Needs a subscription token per account in `<data dir>/accounts/<id>.token` (permissions 600).

Run typecheck and tests before reporting a task as done. No linter is configured yet. CI (`.github/workflows/ci.yml`) runs the same two commands on every pull request into `dev` and `main`; a red check blocks the merge.
