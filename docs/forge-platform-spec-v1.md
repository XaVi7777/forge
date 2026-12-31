# Forge: Platform Requirements Specification (V1: greenfield start)

Date: 2026-12-15. Owner: Ivan. Status: draft for review.

Forge is the working name of the platform. How it is built inside (branches, roles, skills, workflow, gates, formats) is described in the companion document `forge-technical-design-v1.md`.

## 1. Purpose and V1 scope

Forge takes a product's PRD, requirements specification and design mockups as input and develops the product from scratch in one or several repositories. It audits the input, splits an epic into 100-150 tickets, runs autonomously for 3-4 days and delivers verified code as a pull request. A human takes part at two points: answering the questions only people can answer, and releasing `dev` into `main`.

**Goal.** Minimum human involvement with verifiable quality of the result. The platform is universal across stacks, languages and product types: everything stack-specific lives in the project profile and rule sets, and the core knows nothing about the stack.

### In scope for V1

- Greenfield start: empty repositories, the stack is taken from the specification or set by a human.
- Several repositories of one product (for example frontend and backend) plus a product service repository. A monorepo remains a special case.
- The full pipeline with ten gates: input audit, plan, scaffold, e2e from Gherkin scenarios, build, verification, QA, regression, acceptance.
- An autonomous run of up to 3-4 days that survives restarts and pauses on rate limits.
- Local launch in containers. The architecture allows a move to a VPS without rework.
- One AI provider adapter (Claude, on a subscription) behind a narrow interface.
- An account pool (one subscription at the start) and parallelism bounded by machine resources and limits.
- Rules, skills and pitfalls in git, cost tracking and signal collection from day one.
- All communication with people goes through Linear, tagging the responsible person.

### Out of scope for V1

- Connecting to existing code and exploring someone else's repository. Provided for in the architecture, implemented in version 2.
- Mobile apps. Added after a full run of the frontend plus backend combination.
- VPS deployment as a verified scenario. This is the next step after V1.
- Verification on a second provider. Moved to version 1.1. Several providers in one run and local models are not planned.
- RAG and vector indexes.
- Generating the PRD and the specification. A human brings finished documents.
- A custom run status screen.
- Accepting platform and stack rules without a human.
- Production release. The release branch and tag are made by a human.
- Designing a specific product. The platform is trialled on the "Modul Steel" project (an ERP: React + Next.js, NestJS, a worker), whose specification is written separately.

## 2. Terms

| Term | Meaning |
|---|---|
| Platform | A versioned package: core, agent roles, rules, pitfalls, reference tasks, adapters. Lives in its own repository. |
| Orchestrator | An external program that drives a run: ticket queue, scheduler, restarts, budgets, merging. Independent of the AI provider. |
| Run | One launch of the orchestrator for one feature or epic, from the accepted plan to delivery. Target duration up to 3-4 days. |
| Ticket | The smallest unit of agent work in beads, with dependencies and acceptance criteria. |
| Epic | The set of tickets of one feature in beads, 100-150 tickets in the target scenario. Linked to a feature in Linear. |
| Role | A description of an agent as data: task, inputs, outputs, tools, required model tier (strong, standard, cheap). |
| Provider adapter | A thin layer that launches a specific provider's agent through the narrow interface "task, folder, result". |
| Project profile | The `product.yaml` file in the product service repository: the pinned platform version and, for each code repository, the install, build, test, lint, e2e and run commands; what counts as proof of readiness. |
| Account pool | A set of subscriptions and API keys, each with its own token and limit, among which the scheduler distributes work. |
| Pitfall | A record of a recurring mistake: what happened, how to recognise it, what is correct, where it applies, how many times it occurred. |
| Reference tasks | A set of typical tickets with a known good result. The yardstick for rule changes and for checking another provider. |
| Signal | An automatically collected event for self-improvement: failed check, retry, rollback, human edit, budget overrun. |
| Feature | A unit of work in Linear, the human level. One feature maps to one epic in beads and one epic branch. |
| Product workspace | One or several product code repositories and one product service repository. |
| Product service repository | Holds the project profile, beads, Gherkin scenarios, API contracts, the data model with invariants, the responsibility map, project pitfalls and cost journal extracts. |
| Scenario | An acceptance criterion in Gherkin format with an identifier. Approved by a human; the executor does not edit it. |
| Gate | A mandatory check between stages. Work does not move on without passing it. |
| Specialization | The set of skills, rules and pitfalls of the executor for a ticket area: frontend, backend, database, infrastructure. |
| Skill | A short instruction on how to do a specific thing on a specific stack. Lives in the platform's stack layer. |
| Knowledge base | The product documents agents work from: PRD, specification, architecture decisions (ADR), contracts, module descriptions. Kept in Linear or in the product service repository. |

## 3. Run inputs and outputs

