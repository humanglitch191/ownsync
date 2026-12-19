// A socket offer declares decoder support. Only the creating owner's main socket
// can request the permanent vault setting. Auxiliary sockets need no hello reply.
export const CHECKPOINT_ACK = "ownsync.checkpoint-notes.v1";
export type CheckpointOffer = "create" | "sync" | "read";

export function checkpointOffer(url: URL): CheckpointOffer | undefined {
	if (url.searchParams.get("engine") !== "2") return;
	const offer = url.searchParams.get("checkpointNotes");
	if (offer === "sync" || offer === "create" || offer === "read") return offer;
}

export function checkpointQuery(offer: CheckpointOffer) {
	return "?engine=2&checkpointNotes=" + offer;
}
