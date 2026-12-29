# Public copies: dispatch-ready specification

Read-only pass; nothing was run or edited. Paths are relative to `/Users/jwaldrip/checkouts/relik-public-copy` at `7902fbfb`. `srv/` means `packages/relic-server/src/`, `vw/` means `packages/relic-viewer/src/`, `fmt/` means `packages/relic-format/src/`.

## 1. Goal

- The owner opens a version of a relik they own, chooses "Make a public copy", and taps a passkey once. They get `relik.link/{newId}`, which opens in a signed-out browser with no `#`.
- Revoking the copy, or deleting, expiring or taking down the original or that version, makes the copy refuse at once. No held key can open it afterwards, subject to the soft-delete window in section 2.
- Private comments and signature marks never become readable, because the original's key never leaves the owner's browser.

## 2. Corrections to the brief

1. **Many link reliks have no provable owner.** Ownership exists only when `ownerIdentityId` is bound (`srv/private/relic.ts:1439` `bindOwner`, `:372` `ownedRelic`). Link reliks published from the web page never get one. Those show no action, the same as Settings today.
2. **The browser re-encrypt engine already exists.** Revoke does decrypt, fresh key, stream to Blob, PUT (`vw/private/rekey.ts:706`, `rekey-folder.ts`, `ciphertext-blob.ts`). Browser owner-publish does encrypt, tap, grant, PUT, finish (`vw/private/publish.ts:420+`). Reuse both. The only format gap is a streaming single-file encryptor, because `encryptRelicParts` buffers (`fmt/container.ts:70`).
3. **"Public" is already a wire value meaning link relik.** Examples: `GET /access` returns `access:'public'` (`srv/app.ts:1446`), the grant body, `OwnedRelicRow.access`. Keep it. The new kind is `public_copy` everywhere on the wire and in rows.
4. **`access !== 'private'` means "treat as link" throughout the server.** A new row kind would inherit comments, sharing, decisions, signing and republish. It needs one default-deny gate.
5. **Expiry on a link relik erases nothing today.** It only refuses (`docs/spec/service.md` 3.1), and `cover/` objects have no lifecycle rule. "Expiry removes the copies" needs new `customTime` handling.
6. **Every relik stops working for good after 200 opens** (`srv/config.ts:279`). That breaks a public page, so public copies have no open limit (section 9).
7. **Each open does a compare-and-swap on one GCS object** (`consumeMint`). GCS limits rewrites of a single object name to roughly one per second [from general knowledge, not measured here], so a busy public page would fail mints.
8. **`robots.txt` is `Disallow: /`** (`srv/app.ts:361`). Dropping `noindex` alone would not make a page findable.
9. **"Destroys the key" has a tail.** The bucket soft-deletes for 7 days. The wrapped key and ciphertext stay operator-recoverable in that window. The policy must say so.
10. **The blocklist is written but never enforced.** `isBlocklisted` has no caller in the server. Separate work.
11. **The deployer cannot create KMS resources.** `deploy/bootstrap.sh:120-131` has no KMS role. Someone must re-run bootstrap before the Terraform merges, or every deploy fails.

## 3. Shared contracts

### 3.1 Data model (`srv/store.ts`)

`RelicRow.access?: 'private' | 'public_copy'`, plus:

```ts
publicCopy?: {
  originId: string; originVersion: number;
  ciphertextSha256: string;   // attested, then verified at complete
  keyCommitment: string;      // keyCommitment({relicId: copyId, version: 1, key})
  wrappedKey?: string;        // base64 KMS ciphertext; absent = pending or destroyed
  indexed: boolean;
  destroyedAt?: number;
  attestation: StoredAttestation;
}
```

- The copy row has `version: 1`, `ownerIdentityId` set, `publishTokenHash` = hash of the one-time copy token, and `expiresAt` = **a mirror** of the original's.
- `customTimeOf` (`srv/gcsstore.ts:133`) returns `expiresAt` for `public_copy` too. Rewriting a JSON object can move that time earlier or clear it.
- **The key lives in the row on purpose.** Destroying it is one compare-and-swap, and a late write cannot bring it back.

New objects:

| Object | Contents | Purpose |
|---|---|---|
| `public-copy/{originId}/{copyId}.json` | `{copyId, originId, originVersion, ownerIdentityId, createdAt}` | Cascade index. Written before anything else, deleted last |
| `public-indexed/{copyId}` | empty | Drives `robots.txt` |

