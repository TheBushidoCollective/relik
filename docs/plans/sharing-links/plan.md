# Relik sharing redesign

Written against `8405d05d`. Paths: `srv/` = `packages/relic-server/src/`, `vw/` = `packages/relic-viewer/src/`, `fmt/` = `packages/relic-format/src/`, `mcp/` = `packages/relic-mcp/src/`. Uncited statements are design.

## A. Decisions (Jason, 2026-12-30)

- Every new relik is private to the owner's passkey. Publishing requires a WebAuthn PRF passkey, with no weaker fallback.
- A link is its own revocable grant: view, comment or edit. The content key never appears in it.
- Making a relik public creates a separate public copy.
- Agents may create view or comment links when asked. Edit links are made only by the owner in the browser.
- Existing link reliks keep working unchanged.
- Direct invites work for all reliks, with the same levels.
- Previews for private reliks are off by default and turned on per publish.
- New private reliks have no expiry unless one is set.
- Setup prompts for a second passkey or a recovery holder. The prompt can be skipped.
- Editors publish new versions in a browser first. Their agents come later.
- A link can carry an optional name, sealed to the owner so only they can read it.
- Removing a person also blocks them from editing through any link (an owner-signed `editor_block`). The link keeps working for others.
- Each private relik title is sealed to the owner, so their dashboard shows names.
- The keyless page accepts a link or its 12 words. An editor can cancel their own unfinished upload. The bar names the new-relik upload "New relik".

### Limits of these decisions

1. **Revocation is not recall.** Someone who opened a link may have kept the file or its key. A download URL already issued works for up to 15 minutes. Everything after that is refused.
2. **View, comment and edit are enforced by the server, not by encryption.** Any reader holds the content key, so "view" cannot stop copying.
3. **"When the user asks" cannot be checked.** The server can prove an approved machine made a link. Links made by a machine are labelled with it.
4. **An edit link does not let a signed-out person edit.** They can read. Publishing needs their own sign-in and PRF passkey.
5. **An edit invite to someone with no key starts at comment** and becomes edit after the owner's one-tap confirmation.
6. **Existing link reliks get no passkey invites.** Their key is already in the link.
7. **Email-code web publishing ends.** People whose passkey has no PRF can no longer publish.

## B. Goal

1. A new publish from an approved machine or the web page opens only for the owner. Its URL has no `#`.
2. The owner or their agent makes a link. A signed-out browser opens it. The link survives republishing with the same URL.
3. A view link shows the file only. A comment link adds comments, suggestions, decisions and saved values after sign-in. An edit link or edit invite adds "Upload new version".
4. Turning a link off refuses its next request, with no re-upload and no effect on other people or links.
5. Existing link reliks behave exactly as before.

## C. Corrections to the brief

1. **Most of the hierarchy exists.** Per-version keys, HPKE wraps to owner, devices, recovery and grantees, device-signed publishing with no tap, invites with a key in the fragment, and public copies are all live. Missing: levels, link grants, and republish by anyone but the owner.
2. **Revoking a machine appears to break every relik it published.** The browser refuses any seal whose device has `revoked_at` set (`vw/private/open.ts:325-327`), and the server always reports that field (`srv/private/context.ts:221`). The dialog warns only about new versions (`devices.ts:162`). Traced, not run. This must be fixed before private is the default.
3. **Adding a `level` field to `grant` would block installed clients.** They parse the statement exactly and throw (`mcp/private.ts:333-345`), which stops republishing. Levels therefore get their own statement.
4. **Installed clients would omit links when sealing.** The server requires the exact recipient set (`srv/private/relic.ts:1677-1709`), so they would fail after opening a version. They must be refused before that.
5. **An abandoned upload blocks revoking a person.** Revocation requires `sealedVersion === version` (`relic.ts:1175`). Once editors can open versions, that is a way to block the owner.
6. **Republishing from the owner's machine would overwrite an editor's version.** Nothing checks for this today.

## D. Shared contracts

### D1. Key hierarchy

