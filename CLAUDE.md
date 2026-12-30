# Forge

Platform for autonomous software development: an orchestrator drives AI agents through a ten-gate pipeline from PRD to pull requests. This repository is the **platform repository**.

State: build stages 2, 2a (knowledge base), 2c (planner) and 2d (`forge watch`) of design 12.3 are built (release 0.5.0); stage 2b (posts of the agents themselves) is next. Update this paragraph when that changes.

- Works: several tickets at a time (`limits.parallel`), each through the executor and the merge queue (gate 7), one commit per ticket, with `tickets.review` also gates 5 and 6; the finished epic as a whole (gate 8, `src/epic.ts`): commands, requirements, security, look against the mockups (`design` in the profile), findings become tickets; event journal; restart recovery through beads leases; a Docker sandbox with a network allowlist (design 12.1); an account pool that waits for limit resets (design 11.2, section 5); one orchestrator per data folder; product documents from Linear, the service repository or another git repository as agent input (design 9.1).
- Verified with a real agent (2026-12-22): a four-ticket epic, every ticket closed on the first attempt; on Windows 11 with Docker Desktop (2026-12-25), a three-ticket epic with the same result, and (2026-12-28) two tickets whose answers were only in ADRs from Linear: agents opened just the ADR each ticket needed, by its `doc:` label or by the index. Returns, verifier rejections, merge conflicts, limit pauses, restarts and a change of documents during a run are verified only by tests with a scripted agent.
- `forge plan` splits a Linear feature into tickets and writes them to beads after a human approves (design section 6); run with a real agent on one feature (2026-12-28), that plan was not yet implemented.
- `forge watch` chooses features in Linear itself, plans and runs them, asks and reports in the feature, merges the checked epic into `dev` through a pull request (design 9.4); verified by tests with a scripted agent, a fake Linear and a fake GitHub; with a real agent only the choice among the real issues (2026-12-28).
- Not built: input audit, plan reviewer, Gherkin scenarios, scaffold, posts of agents (design 9.2), branch protection for product repositories, scheduler ceilings (FR-10, FR-11), e2e scenarios, core rules, skills and pitfalls as agent input, product secrets, per-agent databases and ports.

Stack: TypeScript on Node 24, run directly (type stripping, so erasable syntax only and `.ts` in imports). Built-in `node:test` and `node:sqlite`; the only runtime dependency is `yaml`. Tickets live in beads (`bd` CLI, version 1.4.0). Agents run on Claude subscriptions only, no API keys.

## Layout

- `src/orchestrator.ts` — the outer loop. `src/tracker.ts` (beads), `src/workspace.ts` (git), `src/gate.ts`, `src/verifier.ts` (verdict), `src/journal.ts` (SQLite), `src/sandbox.ts` (Docker), `src/lock.ts` (one orchestrator per data folder).
- `src/watch.ts` — `forge watch`: from feature to feature without a human. `src/github.ts` — push and pull requests. `src/call.ts` — an agent call outside tickets.
- `src/planner.ts` — a feature into an epic, for `forge plan` and `forge watch`.
- `src/knowledge.ts` — the product documents of each role. `src/linear.ts` — the Linear API. `src/env.ts` — keys from `.env` of the data folder; `.env.example` lists them.
- `src/accounts.ts` — the account pool. `src/adapter.ts` — the provider boundary. `src/adapters/` — the only provider-specific code.
- `config/settings.yaml` — limits, account pool pause, model tiers, sandbox network allowlist, gate steps. `roles/*.yaml` — roles as data. `rules/stacks/` — rules of a stack for every product that names it. `schemas/` — role result schemas.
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
- Code, comments, commits, docs, this file: English.
- `README.md` is the detailed user guide and `README.ru.md` mirrors it section by section. Change both together, and update them in the same pull request as any change to behaviour, settings, commands, messages or limitations they describe.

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
- Commit and push only when asked. Merging a pull request is the user's decision unless the user has delegated it; a delegation covers pull requests into `dev` with a green check, not releases into `main`.
- A release: `release/<version>` from `dev`, the version in `package.json`, a pull request into `main` (merge commit), the tag `v<version>` on that merge, then a pull request of the same branch into `dev`.
- Small commits, imperative subject, requirement codes in the body.

## Commands

- `npm install` — dependencies.
- `npm run typecheck` — types.
- `npm test` — all tests (7-8 minutes locally, about 6 in CI: each test creates a real beads database, and one waits for a real 5-minute beads lease to run out). One file: `node --test test/<name>.test.ts`.
- `npm run agent-image` — builds the sandbox image; needed before a real run and after changing `docker/agent/`.
- `npm run forge -- watch --service <service repo> --data <data dir>` — works through the features of the Linear team until stopped. It spends the subscription, writes to Linear and merges into `dev` on GitHub without asking.
- `npm run forge -- run --service <service repo> --data <data dir> --epic <beads epic id>` — a run with the real Claude executor. Needs a subscription token per account, `ACCOUNT_TOKEN_<id>` in `<data dir>/.env` (permissions 600).

Run typecheck and tests before reporting a task as done. No linter is configured yet. CI (`.github/workflows/ci.yml`) runs the same two commands on every pull request into `dev` and `main`; a red check blocks the merge.

## Parallel work with subagents

- One subagent per task, each in its own git worktree and its own `feature/*` branch from an up-to-date `origin/dev`. A fresh worktree needs `npm install`.
- Split tasks by files. Two subagents must not edit the same module; `src/orchestrator.ts` takes one task at a time. Name the off-limits files in each brief.
- Subagents commit locally and do not push or open pull requests. The lead reviews the diff, rebases onto `dev`, runs the tests, pushes and opens the pull request.
- A brief states the goal, the design and spec sections to read, what is out of scope, the tests expected first (TDD), and asks for a report of what was and was not verified.
- Remove a subagent's worktree after its branch is merged.

## Real runs and secrets

- A real run needs a data folder outside this repository (the user's is `~/forge-data`) with the keys in `.env` (template: `.env.example`).
- Never print, read into the conversation, copy or commit a token. Never open the `.env` of a data folder; check a key only by its file's permissions, its length and type prefix.
- A real run spends the user's subscription limit: keep trial epics small and say what a run will do before starting it.
- Results of a run stay in the data folder; `forge watch` also pushes the epic branch to the product's repository on GitHub and merges it into `dev` through a pull request. Forge never writes to `main`.
