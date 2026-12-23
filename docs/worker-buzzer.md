# Worker-native buzzer candidate

Target: existing Worker `jeopardy` at `https://jeopardy.ailab-452.workers.dev`.
This candidate is local only. No namespace, binding, migration, credential, billing setting, or deployment has been applied.

## Runtime

The existing host dock, contestant page, JSON protocol, score receipts, and synthesized sound are reused. `/api/buzzer/*` routes to one SQLite-backed `BuzzerRoom` Durable Object per six-character room code. The same room handles all arrivals; ordering is server receipt order, not physical press time. There is no Railway proxy or separate server.

Room state occupies one SQLite row. Successful mutations write it once; polling and retried buzz/score commands do not write. Active clues poll every 400 ms; waiting and completed rounds poll every 2 seconds. Room lifetime is a fixed eight hours from creation. A storage alarm clears the room, and End room deletes its storage immediately. Saved board scores and receipt IDs remain in the existing work-account store.

Clue reset preserves identities and score receipts. Previously judged contestants cannot incur another deduction when a clue is revisited, and revealing a response keeps that clue locked. Only clue positions and values are stored in the room, never clue text, reference files, or correct responses. Maximum 64 contestants, 4 KB command bodies, and bounded scoring history.

## Proposed resources and access

- One new namespace for class `BuzzerRoom`, bound as `BUZZER_ROOMS`.
- Creation migration `buzzer-room-v1` with `new_sqlite_classes: ["BuzzerRoom"]`.
- Existing Worker account, hostname, identity service, work-account service, and rate-limit binding remain in place.
- CUNY login is required to create a room. The host capability controls that room; contestants join without CUNY login. Each receives a random 256-bit capability. Only SHA-256 token hashes are stored in room data; tokens are absent from public snapshots, board exports, and join URLs.
- Existing same-origin rules apply. Creation and new joins use the existing 30-per-minute rate limit with separate keys by action and IP. A large group behind one IP may need to stagger joins.
- No new external secret, account, third-party dependency, network proxy, or security setting is required by this implementation. Existing credentials were not changed. Production write/migration permission has not been exercised.

## Local validation

`npm test` runs 64 tests, including six Worker-specific tests using the installed Miniflare/workerd runtime with real local SQLite Durable Objects and simulated service bindings. Tests cover concurrent two-player arrivals, retry deduplication, host/capability/origin checks, bounded requests and capacity, clue reset and stale requests, reconnect after object eviction, complete runtime restart, persistent exactly-once score receipts, read-only polling during a simulated identity-service outage, expiration boundaries, prior reveal/judgment preservation, and sound/mute deduplication using Worker event IDs.

`npm run check`, `npm run build`, and `wrangler deploy --dry-run` pass. The dry run validates and bundles only; it creates no resource and uploads nothing. Its complete Worker bundle is 33.39 KiB, 9.71 KiB gzip. There are no dependency-manifest changes.

Browser QA uses `http://127.0.0.1:3427` and three fresh IAB tabs with synthetic Alice and Bob. Start room → join two contestants → open clue → ring in → judge Alice incorrect and Bob correct → next clue reset → reconnect Alice → mute → score Alice → wait for Saved → reload host. Final scores stay $200 each, identities reconnect, the dock stays expanded, and sound remains off. Sound preview and controls execute without console warnings/errors. Automatic tests verify the sound gate; audible loudness was not measured. Screenshot: `outputs/worker-buzzer-local.png`.

The active classroom board, Firefox, the private editor checkout, and canceled Final Jeopardy feature are untouched. This candidate starts from Worker source `050b14f70a2becd56796e09c3a2e928aa0dc77fc`, reusing the buzzer UI from `8bd259240410fa268b9f06a9cacaf45ceae60c9f`. It leaves the Node server, existing timer, model prompts, and dependency manifests unchanged from the Worker baseline.

## Cost and remaining release checks

Polling consumes Worker requests/CPU, Durable Object requests/duration, and SQLite reads. Three browsers continuously on an active clue generate at most approximately 27,000 polls per hour before network delay; waiting/completed rounds reduce that to roughly 5,400. One room active for an hour accounts for about 461 GB-seconds using Cloudflare's 128 MB billing example. SQLite writes occur only on actual state changes and lifecycle cleanup.

Published Workers Paid allowances include 1 million DO requests and 400,000 GB-seconds monthly; overages are $0.15/million requests and $12.50/million GB-seconds. SQLite includes 25 billion rows read, 50 million written, and 5 GB-month; overages are $0.001/million reads, $1/million writes, and $0.20/GB-month. Worker request/CPU charges are additional. Current account plan, shared usage, rounding, and remaining allowances were not inspected, so this is a usage estimate rather than a promise of zero cost. No billing change was made.

Sources: [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [creation migrations](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/).

Production acceptance remains untested. Any later release would need explicit approval for this namespace/binding/migration and possible usage charges, deployment permission, a real CUNY host check, and two independent contestant browsers on the Worker URL. Set RELEASE to the verified candidate identifier, retain existing secrets/service bindings, and verify public `/api/buzzer/status` plus an isolated test room before declaring the feature live. No such action is authorized or attempted in this pass.