```
version key K_v (fresh per version, unchanged)
  ├─ HPKE wrap to owner, devices, recovery, grantees   (unchanged)
  └─ HPKE wrap to each live link's KEM public key      (new, same wrap format)

link secret S (16 random bytes, in the URL)
  → HKDF → link KEK → decrypts the link's private keys → opens the wrap → K_v
```

A link is a key pair whose private half is encrypted under the link secret, as an identity is under a passkey. Publishers wrap to its public key, so republishing never needs S.

**URL:** `https://relik.link/{id}#s1<22 chars>`, with the optional `/<path>` trailer (`format.md` 2.6). S reuses `encodeKey` and `keyToMnemonic`, so the 12-word phrase keeps working. `s1` is refused on a non-private row and `r1` on a private one.

**Derivations:** HKDF-SHA256, ikm = S, empty salt, info = `label ‖ 0x00 ‖ UTF8(relicId)`, 32 bytes each.

| Value | Label | Use |
|---|---|---|
| `link_id` | `relic/link-id/v1` | lowercase hex, storage key |
| `link_auth` | `relic/link-auth/v1` | sent to the server as proof of holding the link |
| `link_kek` | `relic/link-kek/v1` | AES-256-GCM key |

- `link_verifier` = hex SHA-256 of raw `link_auth`. The server stores only this and compares in constant time.
- `encrypted_bundle` = base64url(nonce12 ‖ ct) over `canonicalJson({kem:{d,x,y}, sig:{d,x,y}, v:1})`. AAD = `relic/link-bundle/v1 ‖ 0x00 ‖ UTF8(relicId) ‖ link_id(32) ‖ owner_identity_id(32)`. The server lacks S, so a bundle that decrypts proves which owner the link's creator named. This replaces trust-on-first-open for link readers.
- `escrow` = HPKE seal of S to the owner's identity KEM key. info = `relic/link-escrow/v1 ‖ 0x00 ‖ UTF8(relicId) ‖ link_id(32)`, aad = owner `kemKeyId`. It lets the owner copy the link again later.

### D2. Statements (`fmt/private.ts`, exact key sets)

| Kind | Fields | Signed by |
|---|---|---|
| `link_grant` | `at, expires_at (int or null), kem_public_key, level, link_id, owner_identity_id, relic_id, sig_public_key, signer_id, versions` | Owner identity, or a live owner device. **`level: 'edit'` is valid only when the owner identity signed it.** |
| `link_revocation` | `at, link_id, owner_identity_id, relic_id, signer_id` | Owner identity or live owner device |
| `access_level` | `at, level, owner_identity_id, relic_id, subject_id, subject_kind ('identity','invite','link')` | Owner identity, passkey-attested |
| `link_join` | `at, identity_id, link_id, relic_id` | The link's signing key and the joining identity |
| `edit_publish` | `at, base_version, body_sha256, editor_identity_id, relic_id` | Editor identity |

- `level` is `'view' | 'comment' | 'edit'`.
- `versions` uses the existing rule: the listed versions plus all later ones (`grantCovers`).
- New attest purposes: `link_edit` (one `link_grant`) and `access_level` (1 to 20). Purpose `grant` may also carry one `access_level` per grant or invite in the batch.
- **No stored level means `comment`.** That is what every existing grantee and invitee can do now.
- **A machine-made link can never become an edit link**, because its secret passed through a transcript. The UI offers a new edit link instead.
- `RosterFloor` gains `links` marks with the same rules as `grants`.

**Verifying a link before wrapping to it:** the signature chains to the pinned owner, directly or through a valid device certificate. `relic_id` and `owner_identity_id` match. The link is not expired and has no verified revocation. If a revoked device signed it, `at` must precede that device's revocation.

### D3. Rows and storage

```ts
LinkRow { relicId, linkId, ownerIdentityId, kemPublicKey, sigPublicKey, kemKeyId,
  statement, signature, signerKind: 'identity'|'device', signerId, verifier, encryptedBundle,
  escrow: {enc, ct}, versions, expiresAt?, createdAt, attestation?: StoredAttestation,
  level?: LevelRecord, revokedAt?, revocation?: {statement, signature, signerKind},
  lastOpenedAt?, members: LinkMember[] /* max 50 */ }
LevelRecord { level, statement, identitySignature, attestation }
LinkMember  { identityId, email, statement, linkSignature, identitySignature, joinedAt }
```

