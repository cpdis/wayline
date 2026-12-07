---- MODULE RouteEngineRetry ----
EXTENDS Naturals

\* Post-fix formal model of src/lib/routeEngine.ts
\* Verifies the retry, backoff, spinner, and toast-deduplication state machine
\* for a single variant with up to 2 concurrent chunk runs and 3 backoff steps.

VARIABLES
  inFlight,           \* 0..2 concurrent runs currently active
  dirty,              \* TRUE when variant still has uncached/stale legs
  retryAttempt,       \* 0..3 (backoff delay is undefined when retryAttempt = 3)
  retryTimerActive,   \* TRUE when st.retryTimer /= null
  retryExhausted,     \* TRUE after backoff exhausted; reset only on fresh user edit or success
  debounceActive,     \* TRUE when st.debounceTimer /= null
  emittedRouting,     \* lastEmittedRouting (drives UI spinner)
  transientToastShown,\* TRUE once onTransientFailure has fired for the current user edit
  toastsEmitted       \* count of onTransientFailure toasts since last user edit

vars == <<inFlight, dirty, retryAttempt, retryTimerActive, retryExhausted,
          debounceActive, emittedRouting, transientToastShown, toastsEmitted>>

Init ==
  /\ inFlight = 0
  /\ dirty = TRUE
  /\ retryAttempt = 0
  /\ retryTimerActive = FALSE
  /\ retryExhausted = FALSE
  /\ debounceActive = TRUE
  /\ emittedRouting = TRUE
  /\ transientToastShown = FALSE
  /\ toastsEmitted = 0

\* pumpVariant launches a run when debounce/retry timer fires (not while retryExhausted or sleeping)
LaunchRun ==
  /\ ~retryTimerActive
  /\ ~retryExhausted
  /\ dirty
  /\ inFlight < 2
  /\ (debounceActive \/ inFlight > 0)
  /\ inFlight' = inFlight + 1
  /\ debounceActive' = FALSE
  /\ emittedRouting' = TRUE
  /\ UNCHANGED <<dirty, retryAttempt, retryTimerActive, retryExhausted, transientToastShown, toastsEmitted>>

\* A run succeeds while another leg is still dirty:
\* Resets retryAttempt = 0, retryExhausted = FALSE, and clears any stale retryTimer!
RunSucceedsStillDirty ==
  /\ inFlight > 0
  /\ inFlight' = inFlight - 1
  /\ retryAttempt' = 0
  /\ retryExhausted' = FALSE
  /\ retryTimerActive' = FALSE
  /\ emittedRouting' = ((inFlight - 1 > 0) \/ dirty)
  /\ UNCHANGED <<dirty, debounceActive, transientToastShown, toastsEmitted>>

\* A run fails with transient error when retryAttempt < 3 and not already exhausted:
\* Sets retryTimerActive' = TRUE BEFORE computing emittedRouting!
RunFailsTransientWithBackoff ==
  /\ inFlight > 0
  /\ ~retryExhausted
  /\ retryAttempt < 3
  /\ inFlight' = inFlight - 1
  /\ retryAttempt' = retryAttempt + 1
  /\ retryTimerActive' = TRUE
  /\ emittedRouting' = (inFlight - 1 > 0)
  /\ UNCHANGED <<dirty, retryExhausted, debounceActive, transientToastShown, toastsEmitted>>

\* A run fails with transient error after retries exhausted (retryAttempt = 3):
\* Clears both debounceTimer and retryTimer, sets retryExhausted = TRUE,
\* and emits at most ONE toast per user edit (guarded by ~transientToastShown).
RunFailsTransientExhausted ==
  /\ inFlight > 0
  /\ ~retryExhausted
  /\ retryAttempt = 3
  /\ inFlight' = inFlight - 1
  /\ retryExhausted' = TRUE
  /\ debounceActive' = FALSE
  /\ retryTimerActive' = FALSE
  /\ emittedRouting' = (inFlight - 1 > 0)
  /\ IF ~transientToastShown
     THEN /\ transientToastShown' = TRUE
          /\ toastsEmitted' = toastsEmitted + 1
     ELSE UNCHANGED <<transientToastShown, toastsEmitted>>
  /\ UNCHANGED <<dirty, retryAttempt>>

\* A second concurrent run fails after another run already set retryExhausted:
\* Emits NO extra toast and updates spinner cleanly.
RunFailsAfterAlreadyExhausted ==
  /\ inFlight > 0
  /\ retryExhausted
  /\ inFlight' = inFlight - 1
  /\ emittedRouting' = (inFlight - 1 > 0)
  /\ UNCHANGED <<dirty, retryAttempt, retryTimerActive, retryExhausted, debounceActive, transientToastShown, toastsEmitted>>

\* Backoff timer fires: clears retryTimerActive and re-pumps if not exhausted
RetryTimerFires ==
  /\ retryTimerActive
  /\ retryTimerActive' = FALSE
  /\ IF ~retryExhausted /\ dirty /\ inFlight < 2
     THEN /\ inFlight' = inFlight + 1
          /\ emittedRouting' = TRUE
     ELSE /\ inFlight' = inFlight
          /\ emittedRouting' = (inFlight > 0)
  /\ UNCHANGED <<dirty, retryAttempt, retryExhausted, debounceActive, transientToastShown, toastsEmitted>>

\* Benign setInputs call from sharedCache update (no user edit):
\* Guarded by ~retryExhausted so exhausted variants do not restart retries or spam toasts.
SetInputsSharedCacheUpdate ==
  /\ ~retryTimerActive
  /\ ~retryExhausted
  /\ dirty
  /\ ~debounceActive
  /\ inFlight = 0
  /\ debounceActive' = TRUE
  /\ emittedRouting' = TRUE
  /\ UNCHANGED <<inFlight, dirty, retryAttempt, retryTimerActive, retryExhausted, transientToastShown, toastsEmitted>>

Next ==
  \/ LaunchRun
  \/ RunSucceedsStillDirty
  \/ RunFailsTransientWithBackoff
  \/ RunFailsTransientExhausted
  \/ RunFailsAfterAlreadyExhausted
  \/ RetryTimerFires
  \/ SetInputsSharedCacheUpdate

\* Safety Invariants (ALL MUST HOLD ACROSS 100% OF REACHABLE STATES):
Inv_SpinnerOffDuringBackoff ==
  (retryTimerActive /\ inFlight = 0) => ~emittedRouting

Inv_NoToastSpamWithoutUserEdit ==
  toastsEmitted <= 1

Inv_SuccessClearsStaleBackoffTimer ==
  (retryAttempt = 0 /\ inFlight = 0) => ~retryTimerActive

====
