import React, { Component, ErrorInfo, ReactNode } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import { colors } from '@/shared/theme';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  fallbackMessage?: string;
  fallbackActionLabel?: string;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  onReset?: () => void;
  showErrorDetails?: boolean;
}

interface State {
  hasError: boolean;
  error?: Error | null;
  componentStack?: string | null;
  showDetails?: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    componentStack: null,
    showDetails: false,
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[ErrorBoundary] Caught render error:', {
      errorName: error?.name || 'Error',
      errorMessage: error?.message,
      stack: error?.stack,
      componentStack: errorInfo?.componentStack,
    });
    this.setState({ componentStack: errorInfo?.componentStack ?? null });
    this.props.onError?.(error, errorInfo);
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null, componentStack: null, showDetails: false });
    this.props.onReset?.();
  };

  private handleGoHome = async () => {
    try {
      const { useProctorStore } = await import('@/features/proctors/stores/proctorStore');
      if (useProctorStore.getState().profile) {
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.info('[ERROR BOUNDARY] starting safe proctor teardown before home reset');
        }
        const { AuthRepository } = await import('@/features/authentication/repositories/AuthRepository');
        await AuthRepository.logout().catch((error) => {
          if (typeof __DEV__ !== 'undefined' && __DEV__) {
            console.warn('[ERROR BOUNDARY] proctor teardown reported a cleanup failure', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          }
        });
      }

      const { resetRootToPublicLanding } = await import('@/shared/utils/rootNavigation');
      if (resetRootToPublicLanding()) return;

      const { router } = await import('expo-router');
      router.dismissAll();
      router.replace('/');
    } catch {
      try {
        const { router } = await import('expo-router');
        router.dismissAll();
        router.replace('/');
      } catch {
        // Keep the visible fallback if navigation cannot be recovered.
      }
    }
  };

  public render() {
    if (this.state.hasError) {
      return (
        <View style={styles.container}>
          <Text style={styles.title}>
            {this.props.fallbackTitle ?? 'Unable to display this screen'}
          </Text>
          <Text style={styles.message}>
            {this.state.error?.message || this.props.fallbackMessage ||
              'The app encountered an unexpected error. Try again or return to the previous screen.'}
          </Text>

          {this.props.showErrorDetails && (
            <>
              <TouchableOpacity
                style={styles.detailsToggle}
                onPress={() => this.setState((state) => ({ showDetails: !state.showDetails }))}
                accessibilityRole="button"
              >
                <Text style={styles.detailsToggleText}>{this.state.showDetails ? 'Hide Details' : 'Details'}</Text>
              </TouchableOpacity>
              {this.state.showDetails && (
                <ScrollView style={styles.details}>
                  <Text selectable style={styles.detailsText}>{`Step: React render\nError: ${this.state.error?.message ?? 'Unknown error'}\n\nStack:\n${this.state.error?.stack ?? 'Unavailable'}\n\nComponent stack:\n${this.state.componentStack ?? 'Unavailable'}`}</Text>
                </ScrollView>
              )}
            </>
          )}

          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.secondaryButton} onPress={this.handleGoHome}>
              <Text style={styles.secondaryButtonText}>Back to Home</Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.button} onPress={this.handleReset}>
              <Text style={styles.buttonText}>{this.props.fallbackActionLabel ?? 'Try again'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      );
    }

    return this.props.children;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.ink,
    marginBottom: 8,
    textAlign: 'center',
  },
  message: {
    fontSize: 14,
    color: colors.inkSecondary,
    marginBottom: 20,
    textAlign: 'center',
    lineHeight: 20,
  },
  buttonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  button: {
    backgroundColor: colors.primary,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 8,
  },
  buttonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 14,
  },
  secondaryButton: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderRadius: 8,
  },
  secondaryButtonText: {
    color: colors.ink,
    fontWeight: '600',
    fontSize: 14,
  },
  detailsToggle: { paddingVertical: 8, marginBottom: 8 },
  detailsToggleText: { color: colors.primary, fontWeight: '700' },
  details: { width: '100%', maxHeight: 220, marginBottom: 12, padding: 10, backgroundColor: colors.surface, borderRadius: 8 },
  detailsText: { color: colors.inkSecondary, fontSize: 11, lineHeight: 16 },
});

export default ErrorBoundary;
