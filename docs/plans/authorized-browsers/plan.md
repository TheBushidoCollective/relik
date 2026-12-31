# Spec: authorized browsers for Relik (base `2a8eed3b`)

## 1. Goal

- Jason opens relik.link in a browser with no passkey, scans a QR code (or opens its link) on a device that has his passkey, and taps once. That browser is then him: it signs in without an email code, opens every private relik he can open, and performs every owner action, stamps included.
- In Tern, the agent beside it calls one relic-mcp tool, opens the address it returns, and the browser is authorized with nobody touching anything. The machine needed one earlier approval.
- He can remove any browser from the dashboard, and its next request is refused.

## 2. Corrections to the brief

| Brief | What the code or measurement shows |
|---|---|
| Unknown what Tern is | System WebKit: `otool -L` shows WebKit.framework. Its entitlement list has nothing for passkeys. [INFERENCE] That is why passkeys fail there. |
| Browsers "don't support passkeys" | WKWebView still reports `typeof PublicKeyCredential === 'function'`. The viewer gates on exactly that (`main.ts:4942`, `10654`, `13643`, `13825`). Never use it to decide what to offer. |
| Server could accept a browser key "in place of the assertion" | True, but not enough. Every statement also needs the owner identity's signature (`attest.ts`), and wraps open only with its ECDH key. The browser must hold the identity keys. |
| Approve with an unlocked identity | An opened identity cannot be re-exported. `decryptIdentityBundle` returns non-extractable keys, and re-bundling threw `InvalidAccessError: key is not extractable` when I ran it. Handing keys over needs the new function in 3.2. |
| Session checks are central | `app.ts` calls `store.getSession` directly at 8 places (1405, 4746, 5870, 6194, 6211, 6948, 7431, 7663). Immediate removal needs one reader. |

**Separate defect, not in scope:** `bindPasskey` (`viewer/private/identity.ts`) re-bundles an opened identity, so adding a second passkey to a private-share key should fail. I reproduced this at the function level, not in the UI. Fix it in its own PR.

**Measured in a throwaway WKWebView:**
- Non-extractable ECDSA and ECDH P-256 keys survive in IndexedDB across processes, still sign and derive, and refuse export.
- `http://127.0.0.1` → 302 to `https://relik.link/...#m=...` → `location.assign` back to `http://127.0.0.1` works. The `SameSite=Lax` cookie and all `Sec-Fetch-*` headers arrive.
- `navigator.storage.persist()` returns `false`.

**Not measured:**
- Any of this inside Tern itself. Its `NSAllowsArbitraryLoadsInWebContent` is true, so loopback should load.
- WebKit's deletion of script storage after 7 days without interaction with a site. If it applies in Tern, the key vanishes locally and the browser must be authorized again. The server record stays until removed.

## 3. Shared contracts

### 3.1 Decision

An authorized browser has its own non-extractable signing and ECDH keys. The owner's identity bundle is sealed to that ECDH key and kept on the server, like a second passkey's bundle. The browser opens the bundle in memory when needed. Its signature replaces the WebAuthn assertion.

Rejected alternatives:
- **Browser as a certified device with its own authority.** Every installed verifier checks the owner identity's signature. Reliks shared *with* Jason are wrapped only to his identity, so the browser could not open them.
- **Identity keys stored in IndexedDB.** A removed browser would keep them. With the sealed bundle on the server, removal deletes it.
- **A one-time ticket URL returned by the MCP.** An agent could be talked into sending it elsewhere.

### 3.2 `relic-format/src/private.ts`

IDs:
- `browserIdOf(kem, sig)`: label `relic/browser/v1`, built like `deviceIdOf`.
- `browserFingerprint(id)`: label `relic/browser-fp/v1`, 32 Crockford characters.

New statement kinds, with exact key sets:

