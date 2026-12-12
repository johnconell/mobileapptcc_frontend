import type { NavigationState, PartialState } from '@react-navigation/native';

export type RootResetState = PartialState<NavigationState>;

export function shouldReturnToStudentLobbyAfterSubmit(submission: {
  status: string;
  destination: string;
  finalReason: string;
} | null): boolean {
  return Boolean(
    submission?.status === 'confirmed' &&
    submission.destination === 'proctor_peer' &&
    submission.finalReason !== 'policy_violation',
  );
}

export function createStudentLobbyRootState(): RootResetState {
  return {
    index: 0,
    routes: [
      {
        name: '(student)',
        state: {
          index: 0,
          routes: [{ name: 'lobby' }],
        },
      },
    ],
  };
}

export function createLandingRootState(): RootResetState {
  return {
    index: 0,
    routes: [{ name: 'index' }],
  };
}

export function createPostSubmitRootState(submission: {
  status: string;
  destination: string;
  finalReason: string;
} | null): RootResetState | null {
  if (submission?.status !== 'confirmed') return null;
  return shouldReturnToStudentLobbyAfterSubmit(submission)
    ? createStudentLobbyRootState()
    : createLandingRootState();
}

export function resetRootToStudentLobby(
  rootNavigation: { resetRoot: (state: RootResetState) => void } | null,
): boolean {
  if (!rootNavigation) return false;
  rootNavigation.resetRoot(createStudentLobbyRootState());
  return true;
}

export function resetRootToLanding(
  rootNavigation: { resetRoot: (state: RootResetState) => void } | null,
): boolean {
  if (!rootNavigation) return false;
  rootNavigation.resetRoot(createLandingRootState());
  return true;
}