New store methods: `putPublicCopyIndex`, `listPublicCopies(originId)`, `deletePublicCopyIndex`, `setIndexedMarker(id, on)`, `listIndexedMarkers()`. `OwnedRelicRow.access` gains `'public_copy'`.

**The original's id is never returned to anyone but the owner or an operator.** That includes the shell, mint, errors and OG tags.

### 3.2 Attestation (`fmt/private.ts`, `fmt/private-wire.ts`, `srv/private/attest.ts`)

| Purpose and kind | Fields | Nonce `relic_id` |
|---|---|---|
| `public_copy` | `at, body_sha256, ciphertext_sha256, copy_id, key_commitment, owner_identity_id, relic_id, version` | original |
| `public_copy_settings` | `at, indexed, owner_identity_id, relic_id` | copy |
| Revoke: **reuse `delete`** with `versions:'all'` | existing | copy |

- `body_sha256` uses `ownerPublishBodySha256`, generalised to skip a named attestation field.
- Add both new purposes to `OWNER_PURPOSES` and to the bound-credential restriction (`srv/app.ts` `attest/nonce`).
- Add the new route templates to the allowlist near `fmt/error-report.ts:273`.

### 3.3 Routes

All owner writes need a session, `requireOwnerOrigin`, and the kill switch off, except revoke, which always works.

**`POST /api/relics/{origin}/public-copies`**
- Request: `{copy_id, version, renderer_class, declared_size_bytes, declared_ciphertext_bytes, ciphertext_sha256, key_commitment, title|null, indexed, cover, attestation}`
- `201`: `{relic_id, copy_token, upload_url, upload_method, upload_headers, upload_expires_at, relic_expires_at}`
- `cover:true` is allowed only when the original is a link relik whose stored cover is for exactly that version. The server copies those already-public bytes.

**`POST /api/relics/{copy}/complete`**
- Request: `{copy_token, key}` with the key as base64url of 16 bytes.
- `200`: `{relic_id, url, relic_expires_at, indexed}`. Idempotent for the same token and key.

**`GET /api/relics/{origin}/public-copies`**
- Owner session, no tap. `{copies:[{relic_id, url, version, title, indexed, created_at}]}`, live copies only.

**`POST /api/relics/{copy}/public-settings`**
- `{attestation}` returns `{indexed}`.

**`POST /api/relics/{copy}/delete`**
- The existing route. This is revocation.

**`POST /api/relics/{copy}/mint`**
- The existing response plus `content_key`, with `cache-control: no-store`. There is no separate key route, so a key is issued only alongside a download URL and under the same limits.

**`GET /api/relics/{copy}/access`**
- `{access:'public_copy', relic_id, manage}`. When `manage` is true, also `indexed`, `origin_relic_id` and `origin_version`.
- The original's own access answer gains `can_make_public_copy`, for owners only.

**Refusals**

| Code | Status | When |
|---|---|---|
| `public_copies_disabled` | 403 | flag off for this address (create only) |
| `owner_required`, `sign_in_required`, `identity_required`, `relic_id_collision`, `invalid_relic_version` | existing | |
| `invalid_public_copy` + `copy_check` (`shape`, `size`, `empty`, `title`, `cover`, `key`, `token`) | 400 | |
| `public_copy_limit` | 409 | more than 20 live copies of one original |
| `public_copy_unsupported` | 409 | any other relik action on a copy, or copying a copy |
| `seal_digest_mismatch` | existing | stored bytes differ from the attested hash |
| `relic_not_yet_published` | existing | pending copy |
| `relic_removed` | 410 | revoked, or original or version removed (cause not disclosed) |
| `relic_expired` | 410 | original expired |
| `public_key_unavailable` | 503 | KMS failure, retryable |

**Default-deny gate:** at the top of `apiRoute`, for `relics/{id}/{action}`, a `public_copy` row permits only `mint`, `complete`, `access`, `delete`, `public-settings`, and the operator `DELETE`. `mint` skips the gate because it reads the row itself.

### 3.4 How a keyless `/{id}` is told apart

`shell()` already emits `data-relic-access="private"`. Add:

- `data-relic-access="public-copy"` for a copy row, live or not. The mint then names the refusal.
- `data-relic-state="gone"` when there is a tombstone or no row. Omit it if the store read fails.

The viewer (`boot`, `vw/main.ts:13685`) behaves as follows:

- **`public-copy`:** take the key from the mint and ignore any fragment except a `#/path` file link. Never write the key vault, or a revoked key would survive in browsers. Set `viewOnly: true`, which already hides comments, decisions, signing and sharing.
- **`gone` with no fragment:** say the relik was removed or has expired, not "missing its key". This also fixes today's misleading message for removed private reliks.
- **Neither attribute and no fragment:** unchanged missing-key screen.