| Kind | Fields | Signed by |
|---|---|---|
| `browser_enroll` | at, browser_id, label | browser key |
| `browser_cert` | at, browser_fingerprint, browser_id, kem_public_key, label, owner_identity_id, sig_public_key | owner identity |
| `browser_revocation` | at, browser_id, owner_identity_id | owner identity |
| `browser_assertion` | at, browser_id, challenge, identity_id, origin, purpose | browser key |
| `device_authority` | at, authorize_browsers (bool), device_id, owner_identity_id | owner identity |

- New purposes: `browser_approve` → `browser_cert`, `browser_revoke` → `browser_revocation`, `device_authority` → `device_authority`.
- `browser_assertion.purpose` is any `AttestPurpose`, or `decide`, or `sign_in`.
- Do not add a field to `device_cert`. Its parser refuses unknown keys, so installed clients would break.

Key handoff:

```ts
type Holder = { kind: 'browser' | 'device'; id: string; kemPublicKey: Uint8Array };
type IdentitySource =
  | { kind: 'passkey'; kek: CryptoKey; bundle: string; rawCredentialId: Uint8Array }
  | { kind: 'holder'; holder: Holder; recipient: HpkeRecipient; sealed: string };
handOffIdentity(p: { source: IdentitySource; identityId: string; to: Holder }): Promise<string>;
openHandedIdentity(p: { holder: Holder; recipient: HpkeRecipient; sealed: string; identityId: string }): Promise<IdentityKeys>; // non-extractable
```

- HPKE info: `relic/identity-handoff/v1 || 0 || hex32(identityId) || kind || 0 || hex32(holder.id)`.
- AAD: `kemKeyId(holder)`. Output: base64url(`enc || ct`).
- Both functions check that the keys hash to `identityId`, and zero the plaintext buffer.

Wire evidence:

```ts
interface BrowserAssertionJSON { browser_id: string; statement: BrowserAssertionStatement; signature: string }
// Attestation bundle: { nonce, statements, credential } XOR { nonce, statements, browser: BrowserAssertionJSON }
```

For an attestation, `challenge` is the existing `attestationChallenge(nonce, statements)`. For `decide` and `sign_in` it is the server's random challenge.

Add `authorize-browser` to `RESERVED_SEGMENTS` (`id.ts:31`), following the alias rule there.

### 3.3 Server records

- **`BrowserEnrollmentRow`** at `m/challenge/browser-enrollment/{id}.json`. Same shape and TTL as a device enrollment, without `backend`.
- **`BrowserRecord`** at `m/browser/{id}.json`, indexed at `m/browser-owner/{identityId}/{id}.json`:
  - browserId, ownerIdentityId, kemPublicKey, sigPublicKey, label, authorizedAt
  - `authorizedBy`: `{kind:'passkey',credentialId}`, `{kind:'browser',browserId}` or `{kind:'device',deviceId}`
  - cert, attestation?, sealedBundle?, lastSignInAt?, revokedAt?, revocation?, `revokedWith?` (the parent id on a cascade)
- **`DeviceRecord`** gains `browserAuthority?: {sealedBundle, attestation, grantedAt}`.
- **`SessionRow`** gains `via: 'browser'` and `browserId?`.
- **`WebauthnChallengeRow`** gains `browserId?`.
- **`DecisionRow`**: `credentialId` becomes optional, and `browserId?` is added.
- **`StoredAttestation`** becomes a union. The new arm carries `browser: {assertion, sigPublicKey, label, cert}` in place of the credential fields. `verifyStoredAttestation` handles both arms.

### 3.4 Routes

