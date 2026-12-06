import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../../db';
import {
  computeLatestStepEndedAt,
  computeStepTargets,
  computeTodaySessionPausedMs,
  computeTodaySessionStartedAt,
  formatStopwatch,
  formatTotal,
} from '../../services/routineAnalytics';
import {
  calculateSchedule,
  getTodayDate,
  getTomorrowDayOfWeek,
} from '../../utils';
import type {
  RoutineSession,
  RoutineStep,
  RoutineStepLog,
  RoutineStepStatus,
  RoutineVariant,
} from '../../types';
import { EVENING_ROUTINE_ID } from '../../services/routineSeeds';
import { deadlineCountdownLabel, resolveDeadline } from '../../services/routineSchedule';
import { ROUTINE_HOME_PATH, editorPathFor } from '../../services/routinePaths';
import { SecretReveal } from '../../components/SecretReveal';
import { StepGridView } from '../../components/StepGridView';
import {
  countPendingSteps,
  finishRemaining,
  isPaused as wipIsPaused,
  loadWip,
  mergeReorderedActiveStepIds,
  pauseWip,
  reconcileWipWithVariant,
  resumeWip,
  saveWip,
  stepElapsedMs,
  stepIdsEqual,
  totalPausedMs,
  type WipSession,
  type WipStep,
  type WipStepStatus,
} from './routineWipStorage';

export { RoutineTracker };

const LONGPRESS_MS = 500;

