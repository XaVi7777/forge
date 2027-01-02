# Forge: Technical Design (V1)

Date: 2026-12-15. Owner: Ivan. Status: draft for review.

This document answers the question "how it is built": repositories, branches, roles, skills, ticket workflow, gates, file formats and the build order. Requirements and the Definition of Done live in `forge-platform-spec-v1.md` (FR and NFR codes refer to it). Numbers marked "(proposed)" are not agreed. Statements marked "(to verify)" depend on the four manual checks in section 12.

## 1. Workspace and repositories

Forge works not with one repository but with a product workspace: code repositories (one to several) and one product service repository. Forge itself lives in a third place, the platform repository, whose version is pinned in the project profile.

| Where | What it holds | Who writes |
|---|---|---|
| Forge platform repository | Orchestrator, provider adapter, role descriptions, skills and rules by layer, stack templates, reference tasks | People, and the slow loop through PRs |
| Product service repository | Project profile, beads tracker, Gherkin scenarios, API contracts, data model with invariants, responsibility map, project pitfalls, version manifest, shared compose and e2e tests, cost journal extracts | The orchestrator and the planning, QA and analysis agents |
| Code repositories | Product code, unit tests, migrations, `AGENTS.md` | Executors through ticket branches |
| Data folder on the machine | Event journal (SQLite), working copies, agent logs, account tokens, `.env` with the keys of external services, knowledge base snapshots | The orchestrator only |

Layout of the service repository:

```
product.yaml                 project profile
.beads/                      ticket tracker (Dolt database, written only by the orchestrator)
features/<epic>/*.feature    Gherkin scenarios
contracts/openapi.yaml       API contracts
data-model/model.md          entities and relations
data-model/invariants.yaml   database invariants with check queries
owners.yaml                  responsibility map
pitfalls/*.md                project pitfalls
e2e/                         end-to-end tests and the shared docker-compose
manifest/<epic>.yaml         which repository commits were verified together
reports/                     run reports and cost extracts
```

Rules for working with several repositories:

- A ticket belongs to exactly one repository. A task touching two repositories is split into a contract ticket and one ticket per side.
- The contract ticket goes first: `contracts/openapi.yaml` changes, then the dependent frontend and backend tickets work in parallel.
- The epic branch has the same name in all affected repositories.
- E2e regression runs on the commit set from the manifest. The orchestrator updates the manifest after every green regression.
- On a greenfield start the planner may propose a monorepo. Then there is one code repository, and the service repository stays separate.

## 2. Branch model

| Branch | From | Merges into | Who merges | How |
|---|---|---|---|---|
| `main` | | | Human | Only from `release/*`, each release with a version tag |
| `dev` | `main` | | Orchestrator | Epic PRs that passed gate 8; humans merge their own work |
| `epic/<Linear feature id>` | `dev` | `dev` | Orchestrator, after gate 8 (6) | Merge commit through a pull request |
| `ticket/<beads id>` | epic branch | epic branch | Orchestrator only, through the merge queue | Squash, one ticket equals one commit |
| `release/<version>` | `dev` | `main` and `dev` | Human | Outside V1 |

- Beads state is not a branch. It lives in a Dolt database under `.beads/` and the orchestrator pushes it to the service repository's remote as `refs/dolt/data`. Beads also creates the helper branch `__dolt_remote_info__` there; it is excluded from CI.

- An agent pushes only to its own ticket branch. Only the orchestrator has rights to the epic branches and `dev`, and only a human to `main`. This is enforced by branch protection in GitHub.
- One merge queue per repository. Before merging, the ticket branch is rebased onto the fresh epic branch, and the ticket gate and the related e2e scenarios run again.
  - The queue takes one ticket at a time, the longest waiting first. The ticket's commits are first made one commit, so only its net change meets the epic branch; that commit is rebased, checked, and the epic branch is fast-forwarded to it. Moving the epic branch is therefore a single step, and one ticket is one commit.
- If the epic branch turns red after a merge, the orchestrator reverts the last squash commit and returns the ticket to work with a reason code.
- The first epic of any product is the scaffold. It creates the repositories, CI, compose, an empty database schema and a "walking skeleton" on which one end-to-end test passes.
- Before gate 8 the epic branch takes in `dev`, so what is checked is what `dev` will be after the merge. A conflict there becomes a ticket of the epic: the epic branch holds both versions between conflict markers, an executor joins them, and only then does the check go on.

## 3. Roles and specializations

| Role | What it does | Input | Output | Cannot |
|---|---|---|---|---|
| Researcher | Audits the PRD, specification and mockups, cross-checks them, explores the stack | Input documents | Audit report, list of contradictions and questions | Write code or tickets |
| Architect-planner | Data model, contracts, splitting the epic into tickets with dependencies and area labels | Audit report, documents | Plan as data (tickets with dependencies, area labels and the knowledge base documents each one needs), Gherkin scenarios, contracts, invariants | Write product code or write to beads |
| Plan reviewer | Checks the plan for completeness, ticket size, dependency cycles, scenario coverage | Plan | Remarks or approval | Edit the plan itself |
| QA | Writes e2e tests from scenarios before code; at the epic gate tests the assembled product in a browser | Scenarios, contracts, the running stand | E2e tests, report, bugs as data (reproduction steps, severity, evidence) | Edit product code or scenarios, write to beads |
| Executor | Writes the code and unit tests of one ticket | Ticket, scenarios, rules, pitfalls | Ticket branch and report | Edit scenarios, e2e, rules, other repositories |
| Verifier | Independently checks a ticket: criteria, tests, diff | Ticket and diff, without the executor's conversation | Verdict with a reason code | Edit code |
| Analysis agent | Finds recurring failure reasons, creates pitfalls, prepares rule PRs | Event journal | Pitfalls, PRs to the platform repository | Weaken checks |
| Product manager | Chooses the next feature (9.4). Speaks for the run in the Linear feature: moves its status, writes the daily summary, comments on what matters to people (9.2) | Epic progress and metrics from the orchestrator, notes of other agents, knowledge base | Posts | Write code or tickets, change the scope, answer questions for a human, accept the result |

No agent has access to beads. The planner's plan, QA's bugs and the executor's `found_issues` come back as data in the role result, and the orchestrator, the only writer, records them as tickets.

There is one executor; specializations are data. The ticket's area label selects the set of skills, rules and allowed paths:

| Specialization | Area | Special right |
|---|---|---|
| `frontend` | UI, client code | |
| `backend` | API, business logic, worker | |
| `database` | Schema, migrations, invariants | The only one that changes the database schema |
| `infra` | CI, compose, configuration | |

A role is described by a file in the platform repository and contains nothing provider-specific:

```yaml
# roles/executor.yaml
id: executor
goal: Implement one ticket so that it passes the ticket gate
inputs: [ticket, scenarios, contract, pitfalls]
output_schema: schemas/executor-result.json
tools: [shell, git, files]
write_scope: ticket_branch_only
forbidden_paths: ["features/**", "e2e/**", ".forge/**"]
model_tier: standard        # the adapter maps this to a provider model
limits: { minutes: 60, attempts: 3 }   # proposed
specializations:
  frontend: { skills: [react, nextjs, a11y], paths: ["apps/web/**"] }
  backend:  { skills: [nestjs, api-contract], paths: ["apps/api/**"] }
  database: { skills: [migrations, invariants], paths: ["**/migrations/**"] }
  infra:    { skills: [ci, compose], paths: [".github/**", "**/docker-compose*.yml", "**/Dockerfile"] }
```

Model tiers by role (proposed): `strong` for the architect-planner, plan reviewer, verifier and analysis agent; `standard` for the executor, QA, researcher and product manager; `cheap` is reserved for mechanical steps such as summarising logs.

## 4. Skills, rules and pitfalls