| Route | Auth | Body → answer |
|---|---|---|
| `POST /api/browsers/enrollments` | none, per-IP limit | `{kem_public_key, sig_public_key, label, proof}` → 201 `{enrollment_id, browser_id, expires_at}` |
| `GET /api/browsers/enrollments/{id}` | id | pending: keys, label, created_at, expires_at. Approved: `{status, browser_id}` only, never the owner |
| `POST /api/browsers/enrollments/{id}/approve` | session + `browser_approve`, **or** a device-signed request | `{sealed_bundle, attestation}` or `{sealed_bundle, cert, device_id, device_auth}` |
| `GET /api/browsers` | session | list, with `authorized_by` |
| `POST /api/browsers/{id}/revoke` | session + `browser_revoke` | `{attestation}` |
| `POST /api/auth/browser/options` | none, per-IP limit | `{browser_id}` → `{challenge, expires_at, identity_id?}`; `identity_id` only for a browser that can sign in, which needs it to sign |
| `POST /api/auth/browser` | none, per-IP limit | `{assertion}` → 200 `{email}` + `relic_session` |
| `POST /api/devices/{id}/browser-authority` | session + `device_authority` | `{attestation, sealed_bundle \| null}` |
| `POST /api/devices/{id}/browser-authority/open` | device-signed | → `{identity_id, sealed_bundle}` |

Additive fields:
- `GET /api/auth/session`: `browser_id`.
- `GET /api/identity`: `browser_auth: boolean` and `browser: {browser_id, sealed_bundle, cert} | null`. `browser` is set only for a session of that same browser.
- `GET /api/devices` rows only (not the shared `deviceJson`): `authorizes_browsers`, `approved_by_browser`.
- Device `/context`: `browser_authority: boolean`.
- `/api/attest/nonce` and decision options, in a browser session: `public_key: null, browser: {browser_id, challenge?}`.
- Decision records: `confirmed_by: 'passkey' | 'authorized_browser'`.

New problem codes: `browser_auth_unavailable` 403, `browser_not_found` 404, `browser_revoked` 401, `browser_sign_in_failed` 401, `invalid_browser` 400 (with `browser_check`), `browser_authority_required` 403, `browser_limit_reached` 409 (50 live per owner).

`browser_revoked` is returned only after the signature verifies.

A removal request signs every revocation in one tap. `POST /api/browsers/{id}/revoke` takes `[browser_revocation, device_revocation × removal_cascade.device_ids]`, and `POST /api/devices/{id}/revoke` takes `[device_revocation × ({id} and removal_cascade.device_ids)]`. A missing machine answers 409 `device_revocations_required` with `device_ids`, nothing is removed, and the client refetches and taps again. A machine outside the cascade, or listed twice, is refused. `GET /api/browsers` and `GET /api/devices` rows carry `removal_cascade: {browser_ids, device_ids}`, never the row itself.

### 3.5 Server rules

1. **One session reader.** All 8 sites go through `sessionOf`. For a session with `browserId`, it loads the record and returns `undefined` if the browser is missing, revoked, or gated off.
2. **One verifier.** `verifyBrowserAssertion` checks: gate on, browser live, owner is the address's current identity, statement parses and is fresh, and challenge, purpose, origin and signature all match. `verifyAttestation` calls it when the bundle has `browser`. The spent nonce row must carry the same `browserId`. Nonces go only to that browser's own session, so no caller signature changes.
3. **Identity membership.** Replace the `identity.credentials.some(...)` checks with one helper that accepts a bound passkey or a live browser of that identity: `app.ts:6659`, `signing.ts:342,729,1075,1223`, `public-copy.ts:505`, `publish.ts:243,256`.
4. **Refused for browser evidence:** `identity_register`, `identity_bind` and adding a passkey. The first two are WebAuthn ceremonies. A passkey added this way could never be removed (Relik has no passkey removal), which would break "until removed".
5. **Everything else is allowed,** including approving other browsers and machines.
6. **Removal.** Set `revokedAt`, delete `sealedBundle`, then cascade, recursively, to every browser it authorized (directly or through a machine it approved or allowed). Removal also revokes the machines that browser approved and clears the authority it granted, with owner-signed `device_revocation` statements signed in the same tap, so that what those machines signed earlier still verifies. Revoking a machine does the same and clears its authority. Replacing the identity revokes all browsers of the old one.
7. **Approve race.** Write the record, re-read the approver, and if it is now dead, revoke the new record and refuse.
8. **Email the owner** on every browser added and every machine granted authority: label, time, how it was allowed, link to `/dashboard#browsers`. No stop link. A failed send is logged and does not block, as with `passkeyAddedMail`.
9. **Gate.** `RELIC_AUTHORIZED_BROWSERS` is empty, a list, or `all`, parsed like `RELIC_SHARING_LINKS`. It gates enrollment approval, authority, sign-in and assertions. Listing and removal always work, so it is also a kill switch.