A run does not start until the input has passed a deep audit: completeness against the table below and consistency of the specification and the PRD with each other. The system puts questions about the gaps to people before the work starts, not in the middle of the run.

| Input | Required | Why it is needed |
|---|---|---|
| PRD | required | Goals, users, scenarios, MVP and what is out of scope |
| Requirements specification | required | Functional requirements, data model, roles and permissions, integrations |
| Acceptance criteria in verifiable form | required | Scenarios in Gherkin format (Given, When, Then) from which e2e tests are built. Without them the verifier checks plausibility, not readiness |
| Technical constraints | required | Stack, architectural rules, module structure, forbidden solutions. If not given, the system proposes them and asks a human as a blocking question of the plan |
| Mockups | required for products with a UI | Figma access or an export with design tokens, the UI kit, screen states: empty, loading, error |
| Data contracts | desirable | API schema, models, test data. If absent, the system designs them and shows them with the plan |
| Environment and access | required | Keys, test accounts, external services. Passed as secrets, not through the repository |
| Autonomy boundaries and budget | required, defaults exist | What the agent decides alone, what it escalates, the time and token limit for the run |
| Priorities | desirable | What to sacrifice if not everything fits |
| Responsibility map | required | Question area and the person in Linear. The system uses it to tag the addressee of a question |

### Run outputs

- Project repositories: code in epic branches and linked pull requests into `dev` in all affected repositories.
- A project profile with verified commands, project and module rules.
- Tests: unit, integration, e2e from the acceptance criteria, all green.
- A built artifact: images or a build that starts with one command.
- A run report: what was done, what was not and why, time and limit spend, open questions, a link in the Linear feature.
- A signal journal for analysis and rule proposals.

## 4. Architecture and components

The outer loop and all state belong to the orchestrator, and the AI provider is connected through a single adapter; changing the provider changes only the adapter.

```mermaid
flowchart TB
  Linear["Linear<br/>features, statuses, questions with tags"]
  Human["Human<br/>answers questions, releases"]
  Orch["Orchestrator<br/>scheduler: hardware, limits, graph<br/>merge queue, escalations, reports"]
  Pool["Account pool<br/>tokens, limits, windows"]
  Adapter["Provider adapter<br/>V1: Claude"]
  Second["Second provider<br/>in version 1.1"]
  subgraph Agents["Agents (worktree + container each)"]
    Exec["Executor"]
    Verif["Verifier"]
    Others["Other roles:<br/>planner, QA, analysis"]
  end
  Repos["Product repositories<br/>code: main, dev, epic, ticket<br/>service: beads, Gherkin, API contracts, profiles"]
  Platform["Platform repository<br/>core, roles, rules, skills<br/>version pinned in the project"]
  Data["Data folder<br/>event journal, signals, reports"]

  Linear <--> Orch
  Human <--> Linear
  Orch --> Pool
  Orch --> Adapter
  Adapter -.-> Second
  Adapter --> Agents
  Agents --> Repos
  Orch --> Repos
  Platform --> Orch
  Orch --> Data
```

Everything runs in containers under Docker Compose, so the same configuration works on a Mac, on Windows and on a VPS. The dashed line is the second provider adapter, which appears in version 1.1 to check the boundary.

| Component | Responsible for | Provider-dependent |
|---|---|---|
| Orchestrator | The outer run loop, scheduler, merge queue, escalations, summaries, reports | no |
| Provider adapter | Launching an agent with a role and model tier, receiving the result in a fixed format, building tool-specific files from neutral rules | yes, the only place |
| Account pool | Tokens, tracking limits and windows, handing out an account with headroom | no (the token format is set by the adapter) |
| Role agents | Eight roles: researcher, architect-planner, plan reviewer, QA, executor, verifier, analysis agent, product manager; roles are described as data | no |
| Beads | Tickets, dependencies, the ready-to-work list; one database written only by the orchestrator | no |
| Linear | Features, milestones, summary, questions to people and other posts of agents, knowledge base documents | no |
| Code repositories | Code, unit tests, migrations, project and module rules (`AGENTS.md`) | no |
| Platform repository | Core, roles, stack rules and pitfalls, stack templates, reference tasks | no |
| Data folder | Journals, signals, reports, orchestrator service state | no |
| Notifications | Comments and issues in Linear tagging the responsible person | no |
| Product service repository | Project profile with the platform version, beads, Gherkin scenarios, API contracts, data model, responsibility map, project pitfalls, cost journal extracts | no |

## 5. Run lifecycle

A run passes ten gates. A human is needed at gates 2, 9 and 10, and otherwise only if an escalation condition fires. What each gate checks and what happens on failure is described in the technical design.

