# Owned publishing: dispatch-ready spec

I read the code at `08002a0a` and ran nothing. Claims without a citation are design. I opened no PR and changed no files.

## 1. Goal

- An unidentified request to `POST /api/grant` or `POST /api/relics/{id}/republish` gets `401 publish_identity_required`. No row, version or upload URL is created.
- A publish from an enrolled machine succeeds with no tap, and the relik appears under that owner's dashboard.
- A web publish needs a signed-in session and records that person as owner.
- Old reliks still open, comment and decide exactly as before.

## 2. Corrections to the brief

1. **New owners cannot enroll today. This blocks the rollout.**
   - The approval link goes to `/dashboard?approve-device=…`, but a person with no identity only gets "Set up a private-share key first." (`viewer/src/private/fingerprint-input.ts`, `keys.ts:607`).
   - The dashboard offers no setup. It says "Open a private relik shared with you to set one up" (`dashboard-private.ts`, `render`).
   - The sign-in email also returns to plain `/dashboard`, which drops the enrollment (`main.ts:13443`, `:13630`).
2. **An enrolled machine can never renew.**
   - Certificates last at most 365 days (`config.ts:347`).
   - `enrollDevice` refuses whenever an owner is pinned (`mcp/src/device.ts`, `device_already_enrolled`). An expired or revoked machine would be locked out of all publishing.
3. **`ownerEmail` cannot stand for ownership.** Any caller can set it to any address the service has verified (`app.ts:2411-2428`). Ownership needs a new field.
4. **Private republish is token-only today.** `republishRoute` checks only the publish token before issuing an upload URL. The device signature comes later, at the seal.
5. **Production smoke does not publish.** `deploy-smoke.sh` sends GETs only, and `deploy-smoke-path.ts` rejects any POST. No CI deploy credential is needed.
6. **Web private publishing already meets the rule** through `owner_attestation` (`checkOwnerPublish`). Leave it unchanged.

## 3. Shared contracts

### 3.1 Enforcement point

New module `packages/relic-server/src/private/publisher.ts`:

```ts
type Publisher =
  | { kind: 'device'; identity: IdentityRecord; deviceId: string }
  | { kind: 'session'; email: string; identity?: IdentityRecord };

verifyPublisher(env, { request, body, session?, allowSession }): Promise<Publisher> // throws ProblemError
```

- **`grant()`, link reliks:** call it after all metadata checks, beside the existing private branch and before `createRelic`. `allowSession: true`.
- **`grant()`, private reliks:** unchanged (`checkPrivatePublish`, `checkOwnerPublish`).
- **`republish()`:** call it after the token and metadata checks, immediately before `beginVersion`. `allowSession: false`. This covers link and private, because `republishRoute` calls `republish`.
- **Not gated:** `complete` and `cover`, since neither can mint an upload URL. The attested revoke/rekey and `upload-grant` routes already verify the owner.

### 3.2 Request evidence

- **Device:** `device_auth: {device_id, nonce, at, signature}` over the existing `device_request` statement.
  - It covers the method, `new URL(request.url).pathname`, and the SHA-256 of `canonicalJson(body without device_auth)`.
  - Reuse `verifyDeviceRequest`. Turn a `canonicalJson` `TypeError` into `invalid_device`.
  - The nonce is fresh per attempt. No new statement kind.
- **Session (web):** a live `relic_session` cookie, `Origin` equal to the service origin, and a JSON content type. A wrong origin counts as no evidence.
- `device_auth` wins if both are present.
- **Rejected: a passkey tap on every web link publish.** Non-PRF passkeys would need the session fallback anyway, so the tap would enforce nothing.

### 3.3 Refusals

| Code | Status | When |
|---|---|---|
| `publish_identity_required` (new) | 401 | No usable evidence |
| `device_not_found`, `device_revoked` (`expired`), `invalid_device` (`stale`, `signature`, `replay`) | existing | Bad device evidence |
| `device_revoked`, `device_check: 'owner_replaced'` | 403 | The device's owner identity is retired |
| `owner_required` | 403 | Valid token, but the relik belongs to someone else |

Old clients print the server's `detail` verbatim (`ServerRefusal`), so it must carry the full steps:

> Publishing needs a verified owner. Nothing was uploaded. In relic-mcp: 1. Update the Relik plugin, or use relic-mcp 0.26.0 or later, and restart your agent. If this machine is already approved, that is all. 2. Otherwise call relic_enroll_device and open the link it returns. 3. Sign in, set up your passkey if asked, type the device fingerprint and approve. 4. Call relic_confirm_device with the owner fingerprint shown. You do this once per machine. In a browser, sign in on the publish page.

`owner_required` detail:

> This relik belongs to a different owner than the one this machine is approved for. Nothing was uploaded.

Never name the other owner.

### 3.4 Owner representation

| Publisher | Stored | Can do |
|---|---|---|
| Enrolled device | `ownerIdentityId` and owned index | Everything an owner can do now |
| Web session, address has an identity | Same | Same; each management action still needs the passkey |
| Web session, no identity (email code, or passkey without PRF) | New `ownerAddress` (normalized), index `m/owner-address/{sha256(address)}/{relicId}.json` | Recorded as owner; `owned_by_me: true`, `manage: false` |

- **Claiming:** when `registerIdentity` succeeds, move every row whose `ownerAddress` matches to `ownerIdentityId`.
  - A claim failure is logged and never fails registration.
  - `GET /api/identity/relics` runs the same idempotent claim as the retry.
- **Someone who never gets a PRF-capable passkey** stays the recorded owner but cannot change settings, sign or delete. The UI offers a compatible passkey, and the abuse form remains.
- **Store methods:** `putAddressOwned`, `listAddressOwned`, `deleteAddressOwned`, in both stores.
- `ownerEmail` keeps its current meaning, a notification address.

### 3.5 Who may republish (valid token, device identity D)

| Current owner | Result |
|---|---|
| D | Allowed |
| None | Allowed; binds D |
| `ownerAddress` equals D's address | Allowed; binds D, clears `ownerAddress` |
| Retired identity at D's address, link relik | Allowed; rebinds to D |
| Retired identity, private relik | `owner_required`, as today |
| Anyone else | `owner_required` |

- The bind happens inside `beginVersion`'s compare-and-swap, as a new last parameter `ownerBinding?: {ownerIdentityId, replaces?}`.
- `putOwnedRelic` runs on every verified publish, before the upload URL is returned, so a lost index heals.

### 3.6 Response and flag

- Grant (link) and republish responses add `owner: {email, managed: boolean} | null`, plus `owner_check: <code>` when evidence was presented but unusable with the flag off.
- `RelicConfig.publishIdentity: 'off' | 'required'`, default `'off'`.
- Env `RELIC_PUBLISH_IDENTITY`: empty or `off`, or `required`. Any other value fails boot.
- **Off:** evidence is verified and ownership recorded when good. Failures never block. An unowned publish logs one line with only the client name, so remaining old clients can be counted.
- No capability field on `/api/challenge`. The server's refusal is the single source of truth.

### 3.7 Existing proof and its gap

- **Existing:** `verify.yml` runs about 28 browser and MCP paths against in-memory servers. `private-shares-path.ts` covers enrollment, but only for an owner who already has an identity.
- **Blind spots:** first-time enrollment, renewal, and any refusal of link publishing. One new path covers these.

## 4. Slices

S1 to S6 ship as one PR with the flag off. S1, S2, S3, S5 and S6 run in parallel against section 3. S4 needs S1 to S3.

### S1. Server
- **Files:**
  - `packages/relic-server/src/{app,config,index,problems,store,gcsstore}.ts`
  - `src/private/{publisher,identity,devices,relic}.ts`
  - `packages/relic-server/test/**`
- **Change:** section 3, plus:
  - `operatorDelete` and `deleteRelic` remove both owner indexes for every relik. Today takedown clears the index for private ones only (`app.ts:4665`).
  - `GET /api/identity/relics` returns `waiting: <count>` when the caller has no identity.
  - `/policy` and landing copy in `app.ts`:
    - We store the verified address or identity of who published each new relik.
    - The web page needs sign-in.
    - Nothing about your file is sent until you confirm.
    - Reading still needs no account.
    - First publish from a machine needs a one-time approval.