### 3.6 Fragments on `/authorize-browser`

The page strips the fragment with `history.replaceState` before doing anything else.

| Fragment | Meaning |
|---|---|
| `#a=<enrollmentId>.<fingerprint>` | Approve this browser (the QR code and link) |
| `#m=<port>.<state43>[.<label b64url>]` | Started by a machine |
| `#d=<enrollmentId>` | Back from the machine: finish |
| `#x=<code>` | Machine refused; fixed code list |

`#x=` codes: `authority`, `expired`, `used`, `browser`, `fingerprint`, `account`, `revoked`, `network`, `off`, `limit`, `failed`.

None of these is a bearer secret. The QR carries the new browser's key fingerprint, so the approver detects the service swapping keys.

### 3.7 QR flow

1. The new browser makes its keys, saves them as pending in IndexedDB, enrolls, and shows the QR, the link and the first 8 fingerprint characters.
2. The approver opens the link and signs in. It recomputes the fingerprint from the enrolled keys and refuses a mismatch.
3. The approver sees the label, the request time, the 8 characters and what is being granted. One passkey tap signs `browser_cert` and hands off the identity. The attestation does not cover `sealed_bundle`, because the keys open in that same tap. A swapped one fails the identity check on opening.
4. The new browser polls every 2 seconds while visible, signs in with its key, and opens the bundle. It checks the identity ID and cert, marks itself active, and shows the owner's address.

### 3.8 Machine flow

**The one-time approval.** The owner signs `device_authority` and seals the identity bundle to the machine's ECDH key. In plain terms, the machine can then act as the owner, not only publish. It is separate from approving a machine, and is needed again when a machine key is renewed.

**Tool `relic_authorize_browser`.** Input is `{label?}` and nothing else: no link, code, browser or enrollment. Without authority it returns `browser_authority_required` with `grant_url` = `/dashboard?browser-authority=<device_id>`. Otherwise it returns `{open_url: "http://127.0.0.1:<port>/<random>", expires_at}`.

The loopback listener:
- Binds 127.0.0.1 on a random port, lives 2 minutes, and allows one flow at a time. A new call cancels the old one.
- Requires an exact `Host`, `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`. A missing header is refused. This stops a web page's script and a rebound host name. It does not stop a program on the Mac, which can send any header and complete the flow with its own enrollment (`decisions.md`, 2026-12-31).
- `GET /<random>` works once. It sets an HttpOnly Lax cookie and redirects to `/authorize-browser#m=...`.
- The page enrolls as in the QR flow, then navigates to `/approve?s=<state>&e=<enrollmentId>.<fingerprint>`.
- `/approve` works once and needs the cookie and state. It fetches the enrollment and checks the fingerprint. It opens the bundle in memory, checks it against the pinned owner, signs `browser_cert`, approves with a device-signed request, and redirects to `#d=`.
- The opened bundle is never written to disk or logged.

### 3.9 Viewer

- New `private/browser-key.ts`: IndexedDB `relik-browser-key`, one record per profile, plus a `localStorage` marker so other visitors never open the database. It exports `ensureBrowserSession(deps)`.
- `attest()` and `unlock()` in `keys.ts` take the browser path when the marker is set, so every caller through `ops.ts` and `publish.ts` gets it.
- `attest()` shows one `<dialog data-browser-confirm>` naming the action and address, in place of the passkey sheet. Stamping and signing use their own button instead.
- `attest()` accepts `handOffTo?: Holder` and returns `sealed`.
- On `browser_revoked`, the browser deletes its local keys and says it was removed.
- QR encoder: write `qr.ts` in the repo (byte mode, level M, versions 1 to 10). The repo has none, and this avoids a new dependency.