### 3.5 KMS

```ts
// srv/key-wrap.ts
interface KeyWrapper {
  wrap(key: Uint8Array, aad: Uint8Array): Promise<string>;
  unwrap(wrapped: string, aad: Uint8Array): Promise<Uint8Array>;
}
kmsKeyWrapper({ keyName, getAccessToken, fetch? })  // REST :encrypt / :decrypt
memoryKeyWrapper()                                  // random in-process AES-GCM, AAD-bound
```

- AAD is `relic/public-copy-key/v1 || 0x00 || copyId || u32be(1)`, so a wrapped key moved to another row does not open.
- Do not cache unwrapped keys. Zero them after use.
- `createApp` throws if the feature is on without a wrapper. `index.ts` never uses the memory wrapper when `NODE_ENV=production`.
- Terraform: key ring `relic` in `var.region`; crypto key `public-copy`, symmetric, 90-day rotation, `prevent_destroy`; `roles/cloudkms.cryptoKeyEncrypterDecrypter` for `relic-app` **on that key only**; API `cloudkms.googleapis.com`.
- The usercontent service shares `relic-app`, so it inherits the permission. It gets no key-name env var. Splitting the accounts is separate work.

### 3.6 Flag

- `RELIC_PUBLIC_COPIES` is empty (off, the default), a comma-separated address list, or `all`.
- It gates creation and the offer only. Serving, revoking and cascading always work.

### 3.7 Browser sequence (`vw/private/public-copy.ts`)

1. Take the open view. `view.content`, or `view.folder.whole` with `view.folder.header`, is already the decrypted, Blob-backed version, so there is no second download.
2. Generate `copyId` and `key`. Encrypt:
   - Folder: `rekeyFolder`, which preserves the original manifest.
   - Single file, including `.otioz`: the new `encryptRelicStream({size, chunks, filename, mimetype, key})` in `fmt/`.
   - Pipe either through `ciphertextBlob`, which gives the Blob and digest without a full array. This covers the 500 MiB cap; do not apply the 100 MB `BROWSER_LIMIT`.
3. Compute the commitment and body hash, then `attest({purpose:'public_copy', relicId: origin})`. **This is the one tap. Cancelling here sends nothing.**
4. Create. Validate the returned upload target as `uploadGrant` does in `publish.ts`.
5. PUT the Blob with progress. Export `xhrUpload` from `publish-view.ts`.
6. Complete with the token and key. Zero the key and show the link.

Retry reuses the same PUT while the grant is valid. After that, start over with a new id and tap. `ContentStoreError` maps to the existing "browser could not hold this file" text. Empty files are refused.

### 3.8 Cascade design (`srv/private/public-copy.ts`)

**The original is the only authority.** Every serving path calls `resolveCopy(row)`, which reads the original's tombstone and row and returns `live` (with the original's current `expiresAt`), `pending`, or `dead`. Dead means a tombstone, no row, the version in `deletedVersions`, or `now >= expiresAt`.

- Use it in `mint`, `shell`, `coverRoute`, `coverIndex`, `liveRelic` and `ownedAndShared`.
- A stale mirror, a crashed sweep or a lost race therefore cannot serve an orphan. Extending the original extends the copy automatically.

**`destroyCopy` (idempotent), in order:**
1. Tombstone the copy.
2. Compare-and-swap the row: drop `wrappedKey`, set `destroyedAt`.
3. Delete ciphertext, covers, owner index and indexed marker.
4. Owner cause: delete the row. Operator cause: keep it, per `service.md` section 4.
5. Delete the cascade index row last, so an interrupted sweep can resume.

**Create:** validate, write the index row, create the copy row, sign the upload.

**Complete:**
1. Check the token, commitment, length and stored digest.
2. Resolve the original.
3. Wrap the key.
4. Compare-and-swap in the key and `expiresAt`. **The change function throws if `destroyedAt` is set.**
5. Write the owner index and marker.
6. **Re-check both the copy's tombstone and the original.** If dead, destroy and refuse. If the lifetime moved, sync.

| Race | Why it is safe |
|---|---|
| Create vs delete | The deleter sweeps, commits its tombstone (or `deletedVersions`), then sweeps again. The creator writes the index before its final check. One sees the other. |
| Late key write after a sweep | The compare-and-swap fails on a missing row or on `destroyedAt` |
| Crash anywhere | Reads still refuse. The next open or the owner's dashboard finishes the sweep |

