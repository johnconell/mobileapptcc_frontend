type StartTransition = {
  sessionId: string;
  practiceStartAt: string | null;
  lobbyNavigationStarted: boolean;
  waitingForLobbyFocus: boolean;
  examNavigationStarted: boolean;
};

let activeTransition: StartTransition | null = null;

function transitionFor(sessionId: string): StartTransition {
  if (!activeTransition || activeTransition.sessionId !== sessionId) {
    activeTransition = {
      sessionId,
      practiceStartAt: null,
      lobbyNavigationStarted: false,
      waitingForLobbyFocus: false,
      examNavigationStarted: false,
    };
  }
  return activeTransition;
}

export function claimPracticeLobbyNavigation(
  sessionId: string,
  startAt?: string | null,
): boolean {
  if (!sessionId) return false;
  const transition = transitionFor(sessionId);
  const normalizedStartAt = startAt ?? null;
  if (transition.examNavigationStarted) return false;
  if (transition.lobbyNavigationStarted && transition.practiceStartAt === normalizedStartAt) {
    return false;
  }
  transition.lobbyNavigationStarted = true;
  transition.practiceStartAt = normalizedStartAt;
  transition.waitingForLobbyFocus = true;
  return true;
}

export function releasePracticeLobbyNavigation(
  sessionId: string,
  startAt?: string | null,
): void {
  if (activeTransition?.sessionId !== sessionId) return;
  if (startAt !== undefined && activeTransition.practiceStartAt !== (startAt ?? null)) {
    return;
  }
  activeTransition.lobbyNavigationStarted = false;
  activeTransition.waitingForLobbyFocus = false;
  activeTransition.practiceStartAt = null;
}

export function getPracticeTransitionSnapshot(sessionId: string): StartTransition | null {
  if (!activeTransition || activeTransition.sessionId !== sessionId) return null;
  return { ...activeTransition };
}

export function completePracticeLobbyNavigation(sessionId: string): void {
  if (
    activeTransition?.sessionId === sessionId &&
    activeTransition.waitingForLobbyFocus
  ) {
    activeTransition.waitingForLobbyFocus = false;
  }
}

export function isWaitingForPracticeLobbyFocus(sessionId: string): boolean {
  return Boolean(
    activeTransition?.sessionId === sessionId &&
    activeTransition.waitingForLobbyFocus,
  );
}

export function claimExamNavigation(
  sessionId: string,
  alreadySubmitted: boolean,
): boolean {
  if (!sessionId || alreadySubmitted) return false;
  const transition = transitionFor(sessionId);
  if (transition.waitingForLobbyFocus || transition.examNavigationStarted) return false;
  transition.examNavigationStarted = true;
  return true;
}

export function releaseExamNavigation(sessionId: string): void {
  if (activeTransition?.sessionId === sessionId) {
    activeTransition.examNavigationStarted = false;
  }
}

export function resetStudentStartTransition(): void {
  activeTransition = null;
}

export function attemptPracticeLobbyExit(input: {
  sessionId: string | null;
  startAt: string | null;
  clockOffsetReady: boolean;
  practiceRoute: boolean;
  resetPractice: () => void;
  resetRootToLobby?: () => boolean;
  replaceWithLobby?: () => void;
}): {
  attempted: boolean;
  claimed: boolean;
  rootResetOk: boolean;
  fallbackUsed: boolean;
  claimState: StartTransition | null;
} {
  // Never bounce back to the lobby while the start countdown is running;
  // StudentExamStartCountdown owns the direct transition to /(student)/exam.
  return {
    attempted: false,
    claimed: false,
    rootResetOk: false,
    fallbackUsed: false,
    claimState: input.sessionId ? getPracticeTransitionSnapshot(input.sessionId) : null,
  };
}

export function verifyPracticeLobbyExitOrFallback(input: {
  sessionId: string | null;
  startAt: string | null;
  isStillOnPractice: boolean;
  replaceWithLobby: () => void;
}): boolean {
  if (!input.isStillOnPractice) return false;
  if (input.sessionId) {
    releasePracticeLobbyNavigation(input.sessionId, input.startAt);
  }
  input.replaceWithLobby();
  return true;
}

export function runPracticeCountdownEndSafetyNet(input: {
  sessionId: string | null;
  startAt: string | null;
  isStillOnPractice: boolean;
  resetPractice: () => void;
  replaceWithExam?: () => void;
  resetRootToLobby?: () => boolean;
  replaceWithLobby?: () => void;
}): boolean {
  if (!input.isStillOnPractice) return false;
  if (input.sessionId) {
    releasePracticeLobbyNavigation(input.sessionId, input.startAt);
  }
  input.resetPractice();
  if (input.replaceWithExam) {
    input.replaceWithExam();
    return true;
  }
  if (input.resetRootToLobby && !input.resetRootToLobby()) {
    input.replaceWithLobby?.();
  }
  return true;
}
