export const DEFAULT_PASSING_PERCENTAGE = 50;

type GradingSettingsSource = {
  grading_settings?: Array<{ passing_percentage?: number | string | null }> | null;
} | null | undefined;

export function getPassingPercentage(source: GradingSettingsSource): number {
  const configured = Number(source?.grading_settings?.[0]?.passing_percentage);
  return Number.isFinite(configured) && configured > 0 && configured <= 100
    ? configured
    : DEFAULT_PASSING_PERCENTAGE;
}
