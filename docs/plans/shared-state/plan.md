# Shared state in reliks: dispatch-ready specification

This was a read-only pass at `637a4a46`; nothing in the repo changed. I ran one throwaway browser probe, described in 3.6. `srv/` is `packages/relic-server/src/`, `vw/` is `packages/relic-viewer/src/`, `fmt/` is `packages/relic-format/src/`, `mcp/` is `packages/relic-mcp/src/`.

## 1. Goal

- A signed-in reader ticks a box in a markdown relik, fills a named field in an HTML relik, or uses a JSX control built on `useRelikState`. Another person opening the same link sees that value without reloading.
- After a republish, the value is still there wherever the item, field or key still exists.
- The publishing agent runs `relic_read_state` and gets each value, who saved it and when.
- The service stores only ciphertext.
- A page cannot save anything under a reader's name on load, by itself, or before that reader has agreed.

## 2. Corrections to the brief

1. **Comments have no live update to reuse.** The thread loads once and rechecks on visibility and sign-in (`vw/main.ts:10116`, `:10646`). The live presence relay covers signed-in markdown and code readers only (`vw/presence.ts`, `eligible()`). State needs its own light polling.
2. **Private reliks have a different key per version.** Comments are never re-encrypted (`mcp/comments.ts`, `commentKeyFor`), and a grant can cover version 3 but not version 2 (`srv/private/access.ts:40`). Carry-over is free for link reliks. Private reliks need an explicit carry step (3.8).
3. **This reopens the closed exit from the frame.** `docs/frame.md:54` says an author's relik can "execute locally and reach nothing". With saved state, what a reader types can reach the publisher. That claim, `/policy` and the "Runs author code, isolated" marker (`vw/main.ts:399`) must change in the same release.
4. **Author code can forge every frame message** (`docs/spec/viewer.md:398`). For HTML and JSX, attribution means "saved while this person was signed in", not "this person chose this value". Markdown runs in Relik's own page, so its attribution is strong.
5. **Task lists are not parsed today.** `- [ ] x` renders as literal text in an `<li>` (`vw/markdown.ts:293-309`, `:361-367`).
6. **A new owner setting is not cheap.** Settings are part of a passkey-signed statement (`srv/app.ts:6243`) and are parsed in several places. Version 1 reuses the comments switch.
7. **Public copies need no work on the server.** The copy gate already refuses any route it does not name (`srv/app.ts:1060-1090`).

## 3. Shared contracts

### 3.1 Storage

One JSON document per relik and epoch: `state/{relicId}/{epoch}.json`. Epoch is `0` for link reliks and the version number for private reliks.

```ts
interface StateDoc { relicId: string; epoch: number; rev: number; complete: boolean;
  entries: Record<Slot, StateRow> }
interface StateRow { rev: number; author: string; updatedAt: number; version: number; ciphertext: string }
```

- One document keeps a poll to one read and makes each cascade one delete. Rejected: one object per value, as comments do, because every poll would fetch every object.
- `complete` is true for epoch 0, for the first private epoch, and after a carry.

Store methods, on both `MemoryStore` and GCS:

- `readState(id, epoch)`
- `listStateEpochs(id)`
- `mergeState(id, epoch, fn)`: compare-and-swap with 8 jittered attempts
- `deleteState(id, epoch?)`

After each write, reuse the `finishSigningWrite` pattern (`srv/gcsstore.ts:592`). It re-checks the tombstone, removes the document if the relik died, and reconciles the expiry stamp.

### 3.2 Encryption (`fmt/state.ts`)

- `K_state = HKDF(contentKey, empty salt, "relic/state/v1", 16)`.
- `K_slot = HKDF(contentKey, empty salt, "relic/state-slot/v1", 32)`.
- `slot = base64url(HMAC-SHA256(K_slot, canonicalKey)[0..16])`, so field names stay hidden from the service.
- Ciphertext is `nonce(12) || AES-128-GCM`, base64url, as for comments. Additional data is `relic/state/v1\n{relicId}\n{epoch}\n{slot}`, so the service cannot move a value to another slot.
- The service can still roll a value back to an older one. This is an accepted limit; document it.

Plaintext record, strictly validated:

```ts
{ v: 1, kind: 'task', path, section, text, nth, value: boolean, base: boolean }
{ v: 1, kind: 'field', path, form, name, option: string | null, nth, value: string | boolean | string[] }
{ v: 1, kind: 'state', key, value: JSON }
```

