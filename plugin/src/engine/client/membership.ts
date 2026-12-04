import { hex } from "../../../../protocol/ownsync";
import { decodeServer, encodeClient } from "../../../../server/src/wire";
import type { Stored } from "../../keys";

export const vaultUrl = (host: string, vaultId: Uint8Array) => `${host.replace(/\/$/, "").replace(/^http/, "ws")}/vault/${hex(vaultId)}`;

/** Every membership record and the sealed recovery key, without a token: what a recovering device starts from. */
export function fetchRecords(host: string, vaultId: Uint8Array): Promise<{ records: Stored[]; recovery: Uint8Array }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(vaultUrl(host, vaultId) + "?engine=2");
		ws.binaryType = "arraybuffer";
		const records: Stored[] = [];
		ws.onopen = () => ws.send(encodeClient({ t: "fetch", from: 0 }));
		ws.onmessage = (e: MessageEvent<unknown>) => {
			let f;
			try {
				if (!(e.data instanceof ArrayBuffer)) throw Error("Invalid membership response");
				f = decodeServer(new Uint8Array(e.data));
			}
			catch (error) { reject(error instanceof Error ? error : Error(String(error))); ws.close(); return; }
			if (f.t === "record") records.push(f);
			else if (f.t === "records") {
				resolve({ records, recovery: f.recovery });
				ws.close();
			} else { reject(new Error("Unexpected membership response")); ws.close(); }
		};
		ws.onclose = () => reject(new Error("the Worker closed the connection"));
		ws.onerror = () => reject(new Error("could not reach the Worker"));
	});
}