- Key: `m/link/{relicId}/{linkId}.json`. Link wraps are ordinary `m/wrap/` rows keyed by the link's `kemKeyId`.
- `GrantRow` and `InviteRow` gain `level?: LevelRecord`. `SealRow` gains `authority?`. `RelicRow` gains `linkPreview?`, `versionOpenedAt?`, `openedBy?`.
- Add `link` to `extendPrivateLifetime` (`gcsstore.ts:860`), the owner and operator delete sweeps, version deletion, and the bucket rule's prefixes (`resource.google_storage_bucket.relics.tf:45`).
- At most 20 live links per relik.

### D4. Who the caller is, and what they may do

**Link proof:** header `x-relic-link: <link_id>.<base64url link_auth>`. Never logged or included in error reports.

Replace `privateReach` with one function in new `srv/private/caller.ts`:

```ts
type Fact = { level: 'view'|'comment'|'edit'|'owner'; versions: 'all'|readonly number[];
  via: 'publish_token'|'device'|'identity'|'link'; identityId?; linkId? };
callerFacts(env, row, request, { publishToken?, deviceAuth? }): Promise<Fact[]>
allows(facts, version, need): boolean   // one fact must satisfy both level and version
```

- A link and an identity each contribute their own fact. The best single fact wins, and they are never merged.
- Recovery is `comment`. A claimed but unconfirmed invite is capped at `comment`.
- A joined member has `edit` only while the link is live and still at `edit`.

| Action | Need | Also needed |
|---|---|---|
| Access, key, download, version list | view | |
| Read saved values | view | Below `comment`, the server returns `author: null` |
| Read comments and decisions | comment | |
| Write comments or suggestions, edit or delete own | comment | Signed-in session |
| Record a decision | comment | Session and passkey, as today |
| Save a value | comment | Session. The comments switch still closes it |
| Upload a new version, carry saved values | edit | Session, unlocked identity |
| Register addresses (`/share`) | comment | Identity only, never a link. Unconfirmed invitees stay refused |
| Sign a signature request | named signer | Unchanged. A link never makes a signer |
| Links, levels, people, settings, public copy, delete | owner | As today |

- **What edit means:** everything in comment, plus publishing a new version. Relik has no in-place editor. Editors cannot share, change settings or delete.
- The server cannot tell a suggestion from a comment, so one level covers both. The owner's switches still apply on top.

### D5. Identity when writing

Reading through a link needs no sign-in. Every write needs the existing session (email code, link or passkey), and the author is that verified address. There is no guest name. The typed-code flow keeps the page open, so S stays in memory.

Link callers never receive the owner's or an editor's email in key or access answers.

### D6. Routes

`SignedBy` = `{statement, signature, signer_kind}`. Browser writes need the owner session and service `Origin`. Machine writes need `device_auth`, not a publish token, so any approved machine of the owner can manage links.

| Route | Body and answer |
|---|---|
| `POST /api/relics/{id}/links` | `SignedBy + {link_verifier, encrypted_bundle, escrow, wraps, attestation?, device_auth?}` → 201 `{link: LinkJSON}`. `attestation` is required for `edit`. Wraps cover exactly `versions`, including the current sealed one |
| `POST /api/relics/{id}/links/list` | `{device_auth?}` → `{links}`, revoked ones included with their signed revocation |
| `POST /api/relics/{id}/links/{linkId}/revoke` | `SignedBy + {device_auth?}` → `{link}`, idempotent |
| `POST /api/relics/{id}/links/open` | Link proof → `LinkOpenJSON` |
| `POST /api/relics/{id}/links/{linkId}/join` | Session, link proof, `{statement, link_signature, identity_signature}` → 201 |
| `POST /api/relics/{id}/levels` | `{attestation}` → `{levels}` |
| `POST /api/relics/{id}/edits` | Session, `{base_version, renderer_class, declared_size_bytes, declared_ciphertext_bytes, statement, identity_signature}` → upload grant |