Agent knowledge lives in four layers (FR-32). A lower layer can only add requirements to an upper one, not cancel them.

| Layer | Where | Examples | How it changes |
|---|---|---|---|
| Platform (core) | Platform repository, `rules/core/` | How to write a report, the ban on weakening tests, working with git | Slow loop: PR, reference tasks, human |
| Stack | Platform repository, `rules/stacks/<stack>/` and `skills/` | Rules for the layout of web interfaces; React, NestJS and migration skills | Slow loop |
| Project | Service repository `pitfalls/`, and the root `AGENTS.md` of each code repository | "Modul Steel" pitfalls | Fast loop: the analysis agent, by itself, during the run |
| Module | Nested `AGENTS.md` in a module folder of a code repository | Rules of one module, for example the orders module | As the project layer |

Stack rules today: a repository names its stacks in the profile (11.1), and every Markdown file of `rules/stacks/<stack>/` goes into the tasks of the roles its header lists. An unknown stack stops Forge at the start. The core layer and skills are not built.

A skill is a folder with a `SKILL.md` file (a header with a name and a condition of use, the instruction below) and scripts if needed. The format of existing Claude Code skills is taken as the basis, but the source is kept neutral and the adapter lays it out the way the provider expects. This is an assumption and should be confirmed.

Pitfall format:

```yaml
# pitfalls/PF-0012.md (front matter)
id: PF-0012
area: backend
reason_code: TEST_FLAKY_TIME
seen_in: [bd-141, bd-163]
rule: In tests, time comes only from the injected clock, never from Date.now()
check: null            # name of the automated check once it exists
status: unreviewed     # unreviewed | approved | rejected | promoted
created: 2026-12-20
```

Two improvement loops:

- **Fast.** If the same failure reason repeats 2 times in one area (proposed), the analysis agent creates a project pitfall. It takes effect immediately and without approval because it can only add a requirement. The executor receives the pitfalls of its area at the start of every ticket.
- **Slow.** After a run the analysis agent proposes edits to rules, skills and checks as a PR to the platform repository. The PR is compared on the reference tasks before and after, and a human accepts it. There are no reference tasks before stage A, so the slow loop is off and only signals are collected.

Reminders about manual pitfall review. Forge creates a Linear issue for the responsible person in three cases: after every run, once a week while unreviewed pitfalls exist, and immediately when there are 10 unreviewed ones (numbers proposed). A pitfall unreviewed for more than 30 days is highlighted in the summary. The human sets one of three outcomes: approve, reject, promote to stack rules. A pitfall that does not reduce repeats must become an automated check or be rewritten.

## 5. Ticket workflow

Only the orchestrator changes a ticket's status. An agent returns a result, and the orchestrator decides the transition.

```mermaid
stateDiagram-v2
  [*] --> New
  New --> Ready: dependencies closed, e2e of the feature exist
  Ready --> InProgress: scheduler assigns executor
  InProgress --> InReview: ticket gate green
  InProgress --> Returned: ticket gate red
  InProgress --> Ready: lease expired (agent crash)
  InReview --> MergeQueue: verifier accepts
  InReview --> Returned: verifier rejects
  Returned --> InProgress: next attempt
  Returned --> Blocked: 3 attempts used or budget x2
  MergeQueue --> Closed: rebased, gate green, squash merged
  MergeQueue --> Returned: conflict or red after rebase
  Blocked --> Ready: replanned or human answered
  Closed --> [*]
```

| Status | Meaning | Exit |
|---|---|---|
| New | Created by the orchestrator from the planner's plan, dependencies not closed yet | Becomes Ready automatically |
| Ready | Can be taken; the scheduler picks it by priority and conflicts | Assigned to an executor with an account from the pool |
| In progress | An executor works in the `ticket/<id>` branch | Ticket gate |
| In review | The verifier checks with a clean context | Verdict |
| Merge queue | Waiting for rebase and repeat check | Squash merge into the epic branch |
| Closed | DoD confirmed, cost total written to beads | |
| Returned | Came back with a reason code; the attempt counter is incremented | Next attempt or Blocked |
| Blocked | Waiting for replanning or for a human answer in Linear | Ready |

Handling of a blocked ticket: first the architect-planner tries to replan it (split it, change the approach, add a missing dependency). Only if that does not help does the question go to a human. Tickets that depend on a blocked one wait; the rest of the epic continues.

Statuses in beads. New and Ready are both `open`; Ready is not stored but computed by `bd ready` (no open blockers). In progress is `in_progress`, Blocked is the built-in `blocked`, Closed is `closed`. In review, Merge queue and Returned are custom statuses (`in_review`, `merge_queue`, `returned`) of the `wip` category, which keeps them out of the ready list. The orchestrator claims every ticket under its own single actor name, because beads lets only the claiming actor close a ticket; the executor's identity and account go into the ticket metadata and the event journal.

A crashed agent is handled with the beads lease, not with a mechanism of our own. A claim carries a lease (5 minutes by default). The orchestrator refreshes it with `bd heartbeat` while the agent's container is alive and reporting progress. When the lease goes stale, `bd reclaim` returns the ticket to Ready; the orchestrator kills the container and keeps the branch. A crash does not increment the attempt counter, but crashes are counted separately: after 3 crashes in a row (proposed) the ticket goes to Blocked with the reason code `AGENT_CRASH`, so a ticket that keeps killing its agent cannot loop forever. Any agent call on the ticket that did not crash resets the count.

How the lease is used (beads 1.4.0, checked on 2026-12-19):

- Only a ticket in `in_progress` has a lease, and only if it was taken with a claim: a plain status change to `in_progress` gives none, and `bd reclaim` never touches such a ticket. So a Returned ticket is taken through `open` and a claim, like a Ready one.
- The lease lasts 5 minutes; no setting for it was found (to verify). The orchestrator refreshes it every 60 seconds (proposed, `lease.heartbeat_seconds`) for the whole attempt: the executor call and the ticket gate. The provider adapter reports no progress during a call, so the heartbeat means "the orchestrator that holds the ticket is alive", not "the agent is making progress"; a hung agent is stopped by the time budget of the attempt.
- A ticket in `in_progress` that the running orchestrator does not hold belongs to an orchestrator that died. It is reclaimed, by its id, once its lease has been expired for 60 seconds (proposed, `lease.reclaim_grace_seconds`). So after a kill such tickets continue within about 6 minutes; the rest of the epic does not wait, and a second orchestrator started by mistake does not take tickets from a live one. A run that has nothing else to do looks again every 30 seconds (proposed, `lease.poll_seconds`).
- After its agent call the orchestrator checks with one more heartbeat that it still holds the ticket. If the lease was lost (for example the machine slept), the result is dropped and the ticket goes the way of a dead holder's.
- In review and Merge queue have no lease and need none: a ticket found in these statuses on start is continued at once, from the ticket branch. This is safe because a data folder has one orchestrator at a time (below).

One orchestrator per data folder (FR-2). On start the orchestrator takes a lock in the data folder: an exclusive SQLite transaction on the file `orchestrator.lock`, held for the life of the process. A second orchestrator started on the same data folder is refused with an error before it touches anything. The operating system drops the lock when its process dies, so a killed orchestrator leaves no stale lock and nothing is cleaned up by hand. The lock relies on file locking of the local file system; a data folder on a network file system is not supported (to verify if ever needed).

Containers of a dead orchestrator. A container can outlive the orchestrator that started it and keep writing into a worktree that the next attempt reuses. Every sandbox container carries the label `forge.data=<data folder>`. A starting orchestrator, once it holds the lock and so knows it is alone, removes all containers with the label of its data folder before any work; containers of other data folders and the shared proxy (12.1) are not touched. A ticket branch keeps only what was committed, as after any crash.