Sweeping **before** the tombstone matters because owner delete cannot be retried afterwards (`liveRelic` answers `relic_removed`). Sweep after the locked-version checks.

**Hooks:** `deleteRelic` (whole and per version), `operatorDelete` (runs on every retry), `changeSettings`.

**Lifetime sync:**
- Extending: raise the copies' `expiresAt`, ciphertext `customTime` and cover times **before** the original's compare-and-swap. Fail the request if that fails, as `extendPrivateLifetime` does.
- After any change: re-read the original and sync, two passes, as the signing sync does.
- Ciphertext `customTime` cannot move earlier. The key's can, so an early expiry destroys the key on time and leaves only unreadable bytes until the later date.
- "Never" after a finite lifetime sets the ciphertext time to 2200-01-01. [INFERENCE: GCS accepts this; prove it in the post-deploy check.]
- Expiry refuses immediately. The bucket erases the objects about a day later. Do not sweep lazily on expiry, because an extension could be in flight.

### 3.9 Abuse, indexing and opens

- **Takedown of an original** cascades with the same operator, reason and reference. Each copy's hash of record is `ciphertextSha256`. The response adds `public_copies_deleted`.
- **Takedown of a copy** must also destroy its key, and returns `origin_relic_id`. The original is not removed automatically (question 2).
- **Indexing on:** drop `x-robots-tag` on that page only, and add `Allow: /{id}$` to `robots.txt` from the markers. `/api/` and `/assets/` stay disallowed, so crawlers index the title and description, spend no opens, and never see the content. If the marker list fails, serve plain `Disallow: /`.
- **Open limit for copies: none.** A `public_copy` mint never calls `consumeMint` and keeps no open counter, so there is no 200 cap and no write contention. The existing per-address rate limits still apply.
- **Card text:** add `PUBLIC_COPY_CARD`. The current tails say only someone holding the part after `#` can read it.

### 3.10 Proof inventory

| Existing | Covers | Blind spot |
|---|---|---|
| `packages/relic-mcp/test/browser-private-publish-path.ts` (in CI) | real Chrome, PRF authenticator, encrypt, tap, upload | memory storage, no KMS |
| `settings-path.ts`, `private-shares-path.ts` (in CI) | owner settings, delete, private open | no copies |
| `packages/relic-server/test/gcsstore.test.ts` | GCS semantics on a fake | real lifecycle timing |
| `scripts/deploy-smoke-path.ts` | post-deploy smoke script | read-only |

One new harness is justified: `public-copy-path.ts`, built from the first.

## 4. Mock: `docs/plans/public-copy/{plan.md,mockup.html}`

Build this before the viewer slices, with the design agent. Screens and states:

1. Settings panel, "Public copies": none yet; a list with version, date, copy link, indexing switch and revoke; limit reached; feature unavailable.
2. Make-a-copy dialog. It states that anyone with the link can read it, Relik can read it, and the filename goes with it. It says no comments, history or signatures are carried, and that downloads cannot be recalled. Title is empty, cover off, indexing off. Cover is disabled with a reason on private originals.
3. Progress: encrypting, waiting for passkey, uploading with percent, finishing.
4. Failures: tap cancelled (nothing sent), upload failed, upload expired, browser cannot hold the file, original removed meanwhile.
5. Success, with the link.
6. Visitor view: a "Public" marker, copy link, download, report. No comments, share or decide. Include a folder and a phone width.
7. Owner's view of the copy: a link to the original, indexing switch, revoke.
8. Indexing confirmation, saying only the title and description are listed.
9. Revoke confirmation, and deleting an original with copies ("2 public copies will also be removed").
10. Dead pages: removed, expired, key service unavailable, open limit reached.
11. Dashboard rows labelled Public, Link and Private.

## 5. Slices

**Prove slice 1 first and get it green before dispatching slices 2 to 5.** Slices 0 and 4 can run alongside it.

### Slice 0: Plan and mock
- **Files:** `docs/plans/public-copy/*`
- **Acceptance:** the mock loads in an isolated browser at desktop and phone widths, and every state above is reachable.