function msToMMSS(ms: number): string {
  const abs = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const seconds = abs % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

function formatDelta(ms: number): string {
  const sign = ms >= 0 ? '+' : '-';
  return `${sign}${msToMMSS(Math.abs(ms))}`;
}

function formatUntilBed(ms: number): string {
  const negative = ms < 0;
  const abs = Math.floor(Math.abs(ms) / 1000);
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const seconds = abs % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  const sign = negative ? '-' : '';
  if (hours > 0) return `${sign}${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${sign}${pad(minutes)}:${pad(seconds)}`;
}

function formatClockHHMM(ts: number): string {
  const d = new Date(ts);
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const period = hours >= 12 ? 'PM' : 'AM';
  const h12 = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours;
  return `${h12}:${minutes.toString().padStart(2, '0')} ${period}`;
}

interface TodayStepSnapshot {
  status: RoutineStepStatus;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  pbAtStartMs: number | null;
  notes: string;
  lastDurationMs: number | null;
  pausedMs: number;
  // Tracks which saved session this snapshot came from so the start-screen
  // long-press menu can edit the right session in place when toggling a
  // step's skip status after a sub-session has been saved.
  sourceSessionId: string;
}

/**
 * Collect per-step statuses from today's already-saved sessions so a new
 * routine started later the same evening can pre-mark steps as done without
 * asking the user to repeat them. A 'completed' status from any earlier
 * session wins over a later 'skipped'/'punted' for the same step.
 */
function computeTodayStepStatuses(
  sessions: RoutineSession[],
  todayDate: string,
): Map<string, TodayStepSnapshot> {
  const result = new Map<string, TodayStepSnapshot>();
  const todaySessions = sessions
    .filter((s) => s.date === todayDate)
    .sort((a, b) => a.startedAt - b.startedAt);
  for (const session of todaySessions) {
    for (const log of session.steps) {
      const existing = result.get(log.stepId);
      if (existing && existing.status === 'completed' && log.status !== 'completed') {
        continue;
      }
      result.set(log.stepId, {
        status: log.status,
        startedAt: log.startedAt,
        endedAt: log.endedAt,
        durationMs: log.durationMs,
        pbAtStartMs: log.pbAtStartMs,
        notes: log.notes,
        lastDurationMs: log.lastDurationMs ?? null,
        pausedMs: log.pausedMs ?? 0,
        sourceSessionId: session.id,
      });
    }
  }
  return result;
}

function buildWipSteps(
  steps: RoutineStep[],
  pbs: Map<string, number>,
  todayStatuses: Map<string, TodayStepSnapshot>,
): WipStep[] {
  return steps.map((s) => {
    const prior = todayStatuses.get(s.id);
    if (prior) {
      return {
        stepId: s.id,
        stepName: s.name,
        status: prior.status as WipStepStatus,
        startedAt: prior.startedAt,
        endedAt: prior.endedAt,
        durationMs: prior.durationMs,
        pbAtStartMs: prior.pbAtStartMs ?? pbs.get(s.id) ?? null,
        notes: prior.notes,
        lastDurationMs: prior.lastDurationMs,
        pausedMs: prior.pausedMs,
      };
    }
    return {
      stepId: s.id,
      stepName: s.name,
      status: 'pending' as WipStepStatus,
      startedAt: null,
      endedAt: null,
      durationMs: null,
      pbAtStartMs: pbs.get(s.id) ?? null,
      notes: '',
      lastDurationMs: null,
      pausedMs: 0,
    };
  });
}

/**
 * Tracker for one routine. Mounted at `/tonight/routine` (the evening
 * routine, no param) and at `/routine/:routineId/track` for every other
 * routine; the id decides which steps, variants, sessions and WIP key
 * are in play.
 */
export default function RoutineTracker() {
  const params = useParams<{ routineId?: string }>();
  const routineId = params.routineId ?? EVENING_ROUTINE_ID;
  return <RoutineTrackerFor key={routineId} routineId={routineId} />;
}

function RoutineTrackerFor({ routineId }: { routineId: string }) {
  const navigate = useNavigate();

  // `undefined` while loading, `null` when the id is unknown.
  const routine = useLiveQuery(
    async () => (await db.routines.get(routineId)) ?? null,
    [routineId],
  );
  const variants = useLiveQuery(
    () => db.routineVariants.where('routineId').equals(routineId).sortBy('sortOrder'),
    [routineId],
  );
  const allSteps = useLiveQuery(
    () => db.routineSteps.where('routineId').equals(routineId).toArray(),
    [routineId],
  );
  const sessions = useLiveQuery(
    () => db.routineSessions.where('routineId').equals(routineId).toArray(),
    [routineId],
  );

  // Tomorrow's alarm drives tonight's target bedtime — used by the small
  // "time until bed" countdown rendered above the active step timer when
  // the routine's schedule is anchored to bedtime.
  const tomorrowDow = getTomorrowDayOfWeek();
  const alarmSchedule = useLiveQuery(
    () => db.alarmSchedules.where('dayOfWeek').equals(tomorrowDow).first(),
    [tomorrowDow],
  );
  const targetBedtimeHHMM = useMemo<string | null>(() => {
    if (!alarmSchedule) return null;
    const alarmTime = alarmSchedule.hasAlarm
      ? alarmSchedule.alarmTime
      : alarmSchedule.naturalWakeTime ?? '07:00';
    return calculateSchedule(alarmTime).targetBedtime;
  }, [alarmSchedule]);

  const isEvening = routineId === EVENING_ROUTINE_ID;
  const homePath = isEvening ? '/tonight' : ROUTINE_HOME_PATH;
  const settingsPath = editorPathFor(routineId);

  // Selected variant id (starts as null, resolved once variants load).
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);

  // Optional per-night reorder override of the selected variant's step order.
  // Cleared when the variant changes. `null` means "use the variant's order".
  const [tonightStepIds, setTonightStepIds] = useState<string[] | null>(null);

  // Work-in-progress session.
  const [wip, setWip] = useState<WipSession | null>(() => loadWip(routineId));

  // Tick for timer rendering (every 200ms while a step is active).
  const [, setTick] = useState(0);

  // Long-press menu target step index.
  const [longPressStepIndex, setLongPressStepIndex] = useState<number | null>(null);

  // "Finish here" confirmation sheet (asks how to mark the remaining steps).
  const [showFinishMenu, setShowFinishMenu] = useState(false);

  // Long-press menu target on the start screen — identified by step ID
  // because the start screen reads its rows from the saved-sessions snapshot
  // (`todayStepStatuses`) rather than from the WIP, so an index would be
  // ambiguous if the same step appears in multiple variants.
  const [longPressStartStepId, setLongPressStartStepId] = useState<string | null>(null);

  // The step being looked at in a running routine, by step id. UI-only: it
  // never reaches the WIP, so looking at a step does not move the routine on
  // or change what is saved. `null` shows the current step.
  const [peekStepId, setPeekStepId] = useState<string | null>(null);

  // Set when a long-press fired, so the click that follows the release does
  // not also count as a tap that opens the step.
  const longPressFired = useRef(false);

  // Session-level notes (only used on completion screen).
  const [sessionNotes, setSessionNotes] = useState('');

  // "Resume" banner hides after the user interacts with it.
  const [showResumeBanner, setShowResumeBanner] = useState<boolean>(() => loadWip(routineId) != null);

  // Drag-and-drop state for reordering steps. `index` updates live as the
  // dragged row moves so the row currently held under the pointer can be
  // styled.
  const [dragInfo, setDragInfo] = useState<
    { context: 'start' | 'session'; index: number } | null
  >(null);

  // Refs for long-press timers.
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Persist WIP to localStorage on every change so it survives the app
  // being killed mid-routine.
  useEffect(() => {
    saveWip(routineId, wip);
  }, [routineId, wip]);

  // Tick interval — run only while a step is active (and completion screen
  // not reached). Keeps the timer readout moving.
  useEffect(() => {
    if (!wip) return;
    if (wip.currentStepStartedAt == null) return;
    if (wip.currentStepIndex >= wip.steps.length) return;
    const id = setInterval(() => setTick((t) => (t + 1) % 1_000_000), 200);
    return () => clearInterval(id);
  }, [wip]);

  // Ensure any pending long-press timer is cleared if the component unmounts
  // mid-press. Without this the timer would still fire and call setState on
  // an unmounted component.
  useEffect(() => {
    return () => {
      if (longPressTimer.current != null) {
        clearTimeout(longPressTimer.current);
        longPressTimer.current = null;
      }
    };
  }, []);

  // Resolve default variant selection once variants load.
  useEffect(() => {
    if (!variants || variants.length === 0) return;
    if (selectedVariantId != null) {
      // Make sure the selection still exists.
      if (variants.some((v) => v.id === selectedVariantId)) return;
    }
    // Prefer WIP variant, then default, then first.
    if (wip && wip.variantId && variants.some((v) => v.id === wip.variantId)) {
      setSelectedVariantId(wip.variantId);
      return;
    }
    const def = variants.find((v) => v.isDefault);
    setSelectedVariantId((def ?? variants[0]).id);
  }, [variants, selectedVariantId, wip]);

  const selectedVariant: RoutineVariant | null = useMemo(() => {
    if (!variants || !selectedVariantId) return null;
    return variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [variants, selectedVariantId]);

  // Resolve the ordered list of steps for the selected variant, honoring
  // any in-memory nightly reorder override.
  const orderedSteps: RoutineStep[] = useMemo(() => {
    if (!selectedVariant || !allSteps) return [];
    const stepMap = new Map(allSteps.map((s) => [s.id, s]));
    const ordered: RoutineStep[] = [];
    const seen = new Set<string>();
    if (tonightStepIds != null) {
      for (const id of tonightStepIds) {
        const s = stepMap.get(id);
        if (s && s.isActive) {
          ordered.push(s);
          seen.add(id);
        }
      }
      // If the variant gained new active steps since the override was set,
      // append them at the end so they still show up.
      for (const id of selectedVariant.stepIds) {
        if (seen.has(id)) continue;
        const s = stepMap.get(id);
        if (s && s.isActive) ordered.push(s);
      }
      return ordered;
    }
    for (const id of selectedVariant.stepIds) {
      const s = stepMap.get(id);
      if (s && s.isActive) ordered.push(s);
    }
    return ordered;
  }, [selectedVariant, allSteps, tonightStepIds]);

  // Per-step targets across all sessions (one std dev below mean).
  const pbs = useMemo(() => computeStepTargets(sessions ?? []), [sessions]);

  // Per-step statuses from any sessions already saved for today — used to
  // pre-mark steps as done when the user starts another routine later the
  // same evening (e.g. because they added more items after finishing).
  const todayStepStatuses = useMemo(
    () => computeTodayStepStatuses(sessions ?? [], getTodayDate()),
    [sessions],
  );

  // Immutable session start time for the day: once any session has been
  // saved today, any later routine the user starts (to run newly-added
  // items) must inherit this `startedAt` so the displayed total stays a
  // true wall-clock measurement from the very first step of the evening.
  const todaySessionStartedAt = useMemo(
    () => computeTodaySessionStartedAt(sessions ?? [], getTodayDate()),
    [sessions],
  );

  // Pause time already banked by tonight's saved sessions. Inherited
  // alongside `todaySessionStartedAt` so a later sub-session doesn't put
  // those earlier pauses back into the merged total.
  const todaySessionPausedMs = useMemo(
    () => computeTodaySessionPausedMs(sessions ?? [], getTodayDate()),
    [sessions],
  );

  // Count of steps in the currently-selected variant that were already done
  // (completed / skipped / punted) in a saved session from tonight.
  const todayAlreadyDoneCount = useMemo(() => {
    let count = 0;
    for (const step of orderedSteps) {
      if (todayStepStatuses.has(step.id)) count += 1;
    }
    return count;
  }, [orderedSteps, todayStepStatuses]);

  // Reconcile the running WIP with the current variant whenever the
  // variant or its underlying steps change in the database. This is what
  // makes edits to the variant from Settings (add/rename/delete/toggle)
  // show up live in an already-running routine, without losing progress
  // on steps the user has already handled. See
  // `reconcileWipWithVariant` for the preservation rules.
  useEffect(() => {
    if (!wip) return;
    if (!selectedVariant || !allSteps) return;
    if (wip.variantId !== selectedVariant.id) return;
    const next = reconcileWipWithVariant(
      wip,
      selectedVariant,
      allSteps,
      pbs,
      Date.now(),
    );
    if (next !== wip) setWip(next);
  }, [wip, selectedVariant, allSteps, pbs]);

  // Best total of all completed sessions (for completion screen delta).
  // Recomputed from startedAt/endedAt so older sessions — which stored
  // `totalDurationMs` as the sum of step durations rather than wall-clock —
  // are compared on the same scale as newly-saved sessions.
  const bestCompletedTotalMs = useMemo(() => {
    if (!sessions) return null;
    let best: number | null = null;
    for (const s of sessions) {
      if (s.completedAt == null || s.endedAt == null) continue;
      const total = Math.max(0, s.endedAt - s.startedAt - (s.pausedMs ?? 0));
      if (best == null || total < best) best = total;
    }
    return best;
  }, [sessions]);

  // Loading guard.
  if (routine === undefined || !variants || !allSteps || !sessions) {
    return <div className="empty-state"><h3>Loading&hellip;</h3></div>;
  }

  if (routine === null) {
    return (
      <div className="empty-state">
        <h3>Routine not found</h3>
        <p className="text-secondary text-sm">
          <Link to={ROUTINE_HOME_PATH}>Back to routines</Link>
        </p>
      </div>
    );
  }

  if (variants.length === 0) {
    return (
      <div className="empty-state">
        <h3>No variants configured</h3>
        <p className="text-secondary text-sm">
          <Link to={settingsPath}>Configure in Settings</Link>
        </p>
      </div>
    );
  }

  if (!selectedVariant) {
    return <div className="empty-state"><h3>Loading&hellip;</h3></div>;
  }

  const isRunning = wip != null;
  const isComplete =
    wip != null &&
    wip.steps.length > 0 &&
    wip.currentStepIndex >= wip.steps.length;

  // ===== Handlers =====

  const handleSelectVariant = (variantId: string) => {
    if (variantId === selectedVariantId) return;
    if (wip) {
      const ok = window.confirm(
        'Switching variant will discard the in-progress routine. Continue?',
      );
      if (!ok) return;
      setWip(null);
      setShowResumeBanner(false);
    }
    setSelectedVariantId(variantId);
    setTonightStepIds(null);
  };

  const handleStart = () => {
    if (orderedSteps.length === 0) return;
    const now = Date.now();
    const steps = buildWipSteps(orderedSteps, pbs, todayStepStatuses);
    // Start on the first step that isn't already done tonight. If every step
    // in the variant was already completed earlier, jump straight to the
    // completion screen.
    const firstPendingIndex = steps.findIndex((s) => s.status === 'pending');
    // Immutable start-of-day: if any session has already been saved for
    // tonight, inherit that session's startedAt so the wall-clock total
    // stays anchored to the very first step of the evening even when the
    // user runs a later sub-routine for newly-added items.
    const newWip: WipSession = {
      id: crypto.randomUUID(),
      routineId,
      variantId: selectedVariant.id,
      variantName: selectedVariant.name,
      startedAt: todaySessionStartedAt ?? now,
      currentStepIndex: firstPendingIndex === -1 ? steps.length : firstPendingIndex,
      currentStepStartedAt: firstPendingIndex === -1 ? null : now,
      steps,
      pausedMs: todaySessionPausedMs,
      pausedAt: null,
    };
    if (firstPendingIndex !== -1) {
      newWip.steps[firstPendingIndex] = {
        ...newWip.steps[firstPendingIndex],
        startedAt: now,
      };
    }
    setWip(newWip);
    setShowResumeBanner(false);
  };

  /**
   * Drag-and-drop reordering. Pointer events drive a live reorder: as the
   * pointer moves over another row the dragged step jumps to that row's
   * position. Works on both the start screen (`'start'` context, mutating
   * the per-night override) and inside a running session (`'session'`
   * context, mutating `wip.steps`). Free reorder is allowed across
   * completed / skipped / punted rows so the user can move a pending step
   * past previously-handled ones. The currently-running step can also be
   * dragged; its timer keeps tracking it via stepId lookup as positions
   * shift.
   *
   * On drag end the final order is also persisted back to the selected
   * variant's `stepIds` so the rearrangement sticks for next time — both
   * for the default variant and for any other variant the user is
   * currently running.
   */
  const handleDragStart = (
    context: 'start' | 'session',
    index: number,
    e: React.PointerEvent<HTMLElement>,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    cancelLongPressTimer();
    if (context === 'session' && !wip) return;

    let currentIndex = index;
    let didReorder = false;
    // Capture the variant this drag started against, so a mid-drag variant
    // switch (shouldn't happen, but be safe) doesn't write to the wrong row.
    const variantAtDragStart = selectedVariant;
    // Closure-local working copies so consecutive pointermoves don't race
    // against React's render cycle.
    const workingIds: string[] | null =
      context === 'start' ? orderedSteps.map((s) => s.id) : null;
    const workingWip: WipSession | null =
      context === 'session' && wip
        ? { ...wip, steps: wip.steps.slice() }
        : null;
    const currentStepId =
      context === 'session' && workingWip
        ? workingWip.steps[workingWip.currentStepIndex]?.stepId ?? null
        : null;

    setDragInfo({ context, index });

    const handleMove = (ev: PointerEvent) => {
      ev.preventDefault();
      const elt = document.elementFromPoint(
        ev.clientX,
        ev.clientY,
      ) as HTMLElement | null;
      if (!elt) return;
      const rowEl = elt.closest('[data-step-index]') as HTMLElement | null;
      if (!rowEl) return;
      const ctxAttr = rowEl.dataset.dragContext;
      if (ctxAttr !== context) return;
      const toIndex = parseInt(rowEl.dataset.stepIndex ?? '', 10);
      if (Number.isNaN(toIndex) || toIndex === currentIndex) return;

      if (context === 'start' && workingIds) {
        const [moved] = workingIds.splice(currentIndex, 1);
        workingIds.splice(toIndex, 0, moved);
        setTonightStepIds(workingIds.slice());
      } else if (context === 'session' && workingWip) {
        const [moved] = workingWip.steps.splice(currentIndex, 1);
        workingWip.steps.splice(toIndex, 0, moved);
        // The current step's index may have shifted; recompute by stepId
        // so the running timer keeps tracking the same step.
        if (currentStepId != null) {
          const newIdx = workingWip.steps.findIndex(
            (s) => s.stepId === currentStepId,
          );
          if (newIdx !== -1) workingWip.currentStepIndex = newIdx;
        }
        setWip({ ...workingWip, steps: workingWip.steps.slice() });
      }
      currentIndex = toIndex;
      didReorder = true;
      setDragInfo({ context, index: toIndex });
    };

    const handleEnd = () => {
      setDragInfo(null);
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);

      // Persist the new order back to the selected variant so the
      // rearrangement sticks for next time. Only write if the drag
      // actually moved something and we still have the variant it
      // started against.
      if (!didReorder || !variantAtDragStart) return;
      const finalActiveOrder =
        context === 'start' && workingIds
          ? workingIds
          : context === 'session' && workingWip
            ? workingWip.steps.map((s) => s.stepId)
            : null;
      if (!finalActiveOrder) return;
      const merged = mergeReorderedActiveStepIds(
        variantAtDragStart.stepIds,
        finalActiveOrder,
      );
      if (stepIdsEqual(merged, variantAtDragStart.stepIds)) return;
      // Fire-and-forget: the live-query will propagate the new order to
      // any other view. A failed write (quota, etc.) is non-fatal — the
      // in-memory reorder is still honored for tonight.
      void db.routineVariants.update(variantAtDragStart.id, {
        stepIds: merged,
      });
    };

    window.addEventListener('pointermove', handleMove, { passive: false });
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
  };

  /** Mutate the WIP by index, producing a new WipSession. */
  const updateStep = (
    current: WipSession,
    index: number,
    patch: Partial<WipStep>,
  ): WipSession => {
    const nextSteps = current.steps.slice();
    nextSteps[index] = { ...nextSteps[index], ...patch };
    return { ...current, steps: nextSteps };
  };

  /** Advance to the next pending step (or completion screen). */
  const advanceAfter = (current: WipSession, completedIndex: number): WipSession => {
    // Look for the next step whose status is still 'pending'.
    const nextIndex = current.steps.findIndex(
      (s, i) => i > completedIndex && s.status === 'pending',
    );
    if (nextIndex === -1) {
      // No more pending — jump to completion.
      return {
        ...current,
        currentStepIndex: current.steps.length,
        currentStepStartedAt: null,
      };
    }
    const now = Date.now();
    const next: WipSession = {
      ...current,
      currentStepIndex: nextIndex,
      currentStepStartedAt: now,
    };
    return updateStep(next, nextIndex, { startedAt: now });
  };

  const handleDone = () => {
    if (!wip) return;
    const idx = wip.currentStepIndex;
    if (idx >= wip.steps.length) return;
    const now = Date.now();
    // Settle any in-flight pause first so its time lands on this step's
    // `pausedMs` rather than in the recorded duration.
    const settled = resumeWip(wip, now);
    const step = settled.steps[idx];
    const startedAt = step.startedAt ?? settled.currentStepStartedAt ?? now;
    const duration = Math.max(0, now - startedAt - step.pausedMs);
    let next = updateStep(settled, idx, {
      status: 'completed',
      endedAt: now,
      durationMs: duration,
    });
    next = advanceAfter(next, idx);
    setWip(next);
  };

  /** Stop the clocks. The wall-clock deadline countdown keeps running. */
  const handlePause = () => {
    if (!wip) return;
    setWip(pauseWip(wip, Date.now()));
  };

  /** Restart the clocks, banking the pause on the session and active step. */
  const handleResume = () => {
    if (!wip) return;
    setWip(resumeWip(wip, Date.now()));
  };

  /**
   * End the routine here and go to the completion screen with the remaining
   * steps marked, so a session that was finished away from the app is saved
   * rather than discarded. See `finishRemaining` for what gets stamped.
   */
  const handleFinishHere = (status: 'skipped' | 'punted') => {
    if (!wip) return;
    setWip(finishRemaining(wip, status, Date.now()));
    setShowFinishMenu(false);
    setLongPressStepIndex(null);
  };

  const applyStatusToStep = (
    index: number,
    status: 'skipped' | 'punted',
  ) => {
    if (!wip) return;
    const now = Date.now();
    // Acting on a step resumes a paused routine — bank the pause first.
    const settled = resumeWip(wip, now);
    const step = settled.steps[index];
    const isCurrent = index === settled.currentStepIndex;

    // If the step had a recorded completion time, stash it so a later
    // unskip can restore it. Skipping a previously-completed step would
    // otherwise drop the time on the floor — including PB-worthy runs the
    // user didn't mean to discard.
    const stashed =
      step.durationMs != null ? step.durationMs : step.lastDurationMs;

    let patch: Partial<WipStep>;
    if (isCurrent) {
      const startedAt = step.startedAt ?? settled.currentStepStartedAt ?? now;
      patch = {
        status,
        startedAt,
        endedAt: now,
        durationMs: null,
        lastDurationMs: stashed,
      };
    } else {
      patch = {
        status,
        endedAt: now,
        durationMs: null,
        lastDurationMs: stashed,
      };
    }

    let next = updateStep(settled, index, patch);
    if (isCurrent) {
      next = advanceAfter(next, index);
    }
    setWip(next);
  };

  const handleLongPressSkip = () => {
    if (longPressStepIndex == null) return;
    applyStatusToStep(longPressStepIndex, 'skipped');
    setLongPressStepIndex(null);
  };

  const handleLongPressPunt = () => {
    if (longPressStepIndex == null) return;
    applyStatusToStep(longPressStepIndex, 'punted');
    setLongPressStepIndex(null);
  };

  /**
   * Undo a skip on a wip step.
   *
   * If the step had a stashed `lastDurationMs` from a prior completion, the
   * stash is restored: the step goes back to `'completed'` with that exact
   * duration so the user doesn't lose a real time (e.g. a PB run) just
   * because they tapped skip. The stash itself is cleared so a subsequent
   * skip-then-unskip cycle measures from the new state.
   *
   * If there's nothing stashed, the step reverts to `'pending'` so it
   * re-enters the routine and can be run (or re-skipped) later. This does
   * NOT make the step the current active step — use "Restart timer" for
   * that. Timestamps are cleared so a subsequent run measures only the
   * fresh attempt.
   */
  const handleLongPressUnskip = () => {
    if (longPressStepIndex == null || !wip) return;
    const idx = longPressStepIndex;
    const step = wip.steps[idx];
    const stashed = step.lastDurationMs;
    const next = stashed != null
      ? updateStep(wip, idx, {
          status: 'completed',
          durationMs: stashed,
          lastDurationMs: null,
        })
      : updateStep(wip, idx, {
          status: 'pending',
          startedAt: null,
          endedAt: null,
          durationMs: null,
          lastDurationMs: null,
          pausedMs: 0,
        });
    setWip(next);
    setLongPressStepIndex(null);
  };

  /**
   * Restart the routine's active timer. Resets the long-pressed step's
   * status/timer, then jumps to the closest open (pending) step from the top
   * of the list and starts its timer. This lets the user "go back to where I
   * should be" — if they skipped or raced past an earlier step, restart picks
   * it up again rather than re-running the step they long-pressed. Timer state
   * on the reset step is cleared so the next `handleDone` measures only the
   * fresh attempt — NOT the wall-clock span from the original session start,
   * which would otherwise happen if the step was carried over from a prior
   * session tonight (its old startedAt would still be set).
   */
  const handleLongPressRestart = () => {
    if (longPressStepIndex == null || !wip) return;
    const now = Date.now();
    // Restarting resumes a paused routine — bank the pause first.
    const settled = resumeWip(wip, now);
    // Clear any prior status/timer state on the long-pressed step so it
    // becomes eligible as a "pending" candidate below. `pausedMs` goes with
    // it: the fresh attempt starts with a clean clock.
    let next = updateStep(settled, longPressStepIndex, {
      status: 'pending',
      startedAt: null,
      endedAt: null,
      durationMs: null,
      pausedMs: 0,
    });
    // Start the closest open step from the top of the list.
    const firstPendingIndex = next.steps.findIndex(
      (s) => s.status === 'pending',
    );
    if (firstPendingIndex === -1) {
      setLongPressStepIndex(null);
      return;
    }
    next = updateStep(next, firstPendingIndex, { startedAt: now, pausedMs: 0 });
    setWip({
      ...next,
      currentStepIndex: firstPendingIndex,
      currentStepStartedAt: now,
    });
    setLongPressStepIndex(null);
  };

  /**
   * Start-screen skip: edit the saved sub-session that already recorded a
   * status for this step so its log is rewritten as `'skipped'`. The
   * previous `durationMs` (if any) is stashed onto `lastDurationMs` so a
   * later unskip — from the start screen or from inside a follow-up
   * session — can put the time back. The session's `endedAt` and
   * `totalDurationMs` are recomputed so analytics stay consistent.
   */
  const handleStartScreenSkip = async () => {
    if (longPressStartStepId == null) return;
    const stepId = longPressStartStepId;
    const snapshot = todayStepStatuses.get(stepId);
    if (!snapshot) {
      setLongPressStartStepId(null);
      return;
    }
    const session = (sessions ?? []).find((s) => s.id === snapshot.sourceSessionId);
    if (!session) {
      setLongPressStartStepId(null);
      return;
    }
    const nextSteps = session.steps.map((log) => {
      if (log.stepId !== stepId) return log;
      const stashed =
        log.durationMs != null ? log.durationMs : log.lastDurationMs ?? null;
      return {
        ...log,
        status: 'skipped' as RoutineStepStatus,
        durationMs: null,
        lastDurationMs: stashed,
      };
    });
    const latestEnded = computeLatestStepEndedAt(nextSteps);
    const effectiveEnd = latestEnded ?? session.endedAt ?? session.startedAt;
    await db.routineSessions.update(session.id, {
      steps: nextSteps,
      endedAt: effectiveEnd,
      totalDurationMs: Math.max(0, effectiveEnd - session.startedAt),
    });
    setLongPressStartStepId(null);
  };

  /**
   * Start-screen unskip: reverse of `handleStartScreenSkip`. Rewrites the
   * saved sub-session's log for the step so it's `'completed'` again with
   * the previously-stashed `lastDurationMs`. Falls back to `'skipped'` →
   * `'completed'` with no duration if there's nothing stashed (e.g. the
   * step was skipped before this feature existed). The session's
   * `endedAt` and `totalDurationMs` are recomputed.
   */
  const handleStartScreenUnskip = async () => {
    if (longPressStartStepId == null) return;
    const stepId = longPressStartStepId;
    const snapshot = todayStepStatuses.get(stepId);
    if (!snapshot) {
      setLongPressStartStepId(null);
      return;
    }
    const session = (sessions ?? []).find((s) => s.id === snapshot.sourceSessionId);
    if (!session) {
      setLongPressStartStepId(null);
      return;
    }
    const nextSteps = session.steps.map((log) => {
      if (log.stepId !== stepId) return log;
      const stashed = log.lastDurationMs ?? null;
      if (stashed == null) {
        // Nothing to restore — leave the row as completed-with-no-duration
        // so analytics stop counting it as skipped, but be conservative and
        // not invent a fake time.
        return {
          ...log,
          status: 'completed' as RoutineStepStatus,
          durationMs: null,
          lastDurationMs: null,
        };
      }
      return {
        ...log,
        status: 'completed' as RoutineStepStatus,
        durationMs: stashed,
        lastDurationMs: null,
      };
    });
    const latestEnded = computeLatestStepEndedAt(nextSteps);
    const effectiveEnd = latestEnded ?? session.endedAt ?? session.startedAt;
    await db.routineSessions.update(session.id, {
      steps: nextSteps,
      endedAt: effectiveEnd,
      totalDurationMs: Math.max(0, effectiveEnd - session.startedAt),
    });
    setLongPressStartStepId(null);
  };

  const cancelLongPressTimer = () => {
    if (longPressTimer.current != null) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  const startLongPress = (index: number) => {
    cancelLongPressTimer();
    longPressFired.current = false;
    longPressTimer.current = setTimeout(() => {
      longPressFired.current = true;
      setLongPressStepIndex(index);
      longPressTimer.current = null;
    }, LONGPRESS_MS);
  };

  const startLongPressStartScreen = (stepId: string) => {
    cancelLongPressTimer();
    longPressTimer.current = setTimeout(() => {
      setLongPressStartStepId(stepId);
      longPressTimer.current = null;
    }, LONGPRESS_MS);
  };

  /** Tap on a row of a running routine: look at that step (or, on the current step's own row, go back to it). */
  const handleStepTap = (stepId: string, isCurrent: boolean) => {
    if (longPressFired.current) {
      longPressFired.current = false;
      return;
    }
    setPeekStepId(isCurrent || stepId === peekStepId ? null : stepId);
  };

  const handleNotesChange = (value: string) => {
    if (!wip) return;
    setWip(updateStep(wip, wip.currentStepIndex, { notes: value }));
  };

  const handleBailout = () => {
    if (wip) {
      const ok = window.confirm('Discard in-progress routine?');
      if (!ok) return;
    }
    setWip(null);
    setShowResumeBanner(false);
    navigate(homePath);
  };

  const handleDiscardResume = () => {
    const ok = window.confirm('Discard in-progress routine?');
    if (!ok) return;
    setWip(null);
    setShowResumeBanner(false);
  };

  const handleContinueResume = () => {
    setShowResumeBanner(false);
  };

  const handleSave = async () => {
    if (!wip) return;
    const now = Date.now();
    // Fold any pause still in flight into the accumulators before they're
    // written, so saving from a paused routine records the full pause.
    const settled = resumeWip(wip, now);
    const stepLogs: RoutineStepLog[] = settled.steps.map((s) => ({
      stepId: s.stepId,
      stepName: s.stepName,
      status: (s.status === 'pending' ? 'skipped' : s.status) as RoutineStepStatus,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      durationMs: s.durationMs,
      pbAtStartMs: s.pbAtStartMs,
      notes: s.notes,
      lastDurationMs: s.lastDurationMs,
      pausedMs: s.pausedMs,
    }));
    // Wall-clock session total: from the immutable session start to the
    // latest step endedAt, minus time the routine spent paused. This
    // "bumps" forward when additional items are run in later sub-sessions
    // the same evening while the start stays anchored. Falls back to `now`
    // only if no step has an endedAt at all (e.g. every step skipped from
    // the start screen).
    const latestStepEndedAt = computeLatestStepEndedAt(stepLogs);
    const effectiveEndedAt = latestStepEndedAt ?? now;
    const sessionPausedMs = settled.pausedMs;
    const totalDurationMs = Math.max(
      0,
      effectiveEndedAt - settled.startedAt - sessionPausedMs,
    );

    const today = getTodayDate();
    // Any already-saved sessions for today were merged into this WIP at
    // start time (pre-marked as completed). Delete them now so the newly
    // saved session is the single canonical record for tonight.
    const priorTodaySessionIds = (sessions ?? [])
      .filter((s) => s.date === today)
      .map((s) => s.id);

    const session: RoutineSession = {
      id: settled.id,
      routineId,
      date: today,
      variantId: settled.variantId,
      variantName: settled.variantName,
      startedAt: settled.startedAt,
      endedAt: effectiveEndedAt,
      completedAt: now,
      totalDurationMs,
      pausedMs: sessionPausedMs,
      steps: stepLogs,
      sessionNotes,
      createdAt: now,
    };

    await db.transaction('rw', db.routineSessions, async () => {
      if (priorTodaySessionIds.length > 0) {
        await db.routineSessions.bulkDelete(priorTodaySessionIds);
      }
      await db.routineSessions.add(session);
    });
    saveWip(routineId, null);
    setWip(null);
    setSessionNotes('');
    setTonightStepIds(null);
    navigate(homePath);
  };

  const handleDiscardCompletion = () => {
    const ok = window.confirm('Discard this session?');
    if (!ok) return;
    saveWip(routineId, null);
    setWip(null);
    setSessionNotes('');
    navigate(homePath);
  };

  // ===== Render helpers =====

  const renderVariantChips = () => (
    <div className="flex gap-8 mb-8" style={{ flexWrap: 'wrap' }}>
      {variants.map((v) => (
        <button
          key={v.id}
          type="button"
          className={`routine-variant-chip${v.id === selectedVariantId ? ' active' : ''}`}
          onClick={() => handleSelectVariant(v.id)}
        >
          {v.name}
        </button>
      ))}
    </div>
  );

  // ===== State 3: Completion screen =====
  if (isComplete && wip) {
    // Wall-clock total: from the immutable session start to the latest
    // endedAt across any step (completed or otherwise). This naturally
    // bumps forward when the user runs additional items in a later
    // sub-session the same evening, while the start anchor stays fixed.
    const pausedMs = totalPausedMs(wip, Date.now());
    const latestStepEndedAt = computeLatestStepEndedAt(wip.steps);
    const totalMs =
      latestStepEndedAt != null
        ? Math.max(0, latestStepEndedAt - wip.startedAt - pausedMs)
        : 0;
    const bestDelta =
      bestCompletedTotalMs != null ? totalMs - bestCompletedTotalMs : null;

    return (
      <div>
        <div className="page-header">
          <button
            type="button"
            className="btn btn-sm btn-secondary mb-8"
            onClick={handleBailout}
            aria-label="Close"
          >
            &times; Close
          </button>
          <h1>Routine complete!</h1>
        </div>

        <div className="card">
          <div className="card-title">Total</div>
          <div className="routine-timer-display">{formatTotal(totalMs)}</div>
          {bestDelta != null && (
            <div
              className={`routine-timer-label${bestDelta > 0 ? ' negative' : ''}`}
              style={{
                color:
                  bestDelta < 0
                    ? 'var(--color-success)'
                    : bestDelta > 0
                      ? 'var(--color-danger)'
                      : undefined,
              }}
            >
              {formatDelta(bestDelta)} vs. all-time best
            </div>
          )}
          {bestDelta == null && (
            <div className="routine-timer-label">First completed session!</div>
          )}
          {pausedMs > 0 && (
            <p className="text-secondary text-sm mt-16" style={{ textAlign: 'center' }}>
              Excludes {msToMMSS(pausedMs)} paused.
            </p>
          )}
        </div>

        <div className="card">
          <div className="card-title">Step recap</div>
          {wip.steps.map((s, i) => {
            const pb = s.pbAtStartMs;
            let deltaNode: React.ReactNode = null;
            if (s.status === 'completed' && s.durationMs != null && pb != null) {
              const delta = s.durationMs - pb;
              deltaNode = (
                <span
                  className={`routine-step-time${delta > 0 ? ' negative' : ''}`}
                  style={{
                    color:
                      delta < 0
                        ? 'var(--color-success)'
                        : delta > 0
                          ? 'var(--color-danger)'
                          : undefined,
                  }}
                >
                  {formatDelta(delta)}
                </span>
              );
            }
            const rowClass =
              s.status === 'completed'
                ? 'routine-step-row done'
                : s.status === 'skipped'
                  ? 'routine-step-row skipped'
                  : s.status === 'punted'
                    ? 'routine-step-row punted'
                    : 'routine-step-row';
            return (
              <div key={`${s.stepId}-${i}`} className={rowClass}>
                <span className="routine-step-name">
                  {i + 1}. {s.stepName}
                </span>
                {s.status === 'completed' && s.durationMs != null && (
                  <span className="routine-step-time">
                    {msToMMSS(s.durationMs)}
                  </span>
                )}
                {s.status === 'skipped' && (
                  <span className="text-secondary text-sm">Skipped</span>
                )}
                {s.status === 'punted' && (
                  <span className="text-secondary text-sm">Punted</span>
                )}
                {deltaNode}
              </div>
            );
          })}
        </div>

        <div className="card">
          <div className="card-title">Session notes</div>
          <textarea
            className="form-input routine-step-notes-input"
            placeholder="What went well or poorly tonight?"
            value={sessionNotes}
            onChange={(e) => setSessionNotes(e.target.value)}
            rows={3}
          />
        </div>

        <button
          className="btn btn-primary btn-full mt-16"
          onClick={handleSave}
        >
          Save session
        </button>
        <button
          className="btn btn-danger btn-full mt-16"
          onClick={handleDiscardCompletion}
        >
          Discard session
        </button>
      </div>
    );
  }

  // ===== State 2: Session in progress =====
  if (isRunning && wip && wip.currentStepIndex < wip.steps.length) {
    const idx = wip.currentStepIndex;
    const currentStep = wip.steps[idx];
    const pb = currentStep.pbAtStartMs;
    // Excludes paused time, and freezes entirely while paused.
    const elapsed = stepElapsedMs(wip, idx, Date.now());
    const paused = wipIsPaused(wip);
    const pendingCount = countPendingSteps(wip);
    // Counting down from PB if available; otherwise counting up.
    const timerMs = pb != null ? pb - elapsed : elapsed;
    const isNegative = timerMs < 0 && !paused;

    // Small "time until deadline" countdown rendered above the main step
    // timer. Ticks with the same 200ms interval that drives the main timer
    // re-render. Hidden for routines with no deadline.
    const deadlineDate = resolveDeadline(routine.schedule, targetBedtimeHHMM);
    const msUntilBed = deadlineDate ? deadlineDate.getTime() - Date.now() : null;
    const bedtimeOverdue = msUntilBed != null && msUntilBed < 0;
    const stepDef = allSteps.find((s) => s.id === currentStep.stepId) ?? null;
    const description = stepDef?.description.trim() ?? '';
    const secretNames = stepDef?.secretNames ?? [];

    // A step being looked at instead of the current one. Resolved by id each
    // render so a reorder or a deleted step cannot leave a stale index.
    const peekIdx =
      peekStepId != null && peekStepId !== currentStep.stepId
        ? wip.steps.findIndex((s) => s.stepId === peekStepId)
        : -1;
    const peekStep = peekIdx !== -1 ? wip.steps[peekIdx] : null;
    const peekDef = peekStep ? allSteps.find((s) => s.id === peekStep.stepId) ?? null : null;
    const peekDescription = peekDef?.description.trim() ?? '';

    return (
      <div>
        <div className="page-header">
          <button
            type="button"
            className="btn btn-sm btn-secondary mb-8"
            onClick={handleBailout}
            aria-label="Close"
          >
            &times; Close
          </button>
          <h1>
            {peekStep
              ? `Step ${peekIdx + 1} of ${wip.steps.length} \u2014 ${peekStep.stepName}`
              : `Step ${idx + 1} of ${wip.steps.length} \u2014 ${currentStep.stepName}`}
          </h1>
        </div>

        {peekStep && (
          <div className="card">
            <div className="routine-timer-label">
              Just looking &mdash; the routine is still on step {idx + 1}.
            </div>
            {peekDescription && (
              <div className="routine-step-description">{peekDescription}</div>
            )}
            {peekDef?.grid && (
              <StepGridView grid={peekDef.grid} label={peekStep.stepName} />
            )}
            {(peekDef?.secretNames ?? []).map((name) => (
              <SecretReveal key={name} name={name} />
            ))}
            <button
              className="btn btn-primary btn-full mt-16"
              onClick={() => setPeekStepId(null)}
            >
              Back to current step ({idx + 1}. {currentStep.stepName})
            </button>
          </div>
        )}

        {!peekStep && (
        <div className="card">
          {msUntilBed != null && (
            <div className="routine-until-bed">
              <div
                className={`routine-until-bed-countdown${
                  bedtimeOverdue ? ' overdue' : ''
                }`}
              >
                {formatUntilBed(msUntilBed)}
              </div>
              <div className="routine-timer-label">
                {deadlineCountdownLabel(routine.schedule, bedtimeOverdue)}
              </div>
            </div>
          )}
          <div
            className={`routine-timer-display${isNegative ? ' negative' : ''}${
              paused ? ' paused' : ''
            }`}
          >
            {formatStopwatch(timerMs)}
          </div>
          <div className="routine-timer-label">
            {paused
              ? 'paused'
              : pb != null
                ? 'remaining vs. target'
                : 'elapsed (no target yet)'}
          </div>
          {description && (
            <div className="routine-step-description">{description}</div>
          )}
          {stepDef?.grid && (
            <StepGridView grid={stepDef.grid} label={currentStep.stepName} />
          )}
          {secretNames.map((name) => (
            <SecretReveal key={name} name={name} />
          ))}
          <textarea
            className="form-input routine-step-notes-input"
            placeholder="Notes for this step (optional)"
            value={currentStep.notes}
            onChange={(e) => handleNotesChange(e.target.value)}
            rows={2}
          />
          {paused ? (
            <button
              className="btn btn-primary btn-full mt-16"
              onClick={handleResume}
            >
              Resume
            </button>
          ) : (
            <button
              className="btn btn-primary btn-full mt-16"
              onClick={handleDone}
            >
              Done
            </button>
          )}
          <div className="flex gap-8 mt-16">
            {!paused && (
              <button
                className="btn btn-secondary"
                style={{ flex: 1 }}
                onClick={handlePause}
              >
                Pause
              </button>
            )}
            <button
              className="btn btn-secondary"
              style={{ flex: 1 }}
              onClick={() => setShowFinishMenu(true)}
            >
              Finish here
            </button>
          </div>
          <p className="text-secondary text-sm mt-16" style={{ textAlign: 'center' }}>
            Tap a step to look at it, long-press for options
          </p>
        </div>
        )}

        <div className="card">
          <div className="card-title">Steps</div>
          {wip.steps.map((s, i) => {
            const isDragging =
              dragInfo?.context === 'session' && dragInfo.index === i;
            const baseRowClass = (() => {
              if (i === idx) return 'routine-step-row active';
              if (s.status === 'completed') return 'routine-step-row done';
              if (s.status === 'skipped') return 'routine-step-row skipped';
              if (s.status === 'punted') return 'routine-step-row punted';
              return 'routine-step-row';
            })();
            const rowClass = isDragging
              ? `${baseRowClass} dragging`
              : baseRowClass;
            return (
              <div
                key={`${s.stepId}-${i}`}
                className={peekStep?.stepId === s.stepId ? `${rowClass} peeking` : rowClass}
                data-step-index={i}
                data-drag-context="session"
                onClick={() => handleStepTap(s.stepId, i === idx)}
                onMouseDown={() => startLongPress(i)}
                onMouseUp={cancelLongPressTimer}
                onMouseLeave={cancelLongPressTimer}
                onTouchStart={() => startLongPress(i)}
                onTouchEnd={cancelLongPressTimer}
                onTouchCancel={cancelLongPressTimer}
              >
                <span className="routine-step-name">
                  {i + 1}. {s.stepName}
                </span>
                {s.status === 'completed' && s.durationMs != null && (
                  <span className="routine-step-time">
                    {msToMMSS(s.durationMs)}
                  </span>
                )}
                {s.status === 'skipped' && (
                  <span className="text-secondary text-sm">Skipped</span>
                )}
                {s.status === 'punted' && (
                  <span className="text-secondary text-sm">Punted</span>
                )}
                {i === idx && s.status === 'pending' && (
                  <span className="routine-step-time">
                    {formatStopwatch(elapsed)}
                  </span>
                )}
                {i !== idx &&
                  s.status === 'pending' &&
                  s.pbAtStartMs != null && (
                    <span className="routine-step-time">
                      {msToMMSS(s.pbAtStartMs)}
                    </span>
                  )}
                <span
                  className="routine-step-drag-handle"
                  aria-label="Drag to reorder"
                  role="button"
                  onPointerDown={(e) => handleDragStart('session', i, e)}
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                >
                  <span className="routine-step-drag-dots" aria-hidden="true">
                    &#x22EE;&#x22EE;
                  </span>
                </span>
              </div>
            );
          })}
        </div>

        {showFinishMenu && (
          <div
            className="routine-longpress-menu"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowFinishMenu(false);
            }}
          >
            <div className="card">
              <div className="card-title">Finish here</div>
              <p className="text-secondary text-sm">
                Save what you&rsquo;ve done and mark the {pendingCount} remaining
                step{pendingCount === 1 ? '' : 's'} as:
              </p>
              <button
                className="btn btn-secondary btn-full mt-16"
                onClick={() => handleFinishHere('skipped')}
              >
                Skipped
              </button>
              <button
                className="btn btn-secondary btn-full mt-16"
                onClick={() => handleFinishHere('punted')}
              >
                {isEvening ? 'Punted to morning' : 'Punted (do later)'}
              </button>
              <button
                className="btn btn-danger btn-full mt-16"
                onClick={() => setShowFinishMenu(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {longPressStepIndex != null && (
          <div
            className="routine-longpress-menu"
            onClick={(e) => {
              if (e.target === e.currentTarget) setLongPressStepIndex(null);
            }}
          >
            <div className="card">
              <div className="card-title">
                {wip.steps[longPressStepIndex]?.stepName}
              </div>
              <button
                className="btn btn-secondary btn-full mt-16"
                onClick={handleLongPressRestart}
              >
                Restart timer
              </button>
              {wip.steps[longPressStepIndex]?.status === 'skipped' ? (
                <button
                  className="btn btn-secondary btn-full mt-16"
                  onClick={handleLongPressUnskip}
                >
                  {wip.steps[longPressStepIndex]?.lastDurationMs != null
                    ? `Unskip (restore ${msToMMSS(wip.steps[longPressStepIndex].lastDurationMs as number)})`
                    : 'Unskip this step'}
                </button>
              ) : (
                <button
                  className="btn btn-secondary btn-full mt-16"
                  onClick={handleLongPressSkip}
                >
                  Skip this step
                </button>
              )}
              <button
                className="btn btn-secondary btn-full mt-16"
                onClick={handleLongPressPunt}
              >
                {isEvening ? 'Punt to morning' : 'Punt (do later)'}
              </button>
              <button
                className="btn btn-danger btn-full mt-16"
                onClick={() => setLongPressStepIndex(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ===== State 1: No session started =====
  return (
    <div>
      <div className="page-header">
        <button
          type="button"
          className="btn btn-sm btn-secondary mb-8"
          onClick={handleBailout}
          aria-label="Close"
        >
          &times; Close
        </button>
        <h1>{routine.name}</h1>
        {selectedVariant && (
          <p className="subtitle">{selectedVariant.name}</p>
        )}
      </div>

      {showResumeBanner && wip && (
        <div className="banner banner-warning">
          Resuming routine started at {formatClockHHMM(wip.startedAt)}
          <div className="flex gap-8 mt-16">
            <button
              className="btn btn-sm btn-primary"
              onClick={handleContinueResume}
            >
              Continue
            </button>
            <button
              className="btn btn-sm btn-danger"
              onClick={handleDiscardResume}
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {renderVariantChips()}

      <div className="card">
        <div className="card-title">Steps</div>
        {orderedSteps.length === 0 ? (
          <p className="text-secondary text-sm">
            No steps in this variant.{' '}
            <Link to={settingsPath}>Configure in Settings.</Link>
          </p>
        ) : (
          <>
            {todayAlreadyDoneCount > 0 && (
              <p className="text-secondary text-sm mb-8">
                {todayAlreadyDoneCount} of {orderedSteps.length} already done {isEvening ? 'tonight' : 'today'} &mdash; you&rsquo;ll pick up on the first remaining step.
              </p>
            )}
            {orderedSteps.map((step, i) => {
              const pb = pbs.get(step.id) ?? null;
              const prior = todayStepStatuses.get(step.id);
              const isDragging =
                dragInfo?.context === 'start' && dragInfo.index === i;
              const baseRowClass = prior
                ? prior.status === 'completed'
                  ? 'routine-step-row done'
                  : prior.status === 'skipped'
                    ? 'routine-step-row skipped'
                    : 'routine-step-row punted'
                : 'routine-step-row';
              const rowClass = isDragging
                ? `${baseRowClass} dragging`
                : baseRowClass;
              // Only enable long-press on rows backed by a saved sub-session
              // for tonight — there's nothing to mutate for a pending step
              // with no recorded snapshot yet.
              const longPressable = prior != null;
              return (
                <div
                  key={step.id}
                  className={rowClass}
                  data-step-index={i}
                  data-drag-context="start"
                  onMouseDown={
                    longPressable
                      ? () => startLongPressStartScreen(step.id)
                      : undefined
                  }
                  onMouseUp={longPressable ? cancelLongPressTimer : undefined}
                  onMouseLeave={longPressable ? cancelLongPressTimer : undefined}
                  onTouchStart={
                    longPressable
                      ? () => startLongPressStartScreen(step.id)
                      : undefined
                  }
                  onTouchEnd={longPressable ? cancelLongPressTimer : undefined}
                  onTouchCancel={
                    longPressable ? cancelLongPressTimer : undefined
                  }
                >
                  <span className="routine-step-name">
                    {i + 1}. {step.name}
                  </span>
                  {prior && prior.status === 'completed' && prior.durationMs != null ? (
                    <span className="routine-step-time">
                      {msToMMSS(prior.durationMs)}
                    </span>
                  ) : prior && prior.status === 'skipped' ? (
                    <span className="text-secondary text-sm">Skipped</span>
                  ) : prior && prior.status === 'punted' ? (
                    <span className="text-secondary text-sm">Punted</span>
                  ) : pb != null ? (
                    <span className="routine-step-time">{msToMMSS(pb)}</span>
                  ) : (
                    <span className="text-secondary text-sm">no best yet</span>
                  )}
                  <span
                    className="routine-step-drag-handle"
                    aria-label="Drag to reorder"
                    role="button"
                    onPointerDown={(e) => handleDragStart('start', i, e)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onTouchStart={(e) => e.stopPropagation()}
                  >
                    <span className="routine-step-drag-dots" aria-hidden="true">
                      &#x22EE;&#x22EE;
                    </span>
                  </span>
                </div>
              );
            })}
          </>
        )}
      </div>

      <button
        className="btn btn-primary btn-full mt-16"
        onClick={handleStart}
        disabled={orderedSteps.length === 0}
      >
        Start Routine
      </button>

      {longPressStartStepId != null && (() => {
        const snapshot = todayStepStatuses.get(longPressStartStepId);
        if (!snapshot) return null;
        const stepName =
          orderedSteps.find((s) => s.id === longPressStartStepId)?.name ??
          'Step';
        const isSkipped = snapshot.status === 'skipped';
        const stashedAvailable = snapshot.lastDurationMs != null;
        return (
          <div
            className="routine-longpress-menu"
            onClick={(e) => {
              if (e.target === e.currentTarget) setLongPressStartStepId(null);
            }}
          >
            <div className="card">
              <div className="card-title">{stepName}</div>
              {isSkipped ? (
                <button
                  className="btn btn-secondary btn-full mt-16"
                  onClick={() => {
                    void handleStartScreenUnskip();
                  }}
                >
                  {stashedAvailable
                    ? `Unskip (restore ${msToMMSS(snapshot.lastDurationMs as number)})`
                    : 'Unskip this step'}
                </button>
              ) : (
                <button
                  className="btn btn-secondary btn-full mt-16"
                  onClick={() => {
                    void handleStartScreenSkip();
                  }}
                >
                  Skip this step
                </button>
              )}
              <button
                className="btn btn-danger btn-full mt-16"
                onClick={() => setLongPressStartStepId(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
