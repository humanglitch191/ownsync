export const NAMES_INTERVAL = 60 * 60 * 1000;
const REPORT_TIMEOUT = 3 * NAMES_INTERVAL;

export function releaseVersion(value: unknown): string | undefined {
	return typeof value === "string" && /^\d{1,16}\.\d{1,16}\.\d{1,16}$/.test(value) ? value : undefined;
}

export function newerRelease(version?: string, running?: string): boolean {
	return !!version && !!running && version.localeCompare(running, "en", { numeric: true }) > 0;
}

export function releaseNotes(version: string): string | undefined {
	const release = releaseVersion(version);
	return release && `https://github.com/humanglitch191/ownsync/releases/tag/${release}`;
}

type Channel = "stable" | "immediate" | "conservative";
type Phase = "current" | "waiting" | "manual" | "deploying" | "failed";

interface UpdateReport {
	channel: Channel;
	phase: Phase;
	target?: string;
	eligibleAt?: number;
	reportedAt: number;
}

function timestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

export function parseUpdateReport(value: unknown): UpdateReport | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const { channel, phase, reportedAt, eligibleAt, target: rawTarget } = value as Partial<Record<keyof UpdateReport, unknown>>;
	if (channel !== "stable" && channel !== "immediate" && channel !== "conservative") return;
	if (phase !== "current" && phase !== "waiting" && phase !== "manual" && phase !== "deploying" && phase !== "failed") return;
	if (!timestamp(reportedAt)) return;
	const target = releaseVersion(rawTarget);
	if (rawTarget !== undefined && !target) return;
	if (phase !== "current" && phase !== "failed" && !target) return;
	const time = timestamp(eligibleAt) ? eligibleAt : undefined;
	if (phase === "waiting" ? time === undefined : eligibleAt !== undefined) return;
	return { channel, phase, target, reportedAt, eligibleAt: time };
}

export interface UpdateView {
	kind: "plugin" | "worker";
	title: string;
	detail: string;
	action?: string;
	version?: string;
	notice?: "release" | "required" | "manual" | "failed";
}

const channels: Record<Channel, string> = { stable: "Stable", immediate: "Immediate", conservative: "Conservative" };

export function pluginUpdate(latest: string | undefined, installed: string | undefined, required: boolean): UpdateView | undefined {
	const version = newerRelease(latest, releaseVersion(installed)) ? latest : undefined;
	if (required) return {
		kind: "plugin", title: "Update needed", detail: "Update Ownsync on this device to resume syncing.",
		action: "Update plugin", version, notice: "required",
	};
	if (version) return {
		kind: "plugin", title: `Ownsync plugin ${version} is available`, detail: "Update this device in Obsidian.",
		action: "Update plugin", version, notice: "release",
	};
}

export function reportStale(report: UpdateReport | undefined, now = Date.now()): boolean {
	return !!report && now - report.reportedAt > REPORT_TIMEOUT;
}

export function workerUpdate(
	running: string | undefined, latest: string | undefined, report: UpdateReport | undefined,
	updated: boolean, now = Date.now(),
): UpdateView | undefined {
	const available = newerRelease(latest, running) ? latest : undefined;
	const base = { kind: "worker" } as const;
	const version = report?.target ?? available;
	if (report) {
		const channel = channels[report.channel];
		if (reportStale(report, now)) return {
			...base, title: version ? `Worker ${version} update status is stale` : "Worker update status is stale",
			detail: `${channel} channel. The last workflow report is over three hours old.`, version, action: "Open dashboard",
		};
	}
	if (report && !(report.target && running && !newerRelease(report.target, running))) {
		const channel = channels[report.channel];
		switch (report.phase) {
			case "waiting": return {
				...base, title: `Worker ${version} is waiting`,
				detail: `${channel} channel. Eligible from ${new Date(report.eligibleAt!).toLocaleString()}.`, version, action: "Update sooner",
				notice: "release",
			};
			case "current":
			case "deploying":
				if (report.target) return {
					...base, title: "Waiting for Cloudflare deployment",
					detail: `${channel} channel. Waiting to observe Worker ${report.target} running.`, version, action: "Open dashboard",
				};
				break;
			case "manual": return {
				...base, title: `Worker ${version} needs a manual update`,
				detail: `${channel} channel. Open the dashboard for update instructions.`, version, action: "Open dashboard",
				notice: "manual",
			};
			case "failed": return {
				...base, title: version ? `Worker ${version} update check failed` : "Worker update check failed",
				detail: `${channel} channel. The workflow reported a failure.`, version, action: "Open dashboard",
				notice: "failed",
			};
		}
	}
	if (available) return {
		...base, title: `Worker ${available} is available`,
		detail: "Open the dashboard for update options.", version: available, action: "Open dashboard", notice: "release",
	};
	if (updated && running) return {
		...base, title: `Worker updated to ${running}`,
		detail: "This device observed the new running version.", version: running,
	};
	if (report?.phase === "current") return {
		...base, title: "Worker update check",
		detail: `${channels[report.channel]} channel. The workflow reported no pending repository update.`,
		action: "Open dashboard",
	};
}
