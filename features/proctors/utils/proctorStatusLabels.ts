import { isLocallyValidProctorSession } from '@/features/authentication/services/proctorSessionBootstrap';
import type { ProctorProfile } from '@/shared/types';

export function hasValidCloudToken(profile: ProctorProfile | null | undefined): boolean {
  if (!isLocallyValidProctorSession(profile) || !profile?.token) return false;
  if (profile.offlineSession) return false;
  if (profile.token.startsWith('offline-local-')) return false;
  return true;
}

export function getProctorDashboardSubtitle(
  profile: ProctorProfile | null | undefined,
  internetAvailable: boolean | null,
): string {
  if (internetAvailable === false) {
    return 'Proctor Command Center · Offline Mode';
  }
  if (internetAvailable === true) {
    return hasValidCloudToken(profile)
      ? 'Proctor Command Center · Online'
      : 'Proctor Command Center · Sign In Required';
  }
  return 'Proctor Command Center';
}

export type ExamPackBannerState = {
  status: 'latest' | 'offline' | 'sign_in_required' | 'update_needed';
  pillLabel: string;
  actionLabel: string;
  requiresSignIn: boolean;
};

export function getExamPackBannerState(input: {
  downloadedToday: boolean;
  updateRequired: boolean;
  hasPack: boolean;
  internetAvailable: boolean | null;
  profile: ProctorProfile | null | undefined;
}): ExamPackBannerState {
  const validToken = hasValidCloudToken(input.profile);
  if (input.internetAvailable === true && !validToken) {
    return {
      status: 'sign_in_required',
      pillLabel: 'Sign In Needed',
      actionLabel: 'Sign in to update',
      requiresSignIn: true,
    };
  }

  if (input.internetAvailable === false && input.hasPack) {
    return {
      status: 'offline',
      pillLabel: 'Offline Pack',
      actionLabel: 'Update Examination Pack',
      requiresSignIn: false,
    };
  }

  if (input.downloadedToday && !input.updateRequired) {
    return {
      status: 'latest',
      pillLabel: 'Latest',
      actionLabel: 'Update Examination Pack',
      requiresSignIn: false,
    };
  }

  if (!validToken) {
    return {
      status: 'sign_in_required',
      pillLabel: 'Sign In Needed',
      actionLabel: 'Sign in to update',
      requiresSignIn: true,
    };
  }

  return {
    status: 'update_needed',
    pillLabel: 'Update Needed',
    actionLabel: 'Update Examination Pack',
    requiresSignIn: false,
  };
}
