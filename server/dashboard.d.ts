// JSON fields used by public/app.js, matching src/dashboard.ts without loading Worker types in the browser.
export interface Device {
	id: string;
	label: string;
	name: string;
	version: string;
	lastOnline: number;
	online: boolean;
	mobile: boolean;
	notesOnly: boolean;
	left: boolean;
	lost: boolean;
	behind: boolean;
	updateNeeded?: boolean;
}

export interface Vault {
	id: string;
	label: string;
	name: string;
	bytes: number;
	lastActivity: number | null;
	unidentifiedUpdateAt: number | null;
	conflicts: number;
	devices: Device[];
	settings: { snapshots: boolean | null; historyBackup: boolean | null };
	snapshots: { at: number; size: number }[];
	historyCopies: { copies: number; bytes: number };
	migration?: "legacy" | "complete" | "failedToday";
	migrationNeedsWrites?: number;
	move?: {
		phase: "stage" | "frozen" | "waiting" | "cancelled";
		generation: number;
		waiting: string[];
		reclaimAt?: number;
	};
}

type Channel = "stable" | "immediate" | "conservative";
export interface Overview {
	version: string;
	repo: string | null;
	update: string | null;
	updateLinked: boolean;
	updateChannel: Channel;
	updateStatus?: { channel: Channel; reportedAt: number } & (
		| { phase: "waiting"; target: string; eligibleAt: number }
		| { phase: "manual" | "deploying"; target: string }
		| { phase: "current" | "failed"; target?: string }
	);
	vaults: Vault[];
	lastSync: number | null;
	passkeys: { id: string; created: number; current: boolean }[];
	limits: { storageBytes: number; requestsPerDay: number; rowsWrittenPerDay: number };
	usage: {
		bytes: number;
		requestsToday: number;
		rowsWrittenToday: number;
		history: { day: number; requests: number; rows: number }[];
	};
}

export type Bucket = { at: number; old: number; deleted: number };

// WebAuthn options on the wire have base64url strings in place of binary IDs and challenges.
type Descriptor = Omit<PublicKeyCredentialDescriptor, "id"> & { id: string };
type Registration = Omit<PublicKeyCredentialCreationOptions, "challenge" | "user" | "excludeCredentials"> & {
	challenge: string;
	user: PublicKeyCredentialUserEntityJSON;
	excludeCredentials?: Descriptor[];
};
type Authentication = Omit<PublicKeyCredentialRequestOptions, "challenge" | "allowCredentials"> & {
	challenge: string;
	allowCredentials?: Descriptor[];
};

// The browser serializes just these fields, including for cross-realm credentials.
export type Passkey = Credential & Pick<PublicKeyCredential, "rawId" | "getClientExtensionResults"> & {
	authenticatorAttachment?: string | null;
	response:
		| (Pick<AuthenticatorAttestationResponse, "clientDataJSON" | "attestationObject"> & { getTransports?: (() => string[]) | null })
		| (Pick<AuthenticatorAssertionResponse, "clientDataJSON" | "authenticatorData" | "signature"> & { userHandle?: ArrayBuffer | null });
};

type VaultPath = `/api/vaults/${string}`;
export type LabelPath = `${VaultPath}/label` | `${VaultPath}/devices/${string}/label`;
type Ok = { ok: true };
export type Replies = {
	"/api/overview": Overview;
	"/api/vault-code": { code: string; link: string };
	"/api/update-channel": { channel: Channel };
	"/api/update-link": { link: string } | (Ok & { link?: never });
	"/api/enrol/options": Registration;
	"/api/passkeys/add/options": Registration;
	"/api/login/options": Authentication;
	"/api/passkeys/remove/options": Authentication;
	"/api/enrol/verify": Ok;
	"/api/login/verify": Ok;
	"/api/passkeys/add": Ok;
	"/api/passkeys/remove": Ok;
	"/api/logout": Ok;
	[path: `${VaultPath}/delete/options`]: Authentication;
	[path: `${VaultPath}/delete`]: { deleted: true };
	[path: LabelPath | `${VaultPath}/settings` | `${VaultPath}/${"history" | "snapshots"}/clear`]: Ok;
	[path: `${VaultPath}/cleanup/sizes`]: Bucket[];
	[path: `${VaultPath}/cleanup`]: { removed: number; more: boolean };
	[path: `${VaultPath}/move`]: { waiting?: { id: string; grant: string }[]; more?: boolean; reclaimAt?: number };
};
