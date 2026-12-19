import { checkpointQuery } from "../../../../server/src/checkpointCapability";
import { hex } from "../../../../protocol/ownsync";
import { decodeServer, encodeClient } from "../../../../server/src/wire";
import type { Stored } from "../../keys";

export const vaultUrl = (host: string, vaultId: Uint8Array) => `${host.replace(/\/$/, "").replace(/^http/, "ws")}/vault/${hex(vaultId)}`;

/** Every membership record and the sealed recovery key, without a token: what a recovering device starts from. */
export function fetchRecords(host: string, vaultId: Uint8Array, moveSignal?: AbortSignal): Promise<{ records: Stored[]; recovery: Uint8Array }> {
	return new Promise((resolve, reject) => {
		moveSignal?.throwIfAborted();
		const ws = new WebSocket(vaultUrl(host, vaultId) + checkpointQuery("read") + (moveSignal ? "&move=read" : ""));
		ws.binaryType = "arraybuffer";
		const records: Stored[] = [];
		const stop = () => {
			if (timeout !== undefined) window.clearTimeout(timeout);
			moveSignal?.removeEventListener("abort", abort);
			ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
			if (ws.readyState < WebSocket.CLOSING) ws.close();
		};
		const fail = (error: Error) => { reject(error); stop(); };
		const abort = () => fail(Error("Move stopped"));
		const timeout = moveSignal ? window.setTimeout(() => fail(Error("The Worker did not finish sending the device list. Try again.")), 30_000) : undefined;
		moveSignal?.addEventListener("abort", abort, { once: true });
		ws.onopen = () => ws.send(encodeClient({ t: "fetch", from: 0 }));
		ws.onmessage = (e: MessageEvent<unknown>) => {
			let f;
			try {
				if (!(e.data instanceof ArrayBuffer)) throw Error("Invalid membership response");
				f = decodeServer(new Uint8Array(e.data));
			}
			catch (error) { fail(error instanceof Error ? error : Error(String(error))); return; }
			if (f.t === "record") records.push(f);
			else if (f.t === "records") {
				resolve({ records, recovery: f.recovery });
				stop();
			} else fail(Error("Unexpected membership response"));
		};
		ws.onclose = () => fail(Error("the Worker closed the connection"));
		ws.onerror = () => fail(Error("could not reach the Worker"));
	});
}
