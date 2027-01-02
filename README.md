# Forge

**English** · [Русский](README.ru.md)

Forge is a platform for autonomous software development. It takes a product's PRD, requirements specification and design mockups, and builds the product from scratch: it audits the input, splits the work into 100-150 tickets, runs on its own for 3-4 days and delivers verified code as pull requests.

A human takes part at two points: answering the questions only people can answer, and releasing `dev` into `main`.

> **Status: early development, build stage 2 of 6.** Started once, Forge can choose a feature in Linear, split it into tickets, turn them into merged, checked commits, ask its questions in Linear, check the finished feature as a whole and merge it into `dev`. The way from Linear to the merge as a whole has been tried only in automated tests. It cannot yet audit the input documents or try the product as a user would, with its data. See [What works today](#what-works-today). Forge is the working name.

## Contents

- [Why](#why)
- [How a full run works](#how-a-full-run-works)
- [What works today](#what-works-today)
- [Main parts](#main-parts)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [What happens to a ticket](#what-happens-to-a-ticket)
- [Where the results are](#where-the-results-are)
- [Stopping, restarting and limits](#stopping-restarting-and-limits)
- [Configuration](#configuration)
- [Keys](#keys)
- [Product documents](#product-documents)
- [The sandbox](#the-sandbox)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [V1 scope](#v1-scope)
- [Roadmap](#roadmap)
- [Documents](#documents)

## Why

AI agents write code well on the scale of one task and badly on the scale of one product: they lose context, agree with their own tests, weaken checks to get a green build, and stop when a limit runs out. Forge moves everything that must not depend on an agent's goodwill out of the agent:

- **The outer loop belongs to a program, not to an agent.** The orchestrator owns the ticket queue, the state, the budgets and the merges. An agent gets one ticket and returns one result.
- **Done is proven, not claimed.** A ticket is closed only when every item of its Definition of Done is confirmed automatically.
- **Restrictions are enforced by the environment.** Git permissions, a sandbox and CI, not the text of a prompt.
- **The author does not check their own work.** E2e tests are written from the acceptance criteria before the code; a separate verifier with a clean context gives the verdict.

## How a full run works

This is the target pipeline of V1: ten gates from documents to a release. Gates 5-7 are built, gates 2, 8 and 9 in part; the rest is ahead.

```mermaid
flowchart LR
  In["PRD, specification,<br/>mockups"] --> G1["1. Input audit"]
  G1 --> G2["2. Plan<br/>(human answers questions)"]
  G2 --> G3["3. Scaffold"]
  G3 --> G4["4. E2e before code"]
  G4 --> G5["5. Ticket"]
  G5 --> G6["6. Verification"]
  G6 --> G7["7. Merge queue"]
  G7 -->|next ticket| G5
  G7 --> G8["8. Epic regression<br/>and QA"]
  G8 --> G9["9. Acceptance<br/>(merge into dev)"]
  G9 --> G10["10. Release<br/>(human)"]
```

1. **Input audit.** The researcher checks the documents for completeness and contradictions. Questions go to people before the run, not in the middle of it.
2. **Plan.** The architect-planner prepares the architecture, the data model, API contracts, Gherkin scenarios and the ticket graph. A plan without blocking questions starts at once.
3. **Scaffold.** A walking skeleton is created in empty repositories; every command of the project profile really passes.
4. **E2e before code.** QA writes end-to-end tests from the scenarios. They must fail before the implementation.
5. **Ticket.** An executor implements one ticket in its own branch, worktree and container.
6. **Verification.** A separate agent checks the diff against the acceptance criteria.
7. **Merge queue.** Rebase, repeat checks, one commit into the epic branch.
8. **Epic.** Full regression, database invariants, mutation tests, exploratory QA in a real browser.
9. **Acceptance.** A set of linked pull requests, merged into `dev` by Forge when everything is green.
10. **Release.** Done by a human in V1.

## What works today

| Gate or part | State |
|---|---|
| 1. Input audit | Not built (stage 3) |
| 2. Plan | **Works in part**: the planner splits one Linear feature into tickets, Forge checks the plan and starts it, or asks its blocking questions. No plan reviewer, Gherkin scenarios, contracts or data model yet (stage 3). Tried with a real agent on one feature (2026-12-28) |
| 3. Scaffold | Not built (stage 3) |
| 4. E2e before code | Not built (stage 3) |
| 5. Ticket | **Works.** Executor in a container, then the project's own check commands |
| 6. Verification | **Works**, on the ticket and its diff; off by default, because the epic is reviewed as a whole. Related e2e scenarios and pitfalls are not verifier input yet |
| 7. Merge queue | **Works.** Rebase onto the fresh epic branch, repeat checks, one commit per ticket. E2e scenarios are not re-run yet |
| 8. Epic | **Works in part**: the project's commands, a check against the requirements and a security review; a comparison with the mockups in a browser; findings become tickets. No e2e, invariants or mutation tests yet |
| 9. Acceptance | **Works**: pull request and merge into `dev`; tried with a stand-in for GitHub only |
| 10. Release | Done by a human |
| Parallel tickets | **Works**, up to 4 at a time by default |
| Restart recovery | **Works.** A killed run continues from the ticket statuses |
| Account pool and limits | **Works** with a scripted agent; a really exhausted subscription has not been observed yet |
| Sandbox with a closed network | **Works** |
| Product documents (ADR, PRD, contracts) for agents | **Works**: read from Linear or the service repository. Tried with a real agent on two tickets and seven ADRs from Linear (2026-12-28) |
| `forge watch`: choosing features in Linear, questions, statuses, pull requests | **Built**, checked by tests with a scripted agent and stand-ins for Linear and GitHub. With a real agent and real issues only the choice of a feature was tried (2026-12-28) |
| Posts of the agents themselves, daily summaries, commands in Linear | Not built |

What has been verified with a real agent: on 2026-12-22 a four-ticket epic of a toy Node.js library (three independent tickets and one depending on two of them) was closed in 2 minutes 12 seconds, every ticket on the first attempt, with Claude Sonnet as the executor and Claude Opus as the verifier, all in containers with the closed network. Returns, verifier rejections, merge conflicts and limit pauses are covered only by automated tests with a scripted agent.

## Main parts

| Part | What it does | Where |
|---|---|---|
| Orchestrator | Drives the run: takes tickets, starts agents, runs gates, merges, recovers after a restart. Knows nothing about the AI provider or the product's stack | `src/orchestrator.ts` |
| Provider adapter | The only place with provider-specific code. V1 runs Claude Code in headless mode | `src/adapter.ts`, `src/adapters/claude.ts` |
| Account pool | Subscription accounts, one key each. Pauses an account on a limit, excludes one with a rejected token | `src/accounts.ts` |
| Sandbox | One throwaway Docker container per agent call or check command, with a network allowlist | `src/sandbox.ts`, `docker/` |
| Tracker | Tickets and dependencies in beads. Only the orchestrator writes to it | `src/tracker.ts` |
| Workspace | Git: a clone per repository, a worktree and branch per ticket, the merge queue | `src/workspace.ts` |
| Gates | The project's check commands, the verifier's verdict, the check of the whole epic | `src/gate.ts`, `src/verifier.ts`, `src/epic.ts` |
| Watcher | Goes from feature to feature without a human: chooses, plans, runs, asks, hands over | `src/watch.ts`, `src/github.ts` |
| Planner | Turns a Linear feature into a plan, checks it, writes the accepted one to beads | `src/planner.ts` |
| Knowledge base | The product documents of each role: reads them, keeps a snapshot, notices changes | `src/knowledge.ts`, `src/linear.ts` |
| Journal | Every agent call and gate result in SQLite | `src/journal.ts` |
| Roles | Executor, planner, product manager, epic verifier, security reviewer and ticket verifier described as data: goal, the condition to work for, model tier, tools, instructions | `roles/*.yaml`, `schemas/` |
| Settings | Limits, model tiers, sandbox, gate steps | `config/settings.yaml` |

Planned and not built yet: the other four roles (researcher, plan reviewer, QA, analysis agent), daily summaries in Linear, and the core rules, skills and pitfalls with the self-improvement loops.

These repositories and folders take part in a run:

- **Platform repository** — this one. The orchestrator, roles, settings.
- **Product service repository** — a small git repository per product with the beads database (tickets) and the project profile `product.yaml`.
- **Code repositories** — the product's code. Forge works in its own clone; `forge watch` pushes the branch of a finished feature and merges it into `dev` through a pull request, never into `main`.
- **Data folder** — a folder on the machine for one product's runs: account tokens, clones, working copies, the journal, logs. Not a git repository.

## Requirements

| What | Version | Why |
|---|---|---|
| macOS, Linux or Windows | | Development runs on macOS; CI runs on Linux and, without the sandbox, on Windows. See [Windows](#windows) |
| Node.js | 24 | Forge runs TypeScript directly, without a build step |
| git | any recent | Clones, worktrees, merges |
| [beads](https://github.com/gastownhall/beads) (`bd`) | 1.4.0 | Tickets. `brew install beads`, or the release archive (on Windows: the zip, with `bd.exe` on `PATH`) |
| Docker | 29 was used | Agents and checks run in containers |
| Claude Code (`claude`) | 2.1.35x | Only to create a subscription token; agents use the copy inside the image |
| A Claude subscription | | Agents run on subscriptions, not API keys |
| Internet | | The agent reaches the npm registry, Prisma engines, GitHub and the Anthropic API |

Docker memory: every container is capped at 4 GB and up to four tickets run at once by default. Forge takes fewer at a time if Docker has less memory than that (with 12 GB two) and says so at the start. For four, give Docker a little more than 16 GB.

### Windows

Forge runs on Windows directly, in PowerShell or any other terminal; WSL is not required. The commands of this guide are the same, with Windows paths.

- Install Node.js 24, [Git for Windows](https://git-scm.com/download/win), `bd.exe` from the beads release zip, and Docker Desktop with the WSL 2 backend (Linux containers, the default).
- Agents and checks still run in Linux containers, so a product's commands in `product.yaml` are Linux shell commands on every machine.
- The key file `.env` needs no `chmod`: Windows has no permission bits, and Forge does not check them there. Keep the data folder inside your user folder, which other users cannot read.
- Verified on Windows 11 with Docker Desktop: the sandbox tests, and on 2026-12-25 a run with a real agent (the three-ticket example of this guide, every ticket closed on the first attempt). CI checks on Windows everything except the containers, which its Windows machines cannot run, so after changing the sandbox run `node --test test/sandbox.test.ts` on a Windows machine.
- For a product with many dependencies run Forge under WSL 2: a container writes small files to a Windows folder about 100 times slower. In a monorepo with 541 packages `pnpm install` did not finish in 400 seconds from a Windows folder and took 177 seconds from the Linux file system of WSL (2026-12-28).
- Under WSL 2 Forge behaves as on Linux. Keep the data folder in the Linux file system (for example `~/forge-data`), not under `/mnt/c`: permissions do not hold there and the key file is refused.

## Installation

```
git clone https://github.com/XaVi7777/forge.git
cd forge
npm install          # dependencies; also enables the git hooks of this repository
npm run agent-image  # builds the sandbox image forge-agent:9 (about 2 GB, with a browser)
```

Check the installation (about 7 minutes; needs Docker running and internet):

```
npm run typecheck
npm test
```

## Quick start

The example builds a tiny Node.js library with three tickets. Paths are examples; any folders work.

### 1. Create a data folder and add an account

All keys live in one file, `.env` in the data folder. Copy the template from the Forge repository; it says where to get every key:

```
mkdir -p ~/forge-data
cp .env.example ~/forge-data/.env
chmod 600 ~/forge-data/.env     # not needed on Windows
claude setup-token              # prints a token that starts with sk-ant-oat01-
```

Run `claude setup-token` in an ordinary terminal window: it opens a browser to log in and then prints the token. Open `~/forge-data/.env` in an editor and put the whole token, as one line, after `ACCOUNT_TOKEN_claude=`.

On Windows, in PowerShell:

```
mkdir $HOME\forge-data
Copy-Item .env.example $HOME\forge-data\.env
claude setup-token
notepad $HOME\forge-data\.env
```

Every line `ACCOUNT_TOKEN_<id>=<token>` is one account; `<id>` is the account id in the journal (letters, digits and `_`). Forge refuses a key file that other users can read. A variable set in the environment wins over the file. Keys never go to git, logs, prompts or reports.

### 2. Prepare the code repository

Any git repository with a `dev` branch. For the example:

```
mkdir -p ~/toy/code && cd ~/toy/code
git init -b dev
cat > package.json <<'EOF'
{ "name": "toy-calc", "version": "0.0.1", "type": "module", "private": true, "scripts": { "test": "node --test" } }
EOF
echo "# toy-calc" > README.md
git add -A && git commit -m init
```

### 3. Create the product service repository

```
mkdir -p ~/toy/service && cd ~/toy/service
git init && git commit --allow-empty -m init
bd init -p toy --skip-agents --skip-hooks
```

`-p toy` is the prefix of ticket ids (`toy-a1b`). The two `--skip` flags keep beads from installing its own agent instructions and git hooks: agents never touch beads, only the orchestrator does.

### 4. Write the project profile

`~/toy/service/product.yaml` says where the code is and how to check it:

```yaml
repos:
  - id: app                       # used in paths and in the ticket label repo:app
    url: /Users/me/toy/code       # a local path or a git URL the machine can clone
    commands:                     # all optional; the ticket gate runs those that exist, in this order
      install: "npm ci"
      build: "npm run build"
      typecheck: "npm run typecheck"
      lint: "npm run lint"
      test: "npm test"
    packages: "pnpm fetch"        # optional, pnpm only: downloads the packages once for all containers, see The sandbox
    stacks: [web]                 # optional: whose rules agents get, folders of rules/stacks/ in Forge
    design:                       # optional: for a repository with a user interface
      mockups: design             # the folder of the approved mockups, HTML files, in the repository
      start: "npm start"          # serves the built product
      url: "http://localhost:3000"
      paths: [web]                # optional: the folders of the interface; tickets that change them are compared at once
budgets:
  ticket_minutes: 60              # optional: time budget of one attempt
```

For the example leave only `test: "npm test"` in `commands` and no `packages`, `stacks` or `design`. The commands run inside the sandbox container, in the ticket's working copy.

### 5. Write the plan and load it into beads

A plan is a JSON graph: one epic, its tickets, and the dependencies between them. `~/toy/plan.json`:

```json
{
  "nodes": [
    { "key": "epic", "title": "Toy calculator", "type": "epic" },
    { "key": "add", "title": "Add function add(a, b)", "type": "task", "parent_key": "epic", "labels": ["repo:app"],
      "description": "Create src/add.js exporting a named function add(a, b) that returns the sum of two numbers. It must throw a TypeError if either argument is not a finite number.",
      "acceptance_criteria": "src/add.js exports add; add(2, 3) === 5; add('2', 3) throws TypeError; unit tests in test/add.test.js cover both; npm test passes." },
    { "key": "mul", "title": "Add function multiply(a, b)", "type": "task", "parent_key": "epic", "labels": ["repo:app"],
      "description": "Create src/multiply.js exporting a named function multiply(a, b) that returns the product of two numbers. It must throw a TypeError if either argument is not a finite number.",
      "acceptance_criteria": "src/multiply.js exports multiply; multiply(4, 5) === 20; multiply(NaN, 1) throws TypeError; unit tests in test/multiply.test.js cover both; npm test passes." },
    { "key": "calc", "title": "Add calculate(op, a, b)", "type": "task", "parent_key": "epic", "labels": ["repo:app"],
      "description": "Create src/calculate.js exporting calculate(op, a, b) where op is 'add' or 'multiply'; it must delegate to the existing add and multiply functions and throw a RangeError for an unknown op.",
      "acceptance_criteria": "calculate('add', 2, 3) === 5; calculate('multiply', 4, 5) === 20; calculate('pow', 1, 1) throws RangeError; unit tests in test/calculate.test.js; npm test passes." }
  ],
  "edges": [
    { "from_key": "calc", "to_key": "add", "type": "blocks" },
    { "from_key": "calc", "to_key": "mul", "type": "blocks" }
  ]
}
```

- `key` is a name used only inside this file.
- `labels: ["repo:<id>"]` names the repository of the ticket. It can be left out when the profile has one repository.
- An edge `{ "from_key": "calc", "to_key": "add" }` means that `calc` waits for `add` to be closed.
- The executor sees the title, the description and the acceptance criteria. The epic verifier judges the result against the same criteria, so write them as things that can be checked.

Load it:

```
cd ~/toy/service
bd create --graph ~/toy/plan.json --json
```

The answer lists the real ids, for example `"epic": "toy-hxn"`. `bd swarm validate <epic id>` checks the graph for cycles.

**Or let Forge write the tickets.** If the feature is an issue in Linear, the planner splits it into tickets. It reads the feature, the product documents given to the role `planner` in `product.yaml` ([Product documents](#product-documents)) and the code, and needs `LINEAR_API_KEY` ([Keys](#keys)):

```
npm run forge -- plan --service ~/toy/service --data ~/forge-data --feature TOY-1
npm run forge -- plan --service ~/toy/service --data ~/forge-data --feature TOY-1 --remarks "No export to Excel in this feature"
npm run forge -- plan --service ~/toy/service --data ~/forge-data --feature TOY-1 --approve
```

1. The first command prints the plan: questions, what is left out, assumptions, tickets with acceptance criteria. It is one call of the `strong` model, more if Forge finds mistakes in the plan and sends it back. Nothing is written to beads.
2. `--remarks` answers the questions or asks for changes, as many times as needed. Every remark stays in force.
3. `--approve` creates the epic with its tickets in beads and prints its id for the next step. A plan with a blocking question cannot be approved, and a feature gets one epic only.

The last plan is in `plans/` of the data folder. Read it before approving: agents build what the tickets say.

### 6. Run

```
cd ~/path/to/forge
npm run forge -- run --service ~/toy/service --data ~/forge-data --epic toy-hxn
```

| Option | Meaning |
|---|---|
| `--service` | The product service repository: beads and `product.yaml` |
| `--data` | The data folder. One product per data folder; one orchestrator per data folder at a time |
| `--epic` | The beads id of the epic to work on |
| `--knowledge` | `accept` or `keep`: the answer when the product documents have changed. See [Product documents](#product-documents) |

The log shows every ticket step, and the last line is the result:

```
2026-12-22T07:13:06.938Z toy-2hg in progress: Add function add(a, b) (attempt 1)
2026-12-22T07:13:28.498Z toy-2hg in review (attempt 1)
2026-12-22T07:13:46.206Z toy-2hg accepted, in the merge queue
2026-12-22T07:13:49.372Z toy-2hg closed
...
Stopped (idle): 3 closed, 0 blocked
```

### 7. Look at the result

```
git -C ~/forge-data/repos/app log --oneline epic/toy-hxn
```

One commit per ticket on the branch `epic/<epic id>`, in Forge's own clone. Your code repository is untouched; to take the result, fetch that branch from the clone:

```
cd ~/toy/code
git fetch ~/forge-data/repos/app epic/toy-hxn:epic/toy-hxn
```

### 8. Or start it once and let it work

`forge watch` does steps 5-7 by itself, feature after feature. Name the Linear team in `product.yaml`, by the letters its issues begin with:

```yaml
linear:
  team: TOY
  statuses: { in_progress: "In Progress", acceptance: "In Review", done: "Done" }   # optional; these are the defaults
  customer_label: "Question to the customer"   # optional: questions to the customer become issues with this label
```

Next to it, `owners.yaml` says who gets questions, by their display names in Linear. The areas are yours to name; the agents choose among them:

```yaml
default: ivan
areas:
  customer: artem
  infrastructure: ivan
```

It needs `LINEAR_API_KEY` with the right to write and, if the code is on GitHub, `GITHUB_TOKEN` ([Keys](#keys)). Then:

```
npm run forge -- watch --service ~/toy/service --data ~/forge-data [--poll 30]
```

1. Once a minute (`--poll <seconds>`, or `FORGE_POLL_SECONDS` in `.env`; 5 or more) it looks at the issues of the team that nobody has started. It skips those blocked by an unfinished issue and those assigned to another person. An agent picks the next one that is development work, or none; no label is needed. What is left of a merged feature ("Finish ...") comes before new ones. The agent also judges every blocker with its comments. If a feature could start but for a blocker, Forge acts on the blocked issue: a settled blocker - it asks to close it or remove the link; a decision of the team - it proposes a solution; an answer of the customer - it creates an issue to them. It never removes a link itself.
2. The planner splits it into tickets. It settles technical questions itself and asks a blocking one only where a wrong guess could not be corrected later or concerns money, law, personal data or access. **You do not approve the plan**: without blocking questions Forge publishes it as a comment and starts. Tickets, assumptions and what is left out are folded in the comment: open them to check. The planner reads the description and the comments of the issue; the last word of a person counts. Once Forge has started, it does not read replies to this comment: ask for a change in a new issue. The issue is In Progress from the moment Forge chose it, also while it waits for answers.
3. Questions come as a comment in the issue. **Reply in the thread of that comment**; a separate comment is not read. Forge continues about a minute after your last reply, and works on other features meanwhile. A question only the customer can answer becomes an issue of its own, assigned to the person of its area: write the answer there as a comment and close it. Forge asks the same way when tickets fail for good or the product documents change.
4. When all tickets are closed, Forge checks the feature as a whole ([below](#what-happens-to-a-ticket)) and fixes what it finds. Then **it merges it into `dev` without you**, through a pull request, once the workflows of the repository are green (those that do not run on such a pull request are not waited for), and moves the issue to Done. `main` is never touched. If a workflow fails or there is no `dev`, the pull request waits for you and the issue is In Review. Once everything is in `dev`, Forge removes what the epic leaves behind: its branch on GitHub and in the clone, the working copies, its logs and `evidence/`. The journal and the tickets stay. A branch with commits that are not in `dev` is never removed.

To keep an issue from Forge, assign it to somebody else or mark it as blocked by another one. If a feature needs the code of another, mark it as blocked by that one. Without the mark Forge judges by the texts: it does not take a feature that needs the code of one it has started and not merged yet.

If a person should review every feature after the merge, set `done: "In Review"` in `statuses`: Forge merges the feature, moves it there, and you move it to Done. Forge does not wait for that: a feature it merged no longer blocks others, because its code is in `dev`. If you send it back to another unfinished status, the features it blocks wait again. Forge's pull request links the issue without closing it. If Linear still moves issues to Done after a merge, turn that off in the settings of the team, in the automation for pull requests.

Stop it with Ctrl+C and start it with the same command; it continues where it was. The computer must stay on. Every feature spends your subscription limit; when all accounts are at their limits, Forge waits.

#### On two computers

Several Forges can share one Linear team and one repository. They divide the features themselves: the first to comment on an issue takes it. On the second computer:

1. Do the [installation](#installation), the same version as on the first.
2. Make its own service repository: follow [step 3](#3-create-the-product-service-repository) with another prefix after `-p`, because branches are named by it, then copy `product.yaml` and `owners.yaml` from the first. Do not copy `.beads`.
3. Make its own data folder with its own `.env`. `LINEAR_API_KEY` and `GITHUB_TOKEN` may belong to the same person; for `ACCOUNT_TOKEN_<id>` run `claude setup-token` there. With another Claude account each Forge has its own limit; with the same one they share it.
4. Start `forge watch`. Never copy a data folder between computers: both would believe they own the same features.

A feature stays with the Forge that took it, so its answers and its restart need that computer.

## What happens to a ticket

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> InProgress: claimed, account assigned
  InProgress --> MergeQueue: work committed
  InProgress --> Returned: no changes, timeout
  InProgress --> Ready: agent crash, account limit, lease expired
  MergeQueue --> Closed: rebased, gate green, merged
  MergeQueue --> Returned: conflict or red gate
  Returned --> InProgress: next attempt, sees the reason
  Returned --> Blocked: attempts used up
  InProgress --> Blocked: crashes in a row
  Closed --> [*]
```

1. **Ready.** A ticket is ready when every ticket it depends on is closed. Forge takes up to `limits.parallel` ready tickets at once.
2. **In progress.** The ticket gets a branch `ticket/<id>` and its own working copy, cut from the epic branch. The executor (model tier `standard`) runs in a container that sees only this working copy. It writes code and tests and may run commands; it cannot use git. The orchestrator commits the result.
3. **Merge queue (gate 7).** One ticket at a time per repository: the ticket's work becomes one commit on top of the fresh epic branch, the commands `install`, `build`, `typecheck`, `lint` and `test` of the project profile run on it in a fresh container and stop at the first failure, and the epic branch moves to the commit.
4. **Closed.** The token totals and the notional price of the ticket are written to its metadata.

**The epic as a whole (gate 8).** When every ticket is closed, the small differences from the mockups that tickets were accepted with are repaired first, in tickets of their own. Then the epic branch takes in the newest `dev` (if both changed the same places, an agent joins them in a ticket of its own), and all commands run on it again. Then two agents of the tier `strong` read the whole change, read-only: one compares it with the feature and the criteria of every ticket, the other looks for security problems. If something serious is found, all findings, small ones too, become new tickets of up to `limits.fix_findings` findings (5), and the check starts over, as often as it takes; only after `limits.epic_rounds` checks (12) does Forge ask you. If only small things are left, the epic is merged and `forge watch` creates an issue "Finish …" with them in Linear, which it takes up itself. Small remarks to that issue are only listed, or it would never end.

If the repository has `design` in the project profile, a third agent then opens the mockups and the running product in a browser, compares pictures of both at every width and theme, and reports the differences in the same way. The pictures are kept in `evidence/`. Tickets cannot change the mockups: such a ticket is returned.

**Mistakes in the mockups.** If a mockup itself is wrong, for example a text cannot be read on its background or a state is missing, `forge watch` says so in a comment of its own in the issue and mentions the person of the area `design` in `owners.yaml`, or the default one. It looks at the mockups twice: while planning and in the check of the finished feature. It does not wait for the correction and builds what the documents and the rules ask for. Correct the mockup where you keep it, then replace the files in the repository; features started after that use the new ones.

**Checking every ticket.** With `tickets.review: true` a ticket also passes the commands and a verifier with a clean context before the merge queue (gates 5 and 6). It is slower and spends more, and finds mistakes earlier. Tickets that change the folders in `design.paths` are always checked like this, in a browser against the mockups.

When something fails, the ticket is **returned**: the reason code and the evidence (the end of the check log or the verifier's findings) are given to the executor on the next attempt. After `limits.attempts` failed attempts (3) it starts again with another approach on the `strong` model, up to `limits.restarts` times (2). Only then is the ticket **blocked** and the rest of the epic goes on. Agent crashes do not use attempts, but `limits.crashes` crashes in a row (3) block the ticket too.

| Reason code | Meaning |
|---|---|
| `BUILD_FAIL`, `TYPE_ERROR`, `LINT`, `UNIT_FAIL` | The matching command of the ticket gate failed |
| `CRITERIA_NOT_MET` | A reviewer rejected the work or found something to fix, or the agent failed or changed nothing |
| `TEST_WEAKENED` | The verifier found deleted, skipped or weakened tests |
| `SECRET_FOUND` | The verifier found a secret in the diff |
| `MERGE_CONFLICT` | The ticket and another one changed the same lines. The next attempt keeps the work and resolves only those places |
| `BUDGET_EXCEEDED` | The attempt ran out of its time budget |
| `AGENT_CRASH` | The agent gave no result |
| `LIMIT_HIT` | The account hit its limit; not a failure of the ticket |

## Where the results are

Everything a run produces is in the data folder:

```
~/forge-data/
  accounts/
    state.json          which accounts are paused or rejected (no tokens inside)
  .env                  all keys: account tokens, Linear, GitHub; permissions 600
  knowledge/<epic id>/  the product documents this epic works from
  plans/                the last plan of every feature, as Markdown and JSON
  watch.json            where `forge watch` is with every feature
  repos/<repo id>/      Forge's clone of the code repository; the epic branch is here
  worktrees/<repo id>/<ticket id>/   working copies of tickets in work; removed when a ticket is closed
  packages/             packages downloaded once for all containers
  logs/                 the raw output of every agent call
  evidence/             check logs of the gates and the verifier's verdicts
  forge.db              the journal (SQLite)
  orchestrator.lock     makes sure only one orchestrator works on this folder
```

Tickets and their statuses are in beads, in the service repository:

```
cd ~/toy/service
bd list --parent <epic id>          # all tickets of the epic with statuses
bd show <ticket id>                 # one ticket with its metadata: attempts, last reason, totals
bd ready --parent <epic id>         # what can be taken now
```

Do not change tickets with `bd` while a run is working: the orchestrator is the only writer.

The journal answers "what did it cost and where did it fail":

```
sqlite3 ~/forge-data/forge.db "
  select ticket_id, role, model, account_id, attempt, duration_s,
         tokens_in, tokens_out, round(api_price_usd, 3), outcome, reason_code
  from agent_calls order by started_at;
  select ticket_id, gate, verdict, reason_code, evidence_path from gate_results order by at;"
```

`api_price_usd` is the notional price of the call at API rates. Calls on a subscription are not billed that way; the number is there to compare tickets.

## Stopping, restarting and limits

**Stopping.** Press Ctrl+C or kill the process at any moment. Nothing is kept only in memory.

**Restarting.** Run the same command again. The run continues from the ticket statuses:

- a ticket in review is verified again from its committed branch;
- a ticket in the merge queue goes through the queue again, or is only closed if it was already merged;
- a ticket that was in progress returns to the queue when its beads lease runs out, about 6 minutes after the old process died. The rest of the epic does not wait for it;
- containers left by the dead process are removed.

A second orchestrator on the same data folder is refused with a clear message.

**Subscription limits.** When an account hits its limit, its ticket goes back to the queue without losing an attempt and work goes on with the other accounts. When every account is paused, running tickets and the merge queue finish, and the run sleeps until the earliest limit reset and continues by itself. If the provider does not report the reset time, the account rests for `accounts.limit_pause_minutes` (60).

**Rejected token.** An account whose token the provider refuses is taken out until its token in `.env` is replaced; a running Forge notices that by itself. The run stops only when work is left and every account's token is rejected; the last lines name the accounts.

## Configuration

Platform defaults are in `config/settings.yaml`. Numbers marked `proposed` there are starting values, not tuned ones.

| Setting | Default | Meaning |
|---|---|---|
| `limits.attempts` | 3 | Failed attempts before a ticket starts again with another approach |
| `limits.restarts` | 2 | Such new starts before the ticket is blocked and you are asked |
| `limits.crashes` | 3 | Agent crashes in a row before a ticket is blocked |
| `limits.ticket_minutes` | 60 | Time budget of one attempt; a project profile can override it |
| `limits.parallel` | 4 | Tickets worked on by agents at the same time; fewer if the memory of Docker holds fewer containers of `sandbox.memory` |
| `lease.heartbeat_seconds` | 60 | How often the lease of a ticket in work is refreshed |
| `lease.reclaim_grace_seconds` | 60 | How long a lease must be expired before its ticket returns to the queue |
| `lease.poll_seconds` | 30 | How often a run waiting for such a lease looks again |
| `accounts.limit_pause_minutes` | 60 | Rest of an account after a limit with no known reset time |
| `knowledge.check_minutes` | 10 | How often a run looks whether the product documents have changed |
| `watch.poll_seconds` | 60 | How often `forge watch` looks into Linear; `FORGE_POLL_SECONDS` in `.env` and the flag `--poll` win over it |
| `watch.quiet_seconds` | 60 | How long nobody must have added to an answer before it is taken |
| `watch.retry_minutes` | 15 | The longest pause between tries while something keeps failing |
| `models.strong` / `standard` / `cheap` | `opus` / `sonnet` / `haiku` | Model tier to provider model; the only place that names models |
| `sandbox.image` | `forge-agent:9` | The image agents and checks run in |
| `sandbox.memory`, `sandbox.cpus` | `4g`, 2 | Limits of one container |
| `sandbox.network.allow` | npm registry, Prisma engines, GitHub, Anthropic API | The only hosts a container can reach |
| `limits.epic_rounds` | 12 | Checks of a whole epic after which you are asked about serious findings |
| `limits.fix_findings` | 5 | Findings of such a check that one ticket repairs together |
| `limits.design_reviewers` | 3 | Agents that share the comparison with the mockups |
| `tickets.review` | `false` | Also check every ticket by itself |
| `ticket_gate` | install, build, typecheck, lint, test | Commands for a ticket in order, each with the reason code of its failure |
| `epic_gate` | the same | Commands for the whole epic |

**Rules of a stack** are Markdown files in `rules/stacks/<stack>/`; the header lists the roles that get them. A repository with `stacks: [web]` in the profile gets them in every task of those roles, in every product alike. `web/layout.md` sets how interfaces are built: design tokens, `rem`, layout, screens from 320 to 2560 px, accessibility, states, and how to check it. The comparison of the running product with these rules needs `design` as well; without it reviewers only read the code. Rules of one product stay in the `AGENTS.md` of its repository.

**Roles** are data in `roles/`. A role file has a goal, `done` - the condition the agent keeps working for (`/goal` of Claude Code), optionally `rounds` - how often it is sent back because of it, a model tier, neutral tools (`read`, `files`, `shell`) and instructions; the verifier also names the JSON schema of its verdict. Changing how an agent behaves means editing these files, not the code.

**Allowing another host.** Add its exact name to `sandbox.network.allow`, for example a private package registry. Only https on port 443 and http on port 80 are served.

**Another stack.** The sandbox image in `docker/agent/Dockerfile` has Node 24, pnpm, git and Claude Code. A product on another stack needs its toolchain added there, for `packages` also a script like `docker/agent/pnpm` (then `npm run agent-image`) and its package hosts added to the allowlist.

**More accounts.** Add more lines `ACCOUNT_TOKEN_<id>=<token>` to `.env`. They are used in turn.

## Keys

All keys are lines `NAME=value` in one file, `.env` in your data folder (for example `~/forge-data/.env`), copied from `.env.example` as in the [quick start](#1-create-a-data-folder-and-add-an-account). Put the value right after `=`, without spaces or quotes, and save the file.

| Line | What for | Needed |
|---|---|---|
| `ACCOUNT_TOKEN_<id>` | The Claude subscription agents run on; one line per account | Always, at least one |
| `LINEAR_API_KEY` | Reading the [product documents](#product-documents) and features; comments and statuses of `forge watch` | If a source is in Linear, for `forge plan` and `forge watch` |
| `GITHUB_TOKEN` | Reading the code, pushing the branch of a finished feature, opening and merging the pull request | For `forge watch`, if a repository in `product.yaml` is on GitHub |

**Claude**

1. Run `claude setup-token` in a terminal and log in in the browser.
2. Copy the whole token, from `sk-ant-oat01-` to the end, as one line.
3. Put it after `ACCOUNT_TOKEN_claude=`.

**Linear**

1. Open <https://linear.app/settings/account/security> in the browser. It is the page Settings > Account > Security & Access.
2. Find the section **Personal API keys** and create a key.
3. Name it, for example `Forge`, choose the permissions **Read** and, for `forge watch`, **Write**, and limit it to the product's team.
4. Copy the key at once; it starts with `lin_api_`.
5. Put it after `LINEAR_API_KEY=`.

**GitHub**

1. Open <https://github.com/settings/personal-access-tokens/new>. For repositories of an organization choose it as the resource owner.
2. Under Repository access choose **Only select repositories** and the repositories of the product.
3. Under Repository permissions set **Contents**, **Pull requests** and **Workflows** to **Read and write**, and **Actions** to **Read-only**. Workflows is needed when a ticket sets up the build on GitHub.
4. Create the token, copy it at once; it starts with `github_pat_`. Put it after `GITHUB_TOKEN=`.

If you cannot create a Linear key, a workspace admin has to allow it: Settings > Administration > API > Member API keys. If you have several workspaces, first switch to the one that holds the product.

Never send a key to anyone or commit it. If one leaks, revoke it where you created it and make a new one.

## Product documents

Agents can work from the product's own documents: architecture decisions, the PRD, contracts. They are optional. Name them in `product.yaml`:

```yaml
knowledge:
  - id: adr
    linear: { project: <project id>, title_prefix: "ADR-" }   # or issue: <issue id>
    starts_with: "**Status:** accepted"                   # optional: skip documents that begin differently
    roles: [executor, verifier]
  - id: prd
    linear: { document: <document id> }
    roles: [executor, verifier]
  - id: contracts
    files: "contracts/**"                                 # in the service repository
    roles: [executor, verifier]
  - id: infra
    repo: https://github.com/org/infra-core.git           # another repository; agents get only these files
    ref: v1.2.0                                           # a branch or tag; without it, the default branch
    files: "{README.md,docs/**}"
    roles: [planner, executor]
```

- `roles` says who gets the documents. The roles are `planner`, `executor`, `epic-verifier`, `security-reviewer` and `verifier`.
- Agents see the documents as read-only files outside the working copy. They cannot change them or commit them.
- The texts are not put into every task: the task only says where the files are. The index has two lines per document, its title and what it is about; the agent opens the ones it needs.
- What a document is about is taken from its first paragraph. To say it better, add a line `**Summary:** …` to the document.
- To point a ticket at its documents, add labels to it: `"labels": ["repo:app", "doc:ADR-0003"]`. A name is the beginning of a title in Linear or the path of a file. Both agents are then sent straight to these documents.
- A reviewer that gets documents also checks the change against them.
- If a source cannot be read or gives no document, the first run of the epic does not start.

Sources in Linear need `LINEAR_API_KEY`: see [Keys](#keys).

**When a document changes.** The first run of an epic saves a copy of the documents, and agents work from that copy. Forge compares it with the sources at the start and every `knowledge.check_minutes`. On a change, agents at work finish, nothing new starts, and the run ends with `Stopped (knowledge_changed)` and a list of what changed. `forge watch` takes the new versions by itself, says so in the feature and goes on; the finished epic is checked against them. With `forge run`, run the same command again with one of:

- `--knowledge accept` — go on with the new versions. Closed tickets are not redone.
- `--knowledge keep` — finish this epic on the old versions. A later change is asked about again.

If Linear is unreachable during a run, the run goes on with the saved copy.

## The sandbox

Agents get a shell, so what they can reach is limited by the environment, not by instructions:

- Every agent call and every check command runs in its own throwaway container, as the host user, with no extra privileges.
- The container sees only the ticket's working copy and, read-only, the product documents of the agent's role and the packages already downloaded. Not the rest of the machine, not the data folder, not other tickets, not the Docker socket.
- The verifier's working copy is read-only.
- The network is closed. Containers sit on a Docker network with no route out; the only exit is a proxy that serves the hosts from the allowlist and refuses everything else, including direct IP connections and DNS.
- The only credential an agent gets is the subscription token of its account. An API key in your environment never reaches it.
- Git does not work inside the container. The orchestrator makes every commit, as `forge <forge@localhost>`.

**Packages.** A new container has no packages, and without `packages` in the profile every one downloads them again. With it Forge runs that command on the code of `dev` when an epic starts or goes on, if `dev` has changed since, and keeps the result in `packages/` of the data folder. Containers start from there and download only what is missing; they cannot change what others use. If the download fails, work goes on without it, and what was downloaded is kept. The folder only grows: to start afresh, stop Forge and delete it.

The proxy container (`forge-proxy-…`) keeps running between runs; that is intended.

## Known limitations

- `forge watch` builds one feature at a time and takes a feature once: to have more done after the merge, create a new issue.
- `forge watch` comments under the name of the key's owner, and Linear does not notify people of their own comments. Use a key of another user, or Linear's notifications in Slack. Only replies written in Linear by a user are read.
- Pull requests are opened only on GitHub. For other repositories the result is a local branch in Forge's clone.
- Checks are the project's own commands and the reviews by agents. In a browser only the look is compared, with made-up data: the product's own API and database do not run. No e2e scenarios, mutation tests, coverage thresholds or secret scanner yet.
- Tickets that edit the same files are not kept apart: they collide in the merge queue and one is returned, which costs an attempt.
- Several repositories of one product have not been tried.
- No product secrets and no per-agent database or ports: tickets whose checks need real keys or a running database will not pass.
- If a limit pause ends while a long ticket is still in work, free places stay idle until that ticket settles.
- The behaviour on a really exhausted subscription has not been observed; the error wording it is recognised by is an assumption.
- Sandbox containers on the shared network can reach each other.
- CI does not test the sandbox on Windows; it was checked there by hand.
- The full test suite takes about 7 minutes because one test waits for a real beads lease to expire.

## Troubleshooting

| Message or symptom | Cause and fix |
|---|---|
| `Sandbox image forge-agent:9 is not available` | Run `npm run agent-image`. Docker must be running |
| `No accounts: add a line ACCOUNT_TOKEN_<id>=<token> …` | Put the token into `.env` of the data folder as in the quick start. Files `accounts/<id>.token` of older versions are no longer read |
| `Key file … must have permissions 600` | `chmod 600` the file. Under WSL, move the data folder out of `/mnt/c` |
| `Account <id>: token rejected, replace ACCOUNT_TOKEN_<id> …` | The token is wrong or expired. Check that it was copied whole, from `sk-ant-oat01-` to the end, and create a new one with `claude setup-token` if needed |
| `LINEAR_API_KEY is not set …`, `Linear refused the key` | Put a valid key into `.env` of the data folder. See [Keys](#keys) |
| `GITHUB_TOKEN is not set …` | A repository in `product.yaml` is on GitHub. See [Keys](#keys) |
| `cannot go on, trying again: …` | Linear, GitHub or git did not answer as expected; the text says what. Forge repeats by itself, at most every 15 minutes |
| `forge watch` takes nothing | The log says why the agent chose nothing. If it did not even choose, every issue is started, blocked by an unfinished one or assigned to another person |
| `No documents for the knowledge source …` | The ids or the title prefix in `product.yaml` match nothing, no document begins with `starts_with`, or the key has no access to the team |
| `Stopped (knowledge_changed)` | The product documents changed. Run again with `--knowledge accept` or `--knowledge keep` |
| `Another orchestrator is already working on the data folder` | A run is already going on this data folder. Stop it or use another folder |
| `waiting for the lease of … to run out` | The previous process died while this ticket was in progress. It returns to the queue in a few minutes; nothing to do |
| `Ticket …: no document …` | The label `doc:<name>` of the ticket matches no document that agents get: a typo, or a decision that is not accepted. Fix the label or the document |
| `Ticket …: cannot tell its repository` | The profile has several repositories and the ticket has no `repo:<id>` label |
| A ticket is returned with `BUILD_FAIL` on `install` | The package host is probably not in `sandbox.network.allow` |
| Tickets end up `blocked` | Read `bd show <id>` for the last reason and the evidence file it points to, then fix the ticket text or the project |
| Containers are killed, Docker is slow | Give Docker more memory or lower `limits.parallel` |

## Development

```
npm install            # also sets the git hooks path
npm run typecheck      # types
npm test               # all tests, about 7 minutes
node --test test/<name>.test.ts   # one file
```

Tests are integration tests: real git, a real beads database, real Docker, and a scripted stand-in for the agent, so no subscription is used.

The repository follows git flow, and it is enforced by git hooks and by branch protection on GitHub:

| Branch | Purpose |
|---|---|
| `main` | Releases only, each tagged `vX.Y.Z` |
| `dev` | Integration branch, always green |
| `feature/<topic>`, `fix/<topic>` | Work; merged into `dev` by a squashed pull request |
| `release/<version>`, `hotfix/<topic>` | Merged into `main` and `dev` |

Direct commits and pushes to `main` and `dev` are refused. CI runs typecheck and tests on every pull request, and a red check blocks the merge. The rules for people and AI assistants working on Forge itself are in [CLAUDE.md](CLAUDE.md).

## V1 scope

In scope: a greenfield start, several repositories of one product, the full ten-gate pipeline, a run of up to 96 hours that survives restarts, local launch in Docker Compose, one provider (Claude).

Out of scope: existing codebases, mobile apps, a second provider, generating the PRD, production release.

V1 is trialled on the "Modul Steel" project, an ERP on React + Next.js and NestJS, in three control runs: 10-20 tickets, 40-60 tickets, 100-150 tickets.

## Roadmap

| Stage | What is built | Result | State |
|---|---|---|---|
| 0 | Manual checks: beads, subscription limits, headless login, provider terms | A go, or a change of design | Done |
| 1 | Orchestrator skeleton: one executor, ticket gate, event journal, restart recovery | One ticket closes by itself | Done |
| 2 | Verifier, merge queue, parallel agents, account pool | 10 tickets in parallel | Built; tried on 4 tickets with a real agent |
| 2a | Knowledge base (ADR, PRD, contracts) from Linear and the service repository | Agents work from the product documents | Built; tried on 2 tickets with a real agent |
| 2c | The planner: from a feature in Linear to approved tickets | Forge writes the tickets | Built; tried on one feature with a real agent |
| 2d | `forge watch`: chooses features, asks in Linear, checks the whole epic, merges into `dev` | Forge is started once and works by itself | Built; only the choice was tried with a real agent |
| 2b | Agents post in Linear: comments, questions, blocks, statuses | A human follows a run from Linear | Next |
| 3 | Planning roles, Gherkin, scaffold, e2e before code | From documents to an approved plan | |
| 4 | Linear: summaries, commands; budgets | Control run A | |
| 5 | Several repositories, QA in a browser, mutation and invariant gates, pitfalls | Control run B | |
| 6 | Reference tasks, rule improvement loop, hardening | Control run C | |

## Documents

| Document | What is inside |
|---|---|
| [Platform specification](docs/forge-platform-spec-v1.md) | What Forge must do: scope, terms, functional and non-functional requirements, Definition of Done, risks, open questions |
| [Technical design](docs/forge-technical-design-v1.md) | How it is built: repositories, branches, roles, ticket workflow, gates, file formats, build stages |
| [CLAUDE.md](CLAUDE.md) | Working rules for this repository: engineering practices, architecture invariants, git flow |