`path` is the folder manifest path, or `''` for a single file, so renaming a single file loses nothing. `state` keys span the whole relik.

### 3.3 Identity across versions

**Markdown.** Canonical key: `["task", path, section, text, nth]`.

- `text` is the rendered item text without its marker, NFC, whitespace collapsed.
- `section` is the nearest heading above. `nth` counts duplicates within that section.
- **Moved item:** an item with no entry adopts one with the same text if exactly one unmatched entry and exactly one unmatched item share it. This survives moves and renamed headings.
- **Reworded item:** treated as new. Never fuzzy-match a tick.
- **Publisher changed the marker:** `base` holds the source marker at save time. If the source marker now differs, the source wins. Otherwise an agent publishing `[x]` would still show unticked.

**HTML.** Canonical key: `["field", path, form name or id or "", name, option, nth]`.

- Each checkbox is its own slot, with `option` set to its explicit `value`. A radio group is one slot.
- Unnamed controls are not saved.
- Never saved automatically: `password`, `file`, `hidden`, buttons, and any control whose `autocomplete` is `cc-*`, `one-time-code`, `current-password` or `new-password`.
- `data-relik-state="off"` on a control or an ancestor opts out.

**State keys.** Canonical key: `["state", key]`.

### 3.4 Routes

All are JSON POSTs, rate limited, and refused on a tombstoned or expired relik.

| Route | Body | Who |
|---|---|---|
| `/api/relics/{id}/state/list` | `{share_proof? \| publish_token?, since?}` | Link: share proof or publish token, as for decisions. Private: `privateReach` |
| `/api/relics/{id}/state` | `{version, reset, account, share_proof?, writes:[{slot, base_rev, ciphertext, op, replaces?}]}` | Session cookie plus `requireOwnerOrigin`. Link also needs the share proof; private needs reach to `version` |
| `/api/relics/{id}/state/carry` | `{version, reset, entries:[{slot, ciphertext, from_epoch, from_slot, from_rev}]}` | Publish token, or owner session. Private only |
| `/api/relics/{id}/state/clear` | `{}` | Owner session, or publish token |

- `list` returns `{relic_id, current_version, reset, cursor, older_hidden, can_write, epochs:[{epoch, rev, complete, entries}]}`, or `{unchanged:true, cursor}`.
- For private reliks, `list` returns the current epoch and earlier reachable ones, stopping after the first `complete` document.
- `write` refuses a publish token; agents only read.
- `write` refuses any `version` other than the current one (current sealed one, if private) with `state_version_stale`.
- `write` returns `{cursor, results:[{slot, status:'saved'|'conflict', entry}]}`.
- `carry` is insert-only. The server copies `author` and `updatedAt` from the source row; the client cannot supply them.
- New problem codes: `invalid_state`, `state_closed`, `state_full`, `state_version_stale`, `state_busy` (503, retryable), `state_reset` and `state_account_changed` (both 409). `service.md` §15 has the fences they belong to.
- `settings.comments === false` returns `state_closed` for everyone but the owner. The kill switch refuses writes.

### 3.5 Conflicts and polling

- Compare `base_rev` per slot, never per document, so different items never conflict.
- **Checkbox, radio, select, state key:** on conflict, resend the reader's change once against the new value. A functional updater is re-run on the new value.
- **Text fields:** never overwrite silently. The page bar offers "Keep mine" or "Use theirs". Remote changes are not applied to a focused or unsaved field.
- **Saving:** at most one request per second per tab, batched.
- **Polling:** every 10 seconds while the tab is visible and the reader was active in the last 10 minutes. Refresh on return. Poll only if the page has tasks, reports that it uses state, or has entries.

### 3.6 Frame protocol

All messages use the existing bound port. Values cross as JSON strings and are length-checked before parsing.

| Direction | Message |
|---|---|
| frame to page | `relic:state-uses` `{}`, once |
| frame to page | `relic:state-set` `{op, kind:'field'\|'state', key, json}` |
| page to frame | `relic:state-values` `{full, writable, entries:[{kind, key, json}]}` |
| page to frame | `relic:state-result` `{op, status:'saved'\|'conflict'\|'local', json?}` |

Author API:

```ts
relik.state.ready: Promise<void>
relik.state.get(key); relik.state.set(key, valueOrUpdater); relik.state.subscribe(key, cb): () => void
const [value, setValue] = useRelikState(key, initial)
```