Parallel work. The orchestrator works on up to `limits.parallel` tickets at a time (4, proposed); a ticket holds its place from the executor's start to the verifier's verdict. At the start the orchestrator lowers the setting to the number of containers that fit into the memory of Docker at their full limit, at least one (FR-10, NFR-10), and logs it: four agents that ran their tests at once in 12 GB froze the whole machine for minutes. Until the scheduler also measures CPU, the memory in use and account headroom (FR-10, FR-12), the setting stands in for those ceilings. The merge queue runs beside the agents and does not take a place. The orchestrator keeps no list of work in memory that it needs after a restart: on every pass it reads the ticket statuses and starts what they call for.

Accounts and limits (FR-14 to FR-16). The orchestrator takes an account from the pool (11.2) before every agent call, executor and verifier alike, reports the result of the call back to the pool and writes the account id into the event journal. For an executor the account is taken before the ticket is claimed, so a ticket is not claimed and given back in a loop while no account can serve. A call that ends with `limit` is not an attempt: the executor's ticket goes back to Ready, the verifier's stays In review, and the work continues on the other accounts. When the pool answers that every account is paused, no agent work starts; the tickets in work and the merge queue settle, then the orchestrator sleeps until the earliest reset time and continues by itself. The pause lives in the pool state, so an orchestrator restarted during the wait goes on waiting until the same moment. A wait is looked at again only when it ends or a ticket in work settles: an account that comes back earlier than announced is not noticed before that. The run stops because of accounts in one case only: work is left and the token of every account is rejected. It then ends with the outcome `accounts_rejected` and names the accounts whose tokens a human must replace. The orchestrator sets no ceiling on simultaneous calls per account and does not look at window utilisation; `limits.parallel` is the only ceiling (section 13).

## 6. Gates

| # | Gate | Checks | Who decides | On failure |
|---|---|---|---|---|
| 1 | Input | Completeness of input per the specification table, consistency of the PRD and the specification, mockups cover the screens | Researcher, then the orchestrator by the checklist | Questions to Linear with tags; the run does not start |
| 2 | Plan | Every requirement is covered by a scenario, every scenario by tickets; every document a ticket names exists; no dependency cycles; ticket size within the limit; data model and invariants are present | Plan reviewer; a human answers the blocking questions | Back to the planner with remarks |
| 3 | Scaffold | Every profile command runs and passes; one end-to-end test is green; CI is green | Orchestrator | Scaffold tickets are returned |
| 4 | E2e before code | Each scenario of the feature has a test; the tests fail before implementation for the expected reason | Orchestrator | Feature tickets do not start |
| 5 | Ticket | Build, types, lint, format, unit tests, coverage, mutation on changed lines, secret scan, no weakened tests, changes within allowed paths | Orchestrator, automatically | Returned with a reason code |
| 6 | Verification | Diff against acceptance criteria, rules and pitfalls; related e2e scenarios pass | Verifier | Returned; after 3 failures a new start with another approach on the `strong` tier (`limits.restarts`, 2, proposed), then escalation |
| 7 | Merge | Rebase onto the fresh epic branch, gate 5 and the related e2e scenarios again (DoD items 2-6), squash merge, epic branch green | Orchestrator | Returned; a red epic branch triggers a revert |
| 8 | Epic | Full e2e regression on the manifest commit set, database invariants, migrations up and down, full mutation run, exploratory QA in a browser, product starts with one command | Orchestrator and QA | Bugs filed as tickets, the epic goes back to work |
| 9 | Acceptance | Gate 8 passed on this very commit and the current `dev`; the workflows of the repository are green | Orchestrator merges into `dev` | Checked again, or a human is asked |
| 10 | Release | Release branch, merge into `main`, tag | Human | Outside V1 |

Gate 2 today (stage 2c, 12.3). `forge plan --feature <Linear issue>` gives the planner the feature with its comments, the knowledge base documents of its role and a read-only copy of the code (`dev`), and takes the plan back as data (`schemas/plan.json`): tickets, questions with a recommended answer, assumptions, what is left out and why. The orchestrator checks what needs no judgement: repositories, documents and dependencies exist, no cycles, every ticket has acceptance criteria. A plan with mistakes goes back to the planner with their list, up to `limits.attempts` calls. Then `forge watch` (9.4) accepts a plan without blocking questions by itself and asks a human about the others; its comment shows the questions, and folds the lists of tickets, assumptions and what is left out. With the command `forge plan` a human decides: remarks make a new plan (all earlier remarks stay in force), `--approve` accepts it. Accepting makes the orchestrator write the epic and its tickets to beads, all or nothing. A plan with a blocking question cannot be accepted. A feature has one epic; the epic holds the feature's id in its metadata (`feature`, FR-6). The plan reviewer, scenarios, contracts, the data model and the check of ticket size come with stage 3.

Tickets today. By default (`tickets.review: false`) a ticket goes from the executor straight to the merge queue and passes the ticket gate once, there: install, build, types, linter, tests. Gates 5 and 6 of a single ticket are left out, because the whole epic is judged at gate 8; `tickets.review: true` brings them back. The exception is a ticket that changes files under `design.paths` of the profile (11.1): it passes gate 5, and `look-verifier` judges it in a browser against the mockups, because at the end of an epic such mistakes cost a round of the whole check. The executor gets the commands of the gate in its task. `compare` in the sandbox image measures an element of a mockup and of the product at every width and theme and prints what differs; the executor and both reviewers of the look use it. The executor and `look-verifier` measure the whole content of a screen first and its elements after that, because only the whole shows the distances between the blocks. `look-verifier` accepts a ticket when nothing but small differences is left, and marks these (`small` in the verdict): a return costs a new attempt and a new check of everything. They wait in the metadata of the ticket.

Gate 8 today (`src/epic.ts`). When every ticket of the epic is closed, the small differences its planned tickets were accepted with become tickets, grouped like the findings below. Those of a repair ticket make no further one: they count as small findings of step 3. Then:

1. The epic branch takes in the newest `dev`.
2. The commands of `epic_gate` run on it: the same as in the ticket gate, now with the newest `dev`. If one fails, a ticket to fix it is added to the epic, and the review waits.
3. Two roles review the whole diff at the same time, read-only and without the executors' reports: `epic-verifier` against the feature, the plan and the criteria of every ticket, `security-reviewer` for security. They return findings (`schemas/epic-review.json`). If one of them is blocking, all become tickets of the epic, small ones too. Findings about one file stay together, because the roles often find the same, and one ticket takes up to `limits.fix_findings` of them (5, proposed), because every ticket costs an agent of its own.
4. In a repository with `design` in the profile (11.1) a third role, `design-reviewer`, then starts the product in the sandbox, takes pictures of it and of the mockups in a browser, at every width and in every theme, and compares them. Up to `limits.design_reviewers` agents (3, proposed) share this by tickets and work at the same time. Their findings are treated like the others; the pictures are kept with the evidence. A mistake of the mockup itself is no finding, because code cannot repair it: it is returned as `mockup_faults` and told to people (9.4). It has no database or API of the product: it answers the requests of a page itself, so it judges the look, not the data. This is the first part of the QA in a browser (7.2). A ticket that changes the mockups is returned.
5. The new tickets are worked on, and the check starts over. After `limits.epic_rounds` checks (12, proposed) the tickets are created blocked, and a human is asked (9.4). Small findings alone do not hold the epic: they are listed in the pull request, and `forge watch` puts them into a new issue in Linear, which it takes up like any other feature. An epic of such an issue makes no further one, so this ends.

Which check passed on which commit is kept in the metadata of the epic, so a restart repeats nothing, and any new commit is checked again in full. A review that gives no valid result is never a pass.

