---
title: "Chief of Staff context"
description: "One bot can work in several groups without loading every group's transcript on each turn. `assembleTurnContext` in `packages/adapters/src/context/assemble.ts` uses the current…"
source_path: "docs/memory/chief-of-staff-context.md"
---

> [Source: docs/memory/chief-of-staff-context.md](https://github.com/ArdurAI/ardur-bot/blob/__ARDUR_BOT_SOURCE_REF__/docs/memory/chief-of-staff-context.md). Edit the source file, then run `python3 site/scripts/sync_docs.py` to refresh this page.

One bot can work in several groups without loading every group's transcript on each turn. `assembleTurnContext` in `packages/adapters/src/context/assemble.ts` uses the current group's brief and bounded thread history. Direct conversations use the same pipeline.

## Layers and caching

`ContextBudgetsSchema` in `packages/contracts/src/context.ts` defines character budgets. The owner can change space defaults through `context.configure`; `context.settings` returns effective settings.

| Layer, in order | Default characters | Source | Changes |
| --- | ---: | --- | --- |
| Identity, instructions, rules and exposed tools | 64,000 | Bot and account instructions, executor rules and selected tool schemas | Stable while configuration is unchanged |
| Group brief | 6,000 | Group-scoped journal document | Per turn |
| Compaction summary | 4,000 | `Thread.historyCompactionSummary` | Per turn |
| Recent messages | 12,000 | Current thread, newest messages first when fitting | Per turn |
| Recalled documents | 6,000 | Authorized semantic provider or local lexical lookup, with citations | Only when the lexical recall gate opens |
| New message | 48,000 | Request plus current execution guidance | Per turn |

When the gate stays closed, the bot can still search its notes with `recall_memory` in the owner's own chats, groups and routines. Without a semantic provider this search compares words too. In the owner's own work, notes that either way brings count as read for the question before a message to other people.

The first and last defaults resolve budgets that were not specified for those layers. An oversized instruction block or request fails explicitly instead of silently dropping instructions. Other layers fit within their bounds, including brief, summary and recall framing. Counts cover text supplied by the assembler and the names, descriptions and input schemas of exposed tools. Capabilities chooses eager or deferred discovery before assembly; hidden schemas are not charged to the stable budget. Images and provider protocol envelopes remain outside these character counts. The 64,000-character stable default accommodates the eager builtin schemas plus instructions; explicit smaller space budgets remain enforced. Token usage is measured separately when reported by the provider.

Account “Instructions for all bots” and profile hints use `botInstructionText` inside the stable prefix. The bot’s own instructions explicitly take precedence. The run retains dev’s account revision and `human-settings` provenance for resume. Plugin instructions share the same stable budget.

Clock, workspace and continuation guidance belong to the new-message layer. They cannot change the stable prefix on every turn. Native runtimes start a fresh session with assembled history because resuming their hidden history would bypass these limits. Controlled comparisons retain their captured inputs.

`markStablePrefix` in `packages/adapters/src/context/provider-cache.ts` marks the stable system block with Anthropic `cache_control: { type: "ephemeral" }`. Anthropic caches a prefix spanning tools, system and messages, subject to model minimums and cache lifetime. Tool or instruction changes can invalidate that prefix. See the official [Anthropic prompt caching documentation](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

OpenAI-compatible and Ollama connections use the provider's automatic prefix reuse, without a custom cache marker. Compatibility alone does not guarantee caching or usage reporting. OpenAI documents automatic exact-prefix caching in its [prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching). Ollama documents `prompt_eval_cached_count` in [API usage](https://docs.ollama.com/api/usage); a compatible endpoint may omit that counter. Missing cache measurements remain `null`, including when only some calls report them. Native runtime adapters forward reported cache counters and account for cumulative notifications as deltas.

## Briefs and safe writes

`packages/memory/src/briefs/` owns formatting, protected edits, tool-result capture and maintenance. Each brief uses scope `group`, key `<botId>:<groupId>` or `<botId>:direct`, and the existing memory journal. `BotBrief`, mapped to `bot_briefs`, holds maintenance state rather than a second copy of document content.

The fixed Markdown sections are Goal, People and bots, Open items, Last decisions and Pointers. Section limits are 700, 800, 1,700, 1,300 and 1,300 characters; headings and spacing keep the whole document below 6,000. A human edit during the preceding hour protects existing bytes. Automatic changes can only append within Open items. A stale revision gets one append retry against the latest content. A second conflict leaves the brief pending. Automatic general memory saves follow the same append-on-conflict rule; human revision conflicts remain explicit. The `remember` tool appends a fact with the revision it observed, preserving other groups' facts when writes overlap.

After a group or direct reply is published, `run.continue` queues a separate `briefs.maintain` job. The executor only persists bounded tool results; it never awaits a brief model call on the reply path. The periodic drain recovers a rejected or interrupted enqueue. `refreshRunBrief` uses its immutable runtime pin, no tools, at most 2,000 output tokens, a 30-second deadline and bounded JSON input below 30,000 characters. It supplies recent messages, a bounded redacted tool-result record, the prior brief, the thread summary and structured delegation cards. Cards preserve acceptance state; prose cannot establish task acceptance. There is no Board model in this checkout, so no board item identifiers are invented.

Before resolving a model, a cheap normalized-text check skips greetings, acknowledgements, information questions and assertions already present in the brief. New card timestamps, changed numbers, negation and changed word order keep maintenance eligible. Unrecognized phrasing is treated conservatively as new evidence. Skips advance the checked message watermark without changing the document revision or “Rewritten” time.

Failed brief maintenance records a reason and its next eligible time. Transient failures wait 10 minutes, 30 minutes, 2 hours, then 24 hours (daily thereafter). Typed model-pin or connection refusals, credential rejection, and runtime session-start/context-limit failures go straight to the daily step; unknown errors stay transient. Sweeps and duplicate targeted jobs respect the deadline. A new pending source run clears the wait, as does saving the bot's model settings, its group model, or the model connection it uses; completed rewrites and unchanged evidence reset the counter. Retry-state resets run best-effort after settings commit; a cleanup failure does not fail the save, and the existing retry deadline remains. Successful resets invalidate an in-flight attempt's stamp without removing its lease, so a late failure cannot restore the old wait. The stored source pin is never silently replaced. Web, desktop and mobile show the last reason and “Next try at” only inside the opened brief. A computer sleep that encounters the typed missing-engine error finishes without worker retries and stores its reason on the computer card; further sleeps are not scheduled until its connection configuration or kind changes (Reset clears the mark). An engine returning by itself does not clear this mark; change the connection settings or use Reset. Other engine errors retain the existing worker retry behavior.

Unavailable models leave content unchanged with a recorded reason. There is no alternate model or Auto Review dependency. Brief calls count toward recorded usage and existing task limits; they add zero calls for unchanged turns and one bounded call in the background when new evidence needs maintenance. This can consume paid provider quota. Scripted runtimes do not synthesize briefs.

The deterministic cost fixture in `packages/adapters/src/context/brief-maintenance.test.ts` records one call with 227 input tokens and 11 output tokens for new evidence, and zero calls or tokens for unchanged evidence. Its lexical tokenizer is an offline test counter, not a provider billing estimate. The scheduling fixture in `packages/adapters/src/background-job-handlers.test.ts` uses a 25 ms reply and a 500 ms model delay: the previous awaited ordering takes 525 ms; the queued ordering delivers in 25 ms. Real model latency and token cost remain provider-reported measurements.

`maintainBriefs` runs every ten minutes through the existing background-job host. Graphile uses its cron entry; the local API reconciler queues a drain at startup and every ten minutes, retrying a rejected enqueue on its next reconciliation tick. Each drain selects at most five dirty briefs and retries them sequentially. A later message from another bot also makes an existing brief dirty. A bot with no prior run has no runtime pin to maintain from; its empty structured brief becomes populated after its first turn. History generation checks prevent a rewrite that started before clearing a thread from committing afterward. Briefs remain durable memory when conversation history is cleared.

## Routing and concurrency

`routeIncoming` in `packages/adapters/src/routing/route.ts` uses no model:

1. Explicit mention. A message that opens by addressing a member by name counts too, with or without "@" — `resolveAddressedBotIds` in `packages/core/src/group-mentions.ts` matches whole names at the message start (optional opener word, punctuation- or opener-closed), so a name used mid-sentence as a subject does not reroute.
2. Reply target.
3. Group coordinator.
4. Sender's last active thread.
5. Space coordinator.
6. Default coordinator, or the first eligible member when none is configured. This records `default` and displays "Routed by default".

Group mentions retain existing explicit multiple-bot and `@everyone` behavior; several members addressed by name at the start each answer, the same as several @mentions. `admitRoutedDispatch` runs inside dispatch admission after nonce replay. Existing grant limits, reply authorization and external room binding still apply.

`claimBotRun` serializes admission with database locks in bot-then-thread order. A bot's active run leases and its own brief-maintenance leases consume the same capacity. Defaults allow three concurrent runs per bot across threads. A direct thread admits one run at a time. A group room admits several bots at the same time, up to the room's "Bots answering at once" setting (1–8, four when the room never set it, stored as the group's room policy in `packages/contracts/src/room-policy.ts`); a bot never holds two runs in the same room, and only its own brief refresh holds its next run there. The bot owner can set 1–16 concurrent runs in bot settings; a null bot override inherits the space default. Queued runs remain in the runs table and use the existing job retry path. Thread compaction is scheduled immediately after eligible turns through the existing compaction job.

## Metrics and surfaces

`Run.contextSnapshot` records layer sizes, recall calls, routing rule, queue wait, time to first text token and reported input/cache tokens. `run.context` events update both clients. Resumed runs preserve their first-token measurement and accumulate recall and usage totals; layer sizes describe the latest assembly. Queue wait measures admission delay separately from model response latency.

`metrics.context` returns owner-scoped per-bot totals and per-bot/per-group aggregates for the current UTC day and trailing seven days. Percentiles use nearest rank. Cache hit ratio is total reported cached input tokens divided by reported input tokens for runs with complete valid cache measurements. Sample counts expose measurement coverage. Unknown values render as an em dash.

There is no `registerDashboardPanel` registry in this checkout. Web and Electron load Context controls through `apps/web/src/components/ContextEntry.tsx` and show the Context section in bot settings and current/recent run metrics in the conversation header. Group settings expose each member's brief. Mobile uses native controls, the same contracts and read-only brief content with translated labels. Brief content remains the stored document's language.

Offline tests cover the assembler, recall gate, routing, revision conflicts, human protection, concurrency, maintenance, metrics and both clients. `packages/testkit/src/context.postgres.test.ts` exercises the API, executor, model emulator and real journal across two groups. `apps/web/e2e/context.spec.ts` captures the two-brief settings view and default-routing header in a headless browser.