### Slice 1: Contracts and server lifecycle (first)
- **Files:** `fmt/private.ts`, `fmt/private-wire.ts`, `fmt/error-report.ts`, new `fmt/single-stream.ts` and exports; `srv/{store,gcsstore,problems,config,app,card,index}.ts`, new `srv/key-wrap.ts`; `srv/private/{attest,relic,identity,context}.ts`, new `srv/private/public-copy.ts`; tests for these.
- **Non-goals:** viewer code, policy text, renaming.
- **Acceptance:** against a loopback server with a scripted owner identity:
  - Create, PUT and complete, then an anonymous mint returns a key that decrypts the bytes.
  - Each of revoke, delete original, delete version, takedown and clock past expiry makes the next mint refuse. After each except expiry, the row has no `wrappedKey`. Expiry leaves the key object carrying the right `customTime`.
  - Extending the original keeps the copy open past the old deadline.
  - A forced interleaving at every step of create and complete against each delete leaves no servable copy, on both `MemoryStore` and the GCS fake.
  - Every non-allowed route on a copy refuses.
  - `encryptRelicStream` output matches `encryptRelic` byte for byte with a fixed salt, including at exact record boundaries.

### Slice 2: Reading a public copy (depends on 1, 0)
- **Files:** `vw/viewer.ts`, `vw/main.ts`, `vw/styles.css`, `vw/publish-view.ts` (export `xhrUpload`).
- `main.ts` passes the open view into `openSettingsPanel({..., view})`. That signature is fixed here for slice 3.
- **Acceptance:** a signed-out browser opens `/{id}` with no fragment and renders the file; `#/path` opens that folder file; a junk fragment is ignored; local storage holds no key; a revoked id shows "removed"; a link relik without its key still shows the missing-key screen.

### Slice 3: Making and managing copies (depends on 1, 0; parallel with 2)
- **Files:** new `vw/private/public-copy.ts`, new `vw/private/public-copy-panel.ts`, `vw/private/{settings-panel,delete,dashboard-private,fingerprint-input}.ts`.
- **Acceptance:** from the Settings panel of a private and an owned link relik, exactly one passkey prompt produces a working link. Cancelling the prompt makes no create or storage request. A 400 MiB single file completes without materialising the content as one array.

### Slice 4: Infrastructure (independent)
- **Files:** `deploy/bootstrap.sh` (add `roles/cloudkms.admin`), `deploy/terraform/**`, `.github/workflows/deploy.yml` (`TF_VAR_public_copies: ${{ vars.RELIC_PUBLIC_COPIES }}`).
- Add `cover/`, `public-copy/` and `public-indexed/` to the `customTime` lifecycle rule.
- **Precondition for merge:** Jason runs `deploy/bootstrap.sh` once in the command palette.
- **Acceptance:** `terraform validate` and `fmt` pass; after merge, the deploy applies the key, one key-scoped binding and the env vars, with the flag empty.

### Slice 5: Words (depends on 1, because it edits `srv/app.ts`)
- **Files:** `disclosureStatement` and landing copy in `srv/app.ts`; `README.md`; `packages/relic-mcp/src/{server,…}.ts` strings; remaining viewer strings, handed to slices 2 and 3 if still open; docs in section 7.
- Do not rename wire values, code identifiers, or dated history.
- **Acceptance:** `/policy` names the exception in every key claim, and a search for "public relik" in user-facing strings returns only the new meaning.

### Slice 6: End-to-end path (depends on 1, 2, 3)
- **Files:** `packages/relic-mcp/test/public-copy-path.ts`, `PATH.md`, `.github/workflows/verify.yml`, `scripts/deploy-smoke.sh` and `scripts/deploy-smoke-path.ts` if a check is added.

## 6. Review risks

| Slice | Check | Evidence that passes |
|---|---|---|
| 1 | Cascade races, default-deny gate, original id never leaked, key never logged or stored unwrapped | the interleaving test; captured responses and store dump searched for the key and original id |
| 1 | Existing link and private routes unchanged | existing suites and `private-shares-path.ts` green |
| 2 | A page cannot be tricked into the wrong mode | attribute and fragment matrix |
| 3 | One tap; the original's key never leaves | request bodies captured and searched |
| 4 | Role scoped to one key | plan output |

The single independent security review covers slices 1, 3 and 4 together. Separate work: blocklist enforcement, splitting the usercontent service account, and upload URLs that stay valid after completion.

## 7. Document edits