A gate result is always a machine-readable record: gate, verdict, reason code, link to the evidence (log, test report). Reason codes form a closed dictionary in the platform repository, for example `BUILD_FAIL`, `TYPE_ERROR`, `LINT`, `UNIT_FAIL`, `E2E_FAIL`, `COVERAGE_LOW`, `MUTATION_LOW`, `TEST_WEAKENED`, `OUT_OF_SCOPE_PATH`, `CONTRACT_BREAK`, `INVARIANT_VIOLATION`, `MIGRATION_FAIL`, `SECRET_FOUND`, `CRITERIA_NOT_MET`, `MERGE_CONFLICT`, `BUDGET_EXCEEDED`, `SPEC_CONTRADICTION`, `AGENT_CRASH`, `LIMIT_HIT`. A new code is added through the slow loop.

Gate 6 outcomes. Only a verdict in the fixed format (11.3) that names the ticket and says "accepted" passes the gate. A rejection carries one of the reason codes listed in the verifier's output schema (`schemas/verifier-verdict.json`; a subset of the dictionary: `CRITERIA_NOT_MET`, `TEST_WEAKENED`, `SECRET_FOUND`, proposed); the ticket becomes Returned, the attempt counter is incremented and the findings are saved as evidence for the executor's next attempt. A verifier call that gives no valid verdict (agent crash, timeout, a result that does not match the schema, a reason code outside the schema) is never an acceptance and is not an attempt, because the executor's work was not judged: the gate result is a failure with `AGENT_CRASH` (`BUDGET_EXCEEDED` for a timeout), the ticket stays In review and is verified again without the executor, and such calls are counted together with agent crashes, so after 3 in a row (proposed) the ticket goes to Blocked. An account limit during verification leaves the ticket In review; it is verified on another account, or after the wait for a reset (section 5). A ticket found In review on start is verified again from its committed ticket branch; it is never merged without a verdict. The verifier has read-only tools, and the orchestrator resets the working folder and the ticket branch to the verified commit after every verifier call, so nothing the verifier changes can reach the epic branch. The diff is given to the verifier as a file in its working folder (`.forge-review.diff`), not inside the task, because a task has a size limit; the file is removed with that reset and never committed. The diff holds the ticket's own changes: from the point where the ticket branch last met the epic branch.

Gate 7 outcomes. A conflict during the rebase fails the gate with `MERGE_CONFLICT`; a red ticket gate on the rebased branch fails it with the reason code of the failed command. In both cases nothing reaches the epic branch, the ticket becomes Returned and the attempt counter is incremented. After a conflict the next attempt gets its earlier work joined with the fresh epic branch, with conflict markers where both changed the same lines, and resolves only those; markers left in a file return the ticket again; after a red gate it continues on the rebased branch. A ticket found in Merge queue on start goes through the gate again without the executor or the verifier. If the epic branch already contains the ticket's commit (the orchestrator died between the merge and the close), the ticket is only closed.

## 7. Quality

### 7.1 Gherkin scenarios

- Scenarios live in `features/<epic>/*.feature` in the service repository. Each has an identifier tag such as `@SC-0142` and a tag of the requirement it covers.
- The planner writes them; they are part of the plan. Once it is accepted, the file is read-only for executors and QA. A change is possible only through a question to a human.
- An e2e test refers to the scenario ID in its title. The orchestrator checks the mapping "scenario to test" mechanically.
- Cucumber is optional. By default the tests are ordinary tests of the stack's e2e framework (Playwright for the web profile) with the scenario ID in the name.

```gherkin
@SC-0142 @REQ-3.4
Scenario: A manager cannot approve their own order
  Given a manager who created order 1001
  When the manager tries to approve order 1001
  Then the response is 403
  And the order status remains "draft"
```

### 7.2 QA in a real browser

At the epic gate QA starts the product from the shared compose and walks through it in a real browser (Playwright, headed mode in a container), recording every network request and the console (HAR file plus console log, attached to the report).

Automated checks over the recording:

- No unexpected 4xx and 5xx responses. An expected error must be declared in the scenario.
- Response bodies match the OpenAPI contract.
- No duplicate requests for a single user action.
- Permissions are enforced on the backend: the same request under another role is rejected.
- No secrets or tokens in URLs and bodies beyond the authorization header.
- No errors in the console.

Exploratory part: QA goes beyond the scenarios (empty states, long values, double clicks, back navigation, another role) within a time budget (30 minutes per feature, proposed). Each bug becomes a beads ticket with reproduction steps, severity and the HAR fragment. High-severity bugs block acceptance.

The way to "touch" the product is defined by the project profile: `browser` for the web, `http` for a pure API, `simulator` for mobile (after V1).

### 7.3 Mutation tests

- On a ticket: mutation run on changed lines only, threshold 70% killed (proposed). Surviving mutants are returned to the executor as a list.
- On the epic: full run, threshold 70% (proposed), executed at night or in idle time because it is expensive.
- The tool is set by the profile (Stryker for TypeScript). Excluded paths (generated code, migrations, configuration) are listed in the profile and cannot be changed by the executor.

### 7.4 Database invariants

```yaml
# data-model/invariants.yaml
- id: INV-007
  text: Order total equals the sum of its lines
  enforced_by: check_query        # db_constraint | check_query
  query: |
    SELECT o.id FROM orders o
    JOIN order_lines l ON l.order_id = o.id
    GROUP BY o.id, o.total HAVING o.total <> SUM(l.amount)
  expect: empty
```

- Whatever can be expressed as a constraint (NOT NULL, UNIQUE, FK, CHECK) is enforced in the database. The rest are check queries that must return nothing.
- Check queries run after every e2e scenario and in the full regression.
- Migrations are verified three ways: on an empty database, on a database of the previous version filled with data, and by rollback.
- Only the `database` specialization changes the schema, and such tickets go strictly one at a time.
- A change of the data model or of an invariant is a "stop and ask" case.

## 8. Autonomy boundaries

Defaults live in the platform layer (`autonomy.yaml`); a project can override them.

| Decides alone | Does and flags in the report | Stops and asks a human |
|---|---|---|
| Internal code structure, naming, refactoring within the ticket | Adding a dependency with a permissive license | Changing the data model or an invariant |
| Choice of a library from the stack's allowed list | A non-breaking contract extension (new optional field) | A breaking API contract change |
| Order of tickets and parallelism | Going outside the declared modules of a ticket | Editing a Gherkin scenario or weakening a test |
| Retrying, replanning a ticket, splitting it | An assumption where the specification is silent on a minor detail | A contradiction that affects business logic, permissions or money |
| Creating a project pitfall | Reverting a ticket that turned the epic branch red | Paid services, new secrets, new external integrations |
| | | Exceeding the epic budget |
| | | Anything irreversible: deleting data, force push, changing repository settings |

Every question is published at once (section 9). Blocked tickets wait, the rest of the run continues.

## 9. Linear integration

- **Start.** Forge chooses the next feature itself (9.4).
- **Statuses.** Forge moves the feature to "in progress", then to "done" when it is merged into `dev`, or to "awaiting acceptance" when a human has to merge. The names are configured in `product.yaml`. Linear's own GitHub integration closes every issue whose number is in the title of a merged pull request, so the title of Forge's pull request has no number in Linear's form, and its text links the feature with words that do not close it ("Part of MOD-27"). Pausing and blocking are shown by a label, not a status.
- **Plan.** A comment with the tickets, what is left out and the assumptions. It waits for a reply only if there are blocking questions. The planner settles technical questions itself; it asks a blocking one only if a wrong guess could not be corrected later or would cost money, break the law, or expose data or access.
- **Daily summary.** One comment per day in the feature: progress (closed and total), spend and budget share, efficiency metrics against the previous day, blocked tickets, open questions, new pitfalls.
- **Questions.** A comment in the feature for each question, tagging the responsible person from `owners.yaml`. A reply in its thread unblocks the tickets; the orchestrator reads replies by webhook or polling.
- **Commands.** `/forge pause`, `/forge resume`, `/forge report` in a feature comment. Commands are accepted only from people listed in `owners.yaml`.
- **Run report.** A document attached to the feature and saved to `reports/` in the service repository.
- **Pitfall review.** A separate issue with the list of unreviewed pitfalls, assigned to the responsible person.