1. **Input audit.** Forge chooses a Linear feature that can be started (FR-7). The researcher performs a deep audit of the PRD, specification and mockups: completeness, contradictions, consistency of the specification with the PRD. Questions go to Linear tagging the responsible person.
2. **Plan.** The architect-planner prepares the stack (if not given), the architecture, the data model with invariants, API contracts, Gherkin scenarios and the epic graph of 100-150 tickets. The plan reviewer checks the result. A plan without blocking questions starts at once and is published in the feature; one with such questions waits for the answers of a human.
3. **Scaffold.** A skeleton from the stack template is created in the empty repositories. Every profile command is actually executed and passes.
4. **E2e before code.** Before the tickets of each feature, QA writes e2e tests from its scenarios. The tests must fail before the implementation.
5. **Ticket.** An executor with the right specialization does the ticket in its own branch. Automated checks include mutation tests.
6. **Verification.** A separate agent with a clean context gives a verdict. A ticket that does not pass is returned with a reason code.
7. **Merge.** The merge queue merges the ticket into the epic branch after a repeat check on top of the fresh branch.
8. **Epic.** Full e2e regression on the combination of all repositories, database invariants, migrations, a full mutation run and exploratory QA testing in a browser.
9. **Acceptance.** The system opens linked pull requests from the epic branches into `dev` and a common report. A human accepts the set as a whole.
10. **Release.** Release branch, merge into `main` and a tag. In V1 this is done by a human.

During the run the analysis agent creates project pitfalls for recurring failure reasons. After the run it proposes rule changes as a pull request (sections 6.8 and 6.15).

## 6. Functional requirements

Numbers marked "(proposed)" are proposals and are not agreed with Ivan; they live in settings and change without code edits.

### 6.1 Orchestrator and run state

- **FR-1.** The orchestrator is a separate program outside the AI agent. It owns the outer loop: takes a ticket, calls an agent, accepts the result, decides what is next.
- **FR-2.** All run state is stored in git (code, beads) and in one data folder (journals, signals, reports). Process memory holds nothing without which the run cannot continue.
- **FR-3.** After a stop or crash the orchestrator reads beads and the data folder on start and continues from where it stopped. Tickets taken by crashed agents return to the queue.
- **FR-4.** A run can be stopped on one machine and continued on another (for example from a Mac to a VPS) by moving the repositories and the data folder. Beads state moves with the service repository: it is pushed to the remote and restored on the new machine, or the `.beads` folder is copied.

### 6.2 Tracking: beads and Linear

- **FR-5.** Agent tickets are kept in beads. There is one tracker for the whole product: a single beads database (Dolt) in the product service repository. Its state is pushed to the repository's remote as `refs/dolt/data`, not into the code branches, and does not trigger CI.
- **FR-6.** Linear holds features and milestones, the human level. The beads epic records the Linear feature identifier; this is the only junction point.
- **FR-7.** Downwards: Forge watches the product's Linear team and itself chooses the next feature among the issues nobody has started. The product manager role decides which are development work that can be done now; an issue blocked by an unfinished one, or assigned to somebody other than the owner of the key, is never taken. The same role judges whether a blocker really prevents the development; if not, Forge says so in a comment; if a decision of the team is missing, it proposes one there; if an answer of the customer is missing, it asks for it (FR-61). A human decides about the link. No label or status has to be set by a human. Upwards only the feature level goes to Linear: a summary with the percentage of closed tickets, feature status change, links, questions to people and other posts of agents (FR-73). Tickets are not duplicated in Linear.
- **FR-8.** On a disagreement about scope and priorities Linear wins; on execution progress beads wins. A change to the feature description or to a knowledge base document (FR-72) during a run is not applied silently. When Forge works through Linear by itself, it goes on with the new version, says so in the feature, and checks the finished epic against it; a run started by hand stops and asks.
- **FR-9.** Only the orchestrator writes to beads, and it writes to one database; agents have no access to the tracker. A ticket is claimed atomically in that database, so one ticket cannot end up with two agents.

### 6.3 Scheduler and parallelism

- **FR-10.** The number of parallel agents is not a constant. The scheduler takes the minimum of three ceilings: free machine resources (CPU, memory), headroom in the account pool limits, the number of ready independent tickets.
- **FR-11.** The scheduler does not run simultaneously tickets that, by the plan, touch the same files or shared resources (for example database migrations).
- **FR-12.** The resource footprint of one agent with build and tests is measured on the first run and saved in the project profile.
- **FR-13.** A role is assigned a model tier: strong for planning and verification, cheaper for mass simple tickets. The specific model is set in one settings file.

### 6.4 Account pool and limits

- **FR-14.** The pool holds any number of accounts: subscriptions and API keys are equal. Each has its own token and its own settings folder.
- **FR-15.** The scheduler hands tickets to accounts with limit headroom. On hitting a limit the account is taken out of rotation until the window resets; work waits instead of failing.
- **FR-16.** If all accounts are exhausted, the run pauses and resumes by itself after the window resets. A 3-4 day run is designed for several such windows.
- **FR-17.** Authorization without a browser: a token in an environment variable from a secret store, working on a headless server. The API key variable is explicitly unset for subscription accounts so that the key does not override the subscription.

