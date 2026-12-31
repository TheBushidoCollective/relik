# Relik: the service surface

What the app server returns, when it returns it, what a relik's life looks like from the server's side, how a takedown works, and what Relik publishes about itself before anybody publishes anything.

`docs/frame.md` and `docs/preconditions.md` are locked inputs. `docs/spec/format.md` is a sibling and its decisions are inputs here, cited where they bind. Nothing in this document reopens any of them. Items belonging to `shape` are routed in section 7 with what `shape` must pick.

## 1. The status taxonomy

One taxonomy, one set of codes, for every caller. The publishing client and a browser can reach the same endpoint, and a taxonomy that varies by caller is a bug generator.

This section owns failures the **app server originates**. A purely local file error, a failure on the client-to-GCS upload leg, and a storage-side refusal have no app-server status, because the server is structurally not in those legs (`docs/preconditions.md` section 4). Those are `spec-publish-contract`'s codes. Their absence here is deliberate. The twelve cases in 1.1 are this unit's completeness bar; 1.6 adds the grant-time refusals `format.md` obliges the server to make, which the twelve don't reach and which belong here for the same reason the twelve do. 1.7 adds the republish refusals on the same grounds. 1.8 adds the mint version selector's validation refusal.

### 1.1 The twelve cases

| # | Case | Status | `code` |
|---|---|---|---|
| 1 | ID was never issued | `404` | `relic_not_found` |
| 2 | Expired past a publisher-set lifetime | `410` | `relic_expired` |
| 3 | Deleted for abuse | `410` | `relic_removed` |
| 4 | Deleted under legal process | `410` | `relic_removed` |
| 5 | Blocklist hash match | `410` | `relic_removed` |
| 6 | Grant expired with no object | `410` | `relic_never_published` |
| 7 | Declared size over cap at grant time | `413` | `size_over_cap` |
| 8 | Publish rate limited | `429` | `publish_rate_limited` |
| 9 | Mint rate limited | `429` | `mint_rate_limited` |
| 10 | Per-object download cap exhausted | `410` | `download_cap_exhausted` |
| 11 | Egress kill switch engaged | `503` | `service_paused` |
| 12 | Malformed renderer class, client name, `ttl_days`, or `title` | `400` | `invalid_publish_metadata` |
| 13 | Malformed or invalid cover payload | `400` | `invalid_cover` |

Case 6 is a relik whose publisher took a grant and never uploaded. It gets `410` rather than `404` because the ID is spent against new grants: the server never overwrites and refuses a grant for an ID that already exists (`format.md` 1.4), so no stranger can ever take the id and a fresh publish can never fill it. Exactly one holder can revive it, the publish token's, because a republish needs only the row and a valid token and lands its v2 object at the versioned path (`format.md` 3.12); `relic_never_published` remains the mint answer only while the current version has no bytes. Its own code tells a publishing client that lost its confirmation that the upload never landed, which is a different instruction from "you mistyped."

Case 7 uses `413`, and the honest comparison is against `422`. `413` is defined in terms of the request: it means the server refuses to process "because the request content is larger than the server is willing or able to process" ([RFC 9110 §15.5.14](https://www.rfc-editor.org/rfc/rfc9110.html)). The grant request's content is small; what's oversized is the object it declares, so `413` is a stretch on the letter. `422` is the status that fits the letter, and nothing here bans it: it covers the case where the server "understands the content type of the request content" and "the syntax of the request content is correct, but it was unable to process the contained instructions" ([RFC 9110 §15.5.21](https://www.rfc-editor.org/rfc/rfc9110.html)). A grant declaring an over-cap object is syntactically perfect and semantically unprocessable, which is that sentence exactly.

**`413` still wins, and not because client libraries route it.** They don't: 1.5 fixes publishing clients on `code`, so the status is never what a client branches on. The status is what everything *without* the problem document reads. A load balancer access log, a proxy, an uptime check, and an operator glancing at a dashboard all see a bare number, and `413` says "too big" to every one of them where `422` says only "something was wrong." Being wrong on the letter costs a spec objection; `422` costs legibility in every status-only surface, and 1.2 already names those as the place a distinction is hardest to keep. `422` would also be the natural status for case 12's malformed metadata, and handing one status to two structurally unrelated refusals reintroduces the exact conflation 1.2 pays a real price to accept once.

**The app server never emits `401` or `403` on any public endpoint, with recorded exceptions: `403 invalid_publish_token` on republish (1.7), cover upload (1.10), and publisher share (1.11); the reader share endpoint's `401 sign_in_required` and `403 invalid_share_proof` (1.11); the comment-write endpoints' `401 invalid_session` and `403 comment_forbidden` (1.9); the decision endpoints' `401 sign_in_required`, `403 decision_requires_reader`, and `403 invalid_share_proof` (1.14); the passkey enrollment endpoints' `401 sign_in_required`, `401 passkey_fresh_link_required`, and `403 passkey_verification_failed` (1.15); the passkey sign-in endpoint's `401 passkey_sign_in_failed` (1.15); and the typed sign-in code endpoint's `401 sign_in_code_failed` (1.16).** Claude Code "marks a remote server as needing authentication when the server responds with `401 Unauthorized` or `403 Forbidden`" ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)), which would push publishers at an authorization server that doesn't exist. `docs/preconditions.md` locks this for rate limiting; this document widens it to the whole public surface, because a rule scoped to one condition gets violated by the next author who adds a different one. The exceptions are safe because the app server is not an MCP transport and never becomes one: the publishing client is a local stdio binary, and what it relays to the model is the problem document, never a bare status, so the Claude Code behavior never sees these statuses on a connection it reads. A wrong bearer credential is also the textbook meaning of `403`, and dressing it up to protect a rule about a different surface would misreport the one failure a republishing publisher, an authorized reader, or a commenter can genuinely hit. The exceptions stop at those endpoints and are not a license for the next endpoint to return `403` for load shedding. The operator delete and admin surface (section 4) sits under the already-reserved `api` prefix (`format.md` 1.5), so it needs no append to that table and no comparison against issued IDs. It's never reached by any client in the product, and it returns `401` and `403` normally.
**Private-share exceptions.** Section 10 adds to the recorded exceptions above. Its routes answer `401` with `sign_in_required` or `passkey_fresh_link_required`, and `403` with `owner_required`, `private_access_denied` or `device_revoked`. Each is a refusal of an identified caller, a reader or owner holding a private-share identity, which is the case the exception exists for. The exceptions stop at those routes.

**Publish identity exceptions (2026-12-29).** `POST /api/grant` for a link relik and `POST /api/relics/{id}/republish` require a verified publisher (`docs/decisions.md`). They answer `401 publish_identity_required` with no usable evidence, the existing device codes (`device_not_found`, `device_revoked`, `invalid_device`) for bad device evidence, and `403 owner_required` when the relik belongs to someone else. No row, version or upload URL is created on any of them. The `publish_identity_required` detail carries the full enrollment steps, because older clients print it verbatim, and `owner_required` never names the other owner. With the flag `off`, the default, none of these block. `complete` and `cover` are not gated, because neither mints an upload URL, and private grants keep their own owner checks. Evidence is either `device_auth` (`{device_id, nonce, at, signature}` over the `device_request` statement, covering the method, path and SHA-256 of the canonical JSON body without `device_auth`) or a live `relic_session` cookie with an `Origin` equal to the service origin and a JSON content type; `device_auth` wins when both are present.

**1.10 The cover upload and serving endpoints.**
Cover upload: `POST /api/relics/{id}/cover`. Authorized by the bearer `publish_token` in the request body. Request body is JSON: `{ publish_token, version, kind, type, data }`. Refusals: `503 service_paused` if the kill switch is engaged; `429 publish_rate_limited` if rate limited; `400 invalid_relic_id` if the relik id fails validation; `410 relic_removed` if tombstoned; `404 relic_not_found` if no row exists; `400 invalid_cover` if the body exceeds 720,000 bytes, JSON parsing fails, base64 decoding fails, or `validateCoverRaster` fails (dimensions not 1200x630, size over 524,288 bytes, invalid format, non-standard chunks, or trailing data); `403 invalid_publish_token` if the token hash fails constant-time comparison; `409 stale_version` if the version does not equal `row.version`. Stores the raster at `m/cover/{id}/{sha256}`.
Cover serving: `GET|HEAD /{id}/cover/{sha256}.{png|jpg}`. Content-addressed by the SHA-256 of the validated raster bytes. If the relik is tombstoned, expired, unknown, `row.cover` is missing, `cover.version` does not match `row.version`, the hash or extension does not match, or store reading fails, returns `404` with `cache-control: no-store`. On success, returns `200` with headers: `content-type: <cover.type>`, `content-length: <n>`, `cache-control: public, max-age=86400`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `x-robots-tag: noindex`. The cover route never mints download URLs, increments no open counters, and does not consume the download cap.

### 1.2 Cap exhaustion, and the cost accepted

A relik whose per-object download cap is spent is a genuine collision: it isn't a rate limit, because waiting never helps, and the object still exists.