```yaml
# owners.yaml
default: ivan                 # display names in Linear
areas:
  1c-integration: <linear user>
  client-communication: <linear user>
  business-logic: <linear user>
  design: <linear user>
  infrastructure: <linear user>
commanders: [ivan]
```

### 9.1 Knowledge base

The knowledge base (FR-72) is declared in `product.yaml` (11.1). A source is one Linear document, the documents of a Linear project or issue filtered by a title prefix, files of the service repository, or files of another repository that the orchestrator reads (`repo`, at a pinned `ref`). Files of a code repository need no source: agents see them in the worktree.

- **Fetching.** The orchestrator reads the documents outside the sandbox when a run of an epic first starts and saves them as Markdown in `knowledge/<epic>/` of the data folder. This snapshot, not Linear, is what agents get until a newer version is accepted. If a source cannot be read or gives no document, the run does not start.
- **Accepted documents only.** A source may name the text its documents must begin with (`starts_with`), for example `**Status:** accepted`. A document that begins differently is not given to agents, and the log names it. One that becomes accepted or stops being accepted during a run is a change like any other.
- **Delivery.** Agents see the documents of their role as files in a separate read-only mount (12.1), with an index of titles and a line on what each is about: its `**Summary:**` line, or the beginning of its first paragraph. The task names the documents of the ticket (11.4) that the role gets, or only the index if there are none, so the context stays short (NFR-9) however many documents the product has. A ticket that names a document agents cannot get stops the run before any agent call. The files are outside the worktree, so they cannot be edited or get into a commit.
- **Versions.** For every document the event journal records the id, the title, `updatedAt` and a hash of the text for the run. A change is a different hash, or a document added to or gone from a source; a new `updatedAt` with the same text is not a change.
- **Change during a run (FR-8).** The orchestrator compares the sources with the snapshot on start and every 10 minutes (proposed). On a change it starts no new agent call and no merge for the affected tickets until the new version is accepted: `forge watch` does it by itself, `forge run` asks a human to accept it or keep the old one for this epic. Affected are the tickets that name the document in their `Documents` field (11.4); a ticket without that field counts as affected by every document its roles receive. Closed tickets are not redone; what they miss of the new version, the check of the whole epic finds. A check that fails because Linear is unreachable is logged and repeated, and the run goes on with the snapshot.
- **Today** a change concerns the whole epic: agents at work finish, nothing new starts, and the run ends with the outcome `knowledge_changed` and the list of documents; `forge watch` accepts them, says so in the feature and goes on (9.4); with `forge run` a human starts it again with `--knowledge accept` or `--knowledge keep`.

### 9.2 Posts of agents

An agent decides what to say, the orchestrator says it (FR-73). A role result may carry `posts` (11.3):

| Kind | Published | Effect |
|---|---|---|
| `question` | At once | A comment tagging the person of its area; a blocking one blocks the ticket until a reply |
| `blocked` | At once | A comment with the reason, and the "blocked" label on the feature |
| `status` | At once | Moves the feature; the product manager only |
| `comment` | At once | A comment in the feature; the product manager only |
| `note` | In the daily summary | |

- Only the product manager moves the feature. The statuses it may set are listed in its role file (`linear_statuses`); the orchestrator refuses any other, and always refuses any other. The other roles have none: an executor or a verifier sees one ticket of many and cannot judge the state of the feature.
- The orchestrator calls the product manager when the run starts or ends, when a gate of the whole epic passes or fails, when the whole run stops, and once a day for the summary. It gets the numbers computed by the orchestrator and does not compute its own. Its calls are in the event journal like any other. The run does not depend on it: a failed call is logged, and the next occasion calls it again.
- A post names its author: the role and the ticket. Its text passes the secret scan first; a post with a finding is not published and becomes a signal.
- Posts wait in the event journal until Linear confirms them, so an outage or a restart neither loses nor repeats one (how to make creation idempotent in the Linear API: to verify).

### 9.3 Access and the link to the feature

- Keys that the orchestrator itself uses live in one file, `.env` in the data folder, as `NAME=value` lines: `LINEAR_API_KEY` for Linear, `GITHUB_TOKEN` for the product's repositories on GitHub and `ACCOUNT_TOKEN_<id>` for every account of the pool (11.2). The platform repository holds `.env.example` with every name, what it is for and where to get it, so a new person copies it and fills in their own keys. A variable already set in the environment of the process wins over the file, for servers and Docker Compose. The file has 600 permissions, and one that others can read is refused; on Windows, which has no permission bits, they are not checked and the file is protected by the access list of the user's folder. It lies outside every repository, and of its values only the token of the account that serves a call enters that call's container. If a key the profile needs is missing, the run does not start, and the message names the variable and the file. The file is read anew at every use, so a key can be replaced during a run. Product secrets are another file (12.1), because containers do get them.
- The Linear key is a personal API key limited to the product's team: `Read` is enough for stage 2a; `forge watch` also needs `Write` for comments and statuses (for a feature that is a Linear project: to verify). Whether posts can appear under a "Forge" name instead of the token's owner: to verify.
- The GitHub token reaches git through the environment of the command, never in its arguments, a URL or the configuration of a clone. It is limited to the product's repositories: contents, pull requests and workflows to write, actions to read. No agent gets it.
- The feature of an epic is a Linear issue or a Linear project; its id is stored in the metadata of the beads epic (FR-6). Comments and statuses of a project work differently from those of an issue (to verify).

### 9.4 Working without being started for each feature

`forge watch` runs until it is stopped and does one thing at a time, in this order:

1. Sends what Linear has not confirmed yet. Nothing else happens until that succeeds.
2. Goes on with the feature in work: planning, or the run of its epic.
3. Takes up a feature whose question a human has answered. An answer counts when nobody has added to the thread for a minute (proposed).
4. Chooses the next feature. The orchestrator drops the issues that are started or finished, blocked by an unfinished one (a feature that Forge merged and that has the status `done` of the profile does not block, even if that status is a review by a human), assigned to somebody other than the owner of the key, or already taken by Forge. The product manager role chooses among the rest, or nothing, and says why; an issue with the small findings of a merged feature (7) comes before every new feature. It also sees the features in work whose code is not in `dev` yet, and leaves out an issue that builds on one of them. When it chooses nothing, it is not asked again until one of the issues, a blocked one included, changes. The same call judges every link of the blocked issues from the texts of both and the comments of the blocker: a blocker that is settled in its comments but still open, or that matters only later, does not prevent writing the code. The log has the reason for each link. What Forge does about a link, once for each and only if no other work has to come first:
   - settled already, or matters only later: a comment on the blocked issue that says why and asks to close the blocker or remove the link;
   - a decision of the team is missing: a comment with a proposed solution;
   - an answer of the customer is missing: an issue to the customer (below), unless the blocker is one.

   It never removes a link and never starts a blocked issue; when people do that, the issue is a candidate like any other.

If there was nothing to do, it looks again in a minute (proposed; `--poll`, `FORGE_POLL_SECONDS` in `.env` or `watch.poll_seconds` in the settings, in this order). After a failure the pause doubles up to 15 minutes (proposed).

