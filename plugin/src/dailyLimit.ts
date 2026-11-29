export class MigrationDailyLimit extends Error {}
export class MigrationUsageUnavailable extends Error {}

export const MAX_BACKOFF_MS = 30_000;

/** A clock slightly ahead of the Worker may fire before its UTC reset. Recheck that attempt after the connection backoff. */
export function retryDailyLimit(afterReset: boolean, resume: () => void) {
	if (afterReset) return setTimeout(resume, MAX_BACKOFF_MS);
	const now = new Date(), reset = new Date(now);
	reset.setUTCHours(24, 0, 0, 0);
	return setTimeout(resume, reset.getTime() - now.getTime());
}
