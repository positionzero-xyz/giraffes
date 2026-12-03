---- MODULE PageWatch ----
EXTENDS Integers

CONSTANT EndAt

VARIABLES now, phase, inbox, watch, nextAt, readNextAt, outbox, attempts,
          startedWithStopWaiting, queuedWithStopWaiting, queuedAt

vars == <<now, phase, inbox, watch, nextAt, readNextAt, outbox, attempts,
          startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

Init ==
  /\ now = 0
  /\ phase = "turns"
  /\ inbox = "absent"
  /\ watch = "open"
  /\ nextAt = 0
  /\ readNextAt = 0
  /\ outbox = "absent"
  /\ attempts = 0
  /\ startedWithStopWaiting = FALSE
  /\ queuedWithStopWaiting = FALSE
  /\ queuedAt = -1

\* The clock sampled by #stepWatches before and after its await (agent.ts:1496,1505).
Tick ==
  /\ now < EndAt
  /\ now' = now + 1
  /\ UNCHANGED <<phase, inbox, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* enqueue (agent.ts:397-406), insertInbox (store.ts:693-698,747-758).
EnqueueStop ==
  /\ inbox = "absent"
  /\ inbox' = "pending"
  /\ UNCHANGED <<now, phase, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

ChannelEventWaiting == inbox \in {"pending", "processing"}
CanCheckWatches == ~ChannelEventWaiting
WatchDue == watch = "open" /\ nextAt <= now /\ now < EndAt

\* claimBatch and claimRows (store.ts:830-835,917-926).
ClaimStop ==
  /\ phase = "turns"
  /\ inbox = "pending"
  /\ inbox' = "processing"
  /\ UNCHANGED <<now, phase, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* activeWatches (store.ts:150,2125-2129), watch_stop (agent.ts:2223-2228),
\* commitTurn and deleteWatch (store.ts:1287-1301,1393-1412,2142-2152).
StopWatch ==
  /\ phase = "turns"
  /\ inbox = "processing"
  /\ LET listed == (watch = "open" /\ now < EndAt) \/ outbox \in {"pending", "sending"}
     IN /\ watch' = IF listed THEN "deleted" ELSE watch
        /\ outbox' = IF listed /\ outbox = "pending" THEN "dropped" ELSE outbox
  /\ inbox' = "done"
  /\ UNCHANGED <<now, phase, nextAt, readNextAt, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* alarm joins an existing drain (agent.ts:1119-1138). Its turns phase may end
\* before the stop arrives, while the next phases await (agent.ts:1436-1454).
ReadWatchesPhase ==
  /\ phase = "turns"
  /\ ~ChannelEventWaiting
  /\ phase' = "watches"
  /\ UNCHANGED <<now, inbox, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* #stepWatches up to the await (agent.ts:1491-1503); dueWatches (store.ts:2164-2173).
ReadWatch ==
  /\ phase = "watches"
  /\ CanCheckWatches
  /\ WatchDue
  /\ phase' = "reading"
  /\ readNextAt' = nextAt
  /\ startedWithStopWaiting' = (startedWithStopWaiting \/ ChannelEventWaiting)
  /\ UNCHANGED <<now, inbox, watch, nextAt, outbox, attempts, queuedWithStopWaiting, queuedAt>>

\* #stepWatches with no eligible read (agent.ts:1491-1501).
\* expireWatches closes an expired watch (store.ts:2154-2156).
SkipRead ==
  /\ phase = "watches"
  /\ ~(CanCheckWatches /\ WatchDue)
  /\ watch' = IF CanCheckWatches /\ watch = "open" /\ now >= EndAt THEN "expired" ELSE watch
  /\ phase' = "delivery"
  /\ UNCHANGED <<now, inbox, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

CanUseRead == ~ChannelEventWaiting
ReadBeforeExpiry == now < EndAt
CanUpdateWatch ==
  /\ watch = "open"
  /\ nextAt = readNextAt
  /\ ReadBeforeExpiry

\* #stepWatches resumes after readWatch (agent.ts:1501-1507; page-watch.ts:191-217).
\* settleWatch updates the row and queues a notice in one transaction (store.ts:2175-2194).
SettleWatch(notice) ==
  /\ phase = "reading"
  /\ CanUseRead
  /\ CanUpdateWatch
  /\ phase' = "delivery"
  /\ watch' = IF notice THEN "closed" ELSE watch
  /\ nextAt' = now + 1
  /\ outbox' = IF notice THEN "pending" ELSE outbox
  /\ queuedWithStopWaiting' = (queuedWithStopWaiting \/ (notice /\ ChannelEventWaiting))
  /\ queuedAt' = IF notice THEN now ELSE queuedAt
  /\ UNCHANGED <<now, inbox, readNextAt, attempts, startedWithStopWaiting>>

\* A waiting chat event or a stale SQL row causes no write (agent.ts:1504;
\* store.ts:2182-2188). A read with no notice is handled by SettleWatch(FALSE).
DiscardRead ==
  /\ phase = "reading"
  /\ ~(CanUseRead /\ CanUpdateWatch)
  /\ phase' = "delivery"
  /\ UNCHANGED <<now, inbox, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* #deliverReady and #deliver up to the channel await (agent.ts:2862-2869,2891-2899,
\* 2934,2976-2989); readyOutbox and markSending (store.ts:2280-2295,2344-2356).
MarkSending ==
  /\ phase = "delivery"
  /\ outbox = "pending"
  /\ attempts < 5
  /\ phase' = "sending"
  /\ outbox' = "sending"
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<now, inbox, watch, nextAt, readNextAt,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* A channel result marks the row sent, schedules a retry or drops it (agent.ts:2989-3028;
\* store.ts:2382-2423,2441-2458). The channel call has already started.
FinishSend(status) ==
  /\ phase = "sending"
  /\ (status # "pending" \/ attempts < 5)
  /\ outbox' = status
  /\ phase' = "turns"
  /\ UNCHANGED <<now, inbox, watch, nextAt, readNextAt, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

\* An empty delivery phase or a deferred notice leaves delivery to a later drain.
\* #deliverReady and quiet hours (agent.ts:2862-2869,2896-2899); #rearm (3160-3185).
FinishDrain ==
  /\ phase = "delivery"
  /\ phase' = "turns"
  /\ UNCHANGED <<now, inbox, watch, nextAt, readNextAt, outbox, attempts,
                 startedWithStopWaiting, queuedWithStopWaiting, queuedAt>>

Next ==
  \/ Tick
  \/ EnqueueStop
  \/ ClaimStop
  \/ StopWatch
  \/ ReadWatchesPhase
  \/ ReadWatch
  \/ SkipRead
  \/ SettleWatch(TRUE)
  \/ SettleWatch(FALSE)
  \/ DiscardRead
  \/ MarkSending
  \/ FinishSend("sent")
  \/ FinishSend("pending")
  \/ FinishSend("dropped")
  \/ FinishDrain

NoReadStartsWhileStopWaiting == ~startedWithStopWaiting
NoNoticeQueuedWhileStopWaiting == ~queuedWithStopWaiting
NoNoticeQueuedAtOrAfterExpiry == queuedAt < EndAt
NoPendingNoticeAfterStop == watch = "deleted" => outbox # "pending"
====