| What happens | In the feature | Continues |
|---|---|---|
| A feature is chosen | A comment that takes it, status "in progress" | At once |
| The plan has no blocking questions | The plan as a comment | At once |
| The plan has blocking questions, or none could be made | The questions with recommended answers; those to the customer as issues of their own | After a reply in the thread, and when every issue to the customer is finished |
| The planner, or the last check of the epic, noticed a mistake in the mockups themselves | A comment of its own with the mistakes, which tags the person of the area `design` in `owners.yaml` or the default one. People correct the mockups where they are kept and replace the copy in the repository; tickets never change it | At once; the plan says what to build instead |
| Tickets were blocked after all their attempts and new starts | The tickets with their reasons | After a reply; it is added to the blocked tickets, which get new attempts |
| The product documents changed (9.1) | A comment that says so | At once, with the new versions |
| The epic passed gate 8 | Links to the merged pull requests and the remarks, status "done" | |
| The same, but a human has to merge | Links to the pull requests, status "awaiting acceptance" | A human merges |

- Several Forges can work on one team, each with a data folder of its own, also with the same key of Linear. The first comment with an id made from the issue takes the feature (that Linear refuses a second one with the same id: to verify); whoever finds the comment of another Forge chooses again. Comments about blockers and the issues to the customer that come from a choice have such ids too, so they appear once. All of them must have this version. A taken feature is not handed over: if its Forge is gone, a human finishes it.
- One feature is built at a time by one Forge; a feature that waits for an answer does not hold the others. Epics start from the `dev` of the repositories, so a feature that builds on one that is not merged yet must be marked as blocked by it in Linear.
- Issues to the customer have the label `linear.customer_label`, are assigned to the person of their area from `owners.yaml` and block the feature. That person brings the answer back as a comment and closes the issue. Without the label or `owners.yaml` such questions are asked in the feature. Comments that wait for people begin with a mention of the person of the area.
- Hand-over (gate 9): the epic branch is pushed, a pull request opened into `dev` and merged when the workflows of the repository are green and `dev` has not changed since gate 8 (workflows whose triggers do not include such a pull request are not waited for); if it has, gate 8 runs again. Of several repositories either all are merged or, if one cannot be, none; between two merges a failure can still leave only some merged. A human merges if a workflow failed, or if there is no `dev`: then the pull request goes into the default branch. For a repository that is not on GitHub the comment names the local branch.
- After the hand-over `forge watch` removes what the epic leaves behind: its branch on GitHub and in the clones, the branches and working copies of its tickets and of the check, its logs, evidence and product documents. It does so after people were told, at the start of the watcher and after every hand-over, and only when every commit of the branch, here and on GitHub, is in `dev` of every repository; an epic that waits for a human to merge it stays whole. The journal and the tickets in beads stay. A failure is logged, tried again at the next time and holds nothing up.
- State: `watch.json` in the data folder, saved before each step: the stage of every feature and the comments and statuses still to be sent. A comment gets its id from Forge, and the id is looked up before sending, so a restart neither loses nor repeats one. A crash while planning plans again; one during a run continues it (section 5).
- The keys of `.env` are removed from every text before it is sent.
- These comments are written by the orchestrator from data. Posts of the agents themselves (9.2), commands and daily summaries are not built.

## 10. Cost tracking and efficiency

The orchestrator, not the agent, writes the journal, so an agent cannot distort its own costs. Storage: SQLite in the data folder (`forge.db`).

```sql
CREATE TABLE agent_calls (
  id            INTEGER PRIMARY KEY,
  run_id        TEXT NOT NULL,
  epic_id       TEXT NOT NULL,
  ticket_id     TEXT,              -- null for planning and analysis
  repo          TEXT,
  role          TEXT NOT NULL,
  specialization TEXT,
  model         TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  started_at    TEXT NOT NULL,
  duration_s    INTEGER NOT NULL,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  tokens_cache  INTEGER,
  api_price_usd REAL,              -- notional, at API rates
  outcome       TEXT NOT NULL,     -- ok | fail | crash | limit
  reason_code   TEXT               -- from the closed dictionary
);
CREATE TABLE gate_results (
  id INTEGER PRIMARY KEY, run_id TEXT, ticket_id TEXT, gate INTEGER,
  verdict TEXT, reason_code TEXT, evidence_path TEXT, at TEXT
);
CREATE TABLE knowledge_documents (  -- what a run worked from (9.1)
  run_id TEXT, source_id TEXT, document_id TEXT, title TEXT,
  updated_at TEXT, sha256 TEXT, at TEXT
);
CREATE TABLE posts (                -- posts of agents to Linear (9.2)
  id INTEGER PRIMARY KEY, run_id TEXT, ticket_id TEXT, role TEXT, kind TEXT,
  body TEXT, created_at TEXT, published_at TEXT, linear_id TEXT
);
```

Ticket status changes are not duplicated in `forge.db`. They come from the beads events journal (`events-journal` enabled in the tracker config), which records every ticket mutation with a sequence number, a timestamp and the actor. The orchestrator reads it with `bd events tail` to compute time in statuses, and exports it with the cost extract after the run. The journal's default retention is 7 days or 100k rows, which covers a 96-hour run.

Token counts per call are taken from the agent's own usage output (to verify on a subscription). The share of the subscription limit is estimated from tokens against the observed window size, because the remaining limit may not be readable in advance (to verify).

Where the totals go: the ticket total into the beads ticket on closing; the epic total into the daily summary and the run report in Linear; a CSV extract into `reports/` after the run.

Budgets: per ticket (60 minutes and a token ceiling by role, proposed) and per epic. At 80% of the epic budget a warning is sent; at 100% the run pauses and asks.

| Metric | Formula | Why |
|---|---|---|
| First-pass rate | Tickets closed on attempt 1 / closed tickets | The main indicator of plan and rule quality |
| Waste share | Tokens of failed attempts / all tokens | How much is spent for nothing |
| Expensive tickets | Tickets costing more than 3 times the median of their area (proposed) | Candidates for analysis |
| Failures by gate and reason | Count grouped by gate and reason code | Where the pipeline loses |
| Time in statuses | Median time per status | Queue and review bottlenecks |
| QA bugs per feature | Bugs filed at the epic gate | What the ticket-level checks miss |
| Questions to people | Count per run | Level of autonomy |
| Repeat rate | Failures with a reason that already has a pitfall / all failures | Whether pitfalls work |

A deterioration of the first-pass rate or the waste share by more than 10 percentage points against the previous day (proposed) starts an unscheduled analysis.

## 11. Formats and contracts

### 11.1 Project profile

```yaml
# product.yaml (service repository)
forge_version: 1.0.3
linear: { team: MOD, statuses: { in_progress: "In Progress", acceptance: "In Review", done: "Done" },
          customer_label: "Question to the customer" }   # the key of the team; the statuses are optional, these are the defaults; the label is needed for issues to the customer (9.4)
knowledge:                                        # optional (9.1)
  - id: adr
    linear: { project: <id>, title_prefix: "ADR-" }   # or { issue: <id>, title_prefix: ... }
    starts_with: "**Status:** accepted"             # optional; other documents are not given
    roles: [planner, executor, verifier]
  - id: prd
    linear: { document: <id> }
    roles: [researcher, planner]
  - id: contracts
    files: "contracts/**"                         # in the service repository; with `repo: <git URL>` and `ref: <tag>` in another one
    roles: [planner, executor, verifier]
repos:
  - id: web
    url: git@github.com:org/product-web.git
    areas: [frontend]
    packages: "pnpm fetch"                         # optional: downloads the packages once for all containers (12.1)
    stacks: [web]                                 # optional: whose rules agents get (section 4)
    commands: { install: "pnpm i", build: "pnpm build", typecheck: "pnpm tsc", lint: "pnpm lint",
                test: "pnpm test", coverage: "pnpm test:cov", mutation: "pnpm stryker run" }
    design: { mockups: design, start: "pnpm start", url: "http://localhost:3000" }   # only with a user interface: HTML mockups in the repository, how to serve the built product; `paths: [apps/web]` names the folders of the interface, whose tickets are compared at once (7)
  - id: api
    url: git@github.com:org/product-api.git
    areas: [backend, database]
    commands: { install: "pnpm i", build: "pnpm build", test: "pnpm test", migrate: "pnpm migrate" }
e2e: { up: "docker compose up -d", run: "pnpm e2e", probe: browser }
thresholds: { coverage: 80, mutation: 70 }        # proposed
budgets: { ticket_minutes: 60, epic_tokens: null }  # proposed
```