- `LinkOpenJSON` = `{relic_id, link: {statement, signature, signer}, level, level_statement?, encrypted_bundle, expires_at, readable_versions, sealed_version, owner: {identity_id, kem_public_key, sig_public_key}, settings}`.
- `LinkJSON` adds `level, created_at, created_by: {kind, label}, last_opened_at, revoked_at, revocation, members, escrow`. `escrow` goes to the owner session only.
- `/versions/{v}/key`, `/mint`, `/access`, `/comments`, `/decisions/*` and `/state/*` accept the link proof. `/key` and `/recipients` also accept `device_auth`.
- `/recipients` adds `links`, with revoked ones and their signed revocations.
- `AccessRole` adds `'link'`. `me` gains `level`. `expires_at` becomes nullable on private answers.

| New code | Status | When |
|---|---|---|
| `link_not_found` | 404 | Unknown link or wrong proof |
| `link_revoked`, `link_expired` | 410 | |
| `link_limit`, `link_full` | 409 | 20 links; 50 joined editors |
| `level_required` (+ `needs`) | 403 | Caller's level is too low |
| `sharing_unavailable` | 403 | Flag off (creation only) |
| `link_publish_closed` | 409 | New old-style publish refused |
| `client_outdated` | 409 | Before a version is opened. The detail names the version to install |
| `version_moved` (+ `current_version`) | 409 | Another person published since `base_version` |

**Limits:** link open, key and mint share 600 an hour per IP. Link creation: 60 an hour per owner. Edits: 30 an hour per identity.

**Log:** new events `link_create`, `link_revoke`, `level`, `edit`. Signed-out opens write no event. They update `lastOpenedAt` at most hourly, because the log costs one read per event.

### D7. Revoking

| Action | Mechanics |
|---|---|
| **Turn off a link** | Mark the row revoked, bump `accessEpoch`, sweep its wraps. No new version, no re-encryption, no other link affected. Marking alone already refuses access, so a crash later is safe |
| **Remove a person** | Existing revocation and rekey, unchanged. New wraps include live links |
| **Lower a level** | New `access_level`. Bumps `accessEpoch`, so an edit in flight fails |

- **Why links need no rekey:** the holder already had that content, and each later version has a fresh key they never receive. Residual: later comments on the same version use a key they may have kept. Only the server's refusal protects those, until the next version.
- **Removing a person does not turn off links they may have.** The dialog must say so and list the live links.
- **Owner revocation must work with an unsealed version open.** `previous_version` is compared with `sealedVersion`, and the new version is `row.version + 1`.

### D8. Republish, rotation and edits

1. The recipient set gains every live, unexpired link. Every version already has a fresh key, so rotation is unchanged and link URLs do not change.
2. `/republish` on a private relik takes `recipients: 2` and `base_version`.
   - Without `recipients: 2`, refuse `client_outdated` when the relik has a live link or an editor-sealed version.
   - Refuse `version_moved` when a different person sealed a version after `base_version`. The client overrides with `replace_newer: true`.
3. **Editor flow:** `/edits` → upload → `/complete` with `signer_kind: 'editor'`.
   - `base_version` must equal `sealedVersion`.
   - If another version was opened within the upload window (4,500 s), refuse `version_conflict` with a retry time. The owner is never blocked this way.
   - The editor verifies the owner-signed roster and wraps to all of it. Editors can therefore see who has access, and the UI says so.
   - At commit the server rechecks edit level and `openedBy`, then stores the `authority` it relied on in the seal row.
4. **`authority`:** for a person, the owner-signed `access_level` with `edit`. For a link, the owner-signed `link_grant` (plus `access_level` if raised later) and the `link_join`. No email appears in either.
5. **Readers verify an editor seal** by checking that chain to the owner identity, that the signer ID matches its keys, and that each `at` is no later than the seal's. Old versions stay valid after the editor is removed.
6. Open comments stay open on their version. Saved values are carried by the existing carry code.

### D9. Publishing

