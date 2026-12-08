---- MODULE SavedRoutesSync ----
EXTENDS Naturals

\* Post-fix formal model of src/lib/savedRoutes.ts
\* Models per-user scoped localStorage, deletion tombstones, strict LWW on pinned,
\* and monotonic syncGenRef discarding stale in-flight syncs across mutations or sign-out.
\* The cloud may refuse to INSERT a route (free-plan cap trigger, pushRoutesToCloud): the cloud
\* row stays absent while the local copy is kept (flagged cloudRejected in the code).

VARIABLES
  activeUser,         \* "none" | "UserA" | "UserB"
  clock,              \* monotonic logical timestamp (1..5)
  localA_state,       \* "absent" | "unpinned" | "pinned" (user-scoped storage for UserA)
  localA_ts,          \* 0..5
  tombA_ts,           \* 0..5 (0 = no tombstone for R1)
  localB_state,       \* "absent" | "unpinned" | "pinned" (user-scoped storage for UserB)
  cloudA_state,       \* "absent" | "unpinned" | "pinned"
  cloudA_ts,          \* 0..5
  cloudB_state,       \* "absent" | "unpinned" | "pinned"
  syncGen,            \* monotonic generation counter (0..6)
  syncInFlightFor,    \* "none" | "UserA" | "UserB"
  syncInFlightGen,    \* generation captured when sync started
  syncSnapState,      \* snapshot of user's local state at sync start
  syncSnapTs,         \* snapshot of user's local timestamp at sync start
  syncSnapTombTs,     \* snapshot of user's tombstone timestamp at sync start
  userAExplicitDelete,\* TRUE after UserA deletes R1
  userAExplicitUnpin, \* TRUE after UserA unpins R1
  capRejected         \* TRUE once the cloud refused to insert R1 for UserA

vars == <<activeUser, clock, localA_state, localA_ts, tombA_ts, localB_state,
          cloudA_state, cloudA_ts, cloudB_state, syncGen, syncInFlightFor,
          syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
          userAExplicitDelete, userAExplicitUnpin, capRejected>>

Init ==
  /\ activeUser = "UserA"
  /\ clock = 1
  /\ localA_state = "pinned"
  /\ localA_ts = 1
  /\ tombA_ts = 0
  /\ localB_state = "absent"
  /\ cloudA_state = "pinned"
  /\ cloudA_ts = 1
  /\ cloudB_state = "absent"
  /\ syncGen = 0
  /\ syncInFlightFor = "none"
  /\ syncInFlightGen = 0
  /\ syncSnapState = "absent"
  /\ syncSnapTs = 0
  /\ syncSnapTombTs = 0
  /\ userAExplicitDelete = FALSE
  /\ userAExplicitUnpin = FALSE
  /\ capRejected = FALSE

\* UserA unpins R1 locally: bumps updatedAt (clock+1) and increments syncGen so stale syncs drop
UserAUnpinsLocal ==
  /\ activeUser = "UserA"
  /\ localA_state = "pinned"
  /\ clock < 4
  /\ syncGen < 5
  /\ clock' = clock + 1
  /\ localA_state' = "unpinned"
  /\ localA_ts' = clock + 1
  /\ syncGen' = syncGen + 1
  /\ userAExplicitUnpin' = TRUE
  /\ UNCHANGED <<activeUser, tombA_ts, localB_state, cloudA_state, cloudA_ts, cloudB_state,
                 syncInFlightFor, syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
                 userAExplicitDelete, capRejected>>

\* UserA deletes R1 locally: writes tombstone at clock+1 and increments syncGen
UserADeletesLocal ==
  /\ activeUser = "UserA"
  /\ localA_state /= "absent"
  /\ clock < 4
  /\ syncGen < 5
  /\ clock' = clock + 1
  /\ localA_state' = "absent"
  /\ localA_ts' = 0
  /\ tombA_ts' = clock + 1
  /\ syncGen' = syncGen + 1
  /\ userAExplicitDelete' = TRUE
  /\ UNCHANGED <<activeUser, localB_state, cloudA_state, cloudA_ts, cloudB_state,
                 syncInFlightFor, syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
                 userAExplicitUnpin, capRejected>>

