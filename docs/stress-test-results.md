# Verification for 0.2.7

The final engine passed 359 plugin tests and 126 Worker tests. Both TypeScript checks passed. The release build was checked with an opening allowance and refused to build with it unset.

## Packaged Obsidian runs

I exercised setup, pairing and closed-file edits in installed Obsidian with a local Worker. Edits made through Obsidian, typing and external writes reached both devices after closing and reopening the vault. Where edits clashed, both texts could be opened.

I also moved a released vault and brought back an offline device. The move resumed after interruptions, including a lost completion reply. The returning device's offline changes arrived, the old note link still opened the note, and both devices continued syncing. A separate offline run launched the installed package without a Worker or development modules in the vault.

## Model run

A two-device model exercised 20,000 schedules with faults and process stops. In four schedules a word survived only in a kept version. This result is for the model and the scenarios it exercises. The [known limits](DESIGN.md#known-limits) cover cases accepted for this release.