**It returns `410` with code `download_cap_exhausted`.** The test `410` actually states is permanence, not absence. It "indicates that access to the target resource is no longer available at the origin server and that this condition is likely to be permanent", and it hands the uncertain case straight to `404`: "if the origin server does not know, or has no facility to determine, whether or not the condition is permanent, the status code 404 (Not Found) ought to be used instead" ([RFC 9110 §15.5.11](https://www.rfc-editor.org/rfc/rfc9110.html)). Relik knows. The cap has no reset window, so the server reads permanence off its own counter rather than guessing, and access is over for good even though the object is still sitting there. That's the distinction `410` draws and the reason `404` is wrong here. The section's second half holds too: the server owners "desire that remote links to that resource be removed", because the link is spent and holders should stop passing it around. `403` is the semantically closest alternative and 1.1 bans it from every public endpoint. `429` with a long retry-after is a lie the client acts on. A `200` with an error body breaks caching, monitoring, and uptime checks.

**The cost accepted:** cap exhaustion, expiry, and all three flavors of deletion share one status, so no view that groups by HTTP status distinguishes them, ever, and no later query undoes that. Relik pays it with one rule: **the mint log records the `code`, not only the status**, and every operator dashboard, alert, and abuse metric keys on `code`. The same applies at the edge, where a load balancer's own access log is often status-only. If the edge cannot log the code, the app's mint log is the only place the distinction survives, and it becomes a retention-window dependency rather than a convenience.

**So the mint log gets a specified record shape, the same as the tombstone does.** One record per mint attempt, granted or refused, carrying: the normalized relik ID (normalized before keying, per section 6, or every counter fragments across spellings); the requesting IP; the app server's own timestamp (section 3); the endpoint; the outcome as `granted` or `refused`; the `code` on every refusal; whether the attempt counted as an open and, when it didn't, which rule dropped it (publishing-IP match, post-publish window, or dedup); whether it consumed the per-object cap; and the cap remaining afterward. The renderer class, publishing client name, optional plaintext title, and cover image metadata (uploaded by default and declined with `cover: false`) stay on the relik row and join by ID, because a second copy in the log could only disagree with the first. This one log answers both the frame's success metric and the operational health checks, and keys on ID rather than IP so the join works.

### 1.3 Expired, never published, and never issued

**They're distinguished.** `format.md` 1.2 fixes the ID at full bearer-token entropy, floored at 122 bits, and states the consequence directly: "Because the ID is unguessable, an expired relik and a relik that never existed **may be distinguished**." Only somebody already holding a valid ID can ask the question, and holding it means they were handed the link.

**The split is three way, not two.** `404 relic_not_found` is an ID the server never issued. `410 relic_expired` is one that lived and ran out, which only a relik whose publisher set a lifetime can ever be; one published without a lifetime never expires and never returns it. Case 6's `410 relic_never_published` sits between them: issued, granted, never filled. That middle state isn't a choice made here. It exists because `format.md` 1.4 refuses to overwrite, which is what makes a spent-but-empty ID permanent rather than pending, and a pending one would not deserve a terminal status at all (1.6).

**Private reliks.** A private relik always has a lifetime (section 3), so it can answer `410 relic_expired` as a link relik with a lifetime does. The sentence above about reliks without a lifetime describes link reliks only. Once the bucket has erased an expired private relik's objects (section 3.1), its row is gone too, and it answers `404 relic_not_found`. That is accepted for private reliks, because their IDs are unguessable (section 1.2).

Against a short ID this would be an enumeration oracle, letting a stranger walk the space and harvest a map of live IDs plus the operator-conceded metadata. That design was rejected in `format.md` and this document doesn't reopen it. What distinguishing buys is the support stream the frame named when it ruled out burn-after-reading: "the link is dead" becomes an answerable question instead of a mystery. The honest limit is that the server never sees the fragment, so it can't tell a real recipient from a scanner, and the informative `410` is served to both. That costs nothing, because the scanner already had the URL.

### 1.4 Takedown disclosure

**The fact of removal is disclosed. The reason is not.** Abuse takedown, legal-process takedown, and blocklist-hash match all return `410` with `relic_removed`, and the tombstone (section 4) records which one privately.

Disclosing the fact is non-optional: a publisher removed in error has no reason to appeal a relik they believe simply expired, so concealing removal deletes the appeal path. Telling an abuser their campaign was caught costs nothing, because they learn it by clicking their own link within seconds.

Withholding the reason is the sharper half. A system that normally names the reason cannot go quiet on one takedown without the silence itself being the disclosure, which is exactly the position a legal order can put the operator in. A uniform code is the only shape that stays safe under an order forbidding confirmation. It also keeps the operator from narrating process to the world. The publisher who wants the reason gets it from a human at `/abuse`, where the operator can answer or decline case by case.

**Owner deletion is not a takedown.** An owner's hard delete (section 4) writes an id-only tombstone of the form `{kind: 'owner', id, deletedAt}`. It records no reason, no publishing IP and no ciphertext hash. Whether a reader of an owner-deleted ID gets `410 relic_removed` or another code is not fixed by the plan, and section 10 lists it as an open item.

### 1.5 The machine-readable shape

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457.html) problem details, served as `application/problem+json`. Without a stable machine-readable code a client string-matches human prose and breaks on the first copy edit, and RFC 9457 says so about its own `detail` member: "Consumers SHOULD NOT parse the 'detail' member for information."

Standard members: `type` (URI reference, the normative identifier), `title` (short, and it "SHOULD NOT change from occurrence to occurrence of the problem"), `status` (mirrors the HTTP status), `detail` (human prose, never parsed), `instance` (an opaque per-occurrence identifier, never the request path).

**`instance` carries an occurrence id, which is the entire point of the member.** RFC 9457 asks for "a URI reference that identifies the specific occurrence of the problem", and says that where it isn't dereferenceable "it serves as a unique identifier for the problem occurrence that may be of significance to the server but is opaque to the client." The request path fails that on its face: every failure on one relik has the identical path, so spending `instance` on it throws away the one member designed to join a support report to a log line. Relik emits `https://<relic-domain>/problems/occurrences/<occurrence-id>`, generated per response, not dereferenceable, and written to the mint log record from 1.2. A reporter pasting it into `/abuse` points the operator at exactly one line.

Extension members, which are the fields a client extracts:

- **`code`** the bare token from this section's refusal tables. `type` is `https://<relic-domain>/problems/` concatenated with `code`, generated from one table so the two can never disagree. `code` exists alongside `type` because a bare token survives a domain change and a URI tail invites clients to parse it. The `problems/` prefix these two members share needs no append to `format.md` 1.5's reserved table: an ID is exactly one path segment at the root, every one of these URIs carries a second segment, and nothing is ever served at `/problems` as a bare segment.
- **`id_validation_failure`** on `invalid_relic_id`, one of `alphabet`, `length`, or `reserved`, naming which of `format.md` 1.3's three checks the submitted ID failed.
- **`retry_after_seconds`** integer, on `429`, on `503`, and on `relic_not_yet_published` (1.6). It mirrors the authoritative `Retry-After` header. Auth sign-in requests and sign-in code submissions use it on `auth_rate_limited` (1.9, 1.16).
- **`size_limit_bytes`**, **`declared_size_bytes`**, **`size_basis`** on `size_over_cap`. `size_basis` is `plaintext` or `ciphertext`. `format.md` 3.11 requires the published number be a plaintext number a user can check with `ls`, and `shape` picks the enforced side, so without this field a client can't tell a user which number to compare.
- **`relic_id`** the normalized ID, echoed on every relic-scoped error.
- **`download_cap`** on `download_cap_exhausted`. The cap value is published policy, so echoing it leaks nothing.
- **`report_url`** on `relic_removed`. This is the field that makes the appeal path in 1.4 real.
- **`comment_id`** on `comment_not_found` and `comment_forbidden` (1.9). Echoed so a client can tell a missing comment from a missing relik without parsing `detail`.

Clients ignore members they don't recognize, per RFC 9457. `spec-publish-contract` defines its own codes, in this same shape, for the legs the app server is not in, and those codes never collide with the ones fixed in this section.

**The status must be correct at the deployed edge, not only in the application.** Anything in front that sheds load carries its own default status and body, and that's what the client sees. Where the edge can't produce a problem document, the contract degrades rather than breaking: a bare `429` is read as `mint_rate_limited` or `publish_rate_limited` by endpoint, and a bare `503` as `service_paused`. Driving the deployed limiter and asserting the status and media type is a launch check, not a unit test.

### 1.6 The grant-time refusals `format.md` obliges

`format.md` obliges the server to make four refusals the twelve cases don't reach: three ID validations at mint, against the alphabet, the fixed length, and the reserved table (`format.md` 1.3), and the collision refusal (`format.md` 1.4). A fifth grant-time state has the same gap and no owner at all, a mint on an ID whose object hasn't landed. A sixth comes from `spec-publish-contract`, whose grant request carries a server-issued challenge nonce that can be dead by the time the grant arrives. Every one of them is app-server-originated, so they're this document's rather than `spec-publish-contract`'s, and case 12 already establishes that grant-time validation is in scope. A publishing client cannot act on a refusal that has no code.

| Case | Status | `code` |
|---|---|---|
| Client-supplied ID fails the alphabet, the fixed length, or the reserved table (`format.md` 1.3) | `400` | `invalid_relic_id` |
| Grant requested for an ID that already exists (`format.md` 1.4) | `409` | `relic_id_collision` |
| Mint requested on an ID whose grant is live and whose object hasn't landed | `409` | `relic_not_yet_published` |
| Grant presenting a challenge nonce that expired or that the server never issued (`spec-publish-contract`) | `409` | `invalid_challenge_nonce` |

One code covers `format.md` 1.3's three checks, because the client's correct response to all three is identical and it's a client defect rather than something to retry. `id_validation_failure` (1.5) names which check failed, for the log line and the bug report.

**`relic_id_collision` is the code a client keys redraw-and-retry on.** `format.md` 1.4 states the obligation directly, "The client draws a new ID and retries", and that retry has to hang off something matchable. It hangs off this code. `409` because RFC 9110 defines it as "a conflict with the current state of the target resource" used in "situations where the user might be able to resolve the conflict and resubmit the request" ([RFC 9110 §15.5.10](https://www.rfc-editor.org/rfc/rfc9110.html)), which describes drawing a fresh ID exactly. It isn't `400`, because the submitted ID was well formed and the client did nothing wrong. Repeated collisions from one source are what a fixed seed looks like from outside, so the mint log's `code` field is also the detector `format.md` 1.4 asks for.

**`relic_not_yet_published` closes the race case 6 leaves open.** A publisher who shares the link before the upload finishes sends a recipient to an ID whose grant is live and whose object isn't there yet. Case 6 covers only the terminal version of that, where the grant expired and nothing ever landed. This one is temporary, the caller should simply wait, and it carries `retry_after_seconds` like every other retryable refusal. The viewer says the relik is still uploading, never anything that reads as a dead link, for the same reason the delete-mint race in 3.2 must not read as a bad key.

**`invalid_challenge_nonce` is the code a client keys a fresh challenge on.** `spec-publish-contract`'s grant request carries a nonce this server issued and dated, so a grant can arrive holding one that expired or one the server has no record of issuing, and neither can be granted. One code covers both, on the same reasoning that gives `format.md` 1.3's three checks one code: the client's correct response is identical either way, which is to discard the dead nonce, take a fresh challenge, and resubmit the grant. `409` because RFC 9110's definition turns on what the caller does next, naming the situations where the user "might be able to resolve the conflict and resubmit the request" ([RFC 9110 §15.5.10](https://www.rfc-editor.org/rfc/rfc9110.html)), which is that resubmission exactly. **The cost is the definition's first sentence**, which reads the conflict as "a conflict with the current state of the target resource", and this conflict is with the server's live-challenge state rather than with the relik being minted. It's paid rather than hidden, because both alternatives are worse where it counts. `400` fits the letter and misroutes the outcome: this document's other two `400`s name a client defect, and a publisher whose challenge expired mid-publish did nothing wrong and has a working next step. `422` is the other candidate and 1.1 already priced it, since it says only "something was wrong" in every status-only surface, where `409` says a conflict the caller can resubmit past. `401` and `403` are barred by 1.1 outright. **It carries no `retry_after_seconds`**, because there's nothing to wait out: the nonce is dead now, and the challenge endpoint answers under its own limiter, so a number here would be the lie 1.2 refuses to send.

### 1.7 The republish refusals

Republish-to-same-URL exists, authorized by a bearer publish token, and the endpoint has exactly two refusals of its own plus every refusal the id and the request body can already produce (`size_over_cap`, `publish_rate_limited`, `service_paused`, `invalid_publish_metadata`). The endpoint is `POST /api/relics/{id}/republish`. `spec-publish-contract` owns the client half, including what the body carries.

| Case | Status | `code` |
|---|---|---|
| Missing or wrong `publish_token` | `403` | `invalid_publish_token` |
| Tombstoned id, whatever token is presented | `410` | `relic_removed` |
| Non-boolean `notify` or malformed `share_verifier` | `400` | `invalid_publish_metadata` |
| No usable publisher evidence, flag `required` | `401` | `publish_identity_required` |
| Bad device evidence, flag `required` | existing device statuses | `device_not_found`, `device_revoked`, `invalid_device` |
| The device's owner identity is retired, flag `required` | `403` | `device_revoked`, `device_check: 'owner_replaced'` |
| Valid token, relik owned by someone else, flag `required` | `403` | `owner_required` |

With a valid token and device identity D: an owner of D is allowed; an unowned relik is allowed and bound to D; an `ownerAddress` equal to D's address binds D and clears it; a retired identity at D's address is rebound for a link relik and refused with `owner_required` for a private one; anyone else gets `owner_required`. The bind happens inside the version compare-and-swap. A grant or republish response adds `owner: {email, managed} | null`, plus `owner_check` when evidence was presented but unusable with the flag `off`.

**The `notify` and `share_verifier` request body members.** `POST /api/relics/{id}/republish` accepts optional `notify` (boolean) and optional `share_verifier` (a 64-character lowercase hex string). If `notify` is present and not a boolean, the server refuses with `400 invalid_publish_metadata` with `{ relic_id }`. When omitted, `notify` defaults to true; when true, change notices are scheduled for announcement once the new version is verified in storage (section 8). When `notify: false`, notices are suppressed for this version. If `share_verifier` is present and not exactly 64 lowercase hex characters (`/^[0-9a-f]{64}$/`), the server refuses with `400 invalid_publish_metadata` with `{ relic_id }`. Republish overwrites `shareVerifier` on the relik row when present and leaves it unchanged when absent. The initial publish endpoint `POST /api/relics` likewise accepts optional `share_verifier` matching `/^[0-9a-f]{64}$/`, else `400 invalid_publish_metadata`, stored on `RelicRow` as `shareVerifier?: string | undefined`. `share_verifier` is never returned by any endpoint.

**`relic_removed` outranks a valid token.** The tombstone check runs before the token check, so a taken-down relik answers `410 relic_removed` forever, whatever credential is presented. This is the rule that keeps delete-by-ID an abuse control rather than a speed bump: if a takedown could be out-lived by the next version, an abuser would simply republish through every deletion, the operator's SLA would measure a treadmill, and section 4's whole posture would be theater. Takedown is terminal across all versions, and this endpoint is where that terminality is enforced rather than merely stated.

**A valid token on a live relik produces the next version.** The row's version increments, the object lands at the versioned path (`format.md` 3.12) under that path's own existence refusal, the renderer class is redeclared with the new ciphertext, and the response mirrors the grant: a signed upload target and its constraints, with `version` returning the new version number (`next.version`). The version's digest is not known yet, because the ciphertext has not been uploaded; upload completion (2.1) returns it. The per-IP publish quota and the kill switch apply to republish exactly as to publish, because a version costs the same storage and the same abuse surface a first publish does, and an endpoint outside the quota would be a quota bypass wearing a different verb.

### 1.8 The mint version refusal

`POST /api/relics/{id}/mint` accepts an optional JSON body with `version`. When present, `version` must be an integer from 1 through the relik's current version, inclusive. Zero, a negative number, a number above the current version, a fractional number, and a value of any other type return `400 invalid_relic_version`. The refusal carries `relic_id`, does not consume the download cap, and is recorded as a refused mint. It is not clamped, because silently serving different bytes from the ones requested would make a version comparison untrustworthy.

`POST /api/relics/{id}/mint?purpose=search` is the dashboard's content search reading a relik. It draws on its own per-IP budget (`searchMintRateLimit`, 3000 per hour), so searching never spends the budget that opens a relik. It consumes no download cap, is not counted as an open, and leaves no dedup entry. It is refused with `413 size_over_cap` for ciphertext over `searchMaxObjectBytes` (5 MiB) and with `403 private_access_denied` for a private relik. A spent download cap refuses it like any other mint. The parameter is unauthenticated, so the size ceiling and the per-IP budget are what limit what it hands out.

### 1.9 The comment refusals

Comments exist. The endpoints are `GET`, `POST`, and `PATCH /api/relics/{id}/comments/{comment_id}`, plus `DELETE /api/relics/{id}/comments/{comment_id}`. Sign-in lives at `POST /api/auth/request`, `POST /api/auth/code`, and `GET /api/auth/callback`. Section 8 owns the surface; this subsection owns the codes.

| Case | Status | `code` |
|---|---|---|
| Comment body is missing, empty, not base64url, or over the transport cap | `400` | `invalid_comment` |
| No such comment on this relik | `404` | `comment_not_found` |
| Presenting a session that is missing, spent, or expired, or a publish token that does not match | `401` | `invalid_session` |
| Deleting a comment you did not author | `403` | `comment_forbidden` |
| Editing or resolving a comment that is not yours, or resolving one you may not settle | `403` | `comment_forbidden` |
| A patch request with neither `ciphertext` nor `resolved` present | `400` | `nothing_to_change` |
| Sign-in request rate limited | `429` | `auth_rate_limited` |

Comment creation, edits, and resolution changes have no comment-write rate limit. Authentication, authorization, payload caps, the kill switch, and notification limits remain in force. A valid actor can create unbounded comment storage and readback work.

**The server cannot read a comment, so `invalid_comment` is a transport check, not a content check.** `format.md` 3.13 puts the comment key behind the fragment and caps the plaintext at 4096 bytes of body and 64 bytes of display name, enforced in `@relic/format` before encryption. Ciphertext is opaque here. The one property this server can test is that the body is unpadded base64url and under a character cap that exists only to stop an unbounded write from reaching the store. A well-formed ciphertext of a body that already failed the plaintext cap is accepted, because rejecting it would require decrypting it.

**Comment writes have an existing optional `version` contract.** Omitted `version` stamps the relik's current revision. An explicit `version` must be a safe integer from 1 through the current revision, inclusive; any other value returns `400 invalid_relic_version`. The server cannot inspect the encrypted anchor, so it cannot derive or validate an anchor revision itself.

**The list is unauthenticated.** Anybody holding the link can already fetch and decrypt the relik, and every comment body is ciphertext derived from the same fragment key, so an authenticated read would narrow who can fetch bytes the server cannot read either way. A tombstoned relik still answers `410 relic_removed` on the list, because serving a discussion of content the operator was obliged to remove is the same disclosure by a longer route.

**A write is attributed, not authorized.** Two paths, because an agent has no mailbox and the feature is worth little if the publishing side cannot answer back. A valid `publish_token` stores the author as the literal `publisher`. A valid session cookie stores the verified email address. Either missing or wrong is `401 invalid_session` rather than `403`, except on delete of somebody else's comment, which is `403 comment_forbidden`: the caller is identified and is forbidden, which is the textbook split. Anybody holding the link plus any real mailbox can comment. A verified address is not an access control, and `frame.md`'s identity entry states that outright so nobody reads it as one.

**Private reliks.** The unauthenticated list and the attribution rule above are for link reliks. On a private relik, the list requires a session with access and returns only comments on readable versions. A write is authorized as well as attributed: it needs a version the caller can read, or the publish token. Edit and delete also check access. Section 10 has the rules.

**The patch carries two fields with different owners.** `ciphertext` replaces the sealed body and is authorized the same way delete is: the comment's author, by the strict split already stated (a verified session whose address equals the stored author, or the relik's publish token when the author is the literal `publisher`). `resolved` sets or clears the resolution and is authorized for the comment's author or the publish token, because a publisher settling feedback on their own relik is the point the state exists for. A mismatched body ciphertext is refused as `invalid_comment`, a mismatched author as `403`, and a body with neither field present as `400 nothing_to_change` rather than a silent no-op.

**`POST /api/auth/request` always answers `202`.** A different answer for a known and an unknown address would turn the endpoint into an address oracle. Mail is sent only when the address looks like one; garbage is swallowed. The endpoint always sets an HttpOnly, Secure, SameSite=Strict cookie binding a typed code to this browser (`relic_sign_in_request`, Path=/api/auth/code), for valid addresses, garbage, a missing email, no mailer, and a provider refusal alike (a 429 sets no cookie). The plaintext address reaches the mailer, which is not avoidable: mail cannot be sent to a hash. `frame.md` names this as one of identity's prices.

**There is no per-comment operator surface.** The operator's route to removing a comment is deleting the relik, which takes the whole thread with it (section 4). A per-comment moderation endpoint would be a permissions capability, which is still a locked non-goal.

### 1.11 The share refusals

`POST /api/relics/{id}/share` registers email addresses to receive change notices when the relik is republished. The service accepts two authorities, and exactly one authority must be present:
- Publisher authority: `{ publish_token: string, emails: string[] }`
- Reader authority: `{ share_proof: string, emails: string[] }` where `share_proof` is unpadded base64url of the 32 proof bytes (`format.md` 3.14), accompanied by a valid `relic_session` cookie (reusing the session lookup from the comment endpoints).

Both or neither authority present returns `400 invalid_share`.

Checks run in this exact order:
1. Kill switch: `503 service_paused` with `retry_after_seconds: 300` when the egress kill switch is engaged.
2. IP rate limit: `limiter.check('share ' + ip, config.shareRateLimit, now)` with `shareRateLimit: {limit: 30, windowSeconds: 3600}`: `429 share_rate_limited` with `retry_after_seconds`.
3. Relik ID validation: `parseRelicId` failure returns `400 invalid_relic_id`.
4. Tombstone check: tombstoned relik returns `410 relic_removed` with `relic_id` and `report_url`.
5. Existence check: no row in the store returns `404 relic_not_found` with `relic_id`.
6. Authority validation:
   - If both or neither authority is present, return `400 invalid_share` with `relic_id` and `share_max_per_call`.
   - Publisher path: `publish_token` missing, or `timingSafeEqual(sha256Hex(token), row.publishTokenHash)` fails: `403 invalid_publish_token` with `relic_id`.
   - Reader path:
     - Missing or invalid session cookie: `401 sign_in_required` with `relic_id`.
     - `row.shareVerifier` absent: `409 share_unavailable` with `relic_id` and detail "This relik was published before sharing existed. Its publisher can republish it to turn sharing on."
     - `share_proof` not unpadded base64url of exactly 32 bytes: `400 invalid_share` with `relic_id` and `share_max_per_call`.
     - `timingSafeEqual(sha256Hex(proof), row.shareVerifier)` fails: `403 invalid_share_proof` with `relic_id`.
     - Per-sharer rate limit: `limiter.check('share-reader ' + relicId + ' ' + sessionEmail, config.readerShareRateLimit, now)` with `readerShareRateLimit: {limit: 10, windowSeconds: 3600}`: `429 share_rate_limited` with `retry_after_seconds`.
7. Expiry and cap checks: expired past a publisher-set lifetime returns `410 relic_expired` with `relic_id`. Download cap spent (`mintsUsed >= config.downloadCap`): `410 download_cap_exhausted` with `relic_id` and `download_cap`.
8. Email validation: `emails` is not an array, is empty, exceeds `config.shareMaxPerCall` (20), holds a non-string, or holds an entry that fails `looksLikeEmail(entry.trim())`: `400 invalid_share` with `relic_id` and `share_max_per_call`. The detail names the first bad index.
9. Quota check: capacity is reserved atomically via compare-and-swap on the relik row (`sharesCount`), counting only actual new inserts against `config.shareMaxPerRelic` (50). If the reservation exceeds the cap: `409 share_limit_reached` with `relic_id`, `share_limit` (50), and `shared_count`. If a write fails or an address was already present, unneeded reserved capacity is released.

Only after every check passes and capacity is reserved, call `putShare` for each new address. If a concurrent delete tombstones the relik while a share write is in flight, the shares are swept and `410 relic_removed` is returned. Nothing is written on a refusal.
Success response: status `200` with JSON:
```json
{"relic_id":"<id>","emails":["<normalized, deduped, request order>"],"added":2,"shared_count":7,"share_limit":50,"title":"<row.title or null>"}
```

Problem details extension fields: `share_limit`, `shared_count`, and `share_max_per_call`.

Storage: `ShareRow` records `{ relicId, address, addedAt, sharedBy }` where `sharedBy` is `'publisher' | 'reader'`. The sharer's address is not stored on the row; attribution of who shared is not kept beyond the in-memory rate limiter. A re-share of an existing address keeps the first row. No endpoint ever returns the share list or the opt-out list.

**Private reliks.** For a private relik the reader path takes a session whose identity is the owner, a grantee, or the recovery identity, and no `share_proof`. A session whose identity holds only a claimed invitation is refused with `private_access_denied`. Section 10 has the rules.

### 1.12 The unsubscribe link

`GET|HEAD|POST /api/relics/{id}/unsubscribe?addr={64 hex}&token={base64url}` allows a recipient to stop all emails (comment notifications, reply notifications, owner alerts, and change notices) for a relik.

- **No kill-switch check.** Stopping mail always works, even when the egress kill switch is engaged. Cookies and request body are ignored.
- **Rate limit.** `limiter.check('unsubscribe ' + ip, config.unsubscribeRateLimit, now)` with `unsubscribeRateLimit: {limit: 60, windowSeconds: 3600}`: refusal is a `429` HTML page with a `retry-after` header.
- **Link validation.** Bad id, `addr` not matching `/^[0-9a-f]{64}$/`, missing token, or an HMAC that fails `timingSafeEqual`: `400` HTML page reading "This link does not work". Nothing is written.
- **Tombstoned or missing relik.** Valid link but the relik is tombstoned or has no row: `200` HTML page reading "Nothing to stop". Nothing is written.
- **Confirmation page.** Valid GET or HEAD: `200` confirmation page whose form posts to the same URL (escaping `&` as `&amp;` in the `action`). Nothing is written.
- **Execution.** Valid POST: `putOptOut({relicId, addressHash: addr, at: now})`, then `200` HTML page reading "Stopped" ("This address will get no more emails about {title}."). Never a 3xx redirect. If a delete tombstones the relik while an opt-out write is in flight, the opt-out record is swept so no late write survives deletion.
- **Per-send opt-out check.** Notice fan-out checks each recipient's opt-out state immediately before each batch chunk or individual send via a single-key store read (`isOptedOut`). Once a stop POST answers 200, no later send to that address on that relik may begin.
  - `content-type: text/html; charset=utf-8`
  - `cache-control: no-store`
  - `referrer-policy: no-referrer`
  - `x-robots-tag: noindex`
  - `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`

**The token construction.** The token is:
`base64url(HMAC-SHA256(key = await store.unsubscribeKey(), utf8("relic-unsubscribe:v1:" + canonicalRelicId + ":" + addressHash)))`.
The link is:
`${config.serviceOrigin}/api/relics/${relicId}/unsubscribe?addr=${addressHash}&token=${token}`.
The unsubscribe key must never be deleted; it is generated once and stored permanently in the key vault/store so historical links remain verifiable.

### 1.13 Client IP derivation and trusted proxy hops

Every IP-keyed rate limit (publish, mint, auth sign-in requests, auth sign-in code submissions, cover uploads, shares, and stop links) relies on an authenticated client IP rather than caller-supplied headers.

In production on relik.link, traffic arrives through a Google Cloud Global External Application Load Balancer in front of Cloud Run. The load balancer terminates public TLS and appends two IP addresses to the `X-Forwarded-For` header in order: the connecting client IP, followed by the load balancer forwarding rule IP (`<existing-value>, <client-ip>, <lb-ip>`).

To prevent rate limit bypass via caller-controlled headers, the server derives the client IP by counting hops from the right of `X-Forwarded-For`, configured by `trustedProxyHops`:
- **External Application Load Balancer (`trustedProxyHops = 2`, default):** the client IP is two hops from the right (index `-2`), ignoring any caller-supplied leading entries.
- **Direct Cloud Run (`trustedProxyHops = 1`):** the client IP is one hop from the right (index `-1`).
- **Local or dev without proxy (`trustedProxyHops = 0`):** `X-Forwarded-For` is ignored as untrusted; the server falls back to `X-Real-IP` or `127.0.0.1`.

Entries to the left of the trusted hop are caller-controlled and never trusted. If `X-Forwarded-For` contains fewer entries than `trustedProxyHops`, the request did not transit the expected proxy chain; the server falls back to `X-Real-IP` or `127.0.0.1` rather than trusting caller-supplied values.

### 1.14 The decision refusals

Decisions exist. The endpoints are `POST /api/relics/{id}/decisions/options`, `POST /api/relics/{id}/decisions`, and `POST /api/relics/{id}/decisions/list`. Section 9 owns the surface; this subsection owns the codes.

| Case | Status | `code` |
|---|---|---|
| Request presents a publish token (`publish_token` key present in body) | `403` | `decision_requires_reader` |
| Request body is malformed, not an object, invalid verdict, or malformed proof | `400` | `invalid_decision` |
| The publisher did not ask for decisions on this relik (`decisionsOpen` not true), or `shareVerifier` is absent | `409` | `decision_unavailable` |
| Provided version digest does not match the server's digest on record | `409` | `decision_digest_mismatch` |
| Decision record or list requests rate limited | `429` | `decision_rate_limited` |
| No passkey registered for this verified address | `409` | `passkey_required` |
| Missing or invalid reader session cookie | `401` | `sign_in_required` |
| Share proof hash does not match stored verifier | `403` | `invalid_share_proof` |
| Requested version is not a safe integer in 1 through `row.version` | `400` | `invalid_relic_version` |
| Storage object for the version is not yet found in storage | `409` | `relic_not_yet_published` |
| Relik id does not exist | `404` | `relic_not_found` |
| Relik has been taken down by operator | `410` | `relic_removed` |
| Relik has expired past publisher-set lifetime | `410` | `relic_expired` |
| Egress kill switch engaged | `503` | `service_paused` |
| Relik id fails canonical format validation | `400` | `invalid_relic_id` |

**A decision requires a reader, never the publish token.** If the request body carries `publish_token`, the server refuses with `403 decision_requires_reader`. Decisions cannot be recorded by publisher authority or MCP tools; only a reader in the viewer with a verified session and a passkey, or an authorized browser (section 16), can record one.

**Key proof and reader authorization.** Both recording routes and the list route require proof of holding the decryption key. The caller presents `share_proof` (the unpadded base64url encoding of the 32-byte proof derived via HKDF-SHA256 with info `relic/share-proof/v1`). If the publisher did not ask for decisions (`row.decisionsOpen` is not `true`, set by `decisions: true` on the grant or republish and kept across republishes that omit it) or `row.shareVerifier` is absent, the server returns `409 decision_unavailable`, before it looks at the proof. If `share_proof` is malformed, it returns `400 invalid_decision`. If `timingSafeEqual(sha256Hex(proof), row.shareVerifier)` fails, it returns `403 invalid_share_proof`.

**Version digest verification.** Recording a decision presents `version_digest` matching `/^[0-9a-f]{64}$/`. If this does not match the server's digest on record for that version, the server refuses with `409 decision_digest_mismatch` carrying extension fields `relic_id`, `version`, and `version_digest`.

**Rate limits.** `limiter.check('decision ' + ip, config.decisionRateLimit, now)` with `{limit: 30, windowSeconds: 3600}`: `429 decision_rate_limited`. For the list endpoint: `limiter.check('decision-read ' + ip, config.decisionReadRateLimit, now)` with `{limit: 600, windowSeconds: 3600}`: `429 decision_rate_limited`.

**The list endpoint.** `POST /api/relics/{id}/decisions/list` takes `{ share_proof, version?: number | "*", evidence?: 2 }`. It is unauthenticated (no session cookie required), not gated by the kill switch, allowed on expired reliks, and never touches `mintsUsed`. A list holding an authorized browser's decision is refused `409 client_outdated` to a caller that does not send `evidence: 2` (section 9).

**Private reliks.** The key-proof rule above is for link reliks. On a private relik, the access check replaces `share_proof` on the options, record and list routes. The list also accepts the publish token. The options and record routes still refuse a publish token, so a decision on a private version is always a reader's. Section 10 has the rules.

### 1.15 The passkey refusals

Passkey registration, authentication, and sign-in exist for decision confirmation and returning-reader sign-in without email. An owner's authorized browser does both without a passkey (section 16). The endpoints are `POST /api/auth/passkeys/options`, `POST /api/auth/passkeys`, `POST /api/auth/passkeys/sign-in/options`, and `POST /api/auth/passkeys/sign-in`. Section 9 owns the surface; this subsection owns the codes.

Identity setup for private shares uses these endpoints with the `prf` extension and the replacement flag, as section 9.3 and section 10 describe.

| Case | Status | `code` |
|---|---|---|
| Operation requires an enrolled passkey, but none is registered | `409` | `passkey_required` |
| Adding a passkey when one is already enrolled requires an assertion | `409` | `passkey_assertion_required` |
| Adding a first passkey from a session that a sign-in email (link or code) did not start within `passkeyFreshLinkSeconds` (default 900) | `401` | `passkey_fresh_link_required` |
| Passkey registration or assertion payload is malformed | `400` | `invalid_passkey` |
| Passkey signature, challenge, counter, or user verification failed | `403` | `passkey_verification_failed` |
| Passkey sign-in failed (unknown handle, bad signature, counter replay, or invalid challenge) | `401` | `passkey_sign_in_failed` |
| Passkey request rate limited | `429` | `passkey_rate_limited` |
| Missing or invalid reader session cookie | `401` | `sign_in_required` |

**Diagnostic checks via `passkey_check`.** Refusals carry a machine-readable `passkey_check` problem extension indicating which check failed:
- For `400 invalid_passkey`: `encoding`, `cbor`, `auth_data`, `algorithm`, `key`, or `shape`.
- For `403 passkey_verification_failed`: `challenge`, `type`, `origin`, `cross_origin`, `rp_id`, `user_present`, `user_verified`, `signature`, `counter`, `credential`, or `user_handle`.


> **`401 passkey_fresh_link_required`.** Only `POST /api/auth/passkeys/options` returns it, and only for an address with no passkey, after the session, rate-limit and body checks and before any challenge is written. The session must have been started by a sign-in email (following its link or typing its code) no more than `passkeyFreshLinkSeconds` ago. A session a passkey started never qualifies, and a session row without `via` predates passkey sign-in and counts as a link. The body has no extension and is the same for an old email-started session and a passkey session. An address with a passkey gets `mode: "assert"` whatever the session's age, so the refusal tells a session holder nothing about their own address that `mode` did not.
On `POST /api/auth/passkeys/sign-in`, any failure after the challenge is consumed yields `401 passkey_sign_in_failed` with no `passkey_check` extension, revealing nothing about whether the address or credential exists. Both sign-in endpoints require `content-type: application/json` and reject other content types with `400 invalid_passkey` (`passkey_check: 'shape'`).

**Rate limits.** `limiter.check(rateLimitKey('passkey', ip), config.passkeyRateLimit, now)` with `{limit: 20, windowSeconds: 3600}`: `429 passkey_rate_limited`. For passkey sign-in options: `limiter.check(rateLimitKey('passkey-sign-in-options', ip), config.passkeySignInOptionsRateLimit, now)` with `{limit: 240, windowSeconds: 3600}`: `429 passkey_rate_limited`, and `addressLimiter.check('passkey-sign-in-options-email ' + emailHash, config.passkeySignInOptionsAddressRateLimit, now)` with `{limit: 60, windowSeconds: 3600}`: `429 passkey_rate_limited`. For passkey sign-in: `limiter.check(rateLimitKey('passkey-sign-in', ip), config.passkeySignInRateLimit, now)` with `{limit: 30, windowSeconds: 3600}`: `429 passkey_rate_limited`, `addressLimiter.check('passkey-sign-in-email ' + addressHash, config.passkeySignInAddressRateLimit, now)` with `{limit: 30, windowSeconds: 3600}`: `429 passkey_rate_limited` for email-first sign-in, and `addressLimiter.check('passkey-sign-in-handle ' + handleHash, config.passkeySignInHandleRateLimit, now)` with `{limit: 30, windowSeconds: 3600}`: `401 passkey_sign_in_failed` for usernameless sign-in.

### 1.16 The typed sign-in code refusals

A sign-in email carries a six-digit code alongside the single-use link. A reader can type the code on the page that requested it to sign in without navigating away, preserving the decryption key in tab memory. The endpoint is `POST /api/auth/code`. Section 8 owns the sign-in flow; this subsection owns the codes and refusal rules.

| Case | Status | `code` |
|---|---|---|
| Request body is malformed, not JSON, missing code, or not six ASCII digits | `400` | `invalid_sign_in_code` |
| Sign-in code check rate limited by client IP | `429` | `auth_rate_limited` |
| Missing or invalid request cookie, unknown nonce, expired code, exhausted attempt budget, wrong code, spent link, or superseded code | `401` | `sign_in_code_failed` |

**One uniform failure code for all authentication failures.** Every failure on `POST /api/auth/code` after basic syntax and IP rate limiting returns `401 sign_in_code_failed` with no problem extensions. This covers a missing or malformed `relic_sign_in_request` cookie, an unknown or expired request nonce, an exhausted per-address code attempt budget, a non-matching code, a consumed or expired magic link, and a code superseded by a newer request. Because every failure returns the exact same 401 response, the endpoint provides no oracle: an observer cannot learn whether an address has a pending code, whether a code exists, whether it expired, or how many attempts remain.

**Endpoint processing order and rules.** `POST /api/auth/code` executes these steps in strict sequence:
1. IP rate limiting: `limiter.check(rateLimitKey('auth-code', ip), config.signInCodeRateLimit, now)` with `{limit: 30, windowSeconds: 3600}`: `429 auth_rate_limited` with `retry_after_seconds`.
2. Content type: `content-type` must start with `application/json` (case-insensitive); otherwise returns `400 invalid_sign_in_code`.
3. Body parsing: payload must be a non-array JSON object whose `code` property is a string. ASCII spaces and hyphens are stripped. The normalized code must match `/^[0-9]{6}$/`; otherwise returns `400 invalid_sign_in_code`.
4. Request cookie validation: reads the HttpOnly, Secure, SameSite=Strict `relic_sign_in_request` cookie. If absent or not matching `/^[A-Za-z0-9_-]{43}$/`, returns `401 sign_in_code_failed`.
5. Store lookup: fetches the code row by `signInRequestHash(nonce)`. If missing or `row.expiresAt <= now`, returns `401 sign_in_code_failed`.
6. Charge-before-compare budget check: charges one attempt to the address in the store using compare-and-swap via `reserveSignInCodeAttempt(row.addressHash, now, limit, windowSeconds * 1000)`. If the address has exhausted its budget (default 10 attempts per 86,400 seconds), returns `401 sign_in_code_failed`. The attempt is charged whether the code is right or wrong, and CAS failures throw rather than allow uncharged attempts.
7. Constant-time MAC comparison: compares `signInCodeMac(nonce, code)` against `row.codeMac` using constant-time comparison. If mismatched, returns `401 sign_in_code_failed`.
8. Conditional link consumption: atomically consumes the linked magic link via `consumeAuthLink(row.linkTokenHash)` and deletes the code row. If the link was already consumed or expired, returns `401 sign_in_code_failed`.
9. Success: returns `200` with `{"email": link.email}`, sets the reader session cookie (`via: 'code'`), sets the passkey offer marker cookie (`relic_passkey_offer=1`), and clears the `relic_sign_in_request` cookie.

### 1.17 The private-share refusals

The private-share routes in section 10, and the checks behind them, return the codes below. Each title is the problem title the server sends, and it does not change between occurrences (1.5). These codes sit outside the twelve cases in 1.1. Their status and title come from the plan's problem-code table, and each route's refusals are listed with the route in section 10.

| Code | Status | Title |
|---|---|---|
| `private_access_denied` | 403 | You do not have access to this relik |
| `private_policy_violation` | 400 | Private reliks do not allow that |
| `identity_required` | 409 | Set up a private-share key first |
| `identity_changed` | 409 | The private-share identity changed |
| `identity_exists` | 409 | This address already has a private-share key |
| `invalid_identity` | 400 | Invalid private-share key payload |
| `invalid_statement` | 400 | Invalid signed statement |
| `private_rate_limited` | 429 | Too many private-share requests |
| `owner_required` | 403 | Only the relik's owner can do that |
| `owner_exists` | 409 | This relik already has an owner |
| `fingerprint_mismatch` | 409 | The fingerprint does not match |
| `grant_stale_version` | 409 | A newer version exists |
| `grant_exists` | 409 | This person can already read this relik |
| `invite_not_found` | 404 | No such invitation |
| `invite_claimed` | 409 | This invitation was already used |
| `invite_expired` | 410 | This invitation expired |
| `invite_revoked` | 410 | This invitation was withdrawn |
| `invite_limit_reached` | 409 | This relik has too many open invitations |
| `recipients_changed` | 409 | Who can read this relik changed |
| `version_conflict` | 409 | The relik changed while this was in progress |
| `private_seal_required` | 409 | This version needs its seal |
| `invalid_seal` | 400 | Invalid seal |
| `seal_digest_mismatch` | 409 | The seal does not match the stored version |
| `invalid_wrap` | 400 | Invalid wrapped key |
| `device_not_found` | 404 | No such device |
| `device_revoked` | 403 | This device was revoked |
| `invalid_device` | 400 | Invalid device payload |
| `device_enrollment_expired` | 410 | Device enrollment expired |
| `version_deleted` | 410 | This version was deleted |
| `cannot_delete_current_version` | 409 | Delete the whole relik to remove its current version |
| `request_not_found` | 404 | No such access request |
| `request_limit_reached` | 409 | This relik has too many pending requests |
| `invalid_statement` with `statement_check: kem_key` | 400 | The KEM key is already held by another identity or device, so this statement cannot create or claim it |
| `invalid_device` with `device_check: kem_key` | 400 | The KEM key is already held by another identity or device |
| `invalid_device` with `device_check: replay` | 400 | A device request or owner-bind nonce was already spent |
| `invalid_device` with `device_check: exists` | 400 | A device with this id is already certified |

Request status is one of `pending`, `granted` or `declined`. Each refusal above reuses an existing code; the extension says which check failed, so no new problem code exists for them.

The following members join the problem document's extensions (1.5):

- **`policy_check`** on `private_policy_violation`: one of `title`, `cover`, `ttl`, `owner_email`, `share_verifier`, `share_proof`, or `version`.
- **`identity_check`**, **`statement_check`**, **`seal_check`** and **`device_check`** name the check that failed on the identity, statement, seal and device refusals. The plan names these fields without fixing their values; section 10 lists that as an open item.
- **`access_epoch`** and **`owner_epoch`** carry the epoch values a refusal concerns. The plan names the fields without listing the codes that carry them; section 10 lists that as an open item.
- **`current_version`** on `grant_stale_version`, which the grant refuses with (section 10).

### 1.18 The public-copy refusals

| `code` | Status | When |
|---|---|---|
| `public_copies_disabled` | `403` | The feature is off for this address (create only) |
| `invalid_public_copy` + `copy_check` (`shape`, `size`, `empty`, `title`, `cover`, `key`, `token`) | `400` | A bad create, complete or cover body |
| `public_copy_limit` | `409` | More than 20 live copies of one original |
| `public_copy_unsupported` | `409` | Any other relik action on a public relik, or copying a copy |
| `seal_digest_mismatch` | `409` | The stored bytes differ from the attested hash |
| `relic_removed` | `410` | Revoked, or the original or its version was removed (the cause is not disclosed) |
| `relic_expired` | `410` | The original expired |
| `public_key_unavailable` | `503` | The key service could not unwrap the copy's key; retryable |

These routes also use the existing `owner_required`, `sign_in_required`, `identity_required`, `relic_id_collision`, `invalid_relic_version` and `relic_not_yet_published` codes. `403` and `401` here follow the same rule as section 1.1: each refuses an identified caller.

## 2. Mint placement, the mint response, and counting

**The mint is never a side effect of serving `/{id}`.** That path returns a static shell with no mint, no counter increment, and no cap consumption. The mint is a distinct request the shell makes.

**Private reliks.** Mint is gated for a private relik. The request must carry a session whose identity holds a wrap for the requested version, or the publish token. The version must be sealed and not deleted (section 10). Public mint is unchanged.

This single rule keeps non-executing fetchers off both the open counter and the download cap, and it costs nothing. Slack's fetcher is `Slackbot-LinkExpanding 1.0` and Slack states plainly, "We do not currently honor robots.txt files" ([Slack](https://api.slack.com/robots)). On Safe Links the evidence is weaker and gets labeled as such. A practitioner debugging broken magic links reported "a preceding HTTP HEAD request with a User-Agent of `Go-http-client/1.1`, which we believe to be the safelinks service" ([FusionAuth #629](https://github.com/FusionAuth/fusionauth-issues/issues/629)), which [Authelia #2994](https://github.com/authelia/authelia/issues/2994) later relays when the same breakage turned up there. That's a belief stated as a belief, about behavior the Safe Links documentation cited in 2.3 never describes, so the rule above rests on Slack alone and takes the Safe Links report as corroboration rather than a load. None of those fetchers runs the shell's script. The honest limit: a scanner that detonates with a real browser does run it, and the rule doesn't stop that one.

**`robots.txt` stops indexing by compliant crawlers, and it doesn't stop fetching.** Google says the "instructions in robots.txt files cannot enforce crawler behavior to your site; it's up to the crawler to obey them" ([Google](https://developers.google.com/search/docs/crawling-indexing/robots/intro)). No control rests on it. One interaction worth naming: because "a page is disallowed from crawling through the robots.txt file, then any information about indexing or serving rules will not be found and will therefore be ignored" ([Google](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)), the `X-Robots-Tag: noindex` header the preconditions require does its work on fetchers that ignore the disallow, not on Googlebot. Both controls still ship exactly as locked.

### 2.1 The mint response

`spec-viewer` consumes this. Eight fields:

- **`url`** the signed download URL.
- **`url_expires_at`** RFC 3339, UTC. Lets the viewer reuse a still-valid URL instead of minting again.
- **`relic_expires_at`** RFC 3339, UTC, or `null` when the relik has no publisher-set lifetime. Distinct from the above, because either can outlive the other.
- **`object_length`** the ciphertext object's byte length, so the viewer can refuse before allocating and can detect a truncated transfer. `format.md` 3.3 derives plaintext size from this and `rs`.
- **`object_crc32c`** base64, read from the object's non-editable metadata ([GCS](https://docs.cloud.google.com/storage/docs/metadata)), where CRC32C "is the recommended validation method for performing integrity checks" ([GCS](https://docs.cloud.google.com/storage/docs/data-validation)). Its only job here is separating transport corruption from everything else, which matters because `format.md` 3.5 establishes that a tag failure is indistinguishable from a wrong key. It removes one branch and it cannot remove the others.
- **`mints_remaining`** so the viewer can warn before the cap kills the link rather than after.
- **`version`** the relik version this response's URL, length, and CRC32C describe.
- **`current_version`** the relik's latest version, so a client can discover the available version range without a second endpoint.

**Public reliks add one field and null another.** `content_key` (base64url, 16 bytes) is the copy's key, sent with `cache-control: no-store`, only beside a download URL and under the same rate limits. There is no separate key route. `mints_remaining` is `null`: a public relik has no open limit and its mint never consumes the counter (section 14).

**Excluded, deliberately:** filename, declared mimetype, renderer class, and the container format version. The exclusion of filename is partially reversed on the server-side relik row for Open Graph cards and viewer `<title>`, where a publisher-declared plaintext title (defaulting to the source filename) is now stored, and joined on 2026-10-13 by a per-relic cover image raster stored at `m/cover/{id}/{sha256}` (rendered by default and declined with `cover: false`); but the envelope filename itself and the declared mimetype remain encrypted inside container record 0 and are never sent to the server (`format.md` 3.2). Neither the envelope filename nor the publisher-declared title belongs in the mint response: the viewer already has the title in the HTML shell or reads the filename after decrypting the envelope header. The container format version lives in the fragment (`format.md` 2.2) and a second copy here could only disagree with it. And while the renderer class now appears in `/{id}`'s `<head>` as link unfurl metadata (`format.md` 3.6), it never belongs in the mint response: routing is the viewer's job based on the decrypted envelope header and magic bytes, and putting the class in the mint response would invite routing on an operator-controlled value.

**The mint serves the current version when the request has no `version` field.** This is the existing request shape and keeps the existing behavior. A caller may instead send `{"version": n}` to select an earlier version under 1.8's bounds. The response's `url`, `object_length`, `object_crc32c`, and `version` all describe the selected object, while `current_version` still reports the row's latest version. The signed object path follows `format.md` 3.12 exactly: version 1 is the bare id path, and versions 2 and up use `{id}/v{n}`. The selector changes neither the relik URL nor its fragment key.

### 2.2 Counting

**A refused mint is never an open and never consumes the cap.** Refusals inflate the metric's first clause, which already carries a permanent confound, and a cap-exhausted mint consuming cap would be circular.

**The cap counts per relik id across all versions.** A republish does not reset the counter and does not add a second one; every version's opens draw on the same pool, which is what keeps the worst-case egress arithmetic in the preconditions true per id under republishing. A publisher whose relik exhausts its cap republishes into the same exhausted pool, and that is the deliberate shape: the cap prices the link, not the version, and the link is what the recipient was sent.

**Rate limiting counts each mint request, whatever version it selects.** Comparing two versions costs two mints, and both successful mints consume the relik's shared download cap.

**A repeated successful mint from the same IP on the same relik inside a dedup interval isn't a distinct open. It does consume the cap.** The two counters answer different questions. The open counter is the metric, and what dedup actually catches is a *recipient* reloading the page, because the publisher's own reload is already gone: `docs/frame.md`'s baseline filter drops opens whose requesting IP matches the relik's publishing IP. The cap is the cost control, and the worst-case egress arithmetic in `docs/preconditions.md` collapses if a mint returns a usable URL without consuming it. The dedup itself is bounded by the per-IP download rate limit, which still fires and still returns `429`.

**The cost, stated where the mechanism is.** Dedup keys on IP, so distinct recipients sharing one egress address collapse into a single open. `docs/preconditions.md` says the condition outright, that "corporate NAT collapses many humans into one address", and 2.3's own scenario is a 40-person list inside a Defender tenant, which is the population most likely to share egress. So the dedup undercounts the metric's first clause in precisely the distribution pattern the cap arithmetic below is built on. It fails in the safe direction, making you believe you lost when you won, and it is never a number to present as clean.

**A deduped mint returns the URL already issued for that relik and IP, never a fresh one.** Reusing the live URL is what `url_expires_at` exists for (2.1). Minting a fresh URL on every reload would leave several concurrently valid URLs alive against one unit of cap, which adds a term to the preconditions' worst-case egress arithmetic at zero cap cost, and the cap is the thing that arithmetic is supposed to bound. The one exception is a stored URL whose remaining validity has fallen below the minimum viable validity in section 3; then the server issues a fresh one, clamped as usual.

**The 120-second post-publish window is anchored to publish time and it is not a scanner filter.** Scanner fetches anchor to delivery, and the gap between publish and delivery is unbounded. Tuning the value can't fix that, because the defect is in the anchor. Changing the anchor changes the frame's own metric definition, so it's drift routing back to `frame`. Named here, not proposed.

### 2.3 The cap arithmetic

Safe Links wrapping "is done per message recipient (both internal and external recipients)" and "URLs are scanned prior to message delivery, regardless of whether the URLs are rewritten or not" ([Microsoft](https://learn.microsoft.com/en-us/defender-office-365/safe-links-about)). One relik mailed to a 40-person list inside a Defender tenant therefore draws up to 40 pre-delivery scans, and 40 time-of-click fetches if everyone clicks. Section 2's shell rule removes the non-executing scans, leaving a floor of 40 legitimate mints and a ceiling near 80 where scanners detonate with a browser.

So a cap in single digits, low enough to bound an abuser meaningfully, breaks ordinary email distribution on legitimate traffic alone. The value is `shape`'s and this is its binding constraint.

**Public reliks have no cap.** A `public_copy` mint never calls the consume step and keeps no open counter, so a public page does not stop working at the cap and does not contend on one object's rewrite rate. The per-address rate limits still apply.

## 3. Expiry and time

**Expiry is the publisher's to set, and for a link relik by default there is none.** A link relik is kept until deleted. A publisher may set a lifetime for a link relik in the grant request (`ttl_days`, an integer 1 to 3650); anything else refuses with `invalid_publish_metadata` (1.1 case 12). A link relik with no lifetime never expires: the mint path performs no expiry refusal, and `relic_expires_at` is `null` for it. This reverses the original rule that a TTL was mandatory and operator-set, and the cost is counted in the preconditions: no storage-side reaping exists, an expired link relik's bytes outlive its refusal until explicitly deleted, and the ceiling rests on the download cap and the kill switch rather than on expiry.

**A public relik mirrors its original's expiry.** Its `expiresAt` is a copy of the original's, moves when the original's lifetime changes (extend, shorten or clear), and the original remains the only authority: every serving path resolves the original before answering, so a stale mirror cannot serve a dead copy.

**Private reliks always expire.** The default lifetime is `privateDefaultTtlDays`, 30 days, applied when a private grant omits `ttl_days`. The maximum is `privateMaxTtlDays`, 365 days. A private grant above the maximum refuses with `400 private_policy_violation` and `policy_check: 'ttl'`. Read-time expiry is unchanged, and an expired private relik stops serving at its expiry, as a link relik with a lifetime does.

**A download that begins before expiry completes after it.** The app server isn't in the data path and structurally cannot stop an in-flight transfer. This and the two rules below apply only on a relik with a publisher-set lifetime.

**Signed URL validity clamps to `min(url_validity, relic_expiry)` at mint, on a relik that has a lifetime.** Accepting the overhang adds a term to the worst-case egress arithmetic. The cost of clamping is that a mint moments before expiry yields a URL that dies mid-transfer, so the server refuses to mint below a minimum viable validity and returns `relic_expired` instead. On a relik with no lifetime there is nothing to clamp against and the signed URL runs at its configured validity. GCS caps signed URL lifetime independently: "The longest expiration value is 604800 seconds (7 days)" ([GCS](https://docs.cloud.google.com/storage/docs/access-control/signed-urls)).

**The publishing client's clock is never trusted.** Every timestamp feeding a publisher-set lifetime, the telemetry window, and the retention window is the app server's own, NTP-disciplined. The honest limit is that a skewed server mis-enforces a lifetime silently, and the app can't raise an alarm about its own clock.

### 3.1 Lifecycle, expiry, and erasure

The bucket's storage-side Delete rule is gone. A bucket lifecycle rule acts by age across everything it matches, so it cannot express a per-relic lifetime, and keeping it would have deleted ciphertext for reliks the publisher asked to keep. Expiry is enforced only by the application, at mint, exact to the second, and there is no longer a window where the application refuses while storage is still deciding.

For a private relik, decision 7 adds object rules keyed to `customTime` (`storage.md` section 7.2). The rules remove the live objects one day after the relik's expiry, so the application still refuses at mint, exact to the second, and the bucket removes the bytes later. The bucket's soft-delete retention still holds deleted copies (section 3.2).

Three consequences, stated so nobody "fixes" them by restoring a rule or by serving from an expired object's continued existence:

1. For a link relik with a lifetime, expired bytes stay in the bucket as live, billable storage until something explicitly deletes them. The refusal stops serving; it reclaims nothing. Soft-deleted objects then "incur storage charges until the soft-deleted objects are permanently deleted after the retention duration is over" ([GCS](https://docs.cloud.google.com/storage/docs/soft-delete)).
2. **The ciphertext-hash scan covers expired-but-undeleted objects.** They are indistinguishable from live objects in a bucket listing, and an expired relik is exactly the one an abuse report arrives about after the fact, so expiry is never a reason to skip one.
3. Any published byte-lifetime number counts the lifetime, the indefinite stay until deletion, and the soft-delete window after it. For a relik with no lifetime there is no number to publish, only "kept until deleted."

**Private reliks.** At expiry the refusal stops serving. The bucket then removes the live objects one day after expiry (`storage.md` section 7.2), which is the erasure in decision 7. Deleted copies are held as soft-deleted bytes for the soft-delete retention (section 3.2), so the operator can still restore the ciphertext during that window. This is a known limit, not immediate permanent erasure.

**Public reliks.** A copy refuses at once when its original expires. The bucket removes its row, ciphertext and cover afterwards through `customTime`, and until then they are stored but unservable. Soft-delete then keeps the deleted row, including the wrapped key, and the ciphertext restorable by the operator for 7 days.

### 3.2 Deleted doesn't mean erased

"Soft delete is enabled by default on all buckets and has a retention duration of seven days unless you or your organization have chosen a different policy" and "soft-deleted objects cannot be read or modified" ([GCS](https://docs.cloud.google.com/storage/docs/soft-delete)). Deletion stops serving immediately, which is the half that answers an abuse notice.

**Relik never promises erasure.** The policy is editable at any time, on creation or update, and it remains a decision to make before the first deploy for a narrower reason: a change reaches only objects deleted after it takes effect, so setting it late leaves a tail nobody can retroactively clear.

**The delete-mint race.** A fetch that fails not-found after a successful mint renders as "this relik is no longer available", never as a decrypt failure. Get this backwards and a takedown reads to the recipient as a bad key, and they blame the sender.

## 4. Delete-by-ID and the abuse surface

**The delete endpoint carries an operator credential, and that needs saying out loud.** It lives under the reserved `api` prefix (`format.md` 1.5), with the bulk form and every other operator-facing route, so the whole authenticated surface sits on a path that can never collide with an issued ID. It's the only operator-authenticated surface in the product. Reader and owner identities authorize access to private reliks only (section 10), and they grant an operator nothing. The non-goal bounds the product surface, not the operator's tooling. Read the other way it produces a shared token in an environment variable and no audit trail, built under exactly the time pressure the preconditions describe: Google requires you "promptly review and address any alerts, and remove content where appropriate" ([Google](https://docs.cloud.google.com/docs/security/respond-to-abuse-misuse)), and "if you do not respond to the warning in a timely manner your project may be suspended" ([Google Cloud](https://support.google.com/cloud/answer/7002354)). The credential is per-operator, never shared, and every call writes an audit record naming the operator, the relik ID, the reason class, the timestamp, and the report reference.

**Operator delete means delete every version's object and tombstone the row. The row is never removed by an operator delete.** The preconditions require the object to stop serving *and* upload IP plus timestamp to survive for law enforcement, and deleting both destroys the record the abuse process depends on. With versions, "the object" is each stored byte range the id names, v1 through current (`format.md` 3.12): a delete that left an old version live would leave the abuser's payload servable, and a delete that only tombstoned without removing the bytes would leave them mintable the moment anyone relented. The tombstone is also what makes any `410` possible: without it, every removed relik degrades to `404` and section 1 collapses. And it is what makes the takedown terminal rather than declarative: a tombstoned id refuses every future version with `relic_removed`, whatever publish token is presented (1.7), which is the load-bearing half of delete-by-ID now that republish exists. It retains the normalized relik ID, upload IP, publish timestamp, publishing client name, renderer class, ciphertext hash, delete timestamp, operator identity, private reason class, and report reference, and it lives for the published retention window. The ciphertext hash is a single field filled with the newest version that has bytes; every version's object is hashed and blocklisted during the delete itself, on the rule the next paragraph states, because a republished relik can carry a different payload per version and the tombstone's single field would otherwise lose the ones already caught.

**Delete takes the thread, shared addresses, stop records, decisions, and the commenter index with the relik.** Comments discuss content the operator was just obliged to remove, and a readable discussion of a removed payload is the same disclosure by a longer route. Deleting a relik removes comments, shared addresses, opt-out stop records, decisions (`deleteDecisionsForRelic`), the per-relic commenter index and backfill completion marker, and the `author_relic` index entry, so that a deleted relik's record of who commented, decided, or was shared with does not outlive it. The response names `comments_deleted`, `shares_deleted`, `opt_outs_deleted`, and `decisions_deleted` so a silent cascade is not the kind of deletion nobody can audit later. There is no per-comment operator delete; section 1.9 records why.

**Private documents go with an operator delete.** The operator delete also removes the private-share documents of the relik: its wraps, seals, grants, access requests and owner-index entries (plan 4.7). The idempotent re-delete described above resumes these sweeps too.

**Hash before delete.** A delete that captures no hash permanently loses the ability to blocklist that payload, and it's by then the payload you most want blocklisted. If the scanner already stored a hash, the delete path reads it. If the report beat the scan, the delete path reads the object once, computes the hash, then deletes. **A delete with no hash is refused.** The CRC32C Cloud Storage records is 32 bits and unfit for this, per the preconditions, so this is a real hash over the bytes, and reading them is the operator handling inert ciphertext through the control plane rather than entering the serving data path.

**Delete blocklists in the same call**, because a second call gets forgotten at 3am. It's conditioned on the required reason: automatic for `abuse` and `blocklist_match`, off for `legal` and `operator_error`, with an explicit override either way. The single exception is reporter category `csam`, whose insertion is unconditional and not overridable, for the reason 4.1 gives. Blocklist insertion is idempotent, so a scanner-triggered delete doesn't re-add its own hash.

**Delete is idempotent.** A second delete on a tombstoned ID succeeds and returns the existing tombstone. It never returns `404`. On the delete endpoint, `404` means one thing only: no such relik ID was ever issued. Under a project-level suspension clock, "already handled" and "wrong ID" have to be distinguishable at a glance. Deleting an already-tombstoned ID idempotently resumes every sweep (ciphertext, covers, comments, author index, shares, opt-outs, decisions) to completion and returns the counts of removed items.
**Bulk delete by publishing IP and time window** ships with the single-ID form. Real notices are about campaigns, and without it the operator hand-loops an endpoint never designed for it. The operator credential is exempt from the public per-IP limiters, since those would otherwise throttle the operator's own takedown tooling, and that exemption is precisely why the credential is per-operator and audited.

**Owner hard delete.** `POST /api/relics/{id}/delete` is the owner's own removal and is separate from operator delete. It takes an owner session and `{attestation}`, where the signed `delete` statement names `all` or an ascending list of unique versions. Both public and private reliks take it, for the identity bound as the relik's owner (`owner_required` otherwise, including for a relik with no bound owner). A link relik has no per-version owner records, so it takes `all` only and refuses a list with `invalid_statement` (`versions`). `all` removes the row, private documents, comments, decisions, signing records, receipts and every version's object. An id-only owner tombstone remains, without a publishing IP, ciphertext hash or reason. A list including the current version is refused with `cannot_delete_current_version`. The owner's access log is kept for its retention (section 10.6). The live objects go at once. The deleted bytes stay soft-deleted for the bucket's retention (section 3.2), so this is removal from serving and storage, not immediate permanent erasure: Cloud Storage offers no early purge of a soft-deleted object.

Signing requests and receipts are removed with the whole relik; the deletion response reports `signing_deleted`. A private version with an open signing request is refused with `signing_in_progress`, and a locked version with `version_locked`. The store marks versions deleted in the same compare-and-swap that checks those locks, before removing their wraps, seals and ciphertext. A signing request must likewise check `deletedVersions` in the compare-and-swap that sets `signingOpen`, so deletion and request creation cannot both win.

Finite-lived public signing records carry a lifecycle deadline and become eligible for erasure one day after it. After expiry, signing reads remain available while writes are refused; a tombstone refuses both. Changing the lifetime to never removes the deadline by a generation-conditional rewrite; extending it moves the deadline forward. Shortening a public lifetime leaves signing records at the later erasure time, so they can remain readable beyond the shortened expiry.

The portable verifier is stricter on trailing authenticator data: it rejects extra bytes with ED clear, even when the server's existing assertion verifier accepts the signature. Every signing attestation must also pass the portable verifier. The server verifier additionally checks the stored user handle and optional signature counter, which the offline verifier does not have.

Live objects are removed at once when the owner deletes. The deleted ciphertext, wrap records and metadata stay soft-deleted under the bucket's soft-delete retention (section 3.2 and `storage.md` section 7.1), so the operator can restore them during that window. The removal is not immediate permanent erasure.

### 4.1 The abuse form

**The form strips the fragment client-side and server-side.** A reporter will paste the whole URL. Storing it puts the key in the operator's hands and converts "we structurally cannot read it" into "we chose not to", which undermines the posture the preconditions list as lawyer-bound. Pasting into the address bar is harmless; the textarea is the exposure. The server-side strip is the one that counts, because it's the only one a no-JavaScript submission reaches. The published policy asks for the relik ID alone.
**The email alias cannot be defended this way and is a stated residual.** A reporter mailing a full URL to the alias has already delivered the key, and there's no intercept point. It ships anyway, because the alias is a go/no-go obligation.

Required fields: the relik ID (accepting a full URL and stripping the origin and everything from `#`), a category of `malware`, `phishing`, `csam`, `copyright`, `legal_process`, or `other`, a free-text description, and reporter contact, optional except on `copyright` and `legal_process`, which also require the issuing authority and a reference. The categories track the published prohibited-content policy, which in turn tracks the GCP Acceptable Use Policy's prohibition on distributing "viruses, worms, Trojan horses, corrupted files, hoaxes or other items of a destructive or deceptive nature" ([GCP AUP](https://cloud.google.com/terms/aup)). **The category-to-reason-class mapping is fixed here**, because leaving it to the operator's judgment at 3am is how a payload escapes the blocklist. `malware`, `phishing`, `csam`, and `other` set reason class `abuse`. `copyright` and `legal_process` set `legal`. The remaining two classes are operator-originated and no reporter category ever produces them: `blocklist_match` comes from the scanner, `operator_error` from the operator's own mistake. The class decides whether the delete blocklists per section 4, and it never changes the public code, which stays `relic_removed` per 1.4.

**`csam` blocklists regardless of how the report arrived, and the override doesn't reach it.** CSAM frequently arrives as legal process, a court order or a referral rather than a webform report, and `legal` is the class that by section 4's rule skips the blocklist. That's the payload you most want blocklisted, so the category tracks what the report describes rather than the channel it came down: content described as CSAM takes category `csam`, class `abuse`, and an unconditional blocklist insertion. The explicit override available either way on every other class is not available on this one. **The form works without JavaScript**, as a plain form POST.

**The published SLA in hours is `shape`'s.** It must account for the named human's timezone and their named backup, the gap between a report arriving and being seen, and the fact that Google publishes no suspension timeline beyond "timely", so the number has to be same-day-safe. The clock starts at arrival, not at triage.

**The coverage limit, plainly:** the SLA measures responsiveness on reports **received**. It is never coverage. The operator cannot inspect content, so unreported abuse is invisible by construction and there's no denominator. A month of zero reports is either a clean service or a dead intake, and from the inside those are identical.

**A takedown reaches public reliks both ways.** A takedown of an original destroys every public relik made from it, under the same operator, reason and report reference; each copy's ciphertext hash is recorded, and the response reports `public_copies_deleted`. A takedown of a public relik destroys its wrapped key and ciphertext, keeps its row as the audit record, and returns `origin_relic_id`; the original is not removed automatically, and the operator decides.

## 5. The published disclosure statement

`docs/frame.md` conditions its telemetry trade on this document existing and being readable first: "Publishers must be able to see all of it in a published privacy statement before they publish." No other unit specifies it.

It lives at a stable URL, is linked from every relik page beside `/abuse`, and its URL is surfaced by the publish tool before a first publish (`spec-publish-contract` owns how). Required contents:

Items 1 to 10 describe link reliks, whose key is in the URL fragment. The paragraph after item 10 is the statement for private reliks and governs them.

1. **The telemetry trade.** The coarse renderer class, named as its thirteen values (`markdown`, `code`, `html`, `jsx`, `image`, `pdf`, `model`, `media`, `archive`, `binary`, `otio`, `notebook`, `folder`); the publishing client name; IP-correlated open activity; the optional publisher-declared plaintext title (defaulting to the source filename) stored on the relik row and served in link unfurls and the viewer document `<title>`. The class was already in the telemetry enumerations collected for the operator. What changed is its audience: it is now public metadata, served on link unfurl cards (`og:description`, `twitter:description`, and the fallback `<title>`) to anyone who fetches the link, rather than known to the operator alone. Stated as what it moves the operator and the recipient from and to: from knowing nothing to knowing what kind of thing was published, its public title when declared, and roughly how often it was fetched. Metadata, never content. The statement must note that removal (tombstone) and expiry stop serving both the title and the class, reverting the unfurl card to the constant fallback card (`A relic` with description `An encrypted file. It opens in your browser, and only someone holding the whole link, including the part after the #, can open it.`). It must also note that declining a title does not hide the class: the title is declinable, but the class is derived from the bytes and is not declinable.
2. **The transcript disclosure.** The publish tool must return the full URL including the fragment, because relaying a usable link is the product, so **the key enters the model's context and the session transcript on every publish**. Zero-knowledge holds against the Relik operator. It does not hold against the model provider or the transcript store, and this is structurally unfixable rather than a defect to schedule.
3. **The served-JavaScript caveat**, as the frame already locks it: the decrypting code is served by the party the claim is made against, so it's a statement about operator intent rather than a property a recipient can verify.
4. **The correct form of the fragment claim.** "The key never reaches a server" is wrong unqualified. The honest form is **"your browser never sends the key to Relik's servers, except for a public relik"** (section 14). **A private relik's link secret is a second exception, and only when the owner presses Send**: the service and its mail provider then see the whole link while sending it (10.11). `/policy` says so.
5. **Retention, per sink, with its own window each.** Application records, edge and load balancer logs, GCS access logs where enabled, the intake mailbox or ticket queue, and soft-deleted object bytes. Listed separately rather than as one number, because a single figure is the claim that goes false first. It states that deleted does not mean erased, per 3.2, and that a relik's ciphertext is kept until deleted, because nothing reaps it by age.
6. **The network capability of rendered content, and its removal.** Content that renders on the usercontent origin, HTML and JSX, still executes in the recipient's browser, but the frame is served a policy permitting no remote source of any kind, so it cannot fetch, cannot load an external image or font, cannot open a WebSocket or an EventSource, and cannot beacon. The disclosure states this as an enforced property with its cost attached, because the cost is what a publisher actually meets: a page expecting a CDN stylesheet, a CDN script, a remote font, or a remote image renders without them, and a publisher who needs those must inline them. It also states the limit of the claim, since the isolation is about network and cross-origin reach and not about safety: the code still runs locally, can consume CPU, and can render whatever its author wrote. Popups are removed by the sandbox attribute rather than by the policy, because a popup opens a top-level context the frame's policy does not govern. The origin boundary continues to keep such content away from the decryption key, which never leaves the link and the recipient's browser. The viewer page carries a compact marker linked to this statement (`spec-viewer`), rather than reproducing the statement before the content renders.
7. **Version history. For a link relik, anyone holding the link can fetch every version it has ever held, and the same fragment key decrypts every version in the recipient's browser, so republishing does not withdraw earlier content and is not a redaction mechanism.** For a private relik, each version has its own key, a reader opens only the versions that were granted to them, and revocation stops serving them at once. A reader keeps anything already opened.
8. **Comments, sharing, and notifications. For a link relik, anyone holding the link can list the thread. Every comment body is ciphertext derived from the fragment key (`format.md` 3.13), so the operator cannot read it.** For a private relik, the thread is listed only to a session with access to that version, and each comment is ciphertext under its version's comment key (`format.md` 3.13). A comment is attributed to a verified email address or to the publisher. Asking for a sign-in email delivers the plaintext address to the mailer, which is not avoidable and is one of identity's prices. For a link relik, a verified address is not an access control: anybody with the link plus any real mailbox can comment. When someone comments or a new version is published, Relik emails everyone following the relik: every verified commenter, every shared address, and the owner address, minus the author of the comment and anyone with a stop record. A publisher comment emails everyone except the owner address. Comment notification emails name the commenter (their verified address or 'The publisher'), disclosing the commenter's address to everyone on the list, including third-party shared addresses that never interacted with the service. For a link relik, outbound notifications name the relik's plaintext title and who commented, but never quote the ciphertext comment body, never include the fragment key, and link to the keyless relik URL. For a private relik, notifications are generic (section 8) and name neither the title nor the commenter. Outbound notifications and change notices share rate limits: at most one email per recipient per relik per 10 minutes, and all-relics outbound volume is capped by a global fuse (`config.changeNoticeRateLimit`). Every notification email carries an unauthenticated stop link and RFC 8058 one-click unsubscribe headers stopping all emails about that relik for that address. Shared addresses are stored in the clear, opt-outs are stored as SHA-256 hashes, and the unsubscribe key is stored permanently. Failure logs record address hashes and redact recipient addresses. `/policy` renders this item.
9. **The per-relic cover image trade.** At publish time, the client renders a 1200x630 image of the first screen on the publisher's machine and uploads it via `POST /api/relics/{id}/cover`. This image is stored server-side in the clear and served to anyone fetching the link without the key, including chat platforms, link unfurl crawlers, and their caches. `cover: false` declines. Republishing with `cover: false` clears the stored cover. Takedown deletes it. When no cover is uploaded, or when the relik is expired or tombstoned, the fallback card `/assets/card.v1.png` is served. For OpenTimelineIO timeline reliks (`otio`), unencrypted first-screen media rendering is skipped by default, and link unfurls use a generic card carrying the publisher-declared title and format label to prevent referenced media frames and track metadata from leaking into unencrypted preview cards.
10. **The failed-open signal.** The viewer checks the key against the first record before downloading the rest and cancels the download when it fails (`viewer.md` §6.4), so the storage provider and anyone watching the connection can see an open that stopped after its first block, which usually means a wrong key. The statement says so in one sentence. The key is never sent and cannot be derived from the stop. For classes that render, the operator could already infer a failed open, because the comment-thread request follows only a successful decrypt. For archive and binary reliks the signal is new.

**Saved values disclosure.** `/policy` must say what section 15 stores and sees; that a saver's email address is visible to everyone who can open the relik; that the publisher and every reader can read what is saved; and that an HTML or JSX page can send what a consenting reader enters, and page code can save something the reader did not choose within about five seconds of their input.

**Live presence disclosure.** `/policy` must describe presence on public and private reliks before anyone publishes. It must say that a signed-in reader receives presence while viewing a supported relik, and sends one encrypted, fixed-size update per second only while suggesting with the tab visible. It must name what the relay and the edge can observe: the key-derived room ID, IP address, user agent, connection and disconnection times, number of sockets in a room, frame sizes, and sending cadence. That cadence reveals when a reader is suggesting. The room ID does not name the relik, but the operator can usually correlate it with other requests by IP address and time. The browser also sends its same-origin session cookie; the relay does not read it. The disclosure must identify applicable connection-log retention and say that the relay cannot read cursor positions, typing ranges, display names, or typed text. Section 8.1 specifies the endpoint and limits.

**Error report disclosure.** The service and viewer report uncaught errors automatically; the relic-mcp client reports only when its user sets `RELIC_ERROR_REPORTS=1`. A submitted report has exactly `v`, `source`, `errorClass`, `route`, `revision`, `frames` and `count`. Scrubbed reports may become public issues in the Relik issue tracker; an issue also contains a derived `fingerprint`, a `builds` list and a seven-day count (`count7d`). Reports exclude content, keys, fragments, relik IDs, email addresses, IP addresses, user file names, URLs, error messages and free text. The request carrying a report is logged with the sender's IP address, so it can be matched by time and address. An automated agent may read a public report and propose a change; a person reviews it before it ships. Error report records in logs are kept 30 days. The public issue stays until deleted.


10. **Decisions, passkeys, and version digests.**
> **Decisions.** When a signed-in reader approves or rejects a version in the viewer, the service stores that decision in the clear: the verdict, the reader's verified email address, the version number, the SHA-256 of that version's ciphertext, the id of the passkey, or of the authorized browser, that confirmed it, and the time. Anyone holding the relik's link can read its decisions. Decisions are never edited or deleted, except that removing a relik removes its decisions with it.
> **Passkeys.** A passkey is registered to a reader's verified address. It confirms decisions, and it can sign that reader in instead of a link. A browser its owner authorized can do both too. The service keeps one record per address, filed under a hash of the address: the address itself, the random user handle its passkeys carry, and for each passkey its public key, credential id, signature counter, and when it was created and last used. A second entry, filed under a hash of the user handle, points to that record, so a passkey can sign you in without your typing the address. The first passkey registered for an address is trusted on first use, and only a session that a sign-in email started in the previous 15 minutes, by its link or its code, can begin adding it; adding another requires confirming with an existing one. Whenever a passkey is added, the service emails that address to say so, with the time and how many passkeys the address has. That email has no stop link, because it is about the address rather than a relik. Signing in with a passkey sends no email, updates that passkey's counter and last-used time, and starts the same session a link does, except that the session records a passkey started it. If you type your address to use a passkey, the service answers the same way whether or not that address has one. The service never receives a private key.
> **Version digests.** To bind a decision to exact content, the service reads each version's ciphertext once and stores its SHA-256. It reads ciphertext only and holds no key.
**One more, assigned by `format.md` 3.8: the length leak.** Ciphertext length reveals plaintext length to within a record, so alongside the class, title, and cover image the operator learns something like "an image of roughly 2.4 MB". For an OpenTimelineIO archive, the length is that of the whole archive, which can include a rendered program added under `format.md` 3.19. The operator sees one number and cannot tell whether it includes a rendered program. A relik with no program has the length it had before. The published statement must say that an OpenTimelineIO relik's length can include a rendered program. Whether the container pads to buckets is `shape`'s, and the disclosure appears under either branch.

**Public reliks are the exception to the claim.** `/policy` says so wherever it says the service does not receive a key: the service holds a public relik's key and can read it, its title and cover (both off unless the owner turns them on) are readable by anyone with the link, and storage soft-delete keeps a deleted key and ciphertext restorable by the operator for 7 days. Nothing scans public reliks.

The statement for private reliks is the paragraph below, verbatim. `disclosureStatement()`, served by `GET /policy`, carries the same paragraph (plan 4.7 and 4.14). The viewer's private cards (the signed-out relik card and the dashboard) show a two-sentence summary of it and link to `/policy` for the whole paragraph, so the paragraph itself is read only there.

> **Private reliks.** A private relik's link carries no key. Each reader who is let in has their own encrypted copy of each version's key; the service stores those encrypted copies and never the plaintext keys. It stores each person's private-share key encrypted under a secret derived from their passkey. After a successful unlock, the browser can remember an encrypted copy of the passkey-derived key alongside a non-extractable browser key. That key opens the person's identity bundle, which contains decryption and identity-signing material. One unlock covers every private relik that person can read in that browser: a later open needs a valid sign-in and current access to that relik, but not another passkey tap, and neither does showing their own fingerprint. Granting and revoking access still ask for the passkey. Clearing this site's data removes the remembered unlock, and removing the passkey or replacing the private-share key ends it. Someone who can use your signed-in browser can open every private relik you can read. A compromised service or service-origin script can use the identity's keys while you are signed in. Someone who captures the service seed together with usable browser state and the encrypted bundle can retain identity-wide key access even after this relik's access is revoked. Revoking access blocks future service-authorized opens; it cannot recall material already delivered or deliberately saved. To let someone in, the service records who asked and who granted, the email addresses involved, the public keys, and a signed record of each grant and revocation. It keeps an access log of requests, grants, revocations, key fetches and deletions for the owner, for the retention the owner sets. Private reliks carry no title or cover, always expire, and their notification emails say only that there is activity on a relik, except the email to the owner when someone asks for access, which names the requester and gives their fingerprint. The JavaScript that decrypts them comes from this service, the same as for every relik.

## 6. When the key reaches a third party without Relik doing anything wrong

`spec-viewer` owns redirects the viewer issues. This section owns the cases where the key leaves via somebody else, which the fragment guarantee never covered, because it's a statement about what a browser puts in a request and not about what a human pastes.

Private relik URLs carry no fragment, so the redirect rule below concerns link reliks. A private link has no fragment, which means there is no key in it for a redirect to carry or lose.

**The redirect rule, assigned here by `format.md` 5. The test is the destination's trust boundary, not its origin tuple:** the service origin and its host and scheme variants are all Relik, the usercontent origin is not, and that's the line the fragment must not cross. **Leaving the service, an explicit, possibly empty, fragment in `Location` is mandatory**, which is how [RFC 9110 §17.11](https://www.rfc-editor.org/rfc/rfc9110.html) scopes its own remedy, to ensuring that "redirects to other sites include a (possibly empty) fragment component in order to block that inheritance". That half covers the service origin redirecting to the usercontent origin, plus any CDN or load-balancer redirect the application doesn't author that lands off the service domain. **Staying anywhere inside the service, including its host and scheme variants, the fragment is deliberately omitted so inheritance carries the key through**, which covers legacy or renamed paths, trailing-slash normalization, apex to `www`, and HTTP to HTTPS. An empty fragment on any of those is a deleted key and a recipient on the "link is missing its key" screen holding a link that was never broken. `format.md` 5 and `viewer.md` 1.7 develop both halves; this document states the rule because section 6's third-party cases run on the same inheritance mechanism.

There's no canonicalizing redirect for ID case (`format.md` 1.1), so a relik is served on every accepted spelling of its ID. **Cache keys, per-object download-cap accounting, and log correlation all normalize before keying**, or they fragment across spellings and the cap stops being a cap.

**Link shorteners.** Pasting the full URL into a shortener's form transmits the key in a request body and stores it on that service. Nothing technical prevents it. The shortened link usually still works, because the click-time redirect inherits the fragment, which is the same mechanism above working in the user's favor.

**Enterprise link rewriters.** Safe Links wraps scanned URLs "using the Microsoft standard URL prefix: `https://<DataCenterLocation>.safelinks.protection.outlook.com`" ([Microsoft](https://learn.microsoft.com/en-us/defender-office-365/safe-links-about)). Proofpoint rewrites messages to point at its "URL Defense Redirector service" and documents only that "rewritten URLs are specially encoded to survive forwarding and other manipulations" ([Proofpoint](https://help.proofpoint.com/Threat_Insight_Dashboard/Concepts/How_do_I_decode_a_rewritten_URL%3F)). **Neither of those pages says a word about fragments.** Three outcomes are structurally possible:

1. The `#` is percent-encoded into the wrapper, so the key is transmitted to and logged by that vendor.
2. It's left unencoded and stays on the wrapper, surviving to the relik through redirect inheritance.
3. It's dropped, and the relik is un-openable in a way that looks exactly like a wrong key.

**A pre-launch empirical test is mandatory.** Publish a real relik, mail it through a Defender for Office 365 tenant, and record what arrives. One message settles an outcome no documentation states. **Until it runs, the disclosure statement's wording must be correct under all three**, which means it says the key may reach an enterprise mail security vendor and does not assert which.

The Proofpoint fragment question joins the unresolved list in `docs/preconditions.md` section 5, beside the Proofpoint host-to-parent blocklist question already open there.

## 7. Routed to `shape`

Seven items, and only these seven.

1. **Edge fidelity for the statuses section 1 fixes.** No status, code, or distinction in section 1 is `shape`'s; all of them are settled there. What is `shape`'s: which of those statuses the deployed edge can actually produce under load shedding, and the edge's substitute behavior where it can't emit a problem document (1.5). Read this item as edge behavior only. Nothing in it reopens the table.
2. **The per-object download cap value.** Priced against 2.3's arithmetic: a floor of 40 legitimate mints for a 40-person distribution list, near 80 where scanners detonate, against GCS internet egress at $0.12/GB for the first TB ([pricing](https://leanopstech.com/blog/google-cloud-storage-pricing-2026/)).
3. **The publisher lifetime ceiling.** Settled by reversal: reliks do not expire unless the publisher sets a lifetime, and the accepted ceiling for one is 3650 days (`decisions.md` 3). No lifecycle regime is involved, because no storage-side rule exists; enforcement is only at the application layer (3.1).
4. **The signed-URL validity window**, including the minimum viable validity below which a clamped mint is refused (section 3), bounded above by 604800 seconds.
5. **The retention window.** A retention window shorter than the age of reliks still being opened silently stops the metric's publishing-IP filter firing on older reliks, and with reliks that never expire no TTL bounds that age. It also bounds how long the tombstone and the mint log's `code` survive, which the cap-exhaustion cost in 1.2 depends on.
6. **The published SLA in hours**, against the inputs in 4.1.
7. **The mint dedup interval.** Whether a refused mint counts as an open, and whether a repeated one does, are rules and they're fixed in 2.2: refused never counts and never consumes cap; a repeat inside the interval isn't a distinct open and does consume cap. The interval's value is `shape`'s, and it interacts with the frame's 120-second window.

Items 3 and 5 describe link reliks. A private relik always expires (section 3), by default after 30 days and never beyond 365 days, and its access log has its own retention (section 10.6).

**Private-share response fields.** For a private relik, `POST /api/grant` returns the public grant fields with `access: 'private'`, `access_epoch: 0` and `owner_epoch`. Its `relic_expires_at` is set, because a private relik always expires. `POST /api/challenge` returns `private_shares: {default_ttl_days, max_ttl_days}`, the capability signal for relic-mcp (plan 4.7). No private route returns key material, and no route accepts PRF output (section 9.3).

## 8. Comments and the one identity

**A comment is ciphertext the server stores and cannot open.** The envelope, the key derivation, and the plaintext caps live in `format.md` 3.13. This document owns the HTTP surface, the attribution, and the verified-address identity that commenters use. Private reliks add a second, separate identity: the private-share identity of section 10, whose private keys the service never holds.

**Read: `GET /api/relics/{id}/comments`.** Unauthenticated, oldest first, a JSON array of rows, never an object wrapping them. Each row carries `comment_id`, `author`, `created_at`, `ciphertext`, and the version of the relik it was made on. The ciphertext is the exact string `@relic/format` produced; the server never rewrites it. A missing relik is `404 relic_not_found`. A tombstoned relik is `410 relic_removed`. A client that receives a non-array treats the thread as unusable rather than empty, because wrapping the rows would otherwise read as a quiet day.

**Comments on a private relik.** The read and write rules above are for link reliks. On a private relik, `GET` requires a session with access and returns only comments on readable versions. `POST` requires a `version` and a wrap for it, or the publish token. `PATCH` and `DELETE` apply the same access check as well as the author rules above (section 10.1).

**Write: `POST /api/relics/{id}/comments`.** The body is JSON with `ciphertext` and, for the publisher path, `publish_token`. The session path carries the `relic_session` cookie instead. The response is `201` with `comment_id`, `author`, and `created_at`. Kill switch, tombstone, and relik existence all refuse before the body is stored. The stored author is the literal `publisher` or the verified email, never a display name: display names live inside the ciphertext (`format.md` 3.13) and this server cannot read them.

**Delete own: `DELETE /api/relics/{id}/comments/{comment_id}`.** Same attribution as write. The author of the existing row must match. A valid publisher token identifies `publisher`, not a reader; an invalid supplied token is refused even when a valid reader session is present. Success is `204` with no body. A mismatch is `403 comment_forbidden`; a comment not found under the requested relik is `404 comment_not_found`.

Only the selected row is removed, including its ciphertext and edit and resolution metadata. Replies and their parent references remain unchanged, even if their parent or an intermediate reply was deleted. Relik offers no application undo, restore, or deletion history. This is not a promise of physical erasure: storage retention, previously delivered notifications, and copies elsewhere are separate. Deletion sends no deletion notice. A verified author's commenter registration is removed only if that author has no remaining comments on the relik; sharing and ownership are separate notification sources and are not removed by comment deletion.

**Patch: `PATCH /api/relics/{id}/comments/{comment_id}`.** The body is JSON with optional `ciphertext` and optional `resolved`. The two fields are settable by different people and the request is authorized per field rather than per caller: `ciphertext` for the comment's author only, by the same rule delete already uses (a verified session whose address equals `author`, or the relik's publish token when `author` is the literal `publisher`), stamping `edited_at`; `resolved` for the comment's author or the holder of the relik's publish token, stamping `resolved_at` and `resolved_by`. Setting `resolved: false` clears the resolution. Read: `GET /api/relics/{id}/comments` rows carry `edited_at`, `resolved_at`, and `resolved_by`, each an ISO string or `null`, exactly as they are stored. Success is `200` with `{comment_id, author, created_at, edited_at, resolved_at, resolved_by}`. Refusals reuse the codes above: `comment_not_found` (404), `comment_forbidden` (403), `invalid_comment` (400), and `nothing_to_change` (400).
**Sign-in: link or passkey.**
**Sign-in: link, code, passkey, or an authorized browser (section 16).**

1. *Link sign-in: `POST /api/auth/request` then `GET /api/auth/callback`.* The request always answers `202`. A well-formed address mints a single-use link, hashed at rest, valid for a short TTL. The body is `{email, relic_id}` or `{email, return_to}`; `relic_id` becomes `/{id}` when `return_to` is absent. `return_to` must be a same-origin path (starts with `/`, not `//`); an absolute URL is dropped and the callback lands on `/`, because a sign-in link that leaves the service would take the session cookie with it. Following the link spends it, sets the HttpOnly Secure SameSite=Lax `relic_session` cookie, and sets a non-HttpOnly `relic_passkey_offer=1` marker cookie (Path=/, Secure, SameSite=Lax, Max-Age 600 s) so the viewer can offer passkey enrollment to returning browsers that have not dismissed it, then redirects to that path. The fragment is the caller's to keep: the server never sees it and never needs to. The session row records `via: 'link'` and its `createdAt`, which is what lets it begin adding the address's first passkey for the next 15 minutes (1.15). A spent or missing token is `401 invalid_session`.

2. *Passkey sign-in: `POST /api/auth/passkeys/sign-in/options` then `POST /api/auth/passkeys/sign-in`.* A returning reader who registered a passkey can sign in without email. The options endpoint issues a challenge (usernameless or email-first padded with HMAC decoys). The sign-in endpoint verifies the WebAuthn assertion, sets the same `relic_session` cookie as a magic link, and sets no offer marker cookie. Its session row records `via: 'passkey'`, so it can never add an address's first passkey (1.15).

3. *Code sign-in: `POST /api/auth/request` then `POST /api/auth/code`.* The sign-in email carries a six-digit code alongside the link. The reader types the code into the page that asked, without navigating away, so the decryption key stays in tab memory. The browser submits `{"code": "123456"}` with the HttpOnly `relic_sign_in_request` cookie that was set on the 202 request. The server verifies the cookie, charges one attempt against the address's daily budget in the store before comparing, checks the code against a nonce-keyed HMAC, spends the mailed link, clears the request cookie, and answers `200` with `{"email": "<address>"}`. It sets the same `relic_session` cookie and the same `relic_passkey_offer=1` marker cookie as the link callback. The session row records `via: 'code'` and its `createdAt`, allowing it to add the address's first passkey within `passkeyFreshLinkSeconds` (1.15). Verifying the code spends the link, following the link spends the code, and every failure gives `401 sign_in_code_failed` (1.16).
**First paint: `GET /api/auth/session`.** `200` with `{email}` when the cookie is live, `{email: null}` when it is not. Never `401`. Every anonymous load would otherwise hit a status the public surface is not allowed to emit except on a write, and a missing session is the ordinary state of a reader, not a failure.

**Dashboard thumbnails: `GET /api/covers?ids=a,b,c`.** Answers `200` with `{covers: {<id>: "/<id>/cover/<sha256>.<png|jpg>"}}` for up to 100 named reliks. A relik is left out when it is absent, tombstoned, expired, private, has no cover, or has a cover for an older version, which is the same rule that decides the shell's `og:image`. An id that does not parse is skipped, and more than 100 ids is a `400`. It needs no session and reveals only what the relik's link preview already shows to anyone holding the link. The dashboard asks once per relik it lists, draws the cover into the row's thumbnail, and keeps its drawn tile for any relik the answer leaves out or whose image fails to load.

**The cookie is the session.** It is never the comment key. On a link relik the key stays in the fragment of the link. A private relik's key is never in any URL (section 10). A session that outlives the cookie's Max-Age is dead even if the row is still in the store, because expiry is checked at the point of use.

**Identity is reachability, not permission, on a link relik.** A commenter is somebody whose mailbox accepted a link or code. That is the whole of what "verified" means here, and on a link relik it is also the whole of what it buys: a thread other link-holders can read, attributed to an address an agent can act on. It does not buy an account, a profile, a permission, or a way to un-publish. A private-share identity is different. Once an owner grants it access to a version, it can read that version, and that grant is a permission (section 10).

**What an edit and a resolution disclose.** A comment now carries an `edited_at` stamp, so the operator learns that a comment's body was replaced and when, though still never a word of what it says or said. There is no edit history: the service holds one ciphertext per comment, so an edit overwrites, and what is on offer is the fact that it happened, not the earlier text. The resolution is deliberately not encrypted, because it decides whether a republish is blocked, which is an answer the service gives before any key exists on its side, so there is nothing on its side to seal it with. The operator therefore learns that a comment was settled and by which address, and still cannot read a word of it.

**Comment notifications to all participants.** When a comment is posted on a relik, the service emails everyone involved in it: every verified commenter (`listCommenters`), every shared address (`listShares`), and the relik's registered owner address (`row.ownerEmail`), minus the comment author (case-insensitive), minus anyone with a stop record for that relik (`isOptedOut`). A comment from the publisher (author `publisher`, using the publish token) emails everyone except the owner address. The notification email names the commenter (their verified email address, or 'The publisher'). It never quotes the comment body, never contains the decryption key, and links to the keyless relik URL `${config.serviceOrigin}/${relicId}`. Everyone on the list, including third-party shared addresses, sees the commenter's address. The relik's owner receives owner wording ('commented on your relik' or 'left a comment on <title>', with 'Open the link you hold for this relik to read and answer the comment.'). An answered commenter (whose comment id was targeted by `addresses` on the new comment) receives reply wording ('answered your comment on <title>', with 'Open the link you hold for this relik to read the reply.'). All other recipients receive 'commented on <title>' with a reason line ('you commented on this relik', 'the person who published this relik shared it with you', 'someone with this relik's link shared it with you', or 'you are its owner'). Comment notices and change notices share the same per-recipient burst limiter: at most one email per recipient per relik per 10 minutes on `notify ${relicId} ${address}` (`config.notificationRateLimit`), dropping later comments in the window. Outbound notifications across all reliks count against the global fuse `config.changeNoticeRateLimit` (key `change-notice`), checked before performing recipient preparation. Every notification email carries an unauthenticated stop link and RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers. Comment edits and comment resolutions send nothing. Tombstoned, expired, or download-cap-exhausted reliks send nothing. When batch sending is supported, emails go out in chunks of up to 100 via Resend's batch endpoint with per-email headers, re-checking the current relik row, tombstones, and opt-outs immediately before each batch chunk or send. Limiter and fuse credits are charged only for recipients actually dispatched. Batch failure logs record only controlled fields (status code, error code name, and recipient hash) and never provider error text.

**Change notices.** When a relik is republished, the service sends change notices announcing the new version. Notices fire on first sight of the new version's object in storage: either upon upload completion (`POST /api/relics/{id}/complete`) or during lazy discovery at the first mint (`POST /api/relics/{id}/mint`). They are claimed by a compare-and-swap on `noticePending` in the store (`claimVersionNotice`), running at most once per version. Notices never fire for version 1, never when republish specified `notify: false`, and never for expired, removed, or download-cap-exhausted reliks. Version notices and comment notifications share the same unified recipient collection and fan-out helper (`fanOutNotifications`): normalizing every candidate address with `trim().toLowerCase()`, skipping the comment author or version publisher, and skipping any address whose SHA-256 hash is in the relik's opt-out list. Each recipient is evaluated during dispatch with `limiter.check('notify ' + relicId + ' ' + address, config.notificationRateLimit, now)`, sharing the burst limiter across comment notices and version notices. Outbound notifications count against the global fuse `limiter.check('change-notice', config.changeNoticeRateLimit, now)`, charged at dispatch for active recipients. The outgoing message subject is `title ? 'New version of "' + title + '"' : 'New version of a relic'`. The body provides the unfragmented relik URL `${config.serviceOrigin}/${relicId}`, notes that Relik never holds the decryption key, states the reason for receipt, and provides the unauthenticated stop URL. Outbound mail headers include RFC 8058 one-click unsubscribe.

**Sharing and reader authority.** `POST /api/relics/{id}/share` allows registering email addresses that were never verified with the service. The service never sends a share email: the email is composed on the sharer's machine (in the client or the web viewer) and sent from the sharer's own mailbox so the decryption key never touches the service. The share endpoint accepts two authorities, and exactly one must be present: publisher authority (`{ publish_token, emails }`) authenticated against `publishTokenHash` (refusing with `403 invalid_publish_token` on failure), or reader authority (`{ share_proof, emails }` plus a valid `relic_session` cookie). For reader sharing, a missing or invalid session cookie returns `401 sign_in_required`; an older relik lacking `row.shareVerifier` returns `409 share_unavailable` with detail "This relik was published before sharing existed. Its publisher can republish it to turn sharing on."; a proof that is not unpadded base64url of 32 bytes returns `400 invalid_share`; a proof whose SHA-256 hash fails `timingSafeEqual` with `row.shareVerifier` returns `403 invalid_share_proof`; and per-sharer rate limiting via ``limiter.check(`share-reader ${relicId} ${sessionEmail}`, config.readerShareRateLimit, now)`` with `readerShareRateLimit: {limit: 10, windowSeconds: 3600}` returns `429 share_rate_limited` with `retry_after_seconds`. Shares are capped by `config.shareMaxPerCall` (20), `config.shareMaxPerRelic` (50), `shareRateLimit: {limit: 30, windowSeconds: 3600}` (`429 share_rate_limited`), and download cap exhaustion (`410 download_cap_exhausted`).

**What is stored.** Shared addresses are stored in the clear (`ShareRow: { relicId, address, addedAt, sharedBy }`), recording whether the share was registered by `'publisher'` or `'reader'`. The sharer's address is deliberately not stored on the row: attribution of who shared is not kept beyond the in-memory rate limiter. Opt-out stop records are stored as SHA-256 hashes (`OptOutRow: { relicId, addressHash, at }`). An HMAC unsubscribe key (`store.unsubscribeKey()`) is generated once and stored permanently in the store so stop links remain verifiable forever. All share records and opt-out records are retained until the relik is deleted: relik expiry halts outbound notices but leaves stored records intact. Commenters are indexed per relik (`listCommenters`), written create-only by `putComment` for verified email authors and backfilled lazily once per relik from existing comments, swept by operator delete, and removed when an author deletes their only comments on the relik. At publish and republish, `share_verifier` (a 64-character lowercase hex string) may be registered; republish overwrites it when present and leaves it unchanged when absent, and it is never returned by any endpoint.

**Private-relic mail.** A private relik sends four templates. Three of them name neither the relik's title nor anyone else's address. Comment, reply and change notices on a private relik all send `privateActivityMail`, which says only that there is activity on a relik, with the same List-Unsubscribe headers as the notices above. Its subject is "Activity on a relik". A request for access sends `accessRequestedMail` to the owner. It is the one template that names a person: its subject is "{requester address} asked for access to a relik", its body gives the requester's address and fingerprint (eight groups of four, the display form of `identityFingerprint`), and it links to `{serviceOrigin}/{id}?access=requests&grant={requester identity id}`. It still names neither the relik's title nor its file. A grant sends `accessGrantedMail` to the grantee, with subject "You have access to a relik", linking to `{serviceOrigin}/{id}`. A replaced private-share key sends `identityReplacedMail` to the address whose key changed, with subject "Your Relik private-share key was replaced". It names only that address and the time of the replacement.

### 8.1 Live presence

`GET /api/presence/{room}` upgrades to a WebSocket when the room is a 22-character base64url identifier and `Origin` equals the service origin. The room is derived from the relik key and ID; it does not contain the relik ID. The viewer connects only for a signed-in reader with a visible tab on a supported current version. Anonymous readers do not connect. Only readers in Suggesting mode with a visible tab broadcast, at one frame per second; other connected readers receive without broadcasting.

Each update is encrypted in the browser and padded to a fixed 512-byte plaintext before sealing. The client sends `{"v":1,"c":"<base64url>"}`. The relay reads the envelope, forwards `c` to the other sockets in the room without parsing or decrypting it, and never writes the frame to storage or its own logs. The relay sends a `hello` with a socket ID and peer count on connection, adds the sender's socket ID to forwarded frames, and sends a `gone` event when a peer disconnects.

Frames are capped at 1024 bytes; a larger frame closes the socket with code `1009`. More than three frames per second averaged over five seconds are dropped, and persistent excess closes with `1008`. A room accepts at most 64 sockets and closes excess connections with `1013`; one client IP may hold at most 16 sockets. The relay sends a protocol ping every 30 seconds. Rooms exist only in the single relay instance's memory, so a restart or deploy drops every connection.

The relay can observe each socket's room, IP address, user agent, connection times, sending cadence, fixed frame sizes, and the number of peers in the room. The browser sends its same-origin session cookie, which the relay does not read. Cloud Run request logs record connection metadata including the room path, IP address, user agent, and connection length; load-balancer logging enablement is not established by the Terraform configuration. The operator can usually correlate a room with a relik through IP address and timing. The relay cannot read cursor positions, typing ranges, display names, or typed text. Section 5 requires these limits and observations in the published disclosure.

## 9. Decisions and passkeys

**Decisions are first-class approval and rejection records.** They bind to exact version content, verified reader identity, and a confirmation by a passkey or an authorized browser. Comments mean no approval; approval requires a deliberate decision action in the viewer so confirmed. A record confirmed by a browser stores `browserId` in place of `credentialId`, and the record and list answers carry `confirmed_by: 'passkey' | 'authorized_browser'` (section 16).

### 9.1 The decision record and lifecycle

- **The record:** `{ id, relicId, version, verdict: 'approve' | 'reject', author, createdAt, versionDigest, credentialId }`.
- **Author:** the normalized verified email address (`normalizeEmail(v)`: trimmed, lowercase).
- **Version:** exact version number (1 through `row.version`).
- **Version digest:** lowercase hex SHA-256 of the stored ciphertext container object for that version.
- **Append-only:** decisions are never edited or deleted. Each author's latest decision on a version is their current one.
- **Per-version:** decisions do not carry over across republishes. A new version starts with zero decisions; prior versions retain their decisions.
- **Deletion:** operator relik delete sweeps decisions (`deleteDecisionsForRelic`), returning `decisions_deleted`.
- **Owner hard delete:** a whole-relic owner delete removes the relik's decisions as well (section 4), so no decision outlives its relik.

### 9.2 The HTTP routes

Routing is declared in `apiRoute` (`app.ts`):

1. **`POST /api/relics/{id}/decisions/options`** (session cookie required):
   - Request: `{ "version": 3, "verdict": "approve", "share_proof": "<43>" }`
   - Validates session, proof, verdict, version.
   - Checks passkey exists on file (otherwise `409 passkey_required`).
   - Computes digest on record (`row.versionDigests[v] ?? storage.digest(...)`).
   - Issues challenge `{ purpose: 'decide', email, relicId, version, verdict }` with TTL 300 seconds.
   - Returns `200` with `{ version, version_digest, public_key: { challenge, rpId, timeout: 300000, userVerification: "required", allowCredentials: [...] } }`.

2. **`POST /api/relics/{id}/decisions`** (session cookie required):
   - Request: `{ "version": 3, "verdict": "approve", "share_proof": "<43>", "version_digest": "<64 hex>", "credential": AuthenticationResponseJSON }`
   - Validates session, proof, version_digest format, credential object.
   - Verifies WebAuthn assertion: challenge matching purpose `'decide'`, email, relicId, version, verdict, unexpired; UP and UV required; counter CAS.
   - Verifies `body.version_digest == recorded_digest` (otherwise `409 decision_digest_mismatch`).
   - Appends decision row (`appendDecision`).
   - Returns `201` with `{ relic_id, id, version, verdict, author, created_at, version_digest }`.

3. **`POST /api/relics/{id}/decisions/list`**:
   - Request: `{ "share_proof": "<43>", "version": 3 | "*", "evidence": 2 }`
   - Unauthenticated (no session cookie needed), allowed on expired reliks, not gated by the kill switch, never touches `mintsUsed`.
   - Validates share proof.
   - Returns `200` with `{ relic_id, current_version, decisions: [...] }`.
   - `evidence: 2` says the caller reports what approved each decision. With it, each decision carries `confirmed_by`. Without it, `confirmed_by` is left out, and a list whose scope holds an authorized browser's decision is refused `409 client_outdated`, so an older client never reports one as passkey-confirmed.

4. **`POST /api/auth/passkeys/options`** (session cookie required):
   - Request: `{}` or `{ "credential": AuthenticationResponseJSON }` (for enroll assertion).
   - If no credential: if no passkey exists, the session must have been started by a sign-in email (following its link or typing its code) within `passkeyFreshLinkSeconds` (default 900), or the answer is `401 passkey_fresh_link_required` and no challenge is written; otherwise returns `{ mode: "create", public_key: CreationOptions }` with challenge purpose `'register'`. If passkeys exist, returns `{ mode: "assert", public_key: RequestOptions }` with challenge purpose `'enroll'`, whatever the session's age. Freshness is checked when the `'register'` challenge is issued, not when it is consumed, so a ceremony that starts inside the window can finish within the challenge's 300 seconds.
   - If credential present: verifies enroll assertion, runs counter CAS, returns `{ mode: "create", public_key: CreationOptions }` with `excludeCredentials` and challenge `{ purpose: 'register', assertedBy: credId }`.

5. **`POST /api/auth/passkeys`** (session cookie required):
   - Request: `{ "credential": RegistrationResponseJSON }`
   - Consumes challenge (purpose `'register'`, email match).
   - Verifies registration: UP, UV, AT, COSE key (ES256 or RS256).
   - If `assertedBy` absent: `createPasskeys` (TOFU; if record already exists, `409 passkey_assertion_required`).
   - If `assertedBy` present: CAS-appends passkey with `registeredWith: assertedBy`.
   - After either write, emails the session's address a passkey-added notice with no stop link. A mail failure is logged and changes nothing: the passkey stays stored and the response is still `201`.
   - Returns `201` with `{ email, credential_id, created_at, passkeys }`.

6. **`POST /api/auth/passkeys/sign-in/options`** (no session cookie required):
   - Request headers: must include `content-type: application/json`.
   - Request: `{}` (usernameless) or `{"email": "<address>"}` (email-first).
   - Issues challenge with purpose `'sign_in'` (and normalized email if email-first), TTL 300 seconds.
   - Returns `200` with `{ public_key: { challenge, rpId, timeout: 300000, userVerification: "required", allowCredentials: [...] } }`.
   - For usernameless, `allowCredentials` is `[]`.
   - For email-first, `allowCredentials` has exactly `config.passkeySignInAllowListSize` (default 4) descriptors (or more if real credentials exceed it): real credentials padded with deterministic HMAC-SHA256 decoys, sorted by `id`, transports omitted, so an observer cannot tell whether an address has credentials.

7. **`POST /api/auth/passkeys/sign-in`** (no session cookie required):
   - Request headers: must include `content-type: application/json`.
   - Request: `{ "credential": AuthenticationResponseJSON }`.
   - Consumes WebAuthn challenge (must have purpose `'sign_in'`, unexpired).
   - Locates passkey record: by challenge `email` if email-first, or by `credential.response.userHandle` via the user-handle index.
   - Verifies WebAuthn assertion: UP, UV, counter CAS, valid signature over authData and clientDataJSON.
   - Any failure after challenge consumption returns `401 passkey_sign_in_failed` with no problem extension.
   - On success: mints a reader session for `record.address ?? record.email`, sets `relic_session` cookie (HttpOnly, Secure, SameSite=Lax), and returns `200` with `{"email": "<session address>"}`.

**Private reliks.** For a private relik, the options, record and list routes replace `share_proof` with the access check in section 10. The list route also accepts the publish token. The list is unauthenticated only for link reliks, and the key-proof rules in this section are for link reliks.

### 9.3 WebAuthn verification

- **RP ID:** `new URL(config.serviceOrigin).hostname`. Origin: `new URL(config.serviceOrigin).origin`.
- **Minimal verifier:** hand-rolled in `webauthn.ts` with zero third-party dependencies.
- **clientDataJSON:** parsed as JSON, checks `type`, `challenge`, `origin`, and `crossOrigin !== true`.
- **authData:** minimum 37 bytes, validates `rpIdHash == sha256(rpId)`. Flags: UP (0x01) and UV (0x04) mandatory.
- **Resident key required:** new passkey registrations require resident keys (`residentKey: 'required'` and `requireResidentKey: true`), allowing them to be discovered in usernameless sign-in flows.
- **COSE algorithms:** ES256 (-7) and RS256 (-257) only.
- **RS256 key bounds:** Leading zeros are stripped from the modulus `n`. The stripped modulus must satisfy 256 <= |n| <= 512 bytes (2048 to 4096 bits). The exponent `e` must equal 65537 (0x010001). Any violation is rejected as `invalid_passkey` with `passkey_check: 'key'`.
- **Signatures and counters:** verified over `authData || sha256(clientDataJSON)` using WebCrypto. Authenticator signature counters are checked strictly on assertion and in store compare-and-swap callbacks: if either the stored or incoming counter is non-zero, an incoming counter less than or equal to the stored counter is rejected with `passkey_verification_failed` and `passkey_check: 'counter'`.
- **PRF at creation:** every new passkey requests the `prf` extension when it is created. `POST /api/auth/passkeys/options` returns `extensions: {prf: {}}` in its creation options. With an existing-credential assertion and `for_private_shares: true`, the same route returns create options with an empty `excludeCredentials`, so a replacement passkey can be made for a credential that gives no PRF output.
- **Client results:** the service never receives PRF output. The serializers omit client extension results, and no route accepts a PRF output or a `clientExtensionResults` object (plan 4.4).
- **StoredAttestation:** every owner action (decision 3 in the plan) stores its full WebAuthn assertion, the identity signature over each statement in it, the nonce, the credential's public key, the RP ID and origin, and the verification time. The identity registration, each credential bind, the recovery designation, grants, revocations, device certifications and revocations, and access requests all use this record (plan 4.10).
### 9.4 Storage and GCS layout

- Prefix `m`:
  - Decisions: `m/decision/{relicId}/{id}.json`, write-once with generation `'0'`.
  - Passkeys: `m/passkey/{sha256Hex(normalizedEmail)}.json`. Created with generation `'0'`; updated via generation CAS. Records include `address` (exact address from the registering session), `email` (normalized), `userHandle`, and credential list.
  - Passkey user handle index: `m/passkey-handle/{sha256Hex(userHandle)}.json` mapping user handle to `{ emailHash, createdAt }`, written best-effort on create and update.
  - Passkey decoy secret: `m/secret/passkey-decoy-key.json` holds a 32-byte secret generated once for HMAC padding in email-first sign-in options.
  - WebAuthn challenges: `m/challenge/webauthn/{sha256Hex(challenge)}.json`, consumed atomically via get-then-delete with `ifGenerationMatch`. Cleaned up by 1-day bucket lifecycle rule. Purpose includes `'register' | 'enroll' | 'decide' | 'sign_in' | 'attest'`.
  - Identity: `m/identity/{identityId}.json`, the identity record: its registration attestation, one encrypted bundle per bound credential, any recovery designation, and the access-log retention setting.
  - Identity address: `m/identity-address/{sha256Hex(normalizedEmail)}.json`, which points at the current identity for an address. Create-only, with a compare-and-swap on replace.
  - Device: `m/device/{deviceId}.json`, the device record, including its certification and any revocation.
  - Device owner: `m/device-owner/{ownerIdentityId}/{deviceId}.json`, an index from an owner to each of its devices.
  - Device enrollment challenge: `m/challenge/device-enrollment/{enrollmentId}.json`. It sits under the existing transient prefix with a one-day lifecycle, and the app refuses an enrollment after its `expiresAt`.
  - Owner address: `m/owner-address/{sha256Hex(normalizedEmail)}/{relicId}.json`, the index for a publisher who has no identity yet. Registering an identity moves every matching relik to the owner-relic index; a failed claim is logged, never fails registration, and is retried by `GET /api/identity/relics`.
  - The private-relic objects (wraps, seals, grants, access requests, the owner-relic index and the access log) are listed in `docs/design/storage.md` section 5.5.
- Streaming object digest in GCS pins the signed GET to the stat generation with `x-goog-if-generation-match`. The server counts bytes hashed and records the SHA-256 only when the hashed byte count matches the stat length and response content-length. Digest computation is single-flighted per (id, version) within the process.
- GCS decision listing caps fan-out object fetch concurrency at 16 while preserving deterministic ordering (createdAt ascending, then id).
### 9.5 Upload completion response

When ciphertext upload finishes, the client calls `POST /api/relics/{id}/complete`. The endpoint is rate limited per IP using `config.publishRateLimit` (refusing with `429 publish_rate_limited` and `retry_after_seconds`).
Response status `200` with JSON:
```json
{
  "relic_id": "<id>",
  "object_length": 12345,
  "object_crc32c": "<crc>",
  "relic_expires_at": null,
  "version": 3,
  "version_digest": "<64 hex>"
}
```
`version` returns `row.version`, and `version_digest` returns the lowercase hex SHA-256 of the stored ciphertext object (`null` only if hashing failed, which is logged). The digest is computed only when this call just set `publishedAt` or no digest is recorded yet. Repeated calls reuse the recorded digest.

**Private reliks.** For a private relik, `POST /api/relics/{id}/complete` takes `{seal, wraps, publish_token?}` and checks the seal as section 10.3 describes. The response's `relic_expires_at` is set.

Decision and passkey routes read JSON request bodies via a streaming reader capped at 65,536 bytes, decoded with fatal UTF-8 decoding. Exceeding 65,536 bytes or providing invalid UTF-8 aborts the stream and returns the route's malformed code (`invalid_decision` or `invalid_passkey`). Decision recording re-checks the tombstone immediately before and after writing a decision; if a tombstone appears, the just-written row is deleted and `410 relic_removed` is returned.

## 10. Private reliks

A private relik's own URL carries no key. A share link carries a link secret (10.10), never a content key. Each version has its own content key, wrapped to an authorized reader's identity. An invitation link instead carries a temporary invitation key in its fragment and also requires the invited address's session. The server stores wraps, seals, grants, requests, invitations, claims, owner indexes and an access log. It never stores a plaintext content key, a link secret or the invitation private key.

### 10.1 Routes

Every new POST that relies on the session cookie requires `content-type: application/json`. Without it the route refuses with 400 and its malformed code. "Owner session" means a session whose current identity is the relik's `ownerIdentityId`. Where a route takes an `attestation`, an authorized browser's session may carry that browser's signature in place of the passkey assertion, except for identity registration and binding (section 16). The table lists every new route.

| Method and path | Auth | Body | Success | Refusals |
|---|---|---|---|---|
| `POST /api/attest/nonce` | session | `{purpose, relic_id?, credential_id?}` | 200 `{nonce, expires_at, public_key:{rpId, timeout, userVerification:'required', allowCredentials}}` | 401 `sign_in_required`, 409 `passkey_required`, 409 `identity_required`, 403 `owner_required`, 400 `invalid_statement`, 429 `private_rate_limited` |
| `GET /api/identity` | session | | 200 `IdentityStateJSON` | 401 |
| `POST /api/identity` | session | `{attestation, encrypted_bundle, replace?: boolean}` | 201 `{identity: IdentityPublicJSON}` | 401, 401 `passkey_fresh_link_required` (replace), 409 `identity_exists`, 400 `invalid_identity`, 400 `invalid_statement`, 400 `invalid_passkey`, 403 `passkey_verification_failed`, 429 |
| `POST /api/identity/credentials` | session | `{attestation, encrypted_bundle}` | 201 `{credential_id}` | as above, plus 409 `identity_required` |
| `POST /api/identity/settings` | session | `{attestation}` | 200 `{access_log_retention_days}` | 400 `invalid_statement` (out of bounds) |
| `POST /api/identity/recovery/lookup` | session with an identity (`identity_required` otherwise) | `{email}` | 200 `{party: PartyJSON \| null}`. A signed-in identity learns whether the address has an identity; this reveals that to any identity holder, so the lookup is rate-limited per viewer. | 409 `identity_required`, 429 |
| `POST /api/identity/recovery` | session | `{attestation}` | 200 `{recovery: RecoveryJSON \| null}` | 409 `fingerprint_mismatch`, 400 `invalid_statement` |
| `POST /api/identity/backfill` | session (owner identity) | `{wraps: BackfillWrapJSON[]}` (at most `privateBackfillMaxWraps`) | 200 `{stored, skipped}` | 400 `invalid_wrap` |
| `GET /api/identity/relics` | session | `?coverage=1` optional | 200 `{owned:[{relic_id, access, current_version, sealed_version, expires_at, pending_requests, coverage_gaps?: number[]}], shared_with_me:[{relic_id, readable_versions, expires_at, owner: PartyJSON}]}`. `coverage_gaps` lists the versions a recovery designation or device change left without the current recipient set. A session with no identity also gets `waiting: <count>`, the reliks recorded to its address that a passkey would claim. The route also runs that claim. | 401 |
| `GET /api/identity/access-log` | session | `?relic_id=` optional | 200 `{events: AccessEventJSON[]}` (oldest first) | 401, 409 `identity_required` |
| `POST /api/devices/enrollments` | none, IP limited | `{kem_public_key, sig_public_key, label, backend, proof:{statement, signature}}` (`device_enroll`) | 201 `{enrollment_id, approve_url, expires_at, device_id}` | 400 `invalid_device`, 429 |
| `GET /api/devices/enrollments/{enrollmentId}` | id is the capability | | 200 `{status:'pending'\|'approved', device_id, label, kem_public_key, sig_public_key, expires_at, device?: DevicePublicJSON, owner?: PartyJSON}`. The two keys are returned while pending so the owner's approval page can show the device fingerprint. | 404 `device_not_found`, 410 `device_enrollment_expired` |
| `POST /api/devices/enrollments/{enrollmentId}/approve` | session | `{attestation}` (`device_cert`) | 200 `{device}` | 409 `fingerprint_mismatch`, 409 `identity_required`, 410 |
| `GET /api/devices` | session | | 200 `{devices: DevicePublicJSON[]}` | 401 |
| `POST /api/devices/{deviceId}/revoke` | session | `{attestation}` | 200 `{device}` | 403 `owner_required`, 404 |
| `POST /api/devices/{deviceId}/context` | `device_auth` | `{device_auth}` | 200 `{device, owner: PartyJSON, devices: DevicePublicJSON[], recovery: RecoveryJSON \| null, owner_epoch}` | 403 `device_revoked`, 404, 400 `invalid_device` |
| `GET /api/relics/{id}/access` | session for private; none for public | | 200 `PrivateAccessJSON` or `PublicAccessJSON` | 401 (private), 404, 410 |
| `POST /api/identity/read-resume` | same-origin JSON and a session with a current identity and a registered bound credential | `{credential_id}` | 200 `{seed}`, `Cache-Control: no-store`; one seed per identity and credential, gating the browser's remembered unlock | 401 `sign_in_required`, 403 `private_access_denied`, 409 `passkey_not_bound`, 400 `invalid_statement`, 429 `private_rate_limited` |
| `POST /api/relics/{id}/read-resume` | used only to move an unlock saved per relik; same-origin JSON and a session with a current identity, a registered bound credential and read access to the requested sealed version | `{version, credential_id}` | 200 `{seed, expires_at}`, `Cache-Control: no-store` | 401 `sign_in_required`, 403 `private_access_denied`, 400 `invalid_statement`, 409 `relic_not_yet_published`, 410 `relic_expired`, `relic_removed` or `version_deleted` |
| `POST /api/relics/{id}/requests` | session | `{attestation}` (`access_request`) | 201 `{status:'pending', requested_at}`; 200 if already pending or granted | 409 `identity_required`, 409 `request_limit_reached`, 429 |
| `POST /api/relics/{id}/versions/{v}/upload-grant` | owner session | | 200 a new signed upload grant for version `v`, only for the current unsealed version (`uploadFor`) | 409 `version_conflict`, 403 `owner_required`, 401 `sign_in_required` |
| `GET /api/relics/{id}/requests` | owner session | | 200 `{requests:[{requester: PartyJSON, requested_at, status, statement, identity_signature}]}` | 403 `owner_required` |
| `POST /api/relics/{id}/requests/{identityId}/decline` | owner session | `{}` | 200 | 403, 404 `request_not_found` |
| `POST /api/relics/{id}/grants` | owner session | `{attestation, wraps: WrapJSON[]}` with mixed grant and invite statements | 201 `{grant, grants, invites}` | 409 `grant_exists`, `fingerprint_mismatch`, `grant_stale_version`, `identity_exists`, `invite_limit_reached`; 410 `invite_revoked` when a concurrent revocation fences a new invitation; 400 `invalid_statement`, `invalid_wrap`; 403 `owner_required`; 429 |
| `GET /api/relics/{id}/grants` | owner session | | 200 `{grants: GrantJSON[]}` | 403 |
| `POST /api/relics/{id}/grants/lookup` | owner session | `{emails: string[]}` | 200 `{results}` with party, standing and open invitations | 401, 403 `owner_required`, 400 `invalid_identity`, 429 |
| `GET /api/relics/{id}/invites` | owner session | | 200 `{invites}` with open, claimed, confirmed, expired or revoked status | 401, 403 `owner_required` |
| `POST /api/relics/{id}/invites/{inviteId}/revoke` | owner session | `{}` | 200 `{invite}`; repeats return 200 | 401, 403 `owner_required`, 404 `invite_not_found`, 409 `grant_exists` |
| `POST /api/relics/{id}/invites/{inviteId}/open` | invited address session | `{}` | 200 invitation status and owner-signed statement | 401, 404 `invite_not_found`, 429 |
| `POST /api/relics/{id}/invites/{inviteId}/claim` | invited address session | `{statement, identity_signature, wraps}` | 201 `{status:'claimed', versions}`; 200 `{status:'already_reader'}` | 401, 404 `invite_not_found`, 409 `identity_required` or `invite_claimed`, 410 `invite_expired` or `invite_revoked`, 400 `invalid_statement` or `invalid_wrap`, 429 |
| `POST /api/relics/{id}/revocations` | owner session | `{attestation, renderer_class, declared_size_bytes, declared_ciphertext_bytes}` | 200 `{revoked_identity_id, republish:{version, upload_url, upload_method, upload_headers, upload_expires_at}, access_epoch, owner_epoch}` | 409 `version_conflict`, 404 (grant), 403 |
| `POST /api/relics/{id}/recipients` | `{publish_token}` or owner session | | 200 `{access_epoch, owner_epoch, current_version, sealed_version, editor_sealed_version, owner: PartyJSON, devices, grants: GrantJSON[] (active), recovery: RecoveryJSON \| null}` | 403 `invalid_publish_token` |
| `POST /api/relics/{id}/versions/{v}/key` | session, or `{publish_token, recipient_key_id}` | | 200 `KeyJSON` (logs `wrap_fetch`) | 401, 403 `private_access_denied`, 409 `relic_not_yet_published` (unsealed), 410 `relic_expired` / `relic_removed` / `version_deleted` |
| `POST /api/relics/{id}/delete` | owner session | `{attestation}` | 200 `{deleted_versions, relic_deleted}` | 409 `cannot_delete_current_version`, 403 |
| `POST /api/relics/{id}/owner` | `{publish_token, device_auth}` with an `owner_bind` statement | | 200 `{owner: PartyJSON}`. Public and private reliks both take it; only the owner link is written, and access never changes. A nonce is spent once (`device_check` `replay`). | 409 `owner_exists`, 403 `invalid_publish_token`, 403 `device_revoked`, 400 `invalid_device` (`device_check` `replay`) |
| `POST /api/relics/{id}/comments/list` | `{publish_token}` | | 200, same body as `GET .../comments` | 403 |

The resume seed is HMAC-SHA256 under the service's persistent unsubscribe secret, with a separate domain and a structured origin, relik, identity and credential context. Version and session token are excluded, so a new authorized version or a later session for the same identity yields the same seed. The endpoint rechecks the current session, credential registration and binding, relik lifetime, seal and reader access on each call. The seed alone cannot open a stored record without its browser-held key, but a reader who saves both the seed and usable browser state can use them after revocation. Rotation or loss of the service secret makes existing remembered records unusable and requires a new passkey unlock.

Changed existing routes:

- `POST /api/challenge`: response adds `private_shares: {default_ttl_days, max_ttl_days}` (capability signal for relic-mcp).
- `POST /api/grant`: accepts `access: 'private'` with `device_auth` signing a `private_publish` statement whose `challenge_nonce` equals the body's; refuses `title`, `owner_email`, `share_verifier` (`private_policy_violation`); applies `privateDefaultTtlDays` when `ttl_days` is absent and refuses above `privateMaxTtlDays`; sets `ownerEmail` from the owner identity; writes the owned-relic index. Response adds `access: 'private'`, `access_epoch: 0`, `owner_epoch`.
- `POST /api/relics/{id}/republish`: private reliks require the publish token and refuse a non-empty title or a share verifier; response adds `access`, `access_epoch`, `owner_epoch`.
- `POST /api/relics/{id}/complete`: private reliks require `{seal: SealJSON, wraps: WrapJSON[], publish_token?}` and seal per 10.3 (`private_seal_required`, `invalid_seal`, `seal_digest_mismatch`, `recipients_changed`, `version_conflict`).
- `POST /api/relics/{id}/mint`: private reliks require the publish token, or a session whose identity can read the version through a served wrap (`requireRead`, which counts a live grant or a live claim). A session for the invited address that names `invite_id` needs a live invitation covering the version (`invitedWrap`). The version must be sealed and not deleted.
- `POST /api/relics/{id}/cover`: private reliks refuse (`private_policy_violation`, `cover`).
- `GET /api/relics/{id}/comments`: private reliks require a session with access and return only comments on readable versions. `POST` requires `version` and a wrap for it (or the publish token). `PATCH`/`DELETE` add the same access check.
- Decisions (`options`, record, `list`): private reliks replace `share_proof` with the access check; `list` also accepts the publish token.
- `POST /api/relics/{id}/share`: private reliks accept the reader path without `share_proof` for a session whose identity is the owner, a grantee, or the recovery identity. A session whose identity holds only a claimed invitation is refused with `private_access_denied`.
- `GET /{id}`: private rows get `data-relic-access="private"` on the root (also when expired), the generic private card, no title, no cover, no renderer-class copy.
- `POST /api/auth/passkeys/options`: every creation response includes `extensions: {prf: {}}`; with an existing-credential assertion and `for_private_shares: true`, the create response has `excludeCredentials: []`.
- `DELETE /api/relics/{id}` (operator): also removes wraps, seals, grants, requests and index entries; reads the tombstone union.
- `GET /policy`: `disclosureStatement()` gains the private-relic paragraph (section 5).

### 10.2 The regulated profile

Every private relik is regulated. The server enforces these, and the shell and the card follow from them. Sharing links (10.10, added 2026-12-30) lift two of them when a client asks: `lifetime: 'never'` publishes with no expiry, and `link_preview` allows a title and a cover.

- A private grant or republish with a non-empty `title`, `owner_email` or `share_verifier` refuses with `400 private_policy_violation`, and `policy_check` names that field.
- A private grant with no `ttl_days` takes `privateDefaultTtlDays` (30). A `ttl_days` above `privateMaxTtlDays` (365) refuses with `private_policy_violation` and `policy_check: 'ttl'`.
- A cover upload for a private relik refuses with `private_policy_violation` and `policy_check: 'cover'`.
- A private route that receives `share_proof` refuses with `private_policy_violation` and `policy_check: 'share_proof'`.
- A private comment write must name a `version`.
- `GET /{id}` for a private relik shows the generic card, titled `Relic` with the description `A private relic. Sign in to open it.`, and no cover, title or renderer-class copy.
- Every private notification uses the templates in section 8.

### 10.3 Epochs and the seal

Two counters order every change to who can read a relik:

- `accessEpoch` is per relik. A grant increments it, and so does a revocation, which also opens the next version.
- `recipientsEpoch` is per owner identity. Device approval, device revocation and recovery changes increment it.

The seal and grant checks compare these counters. The owner-epoch recheck occurs after `sealedVersion` is visible, leaving the rollback window described below.

The required recipient set R for a relik at seal time is:

- the owner identity's `kemKeyId`;
- every owner device with no `revokedAt` and a `notAfter` later than now;
- the recovery identity's key, when a recovery identity is designated and not retired;
- every grant without `revokedAt` whose grantee identity is not retired.

`POST /api/relics/{id}/complete` for a private version runs these checks in order:

1. The seal statement parses, its `relic_id` matches, its `version` equals `row.version`, and it is later than the last sealed version.
2. The signer is the owner identity. When the signer is a device, that device is an owner device that is not revoked and whose `notAfter` is at least the statement's `at`. The signature verifies.
3. `ciphertext_sha256` equals the server's digest of the stored object, else `seal_digest_mismatch`.
4. The wraps cover exactly R, the `recipient_key_ids` match R, and the statement's `owner_epoch` equals the owner identity's `recipientsEpoch`. Otherwise the request refuses with `recipients_changed` and both epochs.
5. Wraps already stored for this unsealed version are deleted, then the new wraps and the seal are written create-only.
6. In one `updateRelic`, the store requires `accessEpoch` to equal the statement's `access_epoch` and `version` to equal `row.version`, and sets `sealedVersion`. On failure, what step 5 wrote is deleted and the request refuses with `recipients_changed` or `version_conflict`.
7. The server rechecks the owner's `recipientsEpoch`. If it changed, the server restores the previous `sealedVersion`, deletes the wraps and seal, and returns `recipients_changed`.
8. The version is marked published as for a link relik, its digest is recorded, and the change notice is sent.

`sealedVersion` is visible between steps 6 and 7. After a lost completion response, if the owner's recipients change during completion, the browser can show a link for a seal the server then rolls back after the browser has discarded the version key. Recovery is to publish again. The lease and marker fix is tracked in [issue #245](https://github.com/TheBushidoCollective/relik/issues/245).

Device revocation and recovery replacement sweep that key's wraps across every relik the owner holds, except where the key remains a current recipient. The sweep reads the relik epoch before the recipient set and conditionally deletes only wraps at or before that epoch, treating an absent wrap epoch as zero. A version sealed between a designation and its backfill can miss the new recipient. `GET /api/identity/relics?coverage=1` reports missing wraps only for versions a current recipient is authorized to read, and `POST /api/identity/backfill` refuses a wrap outside that coverage. The owner's dashboard repairs eligible gaps through backfill, which accepts at most `privateBackfillMaxWraps` wraps per request.

### 10.4 Grants and revocation

**Grant** (`POST /api/relics/{id}/grants`). The server verifies the attestation and the owner, and that the grantee identity is current. The typed fingerprint must equal the grantee's fingerprint, else `fingerprint_mismatch`. Every version in the grant must be sealed and not deleted, and the wraps must cover exactly those versions for the grantee's key. Each grant wrap carries the proposed commit epoch. `ensureWrap` creates a missing wrap, replaces one with an older epoch, and keeps one at the same or a newer epoch, treating a missing epoch as zero. Its writes use generation checks and retry when a concurrent write or sweep changes the judged wrap. Before each write, GCS reads the relik row for its erasure time and refuses if the row is missing. After its record writes, a batch with grants reads the relik row and tombstone; if deletion crossed those writes, it removes ordinary wrap pairs for deleted versions or the removed relik and refuses. The post-write check and epoch commit both refuse a deleted version in any grant or invitation in that batch. The epoch commit compares the relik's epoch with the starting epoch and requires the current sealed version to be covered. It advances `accessEpoch`; a regrant also writes that address's `accessFence` with the commit epoch and attestation nonce. A stale epoch or version produces `grant_stale_version` and `current_version`. On failure, the server removes invitation rows created by the call and rolls back only grant rows still owned by its attestation nonce. It deletes no other wraps. Last, it marks the request granted, mails the grantee `accessGrantedMail`, and logs a `grant` event.

The owner can grant registered addresses and invite addresses without an identity in one attested batch. A repeated live grant refuses the batch with `grant_exists`. A revoked reader can be shared with again. Invitation wraps stay in the invitation row and do not enter the recipient set. The invitation link carries a temporary key. This request never carries that key and mails no invitee. The Access panel follows it with one 10.11 request per invitation, which emails the link; if that fails the owner sends again or copies it. Each new invitation records the relik's observed `accessEpoch` as `createdAccessEpoch`; later authorization checks apply the current address fence.

An invitation is bound to the signed-in address and its listed sealed versions. Opening it, fetching its wrap, minting and claiming share the per-IP invitation budget. Key and mint requests for a wrong address or invitation return `private_access_denied`. An invitation key fetch writes an access event but no delivered receipt.

Claiming requires the invited address's current identity and a fresh `invite_claim` statement signed by that identity. The server treats an invited version as already covered only when a live grant covers it and an ordinary wrap exists for the identity's key. If every invited version is covered, the claim takes no claim wraps or index entry. Otherwise the request must supply one identity wrap for every invited version; the server adds the invitation id to an identity-scoped index, then uses one compare-and-swap on the invitation to record the signed claim, retain only the wraps for versions not already covered, and empty the temporary invitation wraps. The index is a lookup hint: a read checks the referenced row's claimant and status and the relik's invitation cutoff. A failed or cancelled claim can leave an index entry without granting access.

A repeat by the same claimant returns the existing claim or `already_reader` according to current grant coverage and wraps; a different claimant gets `409 invite_claimed`. A claim that loses to cancellation gets `410 invite_revoked`. A claim also rereads the relik after its invitation compare-and-swap and returns `410 invite_revoked` if the address cutoff now fences it. The row may remain marked claimed, but the cutoff prevents its wraps from authorizing later reads. An identity may claim multiple invitations, and its readable versions include the versions covered by its live claims. Confirmation keeps those claims and wraps, so a narrower grant does not discard previously claimed versions. The owner sees a claimed invitation with a live grant as `confirmed` and removes that reader through grant revocation, not invitation cancellation.

All ordinary key reads use the same coverage rule regardless of a stored wrap's source. The owner and current recovery identity may read their wraps. A live grant covers its explicitly listed versions and versions later than its greatest listed version; on a covered version the server serves the grantee's `m/wrap/` object, or a live claim wrap if that object is absent. A live claim also covers its listed versions when the grant does not. A revoked grant prevents either form from being served. Only sealed, undeleted versions can be read. Leftover objects from a failed grant do not authorize anything by themselves.

Invited identities (role `invited`, after a claim) reach only the versions their live claims list. A grantee also reaches the versions its live claims list. Both may read, comment and record decisions on those versions. Only the owner, a grantee and the recovery identity may use `POST /api/relics/{id}/share`; a session with role `invited` is refused with `private_access_denied`. A decision on any other version is refused the same way. Owner routes refuse them as before.

An open invitation row carries its invitation expiry. Once claimed, the same row carries the relik lifetime and contains any retained claimant wraps; the index also carries the relik lifetime. Lifetime extension includes claimed or previously claimed invitation rows and their indexes, but not invitations that were never claimed. Version deletion removes the deleted versions and both kinds of wraps from each invitation. Directly cancelling an invitation marks it revoked and clears both wrap arrays; the index can remain because it grants nothing. Grant revocation uses the cutoff and best-effort cleanup below. Whole-relik deletion removes both families. Bucket lifecycle and soft-delete retention still apply.

**Revocation** (`POST /api/relics/{id}/revocations`). One attestation carries both a `revocation` statement and a `republish` statement. `previous_version` must equal both `row.sealedVersion` and `row.version`, else `version_conflict`. The server marks the grant revoked first, conditional on its grant attestation nonce. One `updateRelic` compare-and-swap then opens the next version, increments `accessEpoch`, and sets `accessFence[normalized grantee email]` to `{epoch: commitEpoch, nonce: revocation attestation nonce}`. If the response is lost or the update fails, the server rereads the relik. A matching fence nonce proves the commit landed and keeps the mark. If the row is readable and its epoch is unchanged, it restores the prior grant only while this revocation's nonce still owns the mark. If the row is unreadable, missing, or has advanced without that nonce, it leaves the mark and returns the failure.

The fence's `epoch` fences every invitation for that address whose `createdAccessEpoch` is less than that epoch. An invitation with no `createdAccessEpoch` counts as epoch zero. An address with no fence entry has no fence, and other addresses' invitations are unaffected. An invitation created at or after the fence epoch is not fenced by it. An invitation to an address that has a current identity is refused with `identity_exists`, so a revoked reader is shared with directly.

After the relik update commits, the server attempts to mark matching fenced invitation rows revoked and clear their temporary and claim wraps. It separately attempts to delete the grantee's ordinary wraps unless another current recipient role retains the key. `deleteWrapIf` removes a wrap only when its epoch is at or before the revocation commit epoch, treating a missing epoch as zero; its generation check re-evaluates a concurrent replacement. Both sweeps are best effort: failure is logged and can leave rows or wraps in storage. The persisted fence still governs authorization. The server logs the revocation and signs an upload grant; the browser uploads the rekeyed content and completes it with an owner-signed seal. If the upload grant is lost, the owner can request another for the current unsealed version through `POST /api/relics/{id}/versions/{v}/upload-grant`.

Reads using the updated relik row treat a fenced invitation as revoked even if its stored status remains `open` or `claimed`. The owner list and invite-open response report `revoked`, lookup omits it from open invitations, a claim returns `410 invite_revoked`, and key or mint requests that name it are refused with its claim wraps unserved. It also does not count against the open-invitation limit. After a committed revocation, a later grant to the same identity does not remove the cutoff or revive older claims, and the new grant supplies only its own coverage. A current recovery identity retains access through its separate role.

The cutoff governs later authorization checks. It does not recall content a reader already opened, a response already sent, or a signed download URL already issued. Once the grant is marked revoked, key reads under that grant refuse the identity, even if the later sweep fails or leaves objects behind. A reader keeps whatever it already opened, and the warning the owner sees before the rekey says so.

### 10.5 Identity replacement

An address that has lost every passkey can replace its identity with `POST /api/identity` and `replace: true`. The replacement uses the first-passkey freshness rule: the session must have been started by a sign-in email, by link or by code, within `passkeyFreshLinkSeconds`, else `401 passkey_fresh_link_required`. The address is emailed `identityReplacedMail`. The old identity is retired (`retiredAt` and `replacedBy` are set), and grants to it stop working until each owner grants access again. Losing every passkey forfeits the owner actions on that identity's private reliks. A recovery identity, if one is designated, can still read them.

### 10.6 Access log

Each owner has an access log of `request`, `grant`, `share`, `invite`, `claim`, `revoke`, `wrap_fetch` and `delete` events. Invitation events include the subject address, and claim events also include the claimant identity. The owner reads the log through `GET /api/identity/access-log`, oldest first, optionally filtered by `relic_id`.

Retention is set per owner. `POST /api/identity/settings` sets `access_log_retention_days` to a value from `accessLogRetentionMinDays` (30) to `accessLogRetentionMaxDays` (3650). The default, `accessLogRetentionDefaultDays`, is 2190 days, which is six years. That default follows the six-year period in [45 CFR 164.316(b)(2)(i)](https://www.law.cornell.edu/cfr/text/45/164.316) for the documentation that section covers. It is a default, not a claim that Relik is subject to that section.

Each event is written with a `retainUntil`, set from the owner's setting when the event is written. The object's GCS `customTime` is set to `retainUntil` minus one day, and a lifecycle rule deletes the object once the condition is met (`storage.md` section 7.5). `listAccessEvents` excludes any event whose `retainUntil` has passed. The formula for `retainUntil` is open (section 10.8).

`listAccessEvents` reads one object per event. That is adequate for v1. At the longest retention, 3650 days (`accessLogRetentionMaxDays`), an owner's log can grow large, and each read costs one object read per event. This is a known scaling limit, and the contract has no index for it.

### 10.7 Limits and configuration

| Setting | Value | Applies to |
|---|---|---|
| `privateDefaultTtlDays` | 30 | A private grant with no `ttl_days`. |
| `privateMaxTtlDays` | 365 | The largest `ttl_days` a private grant may set. |
| `accessLogRetentionDefaultDays` | 2190 | An owner's access-log retention until it sets one. |
| `accessLogRetentionMinDays` | 30 | The shortest retention an owner may set. |
| `accessLogRetentionMaxDays` | 3650 | The longest retention an owner may set. |
| `deviceCertMaxDays` | 365 | Device certificates. |
| `deviceEnrollmentTtlSeconds` | 900 | A device enrollment, until it expires. |
| `privatePendingRequestsMax` | 50 | Pending access requests on one relik. |
| `privateBackfillMaxWraps` | 2000 | Wraps in one `POST /api/identity/backfill`. |
| `privateShareMaxPerCall` | 20 | Grants and invitations in one batch. |
| `privateInvitesMaxOpen` | 50 | Open invitations on one relik. |
| `inviteDefaultDays`, `inviteMinDays`, `inviteMaxDays` | 7, 1, 30 | Invitation lifetime, capped by relik expiry. |

Rate limits, each over a window of 3600 seconds:

- `privateRateLimit`: 60 per IP, for the private routes.
- `resumeRateLimit` and `resumeIpRateLimit`: 600 per account and 1200 per IP, for `POST /api/identity/read-resume`. The IP budget is charged before the session is read.
- `deviceEnrollmentRateLimit`: 10 per IP, for device enrollment.
- `identityLookupRateLimit`: 30 per session address, for identity lookups.
- `identityLookupIpRateLimit`: 120 addresses per IP; lookup and invitation creation share this budget.
- `directShareRateLimit`: 60 per owner identity, charged for invitations and direct grants.
- `inviteRateLimit`: 240 per IP, shared by invitation open, key, mint and claim.

A refusal is `429` with `retry_after_seconds` (1.5). The private routes use `private_rate_limited` (1.17).

`assertConfig` refuses a configuration that breaks these rules:

- `privateDefaultTtlDays` is no greater than `privateMaxTtlDays`, which is no greater than `maxTtlDays`.
- `accessLogRetentionMinDays` is no greater than `accessLogRetentionDefaultDays`, which is no greater than `accessLogRetentionMaxDays`.
- **The usercontent origin may not sit under the RP ID.** `assertConfig` refuses a usercontent hostname that equals the service hostname, which is the WebAuthn RP ID, or that ends with `.` followed by the RP ID. Content renders on the usercontent origin, where WebAuthn cannot run, and decryption runs in the parent. A usercontent origin under the RP ID could request PRF output for a user's passkeys, which would make it a decryption capability. Any per-relic subdomain topology must sit under the usercontent domain.

### 10.8 Open items

The plan does not settle the following. Each is recorded here so that no document states it as settled. Public reliks have their own limits in section 14.

1. **Erasure at expiry is built, and its window is a deployment value.** Decision 7 is accepted. The bucket rules in `storage.md` section 7.2 remove private live objects one day after expiry. Deleted copies stay recoverable under the soft-delete retention (section 3.1 and `storage.md` section 7.1), whose value the repository does not set. The application's `customTime` writes are not verified on this document's base.
2. **Reader status for an owner-deleted ID.** The plan does not say which status a reader gets for an ID removed by its owner. The owner tombstone is id-only and records no reason.
3. **Partial owner delete.** The plan names the response field `relic_deleted` and the refusal `cannot_delete_current_version`, but not the full effect of deleting a list of versions.
4. **Refusal codes for a private mint and a private comment write.** The plan states the rules, a session with a wrap or the publish token for mint and a `version` for a comment write, but names no refusal code for either.
5. **Extension values.** The plan names the `identity_check`, `statement_check`, `seal_check` and `device_check` fields and the `access_epoch` and `owner_epoch` extensions, without their value sets or the codes that carry them.
6. **`retainUntil`.** The plan does not state the formula for `retainUntil` (section 10.6).
7. **Lifecycle deletion timing.** A lifecycle delete makes the object soft-deleted, so it stays restorable for the soft-delete retention (`storage.md` section 7.5). A change to the lifecycle configuration can take up to 24 hours to apply.

### 10.9 Security residuals

These are limits the build keeps by design or defers. Each is stated where it applies, and none is claimed as solved.

- **Public reliks are readable by the operator.** Their keys are held by the service, wrapped by a cloud key service that the server's runtime account can call, so anyone who controls that account or the running code can unwrap them. A destroyed key stays restorable for the 7-day soft-delete window.

- **Key commitment (the server stores it, and cannot check it).** Every seal carries `key_commitment`, the hex HKDF-SHA256 of the version key under `relic/key-commit/v1`, bound to the relik id and version (`format.md` 3.16). The server stores the commitment inside the signed seal and cannot compare it with a key, because the server holds no private relik's key. A client that opens a version refuses a key whose commitment does not match, before it uses the key. This stops a service from substituting a key a reader would accept.
- **Reader membership.** A reader or device does not have to appear in `seal.recipient_key_ids` to open a version. It is enough that its wrap is addressed to its own KEM key id and unwraps. HPKE binds the relik id, the version and the recipient, so a grant made after a version was sealed can open it. The seal's recipient set still decides what the owner's browser and relic-mcp wrap at seal time.
- **Roster freshness, PS-05.** Revocation and removal are owner-signed facts. `/api/relics/{id}/recipients` and `/api/devices/{id}/context` return revoked grants and devices with their owner-signed revocation statements, and `recovery_statement`, the owner's latest signed designation, which is a removal when all three party fields are null. A client honours a verified revocation permanently, pins the highest owner-signed designation `at`, and ignores unsigned `revoked` and epoch flags. A flagged-invalid entry is skipped, not fatal. A client cannot see a revocation it never received. On first contact, or where the service withholds both the revoked entry and its signed statement from a client that has never seen it, that revocation stays unknown to that client. This is by design. The service's answer is trusted only for what it is owner-signed to say.
- **PS-07 and PS2-09, uploads that are not erased.** An upload that is never sealed, or is overwritten through a signed upload URL that still works after the seal (no `x-goog-if-generation-match`), carries no `customTime`, so the lifecycle rule does not erase it. The owner-session-only upload-grant reissue can overwrite an open version until it is sealed, so someone holding a stolen owner session can deny service to an open version. Both are open.
- **PS2-08, key squatting.** KEM keys are first-come claims. Registration and device enrollment do not prove possession of the KEM private key. A discoverable key can be squatted, which is a denial of service. A pending device enrollment's KEM key is visible to anyone who holds the enrollment id.
- **PS2-10, owner bind by a leaked token.** A leaked publish token lets its holder bind a passkey identity as owner of a link relik that has no owner. That is the same power the token already gives: republish and delete.
- **Authorized browsers and machines (section 16).** Anything that can drive an authorized browser, an agent included, has every owner power, and can be led by a malicious page into approving another browser. Script served by the service can use the identity's keys in such a browser with no tap. A machine with browser authority hands whoever holds its device key the owner's identity keys, from anywhere, until the machine is revoked.
- **Recovery lookup.** A signed-in identity learns whether an address has an identity, and receives its public keys. The lookup is rate-limited per viewer.
- **Direct shares and invitations.** Lookup reveals whether an address has an identity to a signed-in identity holder. Budgets are per service instance. Access notices bypass notification settings and name the owner; claim notices name the invited address to the owner. Until an invitation is claimed, anyone holding both its link and access to its mailbox can open its listed versions. A claim outlives the invitation until the owner revokes that address's access, and gives access only to its listed versions until the owner grants later versions. The service cannot recover an invitation link's key, and a reader can retain content already opened.
- **Identity replacement during claim.** The claimant's current identity is checked again after the invitation compare-and-swap. If it changed, the call returns `identity_changed`, but the invitation remains consumed by the retired identity. The owner must share directly or invite again. Replacement can still race the final check because the identity and invitation occupy separate rows.
- **Loopback exception.** A page served from localhost may request the `localhost` relying-party id at top level. This applies to development only.
- **Same-user threat model.** Secure Enclave keys have no access control beyond the process that holds them. Version keys sit in a 0600 `publish-state.json`. A process running as the same user can read them. The harness environment is not isolated from an operator's `RELIC_DEVICE_KEYS` setting (PS2-11).
- **Grant crash window.** A crash after writing a grant row but before advancing its epoch can leave the grant live while a concurrently sealed version lacks its wrap. Coverage reports the gap. The owner can revoke and share again.
- **Lost grant commit response.** If the grant epoch commit lands but its response is lost, grant rollback still removes or restores the rows it owns and removes its newly created invitation rows. The result fails closed even though the epoch advanced.
- **Revocation crash windows.** A crash after marking the grant and before committing the fence leaves the grant revoked but older invitations unfenced. A later regrant commits its own fence so those older claims remain fenced. A crash after the revocation commit and before the wrap sweep can leave ordinary wraps in storage; the revoked grant serves nothing from them. Regrant can replace them, and version or relik deletion can remove them.
- **Contradictory owner actions.** Changing recovery while sharing with the same key at the same moment can leave a covered version without its wrap.
- **Leftover grant wraps.** A failed grant can leave `m/wrap/` objects. They authorize nothing without a covering current role and can be replaced by a later grant or removed by a key sweep, version deletion or relik deletion. GCS cannot atomically condition a wrap write on the relik row or tombstone. A write delayed across deletion can land after the delete sweep, and a process death or storage failure before its post-write check or cleanup can leave it in storage until relik deletion or lifecycle erasure. It cannot be served for the deleted version or removed relik.
- **Stolen owner session and missing wraps.** An attacker with an owner session can backfill bad bytes for a missing covered wrap. The client's signed-seal key commitment makes those bytes fail closed.
- **Concurrent version completion.** Two completions of the same unsealed version can delete each other's wraps. This pre-existing seal race is not fixed by grant and claim authorization.

### 10.10 Sharing links

Added 2026-12-30. The contract is `docs/plans/sharing-links/plan.md` D2 to D10; this records what is served. `RELIC_SHARING_LINKS` (empty, an address list, or `all`) gates making links, setting levels and editing; opening and turning off always work. `RELIC_LINK_PUBLISH` (`allowed` or `refused`) gates only new link reliks, which then answer `409 link_publish_closed`; republishing existing ones always works.

A caller's level is `view`, `comment` or `edit`, from a publish token, a signed-in identity or a link proof (`x-relic-link: <link_id>.<proof>`, never logged). `view` reads the file, its version list and saved values without authors. Reading or writing comments and decisions and saving a value need `comment`, and every write needs a signed-in session. A caller below the level gets `403 level_required`. No stored level means `comment`.

- `POST /api/relics/{id}/links`: create. The owner session, or an approved device with `device_auth`. An edit link needs the owner identity and an attestation.
- `POST /api/relics/{id}/links/list` and `POST /api/relics/{id}/links/{linkId}/revoke`: the same callers. Revoking refuses the link's next request with `410 link_revoked`; an expired link answers `410 link_expired`, and an unknown link or wrong proof `404 link_not_found`.
- `POST /api/relics/{id}/links/open`: the link proof. The key, mint, access, comments, decisions and saved-value routes also accept it.
- `POST /api/relics/{id}/levels`: the owner's attested level for a person, an invitation or a link.
- `POST /api/relics/{id}/links/{linkId}/send`: the owner's session only (10.11).
- `POST /api/relics/{id}/republish` on a private relik that has a live link refuses a client that does not send `recipients: 2` with `409 client_outdated`, before a version opens. A client that does sends `base_version`.

Editing (added with S6, D4, D6 and D8). `edit` is everything in `comment` plus publishing a new version; editors cannot share, change settings or delete. A person edits through an `edit` level the owner set on their grant, or as a joined member of a live `edit` link; a bare link never edits, and a person the owner removed needs a level signed after the removal first: a plain grant names their address, so link readers could not be shown it.

- `POST /api/relics/{id}/links/{linkId}/join`: a signed-in identity with the link proof, a `link_join` signed by the link and the identity. At most 50 per link (`409 link_full`). Answers `201`.
- `POST /api/relics/{id}/edits`: the signed-in editor or owner, an `edit_publish` signed by their identity over the body. Opens the next version and answers an upload grant. `base_version` must be the sealed version, else `409 version_moved`. An editor waits (`409 version_conflict` with `retry_after_seconds`) while another person's upload is in flight, for up to the upload URL's life; the owner does not. 30 an hour per identity.
- `POST /api/relics/{id}/edits/cancel`: the person who opened the unsealed version gives it up.
- `POST /api/relics/{id}/recipients` also answers an editor: the roster they wrap to, without links' names or members, the owner's address left out for a link editor, and `seal_not_before`.
- `POST /api/relics/{id}/complete` with `signer_kind: 'editor'`: the editor's session. Every owner write that can take editing away marks the relik row before it starts and clears the mark after its last write; the seal commits in that same row, so it is refused (`409 recipients_changed`) when such a write is in flight or landed since the level or membership was read, and a cancelled upload is refused (`409 version_conflict`). A seal dated at or past its link's expiry is refused. The upload URL is create-only, so it cannot replace bytes once written, and the published cover stays until a new version commits. With sharing off for the owner, nobody but the owner carries saved values.
- A version an editor sealed makes the machine's next republish answer `409 version_moved` unless it sends `replace_newer: true`.

Limits: 20 live links per relik, 60 link creations an hour per owner, and 600 link opens, keys and mints an hour per IP.

### 10.11 Links Relik emails

Added 2026-12-30. The owner's Access panel can have the service email a share link, and it has the service email each invitation as soon as it is made. These are the only two routes that receive a link's secret.

| Route | Body | Answer |
|---|---|---|
| `POST /api/relics/{id}/links/{linkId}/send` | `{secret, to}`: the 16-byte link secret, base64url, and 1 to 20 addresses | `{sent, not_sent}` |
| `POST /api/relics/{id}/invites/{inviteId}/send` | `{secret}`: the 32-byte invitation scalar, base64url | `{sent, not_sent}` |

- **Who.** The relik owner's session with the owner `Origin` check. A link proof, a reader's session and a machine's `device_auth` are refused. Sending a share link also needs `RELIC_SHARING_LINKS`.
- **Only this link.** The service derives the link ID and verifier from the secret and the relik ID and compares both with the stored row; for an invitation it checks that the scalar is the private half of the signed public key. Anything else is `400 invalid_statement` with `statement_check: "secret"`. A link that is off or expired, or an invitation that is used, cancelled or expired, is refused with its own code. The request carries no URL: the service builds it, so nothing else can be sent.
- **One fixed message.** `shareLinkMail` and `invitationMail` name the owner and what the link allows, and nothing in them is the owner's to word. Each address gets its own message. An invitation goes only to the address it was made for; a `to` in the body is ignored.
- **Before each delivery.** A share link goes to nobody who used the stop link in an email about this relik. The service also reads the link again, at the current time, so turning it off or its expiry stops the rest of a batch. `not_sent` lists each address skipped as `{email, reason}`, with `reason` one of `stopped`, `link_ended` or `mail_failed`. An invitation is not held back by a stop, like the notice a direct share sends.
- **Not kept.** The secret and the URL are not stored, logged or returned, and a provider refusal is logged without its text. No access-log event is written, so the addresses a link was sent to are not kept. The mail provider keeps sent mail under its own retention, and click tracking must stay off on the sending domain, because it would rewrite the link.
- **Limits.** `linkMailRateLimit`: 60 addresses an hour per owner, for links and invitations together. A batch over the limit sends nothing. The budget is counted per service instance. If the provider refuses every address, or the deployment has no mailer, the answer is `503 mail_failed`.

## 11. Live relik settings

The publisher may read or change a relik's settings with its publish token.
The signed-in owner identity may change them with an attested statement, confirmed by a passkey or an authorized browser.
An unowned link relik has no owner settings control.
Settings reads and writes have separate per-IP rate budgets. Exhausting either
returns `429 settings_rate_limited`. Session-backed writes require an
`application/json` content type. A paused write is refused before its
attestation nonce is consumed.

Each change appends an immutable settings record. Full owner and operator
deletion remove those records. Private settings records carry the relik's
erasure time and are included in the bucket lifecycle rule.


Suggestions are enforced by the viewer only. The server cannot distinguish an
encrypted suggestion from a comment. An already-open page can still send one
until it reloads, and existing suggestions remain visible. Closing comments
prevents new reader comments and ciphertext edits, but the owner and publisher
remain exempt. Decisions retain their existing open or closed behavior. Signing
is off until the owner turns it on; a signature request from the publisher or
owner turns it on too. Turning it off blocks new requests and pauses open ones.
A relik whose request was opened before the setting was recorded counts as on.
The service holds only ciphertext, so the clients limit signing to PDF, Word
(`.docx`) and Markdown documents, or a folder holding one.
Disabling notifications stops change notices and comment activity mail, not
access-request or grant mail.

Lifetime changes take effect on the next request. Private lifetimes remain
finite. An extension sweeps private objects to a later GCS `customTime`, updates
the row, then sweeps again to catch objects written during the first pass. If the
first sweep fails, the row is unchanged. If the second fails, the response says
the lifetime was updated and the same change can be retried to finish the sweep.
A write that read the row before the update and lands after the second pass can
still retain the earlier erasure time.
For link reliks, signing-object erasure metadata is reconciled only after the
lifetime update commits, with a second pass. A failed post-commit pass can be
retried using the same lifetime setting. A locked relik's lifetime can be
extended but cannot be shortened.

Shortening ends access, including private comment access, sooner but does not
move erasure earlier. A pending upload sealed after shortening keeps the later
of its stored erasure time and the row's erasure deadline. The restriction on
moving `customTime` earlier is inferred from GCS documentation. Production GCS
`customTime` behavior has not been proven locally.

## 12. Signing requests

`POST /api/relics/{id}/signing/requests` creates a request for the current
published version. The owner signs a `signing_request` statement with an
identity attestation, or the publisher supplies the publish token and a
signature from an owner device. A request names its signers and ordering and
commits to the ciphertext digest, content MAC, and encrypted layout. A private
signer must have current access to the version. Only one request may be open
for a relik at once.

`POST /api/relics/{id}/signing/cancel` accepts an owner-attested
`signing_cancel` statement, or a publish token and owner-device signature.
Cancellation releases the open-request slot. A repeat cancellation returns the
cancelled request.
A cancellation of a staged request whose open slot has not been claimed is
refused with `signing_request_closed`.

`POST /api/relics/{id}/signing/read` returns signing state. Public readers
provide the share proof or publish token. Private readers provide the publish
token or a signed-in session with a readable role or a listed signer's identity.
Per-signer receipts are visible to the owner or publisher; a signer sees their
own receipt times under `me`. Expired reliks remain readable, but writes are
refused. Read and write requests use separate signing rate budgets, and session
writes require JSON. A paused write is refused before it consumes an attestation
nonce.
A private signer without current read standing can read only the requests on
which their current identity is listed, including their certificates.

The create, cancel, and read routes accept JSON. Creation takes `{attestation, layout_ciphertext}`
for an owner session, or `{publish_token, request, layout_ciphertext}` for a
device. The device request holds `statement`, `signature`, `signer_kind` set to
`device`, and `device_id`. Cancellation takes `{attestation}` or
`{publish_token, cancel}` with the same device fields. The read body takes
`share_proof` or `publish_token` when needed. Creation returns 201 and the
request; cancellation returns 200 and the request; read returns 200 with
`relic_id`, `current_version`, `locked_versions`, `me`, and `requests`.

The request contains the signed statement, signature, signer kind, attestation
when present, encrypted layout, owner identity and optional device, signer
status and any cancellation. An open signer is ready, waiting, or needs access;
a signed signer includes the recorded signature. The owner and publisher can
see each signer's served and opened times. Other readers do not receive those
times or the signed opened receipt in the per-signer records.
A signature whose required receipt is withheld carries
`opened_receipt_withheld: true`. The viewer reports that signature as admitted
with receipt evidence withheld, rather than claiming complete verification.

Request creation may refuse `invalid_signing_request` with `signing_check`,
`signing_closed`, `share_unavailable`, `signing_digest_mismatch`,
`version_locked`, `signing_in_progress`, or `signer_without_access`. Both
mutations can refuse owner, device, statement, or passkey authorization.
Cancellation also refuses `signing_request_not_found` or
`signing_request_closed`. Reads can refuse `invalid_share_proof`,
`invalid_publish_token`, `sign_in_required`, or `private_access_denied`.
All routes can refuse a malformed id, a missing or removed relik, or the
signing rate limit. Mutations also refuse an expired relik and a paused service.

The server cannot open the layout. It checks the encoded envelope, its size,
and the signed hash; clients validate the plaintext layout when sealing and
opening it. The signer and owner can check it with the signing key. The
certificate verifier opens and validates the layout only when a signing key is
provided; without that key it checks the signed ciphertext hash, not the
decrypted layout.

### Signing and certificates

`POST /api/relics/{id}/signing/options` takes `{request_id, share_proof?}`.
It requires a reader session, and a link relik also requires its share proof.
A publisher token is refused with `signing_requires_reader`. The response
contains a single-use nonce and WebAuthn options, the version and ciphertext
digest, content MAC, request hash, signer index and identity, opened receipt
hash when required, and the consent identifier and text.
The nonce is bound to that request ID and cannot authorize a replacement.

`POST /api/relics/{id}/signing/signatures` takes `{request_id, share_proof?,
attestation, mark_ciphertext}`. The signer attests a `signature` statement.
The service verifies the WebAuthn assertion and, for private reliks, the
identity signature, current identity, grant, and version wrap. It checks the
request hash, signer, version, consent, ciphertext digest, content MAC, receipt
hash, and encrypted mark hash. It reads the stored ciphertext to check its
digest; the service cannot compute the content MAC without the signing key.

For signature submissions, the service checks request status before verifying
the attestation. It verifies and consumes the nonce before checking whether
that signer already signed. A replay against a still-open request therefore
returns `passkey_verification_failed` with `passkey_check: nonce`; a request
already completed or cancelled returns `signing_request_closed` first. This
order differs from the signing plan's route table.

Each signature object is create-only. The request row's `signedBy` list is the
authority for admitted signatures, and its compare-and-swap also changes the
last signature's request to complete. Readers ignore objects absent from that
list. Cancellation and signature admission compete on the same request row.
If a process stops after storing a signature but before admission, a fresh,
valid attestation by the same signer retries admission. The server verifies
the stored signature and admits it; if the retry carries a different mark or
statement, the first stored signature wins.

On completion, the server clears the open slot and locks the signed version in
one relik-row compare-and-swap. It assembles a certificate, verifies it against
the configured origin and stored owner identity, then stores it create-only.
Reads retry completion if necessary. Link reliks cannot republish while a
request is open or after the current version is signed. Private reliks may
republish and revoke access, but a signed version cannot be deleted.

`POST /api/relics/{id}/signing/certificate` takes `{request_id, share_proof?
| publish_token?}` and uses the signing-read authorization. It returns the
stored certificate, or `certificate_not_ready` while the request is incomplete.
A listed private signer retains signing-read access after revocation.

### Opened receipts

`POST /api/relics/{id}/receipts/opened` takes `{statement,
identity_signature}` for a private relik. The signed `open_receipt` statement
must name the session's current identity and match the version's seal digest
and key commitment. The identity must retain access to the version, and the
service must already have recorded a served receipt when it delivered the
wrapped version key. The first opened receipt wins. A new receipt returns 201;
a repeat returns 200 with the original served and opened times.

Served records show that a wrapped key was handed to the identity, not that a
person read the file. Opened records are identity-signed statements that a
reader's client opened and checked it. Link reliks have neither receipt type.

### Signing refusals

| Condition | Code |
|---|---|
| Missing session or publisher token used as reader | `sign_in_required`, `signing_requires_reader` |
| Invalid public share proof | `invalid_share_proof` |
| Request missing or no longer open | `signing_request_not_found`, `signing_request_closed` |
| Signing paused by owner | `signing_closed` |
| Signer absent, already admitted, or waiting for a prior signer | `not_a_signer`, `already_signed`, `signing_not_your_turn` |
| Private identity missing, changed, or without current access | `identity_required`, `signer_identity_changed`, `private_access_denied` |
| Required opened receipt absent | `signing_open_required` |
| Mark or statement binding invalid | `invalid_signature` with `signing_check` |
| Ciphertext digest or content MAC differs | `signing_digest_mismatch`, `signing_content_mismatch` |
| Receipt invalid or served record absent | `invalid_receipt` with `receipt_check`, `receipt_not_served` |
| Certificate absent before completion | `certificate_not_ready` |

Attestation parsing, passkey verification, rate limiting, expiry, deletion,
and the service pause can also refuse the request as described above.

### Mail and limits

Private invitations and signing notices are generic and omit titles and other
recipients' addresses. Invitations go to every private signer in parallel
requests, or the first signer in sequential requests. The next signer receives
a turn notice after each sequential signature. The owner receives signature
notices. Completion mail goes to the owner and signers once a compare-and-swap
claims it; a crash after the claim can drop that send. Public completion mail
includes the certificate as JSON. Signing mail honors per-relik stop links and
the signing and global change-notice limits, independently of the owner's
general notifications setting. No signing mail contains a fragment key.
Progress notices reserve one unit of the per-recipient signing mail budget for
completion. The global change-notice fuse still applies.

A signer may approve in an authorized browser in place of a passkey (section 16). Public signers' passkeys are trusted on first use. A malicious service could
register its own passkey under an address and produce an internally valid
certificate. A passkey approval identifies a credential, not the person holding
it, and does not establish whether a signature is legally binding. Statement
times come from the signer's clock and are checked within the challenge window;
recorded, served, and completion times are unsigned service records. Deleting
the whole relik removes the server's signing records.

## 13. Error reports

`POST /api/error-reports` accepts `application/json`, with an optional media-type parameter and no Origin requirement. Bodies are bounded to 4,096 bytes. The version 1 allowlist contains exactly `v`, `source`, `errorClass`, `route`, `revision`, `frames` and `count`; clients submit `source` of `viewer` or `mcp` and `count: 1`. Viewer revisions must match the serving build, and viewer frame files must be assets the server actually serves. Positions outside their matching served asset are dropped. MCP revisions are checked by the issue filer against releases. Unknown or extra fields are refused.

Accepted reports, including duplicates, return `204` with an empty body and `cache-control: no-store`. Malformed, oversized or unsupported content returns `400 invalid_error_report`, without logging the input or spending either rate budget. Other methods return `405`; the usercontent origin and its separately deployed service return `404` for this endpoint. Per instance, accepted requests are limited to 30 per IP per hour and 600 globally per hour. The IP key uses only the configured trusted proxy chain, with a shared unknown key when it is absent or incomplete. The global counter is separate from the bounded IP table. A limit returns `429 error_report_rate_limited` with `retry-after`.

An uncaught server error returns status 500, content type `text/plain`, and body `Something went wrong!`. The report replaces the request path with a fixed route template. For an uncaught exception, the reporter logs only a structured event with `severity`, `message`, `event`, `fingerprint` and `report`, where `event` is `relik.error_report.v1`. It attempts the first occurrence of each build immediately, combines later occurrences per build and flushes them on a later report at least 600 seconds after the previous emission. Independent rolling emission windows cap server and viewer events at 256 each and MCP events at 64 per 600 seconds, including after fingerprint replacement. It uses no timer, so counts are lower bounds. Server and viewer fingerprints have independent 200-entry caps, and MCP fingerprints have an independent 32-entry cap. Each fingerprint retains at most eight builds; entries with pending counts are not evicted, so a newcomer may be dropped until pending counts flush. Viewer and MCP entries expire 24 hours after first sight, after pending counts are flushed. MCP reporting is opt-in, and the service has no release inventory; the filer validates MCP releases before using their counts.

The filer accepts only issues authored by the configured bot identity, pinned in the workflow to `github-actions[bot]`, numeric ID `41898282`, and type `Bot`. It checks every stored build and server source position against Git before reusing an issue. Invalid or duplicate claims isolate their fingerprints without blocking other reports. Public issue regions include Git-validated server positions but retain only file names for viewer and MCP frames, including in the embedded JSON. The report fingerprint depends on source, class, route, and frame file names, not positions.

Viewer and MCP issues contain the error class, route, builds, and frame file names, but no line or column positions. The fixer must reproduce from the class and route. If it cannot, it ends without a patch.

No issues were filed using the earlier position-bearing client grammar; filing remained in dry-run.

Autofix dispatches have a rolling 24-hour total cap of three, with at most one client-source dispatch. Server reports are selected first. A viewer or MCP candidate needs at least five reported occurrences and either two distinct builds or an observed age of six hours. These initial thresholds limit spend, are not calibrated against production reports, and do not authenticate a client-reported error.

The filer reads server and client logs separately, with a 50,000-entry ceiling for each. Client truncation emits a count-only warning instead of preventing server reports from being processed.

Production requires the 40-hex `RELIC_REVISION` supplied by the image build. Development without a revision emits no reports and prints uncaught errors locally. Error report log records are kept 30 days. Public issues remain until deleted.

### Autofix operations

The default is `ERROR_REPORTS_MODE=dry-run` and `AUTOFIX_MODE=off`. The sandbox receives the repository secret `OMP_GATEWAY_TOKEN`, a scoped client token for the gateway. Its grant permits Anthropic models on one account. No broker token, provider access token, or refresh token is given to the runner. The sandbox job has no OIDC or cloud permissions. The separate report-filing job still uses its own cloud identity to read logs.

The fixer uses the checked-in rules and settings under `.github/omp/`, with memory disabled and all model roles restricted to Anthropic. Only `read`, `grep`, `edit`, and `bash` are enabled; skills, MCP, extensions, and subagent tools are disabled. OMP 19.2.1 serializes internal runtime fields with each pi-native tool definition, so the four-tool fixture still sends about 1.2 MB on its first request. CI caps that request at 1.5 MB until the upstream serialization defect is fixed. The installer verifies the pinned release checksum before running it. The token is passed by environment variable, never written into the checked-in configuration. A fresh agent directory is mounted into the non-root container and removed by the always-cleanup step; an abrupt runner termination can prevent cleanup.

The container's internal network can reach only the host proxy. The launcher resolves the gateway to a public IPv4 address once and pins the listener to that address. The gateway hostname maps to the internal bridge, where a TLS SNI filter forwards traffic only to the pinned gateway address on port 443. TLS remains end to end and the proxy does not log requests. Fixed stage markers, a listener stderr line count, container exit code, OOM flag, and timeout flag identify failures without printing agent or listener output. The gateway keeps provider credentials on its own host. A prompt-injected fixer can read and misuse its client token, including embedding it in a proposed patch. The scanner rejects the literal token, recognizable fragments and encodings, and new 64-hex values, while allowing existing base-commit digests. Scanning reduces but does not eliminate exfiltration risk. To revoke the client token, remove its client from the broker VM's gateway clients file. The gateway re-reads that file every 10 seconds.

Run `autofix-canary.yml` on main. It uses the checked-in regression fixture, cannot open a PR, and publishes only a fixed test result artifact. It exercises the gateway, container, scan, replay, and write-free proposal checks even if the modes are off. It does not independently prove every egress boundary, PR creation, or PR checks. Confirm repository settings permit Actions to create pull requests and the `needs-security-review` label exists before enabling production filing. Then set `ERROR_REPORTS_LIVE_SINCE`, `ERROR_REPORTS_MODE=live`, and `AUTOFIX_MODE=on`. To stop new proposals, restore `dry-run` and `off`. A surviving `autofix/error-<fingerprint>` branch or a closed, unmerged autofix PR blocks redispatch until a human resolves it.

The old vault, its WIF identity, repository variables `OMP_VAULT_WIF_PROVIDER` and `OMP_VAULT_BUCKET`, and private-context leasing are not removed by this change. If a fixture-only canary fails while autofix is off, leave it off and fix forward. If an active workflow is broken, disable it or revert the gateway migration before investigating. Retire the old infrastructure only after the replacement canary passes.

Reservations carry the Actions run ID. If a matrix dispatch is skipped, its reservation expires after the maximum three-entry serial job budget plus a 30-minute margin, provided no autofix branch or blocking PR exists. The rolling dispatch caps still apply to a retry.

The test job applies the patch as data and is configured to run the targeted baseline-versus-fix replay and original pre-patch tests inside a container without network access, tokens, or a Docker socket. The canary exercises that path but does not independently verify every isolation boundary. Its result decides only whether a PR can be opened; it is not full CI.

The first real issue and PR remain a post-production gate: audit the issue, inspect the patch and the run's targeted replay result, and verify that the fixer sandbox reaches only the gateway. A bot-created PR does not start normal PR checks. A human must close and reopen it, or push to its branch, to start full CI on the PR ref. The human must not merge until full CI is green. Nothing in this workflow approves or merges a PR.

## 14. Public copies

A **public copy**, shown to readers as a **public relik**, is a re-encrypted copy of one version whose key the service holds. It opens at `https://<relic-domain>/{id}` with no fragment. On the wire and in rows it is `public_copy`; the wire value `public` still means a link relik and is unchanged. The full design is `docs/plans/public-copy/plan.md`.

**Who can make one.** The owner of a private relik, or of a link relik with a bound owner, in the browser, with a session, the owner `Origin` check and one passkey assertion or authorized-browser signature (`public_copy`). relic-mcp cannot; an agent that drives an authorized browser can. `RELIC_PUBLIC_COPIES` gates creation and the offer only: empty (the default) is off, otherwise a comma-separated address list or `all`. It is opened to everyone after the post-deploy checks pass (`decisions.md`). Serving, revoking and cascading always work.

**Routes.**

| Route | Authority | Answer |
|---|---|---|
| `POST /api/relics/{origin}/public-copies` | owner, attested | `201` with the new id, a one-time `copy_token`, the upload grant and `relic_expires_at` |
| `POST /api/relics/{copy}/cover` | copy token | stores the attested cover, if the create named one |
| `POST /api/relics/{copy}/complete` | copy token, owner session | takes `key` (base64url, 16 bytes); idempotent for the same token and key; returns `url`, `relic_expires_at`, `indexed` |
| `GET /api/relics/{origin}/public-copies` | owner session, no tap | the live copies |
| `POST /api/relics/{copy}/public-settings` | owner, attested | `{indexed}` |
| `POST /api/relics/{copy}/delete` | owner, attested | revocation |
| `POST /api/relics/{copy}/mint` | anyone with the link | the mint response plus `content_key` (2.1) |
| `GET /api/relics/{copy}/access` | anyone | `access: 'public_copy'`, `manage`; the owner also gets `indexed`, `origin_relic_id`, `origin_version` |

The original's id is never returned to anyone but its owner or an operator: not by the shell, the mint, errors or link-preview tags. Every other relik action on a copy refuses (`public_copy_unsupported`): a copy takes no comments, sharing, decisions, signing, settings or republish, and cannot be copied. At most 20 live copies exist per original.

**Uploads.** The upload grant is create-only (`x-goog-if-generation-match: 0`), so it cannot replace bytes once they are there. `complete` records the object generation it verified, every read grant names that generation, and a mint refuses `relic_removed` when the stored generation differs. Bytes replaced or restored under the same name are never served. Until `complete`, the ciphertext, row, cover and index entry carry the create time as their `customTime`, so the bucket erases an abandoned upload about a day later whatever the original's lifetime; `complete` moves them to that lifetime before the copy goes live. A create for the same original also sweeps uploads left for a day.

**An unconfirmed `complete`.** `complete` can publish the key and then fail, or its answer can be lost. The viewer then reads the owner's list: a copy found there is shown as live, with revoke. It is called not made only when the service named it removed or expired, or refused the request and the list does not hold it. Anything else is shown as unconfirmed.

**The key.** It is stored on the copy's row, wrapped by a cloud key service with the AAD in `format.md` 3.18, and unwrapped only to answer a mint. It is never logged. The server checks it against the attested `key_commitment` and the stored ciphertext against the attested hash, so it receives no more than the one version the owner approved. The original's key never reaches the service, so the original and its comments stay unreadable.

**Title and cover.** Both are off unless the owner turns them on. Both are readable by anyone with the link, including for a copy of a private relik. A cover is drawn on the owner's device, bound into the one passkey statement by hash, stored under `cover/{id}/`, and served with `max-age=300`. A preview a chat app has already saved cannot be recalled. The cover's storage time follows the row, so an upload that loses a race to revocation is erased by the bucket.

**Indexing.** A copy page sends `x-robots-tag: noindex` unless the owner turns indexing on. Then that page drops the header and `robots.txt` allows exactly that path, so crawlers see the title and description and spend no opens. The row is written before the marker that lists it, and `robots.txt` checks each marked copy's row and original as it answers, so a late or failed marker write never lists a copy that opted out or is dead.

**Opens.** No limit. Per-address rate limits apply.

**Life.** A copy lives no longer than its original and follows its lifetime. A lifetime change is written to the copies until the original reads the same before and after. A mint checks the copy and the original again, on a fresh clock, just before it releases the key. It refuses at once when revoked, or when the original or the copied version is deleted, expired or taken down. Revoking and deleting destroy the key and ciphertext; expiry refuses immediately and the bucket erases the objects afterwards. **None of this is immediate erasure:** the bucket soft-deletes for 7 days, and the deleted wrapped key and ciphertext stay restorable by the operator in that window.

## 15. Saved values

Readers save values on a relik that everyone who opens it sees. The service stores ciphertext under opaque slots (`format.md` §3.22); the viewer's rules are `viewer.md` §4.1.

**What the service sees.** The address of whoever saved, when, on which version, which opaque slot, and sizes. It does not see field names, item text or values. **The list route returns each value's saver address and time to anyone who can open the relik.**

**Storage.** One document per relik and epoch, `state/{relicId}/{epoch}.json`. Epoch is `0` for a link relik and the version number for a private one. Writes are compare-and-swap, up to 8 attempts, then `state_busy`. After each write the store re-checks the tombstone, removes the document if the relik died, and reconciles the expiry stamp.

**Clearing.** The relik's row carries `stateReset`, which `clear` raises before it deletes anything. A document records the count it was written under, and one with any other count is never returned. `write` and `carry` name the count they were made after, and are refused with `state_reset` when it has moved. A value saved on a deleted version is never returned either, whichever document holds it.

**Commit fence.** `write` checks the session, the relik's life, access, the current version, the clear count and the comments switch before it writes, again on every compare-and-swap attempt for what the row alone decides, and once more after the write. A save that fails the last check is taken back and refused as if it had come later. `carry` does the same.

**Routes.** All are `POST` with a JSON body, rate limited, and refused on a tombstoned or expired relik.

| Route | Body | Who |
|---|---|---|
| `/api/relics/{id}/state/list` | `{share_proof?, publish_token?, since?}` | Link: the share proof or the publish token. Private: the reader's or publisher's version reach |
| `/api/relics/{id}/state` | `{version, reset, account, share_proof?, writes: [{slot, base_rev, ciphertext, op, replaces?}]}` | A session for `account`, from the service origin. Link also needs the share proof; private needs reach to `version`. A publish token cannot write |
| `/api/relics/{id}/state/carry` | `{version, reset, entries: [{slot, ciphertext, from_epoch, from_slot, from_rev}], publish_token?}` | The publish token, or the owner's session. Private only |
| `/api/relics/{id}/state/clear` | `{publish_token?}` | The owner's session, or the publish token |

- `list` returns `{relic_id, current_version, reset, cursor, older_hidden, can_write, epochs: [{epoch, rev, complete, entries}]}`, or `{unchanged: true, cursor}` when `since` equals the cursor. For a private relik it returns the current epoch and earlier reachable ones, stopping after the first `complete` document.
- `write` compares `base_rev` per slot and returns `{cursor, results: [{slot, status: 'saved' | 'conflict', entry}]}`.
- `op` is the change's own id, 16 to 64 base64url characters, the same each time it is sent; a row keeps the last 8 in `ops`. A write whose `op` the row already holds is answered `saved` with the row as it is and writes nothing, so a resend after a lost reply is not a conflict with itself. `replaces` lists the writer's earlier ids that may not have arrived: if the writer's row ends in one of them, the write replaces it.
- `carry` is insert-only and copies the saver's address, time and version from the source row; the caller cannot supply them. It inserts the most recently saved first and stops at the version's limits, then marks the version complete: what did not fit stays stored with its own version and is no longer shown. A private version has its own key, so after a republish relic-mcp opens the earlier values, seals them for the new version and calls `carry`; the republish result reports `state_carried`, and a failed carry never fails the publish. The viewer does the same when the owner opens the current version and can reach every earlier value. Whoever carries a value could misstate it, which is accepted because the owner already controls the file.
- `clear` raises the clear count, deletes every epoch and returns `{cleared, reset}`.

**Refusals.** `invalid_state` 400, `state_closed` 409 (comments are closed and the caller is not the owner, or a link relik published before saving existed), `state_full` 409, `state_version_stale` 409 (`version` is not the current one, or for private the current sealed one), `state_rate_limited` 429 with `retry_after_seconds`, `state_busy` 503 and retryable, `state_reset` 409 with the clear count in `reset`, `state_account_changed` 409 (the session is not `account`'s). The kill switch refuses `write` and `carry` with `service_paused`.

**Limits.** Lists: 7,200 an hour per IP. Writes: 1,200 an hour per address and 2,400 an hour per IP; `carry` and `clear` draw on the per-IP write budget. Per epoch 500 values and 512 KiB of ciphertext; per write request 25 values and 300 KiB. A private version that is not complete yet keeps room for the values still to be carried: a write that adds a slot is `state_full` when this version's values and the earlier ones together would pass a limit.

**Deletion and expiry.** Takedown and owner delete remove every epoch, and takedown reports `state_deleted`. Deleting a private version removes that version's epoch, and removes from every other epoch the values saved on it that a carry copied there. A relik with a lifetime erases its saved values with it. Soft-deleted bytes persist for 7 days.

## 16. Authorized browsers

An authorized browser is one an owner has approved to act as them until removed, for a browser that cannot use a passkey. It holds its own non-extractable ECDSA and ECDH P-256 keys. The owner's identity bundle is sealed to its ECDH key and kept by the service, and the browser's signature stands where a WebAuthn assertion would (`format.md` 3.23). The design and threat model are `docs/plans/authorized-browsers/plan.md`; the decision is `decisions.md`, 2026-12-31.

**Gate.** `RELIC_AUTHORIZED_BROWSERS` is empty (the default, off), a comma-separated address list, or `all`. It is checked against the owner's address at enrollment approval, at machine authority, at sign-in, at every browser signature and on every request of a browser session. Listing and removal work with it off, so it is also a kill switch.

**Routes.**

| Method and path | Auth | Body | Success |
|---|---|---|---|
| `POST /api/browsers/enrollments` | none, IP limited | `{kem_public_key, sig_public_key, label, proof}` | 201 `{enrollment_id, browser_id, expires_at}`, good for 15 minutes |
| `GET /api/browsers/enrollments/{id}` | the id | | pending: keys, label and times; approved: `{status, browser_id}`, never the owner |
| `POST /api/browsers/enrollments/{id}/approve` | a session and a `browser_approve` attestation, or a machine with authority signing the request | `{sealed_bundle, attestation}` or `{sealed_bundle, cert, device_id, device_auth}` | 200, the browser |
| `GET /api/browsers` | session | | 200, each browser with `authorized_by` and `removal_cascade` |
| `POST /api/browsers/{id}/revoke` | session and a `browser_revoke` attestation | `{attestation}` | 200 |
| `POST /api/auth/browser/options` | none, IP limited | `{browser_id}` | 200 `{challenge, expires_at, identity_id?}`; `identity_id` only for a browser that can sign in |
| `POST /api/auth/browser` | none, IP limited | `{assertion}` | 200 `{email}` and the `relic_session` cookie |
| `POST /api/devices/{id}/browser-authority` | session and a `device_authority` attestation | `{attestation, sealed_bundle \| null}` | 200 `{device}`; `null` withdraws, also with the gate off |
| `POST /api/devices/{id}/browser-authority/open` | device-signed | `{device_auth}` | 200 `{identity_id, sealed_bundle}` |

**Additive fields.** `GET /api/identity` carries `browser_auth` and, for a session of an authorized browser, that browser's `sealed_bundle` and certificate. `POST /api/attest/nonce` and the decision options answer `public_key: null` and name the browser to a browser session. A decision carries `confirmed_by`. A device's context carries `browser_authority`.

**Refusals.** `browser_auth_unavailable` 403, `browser_not_found` 404, `browser_revoked` 401 (only after the signature verifies), `browser_sign_in_failed` 401, `invalid_browser` 400 with `browser_check`, `browser_authority_required` 403, `browser_limit_reached` 409 (50 live per owner), and `device_revocations_required` 409 when a removal does not carry the `device_revocation` statement for every other machine it revokes.

**Rules.**

- Every session read goes through one reader. A browser's session ends on its next request once the browser is removed, its owner's identity is replaced, or the gate is off for that owner.
- A browser may take every owner action, record decisions, sign documents, approve other browsers and allow machines. It may not register or bind an identity, or add a passkey.
- Removing a browser deletes its sealed bundle, removes the browsers it authorized (directly, or through a machine it allowed or approved), revokes the machines it approved and withdraws the authority it granted. Revoking a machine removes the browsers it authorized, by the same rule. Replacing an identity removes its browsers.
- A removal marks its root first and may stop partway. Every use of a browser or machine walks back up what it came from, so anything under a removed one is already refused. Sending the same removal again finishes it; the list still names what is left in `removal_cascade`.
- A machine approved while a removal runs has no signed revocation, so it is never marked revoked unsigned. It is refused, and the removal answers `409 device_revocations_required` naming it, to be signed and sent again.
- The owner is emailed each time a browser is authorized and each time a machine is allowed to authorize browsers, naming what allowed it, with a link to the dashboard. A failed send is logged and blocks nothing. The mail has no stop link.

**What a removal cannot do.** It does not recall a file already opened or a download URL already issued, and it cannot take back identity keys copied out of a page or a machine before it. The service refuses owner actions signed with such a copy alone.
