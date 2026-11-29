export class MigrationDailyLimit extends Error {}

export function atDailyReset(resume: () => void) {
	const now = new Date(), reset = new Date(now);
	reset.setUTCHours(24, 0, 0, 0);
	return setTimeout(resume, reset.getTime() - now.getTime());
}
