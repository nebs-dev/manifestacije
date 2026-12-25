/**
 * When a source is looked at again. A page that keeps offering nothing
 * upcoming is not worth a daily visit: after three such checks the wait
 * doubles with each further one, up to a week. One event brings the source
 * back to its own interval.
 */
const PATIENCE = 3;
const LONGEST_WAIT_MS = 7 * 86_400_000;

export function nextCheckAfter(now: Date, intervalMinutes: number, emptyChecks: number): Date {
  const interval = intervalMinutes * 60_000;
  const stretched = emptyChecks < PATIENCE ? interval : Math.max(interval, Math.min(interval * 2 ** (emptyChecks - PATIENCE + 1), LONGEST_WAIT_MS));
  return new Date(now.getTime() + stretched);
}