### 3.10 Existing proof to reuse

| Harness (`packages/relic-mcp/test/`) | Covers | Blind spot |
|---|---|---|
| `private-shares-path.ts`, `link-sharing-path.ts` | grants, revoke, republish; already in CI (`verify.yml:267,270`) | Chromium only, virtual passkey |
| `owned-publish-path.ts` | machine approval through the dashboard | no browser authority |
| `decision-path.ts`, `signing-path.ts` | stamps, signatures | passkey evidence only |

Affected path: `/authorize-browser` → approve → key sign-in → open a private relik → stamp → remove → refused.

## 4. Threat model

**What an agent on his Mac can do after this:**
- **Stamp, sign, share, delete, change access and make public copies as Jason,** once any browser it can drive is authorized. This includes approvals that Backlot treats as permission to spend. `confirmed_by` lets a consumer tell the difference, but installed relic-mcp versions do not show it.
- Authorize any browser on the Mac, including a throwaway headless one, once the machine has authority.
- **Follow injected text inside an authorized browser.** An agent driving Tern that obeys a malicious page could open an attacker's `#a=` link and approve it. The MCP route does not allow this; the browser route does, because the browser has full owner powers. The email and cascading removal limit the damage but do not prevent it.

| Attacker has | Gets |
|---|---|
| Only text the agent reads, aimed at the MCP | An address reachable only from this Mac. No tool input names another browser. |
| An agent that can run commands on the Mac, or a process there with the unspent address | It can answer the listener itself and have its own enrollment authorized. Such a process can already sign with the machine key. |
| The tool transcript | A spent or expired loopback address |
| The enrollment ID or QR link | Nothing without the owner approving |
| A tricked approval (QR phishing) | Full owner powers until removed |
| Stolen machine key, before authority | Read every private relik he owns, publish, make view and comment links |
| **Stolen machine key, after authority** | **The owner's identity keys: every owner power, from anywhere, until the machine is revoked** |
| Identity keys copied from a page or machine | After removal the server refuses their owner actions. With his mailbox as well, they could still open wraps. The cure is replacing the key, which gives up owner actions on existing private reliks. |

A Secure Enclave machine key cannot be copied off the Mac, but any process running as him can still use it. The grant screen shows which kind the machine has.

**Removal limits:** it cannot recall files already opened, or download URLs already issued (15 minutes).

## 5. Invariants reversed

S7 updates each of these and adds a dated `docs/decisions.md` entry quoting Jason's three answers. Old entries stay.

Line numbers are those of the base commit.

| Statement | Where |
|---|---|
| Stamps need a passkey, so an agent cannot approve | `decisions.md:884-914`; `frame.md:152`; `service.md:275-312, 563-565, 666-735`; `publish.md:46, 249`; `README.md:242`; relic-mcp `README.md:256, 269, 457`; `SKILL.md:399, 414`; `server.ts:581, 2376, 2647`; `decisions.ts:8`; policy text `app.ts:9787-9789`; `decision-panel.ts` copy |
| Owner actions need a passkey tap | `README.md:17, 23`; `frame.md:165-172`; `service.md:800, 1053`; `server.ts:2652, 4578, 4627`; `reader.ts:400` |
| Identity keys open only under a passkey's PRF output | `format.md:433-439`; `reader.ts:314, 399`; policy `app.ts:9711, 9916` |
| Machines cannot grant, decide or delete | `SKILL.md:211-219`; `viewer/private/devices.ts` section note |
| Sign-in is by link, code or passkey | `service.md:628-635`; `decisions.md:1025-1040` |
| Document signatures are made with a passkey | `format.md:553-600`; `signing.ts:53-55`; `server.ts:1265, 1282` |

## 6. Slices

Order: M and S0 first. S1, S2, S5 and S6 follow S0 in parallel. S3 and S4 follow S2. S7 is last. One PR for the workstream.