- **Non-goals:** per-owner rate limits, web republish, takedown notices, private grant changes.
- **Acceptance:** with `required`, an unsigned grant returns 401 and `getRelic(id)` is undefined. An unsigned republish leaves `version` unchanged. Each 3.5 row passes on both stores. With `off`, the unsigned grant succeeds.

### S2. relic-mcp
- **Files:**
  - `packages/relic-mcp/src/{device,publish,republish,private,server}.ts`
  - Its existing unit tests, `skills/relic/SKILL.md`, `README.md`
  - Version 0.26.0 at `package.json:3` and `mcp-servers.json:7,10`
- **Change:**
  - Extract `signDeviceRequest` from `fetchDeviceContext`. Sign link grants (per collision retry), link republishes and private republishes.
  - If local signing fails, send unsigned. If the server then refuses, report the local error.
  - Skip `autoBindOwner` when the response carries `owner`. Keep it otherwise, along with `bindAllPublished`.
  - `relic_enroll_device` takes `replace: true`. The new key sits in a `renewal` slot, and the old device keeps working until `relic_confirm_device` swaps it.
  - Refusals add state-specific steps: not enrolled, approval pending (with its URL), expired or revoked (`replace: true`), clock more than 5 minutes off.
  - Within 30 days of `not_after`, publish output names the date and the renewal call.
  - Rewrite handshake rule 11: enrollment is required for all publishing. Respect any length test on `INSTRUCTIONS`.
- **Acceptance:** an enrolled machine publishes and republishes with no prompt against `required`. An unenrolled one gets the numbered steps and makes no upload request. An expired device recovers through `replace: true`.

### S3. Viewer
- **Files:**
  - `packages/relic-viewer/src/{publish,publish-view,main}.ts`, `publish-view.css`
  - `src/private/{publish-setup,dashboard-private,devices}.ts`
  - New `src/private/account-setup.ts`
  - Viewer tests
- **Change:** move the sign-in and identity-setup controls out of `publish-setup.ts` into `account-setup.ts`. Use them in the publish review, the dashboard's no-identity section and the approval flow. Both `return_to` values keep `approve-device`.
- **Publish review states (link mode):**
  1. Checking: publish disabled.
  2. Signed out: "Sign in to publish. This relik will be recorded as yours." Passkey first, then email code. The chosen file is kept.
  3. Signed in: "Publishing as a@b.c", with "Use a different address".
  4. Session check failed: retry.
  5. Session expired at publish: back to state 2, file and options kept.
  6. Done, `managed: false`: "Set up your passkey to manage this relik", linking `/dashboard`.
- The web page requires sign-in as soon as it deploys, regardless of the flag.
- **Mock:** none needed. These are existing components on existing surfaces.
- **Acceptance:** a person with no account opens an approval link, signs in, creates a passkey, sets up their key and approves, without losing the enrollment. Load it at 390 and 1440 px and look.

### S4. Paths and test migration
- **Files:**
  - New `packages/relic-mcp/test/owned-publish-path.ts` and `test/enrolled-device.ts`
  - `browser-publish-path.ts`, `browser-private-publish-path.ts`, `private-shares-path.ts`, `settings-path.ts`
  - `*-live-probe.ts`, `.github/workflows/verify.yml`
- **Change:**
  - `enrolled-device.ts` seeds an identity and device, reusing `private-fixtures.ts`.
  - The four existing paths run with `required`.
  - `browser-publish-path` step 2 now allows only `/api/auth/*` and `/api/identity` requests before confirm, none containing the filename.
  - Every other harness (about 90 files call `createApp`) stays on `'off'`, because it tests viewing, not publishing.
  - Live probes that publish from throwaway state must pass through `RELIC_DEVICE_KEYS`. Otherwise they fail after the flip.
- **Acceptance:** section 6.

### S5. Flag wiring
- **Files:** `.github/workflows/deploy.yml`, `deploy/terraform/{variables,module.relic}.tf`, `deploy/terraform/modules/relic/{variables,module.service}.tf`, and the "no accounts by design" comment in the `cloud-run-service` module.
- **Change:** mirror `RELIC_PUBLIC_COPIES` with `RELIC_PUBLISH_IDENTITY`, plus a Terraform validation block.
- **Acceptance:** the plan shows only the new env value.

