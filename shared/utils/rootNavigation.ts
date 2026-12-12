import type { NavigationState, PartialState } from '@react-navigation/native';

type RootNavigation = {
  resetRoot: (state: PartialState<NavigationState>) => void;
  getRootState?: () => NavigationState | undefined;
};

let rootNavigation: RootNavigation | null = null;

export function setRootNavigation(navigation: RootNavigation | null): void {
  rootNavigation = navigation;
}

export function resetRootToPublicLanding(
  navigationOverride?: RootNavigation | null,
): boolean {
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.info('[ROOT NAVIGATION TRACE] public-home-reset:start');
  }
  const target = navigationOverride ?? rootNavigation;
  if (!target) return false;
  const landingState: PartialState<NavigationState> = {
    index: 0,
    routes: [{ name: 'index', params: { stay: '1', from: 'logout' } }],
  };
  const rootRouteName = target.getRootState?.()?.routes?.[0]?.name;
  target.resetRoot(
    rootRouteName === '__root'
      ? { index: 0, routes: [{ name: '__root', state: landingState }] }
      : landingState,
  );
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.info('[ROOT NAVIGATION TRACE] public-home-reset:complete');
  }
  return true;
}