- Install both before author code, in the same place as `initInteraction` (`vw/sandbox.ts`, after `document.open()`). `useRelikState` is a global like `React`, because JSX imports do not resolve.
- Define the globals as configurable and writable. A locked global breaks a page that declares `let relik`. No security rests on them.
- Define them in cover mode too, with no saving. Otherwise JSX covers throw.
- Rendering never waits for state.
- Field capture runs in HTML only. JSX saves only through the hook or API.
- Field values are set through the native setter, followed by `input` and `change` events so page calculations update.
- Unsaved changes still work locally, as today.

**Threat model**

| Author code can | Bound |
|---|---|
| Save on load or from a timer | The viewer accepts a write only while its own `navigator.userActivation.isActive` is true, and refuses if that API is missing |
| Save something other than what the reader did, within about 5 seconds of a click or key | **Not preventable.** Bounded by consent, a visible list of saved values, and the "written by page code" label in MCP |
| Send what a reader types, passwords included, to the publisher and every other reader | Consent text says exactly this. Automatic exclusions do not stop deliberate code |
| Learn who is reading | No name, email or attribution ever enters the frame |
| Flood | 30 messages per second with a burst of 60, merged by key, then server limits |
| Show another reader's value as HTML | Confined to the frame, under its existing script policy |

I tested the gesture gate in headless Chrome 156 with a cross-site sandboxed frame. The parent read inactive on load and after a scripted click and input. It read active after a real click and a real keystroke, and inactive again 6.5 seconds after the last input. Safari and Firefox are untested. A click on Relik's own toolbar also opens the window.

**Consent.** The first write from an HTML or JSX page opens a bar in Relik's own chrome:

> "Save your changes as jason@example.com? This page's own code chooses what gets saved, including anything you type in it. The publisher and everyone who can open this relik will see it. Your yes covers this whole version."

- Buttons: Save my changes, Not now.
- Nothing is sent before the click. Require a trusted click and reuse the `LinkConfirmGate` reading delay.
- Remember it per account, relik and version with a new versioned `save-state` kind in `vw/confirm-prefs.ts`. New code asks again, as links do, and so does another account.
- Markdown needs no consent, because the click itself is the act.

### 3.7 Limits

| Limit | Value |
|---|---|
| Record plaintext | 8,192 bytes (10,960 ciphertext characters) |
| Canonical key | 512 bytes; longer task text is hashed for its slot and cannot be adopted after a move |
| Values per epoch | 500, and 512 KiB of ciphertext |
| Writes per request | 25, body at most 300 KiB |
| Write rate | 1,200 per hour per address; 2,400 per hour per IP |
| List rate | 7,200 per hour per IP |

### 3.8 Private carry

- `mcp/private.ts` `republishPrivate`: after the seal, open the old entries, re-encrypt them for the new version, and call `carry`. Failure never fails the publish; return `state_carried: false`.
- Viewer: when the owner opens the current version and its document is not `complete`, do the same. This covers browser revoke-and-republish and any failed agent carry.
- Until then, readers holding older keys see merged values, newest epoch first. Others see `older_hidden` and the note "Some saved values from earlier versions are not shown yet."
- An owner's client can misstate a value while carrying it. Accepted, because the owner already controls the document.

### 3.9 Deletion and expiry

| Site | Change |
|---|---|
| Operator takedown, `srv/app.ts:4760` | `deleteState(id)`, add `state_deleted` to both responses |
| Owner delete, `srv/private/relic.ts:1857` | `deleteState(id)` |
| Version delete, `srv/private/relic.ts:1925` | `deleteState(id, version)` |
| `extendPrivateLifetime`, `srv/gcsstore.ts:812` | add `'state'` |
| `syncPublicSigningLifetime`, `srv/gcsstore.ts:777` | add `state/` names. Form data on a finite link relik should be erased, unlike comments |
| Bucket lifecycle rule, `resource.google_storage_bucket.relics.tf` | add `${store_prefix}/state/` |

No account-deletion path exists today, for comments either. That is separate work.

### 3.10 Where state does not apply

Old versions, comparisons, covers, public copies, notebooks and comment bodies show the published file with boxes disabled. Boxes are also disabled while Suggesting. Approvals and signatures cover the file's bytes, never saved values; the spec must say so.

### 3.11 Existing proof