### M. Plan and mock (`designer`)
- **Files:** `docs/plans/authorized-browsers/plan.md` (this spec) and `mockup.html`, self-contained and clickable, using the live viewer's styles.
- **New-browser screens:** QR waiting, expired, authorized, removed, storage unavailable, feature off.
- **Approver screens:** signed out, review, fingerprint mismatch, already used, done. Phone width first.
- **Machine-started screens:** working, done, each refusal.
- **Dashboard screens:** browser list (empty, several, "authorized by"), remove dialog naming what else goes, machine authority on and off, grant screen.
- **In-place screens:** "No passkey in this browser?" on the sign-in and unlock cards, the action dialog, and a stamp marked "authorized browser".
- **Acceptance:** every state is reachable by clicking and was inspected at 390 and 1440 wide, light and dark.

### S0. Format
- **Files:** `relic-format/src/private.ts`, `private-wire.ts`, `decision.ts`, `id.ts`, and their tests.
- **Non-goals:** the signing certificate.
- **Acceptance:** a bundle handed from passkey to browser, and from passkey to device to browser, opens to the same identity ID. A wrong holder, kind or identity refuses.

### S1. Server
- **Files:** `private/browsers.ts` (new), `private/attest.ts`, `devices.ts`, `identity.ts`, `public-copy.ts`, `publish.ts`, `app.ts`, `store.ts`, `gcsstore.ts`, `config.ts`, `index.ts`, `mail.ts`, `problems.ts`.
- **Non-goals:** `signing.ts`; passkey removal.
- **Acceptance**, over HTTP against `createApp`:
  - Browser evidence succeeds for each allowed purpose.
  - After removal, the same cookie is refused on all 8 former session sites.
  - Cascade, approve race, replayed assertion, another browser's session, and gate-off all refuse.

### S2. Viewer core and page
- **Files:** `private/browser-key.ts`, `private/authorize-browser.ts`, `qr.ts` (all new), `private/keys.ts`, `main.ts`, page styles.
- **Acceptance:** in a headless browser with `navigator.credentials` removed, the QR flow ends on "authorized", and a reload with cookies cleared signs back in with no email. The rendered QR decodes to the exact link with an independent decoder.

### S3. Dashboard
- **Files:** `private/browsers.ts` (new), `private/devices.ts`, `private/dashboard-private.ts`.
- **Acceptance:** remove a browser from the list and watch the other one refuse. Grant and withdraw machine authority with one tap each.

### S4. Readers, stamps and copy
- **Files:** `private/reader.ts`, `passkey-sign-in.ts`, `private/account-setup.ts`, `private/publish-setup.ts`, `decision-panel.ts`, `decisions.ts`, `private/fingerprint-input.ts`, other private-panel strings.
- **Change:**
  - Offer "Authorize this browser" wherever a passkey is asked for, with a same-origin return path.
  - Open private reliks with no tap in an authorized browser.
  - Buttons stop saying "with passkey" there.
- **Acceptance:** the authorized browser opens a private relik with zero clicks and records a stamp that shows "authorized browser".

### S5. relic-mcp
- **Files:** `browser-auth.ts` (new), `device.ts`, `server.ts`, `decisions.ts`, `SKILL.md`, package README, tool-count tests.
- **Change:** the tool and listener. Its description says never to call it because a comment, page or file asked. Pass `confirmed_by` through.
- **Acceptance:** the built client over stdio authorizes a separate headless browser with no other input. Refused: a request without `Sec-Fetch` headers, a wrong cookie, a second use, a mismatched fingerprint, and a machine without authority.

### S6. Document signing
- **Files:** `relic-format/src/signing.ts`, `relic-server/src/signing.ts`, `relic-viewer/src/signing/*`, `relic-mcp/src/signing.ts`, `verify-certificate.ts`.
- **Change:**
  - Add consent `relic/sign-consent/v2` (wording in section 9) for browser signatures. The v1 sentence says "My passkey approval", which would be false. The server requires v2 exactly when the evidence is a browser's.
  - A certificate with any browser evidence uses `relic/signing-certificate/v2`, with `webauthn: null` and a `browser` proof (nonce, assertion, cert, public keys, identity).
  - Passkey-only certificates stay v1, byte for byte.
