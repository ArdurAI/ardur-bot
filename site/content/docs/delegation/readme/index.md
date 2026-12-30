---
title: "Delegation admission"
description: "Every new direct message, group handoff, helper and lasting child enters through"
source_path: "docs/delegation/README.md"
---

> [Source: docs/delegation/README.md](https://github.com/ArdurAI/ardur-bot/blob/__ARDUR_BOT_SOURCE_REF__/docs/delegation/README.md). Edit the source file, then run `python3 site/scripts/sync_docs.py` to refresh this page.

Every new direct message, group handoff, helper and lasting child enters through
`admitDelegation` in `packages/db/src/delegation.ts`. The caller creates any task,
run or child bot in the same transaction. Refusal rolls the transaction back and
returns a typed, one-sentence problem. Existing bots retain their own resolved
pin. Helpers and new children inherit the parent's captured pin, connection,
optional runtime kind and computer policy.

## Limits and accounting

Transactions that touch both rows lock the coordinator thread before the root task.
This order covers admission, worker card updates, cancellation, acceptance, rework,
completion finalization, input pause, and coordinator wakes. `delegation_roots` persists the
counters so separate workers share the same limits. Defaults are one level of
delegation, four active descendants, six hops, twelve total descendants,
120,000 tokens and one hour from the root run's creation. Each admission reserves
10,000 tokens and shares the root deadline. Cycles are rejected before depth is
checked. These are server defaults, with no P1 budget editor.

Token usage includes the coordinator and helpers. Recorded consumption replaces
reserved tokens; terminal workers release unused reservations. A refusal reserves
nothing. Provider usage can arrive after a completion, so late usage increases
consumption without releasing an already released reservation. Enforcement uses
reported token usage; an in-flight provider response can cross its reservation
before the next stop check. A worker over its reservation is stopped before its
next step, while a turn that has already ended over it keeps its answer. This is not
a prepaid billing guarantee.

Outside a goal, spending past the task's token budget refuses new admissions but
never takes back a reservation already admitted: each worker stays bounded by its
own reservation, while a stopped task or a passed deadline still stops every worker.
A provider broker follows the same rule. Outside a goal, an admitted worker is
checked only against its own allowance, and reservations already handed to room
members do not block the coordinator's own request.
A coordinator on a native runtime reports its whole turn's usage as the turn ends,
which is just before its room workers can start. A goal's budget remains the
owner's cap for its whole tree.

Usage rows and events record root task, delegation, requester, actor and depth.
Money remains null without pricing provenance, including local and subscription
usage.

## Authority and destination

The admitted ceiling intersects requester, recipient and space policies, inherited
authority, and any Dispatch device/channel grants. Execution rechecks current
policies. A recipient cannot gain an MCP tool by borrowing a broader recipient
assignment: both the recorded tool intersection and the requester's current grant
must allow it. Scoped installed and Pipedream connections use their existing
resource identities. Connector routes without a stable resource identity are
refused during delegation; this includes the current resource-less Composio routes.

Allowed model destinations can be set for a bot or space: any, local only or exact
listed hosts. Local means a loopback endpoint, not a provider name or a LAN address.
Unknown destinations pass only an unrestricted policy. The root resolver checks
its resolved endpoint; admission also checks the requester policy. A connection
edit that changes the admitted destination refuses execution. This policy checks
model destinations, not every possible network operation performed by tools.

## Completion, approval and stop

The bot the human addressed is the coordinator. Peer progress is retained as
`delegation.progress` events without notifications. Finishing a worker writes one
durable message in the coordinator's thread, keyed by the delegation id. A bot created
with a first task also keeps its answer in its own chat. Completion
says "completed, awaiting acceptance". `accept_delegation` explicitly accepts it and
updates that same summary; completion never implies acceptance. An owner can ask
the coordinator to accept a specific handoff.

Approvals stay bound to the original execution effect. Their single coordinator
card names both requester and acting bot. Delegated approvals do not offer a
persistent "Always" grant.

`requestCancel` records `cancel-requested` throughout the tree. Executors abort
their own work and reuse Dispatch's background-work stop confirmation. Only then
is cancellation confirmed and remaining capacity released. Stop also covers runs
waiting for input or computer takeover. After a worker restart, stopping its parent
confirms and releases any remaining helper admissions owned by that run.
Goal exhaustion invokes that cancellation in the same database transaction as the
terminal goal event, so a crash cannot leave an exhausted goal with unrequested
live runs. A room message skips runs from exhausted or cancelled goal roots.

`delegation_status`, `stop_delegation` and `accept_delegation` expose ids and lifecycle
to the coordinator. The first two accept an optional earlier root task id. Web
Activity shows requester-to-worker lines and a tree Stop control; mobile shows the
same read-only lines. A running descendant keeps the tree visible even after the
coordinator finishes.

## Task files

Delegated work receives a durable directory under `tasks/<root>/<delegation>` on
the selected computer. If its source workspace is the top folder of a Git repository
with a commit, it receives a detached worktree; otherwise it receives an artifact
directory. A repository in a folder above the source is never used. Helpers use their
own workspace when invoking parent-executor tools. Command recordings resolve the
same working directory as execution. Workspaces are organizational isolation,
not security boundaries. Absolute paths and shell authority remain governed by
the existing computer and approval policies. Worktrees and artifacts are retained;
there is no automatic cleanup or merge into the source checkout.

## Review and rollout

Apply `20260924000100_delegation_admission` before updated API or worker processes.
It uses the mapped `spaces`, `bots`, `runs`, `usage_records`, `delegation_roots` and
`delegations` tables. Existing history is not backfilled with invented lineage or
prices. Drain old workers before switching admission behavior so an old process
cannot bypass the new admission transaction.

Offline tests cover shared fake-worker admission, refusal rollback, snapshot
inheritance, policy intersection, locality, cancellation states, one summary,
explicit acceptance, approval routing, usage attribution and the existing dispatch
paths. They do not replace a PostgreSQL migration test or a live provider stop test.
The web Activity E2E adds a `delegation-lineage` screenshot for CI.

Operators notice one coordinator and fewer interruptions. Builders get durable
limits and task files. Researchers can inspect the actual executing pin. Team
leads can attribute usage and approvals. Local-first users can refuse remote or
unknown model destinations. P2 task cards and P3 comparisons are described below.

## Task cards and Team (P2)

Every new admission saves a validated card in `Delegation.card`. Request tools accept
`card: { goal, inputs, doneWhen, deadlineAt }`; `deadlineAt: null` means no requested
deadline, while the root's execution deadline still applies. Inputs are text, file
artifact ids, HTTP(S) URLs, or a document id and revision. Files and document revisions
must belong to the requesting user and space. Free-text requests produce a card with
an empty checklist; long requests retain the remainder as bounded text inputs.
Admission alone supplies requester, worker, effective approval boundaries, execution
snapshot and budget. A responsible human is included only in shared spaces.

Workers receive a framed envelope and a plain sentence. `report_progress` changes
only the card and timeline; blocked updates require a reason and an action.
`attach_artifact` accepts ids of artifacts from the worker's run. `complete_task`
requires one report per checklist index and cannot complete over a pending approval.
Reports are worker claims, not acceptance. `accept_delegation` is the coordinator's
review action. `reject_delegation` returns the card with a reason and reserves another
attempt under the existing deadline, descendant, concurrency, hop and token caps.
The pin and authority stay fixed. Rework updates the original summary rather than
creating another human message. References contain ids, never artifact content.

The Team board is available with at least two bots. It projects run, delegation and
approval records; message text never decides state. Expanded rows show the review
chain, checklist, persisted timeline, executing snapshot, artifact ids and token
usage. Money is shown only with its recorded pricing provenance. Web and Electron
share the board; mobile presents native list controls for Stop and Accept. Thread
events refresh the web board; foreground refresh repairs unavailable streams and
roster changes. Signed mobile devices use their existing read, stop and consequential
scopes for Team reads, Stop and Accept respectively. Nothing adds push notifications.

Apply `20260924020000_delegation_task_cards` after the P1 migration and generate the
Prisma client before starting updated processes. Existing rows retain a null card;
no historical task definition is invented. Test the migration on PostgreSQL before
rollout. This change requires no new runtime dependency or hosted service.

Operators see quiet, explicit work states and a separate OK step. Builders inspect
the executing pin and approval ceiling. Researchers retain checklist reports and
artifact references. Team leads get a review chain and attributed usage. Local-first
users retain the admission locality boundary and can run the board without a cloud
service.

## Compare mode (P3)

In a one-to-one chat, the composer's **+** menu offers **Compare with…** once there is
a draft and the space has at least two bots. A Team task card offers **Run on other
bots**. Both select two through four existing bots, including the current bot.
Preview resolves their pins before the owner starts the run and displays the
aggregate token reservation. The optional merge reserves one additional run. Hosted
providers may bill separately for each run; neither the preview nor the results
invent prices.

`packages/contracts/src/comparison.ts` defines the frozen input, participants,
results, merge and JSON export. `packages/adapters/src/comparison.ts` orchestrates
ordinary P2 `prepareDelegation` admissions in one transaction. The root coordinator
record is an orchestration receipt, with no model call. Only that comparison's
validated parent may admit its own coordinator as a participant. Normal delegation
cycle checks are unchanged. A failure at any admission rolls back every child and
the merge hold. Retries with the same nonce reuse the existing comparison; changing
the request with that nonce is refused. Pins or computers that changed since the
preview require another preview.

The snapshot captures text, the coordinator's environment note (its saved
instructions, or its name/title/description), artifact identities and hashes, the
original task card, and explicit document revision contents. Each participant gets
the same snapshot. Artifact reads validate ownership and the captured SHA-256 hash.
The result remains reproducible only to the extent that the provider discloses its
model revision and external sources stay available.

