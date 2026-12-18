/** Free Vercel Schedules on Hobby: at most every 15 minutes, always with 15 minutes of jitter. */
export const FLEET_TICK_MS = 15 * 60 * 1000;
export const FLEET_JITTER_MS = 15 * 60 * 1000;
export const FLEET_LEASE_MS = 90_000;
export const FLEET_TASKS_PER_TICK = 1;
export const FLEET_ACTIVE_WORKFLOW_CAP = 3;
export const FLEET_QUOTA_PAUSE_MS = 60 * 60 * 1000;
export const FLEET_SCHEDULE_EXPRESSION = "*/15 * * * *";

export function nextScheduleWindow(now: number): { earliest: number; latest: number } {
  const earliest = Math.floor(now / FLEET_TICK_MS) * FLEET_TICK_MS + FLEET_TICK_MS;
  return { earliest, latest: earliest + FLEET_JITTER_MS };
}