**Machine:** the one-time approval is the standing authority. No tap to publish, republish, or make or turn off view and comment links. A tap in the browser is needed for people, levels, edit links, settings and public copies.

| Tool | Change |
|---|---|
| `relic_publish` | Private by default when the server offers it. New `link: 'view' \| 'comment'`, `link_expires_days`, `link_preview: boolean`. Returns keyless `url` plus `link: {url, link_id, level, expires_at} \| null`. `title` requires `link_preview: true`. `private: true` is accepted and changes nothing; `private: false` is refused once old publishing closes |
| `relic_create_link` (new) | `{relic_id, level: 'view'\|'comment', versions?: 'current'\|'all', expires_days?}`. `edit` returns the browser URL instead |
| `relic_revoke_link` (new) | `{relic_id, link_id}` |
| `relic_show`, `relic_list` | List links. Show a URL only for links this machine made |
| `relic_share` | `grant_url` gains `&level=` |
| `relic_republish` | Sends `recipients: 2` and `base_version`. New `replace_newer` |

- The default link level is `comment`, which matches what links do today.
- Link secrets are saved in `publish-state.json` under a new `links` bucket (0600).
- `/devices/{id}/context` returns `sharing: {links: boolean, link_publish: 'allowed'|'refused'}` for that owner. The client picks its default from it, so one release works before and after rollout.
- Skill text: publish private; make a link only when the user asks to share; a link is a credential.

**Web:** `/publish` requires an identity with PRF. The review step's current radio (`publish-view.ts:721-729`) becomes "Only me", "Anyone with the link can view" and "Anyone with the link can comment". One tap covers both, because the unlocked identity signs the link.

**Lifetime:** new clients send `lifetime: 'never'`. An absent `ttl_days` from an old client still means 30 days. Settings accept `never` on private reliks. A relik that already had an expiry gets a far-future erasure stamp, since GCS does not let that time be cleared [INFERENCE from `service.md` section 11].

**Preview:** body `link_preview: {title} | null`. Covers are accepted only while it is set.

### D10. Flags

- `RELIC_SHARING_LINKS`: empty, an address list, or `all`, parsed like `RELIC_PUBLIC_COPIES`. It gates creating links, setting levels and editing. Opening and revoking always work.
- `RELIC_LINK_PUBLISH`: `allowed` (default) or `refused`. It gates only new old-style publishes. Republishing existing ones always works.

## E. Mock

Path: `docs/plans/sharing-links/mockup.html`. Clickable, self-contained, inspected at 390 and 1440 px in light and dark.

1. **Share panel, owner:** a status line ("Only you", "3 people, 2 links"), then People, Links and Public copy sections.
2. **Create link:** level, expiry, earlier versions, then the result with Copy and the 12 words.
3. **Link row:** level menu, created by you or a named machine, last opened, joined editors, copy again (tap), turn off. Machine-made links show why edit is unavailable.
4. **People:** level per person and per invite, including "Edit after you confirm".
5. **Remove person:** lists links that still work.
6. **Turn off link:** what it does and does not take back.
7. **Reader by link:** view only; comment signed out; comment signed in; edit before and after passkey setup.
8. **Dead link:** turned off or expired, with "Request access".
9. **Upload new version:** pick, review, progress, conflict, done.
10. **Publish review:** access choice, preview toggle, lifetime.
11. **Dashboard:** access badge per relik. The revoke-machine dialog offers to turn off links that machine made, on by default.
12. **Setup:** second passkey or recovery prompt (F3).

## F. Slices

S0 to S5 land as one PR with flags off. Fix 0 lands first and S6 follows. `vw/main.ts` and `vw/private/reader.ts` belong to S2, then S6.

### Fix 0. Revoked machine
- **Files:** `vw/private/open.ts`, viewer tests.
- **Change:** accept a seal from a revoked device when its owner-signed revocation verifies and `seal.at` is earlier. Refuse otherwise. The server already refuses new seals from a revoked device.
- **Acceptance:** publish from a machine, revoke it, open the relik in a browser: it renders. A seal dated after the revocation is refused.