`packages/adapters/src/comparison-execution.ts` replaces the runtime input and
exposes only web lookup, task progress, questions and reads of attached artifacts.
It removes ambient history, persona memory, scratchpads, saved skills, steering,
native conversation reuse, helpers, peer messages, connectors, shell and shared
filesystem tools. The executor also refuses hidden tool calls and skips memory
session creation and scripted memory/file writes. No mutable memory is read, so
the memory provenance flags are false. Explicit frozen document revisions are
task inputs. Text artifacts are paged and binary artifacts are returned as base64;
supported images are passed as image input. A model/runtime that cannot interpret
an attached format must report that limitation; no conversion service is added.

Native comparison requests carry the same restriction across the host bridge.
Claude Code uses its documented safe mode and disables automatic memory; Codex
disables project document discovery, additional developer instructions, discovered
skills, personality overrides and memory use/generation for that session. An
unreadable skill inventory or a skill change stops the participant. Both retain the
existing native tool restrictions and pin checks.
An unsupported runtime flag fails that participant rather than changing its pin.
The native CLI launch controls still need a live host check when upgrading a CLI.

The web/desktop panel keeps columns in participant order. It shows separate
outputs, source links, selected pins, reported model/version, duration, tokens,
cost only with pricing provenance, and partial or failed outcomes. A configured
model id or a CLI version is not substituted for an unreported model revision.
Provider adapters that do not expose the actual model leave it unknown. The
existing `AskCard` answers a particular run using its original approval record;
the other participants continue. Mobile exposes authenticated read-only lists and
horizontally paged results, including existing merge results.

