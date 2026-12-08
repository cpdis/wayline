# Wayline TLA+ Formal Specifications

These TLA+ specifications formally model Wayline's four highest-risk concurrent state machines and verify their safety invariants exhaustively using the official [TLC model checker](https://github.com/tlaplus/tlaplus).

| Spec | Source Module | Verified Safety Invariants |
| --- | --- | --- |
| `RouteEngineRetry.tla` | `src/lib/routeEngine.ts` | `Inv_SpinnerOffDuringBackoff`, `Inv_NoToastSpamWithoutUserEdit`, `Inv_SuccessClearsStaleBackoffTimer` |
| `WaypointDragPresence.tla` | `src/components/MapCanvas.tsx` | `Inv_NoPhantomSoftLockWhenIdle`, `Inv_NoOrphanedOverlayWhenWpDeleted` |
| `SavedRoutesSync.tla` | `src/lib/savedRoutes.ts` | `Inv_NoCrossAccountLeak`, `Inv_UnpinNotReverted`, `Inv_DeletedRouteNeverResurrects`, `Inv_RefusedRouteKeptLocally` |
| `LocalAdapterSync.tla` | `src/sync/LocalAdapter.tsx` | `Inv_NoStaleDocRollback`, `Inv_PeerWorkPreservedAcrossLocalUndo` |

## Running TLC locally

Download `tla2tools.jar` (TLC 2.19+) from the [TLA+ releases page](https://github.com/tlaplus/tlaplus/releases) and run:

```bash
for mod in RouteEngineRetry WaypointDragPresence SavedRoutesSync LocalAdapterSync; do
  java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC \
    -deadlock -workers 2 -cleanup \
    -config "specs/${mod}.cfg" "specs/${mod}.tla"
done
```