- **`docs/frame.md`:** lines 7, 45, 47 and 70 (the service never receives the key) and 103 (what the operator learns). Add a dated non-goals entry beside line 163: public copies exist; the operator holds their keys and can read them; passkeys now authorise acts on owned link reliks. That last point is already true in code and contradicts the current text.
- **`docs/spec/format.md`:** section 0 (URL forms), 2 (no fragment on copies), 3.10 (fresh key per copy), 3.17 statement table (lines 444-455), 3.18 (the AAD label).
- **`docs/spec/service.md`:** 1.x refusals, 2.1 mint response, 2.3 cap, 3 and 3.1 expiry, 4 takedown cascade, 5 disclosure, 10.8/10.9, and a new "Public copies" section.
- **`docs/spec/viewer.md`:** section 1 (how the key arrives), keyless boot, vault exclusion.
- **`docs/spec/publish.md`:** link relik wording, and a statement that agents cannot make public copies.
- **Policy page:** "What we can never read", "What your own browser keeps", covers and title, "Lifetime", the line "we cannot inspect content", and the 7-day soft-delete tail for held keys.
- **`docs/decisions.md`:** one dated entry recording the reversal of the operator-never-holds-a-key rule, the wire name, and the costs accepted.

## 8. End-to-end check and rollout

**Before merge:** `RELIC_CHROME_PATH=<headless shell> bun packages/relic-mcp/test/public-copy-path.ts`. In real Chrome with a PRF authenticator, for a private file, a private folder and an owned link relik:

1. Add a comment to the original.
2. Make a public copy with one tap.
3. Open it in a separate signed-out profile and compare the plaintext digest.
4. Confirm the copy's key fails to decrypt the original's comment.
5. Confirm `noindex`, no title and no cover by default. Turn indexing on and see the header and `robots.txt` change.
6. Revoke one copy, delete the original of another, delete the version of a third, take down a fourth. Each page must say removed.

**After deploy, flag set to Jason's address only:**

1. Smoke is green. Creation is refused for everyone else.
2. Jason makes a copy of his own relik; it opens signed out. This is the first proof of real KMS.
3. Read the stored row back: `wrappedKey` is present and no plaintext key.
4. On a link relik he owns, set 7 days, then never. Confirm the ciphertext's `customTime` accepted 2200.
5. Revoke, and confirm the page refuses and the row is gone.
6. Give an original a 1-day lifetime. After the lifecycle rule runs, confirm the copy's row is erased. **Report expiry erasure as unproven until this is observed.**

Widen to `all` only after these pass and questions 1 to 3 are answered.

**Rollback:** empty `RELIC_PUBLIC_COPIES` and redeploy; existing copies still serve and can be revoked. Reverting the code also fails safe: the old server treats a copy as a link relik and returns no key. Leave the KMS key in place.

**What would prove this wrong:** a copy that mints after its original is dead; the original's key or id appearing in any response; more than one passkey prompt; or `customTime` rejecting the far date, in which case use an object rewrite.

## 9. Unresolved questions for Jason

Answered by Jason on 2026-12-29. Nothing here is open.

1. **Open limit:** none. Public copies have unlimited opens. This replaces every mention of a cap or download budget for copies above.
2. **Abuse takedown of a copy:** the original stays. The operator sees the original's id and decides.
3. **Rollout:** open to everyone once the post-deploy checks pass. The flag goes from off, to his address for the checks, to `all`, with no counsel gate.
4. **Cover images:** browser cover rendering is in this version, so private originals can have a custom cover. The contract and slice are in section 10, which replaces the "link originals only" cover rule in 3.3 and the disabled cover control in section 4.
## 10. Browser cover rendering

**Correction to section 9, question 4.** I wrote that the browser has no cover renderer. That was wrong. `vw/publish-cover.ts` already draws and uploads covers for link reliks published from the web page. This section extends it.

I also tested the missing piece, HTML pages, in headless Chromium 160 and WebKit 26.5 under the viewer's script, style, image and connect rules. Firefox was not tested. The probe ran in `/tmp` and is deleted.

### 10.1 How a cover is made

**Use `generateCoverPreview` (`vw/publish-cover.ts`), fed from the open view.** It already handles the 1200x630 canvas, the PNG then JPEG size ladder, metadata stripping, `validateCoverRaster` and the 512 KiB cap (`COVER_CAP_BYTES`).

New adapter, `vw/public-copy-cover.ts`:

```ts
renderPublicCopyCover(view: ReadyView, original: {path; kind} | null):
  Promise<CoverPreviewResult>
```

- **Single file:** `view.content`, `view.filename`, `view.declaredMimetype`.
- **Folder:** the manifest's default entry, not the file on screen, because that is what visitors open first.
- **Link original with a stored cover for this exact version:** fetch that image and reuse it. It is already public and was drawn by real Chrome. It goes through the same upload route, so **drop the server-side cover copy from section 3.3**.

**New HTML step, `vw/publish-cover-html.ts`:**