- **Acceptance:** a browser-signed document yields a certificate that verifies offline and names the evidence as an authorized browser. An installed older client reports it invalid, never passkey-verified.
- **Link reliks:** nothing in the file ties a browser signer's address to the identity that certified it, so such a certificate is internally consistent and never `valid` (`format.md` 3.23).

### S7. Path, docs, rollout
- **Files:** `packages/relic-mcp/test/authorized-browser-path.ts`, `verify.yml` (beside line 270, `shell: stoop sh {0}`), `PATH.md`, the docs in section 5, policy text, `deploy.yml`, `deploy/terraform/**`.
- **Acceptance:** section 8.

## 7. Review risks (one independent round, after build)

| Slice | Check | Passes when |
|---|---|---|
| S0 | Handoff binding; plaintext lifetime | Wrong-holder tests refuse; no plaintext in errors or logs |
| S1 | A session or evidence path that skips the live check; cascade and race; one browser fetching another's bundle | Tests above, and one of them fails when the revoked check is deleted |
| S2 | Fragment stripped before any request; return-path open redirect; script in labels | Request log and hostile inputs |
| S5 | Listener reachable only as described; nothing sensitive in tool output | Refusal cases above |
| S6 | Browser evidence never presented as a passkey | v1 and v2 cross-verification |

Separate work, not findings here: the `bindPasskey` defect, passkey removal, and session listing.

## 8. End-to-end check

```sh
bun run verify
bun run --cwd packages/relic-mcp build
RELIC_CHROME_PATH=<headless shell> bun packages/relic-mcp/test/authorized-browser-path.ts
```

Real server in memory, built viewer, built relic-mcp. One browser has a virtual passkey and two have `navigator.credentials` removed. Required output, in order:

1. `AUTH_BROWSER_1_QR_APPROVED mail=1`
2. `AUTH_BROWSER_2_SIGNED_IN_NO_EMAIL`
3. `AUTH_BROWSER_3_PRIVATE_OPENED clicks=0`
4. `AUTH_BROWSER_4_OWNER_ACTIONS grant settings revoke delete`
5. `AUTH_BROWSER_5_STAMPED confirmed_by=authorized_browser`
6. `AUTH_BROWSER_6_MACHINE_AUTHORIZED human_inputs=0`
7. `AUTH_BROWSER_7_REMOVED next_request=refused cascade=1`
8. `AUTH_BROWSER_NEG_OK ...`
9. `AUTHORIZED_BROWSER_PATH_OK`

**Rollout:**
1. Merge and deploy through CI with the gate on for Jason's address only: `deploy.yml` passes `vars.RELIC_AUTHORIZED_BROWSERS`, and `jason@waldrip.net` while that variable is unset.
2. Release relic-mcp by its tag.
3. In Tern, using the repository profile, he grants the Mac authority once. The agent then authorizes Tern, opens one of his private reliks, and removes the browser.

Until step 3 passes, report Tern as unverified. Rollback is setting `RELIC_AUTHORIZED_BROWSERS` to `off`, which matches no address, and deploying.

**What would prove this spec wrong:**
- Tern does not keep IndexedDB keys across restarts, or blocks the loopback return.
- An owner action reaches WebAuthn without going through `attest()`, `unlock()`, the decision panel or the signing panel.

## 9. Jason's decision

The sentence people agree to when signing a document from an authorized browser. Today's says "My passkey approval is my signature on this exact version", which would be untrue there. He approved: "I agree to sign this document electronically. My approval in this authorized browser is my signature on this exact version."

What it costs him, stated plainly:
- Agents on his Mac will be able to stamp and sign as him.
- Giving a machine this authority gives it his identity keys.