### 6.5 Agent isolation and merging

- **FR-18.** Each agent works in its own git worktree and its own container, with its own database and ports.
- **FR-19.** A ticket gets into the epic branch only through the merge queue: rebase onto the fresh epic branch and a repeat check on top of it. An agent pushes only to its ticket branch; a direct push to epic branches, `dev` and `main` is forbidden at the level of git permissions, not by the text of a rule.
- **FR-20.** Changes to the database schema and other shared resources go through one owner and a strict queue.

### 6.6 Verification and escalations

- **FR-21.** The result is checked by separate agents with a clean context, not the author: by default the finished epic as a whole, against its requirements and for security; by a setting also every ticket. They rely on the automated checks from the project profile and the ticket's acceptance criteria.
- **FR-22.** An agent cannot weaken a check in order to pass: deleting or skipping a test, disabling a lint rule, lowering the coverage threshold or editing e2e expectations is rejected by an automated diff check and requires a human decision.
- **FR-23.** A ticket that fails verification 3 times in a row (proposed) is taken from the executor: the orchestrator tries to replan (split it, change the approach) and, if that does not help, escalates to a human. The rest of the epic continues meanwhile.
- **FR-24.** A contradiction in the specification found along the way is not resolved silently: the agent records it, the affected tickets are blocked, the question goes to a human.
- **FR-25.** A ticket has a time and token budget; an overrun stops the ticket and writes a signal.

### 6.7 AI provider boundary

- **FR-26.** The orchestrator calls an agent through one narrow interface: task, working folder, role, model tier on input; a result in a fixed format on output (status, changes, report, resources spent).
- **FR-27.** Rules are stored in a neutral format: plain text files and AGENTS.md. Files for a specific tool (CLAUDE.md, skills, plugin) are generated from them by a build step.
- **FR-28.** Agent roles are described as data, not as code for a specific tool.
- **FR-29.** Restrictions are enforced by the environment (git permissions, sandbox, CI), not by hooks of a specific tool. Hooks are allowed as an additional layer.
- **FR-30.** Inside one ticket the adapter may use the tool's capabilities (subagents, dynamic workflows) as an accelerator, but no platform function depends on them.
- **FR-31.** One provider for the whole run. V1 implements the Claude adapter. Starting with version 1.1, once a month or before a major platform release (proposed), 3-5 reference tasks are run through a second provider with a simple adapter to a CLI agent, to check that the boundary has not leaked.

### 6.8 Rules, pitfalls and self-improvement

- **FR-32.** Rules are stored in git in layers: platform, stack, project, module. An agent gets a short table of contents and only the layers of its task, reading details as needed.
- **FR-33.** Everything that can be checked automatically is implemented as a linter, test or check, not as a text rule.
- **FR-34.** Pitfalls are stored as records of a single format next to the area they belong to. Before a ticket the agent receives the pitfalls of its area.
- **FR-35.** Signals are collected automatically from day one, without the executor's involvement: verification failures, retries, rollbacks, human edits and comments, budget overruns.
- **FR-36.** After a run the analysis agent looks for recurring reasons (not single cases) and submits a change to rules, pitfalls or checks as a pull request.
- **FR-37.** A pull request changing rules is run on the reference tasks (before and after comparison) and accepted by a human. The executor cannot edit the rules it works under.
- **FR-38.** A rule layer has a size limit and regular cleanup: pitfalls that have not fired for a long time are removed, recurring ones are promoted to a rule or an automated check.
- **FR-39.** RAG and vector indexes are not used in V1; search works over the repository and rule files.

### 6.9 Observability and contact with people

- **FR-40.** A human sees the run status without reading logs: a summary in Linear and an off-the-shelf UI over beads; no custom screen is built in V1.
- **FR-41.** When a human is needed, a question tagging the responsible person appears in the Linear feature at once.
- **FR-42.** The run report is generated automatically on completion and on request at any moment.

### 6.10 Platform delivery

- **FR-43.** The platform is a versioned package in a separate repository. A project pins the version with one line in the project profile and does not update by itself.
- **FR-44.** Updating the platform version in a project is a separate step between runs, with the ability to roll back. The version does not change in the middle of a run.
- **FR-45.** A product holds only a thin layer on top of the platform: the project profile with the platform version and the project pitfalls in the service repository, project and module rules (`AGENTS.md`) in the code repositories. Findings common to projects are proposed to the platform repository as a pull request.
- **FR-46.** For a greenfield start the platform has stack templates: repository skeleton, profile with commands, stack rules. In V1 one template, the one used for the trial, is enough.

### 6.11 Several repositories

