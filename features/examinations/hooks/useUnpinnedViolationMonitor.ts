import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import * as Crypto from 'expo-crypto';
import { AppState, Platform } from 'react-native';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import {
  clearExpectedUnpin,
  addPinStateListener,
  addScreenOffAttemptListener,
  consumeExpectedUnpin,
  consumeWifiRecoveryReturn,
  isExpectedUnpinActive,
  isPinned,
  isScreenInteractive,
  openWifiSettings,
  pin,
  WIFI_RECOVERY_RETURN_LIMIT_MS,
} from '@/features/examinations/services/ExamSecurityService';
import {
  isExpectedBackground,
  markExpectedBackground,
  scheduleClearExpectedBackground,
} from '@/features/examinations/services/expectedBackground';
import {
  initialPinMonitorState,
  observePinState,
  shouldDeferUnpinViolationForScreenOff,
  shouldSuppressUnpin,
} from '@/features/examinations/services/unpinnedViolation';
import {
  clearUnpinRecoveryState,
  createInitialUnpinRecoveryState,
  loadUnpinRecoveryState,
  reduceUnpinRecovery,
  saveUnpinRecoveryState,
  UNPIN_RECONNECT_TIMEOUT_MS,
  type UnpinRecoveryEvent,
  type UnpinRecoveryPhase,
  type UnpinRecoveryState,
} from '@/features/examinations/services/unpinRecoveryStateMachine';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { shouldAutoSubmitForViolation } from '@/shared/utils/violationLimit';
import { logPinningState } from '@/features/examinations/utils/examDiagnostics';
import type { SecurityViolationType } from '@/shared/types';

const PIN_CONFIRM_TIMEOUT_MS = 5000;
const PIN_STATE_FALLBACK_POLL_MS = 1000;
const SCREEN_WAKE_RECHECK_DELAYS_MS = [350, 450, 600] as const;

type ViolationRecord = {
  violationCount: number;
  maxViolations: number;
} | null;

interface UseUnpinnedViolationMonitorOptions {
  enabled: boolean;
  /** Suppress unpin violations while the app intentionally releases Lock Task for proctor disconnect / network recovery. */
  suppressUnpinViolations?: boolean;
  sessionId?: string | null;
  reconnectCode?: string | null;
  pinConfirmed: boolean;
  isEndingExamRef: MutableRefObject<boolean>;
  violationCount: number;
  maxViolations: number;
  warningOpenRef: MutableRefObject<boolean>;
  lastViolationRecordedAtRef?: MutableRefObject<number>;
  recordViolation: (
    type: SecurityViolationType,
    message?: string,
    eventId?: string,
  ) => Promise<ViolationRecord>;
  onForceSubmit: () => void;
  onResumedToExam?: () => void;
}