### S6. Docs
- `docs/plans/owned-publish/plan.md`: this spec.
- `docs/frame.md:139`: reverse "Publishing and opening a public relic stay anonymous: no publish, republish… carries an identity". Opening stays anonymous. Record the cost: the operator now learns who published each relik.
- `docs/frame.md:154`: the publish token is necessary but no longer sufficient.
- `docs/decisions.md`: a dated entry quoting Jason, with the 3.4 and 3.5 choices.
- `docs/preconditions.md:81`, `docs/design/{operations,storage,topology}.md`, and the no-accounts knowledge note: amend the premise.
- `docs/spec/service.md` (1.1, 9.4, 10.1), `docs/spec/publish.md` (sections 2 and 3), `PATH.md`, `README.md`.

### S7. Rollout (delivery owner, in order)
1. Merge with the flag off. Confirm the live revision.
2. Push tag `relic-mcp-v0.26.0` at the merged commit. `dispatch-mcp-release` starts the OIDC publish. Never dispatch `publish-mcp.yml` by hand. If `main` moves first, admission fails, so re-tag.
3. Update the installed plugin on Jason's machines. Confirm a signed publish returns `owner.managed: true`.
4. Read the unowned-publish log lines to see which client versions remain.
5. Set `RELIC_PUBLISH_IDENTITY=required` and run the deploy workflow on main.
6. Prove it with section 6, step 5.

### S8. Flag removal (second PR, after the production proof)
- `index.ts` sets `publishIdentity: 'required'` as a literal. Remove the env, Terraform and workflow wiring.
- `assertConfig` throws on `'off'` when `NODE_ENV=production`. The test seam stays, so harnesses do not change.

## 5. Review risks

One independent security review round covers S1 to S3 together.

| Slice | Check | Passing evidence |
|---|---|---|
| S1 | A republish cannot take over another owner's relik | The 3.5 table, including a race between two binders |
| S1 | `ownerEmail` never grants ownership | Publish naming a victim's address; it is not claimable |
| S1 | Signatures cannot be moved or replayed | Changed title, other path and reused nonce are all refused |
| S1 | Cross-site use of a session | Foreign or missing `Origin` gives 401 |
| S2 | Flag-off behaviour is unchanged for unenrolled users | Existing tests pass unmodified |
| S2 | Renewal never strands a machine | Failure between enroll and confirm leaves the old device publishing |
| S3 | The file and key never leave before confirm | The request log in `browser-publish-path` |

Separate work: per-owner quotas, takedown notices to publishers, web republish.

## 6. End-to-end check

`owned-publish-path.ts` runs the built MCP bundle and headless Chrome against a `required` server:

1. An old-style unsigned grant and republish (link and private) return 401 with the steps, and no state changes.
2. An unenrolled MCP is refused. A brand-new person then enrolls through the browser, and the same publish succeeds.
3. Republishing an old ownerless relik binds it, and its original link still opens. A second owner with a copied token is refused.
4. A web publish by email code records `ownerAddress`. Setting up a passkey claims it, and Settings then works.
5. **Production, after the flip:** an unsigned grant returns 401, a real publish from Jason's enrolled machine is owned, an existing ownerless link opens, and Jason signs in and publishes once from the web. Also run published 0.25.0 once and confirm it prints the steps.

Negative control: step 1 against an `off` server must succeed.

**The spec is wrong if** any other route can return an upload URL without passing 3.1, or if a signed body fails to hash identically on both sides for a real title or folder publish.

## 7. Rollback

- **Enforcement:** set `RELIC_PUBLISH_IDENTITY=off` and run the deploy workflow. Owners already recorded stay valid.
- **Client:** pin 0.25.0. It works while the flag is off.
- **Web sign-in:** revert the viewer change. The server accepts either page while the flag is off.

## 8. Open question

**For counsel, not blocking:** the service will now hold contact details for publishers. `docs/knowledge/legal-obligations-of-a-no-accounts-hosting-service.md:38` relies on having none to avoid the DSA Article 17 statement-of-reasons duty. S6 should record this beside the existing counsel questions.

Two consequences Jason should know, neither needing a decision:
- **CI and other unattended hosts:** each needs an approved device file, supplied through `RELIC_DEVICE_KEYS`.
- **Shared publish tokens:** once a relik has an owner, someone else holding its publish token can no longer update it.