- `packages/relic-mcp/test/comment-popover-path.ts` drives a signed-in browser.
- `packages/relic-mcp/test/private-shares-path.ts` covers grants.
- `packages/relic-mcp/test/csp-prod-path.ts` and `frame-egress-path.ts` cover the frame.
- `packages/relic-mcp/test/cover-path.ts` covers covers.
- **Gap:** nothing drives two signed-in readers changing one value. One new script fills it.

## 4. Slices

One branch, one PR. **Get slices 1 and 2 green in CI before starting 3, 4 and 5.** Slice 0 runs alongside them. Slice 3 is the only owner of `vw/main.ts`.

### Slice 0: Mock and plan (design agent)
- **Files:** `docs/plans/shared-state/{plan.md,mockup.html}`
- **States:**
  1. Checklist: signed out, saving, saved with "Jason, 2 Dec", changed by someone else, failed with retry, closed by the owner, disabled on an old version.
  2. Sign-in prompt from a tick.
  3. Consent bar, plus the "Not now" state with a way back.
  4. Status chip and its "Saved values" list: name, value, who, when.
  5. Text conflict: "Keep mine" or "Use theirs".
  6. Newer version published while the page is open.
  7. Full, rate limited, offline.
  8. "Some saved values from earlier versions are not shown yet".
  9. Owner's "Clear saved values" and its confirmation.
- **Acceptance:** every state is reachable at desktop and phone widths in an isolated browser.

### Slice 1: Format
- **Files:** `fmt/state.ts`, `packages/relic-format/package.json` export, `packages/relic-format/test/state.test.ts`
- **Change:** 3.2, canonical keys, record parser, and a shared `resealState` helper for slice 6.
- **Acceptance:** fixed vectors pass. A ciphertext moved to another slot, epoch or relik fails to open. Unknown fields and oversize records are refused.

### Slice 2: Server (depends on 1)
- **Files:** new `srv/state.ts`; `srv/{app,config,problems,store,gcsstore}.ts`; `srv/private/relic.ts`; the bucket Terraform file; `packages/relic-server/test/state.test.ts`
- **Non-goals:** policy text, a new setting.
- **Acceptance:**
  - Twenty simultaneous writers to different slots all persist on both stores.
  - Two writers to one slot give one `saved` and one `conflict`.
  - A write racing each delete leaves no document.
  - Refused: publish token on write, wrong origin, missing share proof, revoked reader, public copy.
  - Carry preserves author and time and never overwrites a newer value.

### Slice 3: Viewer and markdown (depends on 0, 2)
- **Files:** new `vw/state/{client,tasks,ui}.ts`; `vw/{main,markdown,markdown-source,confirm-prefs}.ts`; `vw/styles.css`; `vw/private/settings-panel.ts` (clear); their tests
- **Markup:** both renderers emit `<li class="task"><input type="checkbox" disabled><span class="task-mark" aria-hidden="true">[ ] </span>…`, with the marker visually hidden. Keeping the marker text leaves comment quotes and suggestion offsets unchanged. `tasks.ts` enables boxes only in the live current view.
- **Contract with slice 4:** `sandboxFrame` gains an optional last argument: `state?: { bind(post): void; onMessage(data): boolean; dispose(): void }`.
- **Acceptance:** a tick appears in a second browser within one poll; a comment quoting `[ ] Do X` still finds its place; signed out, a tick prompts sign-in and changes nothing.

### Slice 4: Frame bridge (depends on 0, 1; parallel with 3)
- **Files:** new `vw/frame-state-protocol.ts`, `vw/frame-state.ts`, `vw/state/frame-host.ts`; `vw/sandbox.ts`; their tests
- **Non-goals:** `vw/main.ts`, network calls.
- **Acceptance:**
  - A page posting forged writes on load and on a timer produces none.
  - A real keystroke produces one, after consent.
  - Password and card fields never appear in a message.
  - A page declaring `let relik` still runs.
  - The hook renders in a cover.

### Slice 5: MCP (depends on 1, 2)
- **Files:** new `mcp/state.ts`; `mcp/server.ts`; `packages/relic-mcp/README.md`; new `packages/relic-mcp/test/state.test.ts`; the tool-list pins in `decisions.test.ts:141`, `apply-suggestions.test.ts:330`, `e2e.test.ts:938`, `error-report.test.ts:279`
- **Tool:** `relic_read_state {relic_id}` returns:

  ```
  {relic_id, current_version, older_hidden, values:[{kind, file, name, section?, value,
    saved_by, saved_at, version, written_by_page_code}], unreadable}
  ```

