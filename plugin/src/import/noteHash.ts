import { digest } from "lib0/hash/sha256";
import { hex } from "../../../protocol/ownsync";
export const noteHash = (text: string) => hex(digest(new TextEncoder().encode(text)));
