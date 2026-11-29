export interface TutorialStep {
  target: string;
  title: string;
  body: string;
  action: boolean;
  source?: 'screen' | 'modal';
  final?: boolean;
  advanceOnRouteChange?: boolean;
}