- **FR-47.** A product is a workspace of one or several code repositories and one product service repository. A monorepo remains a special case; on a greenfield start the system may propose it.
- **FR-48.** A ticket belongs to exactly one repository. A change across several repositories is cut by the planner into a contract ticket and per-repository tickets.
- **FR-49.** API contracts are stored in the service repository. Clients and types are generated from them. A breaking contract change is caught by a dedicated check.
- **FR-50.** Epic acceptance goes as a set of linked pull requests and a common report that records which commits were verified together. The set is merged into `dev` without a human when the check of the whole epic and the workflows of the repositories are green.

### 6.12 Branches

- **FR-51.** Git flow is used: `main` (tagged releases), `dev`, an epic branch from `dev`, ticket branches from the epic branch, release branches from `dev`. The epic branch is created with the same name in all affected repositories.
- **FR-52.** A ticket is merged into the epic branch as one commit, and only the orchestrator does this. The epic is merged into `dev` by the orchestrator through a pull request, after the check of the whole epic; the release into `main` only by a human.

### 6.13 Roles and quality

- **FR-53.** The system has eight roles: researcher, architect-planner, plan reviewer, QA, executor, verifier, analysis agent, product manager. The executor has specializations by ticket area (frontend, backend, database, infrastructure); their list is defined as data in the stack layer.
- **FR-54.** Acceptance criteria are stored as Gherkin scenarios in the service repository, and each scenario has an identifier. Scenarios are part of the plan, which a human can object to in the feature; the executor does not edit them. Running them through Cucumber remains a project profile option.
- **FR-55.** E2e tests are written by QA before implementation, one feature at a time before its tickets. There is a test for each scenario, and it fails before the implementation.
- **FR-56.** Mutation tests are part of the gates. On a ticket, mutations run on changed lines with a threshold of 70% killed mutants (proposed). A full mutation run happens before the epic is delivered.
- **FR-57.** Database invariants are part of the data model in the plan. Whatever is possible is enforced by constraints in the database itself; the rest is checked by queries after each e2e scenario and in regression. Migrations are checked by applying them to an empty database and to a previous-version database with data, and by rollback. Only the "database" specialization changes the schema, strictly in a queue.
- **FR-58.** QA checks the product in a real browser and records all network requests. It checks: no unexpected 4xx and 5xx responses, bodies match the contract, no duplicate requests for one action, permissions are checked on the backend, no secrets in requests, no errors in the console. The way of checking (browser, simulator, HTTP client) is set by the project profile.
- **FR-59.** Autonomy boundaries are given as three lists: what the agent decides alone, what it does and flags in the report, what it stops on and asks a human. Defaults live in the platform layer; a project can change them.

### 6.14 Linear and people

- **FR-60.** All communication with people happens in Linear: the system moves features across statuses, publishes a daily summary and the run report, asks questions.
- **FR-61.** A product has a responsibility map: question area and the person in Linear. The agent states the area of the question, the orchestrator tags the right person. A question without an area goes to the default responsible person. A question only the customer can answer becomes an issue of its own with the label of such questions, assigned to that person, and blocks the feature. A mistake in the mockups themselves is told in a comment on the feature that tags the person of the area `design`; the work does not wait for the correction.
- **FR-62.** Questions, blocks and status changes are published at once; everything else agents report goes into the daily summary. Blocked tickets wait, the rest continue.
- **FR-63.** A human can pause the run with one command without losing state.
- **FR-72.** The project profile names the documents of the knowledge base, in Linear or in the service repository, and the roles that receive each of them. Agents get them read-only. A document whose decision is not accepted yet is not given to agents. The version of every document used is recorded for the run.
- **FR-73.** Agents themselves comment in the Linear feature, ask questions there and move its status, without a human confirming each post. Only the product manager role moves the status; any role can ask a question or report a block. An agent returns the post in its result and the orchestrator publishes it; agents have no access to Linear. Answering a blocking question and merging into `main` stay with a human: no agent can do either.

### 6.15 Costs and efficiency

- **FR-64.** The orchestrator writes an event journal record for every agent call: run, epic, ticket, repository, role, model, attempt number, tokens, duration, outcome and failure reason code. The agent does not write to the journal.
- **FR-65.** Three values are computed: tokens, share of the subscription limit and a notional price at API rates. Breakdowns: ticket, epic, role, model, repository. Waste on failed attempts is shown separately.
- **FR-66.** The journal is stored in an SQLite database in the data folder. The ticket total is written to the beads ticket, the epic total to the run report, an extract after the run to the product service repository.
- **FR-67.** A budget is set per ticket and per epic. At 80% of the epic budget (proposed) a warning is sent; at 100% the run pauses and asks a human.
- **FR-68.** Efficiency metrics are part of the daily summary and are compared with the previous run: share of tickets passing on the first attempt, share of waste, tickets 3 times more expensive than the median of their area (proposed), failures by gate and reason, time in statuses, QA bugs, number of questions to people. A deterioration beyond a threshold triggers an analysis.
- **FR-69.** Fast loop. If a failure reason repeats 2 times in one area (proposed), the analysis agent immediately creates a pitfall in the project layer. It applies to the following tickets without human approval. A pitfall can only add a requirement; it cannot weaken a check, a test or a rule.
- **FR-70.** A pitfall created by an agent is marked as not reviewed by a human. After each run, once a week or at 10 unreviewed pitfalls (proposed), the system creates a review issue in Linear with the list and tags the responsible person. A pitfall unreviewed for more than 30 days (proposed) is highlighted in the summary.
- **FR-71.** A repeat rate is computed: the share of failures with a reason for which a pitfall already exists. A pitfall that does not reduce repeats must become an automated check or be rewritten.

