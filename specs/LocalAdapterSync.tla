---- MODULE LocalAdapterSync ----
EXTENDS Integers

\* Post-fix formal model of src/sync/LocalAdapter.tsx
\* Models 2 tabs exchanging BroadcastChannel doc snapshots with:
\*  1. Timestamp guard: reject stale remote docs where incoming.updatedAt < local.updatedAt
\*  2. Undo stack invalidation: accepting a remote doc clears local past/future stacks

VARIABLES
  docA,              \* current document version (updatedAt) in Tab A (0..3)
  docB,              \* current document version (updatedAt) in Tab B (0..3)
  pastA,             \* top of Tab A's undo stack (-1 = empty, else 0..3)
  nextVer,           \* monotonic version counter for new edits (1..3)
  peerBCommittedVer, \* latest version committed by Tab B (0 = none)
  msgAtoB,           \* pending doc message from A -> B (-1 = none)
  msgBtoA            \* pending doc message from B -> A (-1 = none)

vars == <<docA, docB, pastA, nextVer, peerBCommittedVer, msgAtoB, msgBtoA>>

Init ==
  /\ docA = 0
  /\ docB = 0
  /\ pastA = -1
  /\ nextVer = 1
  /\ peerBCommittedVer = 0
  /\ msgAtoB = -1
  /\ msgBtoA = -1

\* Tab A commits a local edit (pushes old docA to pastA, broadcasts doc)
TabACommit ==
  /\ nextVer <= 2
  /\ msgAtoB = -1
  /\ pastA' = docA
  /\ docA' = nextVer
  /\ msgAtoB' = nextVer
  /\ nextVer' = nextVer + 1
  /\ UNCHANGED <<docB, peerBCommittedVer, msgBtoA>>

\* Tab B commits a local edit (broadcasts doc)
TabBCommit ==
  /\ nextVer <= 2
  /\ msgBtoA = -1
  /\ docB' = nextVer
  /\ peerBCommittedVer' = nextVer
  /\ msgBtoA' = nextVer
  /\ nextVer' = nextVer + 1
  /\ UNCHANGED <<docA, pastA, msgAtoB>>

\* Tab A receives doc from Tab B:
\* Rejects stale messages (< docA); when accepting, clears pastA!
TabAReceivesDoc ==
  /\ msgBtoA /= -1
  /\ msgBtoA' = -1
  /\ IF msgBtoA < docA
     THEN UNCHANGED <<docA, pastA>>
     ELSE /\ docA' = msgBtoA
          /\ pastA' = -1
  /\ UNCHANGED <<docB, nextVer, peerBCommittedVer, msgAtoB>>

\* Tab B receives doc from Tab A:
\* Rejects stale messages (< docB) so an older/undone broadcast never rolls back newer local work!
TabBReceivesDoc ==
  /\ msgAtoB /= -1
  /\ msgAtoB' = -1
  /\ IF msgAtoB < docB
     THEN UNCHANGED <<docB>>
     ELSE docB' = msgAtoB
  /\ UNCHANGED <<docA, pastA, nextVer, peerBCommittedVer, msgBtoA>>

\* Tab A hits Undo: only possible when pastA /= -1 (cleared upon receiving Tab B's work)
TabAUndo ==
  /\ pastA /= -1
  /\ msgAtoB = -1
  /\ docA' = pastA
  /\ pastA' = -1
  /\ msgAtoB' = pastA
  /\ UNCHANGED <<docB, nextVer, peerBCommittedVer, msgBtoA>>

Next ==
  \/ TabACommit
  \/ TabBCommit
  \/ TabAReceivesDoc
  \/ TabBReceivesDoc
  \/ TabAUndo

\* Safety Invariants (ALL MUST HOLD ACROSS 100% OF REACHABLE STATES):
Inv_NoStaleDocRollback ==
  docB >= peerBCommittedVer

Inv_PeerWorkPreservedAcrossLocalUndo ==
  ~(peerBCommittedVer = 2 /\ docA = 0 /\ docB = 0)

====