### M. Mock and plan
- **Agent:** `designer`.
- **Files:** `docs/plans/sharing-links/{plan.md,mockup.html}`; this spec becomes `plan.md`.
- **Acceptance:** every state in E is reachable by clicking.

### S0. Format contract (blocks S1 to S6)
- **Files:** `fmt/{private,private-wire,fragment,error-report}.ts`, new `fmt/link.ts` exported through `@relic/format/private`, format tests.
- **Change:** D1, D2, wire types, roster marks, route templates.
- **Acceptance:** frozen vectors for every derivation, bundle, escrow and statement. A bundle opened under another owner ID, relik or secret fails. A device-signed `edit` link fails verification.

### S1. Server
- **Files:** `srv/{app,store,gcsstore,config,index,problems,state,signing}.ts`, `srv/private/{access,relic,attest,publish,context,devices}.ts`, new `srv/private/{caller,links}.ts`, server tests, `deploy/terraform/**`, `deploy.yml`.
- **Change:** D3 to D7, D8 items 1 and 2, server side of D9, D10, and policy page copy.
- **From S0:** re-adding a person also records an `access_level`, which lifts an earlier block (a `grant` carries an email and is never served to link callers); the `revoke` purpose may carry one `editor_block`; `/recipients` returns blocks; link callers get `recovery: null`.
- **Non-goals:** `/edits`, old link reliks, the 200-open cap.
- **Acceptance, on both stores:**
  - Every row of the D4 table is refused one level down and allowed at its level.
  - After revoke, the next key, mint and comments calls return `link_revoked`.
  - A republish without `recipients: 2` leaves `version` unchanged.
  - A person can be revoked while a version is open.

### S2. Reader
- **Files:** `vw/main.ts`, `vw/private/{reader,open}.ts`, new `vw/private/{link-session,link-vault}.ts`, `vw/state/{client,ui}.ts`.
- **Change:**
  - Open by link reuses `readyView`'s invite path, which already works without an identity.
  - `link-session` wraps `deps.fetch` once to add the proof to this relik's API calls, so comments and state code need no credential changes.
  - The fragment is stripped. S is remembered under a separate storage prefix and forgotten on `link_revoked`.
  - Below comment level, hide comments, decisions, saving and presence.
- **Acceptance:** a signed-out browser opens a link, reloads and still reads. It signs in by code and comments as that address. A view link shows no comment controls and sends no comment request.

### S3. Owner panel
- **Files:** `vw/private/{owner-panel,share-section,direct-share,invitations-section,rekey,settings-panel,devices,dashboard-private}.ts`, new `vw/private/links-section.ts`.
- **Change:** mock states 1 to 6 and 11. The rekey roster includes links.
- **Acceptance:** create, copy again after reload, change level and turn off, each reflected in a second browser. After removing a person, an existing link still opens the new version.

### S4. Web publish
- **Files:** `vw/{publish-view,publish}.ts`, `vw/private/{publish,publish-setup,account-setup}.ts`.
- **Acceptance:** one tap publishes with a comment link that opens signed out. "Only me" gives a keyless URL that refuses a stranger. A passkey without PRF is refused with the reason, and nothing uploads.

### S5. relic-mcp
- **Files:** `mcp/{private,publish,republish,share,server,state,device,inventory}.ts`, new `mcp/links.ts`, `skills/relic/SKILL.md`, unit tests.
- **Change:** D9 tools, link verification and wrapping, and editor-seal verification, so later editor versions open.
- **Acceptance:** an approved machine publishes privately, creates a comment link and republishes with no browser. The link opens the new version. A forged or device-signed edit link gets no wrap.

### S6. Edit (after S0 to S5 merge)
- **Files:** `srv/{app,store,gcsstore}.ts`, `srv/private/{relic,links}.ts`, new `srv/private/edits.ts`, `vw/main.ts`, `vw/private/{reader,open}.ts`, new `vw/private/edit-panel.ts`.
- **Change:** `/edits`, join, editor seals and Upload new version, which the owner also gets. Edit options stay hidden until this lands.
- **Acceptance:** a person with an edit link sets up a passkey and uploads version 2. The owner, a view-link reader and the owner's machine all open it. The machine's next republish gets `version_moved`. Lowering the level mid-upload makes the seal fail.

