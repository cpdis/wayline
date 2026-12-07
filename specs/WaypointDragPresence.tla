---- MODULE WaypointDragPresence ----
EXTENDS Naturals

\* Post-fix formal model of src/components/MapCanvas.tsx DragState machine
\* Verifies phantom soft-lock cleanup and remote waypoint deletion cleanup.

VARIABLES
  wpExists,           \* TRUE if waypoint W1 is in the room
  dragPhase,          \* "idle" | "dragging" (explicit DragState discriminated union)
  dragOverlayVisible, \* TRUE if SVG drag rubber band is visible
  myPresenceDrag,     \* "none" | "W1" (presenceStore self.draggingWaypointId)
  hasBroadcastDrag,   \* TRUE if this drag ever published draggingWaypointId to presence
  peersCount          \* 0..2 other peers connected in the room

vars == <<wpExists, dragPhase, dragOverlayVisible, myPresenceDrag, hasBroadcastDrag, peersCount>>

Init ==
  /\ wpExists = TRUE
  /\ dragPhase = "idle"
  /\ dragOverlayVisible = FALSE
  /\ myPresenceDrag = "none"
  /\ hasBroadcastDrag = FALSE
  /\ peersCount = 1

\* marker.on('dragstart')
DragStart ==
  /\ wpExists
  /\ dragPhase = "idle"
  /\ dragPhase' = "dragging"
  /\ IF peersCount > 0
     THEN /\ myPresenceDrag' = "W1"
          /\ hasBroadcastDrag' = TRUE
     ELSE /\ myPresenceDrag' = myPresenceDrag
          /\ hasBroadcastDrag' = FALSE
  /\ UNCHANGED <<wpExists, dragOverlayVisible, peersCount>>

\* marker.on('drag')
DragMove ==
  /\ wpExists
  /\ dragPhase = "dragging"
  /\ dragOverlayVisible' = TRUE
  /\ IF peersCount > 0
     THEN /\ myPresenceDrag' = "W1"
          /\ hasBroadcastDrag' = TRUE
     ELSE /\ UNCHANGED <<myPresenceDrag, hasBroadcastDrag>>
  /\ UNCHANGED <<wpExists, dragPhase, peersCount>>

\* marker.on('dragend'): ALWAYS clears presence if hasBroadcastDrag (even when peersCount = 0!)
DragEnd ==
  /\ wpExists
  /\ dragPhase = "dragging"
  /\ dragPhase' = "idle"
  /\ dragOverlayVisible' = FALSE
  /\ myPresenceDrag' = IF hasBroadcastDrag \/ peersCount > 0 THEN "none" ELSE myPresenceDrag
  /\ hasBroadcastDrag' = FALSE
  /\ UNCHANGED <<wpExists, peersCount>>

\* Peer deletes W1 while User A may be dragging:
\* Marker reconciliation detects removed active drag target and resets DragState + overlay + presence!
PeerDeletesWaypoint ==
  /\ wpExists
  /\ peersCount > 0
  /\ wpExists' = FALSE
  /\ dragPhase' = "idle"
  /\ dragOverlayVisible' = FALSE
  /\ myPresenceDrag' = IF hasBroadcastDrag \/ myPresenceDrag = "W1" THEN "none" ELSE myPresenceDrag
  /\ hasBroadcastDrag' = FALSE
  /\ UNCHANGED <<peersCount>>

PeerJoins ==
  /\ peersCount < 2
  /\ peersCount' = peersCount + 1
  /\ UNCHANGED <<wpExists, dragPhase, dragOverlayVisible, myPresenceDrag, hasBroadcastDrag>>

PeerLeaves ==
  /\ peersCount > 0
  /\ peersCount' = peersCount - 1
  /\ UNCHANGED <<wpExists, dragPhase, dragOverlayVisible, myPresenceDrag, hasBroadcastDrag>>

Next ==
  \/ DragStart
  \/ DragMove
  \/ DragEnd
  \/ PeerDeletesWaypoint
  \/ PeerJoins
  \/ PeerLeaves

\* Safety Invariants (ALL MUST HOLD ACROSS 100% OF REACHABLE STATES):
Inv_NoPhantomSoftLockWhenIdle ==
  (dragPhase = "idle") => (myPresenceDrag = "none")

Inv_NoOrphanedOverlayWhenWpDeleted ==
  (~wpExists) => (~dragOverlayVisible /\ dragPhase = "idle" /\ myPresenceDrag = "none")

====
