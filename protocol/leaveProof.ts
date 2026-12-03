/** An authentication proof usable only to report a single installation's leave. */
export async function leaveProof(tokenHash: Uint8Array, origin: string, vaultId: Uint8Array, device: Uint8Array): Promise<Uint8Array> {
	const prefix = new TextEncoder().encode(`ownsync/v1/leave\0${origin}\0`);
	const data = new Uint8Array(prefix.length + vaultId.length + device.length);
	data.set(prefix);
	data.set(vaultId, prefix.length);
	data.set(device, prefix.length + vaultId.length);
	const key = await crypto.subtle.importKey("raw", tokenHash, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}