## 7. Non-functional requirements

| Code | Requirement | How it is verified |
|---|---|---|
| NFR-1 | Deployment. The whole system starts with one command through Docker Compose on macOS, on Windows and on a Linux VPS, with the same configuration. The platform does not depend on the operating system of the machine | Launch from scratch on a clean Mac and on a clean Windows machine following the README, without manual edits. The VPS is checked at the next step after V1 |
| NFR-2 | Resilience. A run survives a restart of the orchestrator, the machine and containers without losing closed tickets | Forced kill of the process mid-run; the run continues after start |
| NFR-3 | Duration. A run works without human involvement for up to 96 hours | A control run of 72+ hours (proposed) |
| NFR-4 | Universality. The core contains no knowledge of a specific language, framework or product type; everything stack-specific lives in the project profile and rule sets | Core code review; a second stack is connected without core edits (checked in V2) |
| NFR-5 | Provider replaceability. Provider code is isolated in the adapter; replacing the adapter requires no edits to the orchestrator, rules and roles | Code review in V1; from version 1.1 a run of reference tasks on a second provider (FR-31) |
| NFR-6 | Secret safety. Tokens and keys do not get into git, logs and reports; they are stored in environment variables or a file with 600 permissions (on Windows, a file in the user's own folder) | An automated secret scanner on the repositories and the data folder |
| NFR-7 | Sandbox. An agent has access only to its worktree, its container and allowed network addresses | Test: an attempt to leave the worktree is rejected |
| NFR-8 | Reproducibility. The platform version, model, roles, rules and knowledge base document versions are recorded in the run report | The report contains all five values |
| NFR-9 | Limit economy. Ticket context is short: a rules table of contents and only the relevant layers | Average size of a ticket's starting context in the run report |
| NFR-10 | Resources. The scheduler does not drive the machine to memory or disk exhaustion | No OOM and no disk-related crash during a run |

## 8. Ticket Definition of Done

A ticket counts as closed only when the orchestrator has automatically confirmed every item below; a ticket cannot be closed on the agent's word. Items that a machine cannot check are not part of the ticket DoD.

### Before work starts (Definition of Ready)

- The ticket has a description, acceptance criteria as verifiable scenarios and a list of affected modules.
- All blocking tickets are closed.
- A budget is set: time and tokens. Default 60 minutes and a token ceiling by role (proposed).
- Size: the ticket fits into one agent session. Guideline up to 400 changed lines (proposed); larger ones are split at planning.

### Done

1. Code is in a separate ticket branch, with changes in one repository only and within the declared modules. Going outside is flagged and requires a justification in the report.
2. All check commands from the project profile pass: build, types, linter, formatting.
3. All existing tests pass. No test is deleted, skipped or weakened, and Gherkin scenarios are unchanged (FR-22, FR-54).
4. The e2e tests of the scenarios the ticket belongs to pass. They contain no unexpected 4xx and 5xx responses and no console errors.
5. Test coverage of the changed code is not below the project profile threshold. Default 80% of lines (proposed).
6. Mutation tests on changed lines: at least 70% of mutants killed (proposed).
7. If the ticket changes the database schema: the migration applies to an empty database and to a previous-version database, rolls back, and database invariants hold.
8. If the ticket changes an API contract: the breaking change check passes, and clients and types are regenerated.
9. A verifier agent with a clean context has checked the diff against the acceptance criteria, rules and area pitfalls. By default this and item 2's linter are done once, for the whole epic, before it is merged into `dev` (FR-21).
10. The change has passed the merge queue: rebased onto the fresh epic branch, items 2-6 green again on top of it, the branch merged as one commit.
11. The scanner found no secrets in the diff.
12. The ticket is closed in beads with a report: what was done, links to commits and tests, time and tokens spent. Problems found along the way are filed as new tickets.
13. The cost record and the ticket's signals (retries, failures with reason codes, overrun) are in the event journal.

### When a ticket is escalated instead of closed

- 3 verification failures in a row (proposed) after a replanning attempt.
- A budget overrun of 2 times (proposed).
- A contradiction in the specification or a need for a decision outside the autonomy boundaries.
- A check or a test would have to be weakened.

## 9. Platform V1 Definition of Done

V1 is ready when the component acceptance tests (9.1) pass and the three stages of control runs on the "Modul Steel" project (9.2) are completed. Thresholds marked "(proposed)" need to be agreed with Ivan.

### 9.1 Component acceptance tests

- [ ] The system deploys with one command on a clean Mac following the README in 30 minutes (proposed) without manual edits.
- [ ] Subscription authorization works by token in a container, without a browser.
- [ ] When the limit of the only account is exhausted, the run pauses and resumes by itself. A second account is added to the pool by configuration, without code edits, and work is distributed between the two.
- [ ] The scheduler exceeds none of the three ceilings: hardware, limits, ready tickets.
- [ ] A forced kill of the orchestrator and a machine reboot mid-run lose no closed tickets; taken tickets return to the queue.
- [ ] The "pause" command stops the run, and the resume command continues it from the same place.
- [ ] An agent cannot push to the epic branch, `dev` or `main`; the attempt is rejected by git permissions.
- [ ] An attempt to delete or skip a test or to change a Gherkin scenario is caught by the diff check and escalates the ticket.
- [ ] Of several simultaneous claims of one ticket in the orchestrator exactly one succeeds. An agent container has no access to beads.
- [ ] Pushing beads state to the remote of the service repository does not trigger CI.
- [ ] An epic touching two repositories is delivered as a set of linked pull requests with a list of commits verified together. A breaking API contract change is caught by the check.
- [ ] A Linear feature that can be started is chosen and run without a human; a question, a blocked issue and an issue of another person are not. The system moves the feature across statuses and publishes a summary, not tickets.
- [ ] An agent's question appears in the Linear feature tagging the person from the responsibility map; the answer unblocks the tickets.
- [ ] A knowledge base document kept in Linear reaches the roles named in the profile and no other role; an ADR that is not accepted reaches no role; an agent cannot change a document, and it never appears in a ticket's diff.
- [ ] A knowledge base document edited in Linear during a run pauses the affected tickets and raises a question; the new text is not used before the answer.
- [ ] An agent's comment and status change appear in the Linear feature without a human; a plan with a blocking question does not start before a human answers; an epic with a blocking finding is not merged; nothing Forge does reaches `main`. The Linear token is absent from containers, prompts, logs and reports.
- [ ] The "e2e before code" gate: a scenario without a test, or a test that passes before the implementation, stops the feature's tickets from starting.
- [ ] Mutation gate: a ticket with a deliberately weak test is returned to the executor with the list of surviving mutants.
- [ ] Database invariants: a scenario that violates an invariant fails the gate. A migration that does not apply to a previous-version database or does not roll back is rejected.
- [ ] QA in a browser: an artificially injected 500 response, a console error and a request allowed to the wrong role are found and filed as tickets.
- [ ] Cost journal: there is a record for every agent call, the ticket total is written to beads, and the daily summary with efficiency metrics arrives in Linear.
- [ ] Epic budget: a warning arrives at 80%, and at 100% the run pauses and asks a human.
- [ ] Fast loop: after two failures with the same reason a project pitfall appears, and the next executor receives it before starting work. A pitfall that weakens a check is rejected.
- [ ] After a run, an issue for manual review of unreviewed pitfalls is created in Linear tagging the responsible person.
- [ ] The analysis agent opens at least one pull request to the rules based on the signal journal, with the reference task result (after stage A, once a reference set of 10-15 tickets is collected).
- [ ] The executor cannot change rules, skills and pitfalls: read-only access.
- [ ] A project pins the platform version. Releasing a new version does not change the current run; updating and rolling back the version is one command.
- [ ] The scanner finds no secrets in repositories, logs and reports.
- [ ] Provider-dependent code exists only in the adapter; checked by review and by an automated search over the orchestrator code.

### 9.2 Greenfield control run

Runs are performed on the "Modul Steel" project (an ERP: React + Next.js, NestJS, a worker) from empty repositories with input per the table in section 3. We move to the next stage only when the previous one has passed on its metrics.

| Stage | Size | What it proves |
|---|---|---|
| A | 10-20 tickets, one code repository, a few hours | The pipeline works from input audit to pull request. Cost per ticket is measured, the reference task set is collected |
| B | 40-60 tickets, frontend and backend, about a day | Several repositories, contracts, the merge queue, the pause on limits and the fast pitfall loop work |
| C | 100-150 tickets, 3-4 days | The target scenario. One successful run is enough |

Stage C metrics. The same criteria apply to stages A and B, except duration.

| Criterion | Threshold | Data source |
|---|---|---|
| The run reached the acceptance gate | yes | run report |
| Duration from the start of the epic to pull requests | at most 96 hours | run report |
| Tickets closed per the ticket DoD without a human | at least 90% (proposed) | beads |
| Requests to people after the start of the epic | at most 5 per run (proposed) | Linear |
| Manual interventions in the system (manual restart, state edits) | 0 | orchestrator journal |
| E2e regression over all Gherkin scenarios on the epic branches | 100% green | CI |
| Database invariants in regression | 0 violations | CI |
| Full mutation run of the epic | at least 70% killed mutants (proposed) | CI |
| Open high-severity QA bugs at acceptance | 0 | beads |
| Epic branch green after every merge | 100% of merges | CI |
| The product builds and starts with one command | yes | check at the epic gate |
| Deleted, skipped or weakened tests without a human decision | 0 | diff check |
| Limit exhaustion handled by a pause, not a crash | 100% of cases | orchestrator journal |
| There is a cost record for every ticket | 100% of tickets | event journal |
| First-attempt share, waste share, repeat rate | measured, no threshold (baseline for later versions) | event journal |
| A human accepted the pull request set | yes | feature status in Linear |

V1 counts as delivered after one successful stage C run. If one subscription is not enough for 96 hours, the number of accounts for stage C is determined from the stage A and B measurements.

## 10. Risks

| Risk | Why it is dangerous | What we do |
|---|---|---|
| Anthropic's terms forbid several personal subscriptions for one person or long automation on a subscription | Account blocked mid-run | Check the terms before the first run. The pool also accepts API keys; pool composition changes without rework |
| Subscription limits become the real ceiling before hardware does | A 150-ticket epic does not fit into 3-4 days | Model tiers by role, short context, cost measurement on the first run, the account pool |
| Tests are written by the same agent from its own understanding | Code and tests agree with each other but not with the specification | E2e tests are built from acceptance criteria separately from the implementation; the verifier is not the author |
| Incomplete or contradictory input | Agents invent requirements | Input completeness check before the plan, ticket blocking on a contradiction (FR-24) |
| The provider boundary leaks | Changing the provider requires rewriting the platform | The provider is isolated in the adapter; from version 1.1 a run of reference tasks on a second provider (FR-31). Prompts will have to be retuned anyway |
| Conflicts between parallel agents (shared files, migrations) | A red epic branch, rework | Merge queue, no simultaneous tickets on the same files, one owner of migrations |
| Rules grow and contradict each other | Agents stop following them | Size limit, cleanup, promotion to automated checks, human acceptance |
| Beads changes quickly; between two copies of the database a later write silently replaces an earlier one (checked on 1.4.0) | Races when taking tickets, lost statuses | One database with a single writer, the orchestrator (FR-9). Pin the beads version, the claim test from 9.1 |
| Verification depends on the stack more than anything else | Universality turns out to be declarative | Trial on one stack; a second stack only after a full successful run of the first |
| One 100-dollar subscription is not enough for a 150-ticket epic in 3-4 days | Stage C fails on duration | Measure cost per ticket at stage A, calculate the number of subscriptions needed, add an account to the pool |
| Pitfalls created by agents contain wrong requirements | Agents follow wrong hints, quality drops unnoticed | A pitfall only adds requirements, regular reminders about manual review, the repeat rate |
| Agents post noise or something private to Linear | People stop reading the feature; a secret leaks | Only questions, blocks and status changes at once (FR-62); a secret scan of every post; agents hold no Linear token (FR-73) |
| The remaining subscription limit cannot be known in advance | The scheduler learns about the limit only from a refusal, part of the work is lost | A manual check before designing the scheduler; fallback: an estimate from the cost journal |

## 11. Open questions

### Needed before implementation starts

- [ ] Responsibility map: question areas and people in Linear. Ivan will send it. Ivan is recorded as the default responsible person for now.
- [ ] Names of the Linear feature statuses by which the system moves work.
- [ ] Checking Anthropic's terms for long automation on an organization subscription and for several subscriptions.
- [x] Manual check: beads sync in a separate repository with concurrent writers. Done 2026-12-18; result in the technical design, section 12.2.
- [ ] Manual check: whether the remaining limit can be known in advance on a subscription and whether the agent reports the token count for each call.
- [ ] Manual check: token login in a container without a browser.
- [ ] Input documents of the "Modul Steel" project for stage A: PRD, specification, mockups.
- [ ] Agree the numbers marked "(proposed)": attempt limit, ticket budget and size, coverage and mutation thresholds, share of autonomously closed tickets, number of requests to people, pitfall reminder thresholds.

### Can be decided later

- [ ] How many subscriptions stage C needs. Decided from the stage A measurements.
- [ ] Is the platform used by one team or several? Do developers work on the same features at the same time as agents? This determines whether the beads server mode is needed.
- [ ] Will there be customer repositories where our files cannot be committed?
- [ ] How project secrets reach the agents: a file on the machine or a secret manager?
- [ ] Are dynamic workflows useful inside a ticket: study the example from claude-cookbooks and decide whether to include them in the Claude adapter.
- [ ] When and where we move the system to a VPS.
- [ ] When we add mobile and where we build iOS (a Mac is needed).