### 11.2 Provider adapter interface

```ts
interface ProviderAdapter {
  // Builds provider-specific files (CLAUDE.md, skills) from neutral rules in the workdir.
  prepare(workdir: string, role: RoleSpec, context: ContextBundle): Promise<void>;
  // Runs one agent session to completion or timeout.
  run(req: {
    workdir: string; role: RoleSpec; task: string;
    modelTier: "strong" | "standard" | "cheap";
    account: AccountHandle; timeoutMs: number;
  }): Promise<AgentResult>;
  // Reports what is known about the account's limit state.
  limitState(account: AccountHandle): Promise<{ available: boolean; resetsAt?: string }>;
}

interface AccountHandle { id: string; token(): string }   // reads the token at the moment of the call

interface AgentResult {
  status: "done" | "failed" | "needs_human" | "limit" | "crash";
  // With "limit": a used-up limit window, or a token the provider refuses (needs a human).
  limit?: { reason: "exhausted" | "rejected"; resetsAt?: string };
  summary: string;
  resultJson: unknown;          // validated against the role's output_schema
  usage: { tokensIn?: number; tokensOut?: number; tokensCache?: number; durationS: number };
  logPath: string;
}
```

A role's `output_schema` is a JSON Schema file in `schemas/` of the platform repository. The adapter asks the provider to return `resultJson` in that schema (Claude Code: the `--json-schema` option of headless mode, the `structured_output` field of its JSON result); the orchestrator still checks the value before acting on it. The role's neutral tools are the only tools of the session (Claude Code: `--tools`); the verifier has only `read`. A role with no writing tool also gets its worktree mounted read-only (12.1).

`prepare` never overwrites a file the product has committed, such as its own `CLAUDE.md`, and what it generates never gets into a ticket's diff.

This is the only module that imports anything provider-specific. In V1 it launches Claude Code in headless mode inside the agent's container with the token of the assigned account.

Account pool (`src/accounts.ts`, provider-neutral; FR-14 to FR-16). An account is a line `ACCOUNT_TOKEN_<id>=<token>` in `.env` of the data folder (9.3); adding a line adds an account from the next run on. The pool hands out, in turn, the accounts that can serve a call. A call that ends with `limit` and the reason `exhausted` takes its account out of rotation until `resetsAt`, or for `accounts.limit_pause_minutes` of the platform settings (60, proposed) when the provider gave no reset time. The reason `rejected` (the provider refuses the token, or the key file is unusable) takes the account out until a human replaces the token; the state keeps a short hash of the refused token to notice that. When no account can serve, the pool answers with the earliest reset time, so the orchestrator can wait and resume by itself, or says that every token is rejected and a human is needed. Pauses and rejections are stored without tokens in `accounts/state.json` and survive a restart. A container lives for one call, so an account has no settings folder to keep between calls.

Claude Code specifics. The adapter passes the token in `CLAUDE_CODE_OAUTH_TOKEN` to the container of the call only, and reads the result from the `stream-json` output of headless mode. An API error 401 or 403 is `rejected`; a 429 or a message about a usage or rate limit is `exhausted` (the wording on an exhausted subscription: to verify). The reset time is taken from the undocumented `rate_limit_event` of the stream, from the windows marked as rejected (to verify on an exhausted account); without the event the default pause applies. `limitState` is not implemented: the limit state cannot be asked without spending a call (to verify), so what is known arrives with call results and is kept by the pool.

### 11.3 Role results

```json
// executor result
{ "ticket": "bd-141", "branch": "ticket/bd-141", "commits": ["a1b2c3"],
  "scenarios_touched": ["SC-0142"], "out_of_scope_paths": [],
  "assumptions": ["Rounding to 2 decimals, the specification is silent"],
  "questions": [{ "area": "business-logic", "text": "...", "blocking": false }],
  "found_issues": [{ "title": "...", "area": "backend" }],
  "posts": [{ "kind": "note", "text": "..." }] }   // 9.2; "questions" above are published as posts of kind "question"

// verifier verdict
{ "ticket": "bd-141", "verdict": "rejected", "reason_code": "CRITERIA_NOT_MET",
  "findings": [{ "scenario": "SC-0142", "file": "src/orders/approve.ts", "note": "..." }] }   // "small": true on a finding an acceptance leaves for the end of the epic
```

### 11.4 Ticket template in beads

```
Title:        Approve order endpoint
Epic:         <Linear feature id>
Repo:         api
Area:         backend
Depends on:   bd-120 (contract), bd-133
Scenarios:    SC-0142, SC-0143
Modules:      apps/api/src/orders/**
Documents:    ADR-0003, ADR-0005 (knowledge base, 9.1; optional; labels doc:<name>)
Description:  what to do and why, links to the specification sections
Done when:    scenarios pass; ticket DoD
Budget:       60 min
```

## 12. Sandbox, security and build stages

### 12.1 Sandbox

- One container per agent with its worktree mounted, its own database and ports. For a role with no writing tool (the verifier) the worktree is mounted read-only. No access to the Docker socket, to other worktrees or to the data folder.
- Gate commands run in a container of the same image, without the provider token, so product code never executes on the host.
- Agents also get the knowledge base documents of their role (9.1), mounted read-only outside the worktree. Gate commands do not get them. Linear is not on the network allowlist, and its token never enters a container.
- Packages are downloaded once. A container starts empty, and on a slow network a ticket could spend its whole time budget on the same downloads as the one before it. If the profile names a command for it (`packages`, 11.1), the orchestrator runs it in a container of its own, on a throwaway checkout of `dev`, before the tickets of an epic and only if `dev` has changed; `packages/` of the data folder is mounted there at `/packages`. All other containers get the same folder read-only, so no agent can change what another one uses, and only code that has passed gate 8 runs where it can be written. The core knows only the folder and the command; how a package manager uses the folder is a matter of the image (for pnpm a script in front of it links its store to the folder). A failed download is logged and holds nothing up.
- Network: an allowlist (package registries, the git host, the provider). Everything else is closed.
  - Containers attach only to a Docker network without a route out (`--internal`): no direct connections and no external DNS. The only exit is one shared HTTP proxy container, which serves the hosts listed in `sandbox.network.allow` of the platform settings (exact names; https on port 443, http on port 80) and refuses the rest. Containers get the proxy through the standard `HTTPS_PROXY` and `HTTP_PROXY` variables, so git works over https only.
  - The proxy and its network are created on demand, named after their configuration, shared by parallel containers and left running between runs; a proxy of an older configuration is removed once no container uses it.
  - Containers on the sandbox network can reach each other, and on Linux possibly services the host binds to all interfaces (to verify).
- Git credentials: a token limited to the product repositories, with push allowed by branch protection only to `ticket/*`.
- Product secrets come from an env file on the machine with 600 permissions and are passed to containers as environment variables. They never enter the agent's prompt, the logs or the reports. A secret scanner runs on every diff and on the data folder.
- The provider token of an account is mounted only into the containers of agents assigned to that account.
- Every container is labelled with the data folder of its orchestrator, which removes the containers a dead predecessor left behind (section 5).
- Operating systems (NFR-1). The orchestrator runs on macOS, Linux and Windows; containers are Linux containers everywhere, so agents and product commands see the same environment. What differs stays in three places: the container user (the user of the orchestrator on macOS and Linux; a fixed one on Windows, where Docker Desktop lets any container user write to a mounted folder), the permission check of the key file (section 9.3), and line endings (the orchestrator's clones keep files as committed, whatever the machine's git prefers). CI runs the tests on Linux and, without the sandbox, on Windows; the sandbox tests and a run with a real agent pass on Windows 11 with Docker Desktop (checked by hand, 2026-12-25).