\* Start sync for active user (reads strictly from activeUser's scoped storage!)
StartSync ==
  /\ activeUser /= "none"
  /\ syncInFlightFor = "none"
  /\ syncGen < 5
  /\ syncGen' = syncGen + 1
  /\ syncInFlightFor' = activeUser
  /\ syncInFlightGen' = syncGen + 1
  /\ syncSnapState' = IF activeUser = "UserA" THEN localA_state ELSE localB_state
  /\ syncSnapTs' = IF activeUser = "UserA" THEN localA_ts ELSE 0
  /\ syncSnapTombTs' = IF activeUser = "UserA" THEN tombA_ts ELSE 0
  /\ UNCHANGED <<activeUser, clock, localA_state, localA_ts, tombA_ts, localB_state,
                 cloudA_state, cloudA_ts, cloudB_state, userAExplicitDelete, userAExplicitUnpin, capRejected>>

\* Complete sync for UserA:
\* 1. If syncInFlightGen /= syncGen OR activeUser /= "UserA", discard stale result!
\* 2. Otherwise apply strict LWW + Tombstone merge (mergeSavedRoutesState).
CompleteSyncForA ==
  /\ syncInFlightFor = "UserA"
  /\ syncInFlightFor' = "none"
  /\ IF syncInFlightGen /= syncGen \/ activeUser /= "UserA"
     THEN UNCHANGED <<activeUser, clock, localA_state, localA_ts, tombA_ts, localB_state,
                      cloudA_state, cloudA_ts, cloudB_state, syncGen, syncInFlightGen,
                      syncSnapState, syncSnapTs, syncSnapTombTs, userAExplicitDelete, userAExplicitUnpin,
                      capRejected>>
     ELSE
       LET cloudSuppressed == (syncSnapTombTs > 0 /\ cloudA_ts <= syncSnapTombTs)
           effCloudState == IF cloudSuppressed THEN "absent" ELSE cloudA_state
           effCloudTs    == IF cloudSuppressed THEN 0 ELSE cloudA_ts
           mergedState   ==
             IF syncSnapState = "absent" THEN effCloudState
             ELSE IF effCloudState = "absent" THEN syncSnapState
             ELSE IF syncSnapTs > effCloudTs THEN syncSnapState
             ELSE effCloudState
           mergedTs      ==
             IF syncSnapState = "absent" THEN effCloudTs
             ELSE IF effCloudState = "absent" THEN syncSnapTs
             ELSE IF syncSnapTs > effCloudTs THEN syncSnapTs
             ELSE effCloudTs
           isInsert      == mergedState /= "absent" /\ effCloudState = "absent"
       IN
         \E accepted \in BOOLEAN :
           LET refused == isInsert /\ ~accepted
           IN
             /\ localA_state' = mergedState
             /\ localA_ts' = mergedTs
             /\ cloudA_state' = IF refused THEN cloudA_state ELSE mergedState
             /\ cloudA_ts' = IF refused THEN cloudA_ts ELSE mergedTs
             /\ capRejected' = (capRejected \/ refused)
             /\ UNCHANGED <<activeUser, clock, tombA_ts, localB_state, cloudB_state, syncGen,
                            syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
                            userAExplicitDelete, userAExplicitUnpin>>

\* Complete sync for UserB: reads strictly from localB_state (never touches UserA's storage)
CompleteSyncForB ==
  /\ syncInFlightFor = "UserB"
  /\ syncInFlightFor' = "none"
  /\ IF syncInFlightGen /= syncGen \/ activeUser /= "UserB"
     THEN UNCHANGED <<activeUser, clock, localA_state, localA_ts, tombA_ts, localB_state,
                      cloudA_state, cloudA_ts, cloudB_state, syncGen, syncInFlightGen,
                      syncSnapState, syncSnapTs, syncSnapTombTs, userAExplicitDelete, userAExplicitUnpin, capRejected>>
     ELSE
       LET merged == IF localB_state = "absent" THEN cloudB_state ELSE localB_state
       IN
         /\ localB_state' = merged
         /\ cloudB_state' = merged
         /\ UNCHANGED <<activeUser, clock, localA_state, localA_ts, tombA_ts,
                        cloudA_state, cloudA_ts, syncGen, syncInFlightGen,
                        syncSnapState, syncSnapTs, syncSnapTombTs,
                        userAExplicitDelete, userAExplicitUnpin, capRejected>>

\* SignOut clears activeUser's localStorage cache and bumps syncGen to invalidate in-flight syncs
SignOut ==
  /\ activeUser /= "none"
  /\ syncGen < 5
  /\ activeUser' = "none"
  /\ syncGen' = syncGen + 1
  /\ localA_state' = IF activeUser = "UserA" THEN "absent" ELSE localA_state
  /\ localA_ts' = IF activeUser = "UserA" THEN 0 ELSE localA_ts
  /\ localB_state' = IF activeUser = "UserB" THEN "absent" ELSE localB_state
  /\ UNCHANGED <<clock, tombA_ts, cloudA_state, cloudA_ts, cloudB_state,
                 syncInFlightFor, syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
                 userAExplicitDelete, userAExplicitUnpin, capRejected>>

\* UserB signs in on the same shared browser
SignInUserB ==
  /\ activeUser = "none"
  /\ activeUser' = "UserB"
  /\ UNCHANGED <<clock, localA_state, localA_ts, tombA_ts, localB_state,
                 cloudA_state, cloudA_ts, cloudB_state, syncGen, syncInFlightFor,
                 syncInFlightGen, syncSnapState, syncSnapTs, syncSnapTombTs,
                 userAExplicitDelete, userAExplicitUnpin, capRejected>>

Next ==
  \/ UserAUnpinsLocal
  \/ UserADeletesLocal
  \/ StartSync
  \/ CompleteSyncForA
  \/ CompleteSyncForB
  \/ SignOut
  \/ SignInUserB

\* Safety Invariants (ALL MUST HOLD ACROSS 100% OF REACHABLE STATES):
Inv_NoCrossAccountLeak ==
  cloudB_state = "absent"

Inv_UnpinNotReverted ==
  userAExplicitUnpin => (localA_state /= "pinned")

Inv_DeletedRouteNeverResurrects ==
  userAExplicitDelete => (localA_state = "absent")

\* A route the cloud refused to store (free cap) is never dropped from the local list,
\* unless the user deleted it or signed out (which clears that user's cache by design).
Inv_RefusedRouteKeptLocally ==
  (capRejected /\ ~userAExplicitDelete /\ activeUser = "UserA") => (localA_state /= "absent")

====
