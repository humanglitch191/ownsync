import { hex, sha256 } from "../../../protocol/ownsync";
export const noteHash = async (text: string) => hex(await sha256(new TextEncoder().encode(text)));
