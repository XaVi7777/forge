# Forge

**English** · [Русский](README.ru.md)

Forge is a platform for autonomous software development. It takes a product's PRD, requirements specification and design mockups, and builds the product from scratch: it audits the input, splits the work into 100-150 tickets, runs on its own for 3-4 days and delivers verified code as pull requests.

A human takes part at two points: approving the plan before the run and accepting the result after it.

> **Status: early development.** The specification and the technical design are written. The orchestrator takes several tickets at a time from the queue through an executor, the ticket gate, a verifier and the merge queue to a merged commit; planning, Linear and the later gates are ahead. It has been tested with a scripted agent only, not yet with a real agent in the container. Forge is the working name.

## Why

AI agents write code well on the scale of one task and badly on the scale of one product: they lose context, agree with their own tests, weaken checks to get a green build, and stop when a limit runs out. Forge moves everything that must not depend on an agent's goodwill out of the agent:

- **The outer loop belongs to a program, not to an agent.** The orchestrator owns the ticket queue, the state, the budgets and the merges. An agent gets one ticket and returns one result.
- **Done is proven, not claimed.** A ticket is closed only when every item of its Definition of Done is confirmed automatically.
- **Restrictions are enforced by the environment.** Git permissions, a sandbox and CI, not the text of a prompt.
- **The author does not check their own work.** E2e tests are written from the acceptance criteria before the code; a separate verifier with a clean context gives the verdict.

## How a run works

```mermaid
flowchart LR
  In["PRD, specification,<br/>mockups"] --> G1["1. Input audit"]
  G1 --> G2["2. Plan<br/>(human approves)"]
  G2 --> G3["3. Scaffold"]
  G3 --> G4["4. E2e before code"]
  G4 --> G5["5. Ticket"]
  G5 --> G6["6. Verification"]
  G6 --> G7["7. Merge queue"]
  G7 -->|next ticket| G5
  G7 --> G8["8. Epic regression<br/>and QA"]
  G8 --> G9["9. Acceptance<br/>(human accepts)"]
  G9 --> G10["10. Release<br/>(human)"]
```

1. **Input audit.** The researcher checks the documents for completeness and contradictions. Questions go to people before the run, not in the middle of it.
2. **Plan.** The architect-planner prepares the architecture, the data model, API contracts, Gherkin scenarios and the ticket graph. A human approves the plan.
3. **Scaffold.** A walking skeleton is created in empty repositories; every command of the project profile really passes.
4. **E2e before code.** QA writes end-to-end tests from the scenarios. They must fail before the implementation.
5. **Ticket.** An executor implements one ticket in its own branch, worktree and container.
6. **Verification.** A separate agent checks the diff against the acceptance criteria.
7. **Merge queue.** Rebase, repeat checks, one squash commit into the epic branch.
8. **Epic.** Full regression, database invariants, mutation tests, exploratory QA in a real browser.
9. **Acceptance.** A set of linked pull requests and a run report for a human.
10. **Release.** Done by a human in V1.

## Main parts

| Part | What it does |
|---|---|
| Orchestrator | Drives the run: scheduler, merge queue, budgets, escalations, reports. Knows nothing about the AI provider or the product's stack |
| Provider adapter | The only place with provider-specific code. V1 runs Claude Code in headless mode |
| Account pool | Subscriptions and API keys. When limits run out the run pauses and resumes by itself |
| Role agents | Researcher, architect-planner, plan reviewer, QA, executor, verifier, analysis agent. Roles are described as data |
| Beads | Agent-level tickets and their dependencies |
| Linear | Features, statuses, daily summaries and all questions to people |
| Rules, skills, pitfalls | Agent knowledge in git, in layers: platform, stack, project, module |

Forge also improves itself: recurring failure reasons become project pitfalls during the run, and after the run the analysis agent proposes rule changes as a pull request that a human accepts.

## V1 scope

In scope: a greenfield start, several repositories of one product, the full ten-gate pipeline, a run of up to 96 hours that survives restarts, local launch in Docker Compose, one provider (Claude).

Out of scope: existing codebases, mobile apps, a second provider, generating the PRD, production release.

V1 is trialled on the "Modul Steel" project, an ERP on React + Next.js and NestJS, in three control runs: 10-20 tickets, 40-60 tickets, 100-150 tickets.

## Documents

| Document | What is inside |
|---|---|
| [Platform specification](docs/forge-platform-spec-v1.md) | What Forge must do: scope, terms, functional and non-functional requirements, Definition of Done, risks, open questions |
| [Technical design](docs/forge-technical-design-v1.md) | How it is built: repositories, branches, roles, ticket workflow, gates, file formats, build stages |

## Roadmap

| Stage | What is built | Result |
|---|---|---|
| 0 | Manual checks: beads sync, subscription limits, headless login, provider terms | A go, or a change of design |
| 1 | Orchestrator skeleton: one executor, ticket gate, event journal, restart recovery | One ticket closes by itself |
| 2 | Verifier, merge queue, parallel agents, account pool | 10 tickets in parallel |
| 3 | Planning roles, Gherkin, scaffold, e2e before code | From documents to an approved plan |
| 4 | Linear integration, budgets | Control run A |
| 5 | Several repositories, QA in a browser, mutation and invariant gates, pitfalls | Control run B |
| 6 | Reference tasks, rule improvement loop, hardening | Control run C |

Current stage: **2** (built, awaiting a run with a real agent).

## Running

Requires Node 24, git, [beads](https://github.com/gastownhall/beads) 1.4 and Docker. Tests need only these and an internet connection.

```
npm install
npm test
```

A real run also needs the sandbox image and a Claude subscription token. Create the token with `claude setup-token` and save it to `<data dir>/accounts/<id>.token` with permissions 600, for example `claude.token`. Every such file is one account of the pool; add a file to add an account.

```
npm run agent-image
npm run forge -- run --service <service repo> --data <data dir> --epic <beads epic id>
```