### S7. Paths and docs (paths with S5, extended in S6)
- **Existing coverage:** `private-shares`, `direct-share`, `browser-private-publish`, `owned-publish`, `public-copy`, `settings` and `shared-state` paths, all run by `verify.yml`.
- **Blind spots:** a private relik opened signed out, levels, a republish with a live link, and an outdated client.
- **Files:** new `packages/relic-mcp/test/link-sharing-path.ts`, `verify.yml`, `docs/spec/*`, `docs/decisions.md`, `docs/frame.md`.
- **Docs must record these reversals:** the forced private profile, session-only web publishing, and private links carrying no key.

## G. Rollout

1. Merge and deploy Fix 0.
2. Merge S0 to S5 and S7 with flags off. Existing paths stay green.
3. Set `RELIC_SHARING_LINKS` to Jason's address. On production, run section I with his own reliks, and republish a linked relik with published 0.27.1 to see `client_outdated`.
4. Release relic-mcp per `docs/release.md`, by tag.
5. Merge S6 and repeat step 3 for edit.
6. Set `RELIC_SHARING_LINKS=all`.
7. Set `RELIC_LINK_PUBLISH=refused`. Old clients get the upgrade steps.

**Rollback:** turning the first flag off stops creation while live links keep working. Rolling back the server makes link opens fail closed.

## H. Review risks

Independent security review is required for S0, S1 and S6, one round covering all three.

| Slice | Check | Evidence that passes |
|---|---|---|
| S0 | S or `link_kek` reaching a log, error or server | Scan of all requests and tool output for the secret |
| S1 | A route still using role instead of facts | D4 matrix enumerated from the router, not hand-listed |
| S1 | Private rows with no expiry hitting code that assumes one | Null-expiry run through grant, invite, settings, copy and delete |
| S1 | Emails or link proofs leaking to link callers | Recorded responses contain no address below comment level |
| S5 | Wrapping to a link the owner did not authorize | Forged, expired, revoked and wrong-relik links each get no wrap |
| S6 | Editor seal accepted after downgrade | Race test on both stores |

**Accepted residuals:**
- A seal dated between two blocks of the same editor passes the client check, because the floor keeps only the latest block. The server refuses such a seal when it is made.
- Sealed names and titles are not authenticated (HPKE base mode), so a dishonest service could substitute one. Include in the security review.
- A machine's label is inside its signed certificate, so link readers' browsers receive it.
- A stolen machine key plus a dishonest service could backdate a link.
- A view-link holder with a modified browser could join presence, because the relay does not authenticate (`srv/presence.ts:50`).

**Separate work, not in scope:**
- Every relik, private included, stops after 200 opens in total, the owner's own included (`srv/app.ts:2226`).
- relic-mcp keeps raw version keys in `publish-state.json`.

## I. End-to-end check

`packages/relic-mcp/test/link-sharing-path.ts`, run by `verify.yml`, then the same steps by hand in production. The path adds the direct invitee of step 6 before step 4, and after step 4 sends the republish an installed client sends, which must answer `client_outdated`. With `RELIC_OUTDATED_MCP` naming an old relic-mcp bundle it drives that too; the published 0.27.0 was refused (the npm registry's latest; 0.27.1 is tagged but not published there).

1. An approved machine publishes. A stranger's browser is refused.
2. The machine creates a comment link and a view link. Both open signed out.
3. A reader signs in by code and comments. The view link cannot read that comment.
4. The machine republishes. Both URLs show version 2.
5. The owner turns off the comment link. Its next request is refused and the view link still works.
6. The owner removes a direct invitee. The view link opens version 3.
7. An old `#r1` link opens, takes a comment and republishes as before.
8. No server log, stored object or request contains S or a content key. A link appears in tool output only where a tool returns it.

**Come back to me if:**
- a passkey provider Jason uses returns no PRF output;
- GCS refuses the far-future erasure stamp;
- `readyView` cannot run without an identity beyond the invite case;
- 0.27.1 fails on a relik that has levels but no links.