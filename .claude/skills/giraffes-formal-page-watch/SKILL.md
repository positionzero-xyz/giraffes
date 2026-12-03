---
name: giraffes-formal-page-watch
description: Model-check page-watch alerts when changing watch polling, expiry, /watch stop, inbox ordering, or the watch outbox in Giraffe.
---

# Check page-watch alerts

Giraffe puts a chat command ahead of a new page check or its returned result, rejects results that come back at or after expiry, and drops a notice that is still waiting when a stop takes effect.

A stale alert can prompt someone to act on a watch they stopped or expected to have ended.

## Run the check

Run this from the repo root. Use a fresh folder for each run. In a staged copy of this skill, point the command at its local check.py.

~~~text
python -I -X utf8 .claude/skills/giraffes-formal-page-watch/check.py --out page-watch-check
~~~

The checker uses Java 21.0.13+9 and TLC 1.7.4. It looks for Java and tla2tools.jar under ~/.pstack-tools/tla. Set GIRAFFES_TLA_JAVA and GIRAFFES_TLA_JAR to override those paths.

Look for five PASS lines. The code check must say it got pass. Each broken check must report its named rule. The exit status is zero only if every result matches. Each output subfolder contains the model, config, and full tlc.out.

| Rule | What it checks | Broken check |
| --- | --- | --- |
| NoReadStartsWhileStopWaiting | A waiting stop keeps a new page read from starting. | broken-start-ignores-stop |
| NoNoticeQueuedWhileStopWaiting | A stop that arrived during a page read keeps that result from queuing a notice. | broken-result-ignores-stop |
| NoNoticeQueuedAtOrAfterExpiry | A result at or after the watch deadline cannot queue a notice. | broken-result-ignores-expiry |
| NoPendingNoticeAfterStop | A committed stop leaves no notice waiting in the outbox for that watch. | broken-stop-keeps-notice |

Read every result with the pstack statechart skill. Open its SKILL.md and follow it on the model and config in each result subfolder. For a broken check, read the shortest path in its report.

## Update the model with the code

1. Compare the changed files with the sync commit below. Read the whole covered function if any part has changed.
2. Update the matching action in PageWatch.tla. Keep one step per relevant synchronous block or SQL transaction. At an await, let the clock advance or the chat message arrive before the rest of the action.
3. Update a broken check's exact edit if its source guard changed. Run the checker and read the results with statechart. Use --only code to check the current model by itself while editing.
4. Replay an unexpected path against the code with a fixed clock, a page read you can hold open, and the real inbox and outbox rules. A path that the code can follow and that breaks the promise is a code bug. If code ordering or SQL rules prevent the path, correct the model and rerun. Keep the rule intact.
5. Update the coverage lines and sync commit once you have checked the new source against the model.

## Coverage

Sync commit 1918de36fa285c66822868958d614645c6812148

| File | Functions and lines |
| --- | --- |
| app/src/agent/commands.ts | Command parsing for /watch stop, 83–99. |
| app/src/agent/agent.ts | enqueue writes the chat input and wakes the drain, 397–406. alarm joins a drain already running, 1119–1138. #runDrain orders turns, watches, and delivery and rearms, 1429–1477. #stepWatches reads the clock and checks the inbox on both sides of the page read, 1491–1507. |
| app/src/agent/agent.ts | #view includes watch keys, 1515–1533. #turnWork dispatches the command, 1553–1584. #commit stores the turn, 2117–2133. #command handles watch_stop, 2223–2229. |
| app/src/agent/agent.ts | MAX_DELIVERY_ATTEMPTS, 153. #deliverReady and #deliver select the pending notice, may defer it, claim it, and settle the channel result, 2862–2869, 2891–2899, 2934, 2976–3028. #rearm picks later work, 3160–3185. |
| app/src/agent/store.ts | enqueue and insertInbox store the stop message, 693–698 and 747–758. claimBatch and claimRows claim it, 830–835 and 917–927. commitTurn stops the watch and finishes the command in one transaction, 1287–1301 and 1393–1412. |
| app/src/agent/store.ts | WATCH_PENDING_NOTICE, 150. channelEventWaiting, 2005–2011. activeWatches, 2125–2129. stopWatch and deleteWatch, 2142–2152. expireWatches and nextWatchAt, 2154–2162. dueWatches and settleWatch, 2164–2194. |
| app/src/agent/store.ts | readyOutbox, 2280–2295. markSending, 2344–2357. markSent, 2382–2423. reschedule, rescheduleInDoubt, and drop, 2441–2458. |
| app/src/agent/page-watch.ts | WATCH check interval and failure limit, 6–12. readWatch and watchMatched, 191–217. |
| app/src/agent/schema.ts | PAGE_WATCH row and indexes, 823–837. |

## Bounds

- One admitted, unblocked person, one existing watch, one stop for its key, and one watch notice. One drain at a time. A stop can enter the inbox while the drain awaits I/O.
- The watch is due at the start. The clock has two ticks to expiry, and a check that needs another poll sets it one tick ahead. Time can pass on either side of a page read.
- A read returns either a result that needs a notice or one that needs another poll. A notice can be a match or the last read failure. The outbox can defer it or make up to five send attempts. The model abstracts backoff and quiet hours by letting a drain leave a notice pending.
- The model ends at local storage for a send. A stop cannot recall a send the channel call has already started. Eventual delivery, provider deduplication, clock precision, multiple watches, watch creation, storage failures, restarts, and account or consent changes are outside this check.

The existing page-watch tests cover a stop before the next poll and rollback if the notice fails to save. This model explores a stop or expiry while a page read is in flight, and a stop with a notice still waiting. See app/test/page-watch.test.ts, 238–277.