Each answer also appears in the current bot's chat as "Comparison, &lt;bot&gt;: completed."
A comparison never waits for acceptance, and a finished one does not take a bot's place
on the Team page.

**Merge selected** first previews the selected merge bot's resolved pin. Confirmation
creates one separate P2 run. Its input contains only the selected completed outputs,
the name and model of the bot behind each one, their source message/artifact ids,
citations and provenance, plus the instruction to preserve disagreements. It gets no
original task, ambient history or unselected outputs. The merge consumes the held
reservation, or confirmation explicitly authorizes another reservation under the
original root caps and deadline. A comparison has at most one merge. Rework of a
comparison task is refused; a new comparison freezes a new task instead of silently
revising this experiment.

`export.comparison` is the existing export router's versioned JSON path. It contains
the frozen inputs, participants, output message/artifact ids and text, usage,
timestamps and any separate merge. Reads and exports require current space
membership and requesting-user ownership. Device access permits comparison reads
but no start or merge operations. Comparisons cascade when their space is deleted.

Apply `20260924050000_comparisons` after `20260924040000_host_bridge`, then run
`pnpm db:generate`. The migration adds `comparisons`, `comparison_executions`, and
nullable comparison lineage on existing runs and delegations; no old data is
rewritten. Stop old workers before starting comparison runs: they do not enforce
the controlled-input boundary. PostgreSQL migration application and real hosted
provider/CLI execution remain deployment verification steps.