### 12.2 Manual checks before development

| Check | Question | Affects |
|---|---|---|
| Beads | Does beads sync work in a separate repository with several concurrent writers? | Tracker layout, ticket claiming |
| Limits | Can the remaining subscription limit be read in advance, and is token usage reported per call? | Scheduler, cost journal |
| Headless login | Does token login work in a container without a browser, and how long does the token live? | Account pool, VPS readiness |
| Terms | Do Anthropic's terms allow long automation on an organization subscription and several subscriptions? | The whole account pool approach |

Partial result of the limits and headless login checks (2026-12-19, Claude Code 2.1.352):

- Every call reports its token usage, notional price and model in the result record, on a subscription too.
- The `stream-json` output carries an undocumented `rate_limit_event` after a model call: utilisation, status and reset time of the five-hour and seven-day windows. So the limit state is known after each call, not in advance. Being undocumented it can disappear; nothing may depend on it without a fallback.
- Not observed yet: the output of a call on an exhausted subscription (to verify).
- In the sandbox image an invalid token gives a normal result record with API error 401, also when the worktree is mounted read-only. Not checked in this pass: a call with a valid token in the container, and the token lifetime.

Result of the beads check (2026-12-18, beads 1.4.0, local test with a bare git remote):

- Dolt is the only storage backend. There is no JSONL sync branch; state is pushed to the git remote as `refs/dolt/data`, plus the helper branch `__dolt_remote_info__`.
- Inside one database a claim is atomic: of 8 simultaneous claims on one ticket exactly one succeeded, the rest were refused.
- Across two clones it is not: both claims succeeded locally, and on sync the later write silently replaced the earlier one.
- Decision: one beads database with a single writer, the orchestrator. Agents never write to beads or sync it.
- Also checked and usable as is: plan import from a JSON graph (`bd create --graph`: epic, tickets, dependencies, labels, acceptance criteria, metadata), graph validation (`bd swarm validate`: cycles, waves, maximum parallelism), the ready list, custom statuses, ticket metadata for cost totals, the events journal, read-only mode, and `bd init --skip-agents --skip-hooks` for a clean service repository.
- Not used: the built-in Linear sync of beads. It mirrors tickets into Linear, which FR-7 forbids.
- Checked on 2026-12-19 for parallel work: simultaneous `bd` processes on one database are safe. 30 mixed calls at once (claim, update, heartbeat, list) all succeeded and no metadata write was lost; beads runs them one after another, about half a second each. The orchestrator therefore does not serialize its own `bd` calls. Git commands on one clone are serialized by the orchestrator.

### 12.3 Build stages

| Stage | What is built | Result |
|---|---|---|
| 0 | The four manual checks | A go or a change of design for the scheduler and the pool |
| 1 | Orchestrator skeleton: beads, one executor, ticket gate, event journal, restart recovery | One ticket goes from Ready to Closed by itself |
| 2 | Verifier, merge queue, branch protection, parallel agents, account pool with a pause on limits | 10 tickets in parallel into an epic branch |
| 2a | Knowledge base from Linear and the service repository, read only (9.1) | Agents work from the product's ADRs; a changed document stops the run with a question |
| 2b | Posts of agents in Linear: comments, questions, blocks, statuses; the product manager role (9.2) | A human follows and unblocks a run from the Linear feature |
| 2c | The planner on its own: a Linear feature into tickets (6, "Gate 2 today") | Forge writes the tickets of an epic |
| 2d | `forge watch`: chooses features, asks and reports in Linear, opens pull requests (9.4) | Forge is started once and works through the features |
| 3 | Researcher, the rest of the planner, plan reviewer, Gherkin, scaffold from a template, e2e before code | From documents to an approved plan and a green scaffold |
| 4 | Linear: daily summaries, commands; budgets | **Stage A run** (10-20 tickets, one repository) |
| 5 | Several repositories, contracts, manifest, QA in a browser, mutation and invariant gates, fast pitfall loop | **Stage B run** (40-60 tickets, frontend and backend) |
| 6 | Reference tasks from stage A, slow loop, pitfall reminders, hardening from stage B findings | **Stage C run** (100-150 tickets, 3-4 days) |

Each build stage of Forge itself is developed by people with AI assistance in the usual way; Forge does not build itself in V1.

Decisions of 2026-12-18:

- The orchestrator is written in TypeScript and runs on Node 24 without a build step. Tests use the built-in test runner, the event journal uses the built-in SQLite module.
- Runs use subscription accounts only. API keys stay supported by the account pool design (FR-14) but are not used until decided otherwise.

Decisions of 2026-12-23:

- The knowledge base may live in Linear, and agents post to Linear themselves. Both are built before stage 3 (stages 2a and 2b), because the first product keeps its PRD and ADRs in Linear.
- Tickets stay in beads only (FR-5 to FR-7).
- Questions are published one by one, not in batches.

Decisions of 2026-12-25:

- Agents do not receive an ADR that is not accepted.
- The feature in Linear is led by a separate role, the product manager.

Decisions of 2026-12-28:

- Forge writes the tickets of an epic itself, so the planner is built before the rest of stage 3 and before stage 2b (stage 2c). It is a separate role on the `strong` tier.
- Forge works without being started for each feature (stage 2d). A human no longer approves a plan that has no blocking questions.
- An agent chooses the features among all issues of the team; no label or status marks them.
- A finished epic is merged into `dev` without a human after gate 8, which checks it as a whole: commands, requirements, security. `main` stays with humans.
- Tickets are checked lightly, once, in the merge queue; the review by an agent moved to the epic. The linter moved there too and came back on 2026-12-30: an epic failed on it after all its tickets were closed, which cost a round of its check.
- A question only the customer can answer is an issue of its own, given to the person of its area.
- Every role has the condition it works for (`done`). The Claude adapter gives it to `/goal` of Claude Code, which goes on until a small model finds the condition met; tried in the sandbox, also with a structured result. The task lies beside it in a file of the container, not in the arguments: an agent that ends processes by name must not find itself. That model sees only the conversation, so the condition also asks the agent to read the file first; without it the model did not know the criteria. The model does not keep to a limit of rounds written in the condition, so Claude Code itself ends an agent that it sent back three times in a row without the agent using a tool (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`; tried in the sandbox); its last words are then the report. An agent that does use tools in between is ended by the adapter when it has been sent back `rounds` times (a field of the role; 4 for the executor, proposed); what is still missing is found by the gates.
- Questions and answers live in Linear only. Slack gets them through Linear's own integration.

## 13. Open questions

- [ ] Confirm the skill format: existing Claude Code skills as the basis with a neutral source (section 4).
- [ ] The responsibility map (section 9). Ivan will send it.
- [ ] Results of the four manual checks (section 12.2) and who performs them.
- [ ] Agree all numbers marked "(proposed)", including the model tiers by role.
- [ ] Transport for Linear replies: webhook (needs a public address) or polling (works locally). Polling is assumed for V1.
- [ ] Whether an account needs a ceiling on simultaneous calls and a utilisation threshold below 100% (FR-10, FR-15), so that parallel tickets do not exhaust one window at once. Today `limits.parallel` is the only ceiling and an account is used until it reports a limit (section 5).
- [ ] Which off-the-shelf UI over beads to use for viewing tickets.
- [ ] The correct English spelling of the trial project's name (written here as "Modul Steel").