export function useUnpinnedViolationMonitor(options: UseUnpinnedViolationMonitorOptions) {
  const [recoveryState, setRecoveryState] = useState<UnpinRecoveryState>(() =>
    createInitialUnpinRecoveryState(options.violationCount, options.maxViolations),
  );
  const [isHandlingAction, setIsHandlingAction] = useState(false);

  const recoveryStateRef = useRef(recoveryState);
  recoveryStateRef.current = recoveryState;

  const pinStateRef = useRef(initialPinMonitorState());
  const currentPinnedRef = useRef(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const recordingRef = useRef(false);
  const localLastViolationAtRef = useRef(0);
  const activeUnpinEventIdRef = useRef<string | null>(null);
  const wifiRecoveryUnpinAuthorizedRef = useRef(false);
  const wifiRecoveryReturnCheckRef = useRef<Promise<{ found: boolean; exceededLimit: boolean }> | null>(null);
  const actionInFlightRef = useRef(false);
  const restoredForSessionRef = useRef<string | null | undefined>(undefined);
  const isMountedRef = useRef(true);
  const pollRunningRef = useRef(false);
  const wakeRecheckPendingRef = useRef(false);
  const lastTransitionRef = useRef<{ label: string; at: number } | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const dispatch = useCallback((event: UnpinRecoveryEvent): UnpinRecoveryState => {
    const next = reduceUnpinRecovery(recoveryStateRef.current, event);
    recoveryStateRef.current = next;
    optionsRef.current.warningOpenRef.current = next.phase !== 'EXAM';
    if (isMountedRef.current) {
      setRecoveryState(next);
    }
    void saveUnpinRecoveryState(optionsRef.current.sessionId ?? null, next);
    return next;
  }, []);

  const recordUnpinViolation = useCallback(async (message?: string) => {
    const currentOptions = optionsRef.current;
    const sharedLastViolationRef = currentOptions.lastViolationRecordedAtRef ?? localLastViolationAtRef;
    const now = Date.now();
    if (
      !currentOptions.enabled ||
      currentOptions.suppressUnpinViolations ||
      currentOptions.isEndingExamRef.current ||
      ExamLifecycle.peek().status !== 'ACTIVE' ||
      recordingRef.current ||
      recoveryStateRef.current.violationRecorded
    ) {
      return null;
    }

    const eventId =
      activeUnpinEventIdRef.current ??
      recoveryStateRef.current.unpinEventId ??
      Crypto.randomUUID();
    activeUnpinEventIdRef.current = eventId;
    recordingRef.current = true;
    sharedLastViolationRef.current = now;
    if (!shouldAutoSubmitForViolation(currentOptions.violationCount + 1, currentOptions.maxViolations)) {
      dispatch({ type: 'UNPIN_EVENT_STARTED', eventId });
    }
    try {
      const result = await currentOptions.recordViolation(
        'UNPINNED',
        message ?? 'The examinee manually unpinned the app during the active examination.',
        eventId,
      );
      const latestOptions = optionsRef.current;
      if (latestOptions.isEndingExamRef.current) {
        return result;
      }
      const fallbackCount =
        Math.max(recoveryStateRef.current.violationCount, latestOptions.violationCount) + 1;
      const count = result ? result.violationCount : Math.max(1, fallbackCount);
      const limit = result ? result.maxViolations : Math.max(1, latestOptions.maxViolations);
      if (shouldAutoSubmitForViolation(count, limit)) {
        latestOptions.warningOpenRef.current = false;
        dispatch({ type: 'RESET' });
        void clearUnpinRecoveryState();
        latestOptions.isEndingExamRef.current = true;
        latestOptions.onForceSubmit();
        return result;
      }

      dispatch({
        type: 'VIOLATION_RECORDED',
        violationCount: count,
        maxViolations: limit,
      });
      return result;
    } finally {
      recordingRef.current = false;
    }
  }, [dispatch]);

  // Restore persisted recovery state on mount / session change so closing and
  // reopening the app returns the student to VIOLATION or APP_PIN, never EXAM.
  useEffect(() => {
    if (!options.enabled) return;
    const sessionKey = options.sessionId ?? '__default__';
    if (restoredForSessionRef.current === sessionKey) return;
    restoredForSessionRef.current = sessionKey;

    let active = true;
    void (async () => {
      const restored = await loadUnpinRecoveryState(options.sessionId ?? null);
      if (!active || !restored) return;
      if (restored.unpinEventId) {
        activeUnpinEventIdRef.current = restored.unpinEventId;
      }
      recoveryStateRef.current = restored;
      optionsRef.current.warningOpenRef.current = restored.phase !== 'EXAM';
      setRecoveryState(restored);
      if (restored.phase === 'VIOLATION' && !restored.violationRecorded) {
        await recordUnpinViolation('The examinee manually unpinned the app during the active examination.');
      }
    })();

    return () => {
      active = false;
    };
  }, [options.enabled, options.sessionId, recordUnpinViolation]);

  const checkWifiRecoveryReturn = useCallback(async () => {
    if (wifiRecoveryReturnCheckRef.current) return wifiRecoveryReturnCheckRef.current;
    const operation = consumeWifiRecoveryReturn().then(async (result) => {
      if (result.found) wifiRecoveryUnpinAuthorizedRef.current = true;
      if (result.exceededLimit) {
        // Wi-Fi disconnection / network switching must NEVER add an official violation.
        // Log anomaly for monitoring only.
        void optionsRef.current
          .recordViolation(
            'WIFI_DISCONNECT',
            `Monitoring log: student returned from Wi-Fi settings after ${WIFI_RECOVERY_RETURN_LIMIT_MS / 1000} seconds.`,
          )
          .catch(() => undefined);
      }
      return result;
    });
    wifiRecoveryReturnCheckRef.current = operation;
    try {
      return await operation;
    } finally {
      if (wifiRecoveryReturnCheckRef.current === operation) wifiRecoveryReturnCheckRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android') {
      options.warningOpenRef.current = false;
      currentPinnedRef.current = true;
      return;
    }

    if (!options.enabled) {
      options.warningOpenRef.current = false;
      pinStateRef.current = initialPinMonitorState();
      currentPinnedRef.current = false;
      return;
    }

    let disposed = false;
    let leftActiveState = false;
    // True once a SCREEN_OFF broadcast or display-off background occurred for the
    // current episode, so an OS auto-unpin upon phone unlock requires re-pinning
    // via the blocking shield without recording a false UNPINNED violation.
    let screenOffEpisode = false;
    let awaitingScreenOffRepin = false;
    let wakeRecheckPending = false;
    let wakeRecheckTimer: ReturnType<typeof setTimeout> | null = null;
    const clearWakeRecheck = () => {
      wakeRecheckPending = false;
      wakeRecheckPendingRef.current = false;
      if (wakeRecheckTimer) {
        clearTimeout(wakeRecheckTimer);
        wakeRecheckTimer = null;
      }
    };
    const screenOffListener = addScreenOffAttemptListener(() => {
      if (!disposed) {
        screenOffEpisode = true;
      }
    });
    let checkPinOnActive: ((afterBackgroundOrInactive: boolean, afterScreenOff: boolean) => void) | null = null;
    const appState = AppState.addEventListener('change', (state) => {
      logPinningState(currentPinnedRef.current, `app-state-${state}`);
      if (state === 'active') {
        const returningFromInactive = leftActiveState;
        const returningFromScreenOff = screenOffEpisode;
        leftActiveState = false;
        screenOffEpisode = false;
        scheduleClearExpectedBackground();
        void checkWifiRecoveryReturn();
        if (returningFromScreenOff && !optionsRef.current.isEndingExamRef.current) {
          const phase = recoveryStateRef.current.phase;
          void isPinned()
            .then((pinned) => {
              if (disposed) return;
              void optionsRef.current.recordViolation(
                'SCREEN_ON',
                `Non-violation screen_on event (isPinned=${pinned}, phase=${phase}).`,
              );
            })
            .catch(() => undefined);
        }
        checkPinOnActive?.(returningFromInactive, returningFromScreenOff);
        return;
      }

      leftActiveState = true;
      clearWakeRecheck();
      if (state === 'background') {
        if (
          isExpectedBackground() ||
          isExpectedUnpinActive() ||
          optionsRef.current.suppressUnpinViolations
        ) {
          return;
        }
        const phase = recoveryStateRef.current.phase;
        if (!optionsRef.current.isEndingExamRef.current) {
          void Promise.all([isPinned(), isScreenInteractive()])
            .then(([pinned, interactive]) => {
              if (disposed) return;
              // Display still on: this is an app switch, not a screen-off.
              if (interactive === true) {
                if (
                  awaitingScreenOffRepin &&
                  !pinned &&
                  phase === 'EXAM' &&
                  !optionsRef.current.suppressUnpinViolations
                ) {
                  awaitingScreenOffRepin = false;
                  void recordUnpinViolation(
                    'The examinee left the examination while unpinned after screen unlock.',
                  );
                }
                return;
              }
              if (screenOffEpisode) return;
              screenOffEpisode = true;
              void optionsRef.current.recordViolation(
                'SCREEN_OFF',
                `Non-violation screen_off event (isPinned=${pinned}, phase=${phase}).`,
              );
            })
            .catch(() => undefined);
        }
        if (phase === 'WARNING') {
          dispatch({ type: 'APP_BACKGROUNDED' });
          void recordUnpinViolation('The examinee manually unpinned the app during the active examination.');
        }
      }
    });
    void checkWifiRecoveryReturn();

    if (!options.pinConfirmed) {
      pinStateRef.current = initialPinMonitorState();
      currentPinnedRef.current = false;
      return () => {
        disposed = true;
        clearWakeRecheck();
        screenOffListener?.remove();
        appState.remove();
      };
    }

    pinStateRef.current = initialPinMonitorState(true);
    currentPinnedRef.current = true;
    const handlePinState = (event: { pinned: boolean; initial?: boolean; interactive?: boolean }) => {
      void (async () => {
        if (disposed) return;
        const wasCurrentlyPinned = currentPinnedRef.current;
        if (event.pinned) {
          clearWakeRecheck();
          awaitingScreenOffRepin = false;
        } else if (wakeRecheckPending) {
          return;
        }
        logPinningState(
          event.pinned,
          event.initial ? 'pin-monitor-initial-state' : 'pin-monitor-state',
          Boolean(event.initial),
        );
        if (event.pinned) {
          // Only clear expectedUnpin on an actual unpinned -> pinned transition.
          // Routine 1s pinned polls must never wipe an in-flight proctor_disconnect unpin.
          if (!wasCurrentlyPinned) {
            clearExpectedUnpin();
          }
          wifiRecoveryUnpinAuthorizedRef.current = false;
          if (recoveryStateRef.current.phase === 'EXAM' && !recordingRef.current) {
            activeUnpinEventIdRef.current = null;
          }
          currentPinnedRef.current = true;
          if (event.initial) {
            pinStateRef.current = initialPinMonitorState(optionsRef.current.pinConfirmed);
            return;
          }
        } else {
          currentPinnedRef.current = false;
          // Synchronously disarm pinStateRef before any early return or await when
          // the unpin is app-authorized (proctor disconnect / network recovery / expected background).
          if (
            optionsRef.current.suppressUnpinViolations ||
            isExpectedUnpinActive() ||
            isExpectedBackground()
          ) {
            if (isExpectedUnpinActive()) {
              consumeExpectedUnpin();
            }
            pinStateRef.current = { armed: pinStateRef.current.armed, wasPinned: false };
            return;
          }
        }

        let expectedReason: string | null = null;
        if (!event.pinned && event.initial) {
          const wifiRecovery = await checkWifiRecoveryReturn();
          if (wifiRecovery.found || wifiRecoveryUnpinAuthorizedRef.current) {
            expectedReason = 'wifi_recovery';
            wifiRecoveryUnpinAuthorizedRef.current = false;
          }
        }
        if (disposed) return;
        if (event.initial && !event.pinned && !optionsRef.current.pinConfirmed) {
          pinStateRef.current = initialPinMonitorState(false);
          return;
        }
        const currentOptions = optionsRef.current;
        if (recordingRef.current) {
          return;
        }
        // Pressing Power Off / turning the screen off puts AppState into background/inactive,
        // where some Android OEMs report lockTaskModeState=NONE until the screen turns back on.
        // Defer unpin evaluation until AppState returns to 'active' and re-check isPinned().
        // JS AppState can still read 'active' briefly after the power press (the
        // change event is async), so also defer while the display is not interactive.
        if (!event.pinned) {
          if (wakeRecheckPending || AppState.currentState !== 'active' || event.interactive === false) return;
          if ((await isScreenInteractive()) === false) return;
          if (disposed || recordingRef.current || wakeRecheckPending || AppState.currentState !== 'active') return;
          if (
            optionsRef.current.suppressUnpinViolations ||
            isExpectedUnpinActive() ||
            isExpectedBackground()
          ) {
            if (isExpectedUnpinActive()) {
              consumeExpectedUnpin();
            }
            pinStateRef.current = { armed: pinStateRef.current.armed, wasPinned: false };
            return;
          }
          if (
            shouldDeferUnpinViolationForScreenOff({
              returningFromScreenOff: screenOffEpisode,
              awaitingScreenOffRepin,
              isPinned: false,
            })
          ) {
            awaitingScreenOffRepin = true;
            pinStateRef.current = { armed: pinStateRef.current.armed, wasPinned: false };
            return;
          }
        }
        if (
          isExpectedBackground() ||
          shouldSuppressUnpin(Boolean(expectedReason), Date.now(), 0)
        ) {
          pinStateRef.current = event.pinned
            ? initialPinMonitorState(true)
            : { armed: pinStateRef.current.armed, wasPinned: false };
          return;
        }
        const lifecycleStatus = ExamLifecycle.peek().status;
        if (lifecycleStatus === 'ENDED' || lifecycleStatus !== 'ACTIVE') {
          pinStateRef.current = initialPinMonitorState(event.pinned);
          return;
        }
        const prevPinned = pinStateRef.current.wasPinned;
        const observed = observePinState(pinStateRef.current, {
          active: currentOptions.enabled && lifecycleStatus === 'ACTIVE',
          isEndingExam: currentOptions.isEndingExamRef.current,
          isPinned: event.pinned,
          warningOpen: recoveryStateRef.current.phase !== 'EXAM',
        });
        pinStateRef.current = observed.state;
        if (observed.unpinned || prevPinned !== event.pinned) {
          lastTransitionRef.current = {
            label: `${prevPinned ? 'pinned' : 'unpinned'}->${event.pinned ? 'pinned' : 'unpinned'}${observed.unpinned ? '(VIOL)' : ''}`,
            at: Date.now(),
          };
        }
        if (observed.unpinned && recoveryStateRef.current.phase === 'EXAM') {
          void recordUnpinViolation();
        }
      })();
    };
    checkPinOnActive = (afterBackgroundOrInactive: boolean, afterScreenOff: boolean) => {
      if (disposed || recordingRef.current || optionsRef.current.isEndingExamRef.current) return;
      if (!afterBackgroundOrInactive) {
        void isPinned().then((pinned) => {
          logPinningState(pinned, 'app-active-lock-task-check');
          if (!disposed) {
            clearWakeRecheck();
            handlePinState({ pinned });
          }
        });
        return;
      }

      // Set wakeRecheckPending SYNCHRONOUSLY before awaiting isPinned() so native
      // onActivityResumed / onWindowFocusGained events cannot race ahead and record
      // a false UNPINNED violation while Android is still restoring Lock Task state.
      clearWakeRecheck();
      wakeRecheckPending = true;
      wakeRecheckPendingRef.current = true;

      const runCheck = (attemptIndex: number) => {
        if (disposed || AppState.currentState !== 'active') {
          clearWakeRecheck();
          return;
        }
        void isPinned().then((pinned) => {
          logPinningState(
            pinned,
            attemptIndex === 0 ? 'app-active-lock-task-check' : `app-active-wake-recheck-${attemptIndex}`,
          );
          if (disposed || AppState.currentState !== 'active') {
            clearWakeRecheck();
            return;
          }
          if (pinned) {
            awaitingScreenOffRepin = false;
            clearWakeRecheck();
            handlePinState({ pinned: true });
            return;
          }
          const nextDelay = SCREEN_WAKE_RECHECK_DELAYS_MS[attemptIndex];
          if (nextDelay !== undefined) {
            wakeRecheckTimer = setTimeout(() => {
              wakeRecheckTimer = null;
              runCheck(attemptIndex + 1);
            }, nextDelay);
            return;
          }
          clearWakeRecheck();
          if (
            shouldDeferUnpinViolationForScreenOff({
              returningFromScreenOff: afterScreenOff,
              awaitingScreenOffRepin,
              isPinned: false,
            })
          ) {
            // The phone's OS auto-unpinned on power-button lock/unlock. Keep the
            // exam blocked behind the "App Pinning Required" shield until re-pinned
            // without penalizing the student with a false UNPINNED violation.
            awaitingScreenOffRepin = true;
            currentPinnedRef.current = false;
            pinStateRef.current = { armed: pinStateRef.current.armed, wasPinned: false };
            return;
          }
          handlePinState({ pinned: false });
        });
      };

      runCheck(0);
    };
    const listener = addPinStateListener(handlePinState);
    pollRunningRef.current = true;
    const stateCheckTimer = setInterval(() => {
      if (
        disposed ||
        wakeRecheckPending ||
        recordingRef.current ||
        optionsRef.current.isEndingExamRef.current ||
        AppState.currentState !== 'active'
      ) {
        return;
      }
      void isPinned().then((pinned) => {
        logPinningState(pinned, 'javascript-lock-task-poll');
        if (!disposed) handlePinState({ pinned });
      });
    }, PIN_STATE_FALLBACK_POLL_MS);
    return () => {
      disposed = true;
      pollRunningRef.current = false;
      clearWakeRecheck();
      clearInterval(stateCheckTimer);
      listener?.remove();
      screenOffListener?.remove();
      appState.remove();
    };
  }, [
    checkWifiRecoveryReturn,
    dispatch,
    options.enabled,
    options.pinConfirmed,
    options.warningOpenRef,
    recordUnpinViolation,
  ]);

  const attemptReconnect = useCallback(async () => {
    const reconnectTask = (async () => {
      const peerActive = await PeerExamClient.isActive();
      if (peerActive) {
        let reachable = await PeerExamClient.ping();
        if (!reachable) {
          await PeerExamClient.refreshHostOnLan();
          reachable = await PeerExamClient.ping();
        }
        if (!reachable) {
          const code = optionsRef.current.reconnectCode?.trim();
          if (code) {
            const rejoined = await LobbyRepository.reconnectWithCode(code);
            if (!rejoined.ok) {
              throw new Error(rejoined.message || 'Could not reconnect');
            }
          } else {
            throw new Error('Could not reconnect');
          }
        }
      }
      await LobbyRepository.sendHeartbeat();
    })();

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error('Could not reconnect'));
      }, UNPIN_RECONNECT_TIMEOUT_MS);
    });

    try {
      await Promise.race([reconnectTask, timeoutPromise]);
      dispatch({ type: 'RECONNECT_SUCCEEDED' });
    } catch {
      dispatch({ type: 'RECONNECT_FAILED', error: 'Could not reconnect' });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }, [dispatch]);

  const returnToExam = useCallback(async () => {
    if (actionInFlightRef.current || optionsRef.current.isEndingExamRef.current) return;
    const phase = recoveryStateRef.current.phase;
    if (phase !== 'WARNING' && phase !== 'VIOLATION') return;

    actionInFlightRef.current = true;
    setIsHandlingAction(true);
    try {
      let alreadyConnected = false;
      try {
        const peerActive = await PeerExamClient.isActive();
        alreadyConnected = peerActive ? await PeerExamClient.ping() : true;
      } catch {
        alreadyConnected = false;
      }

      dispatch({ type: 'TAP_RETURN' });
      if (alreadyConnected) {
        dispatch({ type: 'RECONNECT_SUCCEEDED' });
        return;
      }
      await attemptReconnect();
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) setIsHandlingAction(false);
    }
  }, [attemptReconnect, dispatch]);

  const retryReconnect = useCallback(async () => {
    if (actionInFlightRef.current || recoveryStateRef.current.phase !== 'RECONNECTING') return;
    actionInFlightRef.current = true;
    setIsHandlingAction(true);
    try {
      dispatch({ type: 'RECONNECT_RETRY' });
      await attemptReconnect();
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) setIsHandlingAction(false);
    }
  }, [attemptReconnect, dispatch]);

  const openWifiFromRecovery = useCallback(async () => {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setIsHandlingAction(true);
    try {
      markExpectedBackground('wifi_settings');
      await openWifiSettings();
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) setIsHandlingAction(false);
    }
  }, []);

  const agreeToAppPin = useCallback(async () => {
    if (actionInFlightRef.current || recoveryStateRef.current.phase !== 'APP_PIN') return;
    actionInFlightRef.current = true;
    setIsHandlingAction(true);
    try {
      markExpectedBackground('app_pin_prompt');
      await pin();
      if (optionsRef.current.isEndingExamRef.current) return;

      if (Platform.OS === 'android') {
        const deadline = Date.now() + PIN_CONFIRM_TIMEOUT_MS;
        let pinnedNow = await isPinned().catch(() => false);
        while (!pinnedNow && Date.now() < deadline) {
          if (currentPinnedRef.current) {
            pinnedNow = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 120));
          pinnedNow = currentPinnedRef.current || (await isPinned().catch(() => false));
        }
        if (!pinnedNow) {
          scheduleClearExpectedBackground();
          dispatch({
            type: 'PIN_FAILED',
            error: 'App pinning is required. Tap I Agree and confirm pinning to continue.',
          });
          return;
        }
      }

      clearExpectedUnpin();
      scheduleClearExpectedBackground(0);
      pinStateRef.current = initialPinMonitorState(true);
      // A confirmed re-pin starts a new unpin episode. Reset the shared
      // cross-detector cooldown so a second genuine unpin can count immediately.
      localLastViolationAtRef.current = 0;
      if (optionsRef.current.lastViolationRecordedAtRef) {
        optionsRef.current.lastViolationRecordedAtRef.current = 0;
      }
      activeUnpinEventIdRef.current = null;
      dispatch({ type: 'PIN_CONFIRMED' });
      await clearUnpinRecoveryState();
      optionsRef.current.onResumedToExam?.();
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) setIsHandlingAction(false);
    }
  }, [dispatch]);

  const getDebugSnapshot = useCallback(() => ({
    mounted: isMountedRef.current,
    enabled: optionsRef.current.enabled,
    pinConfirmed: optionsRef.current.pinConfirmed,
    armed: pinStateRef.current.armed,
    wasPinned: pinStateRef.current.wasPinned,
    phase: recoveryStateRef.current.phase,
    pollStatus: !pollRunningRef.current
      ? 'stopped'
      : wakeRecheckPendingRef.current
        ? 'wake-wait'
        : recordingRef.current
          ? 'recording'
          : AppState.currentState !== 'active'
            ? `paused(${AppState.currentState})`
            : 'running',
    expectedUnpin: isExpectedUnpinActive(),
    expectedBg: isExpectedBackground(),
    lifecycle: ExamLifecycle.peek().status,
    lastTransition: lastTransitionRef.current,
  }), []);

  const phase: UnpinRecoveryPhase = recoveryState.phase;

  return {
    phase,
    warningOpen: phase !== 'EXAM',
    violationMessage:
      phase === 'WARNING'
        ? 'You unpinned the app. Return to the exam.'
        : 'You left the examination.',
    warningCount: Math.max(recoveryState.violationCount, options.violationCount),
    warningMax: recoveryState.maxViolations || options.maxViolations,
    reconnectError: recoveryState.reconnectError,
    pinError: recoveryState.pinError,
    isRepinning: isHandlingAction,
    returnToExam,
    retryReconnect,
    openWifiFromRecovery,
    agreeToAppPin,
    getDebugSnapshot,
  };
}
