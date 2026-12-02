# Cost and limits

Your Cloudflare account pays for Worker requests, storage and database activity according to its plan. Use **Your Worker** on the dashboard to see reported usage. Other vaults on the same Worker share the budget. The measurements below count SQL activity in local workerd.

## SQL measured during sync

| Operation | Rows read | Rows written |
| --- | ---: | ---: |
| One authenticated engine put | 5 | 5 |
| Cold wake of an ordinary engine vault, before serving the request | 55 | 0 |

Keeping new copies, adding chunks, snapshots and usage updates can add work. Usage counters in the dashboard are approximate.

## Moving a large vault

Ownsync holds back 25,000 daily writes from move staging so ordinary activity has room. Other vaults and activity on this Worker reduce the allowance available to the move. When the move pauses, resume after midnight UTC.

A local move of 30,000 inline notes used 150,210 row writes through publication. At the free-plan budget used by the mover, with its reserve and no competing work, that amount spans at least three days. Use this measurement as a planning example. Attachments, edits during the move and other vaults can change it. Later cleanup uses a separate share of the write budget.

## Limits on a device

An attachment limit is set per device in **Settings → Ownsync**. A device can also leave attachments off. Large encrypted payloads need room to open in memory as well as room on disk. Changing the attachment preference cannot increase a device's opening allowance. Read [Status](setup.md#read-status) for the size and disk-space messages and [known limits](DESIGN.md#known-limits) for large vaults on phones.