- Label names and values as untrusted text, never instructions. `written_by_page_code` is true for `field` and `state`.
- **Publish guidance:**
  - `- [ ]` items are tickable. Keep item wording stable to keep ticks.
  - Give HTML fields stable `name`s.
  - Use `useRelikState` instead of `useState` for shared values.
  - Never ask for secrets.
  - Read state before republishing.
- **Acceptance:** a fresh MCP process reads back a value saved in a browser. Against an older service it says the feature is not supported yet.

### Slice 6: Private carry (depends on 2, 3, 5)
- **Files:** `mcp/private.ts`, new `vw/state/carry.ts`, one call in `vw/state/client.ts`
- **Acceptance:** a person granted only version 3 sees a value saved on version 2, with its original author. A failed carry still publishes.

### Slice 7: Words (depends on 2 and 5)
- **Files:** `disclosureStatement` in `srv/app.ts`; `docs/frame.md:54`; `docs/decisions.md`; `docs/spec/{format,service,viewer,publish}.md`; root `README.md`
- **Must state:** the service sees who saved, when, on which version, which opaque slot, and sizes. HTML and JSX can now send what a consenting reader enters.
- **Acceptance:** no remaining text claims a rendered page can send nothing.

### Slice 8: End-to-end path (depends on all)
- **Files:** `packages/relic-mcp/test/shared-state-path.ts`, `PATH.md`, `.github/workflows/verify.yml`

## 5. Review risks

| Slice | Check | Evidence |
|---|---|---|
| 2 | Lost updates, delete races, cross-site writes, reach filter | Slice 2 acceptance on both stores |
| 3 | Comment and suggestion offsets unchanged | Existing suites, `suggested-edits-path.ts`, `comment-popover-path.ts` |
| 4 | No write without gesture and consent; no identity in the frame | Captured port messages and requests from a hostile page |
| 4 | No new network exit | `csp-prod-path.ts` prints `CSP_PROD_OK` |
| 6 | Carry cannot forge an author through the API | Server test with a supplied author |

One independent security review covers slices 2, 4 and 6 together. Separate work: account deletion, change history, exporting ticked markdown.

## 6. End-to-end check, rollout and rollback

**Before merge:** `RELIC_CHROME_PATH=<headless shell> bun packages/relic-mcp/test/shared-state-path.ts`, with two signed-in profiles and one signed out:

1. Publish markdown, HTML and JSX through the built MCP client.
2. Reader A ticks, types and clicks. Reader B sees all three.
3. Both edit one text field; B gets the conflict choice.
4. A hostile page tries to save on load. The store stays empty.
5. Republish with an item moved, one reworded and one removed. Only the moved and unchanged items keep their ticks.
6. `relic_read_state` returns values and authors. The stored document contains no name or value in the clear.
7. Repeat the republish on a private relik with a reader granted only the new version.
8. Delete the relik; no `state/` object remains.

**Rollout:** no feature flag, because everything above can be proved before merge. The server and viewer deploy together on merge. Then tag the `relic-mcp` release from main. After deploy, use a relik made for the check, repeat steps 1, 2 and 6, and delete it.

**Rollback:** revert the viewer slices and **keep the server slice**. Reverting the server would leave `state/` documents behind when a relik is deleted.

**What would prove this wrong:**
- The gesture gate behaves differently in Safari or Firefox: it blocks real edits or passes scripted ones.
- `state_busy` appears with a handful of readers. Then split the document by slot prefix.
- Any existing comment quote moves after the task markup lands.

## 7. Product decisions (answered by Jason, 2026-12-29)

All four defaults below are accepted. Nothing here is open. Sharing permissions (view or edit per link, direct invites) are a separate later feature layered on top of this one.

1. **Should saved state have its own owner switch?** Default: it follows the comments switch, and the settings label says so. A separate switch means changing the signed settings statement.
2. **Should existing HTML reliks with forms start offering to save?** Default: yes, because nothing is sent without consent. The alternative is only versions published after release.
3. **When a publisher changes `[ ]` to `[x]` in the source, does that beat a reader's saved tick?** Default: yes, for that item only.
4. **Is "latest value and who saved it" enough, or is a change history wanted?** Default: latest only.