// The plugin-facing protocol package. The implementation is server-owned (server/src/ownsync.ts and
// server/src/leaveProof.ts) because an installed Update Ownsync workflow deploys a release by copying only
// the server/ directory (server/.github/workflows/update-ownsync.yml), and this re-export restores the
// 0.2.12-era direction: the protocol package points at server-owned code, never the other way round.
// The plugin (plugin/src/import and friends) and protocol/vectors.test.ts import through this shim.
export { leaveProof } from "../server/src/leaveProof.ts";
export * from "../server/src/ownsync.ts";
