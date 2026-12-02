# Stress test and verification results

**Correctness, 0.2.7.** The final engine passed 359 plugin tests, 126 Worker tests and 16 protocol tests. Both TypeScript checks passed. The release build has a 40 MiB opening allowance, enough to open an attachment up to the default 20 MB Largest attachment, and it refused to build without one.

## Real vaults in real Obsidian

I walked through the release build in real Obsidian on two devices against a local Worker:

- Setup, pairing and Leave.
- Moving an existing vault from 0.2.6, including interruptions, a lost completion reply, bringing back an offline device and opening an old note link.
- 16 everyday cases: an empty note, accents and emoji, renaming and deleting a folder, Windows line endings, both devices typing in the same note, a note deleted on one device and edited on the other, the same name made on both offline, a canvas edited on both, and a rename that only changes capitals.
- Notes edited with Obsidian closed, and files written by another program, then Status after reopening.
- Clashes, checking that both texts could be opened.
- A separate offline run launching the installed package without a Worker or development modules in the vault.

## Two-device model run

A two-device model exercised 20,000 schedules with faults and process stops. In four schedules a word survived only in a kept version. This result is for the model and the scenarios it exercises. The [known limits](DESIGN.md#known-limits) cover cases accepted for this release.

## Not measured yet

- Speed. 0.2.6's timings were for the old engine; 0.2.7 hasn't been timed.
- A 10,000-note vault in real Obsidian for 0.2.7.
- Phones, and a deployed Cloudflare Worker over the internet.