1. Parse with `DOMParser`, which runs nothing.
2. Remove `script, noscript, template, iframe, object, embed, base, link, meta`, all comments, `on*` attributes, attribute names that are not valid XML, and illegal control characters.
3. Serialise with `XMLSerializer` into `<svg width="600" height="315"><foreignObject>`.
4. Load it as a **`data:` URL**, draw it to the 1200x630 canvas, and pass it to the existing encoder.

| Measured | Result |
|---|---|
| `data:` URL, both engines | canvas exports normally |
| `blob:` URL, both engines | canvas is tainted, so export fails. **Never use it.** |
| Scripts, remote images, CSS, frames | no request reached the server; a control request did |
| `:root` variables, `vh`, media queries | correct at 600 px wide, sharp at 2x |
| Real 1.1 MB page | failed until comments were removed (`--` inside a comment is invalid XML), then matched a true screenshot closely |
| 12 MB page | drew in under half a second in both engines |

**Limit: the page is drawn before its scripts run.** A second real page looked different because a script normally collapses one panel. This is acceptable only because the owner sees the exact image before approving it.

Return `failed` for a single-colour result (typical of scroll-reveal pages), and `unsupported` when a folder page needs sibling files.

### 10.2 Which classes get a real cover

| Class | relic-mcp (Chrome) | Public copy in the browser |
|---|---|---|
| Image, PDF, video | real | real, existing code |
| Audio | artwork or waveform | waveform only |
| Archive | file list | file list, existing code |
| HTML | real, scripts run | **new**, scripts not run |
| Markdown, code | rendered view | rendered through the new step, using `buildProse` / `buildCodeTable` with `/assets/styles.css` and `cover.css` [INFERENCE: not measured]; falls back to today's plain text lines |
| JSX | real | **standard card**: nothing exists to draw until its script runs |
| SVG | through the HTML route | standard card, as on the publish page |
| Notebook, document, spreadsheet, 3D model, OTIO | standard card | standard card: relic-mcp deliberately keeps their contents off public images |
| Folder | default entry | default entry, by its class |

- Existing limits stay: 32 MiB source, 40 megapixels, 2 MiB text. Cap HTML at 16 MiB.
- Put the new classes behind an option, `generateCoverPreview(source, { rich: true })`. The publish page keeps its current behaviour.

**Rejected:**
- **Screen capture:** it shows a browser permission prompt and records the tab.
- **Drawing inside the sandboxed frame:** the author's code runs there and could alter the image. It also needs a new channel out of the frame.

### 10.3 Upload contract

**Create** (`POST /api/relics/{origin}/public-copies`): `cover` changes from a boolean to:

```ts
cover: { kind: CoverKind; type: CoverType; sha256: string; bytes: number } | null
```

- `body_sha256` already covers the whole body, so the one passkey tap approves that exact image. The statement format does not change.
- Store it as `publicCopy.cover`.
- Any change to the cover choice before the tap must redraw and show the image again.

**Upload:** reuse `POST /api/relics/{copy}/cover` and the client's `uploadPublishCover`, with `publish_token` set to the copy token.

- **Order:** ciphertext PUT, then cover, then `complete`. The link never exists without its preview.
- **Gate:** add `cover` to the default-deny list, but only for a copy with `publicCopy.cover` set and no `destroyedAt`.
- **Checks:** keep every existing one (720,000-byte body, structure, size, raster validation, version). Add: hash, kind, type and length must equal the attested values. Otherwise return `invalid_public_copy` with `copy_check: 'cover'`.
- **Repeat:** the same bytes return `200`. Different bytes are refused.
- **Failure:** retry once if unconfirmed. If it still fails, finish the copy with the standard card and say so.

The owner-only `GET /access` answer for a link original gains `cover: { path, kind, version } | null`.

### 10.4 Deletion and expiry

A cover is **readable pixels**, so destroying the key does not protect it. For copies, `putCover` must do this in order:

1. Write the image with `customTime` set to now. A crash here leaves something the bucket erases about a day later.
2. Compare-and-swap the row. Refuse if the row is missing or `destroyedAt` is set, and delete the image.
3. Rewrite the image with `ifGenerationMatch` on the first write and the final `customTime`: the copy's `expiresAt`, or none. If a sweep deleted it in between, this fails and cannot bring it back.

Other rules:

- **`destroyCopy`:** its existing order is right. The row is marked destroyed first, then covers are deleted.
- **Lifetime changes:** rewrite the image (at most 512 KiB) with the new time, again generation-matched. Unlike the ciphertext, its deadline can move earlier or be cleared.
- **`deleteCovers`** also rewrites the row, so it must keep `destroyedAt`.
- **Serving:** `coverRoute` and `coverIndex` go through `resolveCopy`, so a pending or dead copy serves no cover.
- **Caching:** use `max-age=300` for copies instead of a day. Previews already saved by chat apps cannot be recalled, and the revoke dialog and policy must say so.
- **Lifecycle rule:** the `cover/` prefix is already in slice 4.

### 10.5 Security policy

No Content-Security-Policy change is needed on either origin.

- **Viewer origin:** `img-src 'self' blob: data:` allows the SVG image. `/publish` is served by the same `shell()` policy, so the PDF worker and media code already run under it.
- **An SVG loaded as an image** runs no script and loads nothing external. **Never insert the parsed page or the SVG into the viewer's own document.** That origin holds keys and sessions.
- **Sandboxed frame:** not involved. Its policy, `sandbox` attribute and messages stay as they are.

### 10.6 Mock changes

Replace "Cover is disabled with a reason on private originals" in state 2 with:

1. Off by default: "Link previews use the standard Relik card."
2. Preparing the preview on this device.
3. The exact image, with "Anyone can see this image, and preview apps may keep it."
4. The existing cover of a link relik, labelled as such.
5. An HTML preview, with "Drawn without the page's scripts, so it may differ from the open page."
6. Unavailable, with the reason: format, too large, blank until its script runs, or needs other files. The copy can still be made.
7. Copy made, but the image was not saved.

Also remove "open limit reached" from state 10, since copies now have no open limit.

### 10.7 Slices and file ownership

**Slice 1 is already being edited in the checkout. Send its owner the 10.3 and 10.4 changes now, before the create route settles.**

**Slice 1b: server cover contract** (same owner as slice 1, after it is green)
- **Files:** `srv/{app,store,gcsstore}.ts`, `srv/private/public-copy.ts`, and their tests.
- **Non-goals:** link relik covers behave exactly as today.
- Slice 5 also edits `srv/app.ts`, so it starts after 1b.

**Slice 7: browser rendering** (no dependency; can start now)
- **Files:** `vw/publish-cover.ts`; new `vw/publish-cover-html.ts` and `vw/public-copy-cover.ts`; `packages/relic-viewer/test/publish-cover.test.ts` and new tests beside it.
- **Non-goals:** `publish-view.ts`, `main.ts`, `styles.css`, the sandbox frame, relic-mcp.

**Changes to other slices**
- **Slice 2** adds a `.copy-cover-preview` style, because it owns `styles.css`.
- **Slice 3** owns the dialog, calls `renderPublicCopyCover` and `uploadPublishCover`, and now also depends on 1b and 7.
- **Slice 5** updates the policy: the cover text, saved previews, and that a private relik's copy can carry a readable image.
- **Slice 6** adds the end-to-end checks below.

### 10.8 Acceptance

**Slice 1b**
- An image whose hash was not attested is refused, and so is any cover for a copy that declared none.
- A forced interleaving of cover upload against revoke, original delete and takedown, at each of the three writes, leaves no servable cover. Any leftover image carries a past `customTime`.
- Extending, shortening and clearing the original's lifetime changes the cover's `customTime` to match.
- Existing cover tests and `cover-path.ts` stay green.

**Slice 7**
- In real Chromium under the real shell policy, each supported class produces a valid 1200x630 image under 512 KiB.
- The HTML fixture includes comments containing `--`, odd attribute names, `:root` variables, remote references and scripts. It draws correctly and makes no request, while a control request is seen.
- A script-only page returns `failed`. JSX, notebook, document, spreadsheet, model and OTIO inputs return `unsupported`.
- The publish page's results are unchanged.
- The HTML case is repeated in WebKit.

**End to end (slice 6)**
1. Make a copy of a private HTML relik with a cover, using one passkey prompt.
2. Fetch `/{id}` as a preview bot would. `og:image` returns bytes whose hash equals the image shown in the dialog.
3. Make another copy without a cover and confirm the standard card.
4. Revoke the first copy. Its cover URL returns 404 and storage holds no image.

**After deploy:** paste one copy's link into a real chat app and look at the preview.

**What would prove this wrong:** Chrome or Safari starts tainting `data:` SVG images. The result must then be the standard card, never a failed copy. Treat Firefox the same way until it is tested.

### 10.9 One choice to confirm

HTML covers are drawn without scripts, and JSX copies get the standard card. If Jason wants either drawn as the live page, that needs a separate change to the sandboxed frame. I recommend shipping this version first, because the owner always sees the image before approving it.