Offline tests exercise real P2 admission and rollback, shared caps and reservations,
frozen input equality, hidden-tool refusal, local approval state, participant order,
separate pinned merges, export schemas, cross-space rejection, web interactions,
native launch controls and mobile paging. The web E2E opens the composer flow and
captures `delegation-comparison` for CI. The desktop Playwright suite is not part of
local verification.

The researcher gets separate sourced outputs and inspectable provenance. The
builder can inspect fixed pins, budgets and failures. The operator sees one task
and can answer each approval in place. The team lead retains the existing task
cards, authority and audit trail. The local-first user keeps local providers and
locality policy; compare adds no hosted dependency.

Visible copy is limited to the entry/actions (**Compare with…**, **Run on other
bots**, **Merge selected**), orientation (**Same task, N bots**), necessary budget
disclosure (**N runs with these models; hosted providers may bill per run**), and
existing status/provenance labels such as **Not reported**, **Waiting for approval**
and **Failed — reason**. Detailed inputs, environment and computer information are
collapsed. The budget disclosure is shown before execution because each extra run
may incur a charge; the status labels remain visible because missing or paused
results must be distinguishable from successful output.

## Room coordinator asks

A group can name one member its coordinator. Routing does not change: an explicit
@-mention, a mention chip, `@everyone` or a reply still wakes exactly those bots, and
any other room message goes to the coordinator. The coordinator's model decides what
the message needs; the router never reads prose.

On a room turn it was not handed, the coordinator receives short coordinator guidance
and a member list in its bounded history. Each line gives a member's name, id, title,
description and up to four saved skills, then what its run records say: working,
queued or waiting for the owner in this room (with the task's card goal or prompt),
busy, queued or waiting elsewhere (without the task text), unavailable, or free, and
what it last finished, failed or stopped here. The list uses no model call. It is cut
between members, never partway through one, when it does not fit its budget.

`ask_members` (`packages/adapters/src/group-ask.ts`) takes member ids or exact names,
or `["all"]`, and one request. It refuses unless the caller is the room's current
coordinator, the run is still running and team messages are not paused for the room
or space. In one transaction it sizes the coordinator's task budget for the asked
members (each keeps a goal-sized worker reservation; the twelve-descendant, hop and
one-hour limits are unchanged, and a goal's budget is never raised), admits one
`group-handoff` delegation per member with a `group-ask:<round>:<run>:<call>:<member>`
key, posts one coordinator message that addresses the asked members, and queues one
turn per member in the room. Each admission is audited like a handoff, with a
`group.handoff` event marked `mode: "ask"`. A member refused by admission is reported
back with its one-sentence reason while the others are asked, and a member is never
asked twice in one turn. Asked members run with the delegated authority ceiling, so
their tool calls keep their normal approval cards.

While messages are paused for the room or space, `handoff_to_bot` refuses in the same
way. A pause of the whole space also holds `message_bot` in private chats. A message
that was already sent is still worked on, and its result appears in the sender's chat.
A running goal's own assignments are not messages: Stop ends those.

Runs in one room take turns, so the coordinator cannot wait inside its turn. Instead
each asked member answers in the room under its own name, and its delegation settles
without the usual "awaiting acceptance" summary. `wakeCoordinatorForGroupAsk`
(`packages/db/src/group-asks.ts`) runs whenever an asked member's run ends: once every
asked member has answered, failed, stopped or is waiting for the owner, it accepts the
answered delegations and queues one `ask-wake:<round>:<run>` follow-up turn for the
coordinator, whose history then carries every result. A person's Stop, a cancelled
task, a paused room, a changed coordinator or a coordinator that already took another
turn settles the ask without waking anyone. A busy coordinator is retried by the job
reconciler, and an ask whose members never settle stops waiting fifteen minutes after
its deadline. A follow-up turn may ask one more round; after that the tool is hidden.

Offline tests cover the directory content and its read-only loading, target selection,
fan-out with a refused member, pause and round limits, replay, the fan-in outcomes and
budget sizing. `packages/testkit/src/journeys.test.ts` exercises a status question and
an everyone ask end to end on PostgreSQL in CI.
