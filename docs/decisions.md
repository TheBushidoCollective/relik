# Relic: the build decisions

`docs/frame.md`, `docs/preconditions.md`, and everything under `docs/spec/`
are locked inputs. Each of those documents routes a short list of open picks
forward. This file makes those picks and records why, so no value in the code
is a number nobody can account for.

The original picks below remain the historical record. Dated amendments
supersede them where they name a later decision.

## From `spec/format.md` section 4

### 1. Wire format and framing

**RFC 8188 `aes128gcm`, unmodified.** It was presumptive in the spec and
nothing displaced it. It satisfies all four required properties: range
decryption, per-record AEAD, plaintext size derivable from encrypted length
before decryption, and a header readable before allocation.

**`rs` is 65536.** Record size bounds the envelope header, which must fit in
record 0 alone (`format.md` 3.1). The maximum header this build can emit is
1301 bytes, so 64 KiB leaves the caps room to grow through a version bump
without touching the framing. It is also a sane GCS byte-range unit: a range
request for one record costs one 64 KiB read.

**The envelope header field caps follow from `rs`:** filename at 1024 bytes,
declared mimetype at 255 bytes, both measured as UTF-8 bytes rather than
characters.

**Record 0 is padded to full `rs`.** RFC 8188 permits only the final record
to be short, and record 0 carries only the envelope header, so it is padded
with the framing's own delimiter-plus-zeros mechanism. This is the
"discretionary padding" case `format.md` 3.3 anticipates: the pre-decryption
size derivation is an upper bound, which is the safe direction for a
refuse-before-allocating check. The exact content length arrives in the
envelope header's per-entry `length` a moment later.

The consequence worth naming: record boundaries stay at fixed offsets, so
content plaintext byte `n` always lives in record `floor(n / (rs - 17)) + 1`.
Range decryption is arithmetic, not a search.

### 2. Key length

**128 bits.** RFC 8188 `aes128gcm` derives a 128-bit content-encryption key
through HKDF regardless, so a longer input keying material buys nothing the
framing can use. 16 bytes is 22 unpadded base64url characters.

The `fragment-terminal-charset` check `format.md` 2.3 requires holds by
arithmetic: 16 is not a multiple of three, the final character carries 2
significant bits, so its index is a multiple of 16 and can only be `A`, `Q`,
`g`, or `w`. Neither `-` (62) nor `_` (63) is reachable, and none of the four
is in GFM's trailing-punctuation set. The check is implemented both ways in
`packages/relic-format/test/fragment.test.ts`.

### 3. ID entropy

**128 bits, 26 Crockford base32 characters.** The floor is 122 bits
(`format.md` 1.2). One 16-byte CSPRNG draw encodes to 26 characters at 5 bits
each, giving 130 bits of capacity carrying 128 bits of entropy.

26 characters clears the reserved-word length guard by six: the longest
reserved word is `manifest.webmanifest` at 20 (`format.md` 1.5).

### 4. The cap, and which side it lands on

**500 MiB, enforced on plaintext: 524,288,000 bytes.** The previous limit was
100 MiB; Jason Waldrip authorized the increase on 2026-11-10. `size_basis`
remains `plaintext` in every `size_over_cap` problem document.

At the current 65,536-byte record size, `encryptedSize(524288000)` is
524,489,608 bytes, so a file exactly at the published cap fits its grant.

### 5. Bucket padding

**No.** `format.md` 3.8 frames the trade: padding is paid in egress on every
fetch by every recipient forever, against a precondition that names egress as
a kill-switch condition, and what it prevents is a size estimate the operator
gets a coarse version of regardless.

Declining it also keeps the plaintext-size derivation exact for the content
records, so the only slack in the derivation is record 0's padding, which is
a known constant rather than a variable.

The length leak appears in the published disclosure statement, as
`format.md` 3.8 requires under either branch.

### 6. Object metadata at upload

**None is set.** `format.md` 3.2 already bars anything content-descriptive
from object metadata, and section 4 item 6 asks only whether any is needed at
all. Nothing needs it: the renderer class, the client name, and the optional
publisher-declared plaintext title go to the app server in the grant request body
and live on the relic row, and the CRC32C the mint response returns is
non-editable metadata GCS computes on its own.

So the grant signs no `x-goog-meta-*` header, and the blocklist scanner reads
object bytes only.

## From `spec/service.md` section 7

### 1. Edge fidelity

The app server emits every status and problem document in `service.md`
section 1 itself. The degradation contract for load shedding is implemented
as specified: a bare `429` reads as `mint_rate_limited` or
`publish_rate_limited` by endpoint, a bare `503` as `service_paused`.
Asserting this against a deployed edge under load is a launch check, not a
unit test, and it is not claimed as done here.

### 2. Per-object download cap

**200 mints.** The binding constraint is `service.md` 2.3: a 40-person
distribution list inside a Defender tenant draws a floor of 40 legitimate
mints and a ceiling near 80 where scanners detonate with a real browser. 200
clears the ceiling by 2.5x, which leaves room for the same relic to be
forwarded once without dying.

At the cap, 200 mints with one complete ciphertext fetch each are
104,897,921,600 bytes, or 97.69 GiB. At $0.12 per GiB that is about $11.72.
A signed URL can be fetched more than once, so this is a planning case, not
an egress ceiling.

The pool is per relic ID across every version (`format.md` 3.12); versions
share the 200 mints. Each version may store up to 500 MiB of plaintext before
encryption.

### 3. Expiry

**No operator TTL. A publisher may set a lifetime, capped at 3650 days;
absent one, the relic never expires.** This reverses the original 7-day pick
and the locked rule it rode in on, and the reversal is recorded rather than
absorbed. The storage-side Delete rule is gone because a bucket-wide rule
cannot express a per-relic lifetime and would have deleted ciphertext the
publisher asked to keep, so expiry is enforced only by the application, at
mint, exact to the second (`service.md` 3.1).

The cap is `config.maxTtlDays`, the accepted ceiling for a publisher-supplied
`ttl_days` in the grant request rather than a recommendation. A relic with no
lifetime has no expiry arithmetic at all: the mint path performs no expiry
refusal and the signed URL validity runs unclamped. The cost of the reversal
is the old rule's whole value: no storage-side reaping exists, an expired
relic's bytes outlive its refusal until explicitly deleted, and the abuse
controls that remain are delete-by-ID, the download cap, and the kill switch.

### 4. Signed-URL validity

**15 minutes, with a minimum viable validity of 60 seconds.** The validity
limits when already-minted URLs can start new requests after the kill switch
engages. Whether a transfer continues after URL expiry remains unverified; a
cap-sized fetch needs at least 4.66 Mbit/s to finish within 900 seconds.

A mint that would clamp below 60 seconds is refused with `relic_expired`
rather than issuing a URL that dies mid-transfer (`service.md` section 3).
Clamping only exists on a relic with a publisher-set lifetime; one without
never clamps and never returns `relic_expired`.

### 5. Retention window

**30 days.** `service.md` 7.5 names the failure a shorter window causes: the
metric's publishing-IP filter silently stops firing on older relics. It also
bounds how long the tombstone and the mint log's `code` survive, which the
cap-exhaustion cost in 1.2 depends on. It was originally set longer than a
7-day TTL; with no TTL, a relic that never expires can outlive the window,
and the accepted consequence is that the relic row keeps serving after its
mint-log history has aged out.

### 6. Published SLA

**24 hours from arrival, not from triage.** Google publishes no suspension
timeline beyond "timely", so the number has to be same-day-safe across the
named human's timezone and their named backup.

The coverage limit `service.md` 4.1 states travels with the number wherever
it is published: this measures responsiveness on reports received, and it is
never coverage.

### 7. Mint dedup interval

**10 minutes.** It has to exceed the frame's 120-second post-publish window
or the two rules interact, and it has to be short enough that a recipient
returning to a relic later in the day counts as the distinct open it is.

## From the owner, on the usercontent frame's egress

### 1. No network reach for rendered content

**2026-08-18: reversed. The usercontent frame has no network reach,
enforced by the frame's response policy rather than disclosed as a
capability.** The earlier decision, recorded in `spec/viewer.md` 3.5 and 4
and in the frame's second honesty constraint, was parity: rendered content
kept the network reach HTML has always had, a component could fetch
whatever its author wrote, and the recipient was told their IP address,
user agent, and open time could be learned that way. The owner reversed
it: bundle those assets and never fetch them from a CDN, and nothing
outside Relic's own host is allowed.

**Narrowed later: the policy blocks the frame's HTTP requests, and no more.** The
frame's WebRTC egress is not closed by the policy: Chrome does not enforce CSP
`webrtc 'block'`, and the shim's containment is a backstop with measured open
routes (`spec/viewer.md` section 4). "No network reach" overclaimed that, so the
user-facing text now says the frame blocks its web requests.

The mechanism is a CSP on the frame's served response that permits no
remote source of any kind, an iframe carrying `allow-scripts` and nothing
else, and React bundled into the frame's inlined bundle. Inlining is the
only option for that last part, and the reason is structural: the frame is
sandboxed without `allow-same-origin`, so it runs in an opaque origin, and
in an opaque origin `'self'` matches nothing. The frame cannot fetch even
its own assets, so "bundled from our host" can only mean inlined into the
`sandbox.html` response Relic already serves. There is no fetchable middle
ground.

What was traded away, named: a published page that references a CDN
stylesheet, a CDN script, an external font, or a remote image renders
without it, and publishers must inline what their page needs. A component
that reads from an API at render time is no longer expressible. That is a
real reduction in what a relic can be, and it was chosen anyway.

The enforcement is measured, not argued. With the policy in place, `fetch`,
`<img>`, `sendBeacon`, `WebSocket`, and `EventSource` all produced zero
arrivals at a collector server. `sendBeacon` returned `true` while
delivering nothing, so its return value is not evidence. A form with
`target=_blank` submitted and never arrived, blocked by `form-action
'none'`. `window.open` was blocked in the probe, but no user gesture was
present, so the policy is not what stopped it; popups are removed by
dropping the `allow-popups` sandbox flag instead.
### 2. Reader-activated external links

**2026-09-24: permitted through the parent, not through the render frame.** A
reader may activate an absolute `http`, `https`, or `mailto` link in an
HTML or JSX relic. The frame prevents its own navigation, validates the scheme,
and posts the canonical destination to the parent. The parent validates it
again and opens a new top-level tab with `noopener` and `noreferrer`.

This does not restore rendered-content egress or arbitrary popups. Author code
cannot invoke the path because the frame accepts only a trusted click event,
and the iframe still carries exactly `sandbox="allow-scripts"`. Relative,
fragment-only, `javascript`, `data`, `blob`, and `file` destinations stay
inside the boundary and do not navigate.

## What is not decided here

These are launch obligations, not build decisions, and the build does not
claim them:

- The two registrable domains, and Search Console verification on both
  (`preconditions.md` section 2). The build runs against placeholder names.
- The pre-launch Safe Links fragment test (`service.md` section 6). Until it
  runs, the disclosure statement's wording stays correct under all three
  possible outcomes.
- The named abuse-response human and their backup
  (`preconditions.md` section 1).

## 2026-08-18: Pre-render statement demoted to a compact marker

The pre-render statement in the viewer (previously a banner above the content) was demoted to a compact marker in the header chrome. Its original justification was that rendered content could reach the network, allowing the author to learn the recipient's IP, user agent, and open time. Since that egress was removed by the strict CSP applied to the frame, the risk described by the banner is gone. A banner shouting about a removed risk trains recipients to ignore real ones. The page now carries a quiet marker in the header chrome stating "Runs author code, isolated" (linked to `/policy` for the full statement) rather than a block layout banner.

## 2026-09-12: Open Graph card metadata and per-relic plaintext title

`docs/spec/viewer.md` §6.2 originally ruled that Open Graph and Twitter Card metadata was identical for every relic, asserting that "a per-relic value would either be a fabrication or a leak," and `docs/spec/format.md` §3.2 treated server-side storage of a filename as a frame violation.

**The repo owner authorised an explicit reversal of that rule.** The blank preview card produced on link unfurls on unfamiliar domains presented the visual shape of a phishing link, creating recipient distrust before the relic could ever be opened. To solve this, a per-relic plaintext title is now permitted.

**What stays constant and what becomes per-relic.**

- `og:image`, `og:description`, `og:type`, and `og:site_name` remain constant across all relics. [Amended 2026-10-13: `og:image` is no longer constant across all relics; see the 2026-10-13 decision below for per-relic cover images.] `og:type` is `website`, `og:site_name` is `Relic`, and `og:description` is the constant text: "An encrypted file. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
- `og:title` and the viewer document `<title>` carry the publisher-declared plaintext title (defaulting to the source filename). When titled, `<title>` renders as `{title} · Relic` (using a U+00B7 middle dot, never a dash). When untitled, the fallback title is `A relic` for `og:title` and `twitter:title`, and `Relic` for `<title>`.
- `og:url` carries `{serviceOrigin}/{id}` when the path segment is a valid relic id, or the service origin root otherwise.
- Twitter Card tags mirror their Open Graph equivalents: `twitter:card` is `summary_large_image`, with `twitter:title`, `twitter:description`, and `twitter:image`.

**Image asset path and cache policy.**
The preview card image is served from `/assets/card.v1.png` (a 1200x630 PNG, located in `packages/relic-viewer/public/card.v1.png`). [Amended 2026-10-13: `card.v1.png` remains the fallback card image when a cover is declined or unavailable; see the 2026-10-13 decision below.] Cache policy is the single exception to the server's blanket `no-store`: `cache-control: public, max-age=31536000, immutable`, alongside `referrer-policy: no-referrer` and `x-content-type-options: nosniff`. Versioning lives in the filename so future asset designs can ship as `card.v2.png` without cache collisions. The image is never gzipped.

**Disclosure obligations and security invariants.**

- Storing the title in plaintext on the relic row is an acknowledged metadata leak. [Amended 2026-10-13: Storing per-relic cover image rasters is an additional acknowledged leak; see the 2026-10-13 decision below.] The published disclosure statement (`/policy` per `docs/spec/service.md` §5) must explicitly state that the publisher-declared title is stored server-side in the clear and served on link unfurls and the viewer document `<title>`.
- Declining the title is the publisher's choice, not the operator's: a publisher can pass an empty title or clear it on republish, reverting to the constant fallback metadata.
- Tombstoned, expired, unknown, or malformed relics stop serving the stored title immediately, serving the constant fallback metadata (`A relic`).
- Serving metadata on `/{id}` continues to mint nothing, increment no open counters, and consume no download cap.
- The `X-Robots-Tag: noindex` header and `robots.txt` disallow posture remain intact on `/{id}`: unfurlers parse Open Graph tags regardless, while compliant search indexers do not index.

## 2026-09-13: Open Graph card reveals coarse renderer class

The unfurl card introduced yesterday (PR #69) revealed a relic's title but said nothing about what kind of thing it was: the description remained one constant sentence for every relic. The owner's steer: "relics should still reveal WHAT they are in the OG. Just not the content."

**The coarse renderer class on the card.** The service already holds the coarse renderer class on the relic row (`markdown`, `code`, `html`, `jsx`, `image`, `media`, `archive`, `binary`), declared at publish time and previously used only for server-side telemetry. The card now reveals this class in its description and fallback title.

**What stays constant and what becomes per-class.**

- `og:image` remains the single constant raster at `/assets/card.v1.png` (with its constant dimension and alt tags). [Amended 2026-10-13: Replaced by per-relic cover rasters with `card.v1.png` retained as fallback; see the 2026-10-13 decision below.] `og:type` (`website`), `og:site_name` (`Relic`), and `twitter:card` (`summary_large_image`) remain constant. The one-raster budget on the service origin and the immutable cache policy (`public, max-age=31536000, immutable`) stay intact for the fallback card.
- `og:description` and `twitter:description` now reveal the coarse renderer class. [Amended below: copy selects via `CLASS_BEHAVIOUR`, not `isRenderable`; media plays in browser.] The copy combines a phrase naming the kind of thing, one space, and a tail split by `CLASS_BEHAVIOUR` from `@relic/format`:
  - `markdown`: "A Markdown document. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
  - `code`: "A source code file. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
  - `html`: "An HTML page. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
  - `jsx`: "A JSX component. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
  - `image`: "An image. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
  - `media`: "An audio or video file. It plays in your browser, and only someone holding the whole link, including the part after the #, can open it."
  - `archive`: "An archive. It downloads to your device, and only someone holding the whole link, including the part after the #, can open it."
  - `binary`: "A binary file. It downloads to your device, and only someone holding the whole link, including the part after the #, can open it."
- `og:title`, `twitter:title`, and the viewer `<title>` use the publisher-declared plaintext title when present. When untitled, the fallback title is now per class:
  - `markdown`: `A Markdown relic`
  - `code`: `A code relic`
  - `html`: `An HTML relic`
  - `jsx`: `A JSX relic`
  - `image`: `An image relic`
  - `media`: `A media relic`
  - `archive`: `An archive relic`
  - `binary`: `A binary relic`
- For an untitled relic, the document `<title>` renders as `{Class} relic · Relic` (using a U+00B7 middle dot, never a dash).
- When a relic is unknown, tombstoned, expired, or malformed, or if a store read fails, it serves the constant fallback metadata: `A relic` for `og:title` and `twitter:title`, `Relic` for `<title>`, and `An encrypted file. It opens in your browser, and only someone holding the whole link, including the part after the #, can read it.` for `og:description` and `twitter:description`.

**Declining a title does not hide the class.** The title is publisher-declared and declinable: a publisher can pass an empty title or clear it on republish. The class is derived from the decrypted bytes by the publishing client and is not declinable.

**Converting the format.md 3.6 boundary from an absence into a tested guard.**
- `docs/spec/format.md` §3.6 originally argued that the renderer class must never reach the viewing origin, keeping it out of reach to prevent fragment theft if the viewer ever routed on a publisher-asserted class.
- Emitting the class in `/{id}`'s head as card metadata puts the class on the viewing origin's document for the first time.
- The container still does not carry the class. What actually protects routing is `routeFor`'s inputs in `packages/relic-viewer/src/viewer.ts` (`filename`, `declaredMimetype`, `content`), which derive strictly from the envelope header inside the AEAD plus magic-byte sniffing of the decrypted content, resolving disagreements to the least-privileged tier. The class is not a parameter of `routeFor`, so routing on it would require a signature change rather than a silent edit.
- The absence of the class from the origin was a second, weaker belt, and this change spends it deliberately so recipients can see what kind of thing a link holds before opening it.
- The replacement guard is a test on the built viewer bundles ensuring they never read the card metadata from the DOM. A tested boundary is weaker than an architectural impossibility, and the project documents that trade honestly.

## 2026-09-13: Card copy correction: media plays in the browser, selected by CLASS_BEHAVIOUR

The unfurl card shipped this morning (PR #70) selected its closing tail using `isRenderable` from `@relic/format`. Because `media` is outside `RENDERABLE_CLASSES`, the card for video and audio relics told recipients:

> An audio or video file. It downloads to your device, and only someone holding the whole link, including the part after the #, can open it.

**The claim was false.** The viewer does not download media. `routeForClass` in `packages/relic-viewer/src/viewer.ts` routes `media` to the `media` route, and `renderMediaView` in `packages/relic-viewer/src/main.ts` mounts a real `<video controls playsinline>` or `<audio controls>` player on the page. The card gave recipients a false statement about what happens when opening the link.

**The cause.** `RENDERABLE_CLASSES` is telemetry vocabulary for the operator success metric, not a description of viewer capabilities. Its test calls it the wedge boundary (the success metric's second clause), which counts only document, markup, code, and still-image opens against the file.kiwi comparison floor. It was reached for because it was the nearest existing predicate, conflating metric classification with user interface behavior.

**The replacement behaviour table.** `@relic/format` now exports `ClassBehaviour` (`'renders' | 'plays' | 'downloads'`) and `CLASS_BEHAVIOUR: Record<RendererClass, ClassBehaviour>`, reflecting what the viewer actually delivers for each class:
- `renders`: `markdown`, `code`, `html`, `jsx`, `image`
- `plays`: `media`
- `downloads`: `archive`, `binary`

The unfurl card description now selects its tail using `CLASS_BEHAVIOUR`, producing three distinct tails:
- `renders`: "It opens in your browser, and only someone holding the whole link, including the part after the #, can read it."
- `plays`: "It plays in your browser, and only someone holding the whole link, including the part after the #, can open it."
- `downloads`: "It downloads to your device, and only someone holding the whole link, including the part after the #, can open it."

A media relic's card now correctly reads: "An audio or video file. It plays in your browser, and only someone holding the whole link, including the part after the #, can open it."

**The guard against recurrence.** `routeForClass` and `CLASS_BEHAVIOUR` must agree across all eight classes. A viewer test in `packages/relic-viewer/test/viewer.test.ts` asserts:
- `downloads` if and only if the route is `download`
- `plays` if and only if the route is `media`
- `renders` if and only if the route is one of `markdown`, `code`, `image`, `sandboxed-html`, `sandboxed-jsx`

The test is driven from `RENDERER_CLASSES`, ensuring that adding a ninth class to the taxonomy will fail the test immediately unless both viewer routing and card behavior explicitly account for it.

## 2026-09-16: The isolation marker states its route, not the riskiest route

The 2026-08-18 entry above records the pre-render statement being demoted to a compact marker reading "Runs author code, isolated". That string was one constant applied to every relic, so the marker was printed unchanged on relics where no author code runs at all. On a published five-second mp4 the header told its recipient the video runs the author's code, which the browser's media decoder does not do, and which `sandbox.html` is never reached to do.

This is the same defect the 2026-09-13 entry above corrected on the unfurl card, one surface later: a single sentence written for the riskiest class, shown for all of them. The card was fixed by selecting on `CLASS_BEHAVIOUR`. The marker is fixed by selecting on the **route**, which is the stricter key of the two, because the route is what actually executes. `format.md` §3.6 lets a declared class and a sniffed class disagree, and the viewer resolves that to the least privileged of the two before the bar is built, so the marker now states the resolved decision rather than the envelope's claim.

| route | marker |
|---|---|
| `sandboxed-html`, `sandboxed-jsx` | Runs author code, isolated |
| `markdown`, `code` | Rendered as text, no author code |
| `image` | Shown as an image, no author code |
| `media` | Plays in your browser, no author code |
| `pdf` | Rendered as a document, no author code |
| `download` | Downloads to your device, no author code |

Each line names the mechanism first and then what the reader is owed about author code, so the sentences stay parallel and the one route that does run code reads as the exception. The single string remains the label, the accessible name, and the stem of the tooltip, which is what the 2026-08-18 entry's WCAG 2.5.3 requirement asks for; only its selection changed.

**The guard against recurrence.** A test in `packages/relic-viewer/test/browser.test.ts` walks every route: the two sandboxed routes must read exactly "Runs author code, isolated", and every other route must not contain "Runs author code" and must contain "no author code". It then builds the real bar for a `media` relic and asserts the rendered marker text and its accessible name. Restoring the single constant fails it.
## 2026-09-16: Historical comments without a version belong to version 1, never the current version

**The reported defect.** When per-version comments were introduced, comments written before the server stamped version numbers carried no stored version (`null` or `undefined`). The viewer filter previously showed these unversioned rows whenever viewing the current version (`(entry.version === null || entry.version === undefined) && isCurrentVersion`). Because existing relics predating versioning only have unversioned comments, their current/latest versions displayed their entire historical comment thread, directly violating the requirement that the latest version must remain clean and comments must live with their respective versions.

**The rule.**
1. A comment stamped with an explicit version shows only when viewing that exact version.
2. A relic with no history (`currentVersion <= 1`) shows all comments regardless of stored version, ensuring single-version relics never lose rows.
3. On a relic with version history (`currentVersion > 1`), a comment carrying no version shows only on the oldest version (version 1), never on the current version or intermediate versions.
4. The unversioned comment badge displays "Version unknown" as its visible text, with "Predates versioning" preserved in the `title` attribute. It states the honest truth about placement rather than merely noting the comment's age, while retaining the `.comment-badge-unversioned` class.
5. The taskbar comment count is derived directly from the filtered entries list and strictly equals the number of comment rows rendered in the thread in every view.
6. Newly submitted comments continue to post stamped with the version currently being viewed.

**Why version 1 rather than hiding them.** An unversioned comment's true version is unknowable, so it cannot be claimed for any later version. Quietly dropping or hiding historical comments would erase real reader discussion and make threads appear shorter than they are. Version 1 is the origin of the relic and the honest home where unversioned historical comments remain discoverable and readable without polluting newer revisions.

**The guard against recurrence.** Guarded by tests in `packages/relic-viewer/test/version-diff-ui.test.ts` under `comment version scoping`. Specifically, `viewing v3 on a multi-version relic shows v3 comments but not v1 or unversioned comments` asserts that viewing version 3 of a 3-version relic excludes unversioned comments. Restoring the `isCurrentVersion` clause causes this test to fail on line 1145.

## 2026-09-20: Comments gain a write surface beyond delete, and one piece of comment state deliberately is not encrypted

Two reversals in one station.

**Comments gained a write surface beyond delete.** Until now a comment could be created and deleted by its author, and nothing else: the delete endpoint was the whole write surface after posting. A comment that could only be answered with another comment left a publisher's fix arriving as a fresh thread row nobody could attach to the complaint, and settling remarks on your own relic had no surface at all. `service.md` 1.9 and section 8 now own `PATCH /api/relics/{id}/comments/{comment_id}`, whose body carries optional `ciphertext` and optional `resolved`. The two fields have different owners, and the surface is authorized per field rather than per caller: the ciphertext edit is authorized exactly like delete, the comment's author, because replacing a body is a destructive act on somebody else's words; the resolution is authorized for the comment's author or the relic's publish token, because a publisher settling feedback on their own relic is the point the state exists for. A request carrying neither field refuses with `400 nothing_to_change` rather than performing a silent no-op. The response and the read rows state `edited_at`, `resolved_at`, and `resolved_by`, each an ISO string or `null`. This is recorded as a wire contract; no browser behaviour is claimed anywhere in this entry.

**One piece of comment state is deliberately not encrypted.** The rows hold editorial state as plaintext fields. A resolution decides whether a republish is blocked, and that is an answer the service gives before any key exists on its side, so there is nothing on its side to seal it with: an encrypted column the operator could not perform would either break the gate or gate on plaintext pretending to be sealed. The operator learns that a comment was settled and by which address, and still cannot read a word of it. The edit stamp is disclosed on the same basis but costs less, because the service holds one ciphertext per comment and an edit overwrites it: there is no edit history, and the honest disclosure is that an edit happened and when, never the text. Frame-bridge geometry rode along in the same station and is restated in `viewer.md` 6.6 rather than here.

**The guard against recurrence.** `packages/relic-viewer/test/comment-write-contract.test.ts` carries the contract's tests; the mutation discipline and the integration gate belong to the integration owner, not this entry.

## 2026-09-20: A comparison aligns on what did not change, and an identical version is refused

Four picks, all in the same session, all about a reader holding two versions
in their head.

**Side by side is the default for every rendered comparison, and the swipe is
one click away.** Swipe was the default and it is the wrong one: a wipe shows
the pixels moving but never both readings at once, so a reader comparing prose
has to remember the left to judge the right. Side by side shows both. The swipe
still earns its place where the change is positional rather than textual, which
is why it stays a click away rather than being removed, and its slider is
hidden in every other layout because a control that does nothing where it sits
is worse than an absent one. **The choice is remembered across a version
switch**, in `localStorage`, because a reader who picked a layout and then
moved between versions was silently handed the default back, and the default is
the one they had just rejected.

**The scroll sync anchors on unchanged content, not on page fraction.** Two
versions of one document have different heights, so aligning by fraction puts
the same paragraph at two different places, and the error grows with the size
of the edit: on the framed fixture, a version with two inserted paragraphs
lands 117 pixels out on a document a reader is trying to read line against
line. The diff already pairs changed nodes; it now also pairs identical ones,
mints an id for each pair in its own namespace, and the follower scrolls the
paired node rather than a proportion. Both namespaces cross the frame boundary:
the first cut only accepted the changed-pair namespace on the wire, which
silently dropped most messages and left the follower still while the leader
scrolled, and `packages/relic-viewer/test/scroll-sync.test.ts` now holds a case
that fails when either namespace is refused.

**A comparison carries a change navigator, and every change is addressable.**
Prev, next and a position that says which of how many, plus a list of changes
in the sidebar whose rows jump. Each stop scrolls the pane that actually holds
the change rather than always the newer one, because an addition exists in one
version and a removal in the other, and asking the pane without it produces a
jump to nothing. Before the diff has run the navigator says it is comparing;
it never says "No changes", which is an answer it does not have yet and which
reads as a finished comparison of two identical versions.

**A republish whose content is identical to the live version is refused,
locally, before any request.** A version is a thing recipients are told to look
at again, and one that changes nothing cannot be told from a real one until it
has been read, so it spends their attention and returns nothing. The client
keeps `content_sha256` in publish state: SHA-256 over the bytes, the envelope
filename, and the plaintext title together, so a retitle is a real version and
a re-upload of the same file is not. The service cannot answer this question
and is never asked, because it holds ciphertext and a fresh salt per object
(`format.md` 3.10) makes two encryptions of one file differ byte for byte.
It sits above the comment gate, which is the first thing in that path to touch
the network: an unchanged file is also the likeliest reason comments are still
open, so naming the duplicate first names the cause.

Two costs, accepted. **Legacy state cannot take part**, and there is no repair
for it anywhere: the digest is of plaintext, and the service would not hand a
client the plaintext to hash even if asked. Such an entry republishes once on
that ground and records a digest as it lands, so the gate is self-healing per
relic rather than retroactive. **And the gate is client-side discipline, not a
boundary**, exactly like the comment gate: the machine holding the publish
token can call the HTTP API directly, and the service cannot enforce what it
cannot read.

**The guard against recurrence.** `describe('duplicate versions')` in
`packages/relic-mcp/test/e2e.test.ts` holds five cases: an identical file is
refused with zero fetch calls, a changed byte moves the recorded digest, a
retitle is allowed and then refused on repeat, an entry with no digest
republishes once and records one, and a malformed digest refuses loudly instead
of comparing against a value nothing can equal. Removing the gate fails four of
them; trusting a malformed digest fails the fifth.

## 2026-10-06: Homepage relics list and script execution on /

> **Superseded on 2026-11-05.** The list and its script left `/`; see the 2026-11-05 entry at the end of this file. What follows is kept as the record of what was authorised and why it was later withdrawn.

`docs/spec/viewer.md` §6.7 and `docs/frame.md` originally ruled that the landing page `/` was strictly script-free under `default-src 'none'`, and that Relic offered no dashboard or relics list because there was no logged-in surface to host one.

**Jason Waldrip authorised an explicit reversal of that rule.** The homepage now displays the relics this browser has opened, giving returning readers immediate access to their files without navigating away or signing in.

**What changed on `GET /`:**
- The server template emits an empty, hidden container immediately after `<p class="lede">`: `<section id="home-relics" class="home-relics" aria-labelledby="home-relics-title" hidden></section>`.
- The server template emits `<script type="module" src="/assets/home.js"></script>` immediately after `</main>`.
- The CSP for `/` is: `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'`.
- The client bundle `/assets/home.js` reads this browser's localStorage vault. When keys exist, it unhides `#home-relics` and populates:
  - `<h2 id="home-relics-title">Your relics</h2>`
  - `<p class="home-relics-note">Relics this browser has opened. The list is read here and sent nowhere.</p>`
  - `<ul class="home-relic-list">` with rows sorted by `lastOpenedAt` descending (and relics without timestamps following in vault order). Each row contains `<span class="home-relic-kind">{previewLabel}</span>` and `<a class="home-relic-link" href="/{encodeURIComponent(relicId)}#{fragment}">{title}</a>`.
  - `<p class="home-relics-more"><a href="/dashboard">Back up keys, forget a relic, or find relics you commented on</a></p>`.
- All DOM nodes are built via `createElement` and `textContent`; `innerHTML` is forbidden because relic titles are untrusted.

**What stays true:**
- The client bundle `/assets/home.js` makes no request to assemble the list: no session check, no `/api/auth/relics`, and automated tests pin that absence.
- The CSP on `/` omits `connect-src`, falling back to `default-src 'none'`, which refuses request APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`) as a backstop.
- `/install` stays completely static and script-free, served under the original script-denying CSP (`default-src 'none'`). Both routes share one template function so install instructions cannot drift.
- When JavaScript is disabled, or when this browser holds no keys in its vault, `/` renders identically to the previous static landing page.
- Relics only commented on, email sign-in, key export/import backup, and Forget operations remain on `/dashboard`, which `/` links to.

**The disclosed cost and risk:**
Running script on `/` puts first-party code onto the origin where local storage holds decryption keys. The original objection in §6.7 remains true: a static page with nothing to execute is the easiest to keep honest. What keeps the list in the browser is the script we serve, which is the same trust a reader already extends to the viewer that holds the key. The CSP's missing `connect-src` refuses request APIs, but CSP does not govern top-level navigation, and `img-src 'self'` still permits a same-origin image request whose URL could carry data to our own server. The script makes no requests, and tests pin that behaviour; the rest is operator intent in the code we author.

## 2026-10-13: WebRTC STUN egress containment in the sandboxed frame

`packages/relic-server/src/app.ts` served `sandbox.html` with CSP `webrtc 'block'`, and documentation asserted closed egress for HTML and JSX relics.

**The finding:**
Empirical measurement against Chrome 155 with a loopback UDP collector proved that Chrome does not recognize or enforce `webrtc 'block'`. Authored HTML or JSX in a relic could instantiate `RTCPeerConnection`, configure an attacker-controlled STUN server, and transmit UDP Binding Requests, leaking the reader's IP address.

**Evaluated options:**
1. **CSP directives (`frame-src 'none'`, `child-src 'none'`):** Measured in Chrome 155. Chrome permits `about:blank`, `about:srcdoc`, and script-created frames even under `frame-src 'none'`. CSP alone does not block nested browsing contexts.
2. **Permissions-Policy:** Chrome 155 exposes no feature policy or permissions policy token for WebRTC or ICE gathering.
3. **Regex HTML sanitizing:** The previous WIP used regex to strip frame tags. Regex sanitizing is brittle and bypassable, but more importantly, it does not stop author JavaScript from calling `document.createElement('iframe')`.
4. **Synchronous prototype and constructor containment in the frame:** Neutralizing `RTCPeerConnection`, `webkitRTCPeerConnection`, and related transport constructors on `window`, `Window.prototype`, and `globalThis`, overriding `contentWindow` and `contentDocument` getters on frame prototypes to return null, and intercepting element creation (`createElement`, `createElementNS`) and insertion (`appendChild`, `insertBefore`, `replaceChild`, `append`, `prepend`, `replaceChildren`, `insertAdjacentElement`) to deny frame elements (`iframe`, `frame`, `object`, `embed`, `portal`). For markup in HTML relics, `DOMParser` parses and strips any frame tags before `document.write`.

**The decision:**
Active frame containment is adopted:
- `RTCPeerConnection`, `webkitRTCPeerConnection`, and transport constructors (`RTCIceGatherer`, `RTCIceTransport`, `RTCDtlsTransport`, `RTCSctpTransport`, `RTCSessionDescription`, `RTCIceCandidate`, `RTCDataChannel`, `RTCRtpSender`, `RTCRtpReceiver`, `RTCPeerConnectionIceEvent`) are deleted and locked to `undefined` across the entire prototype chain of `window`, `Window.prototype`, and `globalThis`. Their interface prototype methods (`createOffer`, `setLocalDescription`, `createDataChannel`, `addIceCandidate`) are neutralized defensively.
- `Worker` and `SharedWorker` constructors are locked to `undefined` in the frame realm (backed by CSP `worker-src 'none'`).
- `HTMLIFrameElement`, `HTMLFrameElement`, and `HTMLObjectElement` prototypes have `contentWindow` and `contentDocument` getters returning null. `HTMLEmbedElement.prototype.getSVGDocument` returns null.
- Programmatic creation (`createElement`, `createElementNS`) and DOM insertion (`appendChild`, `insertBefore`, `replaceChild`, `append`, `prepend`, `replaceChildren`, `insertAdjacentElement`, `adoptNode`, `importNode`) of nested frame elements (`iframe`, `frame`, `object`, `embed`, `portal`) throw a `SecurityError` `DOMException`.
- `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `Range.prototype.createContextualFragment`, and post-load `document.write` / `document.writeln` strip frame markup elements.
- Incoming author HTML in `sandbox.ts` strips frame markup elements before the initial `document.write`.

**The real security posture and accepted costs:**
Containment is a tested runtime deny-list inside the frame's JavaScript realm, not an architectural impossibility. CSP and the opaque sandbox remain defense in depth. Future browser platform APIs, unpatched global properties, or novel parser entry points could reopen egress channels before we patch them. The containment trades capability for confinement: nested frames and web workers in HTML and JSX relics are denied. Egress is guarded by measurement rather than guaranteed by browser boundary.

**The guard against recurrence:**
`packages/relic-viewer/test/frame-webrtc-egress.test.ts` runs headless Chrome against a real UDP collector across 14 vectors: direct, alias, saved reference, global prototype chain walking, nested script iframe, markup srcdoc iframe, createElement, createElementNS, createHTMLDocument adopt/append, innerHTML, post-load document.write, window.open, workers, and JSX relics. It asserts that the probe executed and that zero UDP packets arrive.

## 2026-10-13: Per-relic cover images on the unfurl card

The rule that `og:image` is one constant raster across all relics and that the
operator learns only title, class, and coarse metadata was reversed by Jason
Waldrip on 2026-10-13.

**What changed.**
The publisher's MCP client (`relic-mcp`) now renders a 1200x630 cover image
of the document's first screen in local headless Chrome at publish and
republish time, and uploads it via `POST /api/relics/{id}/cover`. For relics
with an active cover image, the unfurl card serves `og:image` from
`/{id}/cover/{sha256}.{png|jpg}`, displaying a full-bleed picture of the
opening of the content as a recipient sees it.

**What stays unchanged.**

- The encryption key remains in the URL fragment and never reaches the server.
- The file's ciphertext continues to upload directly from the client to Google
  Cloud Storage under signed upload grants, never transiting the application
  server.
- Client-side decryption and execution within the isolated viewer sandbox
  remain intact.
- When a relic has no cover, when `cover: false` was passed, or when the relic
  is expired, tombstoned, unknown, or a store read throws, `og:image` falls back
  to `{serviceOrigin}/assets/card.v1.png` with the constant fallback metadata
  tags and immutable caching (`max-age=31536000, immutable`).

**What it buys.**
High-fidelity, legible link previews on chat and social platforms (Slack,
Discord, iMessage, Twitter, etc.) displaying an authentic, full-bleed 1200x630
rendering of the top of the content as the recipient sees it, replacing the
generic blank-accession-card preview. Body text reaches about 14 px at a
500 px unfurl width, making text legible before clicking.

**What it costs.**
The cover is plaintext pixels of the first screen, stored server-side and
served to anyone holding the link without its fragment, including unfurl
services and their caches. This is an acknowledged plaintext leak of visual
content. `cover: false` declines; republishing with `cover: false` clears;
takedown deletes it.

**The renderer choice and why server-served render pages were rejected.**
Cover rendering happens entirely on the publisher's machine (`relic-mcp`)
using a local headless browser (system Chrome, Chromium, or Edge). Option (c)
from the architecture evaluation was chosen: `relic-viewer` builds a dedicated
cover renderer (`buildCover` in `packages/relic-viewer/build.ts`) that outputs
to `packages/relic-mcp/dist/cover/`. It is never written into
`packages/relic-viewer/dist/`, which ensures the public service origin can
never serve the cover rendering page. Plaintext reaches Chrome via CDP Fetch
interception on `https://cover.relic.invalid`, so no content leaves the machine
during rendering.

Server-served render pages were rejected because `docs/frame.md` locked
constraint 1 specifies that untrusted content must render on a separate
usercontent origin, and serving plaintext render pages from the service origin
or placing the server in the data path would violate zero-knowledge
architecture. The server cannot render content without receiving plaintext
bytes, which would destroy the core zero-knowledge property.

**The Chrome egress flags with the planner's measurements.**
Chrome is launched with strict network containment flags:
`--host-resolver-rules=MAP * ~NOTFOUND`,
`--proxy-server=http://proxy.relic.invalid:1`,
`--proxy-bypass-list=<-loopback>`,
`--webrtc-ip-handling-policy=disable_non_proxied_udp`, and `--disable-quic`.

Measurements by the planner confirmed that CDP request interception does not
observe network traffic originating from an isolated sandboxed iframe
(`<iframe sandbox="allow-scripts">`). Therefore, containment cannot rely on
CDP interception alone and requires browser-level network denial flags.
Omitting `--webrtc-ip-handling-policy` allowed UDP packets to escape even when
an invalid proxy was configured (measured). These flags ensure all TCP, UDP,
and DNS egress is blocked.

**Validation.**
Cover rasters are validated by `validateCoverRaster` in `@relic/format/cover`,
run by the client prior to upload and enforced by the server on
`POST /api/relics/{id}/cover`. Rasters must be valid PNG or JPEG images under
524,288 bytes (512 KB), with dimensions exactly 1200x630. For PNG: valid 8-byte
signature, 13-byte IHDR (8-bit RGB or RGBA, non-interlaced), contiguous IDAT
chunks, empty IEND, and zero trailing bytes after IEND (rejecting polyglots and
appended payloads). Ancillary chunks (tEXt, iTXt, zTXt) are stripped. For JPEG:
valid SOI, JFIF APP0, single SOF0/SOF2 baseline or progressive marker, and zero
trailing bytes after EOI. Non-standard application markers and comments
(APP1-APP15, COM) are stripped.

**Serving and cache policy.**
Cover images are served at `GET|HEAD /{id}/cover/{sha256}.{png|jpg}`,
content-addressed by the SHA-256 of the validated raster bytes. Response
headers:

- `content-type: <cover.type>`
- `content-length: <n>`
- `cache-control: public, max-age=86400`
- `x-content-type-options: nosniff`
- `referrer-policy: no-referrer`
- `x-robots-tag: noindex`

Caching uses a 1-day max-age (`max-age=86400`) instead of immutable, so that
takedown tails in honoring caches are bounded to 24 hours. Because the URL is
content-addressed, a new version uploaded on republish produces a distinct URL
and refreshes unfurl caches immediately. The route mints no download URLs,
touches no counters, and does not consume the relic download cap.

**Fallback.**
When a relic has no cover, when `cover: false` was selected, or when the relic
is expired, tombstoned, unknown, or a store read throws, `og:image` and
`twitter:image` point to `{serviceOrigin}/assets/card.v1.png` with the constant
fallback metadata tags and immutable caching (`max-age=31536000, immutable`).

**Release order.**

1. Server deployment (`deploy.yml`): deploys the upload route, cover route, and
   updated `/policy` disclosure statement to production. No released client
   uploads covers yet, so disclosure strictly precedes capability.
2. Post-deploy verification: test the upload and serving endpoints against
   `https://relik.link` using the local client built from source.
3. Client release (`publish-mcp.yml`): release the updated `relic-mcp` package
   to npm with a version bump, shipping tool schemas, descriptions,
   INSTRUCTIONS item 8, SKILL.md, and `dist/cover/`.
4. Post-release verification: verify end-to-end publish using
   `npx relic-mcp@<version>`.
5. Live unfurl check: Jason pastes a live link into Slack or iMessage to
   confirm real unfurl behavior in production.

**The guards that replace the lost guarantee.**
The lost guarantee was that the service origin serves exactly one constant
raster. The replacement guarantee is: The service serves exactly two kinds of
raster: `/assets/card.v1.png`, and a cover that a live row references for its
current version and that passed `validateCoverRaster`. A declined cover leaves
nothing in the row, the store, or any URL.

Guards:

- G1 (server state table): `app.test.ts` tests that missing cover, declined
  cover, stale version, tombstone, expiry, unknown ID, store failure, hash
  mismatch, or extension mismatch causes shell `og:image` to fall back to
  `card.v1.png` and cover route to return 404.
- G2 (raster validator): `cover.test.ts` rejects PNG+ZIP polyglots, tEXt chunks,
  bad dimensions, interlacing, 16-bit, bad CRC, oversized IDAT, JPEG COM/APP1
  markers, and trailing data.
- G3 (declined leaves nothing): Republish with `cover: false` clears
  `row.cover`, deletes stored cover objects in GCS (`m/cover/{id}/*`), and old
  cover URLs return 404. Client makes zero render calls and zero cover requests.
- G4 (renderer containment): Chrome launch arguments are pinned by exact-list
  tests, and egress tests assert zero packets escape.
- G5 (service separation): `relic-viewer/dist/` contains none of the cover
  files, ensuring the public web service never serves the cover renderer page.

## 2026-10-13: Timeline comments stay in fullscreen, and markers open the comment card

Jason Waldrip reported that comments on a video timeline were hard to make
and asked for a popover rather than the comment sidebar. Two earlier rules
are reversed by that decision.

**Fullscreen is kept while a comment is written.** The player used to leave
stage fullscreen before any aim that focused the composer, because the
composer lived in the sidebar, outside the fullscreen element, and could not
be seen from inside it. Every timeline gesture now opens the shared popover
composer over the scrubber, and in stage fullscreen the popover layer mounts
the panel inside the fullscreen `.media-stage` and translates its anchor
there. Nothing in the player leaves fullscreen any more. The page leaves it
in two cases only, both of which have to show the sidebar: a reader with no
verified address, whose identity flow lives there, and a press on "Open in
thread". The controls stay awake while a panel is open on the stage. iOS
native fullscreen shows the platform player and none of this chrome, so
nothing changes there. The test that pinned the old behaviour in
`media-player.test.ts` was repinned to the reverse, with a comment saying so.

**The marker tooltip is replaced by the comment card.** Hovering a timeline
marker showed a bespoke `.timeline-marker-tooltip` and, after the hover
delay, the comment card on top of it: two forms of one idea, overlapping.
A marker press also stopped propagation and scrolled the sidebar. Markers
now open the same card every other kind of mark opens, on hover, press and
keyboard focus, and the press still seeks and pauses. A cluster opens a card
listing its members, each of which opens its own card, so every comment in it
is one press away and keeps its own reply, edit and resolve.

**Found and fixed on the way.** A focus moving inside an open card rebuilt the
card, because the card carries its comment's id, so the field a Reply put up
was thrown away the moment it took focus. Measured in a real browser before
the change (`field: false` after pressing Reply on a marker card) and fixed
for every card. A hover that began before a composer opened could also replace
it when its delay ran out; the delay now checks again before it opens
anything, and a card never replaces a panel holding unposted text.

Every time comment's sidebar row also said "This comment points at part of
the document that this page cannot show" while its marker sat on the
scrubber. Observed on origin/main for a verified reader on a fresh page: five
rows of five carried the note with three markers painted, and still did a
second later. The first paint runs before the media knows its duration, so
every time mark is counted unplaceable; the time adapter paints the marks
itself once the metadata lands and dispatches `relic-repaint`, which nothing
heard, so the rows were never drawn again. The thread now repaints and
redraws its rows on `relic-repaint`, and the same page shows none of the
notes.

Timeline markers were patina on a patina played bar and a faint tint on the
unplayed rail, so a span over anything already played disappeared. Every
marker kind is now drawn in `--ink` inside a 1px `--surface` ring. Measured
in the browser: the fill against the unplayed rail is 12.73:1 on the page
and 11.13:1 in the fullscreen stage, and the ring against the played bar is
6.06:1 and 6.89:1. The fill alone against the played bar is 2.82:1 and
2.06:1, which is why the ring is there.

## 2026-10-14: Change notices on republish, and addresses a publisher shares with

Authorised by Jason Waldrip on 2026-10-14.

**The reversal.** Relic originally sent no outbound notifications beyond optional comment alerts to a verified owner, and held no third-party email addresses. That non-goal is reversed: when a relic is republished, the service sends change notices announcing the new version to everyone who commented on the relic and every address registered via deliberate sharing, unless `notify: false` was set on republish or the recipient opted out. Sharing is supported on two surfaces: the MCP `relic_share` tool (publisher authority, publish token) and a Share action in the web viewer for any reader holding the link and key (reader authority, key-derived proof and verified sign-in).

**Why the notify list is derived, not stored as a group.** There is no "team" or "subscriber group" entity. A relic's notify list is derived at send time: commenters are pulled from `listComments(relicId)`, shared addresses from `listShares(relicId)`, subtracting the normalized publisher owner address (`ownerEmail`) and addresses whose SHA-256 hash is in `listOptOuts(relicId)`. Storing a subscriber group would create group management, permissions, and team state, violating the non-goal against team features. A notify list grants no access and carries no permissions.

**The trigger and the claim.** Change notices fire on the first observation of the new version's object in storage: either upon upload completion (`POST /api/relics/{id}/complete`) or during lazy discovery at the first mint (`POST /api/relics/{id}/mint`). A compare-and-swap on `noticePending` in the store (`claimVersionNotice`) guarantees notices are announced at most once per version. Notices never fire for version 1 (initial publish), never when republish carried `notify: false`, and never for expired, tombstoned, or download-cap-exhausted relics. A crash during sending drops remaining notices rather than risking duplicate sends to recipients.

**The rate limits and their reasons:**
- `shareMaxPerCall: 20`: 20 addresses per share call represents the recipient set of a single conversation or working group.
- `shareMaxPerRelic: 50`: 50 total shares per relic sits comfortably above the 40-person list that the download cap and egress budget were priced for in `service.md` §2.3.
- `shareRateLimit: {limit: 30, windowSeconds: 3600}`: 30 shares per IP per hour bounds share requests.
- `unsubscribeRateLimit: {limit: 60, windowSeconds: 3600}`: 60 unsubscribes per IP per hour accommodates provider one-click prefetch and automated header checks without blocking human clicks.
- `readerShareRateLimit: {limit: 10, windowSeconds: 3600}`: 10 reader shares per session per hour bounds sharing from the web viewer to prevent automated spam loops.
- `changeNoticeRateLimit: {limit: 300, windowSeconds: 3600}`: Resend is paid (upgraded by Jason before server deployment). This global fuse permits batch delivery while bounding spend against runaway notice storms.
- `notificationRateLimit: {limit: 5, windowSeconds: 86400}`: Reused across comment alerts, reply notifications, and change notices per (relic, address) pair.
- `searchMintRateLimit: {limit: 3000, windowSeconds: 3600}` with `searchMaxObjectBytes` 5 MiB: authorised by Jason Waldrip on 2026-12-22 ("we should probably not block when people search"). Dashboard search read every relik on the opening budget and on each relik's lifetime download cap, so searching locked readers out for an hour and, repeated, retired reliks for good. Search mints are now separate and consume no cap. Accepted risk: anyone holding a link can ask for this budget, so a relik under 5 MiB can be fetched without spending its cap, limited to 3000 mints per IP per hour. That bounds URLs issued, not bytes moved: a signed URL can be fetched repeatedly until it expires, and each of the four instances counts its own window, both as true of opening mints already (240 per hour of reliks up to 500 MiB).
- `mintRateLimit` exemption: authorised by Jason Waldrip on 2026-12-22. Dashboard search reads the contents of every relik the browser holds a key for, one mint each; past 240 reliks one search spends the per-IP window, and the operator was locked out of his own service. A live session for an address in `RELIC_MINT_LIMIT_EXEMPT_EMAILS` passes a spent mint window, opening or search; the per-relic download cap still applies, and no limit outside minting is exempted. An IP allowlist was rejected: a home address changes, and the repository is public.

**The stop link and rejected alternatives.** Every change notice carries an unauthenticated stop link (`/api/relics/{id}/unsubscribe?addr={64 hex}&token={base64url}`) with an HMAC-SHA256 token signed by `store.unsubscribeKey()`. Following the link allows the recipient to opt out of future change emails for this relic. Two alternatives were rejected:
1. *Sign-in to unsubscribe:* Requiring a recipient who never signed up to complete a magic-link sign-in just to stop emails is hostile and forces further interaction with the service.
2. *Global unsubscribe:* A global opt-out across all relics would mean opting out of one relic cancels notices from unrelated publishers across independent documents, which requires either an account preference system or uncoordinated cross-relic suppression.
Stopping mail works even when the egress kill switch is engaged (`503 service_paused`). The unsubscribe key is generated once and stored permanently in the key vault, and must never be deleted.

**RFC 8058 one-click unsubscribe.** Outbound change notice emails include `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers, enabling mail user agents to offer native unsubscribe buttons without visiting the web page.

**The share email is composed on the sharer's machine.** Relic never sends the share email itself. The share email is composed on the publisher's machine (via client tools) or in the web viewer, and sent from the sharer's own email client (`shareMailtoUrl`). This ensures the full relic URL with the decryption key fragment never touches the server. The server only learns the recipient addresses so it can notify them on future republishes.

**Web share authority and key proof.** Authorised by Jason Waldrip on 2026-10-14. A reader holding the link and key can share from the viewer. The reader share endpoint `POST /api/relics/{id}/share` requires two gates:
1. *Key-derived proof:* HKDF-SHA256, zero-length salt, info `relic/share-proof/v1`, 32 bytes (`deriveShareProof`). The publisher registers `share_verifier = sha256Hex(proof)` (64 lowercase hex chars) on publish or republish. The reader presents `share_proof` (base64url unpadded). The server verifies `timingSafeEqual(sha256Hex(proof), row.shareVerifier)`. If the relic predates sharing, it refuses with `409 share_unavailable`. If the proof is invalid, it refuses with `403 invalid_share_proof`.
2. *Verified sign-in:* The reader must present an active `relic_session` cookie (reusing the session from comments). Missing session refuses with `401 sign_in_required`.
The sharer's address is not stored on the `ShareRow` (only `sharedBy: 'publisher' | 'reader'`). Attribution is not kept beyond the in-memory rate limiter. The change notice reason reflects the source: "the person who published this relic shared it with you" for publisher shares, or "someone with this relic's link shared it with you" for reader shares.


**Atomic share capacity reservation.** The 50-per-relic cap is enforced atomically via compare-and-swap on the relic row (`sharesCount`), counting only actual new inserts against `shareMaxPerRelic`. Concurrent share requests cannot exceed 50 total shares. Unneeded reservations (from duplicate inserts or failed writes) are released.

**Immediate opt-out re-check.** Fan-out re-checks the recipient's opt-out state immediately before each individual send via a single-key store read (`isOptedOut`). Once a stop POST answers 200, no later send to that address on that relic can begin.

**Idempotent delete sweep resumption.** Operator deletion of an already-tombstoned relic idempotently resumes every sweep (ciphertext, covers, comments, author index, shares, opt-outs) to completion and returns the counts of removed items. Late share or opt-out writes racing deletion are re-checked against the tombstone and purged so they cannot survive deletion.

**Failure log privacy.** Notice and comment-notification failure logs never record recipient email addresses in the clear. An address hash or opaque identifier is logged instead, and mail provider error text is sanitized to redact recipient addresses.
**Residuals:**
- The transactional mail quota is shared between sign-in magic links and change notices.
- Unsubscribe stops emails per relic only, not globally across the service.
- There is no "unshare" operation: once an address is registered for a relic, only an opt-out from the recipient or relic deletion stops notices.
- Comment reply notifications have no stop link because comments are individual conversations between verified participants.
- Rate limits are in-memory and per Cloud Run instance (up to 4 instances), so limits apply per instance.
- A server crash during delivery drops remaining notices rather than re-sending, avoiding duplicate emails.

## 2026-10-15: Comment notifications to all participants, shared rate limits, and a unified stop link

Authorised by Jason Waldrip on 2026-10-15.

**The expansion.** When a new comment is posted on a relic, Relic emails everyone involved in it. This builds on the list change notices use: every verified commenter (`listComments`), every shared address (`listShares`), and the relic's registered owner address (`row.ownerEmail`), minus the comment's author (case-insensitive), minus anyone with a stop record for that relic (`isOptedOut`). A publisher comment (author `'publisher'`, posted using the publish token) emails everyone except the owner address.

**Attribution and privacy in comment notices.** The email names the commenter (their verified email address, or "The publisher" for comments posted with the publish token). Because the server holds only ciphertext and never holds the decryption key, the email cannot quote the comment body and contains no decryption key fragment. It links to the unfragmented relic URL (`${serviceOrigin}/${relicId}`). Everyone on the list, including third-party shared addresses registered without prior verification, sees the commenter's verified email address.

**Wording per recipient role.**
- The relic's owner keeps owner wording: "commented on your relic" (or "left a comment on <title>"), with "Open the link you hold for this relic to read and answer the comment."
- An answered commenter (whose comment id was targeted by `addresses` on the new comment) keeps reply wording: "answered your comment on <title>", with "Open the link you hold for this relic to read the reply."
- Everyone else following the relic gets "commented on <title>" with a reason line explaining why they are receiving the email: "you commented on this relic", "the person who published this relic shared it with you", "someone with this relic's link shared it with you", or "you are its owner".

**Burst limiter and spend fuse.** Comment notices and change notices share the same rate limits:
- Per-recipient limiter: at most one email per recipient per relic per 10 minutes on the same limiter key change notices and replies use (`notify ${relicId} ${address}`). Later comments in the window are dropped, and the email tells the reader to open the thread to read new comments. A comment arriving right after a change notice is collapsed by the same limiter.
- Global fuse: comment notices count against the existing all-relics fuse `config.changeNoticeRateLimit` (key `change-notice`). The name is preserved; it bounds total outbound notification spend across both change notices and comment notifications.

**One stop link covers every email about that relic.** Every email (comment notification, reply notification, owner alert, and change notice) carries an unauthenticated stop link (`/api/relics/{id}/unsubscribe?addr={hash}&token={sig}`) and RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers. Following the stop link stops all emails about that relic for that address. This supersedes the 2026-10-14 residual that reply notifications had no stop link. The stop page copy now states that it stops all emails about that relic, not only change emails.

**Lifecycle guards and exclusions.**
- Tombstoned relics send nothing.
- Expired relics send nothing.
- Download-cap-exhausted relics (`mintsUsed >= config.downloadCap`) send nothing.
- Comment edits and comment resolutions send nothing.

**Batch delivery with per-email headers.** When the mailer supports batch sending (`sendBatch`), notifications go out in batches of up to 100 via Resend's batch endpoint (`POST /emails/batch`), with each email carrying its own recipient, subject, HTML, text, and `List-Unsubscribe` headers. Opt-outs are re-checked immediately before each batch chunk or individual send so a stop that answered 200 is never followed by an email.

**One shared fan-out implementation.** A single shared helper (`fanOutNotifications`) in the server implementation handles both version announcements (`announceVersion`) and comment notifications (`dispatchCommentNotifications`), guaranteeing consistent rate limiting, opt-out enforcement, lifecycle guards, and failure log scrubbing.

**Residuals:**
- Unsubscribe stops emails per relic only, not globally across all relics.
- Comment edits and resolutions produce no emails.
- If a server crashes mid-delivery, remaining unsent emails in the batch are dropped rather than retried to prevent duplicate deliveries.

## 2026-10-20: OpenTimelineIO native playback, directory bundle exception, and the ten-value taxonomy

Authorised by Jason Waldrip on 2026-10-20.

**The reversal.** Relic originally barred first-party rendering of archives or directories (`frame.md` §Non-goals: "No first-party rendering of archives or arbitrary binaries. Download-only in the first release", `publish.md` §1.2: "A directory is refused", and `format.md` §3.1: "entry count at exactly 1"). That restriction is reversed for standard OpenTimelineIO bundles: Relic provides native in-browser timeline playback and structural inspection for OpenTimelineIO timelines (`RendererClass: otio`, `CLASS_BEHAVIOUR.otio: 'plays'`, `RenderRoute: otio`). A publisher supplying a standards-compliant `.otiod` directory bundle has it packaged automatically by `relic-mcp` into a deterministic standard `.otioz` archive (`content.otio` with DEFLATE, `version.txt` set to `1.0.0` with DEFLATE, and referenced media under `media/` STORED). Existing `.otioz` archives are published directly without recompression, and raw `.otio` files receive a structural inspector without remote media fetching.

**What stays true.**
1. *Arbitrary directories remain strictly refused:* Only a directory with the `.otiod` extension conforming to the OpenTimelineIO bundle specification is accepted for automated packaging. Any other directory refuses with `source_is_directory` before any network activity or encryption.
   **Superseded by Multi-file relics:** Arbitrary folders are accepted subject to the folder publishing rules.
2. *General archives remain download-only:* ZIP, TAR, GZ, and arbitrary archive formats continue to take class `archive` and download to the recipient's device (`CLASS_BEHAVIOUR.archive: 'downloads'`).
   **Superseded for ZIP input:** Publishing expands ZIP files by default; an explicit opaque publish remains an archive download.
3. *Single-entry container invariant:* Packaging `.otiod` into `.otioz` occurs before container encryption. The ciphertext container envelope continues to hold exactly one entry (the `.otioz` bundle), maintaining container version 1 invariants without a format bump.
   **Superseded for folders:** Multi-file relics use the folder container in `format.md` 3.20. The single-entry invariant remains true for version 1 and `.otioz` bundles, not for folder relics.
4. *Strict local bundle containment:* Relative media references resolve strictly against the bundle root. Absolute paths, parent traversals (`..`), symlinks, device files, FIFOs, sockets, and remote network schemes (HTTP, HTTPS, FTP) are rejected.
5. *Bundle and decompression limits:* The original 100 MiB archive and
   aggregate-expanded limits were raised to 500 MiB by the 2026-11-10
   decision. Separate limits remain on inflated data, timeline documents,
   and the ZIP directory.
6. *Original source identity preserved:* Logical source identity for `.otiod` remains the directory's Git-relative path or realpath rather than the transient `.otioz` package name, ensuring source lookup and republish detection work transparently across sessions.

**Native confined-open exception, 2026-10-21.** The earlier client-distribution
rule, that the npm client contains readable JavaScript only, is reversed for
one operation: automatic `.otiod` packaging. Jason Waldrip authorized a small,
source-included, ABI-stable Node-API helper with four prebuilt targets: macOS
arm64 and x64 with a 15.0 binary deployment floor, plus Linux glibc 2.28+
arm64 and x64. It pins the selected bundle root and opens descendants using
kernel confinement, so a pathname replacement cannot redirect a media read
outside that root. The helper is audited from source in the tarball. It is never
downloaded, built with Python, or compiled on an installed machine. Linux
requires `openat2`; macOS requires `O_RESOLVE_BENEATH` and `O_NOFOLLOW_ANY`.
On either platform, before it reads a bundle, the helper verifies on the
running kernel that beneath-root resolution refuses parent and absolute escapes
from a held directory and that the no-symlink flag is accepted. Symlink refusal,
held-descriptor behavior, and replacement behavior are verified by the CI probe
on the listed versions. The 15.0 deployment floor permits the binary to load;
each kernel still proves the primitive for itself. An unsupported platform,
architecture, libc, or primitive refuses `.otiod` packaging. It never falls
back to JavaScript path checks. Ordinary single-file publishing remains plain
Node 18 or newer.

**The ten-value taxonomy and telemetry boundary.**
The coarse renderer class expands from nine to ten values: `markdown`, `code`, `html`, `jsx`, `image`, `pdf`, `media`, `archive`, `binary`, `otio`.
`CLASS_BEHAVIOUR.otio` is `'plays'`, generating card copy: `"An OpenTimelineIO timeline. It plays in your browser, and only someone holding the whole link, including the part after the #, can open it."`
`RENDERABLE_CLASSES` remains unchanged as `{markdown, code, html, jsx, image, pdf}`: it represents historical telemetry vocabulary bounding the document and markup success metric, and `otio` sits outside it alongside `media`.

**The generic cover exception.**
By default, `relic-mcp` generates an unencrypted 1200x630 cover image for renderable documents and media. For `otio` relics, unencrypted first-screen media rendering is skipped by default. Unfurl previews display a generic card carrying the publisher-declared title and format label. This exception protects sensitive timeline media frames, cuts, and track metadata from leaking into unencrypted link preview caches without the decryption key.

**Unchanged on 2026-11-10.** A program is rendered only into the encrypted archive and is never produced as an unencrypted preview, so this exception still holds for every OTIO relic.

**Codec, effect, and browser boundaries.**
Browser playback operates under browser-managed SDR decoding with canvas composition and additive audio. There is no universal effect execution engine, plugin runner, transcode service, or remote asset resolver. Codec decoding is verified via actual element loading rather than speculative `canPlayType`. Unsupported effects, unrecognized schemas, and missing media trigger explicit diagnostic states (`unsupported-effect`, `unsupported-codec`, `unsupported-schema`, `missing-media`) and provide a deliberate "Preview base media without unsupported effects" control. Incomplete playback is never disguised as complete fidelity.

**Scoped on 2026-11-10.** The rule above binds the viewer and the server, and this text stays as written. The 2026-11-10 program decision lets the publisher's own browser encode an MP4 locally before encryption. No server and no viewer encode a timeline. See that entry for the publisher-side renderer and its boundary.

**Encrypted timeline feedback anchoring.**
Reviewers can anchor point comments or half-open range comments to specific tracks or the entire composition. A new anchor kind (`kind: 'otio'`, `v: 1`) carries rational time coordinates (`{value, rate}`), timeline ID, track ID, optional item ID, document SHA-256, and human snapshot labels. Anchor payloads fit within the 1,536-byte budget before encryption and the 8,192 base64url character ciphertext cap. Comment bodies and anchors remain encrypted under the relic's derived comment key. Historical comments resolve against the original revision's decrypted document, and conservative current-revision projections (`same`, `mapped`, `partial`, `changed`, `ambiguous`, `missing`) are reported separately to publisher agents without rewriting original anchors.

**Residuals:**
- Browser playback is limited to browser-supported SDR video and audio formats; professional codecs (ProRes, DNxHD) or RAW formats require pre-transcoded web-compatible proxy media inside the bundle.
- Nonlinear retiming and complex transitions without web-native equivalents fall back to base media preview or diagnostic placeholders.
- A raw `.otio` file lacking bundled media provides structural track inspection and download, not media playback.

**Annotated on 2026-11-10.** The placeholder behavior above is the viewer's, and it still governs focus-only playback. A timeline with an unsupported feature gets no program: its archive is focus-only with the exact reason. The residual on professional codecs carries over the same way, so a timeline whose media the publisher's browser cannot decode is focus-only with its code. See the 2026-11-10 entry.

## 2026-10-24: Copy link shows the link and the key phrase

**Copy link opens a panel instead of copying straight away.** Jason Waldrip asked for the 12-word key phrase to be visible beside the copied key, and chose a panel on Copy link that shows the link and the phrase, each with its own Copy button, so a reader can send the link without the key and say the phrase separately. The full-link copy stays, Copy without the key is added, and the Share email is unchanged. The phrase is computed in the browser when the panel opens, from the key already in memory, and exists only in the open panel: nothing stores it, logs it, or sends it.

**The key-entry field is part of a path now, so the spec stops banning it.** `viewer.md` §6.4 banned any key-entry field on the viewing origin, and one shipped anyway on the missing-key and could-not-be-opened screens. Sending the link without the key works only because the recipient types the phrase there, and Jason confirmed amending the ban to the field as it ships.

**One name for the phrase.** The field called it a recovery phrase while relic-mcp calls it the key phrase. It is the key phrase everywhere now.

**Collapsed taskbar actions keep their names.** Below 34rem the action labels were hidden with `display: none`, which removed the accessible name of every action without an `aria-label` or `title`: Copy link, Download and Report. The labels are now visually hidden, so the row looks the same and each control still has a name.
## 2026-10-24: Decisions are a deliberate stamp, bound to a passkey and a version

Authorised by Jason Waldrip on 2026-10-24: "I think we need to add decisions to the relik system ... Comments mean no approval, and a stamp/button of approval means an approval."

The passkey binding was requested by backlot and accepted 2026-10-24.

**The problem.** Backlot (Jason's video production harness) requires explicit human approval before committing paid production runs. Comments are discussion, feedback, and notes; they cannot mean approval, and inferring approval from keywords (such as "looks good" or "GREENLIGHT") or an absence of comments is unsafe. Approval must be a deliberate act in the viewer, distinct from commenting.

**The decision record.**
`{ id, relicId, version, verdict: 'approve' | 'reject', author, createdAt, versionDigest, credentialId }`.
- `verdict`: `'approve' | 'reject'`.
- `author`: the normalized verified reader email address (`normalizeEmail(session.email)`).
- `version`: the integer version number viewed (1 through `row.version`). Decisions apply strictly to the specific version rendered. Republishing increments the version counter; the new version starts with zero decisions, and earlier decisions remain attached to their respective versions.
- `versionDigest`: the lowercase hex SHA-256 of that version's stored ciphertext container object. This binds the decision to exact content bytes without decrypting server-side.
- `append-only`: decisions are never edited or deleted. Each author's latest record on a version is their current decision. When an operator deletes a relic, its decisions are swept with it (`decisions_deleted`).

**A factor beyond the mailbox: passkey binding.**
Agents operating on the approver's machine can read mailboxes. Relying solely on magic-link email verification would allow an agent to approve work autonomously. To ensure that an approval represents a human act, recording a decision requires confirmation by a WebAuthn passkey registered to the reader's verified email address, with user verification (UV) required.
- The service stores the passkey public key (ES256 or RS256), credential id, signature counter, and timestamps under `m/passkey/{sha256Hex(normalizedEmail)}.json`.
- Trust on first use (TOFU): the first passkey registered for a verified address is trusted on first use.
- Adding subsequent passkeys requires an assertion from an existing registered passkey (`assertedBy`).
- The service never receives or stores a private key.

**Cryptographic content binding via version digest.**
To ensure approval applies to exact content, the server computes the SHA-256 of the stored ciphertext object upon upload completion (`complete`) or lazily at first stat or mint. The viewer hashes the downloaded ciphertext container bytes and verifies `options.version_digest == view.versionDigest`. A mismatch refuses recording with `409 decision_digest_mismatch`. Both `relic_publish` and `relic_republish` return `version_digest` matching what decisions on that version carry.

**MCP read tool and zero-write invariant.**
No MCP tool can record a decision. Decisions are recorded only by human readers in the web viewer. A new MCP tool `relic_read_decisions` allows backlot to inspect decisions. It requires local publish state to derive the HKDF share proof, calls `POST /api/relics/{id}/decisions/list`, and spends zero download opens.

**Residuals:**
- First use is trusted (TOFU): the approver should register their passkey once in the viewer before downstream automation depends on decisions.
- Relics published before relic-mcp 0.11.0 lack a registered `shareVerifier` and return `409 decision_unavailable` until republished once.

## 2026-10-24: Comments open at their target on every class, and classes that play in the browser carry no comparison notice

**The composer is attached to its target, everywhere.** Jason Waldrip asked that comments popover the interface when he leaves them, chose a composer anchored at the selection that stays as the posted comment with the Comments sidebar left closed, and set the scope to every class: OpenTimelineIO timelines, media timelines, and every document class, pins and regions included. Before this, only a text selection and a timeline gesture reached the stage composer; a pin, a region, a framed point or box and a PDF page box opened the sidebar composer, and a post from the stage composer closed it and, for a text target, moved focus to the sidebar's field. This reverses 2ed14a3a (2026-10-22), which clamped the OTIO composer into the largest clear band of the video preview and scrolled the stage up to show it, so a comment on a lower track was written over the preview, away from the track it was about. It also reverses the rule in `viewer.md` §6.6 that selecting text or activating a pin target opens the sidebar. Documents place the panel above its target and timelines below, each flipping when its side does not fit; the panel never covers its target, follows it through inner scrolling and frame scrolling, and posting replaces it with the comment's card on its new mark. `docs/spec/viewer.md` §6.6 records the behaviour.

**Pressing a mark opens its card and nothing else.** A pin press also opened the sidebar, a region press stopped at the region and opened no card, and a framed mark answered the page's request for its geometry with `relic:frame-mark-click`, the message a reader's press sends, which the page answers by pinning the card and opening the sidebar. The geometry answer is now its own message, `relic:frame-mark-rect`, and the frame keeps reporting a tracked mark's geometry as it scrolls.

**No unprompted comparison notice on classes that play or render in the browser.** Jason reported the version 2 banner on an OTIO relic as false. `comparisonAvailability` treated every route without a comparison mode as download-only, so OTIO, media and PDF relics at version 2 or later opened under "This file is download-only", and the earlier-version view repeated the claim. All three render in the browser. Nothing on their page offers a comparison, because the taskbar control already reads "Earlier versions" and opens one version on its own, so the current page now says nothing about comparison, and an earlier version opened on its own says why in that class's words. Download-only and over-ceiling relics keep their notice on the current page. An earlier version shown on its own no longer repeats the stage notice under its own reason. This revises `viewer.md` §6.1 item 13, which grouped media with archives and binaries.
## 2026-10-24: The key is checked against the first record, every relic shows its loading phases, and a truncated relic is refused

**Record 0 is the key check, in the browser only.** Jason Waldrip approved checking the key against the first record and cancelling the download when it fails, with no check on the server. The viewer streams the signed download and decrypts record 0 as soon as its 65,557 bytes arrive. A wrong key used to download the whole object, up to 105,298,736 bytes, before saying the relic could not be opened. Server-side checks were rejected. A verifier returned to readers needs a stored value that relics published before sharing lack, and it could not be trusted anyway. Sending the share proof on every open would hand the operator per-open data on who holds a working key. The one new observable, an open that stops after its first block, is disclosed on `/policy` at Jason's direction.

**A failure after record 0 says the file is damaged.** Jason chose that a later failure drops key entry and says the link is fine and the stored file was changed or damaged, with Try again and Report this relic.

**A truncated container is refused.** `openRelic` accepted an object cut at a record boundary. In a probe it returned 196,557 of 196,567 declared bytes, because nothing checked for the final record or the envelope's length. Every relic ever written satisfies the stricter rule, since there has only ever been one encoder.

**Every relic page shows the bar and a named phase from the first frame.** The shell carries a static plate, so the page is never blank before `viewer.js` runs. The viewer then shows Opening, Fetching with bytes against the mint's object length, Decrypting, and Rendering, as `viewer.md` §6.3 and §6.4 and `surface.md` §7 already specified. Try again now reruns the open with the key in memory instead of reloading a page whose key was stripped.

## 2026-10-25: Continuous native video decode, synchronous frame callback capture, and bounded seek cadence fallback for OpenTimelineIO

**Measured seek bottleneck during full-cut playback.**
Profiling full-cut playback (such as a 491.7 s 1080p30 timeline) under the existing midpoint-seek engine revealed that steady-state per-frame seeks formed the primary playback bottleneck. Seeking decoders on every frame generated roughly 257 to 400 seeks in a 15-second window (approximately 19 to 26 seeks per second), spending roughly 77 percent of playback time waiting on decoder seeks and dropping cadence.

**Continuous native decode instead of WASM or WebCodecs.**
The same bundled video decoded continuously at 30 fps in the native HTML video path. The measured bottleneck was repeated seeking, so the repair keeps that decoder and changes how frames are captured and approved.
- WASM would add a software decoder without addressing the measured per-frame seek policy.
- WebCodecs would add a demuxing and codec-feed pipeline; the measured seek bottleneck can be removed using the existing media element.
- The boundary from the 2026-10-20 OpenTimelineIO native playback decision is retained: browser playback operates under browser-managed SDR decoding with canvas composition and additive audio, without transcode services, WASM decoders, or WebCodecs pipelines.

**Scoped on 2026-11-10.** The boundary above governs the viewer. The 2026-11-10 program decision lets the publisher's own browser encode H.264/AAC locally before encryption, and that entry does not choose the encoder API. If the renderer uses WebCodecs, it is a publisher-side exception to this boundary and does not reach the viewer. Nothing is proven until the renderer ships.

`VideoFrame` is used only to read the media element's current frame together with its timestamp inside `requestVideoFrameCallback`. No WebCodecs decoder, demuxer or codec configuration is involved. Tagging from the callback metadata can pair a tag with a newer frame when the main thread is late. The admission probe measured it: one fr60 sample in twenty disagreed in a two-decoder run under host load, and with a 40 ms delay injected into the callback the metadata method disagreed on every sample in four classes (fr60, fr30 WebM, no-duration WebM and the 1080p long-GOP file). The `VideoFrame` method matched every sample in every class in the unthrottled, 4x CPU and 40 ms delay runs. Native playback also requires `VideoFrame`; without it the viewer plays on seek cadence.

**No format, CSP, or privacy change.**
Continuous native decoding introduces no changes to the Relic container format, the encryption envelope, or network posture.
- The sandbox boundary and CSP remain unchanged (`default-src 'none'`, no remote fetching, isolated origin). Decrypted media Blobs are decoded locally through object URLs.
- No new privacy disclosures are created, and no keys or decrypted bytes cross origins.

**Synchronous inside-callback capture and strict packet matching.**
Rather than painting playing video elements directly (which can tear, jitter, or advance between approval and painting), frames are captured synchronously into a fixed three-slot output-sized snapshot canvas ring inside `requestVideoFrameCallback`.
- Presented frames are matched to scanner packet starts with a strict tolerance Q = 2 µs (`2e-6` s).
- The compositor paints only approved snapshots whose tag matches the rational half-open required window index `req` for the transport time T. If any drawn leaf is not ready, the composite holds.

**Certified-span tail rule and eligibility fallback.**
Media Blobs whose scanner index stops short of the file end (such as `no-duration.webm`) maintain native playback across their certified span `[starts[0], ends[last])`.
- Decoder callbacks outside the span (running ahead into uncertified tail frames or lead-in) are ignored without poisoning the media path or causing resyncs.
- When the timeline reaches an uncertified sample, an eligibility discontinuity drops that drawn set to exact seek cadence with the existing `invalid-timing` diagnostic, without approving uncertified frames. Subsequent certified clips return to native playback upon the next discontinuity.

**Bounded set-change resync tradeoff.**
Every change to the set of drawn video occurrences (cuts, unhiding a track, soloing, or entering a dissolve) triggers one exact resync (pausing, running exact `renderAt`, and re-anchoring phase).
- In admitted native mode, video decoders run continuously rather than seeking on every transport tick.
- For rapid cuts or montages, frequent resyncs could hitch; this is bounded by a change-rate guard (more than 3 changes in 5 s falls back to seek cadence) and a storm guard (3 failure resyncs in 10 s falls back to seek cadence). Lookahead preroll remains an uncommitted future consideration if measured multi-clip cut performance requires it.

**Update, 2026-11-09:** A native boundary can retain continuing decoders and the transport anchor when it only retires occurrences or joins occurrences prepared against the fixed anchor. The join requires phase-admitted video, current required snapshot tags, and entering audio that is playing within the existing drift tolerance. Preparation uses two workers; unprepared or ineligible boundaries retain the resync path.

**Scheduled PCM scope and initial playback budget, 2026-11-09.** Jason approved a separate maximum of 350 ms from the play request to initial presentation. The steady playback p95 remains 50 ms, the maximum gap remains 100 ms, and the source-aware audio dropout limit remains 20 ms. The initial budget does not authorize skipping the source prefix or backdating the playback epoch.

The scheduled PCM design is limited to independently validated local WAV PCM16 or float32, mono or stereo, at the context's 44.1 or 48 kHz sample rate, with unit-rate sample-aligned mappings. Other codecs, layouts, rates, retimes and mappings retain scope-wide browser-native playback with an explicit compatibility reason. Scheduled qualification requires captured post-gain output against source samples at the actual context-frame epoch, not a fitted offset; it does not establish equivalent timing for native compatibility mode. The video producer and readiness frontier remain part of the smooth-playback requirement.

The scheduled path uses an audio-render-thread gate to enforce the committed prefix. Expiry cannot be renewed after it has occurred. Recoverable starvation resumes at a new epoch on the committed sample lattice; losing committed pixels or a trustworthy output clock is an interruption, not evidence of a future stop or permission to switch to native audio. Scope replacement stays paused. The existing three-slot native video ring remains subject to measured sustained-playback qualification; it cannot recover a frame the native element already passed. A direct video producer would require a separate architecture decision.

Playback synchronization uses the browser's estimated audio-output timestamp. The existing two-frame A/V comparison is a browser-estimated check, not a guarantee about physical sound and display output. Its observed mapping allowance describes measured timestamp variation, not hardware accuracy. Audio-device changes or browser interruptions may require resynchronization. Qualification retains the approved startup, steady presentation and source-aware dropout limits and must report failures rather than infer hardware accuracy.

**Update, 2026-11-12: one timestamp from the future.** Decided by Jason on 2026-11-12. Chrome on a sink with 10 ms callbacks stamped output ahead of the read by more than the 2 ms bound about once per Linux CI run (2.1, 4.0 and 6.0 ms recorded), and the 2.1 and 4.0 ms stamps each interrupted healthy playback. One such stamp is now a bad sample, not a lost clock: it adds no evidence and the last accepted pair stands. Playback is interrupted when a second, different future stamp arrives before an accepted one, or when no accepted stamp arrives within the existing 50 ms freshness window. The 2 ms bound for accepted evidence is unchanged and no bound was raised. Each skip is counted on the clock and recorded in the proof trace as `clock-future-skip`.

**Update, 2026-11-12: frontier overshoot on a 10 ms sink.** Decided by Jason on 2026-11-12. A starved run closes at its frontier inside a render burst. Chrome on Linux renders 384 or 512 frames per callback, so the context can sit 384 frames past the frontier before the viewer hears of the closure. With the 512-frame scheduling guard the earliest start is then 896 frames past the frontier. The 20 ms gap is 960 frames at 48 kHz and 882 frames at 44.1 kHz, so at 44.1 kHz on such a sink the viewer refuses that recovery (`recovery render handoff has no feasible frame`) and scheduled playback stops. The product is unchanged: the gap and the guard stand and the refusal is truthful. The guard was not reduced, on the reasoning (not measured) that a start command landing just after a burst begins needs a full burst of lead. The path proof reruns only this exact signature (the first recovery check, an overshoot under one guard, nothing injected between the closure and the refusal), in a fresh browser, at most three times, and keeps each refused trace. Each rerun starves the run one PCM batch later, because a fresh browser otherwise repeats the same frontier and the same refusal. Any other refusal fails the proof. By the same arithmetic, a held read on such a sink that lasts until the next stamp can also leave no feasible frame.

**Update, 2026-11-12: the spread before start uses the playback window.** Decided by Jason on 2026-11-12. On Chrome on Linux the first output timestamp after the stream starts sat one or two callback periods from the rest: about 20 ms in 146 of 239 recorded starts and about 10 ms in 30. At 20 ms the 10 ms spread bound catches it at once and calibration restarts. At 10 ms it sits on the bound: 6 starts kept that sample and selected their start frame with a mapping allowance between 9.4 and 10 ms, and one of them failed when the last read before starting measured 10.002 ms against a sample 80 ms old (`no certified initial audiovisual frontier`, CI run 43235935771). Calibration still measures the spread over every sample since the first. Once the clock is calibrated, a read before start measures it over the same rolling 30 ms window playback uses. The 10 ms bound is unchanged, and a step over it inside the window still resets calibration, or fails an armed clock.

**Update, 2026-11-12: 60 fps focus playback falls back to native audio.** Decided by Jason on 2026-11-12. Scheduled audio requires every video frame to last at least one display refresh. The viewer assumes a 60 Hz display (16.7 ms) until it has measured one, and it has not at the first play. A 60 fps WebM stores whole milliseconds, so its shortest frame is 16 ms, and the viewer refuses scheduled audio with `video timing cannot be certified` and plays the scope natively. This was observed on Linux CI and on macOS at the same revision. The product is unchanged. The path proof asserts what the viewer did: a native run must carry that refusal with the shortest frame equal to ffprobe's, must be audible, must show the authored picture while paused, and must move forward inside the 350 ms start budget without running ahead of the timeline. A scheduled run keeps every scheduled check. Scheduled audio at 60 fps is unproven: no run has taken that branch. The proof's picture oracle previously compared against decoded frames that are doubled fr30 pictures, which no frame could match uniquely, so the stage could not have passed in either mode.

Native-clock qualification is independent of browser-estimated output timing. A successful standalone clock experiment does not qualify the player: source-correct post-gain stereo must be correlated with a separate frozen-origin witness across real bank promotions and an observed stale cached label. The same admission path must reject corrupt, held, late or absent evidence. Missing provenance is a failure, not a reason to reconstruct timestamps.

For an unsolicited interruption, a render-frame clock cannot identify a wall-clock gap before the platform reports it. Closing a gate in response to that notification does not prove that no old-generation samples were rendered before the notification. A stronger pre-notification guarantee requires a native render-side epoch or latch.

**Residuals:**
- Paused inspection, transport seeks, and scrubbing begin at the exact midpoint of a certified presentation window. Update, 2026-11-13 (issue #166): a decoder settled on another window gets bounded muted playback recovery; only a frame verified against the required window may paint.
- Any media path failing native admission criteria runs on that verified seek path with existing diagnostic reporting.

## 2026-10-25: A passkey signs a returning reader in, without an email

Authorised by Jason Waldrip on 2026-10-25: passkeys serve as an alternative sign-in mechanism for returning readers, minting the exact same `relic_session` cookie as a magic link without sending email.

**The problem.** Verified commenters who returned to leave another comment or review a thread had to request a magic link every time, wait for transactional email delivery, and switch back to their browser. Since passkeys were already supported for decision confirmation, returning readers can use that same registered passkey to sign in directly.

**One page-wide ceremony controller.** Only one WebAuthn ceremony can be pending per page. Any new ceremony call aborts any previous ceremony controller via an `AbortSignal`, avoiding conflicts between background conditional mediation requests and modal user interactions across sign-in, fallback, and decision panels.

**User-handle index in storage.** To allow discoverable, usernameless passkey sign-in without requiring the reader to enter their email address, GCS stores an index object at `m/passkey-handle/{sha256Hex(userHandle)}.json` containing `{ emailHash, createdAt }`. The store writes this index inside `createPasskeys` and upon `updatePasskeys`. Reads verify that `record.userHandle === userHandle`. Existing records created before this change heal on their next decision, enrollment, or email-first sign-in.

**Resident keys required for new registrations.** New passkey registrations use `residentKey: 'required'` and `requireResidentKey: true`. Discoverable credentials are required so browsers can offer passkey sign-in in conditional autofill and usernameless flows. Non-resident U2F-only keys can no longer register.

**One refusal code for sign-in failures.** Once a sign-in challenge is consumed, all assertion failures return `401 passkey_sign_in_failed` without diagnostic `passkey_check` extensions. Only pre-store syntax and shape errors return `400 invalid_passkey`.

**Email-first decoys prevent address enumeration.** If usernameless sign-in fails or a non-discoverable passkey is used, the reader can enter their address. To prevent this endpoint from becoming an address or passkey oracle, the server pads the `allowCredentials` list with deterministic HMAC-SHA256 decoys up to `passkeySignInAllowListSize` (default 4). Requests for non-existent addresses and addresses with fewer credentials return the same count and format, sorted by credential id, with transports omitted.

**The passkey offer after any magic-link sign-in.** On 2026-10-25, Jason Waldrip decided that any magic-link sign-in sets a short-lived `relic_passkey_offer=1` cookie. When a verified session loads and local storage has no record of `relic:passkey-offer`, the viewer shows an offer card prompting the reader to add a passkey on this device. If the reader already has a passkey on another device, the offer steps through confirming with the existing passkey before adding a new one. Dismissing the offer records `'dismissed'` in local storage so the reader is not prompted again in that browser.

**Dashboard gets passkey sign-in.** The dashboard sign-in form also supports passkey sign-in with autocomplete and usernameless credentials, reloading on success.

**Session address preservation.** Passkey records store the exact session address (`record.address ?? record.email`) from the registering session, ensuring mixed-case email addresses can sign in and edit or delete their prior comments without casing mismatches.

**Residuals:**
- A passkey outlives loss of the mailbox, and nothing can remove one. Whoever registered the first passkey for an address can sign in as it without the mailbox. There is no route to remove a passkey.
- Decoys leak in a few cases: records holding more than 4 credentials, ids of unusual lengths, or structured authenticator ids (such as UUIDv4 ids with fixed version and variant bits) are distinguishable from decoys. Polling the email-first allow list over time reveals when a passkey is registered because a real id replaces a decoy. The decoy key stored at `m/secret/passkey-decoy-key.json` must never rotate, as rotation would change all decoys at once while real ids remain unchanged, exposing every real id. A sub-millisecond timing gap exists, bounded per IP per instance plus the per-address limit (30 sign-in requests per hour).
- Some old records stay as they are: mixed-case records created before this change mint with the normalized address, and existing passkeys need one email-first sign-in or decision before usernameless sign-in works.
- Proof gaps: the CDP virtual authenticator answers an autofill request by itself, so automated proof drives both paths (the button with conditional mediation reported unavailable, then autofill with it available) but never sees the browser's own autofill picker. A real device check covers that picker. A U2F-only key can no longer register.
- The decision panel's create step can still orphan a credential: its prefetched options can expire if the reader waits past the timeout, and the device keeps a credential the server never stored. This predates the change and is not fixed here.
- An attacker can block the email-first fallback for an address: anyone who knows an address can request options for it and spend its email-first sign-in budget, returning 429 to the legitimate user on the fallback path. The primary usernameless path uses a separate handle-keyed budget and remains unblocked.

## 2026-10-25: A first passkey needs a fresh link, and every added passkey is announced

Authorised by Jason Waldrip on 2026-10-25: email the address whenever a passkey is added, and refuse a first passkey unless a sign-in link started the session within a short window.

**The problem.** Passkey sign-in made a first passkey into lasting access. Anyone holding a `relic_session` cookie, which lives 30 days, could register the first passkey for an address that had none, from a shared machine or with a stolen cookie, and sign in as that address from then on. Nothing told the mailbox owner. The security review recorded this as L5.

**Sessions record what started them.** `SessionRow` gains `via: 'link' | 'passkey'`, and every mint writes it. Rows without it predate passkey sign-in, so a link started every one of them, and they count as links. `createdAt` is the mint time the window measures from.

**The window is 15 minutes (`passkeyFreshLinkSeconds`, 900).** It matches the life of the link itself (`authLinkTtlSeconds`), and it equals the offer marker's 600 seconds plus one 300-second challenge, so an offer card shown from a live marker can always finish the ceremony its first challenge starts. A reader who signs in to decide and takes longer is asked for a new link once, for the address's first passkey only. An hour or a day would remove that one-time cost by widening what a stolen cookie can do, and was rejected. `assertConfig` requires whole minutes, because the disclosure states the window in minutes, and at least the marker's life, so no card is offered that the service would refuse at once.

**The check sits where the challenge is issued.** `POST /api/auth/passkeys/options` answers `401 passkey_fresh_link_required` instead of issuing a first-passkey challenge. `POST /api/auth/passkeys` does not check again: that branch is the only source of a first-passkey challenge, which is single use, bound to the address, and lasts 300 seconds, and checking again would refuse a reader whose window closed mid-ceremony after their device had already stored a credential the service would never keep. The status is 401 because the remedy is signing in again; a 409 like `passkey_assertion_required` was rejected because nothing about the address is in conflict. The refusal has no extension, reads the same for an old link session and a passkey session, and comes only after the record lookup that already decides `mode`.

**Adding a passkey to an address that has one needs no fresh link.** The assertion from an existing passkey happens inside the same ceremony and proves more than a link can.

**Every added passkey is announced.** After a first passkey is created or another is added, the service emails the session's address with the time, how many passkeys the address now has, and how the passkey was allowed. It has no stop link: it concerns the address rather than a relic, stop records are kept per relic, and a notice someone could switch off would fail exactly when it matters. A failed send is logged with a hash of the address; the passkey stays stored and the response is still `201`. The email tells a reader who did not add it what to check and says plainly that Relic cannot remove a passkey. Pointing it at `/abuse` was rejected: that form reports relics, asks for a relic id, and its operator has no tool to remove a passkey.

**Residuals:**
- Nothing removes a passkey or ends another browser's session. A reader who learns of a passkey they did not add can do nothing about it in Relic.
- A session a link started can still add the first passkey inside the window, on a shared machine left signed in or with a cookie stolen and used within minutes. The email is what catches that.
- The window is checked when the challenge is issued, so a first passkey can be stored up to 300 seconds after the window closes.
- The email depends on delivery. A refused send, or one Resend accepts and pauses at a spent quota (`quotaWarning`), leaves only a log line.
- A login CSRF lands inside the window by construction. The offer naming the address (L6) stays the control, and in that case the email goes to the attacker's own mailbox.

## 2026-10-26: A sign-in email carries a code the reader can type

Authorised by Jason Waldrip on 2026-10-26: every sign-in email delivers a six-digit decimal code alongside the magic link, allowing readers to sign in directly on the page where they asked without navigating away, and a session started by a typed code may add the address's first passkey within `passkeyFreshLinkSeconds`.

**The problem.** Following a magic link requires navigating away from the page or opening a second browser tab. On browsers where local storage is partitioned or disabled, or where the reader navigates the existing tab directly to the email link, the in-memory fragment decryption key is lost. Switching tabs or reading mail on mobile can also disrupt the reading context. Delivering a six-digit code in the same email allows readers to type the code into the requesting tab, keeping the tab in place and preserving the decryption key in memory with zero navigation.

**One email, one sign-in.** The email contains both the six-digit code and the magic link. Verifying the code atomically spends the magic link, and following the magic link spends the code. The underlying link row in the store is the single deciding object, consumed with a conditional compare-and-swap delete.

**Browser binding.** The typed code is cryptographically bound to the browser that requested it. On `POST /api/auth/request`, the 202 response always sets a random 32-byte nonce in an HttpOnly, Secure, SameSite=Strict `relic_sign_in_request` cookie scoped to path `/api/auth/code`. The code row is indexed under a SHA-256 hash of this nonce and stores an HMAC of the code keyed by the nonce bytes. A reader of the storage bucket holds neither the nonce nor the cookie, preventing offline brute-force guessing of the six-digit code. A code seen on a lock screen or in transit cannot be typed into any other browser.

**Charge-before-compare budget check.** Guessing is capped at 10 code attempts per address per 24 hours (86,400 seconds), tracked in the store under `m/challenge/sign-in-code-budget/` via compare-and-swap reservations. The store charges one attempt before the code is compared, whether the submission is right or wrong, eliminating time-of-check to time-of-use concurrency gaps across server instances.

**Single failure answer.** Every failure on `POST /api/auth/code` after basic syntax and IP rate limiting returns uniform `401 sign_in_code_failed` with no problem extensions. This covers missing cookies, malformed nonces, unknown requests, expired codes, exhausted attempt budgets, wrong codes, spent links, and superseded codes. The endpoint leaks no oracle regarding whether an address has a pending code or how many attempts remain.

**Conditional delete of the link.** When a valid code is submitted, the server performs a conditional delete (`consumeAuthLink`) against the stored magic link before minting the session. If the link was already consumed by a concurrent browser or expired, the code fails with 401. If the code succeeds, the link row is consumed and the code row deleted, preventing dual-use.

**First passkey enrollment from a code session.** Jason Waldrip confirmed that a session started by a typed code may add the address's first passkey within `passkeyFreshLinkSeconds` (default 900 seconds), matching the trust window of a magic link. The session row records `via: 'code'` and sets the `relic_passkey_offer=1` marker cookie, prompting passkey enrollment in the requesting tab upon verification.

**Residuals:**
- The guess bound: a six-digit code has 1,000,000 combinations. With 10 attempts allowed per address per day, the probability of guessing a code is bounded at 1 in 100,000 per targeted address per day (at most 0.37% over a full year), and each day of guessing costs the attacker at least one outbound email to the target's mailbox.
- Anyone who knows an address can spend that address's daily attempts for the code by requesting a code and submitting 10 invalid guesses from their own browser, locking the address out of typing a code for the day. In this situation, the magic link in the victim's email still works normally.
- A cross-site top-level POST to `/api/auth/request` can overwrite a browser's request cookie, because the request endpoint accepts a cross-site form post and a top-level navigation may set a `SameSite=Strict` cookie. Two outcomes follow. It invalidates any earlier pending code in that browser until a new email is requested. It also lets an attacker plant their own request cookie and talk the victim into typing the attacker's code, which signs the victim in as the attacker; the "Signed in as" line is what shows the reader whose session they hold. `/api/auth/code` itself cannot be driven cross-site: the Strict cookie is not sent, and a cross-site `application/json` request needs a CORS preflight the server never answers. Requiring `content-type: application/json` on `/api/auth/request` would close the vector and was left out of this change because existing callers and tests post without it.
- An attacker-initiated code can be phished from the victim: if an attacker requests a code for a victim's address and talks the victim into reading the six-digit code back, the attacker types it in their own browser (which holds the matching request cookie) and gets a 30-day session. Because a code-started session may add the address's first passkey for 15 minutes, a victim with no passkey is exposed to something stronger than a session: the attacker can register a passkey, which Relic has no way to remove, and use it to record decisions as the victim. The passkey-added email to the victim is the only bound, and the sign-in email warns: "Relic never asks you for this code, so do not give it to anyone."
- `m/authlink/` is never swept: unfollowed and unconsumed magic link objects remain in storage indefinitely unless cleaned up by external lifecycle rules. The new sign-in code and budget rows are stored under `m/challenge/` and inherit the existing bucket one-day lifecycle rule.

## 2026-11-05: The homepage becomes a script-free marketing and install page, and the relics list becomes a header link

Jason Waldrip asked for a more marketing-forward homepage about how to install, with a link to the person's relics in the header, and for Relic to be installable as a Claude plugin.

**The homepage.** `/` and `/install` now serve one script-free page: the pitch, the Claude Code plugin install first, a walkthrough with real viewer screenshots, the other install forms, what a recipient gets, and a ledger of what the service holds and never receives. The header carries three anchors and one link, "Your relics", to `/dashboard`.

**This reverses the 2026-10-06 decision to run script on `/`.** The on-page relics list, `/assets/home.js`, its tests, and `homeRelicRows` are deleted. The list was the only reason `/` ran code on the origin where decryption keys live; with it gone the original script-denying CSP (`default-src 'none'`) applies to `/` again, and the disclosed cost recorded on 2026-10-06 is retired. Interpretation recorded here: the request was for a link in the header, and the list moved to where the link goes rather than staying on the page as well. The link is unconditional because the page no longer reads the vault; `/dashboard` owns the empty state.

**The plugin.** The repository's marketplace (`.claude-plugin/marketplace.json`) now sources the plugin from the published npm package (`{"source": "npm", "package": "relic-mcp"}`). The previous source, `./packages/relic-mcp`, installed from a GitHub checkout without the generated, git-ignored `.claude-plugin/plugin.json`, so Claude Code got the skill but never wired the MCP server. Measured with Claude Code 2.1.300 against a throwaway config directory: the repo-path source installed the skill and registered no server; the npm source installed `plugin.json`, `dist`, the native prebuilds and `mcp-servers.json`, and `claude mcp list` showed `plugin:relic:relic` connected. The entry carries no version, so the marketplace always resolves the latest published package and cannot drift from it; the package's own `mcp-servers.json` pins its version. Cost accepted: a release must be published to npm before an install from the marketplace sees it.

## 2026-11-05: The policy opens in the markdown player

Jason Waldrip asked for `/policy` to be formatted in the markdown player, with no comments or other relic features.

`/policy` still answers `text/markdown` to anything that does not ask for HTML, so `curl`, the deploy check and the player's own fetch are unchanged. A browser navigation gets the viewer shell in a `document` view that renders the same markdown in the same player and nothing else: no comments, decisions, share, copy link, download or report. The rejected alternative was a server-rendered HTML page: it needs no script, but it would have meant a second markdown renderer or a viewer dependency in the server, and "the same player" means the one renderer. Cost accepted: reading the policy in a browser now needs JavaScript. `/policy?raw=1`, linked from a `<noscript>` block, is the way to the source without it.

The same change fixes the player for every markdown source: an indented line under a list item joins that item. The policy's own bullets wrap that way, and the old renderer broke the list and emitted the continuation as a paragraph.

## 2026-11-09: Comment writes have no rate limit

Jason directed that comments never be rate limited. Comment creation, edits, resolution, and reopening no longer share a per-IP quota. Authentication and author permissions, transport limits, the kill switch, and notification mail limits remain in place. This permits unbounded comment storage and readback work by an authorized actor; the mail limits do not bound that work. A fixed-clock burst exercises writes beyond the former threshold.

## 2026-11-10: Larger relics and browser-managed previews

Authorized by Jason Waldrip on 2026-11-10.

- The plaintext publication cap is 500 MiB (524,288,000 bytes). The existing
  200-mint limit remains shared by all versions.
- The viewer decrypts records into a browser-managed Blob and reads bounded
  slices for renderers. The former whole-file heap and prefix-only design is
  superseded. Streaming plaintext through a ServiceWorker is not part of this
  change.
- Browser-managed Blob data may reside in memory or temporary disk, and the
  operating system may swap memory to disk. A download also writes a file.
  Neither where the browser stores plaintext nor its erasure on close is
  guaranteed.
- For files larger than 100 MiB, the viewer authenticates the envelope and
  asks the reader to confirm before a full-file fetch. The initial request
  needs a mint and reads record 0; buffering can transfer additional bytes.
- Code and plain text above 100 MiB use a windowed source view across the
  entire file. Markdown, HTML, and JSX above that threshold use the same
  full-source view rather than rendering or executing the full document.
- STL and OBJ preview retains the existing 16 MiB, 250,000-triangle,
  500,000-source-vertex, and 1,024-vertices-per-face limits. Larger or invalid
  models remain downloadable.
- OTIO archives and their total expanded bytes may reach 500 MiB. The total
  inflated ZIP data and the `content.otio` or raw `.otio` document each
  retain a 100 MiB bound; the ZIP directory is bounded at 16 MiB. Existing
  timing-array and other parser budgets remain separate.
- The one-fetch-per-mint egress case is 97.69 GiB, about $11.72 at
  $0.12/GiB. Reuse of a signed URL can increase that amount. The operator's
  egress ceiling must be reviewed against this change; this record does not
  claim that an external monitor was changed.

## 2026-12-29: 3MF preview, with its own limits

- 3MF is a `model` format beside STL and OBJ, and takes the same generic public
  card.
- STL and OBJ keep their limits. 3MF admits a 32 MiB package, 192 MiB of
  inflated XML, 2,000,000 distinct triangles and 16,000,000 placed triangles,
  so that ordinary Bambu Studio projects open: the requester's own files ran to
  1.8 million distinct and 10.7 million placed triangles.
- Per-triangle paint and textures are not drawn. The view says so rather than
  showing a guess.

## 2026-11-10: OpenTimelineIO timelines render locally into the archive as a program, with focus-only fallback

The publisher and viewer paths are implemented on PR 155. Release remains blocked on playback proof: one legacy cold start measured 411.3 ms against the 350 ms limit, and active external audio prevented the program's cold-device qualification. `packages/relic-mcp/PATH.md` lists the release checks. (Status superseded on 2026-11-13: see "The OpenTimelineIO proof splits into a blocking slice and a reported one" below.)

**The publisher renders each timeline before encryption.** `relic-mcp` renders every timeline in a composition in a local browser with networking disabled and a temporary profile. The renderer reuses the viewer's compositing and timeline evaluation. It decodes frames at the same certified source times the viewer uses, and it mixes audio at 48 kHz with the playback fade math. Output is H.264/AAC MP4, and only after the browser confirms encoder support. The archive gains `relic/program.json` and one MP4 per timeline, outside `content.otio`.

**Resolution and cap.** The current renderer uses a single 1280x720 output. The proposed 1080p, 720p, and 540p ladder remains unimplemented. The finished plaintext archive must fit the 500 MiB cap in `format.md` 3.11; manifest and program bytes also have a separate 100 MiB bound. If the program cannot fit, the timeline is focus-only.

**Focus-only.** Publishing still succeeds. A timeline without a valid program carries no program, and its manifest records a specific code for the reason. The reasons are: no local Chrome, no H.264/AAC encoder, an unsupported feature, a render failure, and a size overrun. A render never approximates. No partial, lower-fidelity, or substituted program is stored. Under Jason's rule, a Linux publisher whose Chrome cannot encode H.264/AAC is focus-only.

**Legacy archives and corrupt manifests.** Main directed this on 2026-11-10, and it is binding.

An archive published before this decision has no `relic/program.json`. It keeps its existing playback, so previously shared links do not break.

Every archive published under this decision carries `relic/program.json`, even when its program is unavailable. A manifest that reports unavailable, or that fails validation, shows focus-only with its reason.

A missing manifest is legacy. A present manifest that is corrupt, unparseable, or tampered is never legacy and is never silently ignored. The viewer shows focus-only and says the manifest is invalid.

**Viewer behaviour.** When a valid program exists, normal mode plays one native video and maps media time to timeline time. Focusing one track or clip plays that track's original media. Focusing a stack or the whole timeline plays the program range. When a program is unavailable or invalid, the viewer shows focus-only: track and clip focus on original media, with the stored reason. Whether the composited whole-timeline path from 2026-10-20 stays reachable in focus-only is open (see below). Comment anchors keep their current format and bind to `content.otio`.

**Budgets.** The plan applies the 2026-11-09 numbers to program playback. Startup from the play request is 350 ms cold and warm, approved for scheduled PCM on 2026-11-09. Steady presentation is 50 ms at p95 with a 100 ms maximum gap, and source-aware audio dropout is 20 ms. Jason is needed only if cold program startup exceeds 350 ms. Failures are reported, not inferred.

**Privacy.** The program is plaintext only in the publisher's browser and inside the encrypted archive. No program field reaches object metadata, the grant request, or the relic row (`format.md` 3.2). The 2026-10-20 cover exception stands, so no unencrypted timeline media is rendered for preview. The length leak (`service.md` section 5) now covers the larger archive total, and the published disclosure must still list it. Networking-disabled rendering is a requirement of this decision and is not proven.

**Resolved on 2026-11-10 by Jason's direction, through Main.** Items 1 to 5 are settled. Item 6 is an agent-run verification, not a question for Jason.

**1. Plaintext temporary file: settled.** Rendered output is plaintext and is held in memory only, within the program bound. It is never written to disk. This is an absolute constraint. `publish.md` 4.8 is unchanged and applies in full.

**2. Renderer: settled.** Local Chrome with WebCodecs encoders, producing H.264/AAC MP4 after the browser confirms support. This supersedes the 2026-11-09 WebCodecs boundary for the publisher renderer only, as annotated above.

**3. Whole-timeline view without a program: settled.** There is none. A timeline with no valid program is focus-only, and the viewer does not composite it from original media.

**4. Unsupported features: settled.** A timeline with an unsupported effect or transition gets no program and is focus-only with `unsupported-effect` or `unsupported-transition`. The 2026-10-20 diagnostic states apply to focused items only.

**5. Reason codes: settled, taken from the implementation.** The codes are the enum `OTIO_PROGRAM_REASON_CODES` in `packages/relic-format/src/otio-program.ts`, listed in `format.md` 3.19. The reader's thrown codes are the `OtioProgramErrorCode` union in the same file. No other names are program codes.

**6. Legacy-reader compatibility: agent-run verification.** Whether a pre-change viewer opens a program archive safely is checked by `packages/relic-mcp/PATH.md` Check 9. The agent runs it before release. A failure blocks program archives until the new viewer or publisher is fixed and the check passes.

**Supersession register.** Earlier entries are annotated in place, not rewritten.

**2026-10-20 codec, effect, and browser boundaries:** scoped to the viewer and the server, annotated above.

**2026-10-20 residuals (professional codecs, unsupported transitions):** carry over to focus-only reasons, annotated above.

**2026-10-20 generic cover exception:** unchanged, annotated above.

**2026-11-09 boundary against WebCodecs and transcode pipelines:** retained for the viewer, scoped for the publisher renderer, annotated above.

**`viewer.md` 3.6 composition and normal-mode playback:** applied on 2026-11-10. Program-bearing archives in the available state use the program path, and the composition rules apply to legacy archives only.

**`publish.md` 4.8, no plaintext temporary file:** no conflict. Rendered output is held in memory and never written to disk, so 4.8 is unchanged and applies in full.

**Locked inputs.** `frame.md` and `preconditions.md` are unchanged. This decision adds a program for OpenTimelineIO only. It does not make general archives first-party rendered.


## 2026-11-11: Rolling evidence for scheduled audio recovery

Jason chose a rolling window for recovery clock calibration. At the confirming
read, every counted timestamp must be no more than 50 ms old. The evidence
must contain at least three advances spanning at least 30 ms, including a read
after the recovery request. The 20 ms audio gap limit is unchanged.
If playback already read the newest timestamp, a valid post-request re-read
confirms that timestamp once. It does not add another clock advance.

Devices whose output timestamps advance too slowly to satisfy those conditions
cannot use this recovery path. They stop with an error rather than treating
insufficient evidence as a successful recovery.

## 2026-11-11: Private shares

Authorized by Jason Waldrip on 2026-11-11. The build plan is `docs/plans/private-shares/README.md`. This entry records the decisions and the reversals. The plan holds the evidence.

- **What is built.** A private relic's link carries no key. Each version has its own content key, wrapped with HPKE (RFC 9180, DHKEM P-256) to each authorized reader's identity. The owner grants access after typing the requester's 32-character fingerprint. A grant wraps the content key and never re-encrypts the content. Revocation is a republish under a fresh key.
- **Settled choices.** Private mode is refused for a passkey that cannot produce WebAuthn PRF output. The regulated profile is the default for every private relic: no title, no cover, always expires, generic notification mail, and an access log. Wraps use P-256 ECDH. Every version of a private relic has a fresh content key.
- **Settled in plan section 10.** The private TTL default is 30 days, with a maximum of 365. The access log retention default is 6 years, and the owner can set it from 30 days to 10 years. Revocation stops serving the revoked identity immediately and deletes its wraps. The draft had let a revoked reader keep reading earlier versions. Identity replacement after losing every passkey is allowed under the first-passkey freshness rule with an email, and old grants stop working. The virtual-authenticator live probe runs against relik.link after deploy, using `+tag` addresses and ending with a hard delete, as the plan's decision 5 states. relic-mcp is published through CI after merge.
- **Corrections to the draft,** with evidence in plan section 2. A private URL has no fragment, so there is no version marker to refuse. Existing passkeys may not produce PRF output, so every new passkey requests PRF, and identity setup offers a replacement passkey before it refuses. The operative test is a PRF result at assertion, not a creation flag. An identity is a pair of random P-256 keypairs wrapped under a PRF-derived key, because WebCrypto cannot derive a P-256 public key from a scalar. relic-mcp wraps only to recipients that the owner identity signed, and it verifies them against the owner identity it pinned at device enrollment. PRF output never reaches the server. The usercontent origin may never sit under the RP ID. The draft's regulated title opt-out is dropped, and a non-empty title on a private relic is refused. The measurements are in `docs/knowledge/webauthn-prf-and-device-keys-measured.md`.
- **Reversals, recorded in `docs/frame.md`.** Identity now authorizes access to private relics, so "attribution, not authorization" applies to comments only. Per-relic grants are permissions on one relic each, and the no-permissions line keeps its team-features meaning. Private relics always expire. Public relics still have no mandatory TTL.
- **Decision 7, accepted.** Plan section 10 decision 7 erases expired private relics from storage at their TTL. The bucket rules in `deploy/terraform/modules/relic/resource.google_storage_bucket.relics.tf` remove a private relic's live objects one day after expiry, and access-log events at their `retainUntil`. Lifecycle deletes become soft-deleted, so the removal is from live storage and not immediate permanent erasure. The soft-delete retention is set per deployment (`soft_delete_retention_days`), and the repository does not set its value. The application's `customTime` writes belong to the server slice and are not verified on the design's base. Plan section 4.11 lists only the access-log rule, which the merged Terraform has since extended to private relic objects.
- **Key commitment, decided.** HPKE base mode does not authenticate the key it opens, so a service could choose the key a reader receives. Every seal now carries `key_commitment = hex(HKDF-SHA256(versionKey, empty salt, 'relic/key-commit/v1' || 0x00 || relic_id || u32be(version), 32))`. Every sealer computes it, and every opener refuses a key that does not match the signed seal before using it for decryption, comment keys, or re-wrapping. The server stores the commitment and cannot check it. This is the fix for the finding that the service could read and forge private comments through a substituted key.
- **Reader membership, decided.** A reader or device no longer has to appear in `seal.recipient_key_ids` to open a version. It is enough that the wrap is addressed to its own KEM key id and unwraps, since HPKE binds the relic id, the version and the recipient. A grantee added after a version was sealed can open it. The seal's recipient set still governs what the owner's browser and relic-mcp wrap at seal time.
- **Roster freshness, decided (PS-05).** Revocation and removal are facts the owner signs, not facts the service asserts. `/api/relics/{id}/recipients` and `/api/devices/{id}/context` return revoked grants and devices with their owner-signed revocation statements, and `recovery_statement`, the owner's latest signed designation, which is a removal when all three party fields are null. Clients honour a verified revocation permanently, pin the highest owner-signed designation `at`, and ignore unsigned `revoked` and epoch flags. An entry whose flag is invalid is skipped, not treated as fatal. relic-mcp persists this floor in `owner_seen` in its device-keys file. The browser keeps it in localStorage as ids and timestamps only, with no key material. Neither floor can know about a revocation it never received. On first contact, or where a service withholds both the revoked entry and its signed statement from a client that has never seen it, that revocation stays unknown to the client. This limit is by design, not fixed. An earlier draft said clients "refuse to go backwards" in general. That was too broad: the floor refuses to move back only over the owner-signed facts it has accepted.
- **Residuals, named rather than absorbed.**
  - At first open, a reader trusts the owner that the service reports, unless they compare the owner's fingerprint through another channel. After that first open, the viewer pins the owner for that relic.
  - The served viewer JavaScript is trusted, as it is for every relic. The checks that protect a private reader defend against a service that stores or fetches wrong bytes. They do not defend against a service that serves a different viewer.
  - A reader who loses every passkey forfeits owner actions on that identity's private relics. The recovery recipient the owner designates can still read them.
  - A version sealed between a recovery designation and its backfill can miss the new recipient. `GET /api/identity/relics?coverage=1` reports those gaps, and the dashboard repairs them.
  - Rolling back after private relics exist degrades their gating. The previous server mints their ciphertext and lists their comment authors to anyone with the URL, with no key exposure. Roll forward where possible.
  - Real providers' PRF behavior, WebKit and Gecko WebCrypto, distribution of the Secure Enclave helper, and production GCS `customTime` behavior are unproven until the post-production gate in plan section 7 runs.
  - Deleted private ciphertext, wraps and metadata stay recoverable by the operator under the soft-delete retention. The service never holds a content key, so the retained ciphertext alone discloses no plaintext, but the bytes are not gone.
  - PS-07 and PS2-09, uploads that are not erased. An upload that is never sealed, or is overwritten through a signed upload URL that still works after the seal (no `x-goog-if-generation-match`), carries no `customTime`, so the lifecycle rule does not erase it. The owner-session-only upload-grant reissue can overwrite an open version until it is sealed, so someone holding a stolen owner session can deny service to an open version. Both are open.
  - PS2-08, key squatting. KEM keys are first-come claims with no proof of possession of the private key. A discoverable key can be squatted, which is a denial of service. A pending device enrollment's KEM key is visible to anyone who holds the enrollment id.
  - PS2-10, owner bind by a leaked token. A leaked publish token lets its holder bind a passkey identity as the owner of a public relic that has no owner. That power is the same one the token already gives: republish and delete.
  - Same-user threat model. Secure Enclave keys have no access control beyond the process that holds them. Version keys sit in a 0600 `publish-state.json`. A process running as the same user can read them, and the harness environment is not isolated from the operator's `RELIC_DEVICE_KEYS` setting.
  - Loopback exception. A page served from localhost opened at top level may request the `localhost` relying-party id with PRF. This applies to development only.
  - Recovery lookup. A signed-in identity learns whether an address has an identity and receives its public keys. The lookup is rate-limited per viewer.
  - The revocation sweep runs before the revoked mark is set. This ordering is inert in practice: a key fetch refuses a revoked standing, and the publish path refuses keys that are not current.
  - PS-05, first contact. A client cannot see a revocation it never received, as described under roster freshness above.
- **Security review.** Two independent reviews of the private-shares build reported findings. The first review's identifiers are PS-01 to PS-11. The second review's identifiers are PS2-01 to PS2-12, and it reviewed the delta after the first fixes. Each identifier is kept so a reader can match it to the review record. The review record states each finding as suspected, from code tracing, not from running the code. Each fix below was written test-first against the real code path, and the full suite and the end-to-end path pass on the tip. That is not a claim that the build is free of defects.
  - Fixed: PS-01 (recovery repair verifies the owner-signed designation), PS-02 (self-fingerprint from an unlocked identity only), PS-03 (grant relic binding in the browser rekey), PS-04 (KEM key uniqueness across identities and devices, and the holder's role on requireRead), PS-05 (roster freshness, see above), PS-06 (republish refuses the policy a private relic forbids), PS-08 (device request nonce spent once), PS-09 (no raw-IP mint log on private relics, refusals included), PS-10 (designation interoperability on `/context` and `/recipients`), and the viewer's device certificate `not_after` check.
  - Fixed in the second round: PS2-01 (key commitment), PS2-02 (the browser keeps a floor of owner-signed facts), PS2-03 (coverage repair wraps only relics the unlocked identity owns), PS2-04 (revocation and removal travel as owner-signed statements, not by absence), PS2-05 (relic-mcp pins only owner-signed values, so service-asserted epochs and flags cannot brick publishing), PS2-06 (revocation and recovery changes move the owner epoch before the wrap sweep, so a concurrent seal undoes itself), PS2-07 (a sweep keeps a wrap that another current role still needs), PS2-11 (the proof harness never reads or writes the operator's relic-mcp files), and PS2-12 (these corrections).
  - Open by decision: PS-07 and PS2-09 (uploads that are not erased, and the overwrite denial of service), PS2-08 (KEM key squatting, with no proof of possession), PS2-10 (owner bind of a public relic by a leaked publish token). Each is described under the residuals above.
- **Test defects found by the end-to-end path.** The end-to-end proof `private-shares-path.ts` found three defects that the unit tests had missed. The dashboard and ready-view roots were detached by a render. A grantee could not open a version sealed before the grant. The owner could not open a republished version, because the relic version was passed as the envelope fragment version. Each is fixed with a regression test.
## 2026-11-11: Decisions are open only when the author asks

- Decided with Jason, in the moment: the band's Decisions control shows only on a relic whose author asked for decisions. Before this the control was on every relic published by a client that sent a share verifier, and read "not open yet" on older ones.
- `relic_publish` takes `decisions` (default `false`); `relic_republish` takes `decisions` and, when omitted, keeps what the relic had. Only an explicit `true` or `false` changes it. The grant and republish bodies carry it as `decisions`, a non-boolean is `400 invalid_publish_metadata`, and the row stores `decisionsOpen`.
- The list, options, and record routes refuse with `409 decision_unavailable` unless `decisionsOpen` is `true`, ahead of the proof check. The viewer already read that refusal as "closed" and now draws no control for it.
- The control is also not drawn while the list is loading or after a transient list failure, so a closed relic never flashes it. A reload recovers an open one.
- Relics published before this change have no `decisionsOpen` and stay closed until their author republishes with `decisions: true`. Decisions already recorded on them are not deleted and are not shown. The share verifier no longer implies a decision surface.

## 2026-11-12: The OpenTimelineIO path proves the live player on legacy archives

- Decided with Jason: `packages/relic-mcp/test/otio-path.ts` publishes a legacy archive, one with no program, for every stage that exercises the live player. That covers qualification, comments, focus, the decoder proofs, the revision stages, the state fixture and the coincident-comment scenario. A new publish of those fixtures carries a program, which the viewer plays or refuses as a whole, so it never reaches the live player.
- A new publish is still proven twice: by the focus-only publish check at the start of the path, and by `otio-program-path.ts`.
- The legacy publish helper records the relic in the MCP's publish state the way `publish()` does. Comment readback and republish then run against it by `relic_id`. A republish through the MCP writes a version with a program, and the revision stages assert the comment projections across those versions.
- The path had not run past its scheduled-audio stages on this branch. Run on a legacy archive, it found four defects in the branch, each fixed with the proof left as strict as it was:
  - At 320x900 a blocked preview's "Preview base media" button sat below the fold of its status panel. The zoom tools had taken a heading row and the audio timing notice had grown the diagnostics list. The zoom tools moved into the selection row, and the phone diagnostics list is capped at 7rem.
  - A comment mark hidden by its own concealment attribute stayed hidden for good. Opening a comment focuses its clip and hides the marks outside it, and those marks never came back. `concealMarks` now lifts that attribute from a self-subject mark before it measures.
  - A resize moved the reader's row out of the timeline, because the grid's width is rewritten on every resize and that turns the browser's scroll anchoring off. The view now holds the row at the top of the timeline viewport itself.
  - A RAM disk that failed to format or mount was left attached, because the cleanup required a volume name that diskutil reports only for a mounted volume.
- Raw `currentFrame` labels repeat on a loaded runner. The post-gain calibration and the post-gain comparison now authenticate coverage with the independent carrier when a capture has one, as the scheduled stages already did. A native capture has no carrier and keeps the raw labels.
- The path's focus stages go back to the composition before they focus a clip outside the focused one. A focused view draws only that clip, by design.

## 2026-11-13: The OpenTimelineIO proof splits into a blocking slice and a reported one

Three decisions by Jason on 2026-11-13, after no `verify` run on PR 155 had passed.

- **The legacy scheduled-audio stages run in their own job.** They are native compatibility, scheduled PCM at 48 kHz and 44.1 kHz, the 60 fps cold start, the restart during start, and the boundary fixture's audio captures. `otio-scheduled-audio.yml` runs them on every pull request and on the pushes that deploy, uploads their receipts, and blocks nothing. Every other stage of `otio-path.ts` stays in `verify.yml`, which gates a merge and a deploy.
- **An interruption the viewer itself reports reruns.** When nothing is injected by the proof and the viewer reports the interruption truthfully, the stage reruns at most three times and keeps the evidence of each attempt. A stage interrupted on every attempt fails.
- **The 50 ms p95 presentation budget is compared in display refreshes.** A frame held three refreshes (50.0 ms at 60 Hz) meets it, and four refreshes (66.7 ms) exceed it. The 100 ms maximum stays in raw milliseconds. The 350 ms startup and 20 ms audio budgets are unchanged.

One application of the second decision was made by the agent, not by Jason. The blocking slice's `native-playback` stage asserts that steady playback seeks on no more than 10% of frames. On a shared runner the viewer's native start failed twice on the first attempt in 2 of 8 lanes, and the viewer fell back to its seek cadence, the bounded fallback from 2026-10-25, with the clock still advancing. The stage now reruns under the same rule. If that reading of the decision is wrong, the stage goes back to failing on the first fallback.

Two product defects were found by the proof and fixed on the branch.

- A pause could show "Scheduled audio stopped: PCM stop deadline missed" on healthy playback. The scheduler read the output clock a second time before stopping each source, and a device callback between the reads refused a stop the first read had admitted. It now decides on the first read (`314a1b65`).
- A publish could end with an uncaught `write EPIPE` and leave a RAM disk attached. The tool runner wrote to a tool's standard input with no error listener. It now lets the exit code decide (`fb60b14f`).

What is proven, and where:

- The blocking slice passed in 6 of 6 lanes on GitHub's Linux runners at `c0ff0b37` (diagnostic run 43453480614): lint, typecheck, the unit tests the branch touched, the path slice (`OTIO_PATH_WITHOUT_SCHEDULED_AUDIO_OK`), the three-slot refusal and the load-progress path. One lane used the `native-playback` rerun once.
- The rendered program, its controls, the render jail, signal cleanup and the legacy reader check passed on macOS. `packages/relic-mcp/PATH.md` holds the commands, the revisions and what each one covers. The legacy reader check found that a viewer built before the program change opens a program archive exactly as it opens a legacy one.

What is not proven:

- The legacy scheduled-audio slice passed in 2 of 18 lanes on GitHub's Linux runners (runs 43447651105, 43450210844 and 43453480614). The others failed in different stages: the viewer reported an interruption of scheduled playback on every attempt, a healthy capture window failed, or a stage that withholds video did not reach the state it expects. Those stages hold a legacy archive's scheduled playback to millisecond budgets on a shared runner. This is the reported slice, and a red run of it is the expected state until that playback holds on a runner.
- Scheduled playback at 60 fps. The viewer falls back to native audio there, and the stage asserts the fallback.
- Speaker output. Every audio capture reads the renderer before the mixer and the device.
- Program rendering on Linux. The publisher renders only inside its macOS jail in this version, so a Linux publisher writes a focus-only archive, and the program proofs run on a Mac and are not in CI.
- `PATH.md` Check 8 as worded. The jail denies the network and confines writes to a private RAM volume, and its probe proves both. No probe inspects the profile for rendered bytes.

## 2026-11-19: Structured formats contract (PR A, slice A0)

- Cell and path anchors are new kinds in `spec/format.md` 3.13, with no format version bump. A cue comment uses the existing `time` kind, so no third kind is added.
- CSV, TSV, JSON, SRT and VTT stay class `code`. The structured view is chosen inside the class from the declared name, then the declared type. The bytes never change the route, which keeps every existing comment and suggestion on these files working.
- `notebook` is a renderable class at tier 2, routed only when the whole notebook parses as nbformat 4. Notebooks over 50 MiB are shown as text, with a notice.
- Structured views draw into a root that already holds the source view, so a file is never blank while a view loads or when a view cannot show it.
- A notebook's comparison uses its source text in code mode, because a comparison of rendered cells is not built yet.
- The MCP resolver keeps a `cell` or `path` comment in the thread with its location. It does not invent a resolution until the resolver slice lands.
- A notebook's cover is the generic title and format label, as a model's is. Its cells and outputs are the author's, and a cover is public.
- `RENDERABLE_CLASSES` now includes `notebook`. This supersedes the earlier statement in this file that it stays `{markdown, code, html, jsx, image, pdf}`, because Jason decided on 2026-11-19 that notebooks, spreadsheets and documents join the renderable classes. The taxonomy is now twelve classes in `RENDERER_CLASSES`, and the agreement test in `class-behaviour.test.ts` is driven from that list, so it covers the notebook without a change to the test.

## 2026-11-22: Side-by-side comparison for DOCX, EPUB and XLSX

The comparison design is in `docs/plans/version-compare/plan.md`, and section 9 of that plan records the decisions made after the mock. The product calls below are in force in this build. Each is cheap to change if it is wrong.

- **Spreadsheets compare by position.** A cell is matched by its A1 coordinate, so a row or column inserted early shifts every cell after it. Row alignment is separate work.
- **Images compare by presence only.** A DOCX or EPUB image counts as one block, at its place in the text. Its pixels are not compared, and the scope line says so.
- **DOCX headers and footers are excluded.** Page headers and footers are chrome, so the comparison leaves them out and the scope line says so.
- **Limits:** 16 MiB per version on each side, 2,000,000 cells per workbook version, 50,000 blocks per document version, 16 MiB of block text per version, and 3,000 block edits per pair (lowered from 5,000 after the security review: the worst case with periodic blocks took 4 to 6 s on the privileged thread at 5,000 edits and about 1 s at 3,000). Past a document's limit both versions are shown without outlines. Past a workbook's limit the readable version is shown on its own.
- **No comments or suggestions in compare panes.** Every other class already leaves them out of its comparison, and a comparison adds no surface for them.
- **A formula-only edit counts as changed.** A cell whose shown text is equal and whose formula differs is a change and counts in the Changes sidebar. The section 6 workbooks read "4 cells changed, 1 added, 1 removed." with a sidebar count of 9.
- **The readable version is the one shown.** When the older version cannot be shown, the newer one is shown and named. The reason names the version that failed.
- **A line break reads as a space.** `one<br>Line` is one block reading "one Line", so the words of a paragraph are not joined.
- **The title line needs both titles.** A book whose title is missing on one side shows no title line.
- **Byte-identical versions are answered first.** The identical-content sentence is shown, with the left version on its own, before any frame or worker starts.
- **No server change and no relic-mcp release.** The comparison runs in the viewer, on the same version loader as every other class.

## 2026-11-24: The access request mail names the requester, and the owner grants without a phone call

Owner decision, in the owner's words: the requester must always be named, the owner grants by clicking a link, and their public key (the fingerprint) is in the email; "I dont need a phone call. I just need ME to grant access."

- **Reversed:** private-share mail named no one (plan 4.14, `service.md` 8, `viewer.md` 6), and the owner typed a fingerprint the requester read out over a phone or video call before **Grant with passkey** enabled.
- **Now:** the request mail's subject and body name the requester's address and give their fingerprint. Its link, `/{id}?access=requests&grant={identity id}`, opens the owner's access panel with that request first. The panel shows the fingerprint and enables **Grant with passkey** at once. One passkey tap grants. A link click never grants by itself: the grant still needs the owner's session and passkey, because that tap is what wraps the version keys for the grantee.
- **Unchanged:** the request is a signed `access_request`, and the panel refuses to offer a grant for one that does not verify against the requester's keys. The grant statement still carries `fingerprint_typed`, now filled in by the panel from the computed value, and the service still refuses a grant whose fingerprint is not the grantee's. The activity, grant and key-replacement mails are unchanged. No mail names a relic's title or file.
- **Costs:** the phone call was an out-of-band check that the key the service holds is the person's. The fingerprint now comes from the same service the key does, so it no longer protects against a service that substitutes a key. The owner reads the requester's address in the mail, and a mailbox that holds that mail learns who asked. The requester's screen no longer tells them to call anyone.
- **Guard that remains:** the owner's page computes the fingerprint from the identity id and address the signed request verified against, and the service rejects a grant whose fingerprint does not match the grantee identity. A substituted request shows the substitute's own address and fingerprint, which the private-shares path proves in step 6.

## 2026-11-24: The product is spelled Relik wherever a person reads it

Owner decision: use the brand spelling "relik", not "relic", everywhere.

- **Changed:** every string a person reads in the viewer, the server (pages, emails, the policy, problem text), the MCP (tool descriptions and results) and the format package (load copy, errors), plus the PWA manifest, the sandbox title, the icon label, the package and marketplace descriptions, the README files, the skill's body, `PATH.md` and the spec. The word covers the noun too: a relic is now a relik, relics are reliks.
- **Unchanged, because software depends on the old spelling:** identifiers; package names (`relic-mcp`, `@relic/*`); tool names (`relic_publish`); API paths and cookie, storage and header names; protocol labels such as `relic/fp/v1`; log labels (`relic: ...`); the skill and plugin names. Renaming those would break installed clients and stored data and is a separate decision.
- **Not rewritten:** the dated plans, the earlier decision entries and the knowledge notes, which are records of what was said then.
- **Guard:** `packages/relic-viewer/test/brand-spelling.test.ts` parses every source and test file and fails on a string that spells the product `relic` as copy. It was shown failing on a planted violation.

## 2026-11-24: Live settings, and what the owner and the publisher may change after publishing

Owner decision: an owner can switch off suggested edits and other features on a relik that is already published, and can do it from the browser or from an agent. The plan, with the signing design that follows, is `docs/plans/signing/plan.md`.

- **Settings:** suggested edits, comments, decisions, signing, notification emails and lifetime. Each is one live row value the service reads on every request, so a change reaches every instance at once.
- **Who changes them:** the publisher through the publish token (`relic_settings`), and the owner in the browser with one passkey tap (an attested `relic_settings` statement that names exactly the fields changed). An owner identity can own a public relik for this purpose.
- **Reversed:** `frame.md` said passkeys grant no authority over public reliks to administer them, that per-relik permissions exist only on private reliks, and that a lifetime is set at publish time only. The owner identity now administers a public relik's settings, and a lifetime can change after publishing. This is still not a team feature: no groups, no org accounts.
- **What each switch does:** comments closed stops readers adding or editing comments (the publisher and the owner can still comment, and deleting and resolving still work). Signing off pauses open signing requests. Notifications off stops change-notice and comment mail, and never access-request, grant or key-replacement mail. Suggested edits off is enforced by the viewer and the MCP client only, because a suggestion is a comment the service cannot tell apart.
- **Lifetime:** private reliks always keep a lifetime, at most 365 days. Extending a private lifetime moves the erasure time of every object of that relik (a sweep, then the row update, then a second sweep, never earlier and never a deletion). Shortening ends access at the new time at once, and does not move erasure earlier.
- **Residuals, stated plainly:** a write that read the row before an update and lands after both sweeps can keep the earlier erasure time. The production `customTime` update has been proved against the fake store only.
- **Receipts on private reliks (phase 2, decided here):** because a private relik's key is wrapped to the reader's passkey identity, the served record is also a delivered record. It proves their key was handed over, not that a person read the file, which is the opened receipt. A public relik has no delivered record.

## 2026-11-25: Direct shares

The contract is `docs/plans/direct-share/plan.md`, sections 2 to 5. It builds on the 2026-11-11 private-shares entry and the 2026-11-24 access-request mail entry. The request path is unchanged, and the owner's passkey tap remains the only way a grant is made.

- **Share by address.** The owner enters addresses in Access and sees each registered address's fingerprint, computed locally. The owner picks sealed versions, with the current version locked on, and taps the passkey once. Each registered reader gets the listed versions and every later sealed version. A revoked reader can be shared with again. An existing live grant refuses the whole batch (D9). The owner's own address is refused, and the recovery holder can be shared with (D10).
- **Owner-only lookup, and its cost.** The relik lookup (`POST /api/relics/{id}/grants/lookup`) is available only to the current owner identity. It returns registration and standing for each address, so it is a registration oracle. The 2026-11-11 recovery lookup already tells any signed-in identity whether an address has an identity, so restricting the relik lookup to the owner does not remove that disclosure. Both lookups draw on one budget: 30 addresses per signed-in address per hour, plus 120 per IP per hour, per instance (plan 3.3A keys the budget by session address; D3 says per identity). Every address is charged before any check that depends on registration, so a refusal does not reveal which addresses are registered. Lookups write no log line, and no log line carries an address.
- **Direct grants are budgeted.** Each direct grant with no pending request, and each invitation, draws one unit from the direct-share budget of 60 per owner per hour, charged before the registration check. A grant that answers a pending request draws none.
- **One tap, per-grantee statements.** A grant attestation covers 1 to 20 statements, each a `grant` for one grantee (`privateShareMaxPerCall`). Each stored grant row serves its own grantee's statement, so every row verifies on its own (plan correction 4). The signing composer can grant the named signers for the request version under the signing-request tap (D1, option a). The owner identity that the tap unlocks signs each such grant. The request's tap commits to those grants, not a tap of their own (plan residual 5). If the request fails after the grants apply, the grants stay, and the response lists them.
- **Certificates and clients are unchanged.** A direct grant is an ordinary `grant` statement, so `/recipients`, certificates and installed relic-mcp verifiers see nothing new.
- **Mail and agents.** Each newly granted reader gets one email naming the owner and showing their own fingerprint, with no title, file name, link or key. Access mail ignores notification settings and the stop list, as grant mail already does. An agent cannot grant: `relic_share` returns a browser link (`grant_url`) with the addresses in its fragment, and a keyless draft. The addresses in that link can appear in the agent transcript and the address bar.
- **Residuals.** The fingerprints come from the same service that holds the keys, so they do not check that service against substitution (the 2026-11-24 residual). Mail to named addresses is bounded by budget, with no per-recipient opt-out. Re-sharing with a revoked reader replaces the revoked grant record. An existing reader must be revoked before they can be given earlier versions.

## 2026-11-25: Invitations for an address with no key

Owner decisions D12 to D21 are accepted as recommended in `docs/plans/direct-share/plan.md`, section 2, with the four settled invitation decisions there: an invitation is bound to its address, is used once, lasts 7 days by default (1 to 30 days, chosen by the owner), and its notice names the owner and nothing else. This entry amends the 2026-11-11 private-shares entry and the 2026-11-24 access-request mail entry, and builds on the direct-share entry above. The frame amendment that goes with it is in `docs/frame.md`, which names the three frame entries it amends.

- **Who can open it.** The invitee proves the invited address with the sign-in code or link. A leaked link alone opens nothing. The same address can reopen the invitation until it is claimed or expires. Claiming uses it up.
- **Creating one, D18 and D20.** In the Share section, an address with no key is invited in the same tap as the grants, with a lifetime picker that defaults to 7 days. This replaces the keyless draft in the panel (D11). The agent's keyless draft from `relic_share` stays. At most 50 invitations may be open per relik. Each one draws a unit from the lookup budget and a unit from the direct-share budget before the check that refuses an address that already has an identity (`identity_exists`), so a refusal cannot serve as a cheaper registration lookup. Opening, key fetch, mint and claim share 240 calls per IP per hour.
- **Delivery, D12 and D17.** Each invitation link is shown once on the owner's page and is never stored. The owner copies it or composes a draft in their own mailbox, because the link holds a key and Relik cannot send it. Relik emails the invitee a separate notice that names the owner, with no link, key, title or file name. A lost link is replaced by cancelling and inviting again. This amends the 2026-11-11 rule that a private link carries no fragment: an invitation link carries one, holding a temporary key. Relik still never sends or stores a key, and the owner always sends the link.
- **What the invitee can do, D13, D14 and D19.** Before claiming, the invitee can view and download the listed versions only. "Keep access" sets up or unlocks their identity, rewraps the listed version keys to it, and signs the claim with that identity. It adds no passkey tap beyond setup or unlock. The claim keeps access after the invitation expires, and lets the invitee comment and decide on the listed versions. It does not make them a signer, and it does not add them to any later seal. The owner gets a claim email and confirms with one passkey tap, which is an ordinary direct share, so later versions reach them. Accepted invitations count on the Access button.
- **Why a claim and a confirmation.** Plan correction 11: a grant-shaped row with an invitation statement would be something installed relic-mcp and browser verifiers cannot parse, and would block republish, rekey and signing on that relik. So invitations and claims stay out of `/recipients`, and only the owner's ordinary grant reaches later versions. The other safe option was no claim (C). The owner chose a claim with confirmation (D13, option a).
- **Cancelling and removing, D15 and D16.** The owner's session cancels an open invitation, or removes an accepted invitee, without a passkey or a rekey, because neither grants anything. Revoking another reader leaves open invitations alone, since they cover only their listed versions, whose keys the remaining readers keep. Revoking a confirmed reader is an ordinary revocation.
- **Receipts, D21.** A key fetch through an invitation writes no delivered receipt. The owner's access log records the fetch with the address. Normal receipts apply after the claim.
- **Reversed.** Under 2026-11-11 and 2026-11-24, a private relik's link carried no key, and the owner acted only on a request. An invitation link now carries a temporary key, and the owner always sends it from their own mailbox. Relik's own mail still never carries a key.
- **Costs the owner accepts (residuals 11 to 17).** Until a claim, anyone who controls both the link and the invited mailbox can read the listed versions and can claim them for an identity they register. Relik can read neither the invitation key nor the file. It does learn the invited address, the versions, the expiry and each key fetch, and the owner's mailbox and mail provider see each link. Expiry refuses access at once. Lifecycle erases the row and its wraps a day later, and soft-delete retention keeps a recoverable copy after that. A claim outlives the invitation, and keys already opened cannot be recalled. Until confirmed, a claimant receives no later version and is absent from Shared with you. A lost link cannot be shown again. Reloading the invitation page loses the key, so the invitee reopens the link from the email.

## 2026-11-25: Grant coverage and atomic invitation claims

The grant-race correction changes storage and authorization, not the direct-share wire format or the owner's invitation decisions above. `docs/spec/service.md` sections 10.4 and 10.9 describe the current contract.

- A grant covers its selected versions and later versions. Reads, coverage reports and backfill use that same rule, regardless of a wrap's source. Grant wraps carry the proposed commit epoch. `putWrap` is create-only and `replaceWrapIf` replaces an older wrap under a generation check. Failed grant rollback never deletes shared wrap objects; it removes or restores only grant rows still owned by that attestation and removes invitations created by the failed call.
- An invitation compare-and-swap stores the signed claim and its claimant wraps together in the invitation row. The per-identity index only points to invitation ids; a failed or revoked claim cannot authorize access through an index entry. A single identity may claim more than one invitation.
- Confirmation keeps the claimed invitation, so a narrower grant cannot discard already claimed versions. Cancellation clears the invitation's wraps. Grant revocation marks the grant, then atomically advances the relik epoch and writes the address's `accessFence` as `{epoch, nonce}`. A matching fence nonce after a lost response preserves the mark. Regrant writes a new fence in its epoch commit, keeping older claims fenced. Best-effort wrap sweeps use `deleteWrapIf` with a generation check and remove only wraps at or before the captured epoch.
- Claimed or previously claimed invitation rows and claim indexes follow the relik lifetime. Never-claimed invitations follow their own expiry. Version deletion strips both kinds of invitation wraps; relik deletion removes invitations and indexes.
- Residuals include the grant-row/epoch crash window, a lost grant commit response that rolls back rows even if the commit landed (fail closed), identity replacement during claim, leftover unauthorized grant wraps, and denial of service from bad backfill bytes inserted with a stolen owner session. A crash after revocation commits but before its wrap sweep leaves wraps that serve nothing under the revoked grant until regrant, version deletion or relik deletion. Concurrent completion of the same version remains a separate seal race.

## 2026-11-26: Regrant wraps survive concurrent sweeps

The `replaceWrapIf` and no-wrap-deletion sentences in the 2026-11-25 grant coverage decision are superseded. `ensureWrap` creates a missing wrap, replaces an older one under a generation check, and keeps a wrap at the same or a newer epoch. A sweep that removes the old wrap during that operation makes it retry the create. Retries are bounded; exhaustion fails the grant rather than returning success without a wrap. Each GCS write reads the relik row for its erasure time and refuses if that read finds no row. A batch with grants checks the row and tombstone after its writes and removes only its ordinary wrap pairs on a version or relik marked deleted. The post-write check and epoch commit both refuse a deleted version in any grant or invitation in that batch, and rollback removes its created invitations. The access-epoch commit and sweep cutoffs are unchanged.

The row check and wrap write are not atomic across GCS objects. A write delayed across a delete can land after its sweep; if the grant process dies or a storage operation fails before the post-write check or cleanup, an unservable wrap can remain until relik deletion or lifecycle erasure. The lifetime extension race described in `docs/spec/service.md` section 11 also remains.

## 2026-11-27: Scrubbed error reports and public fixes

The service and viewer report uncaught errors automatically. The relic-mcp client reports only when its user opts in with `RELIC_ERROR_REPORTS=1`. A strict allowlist excludes content, keys, fragments, relik IDs, email and IP addresses, user file names, URLs, error messages and other free text from reports. Viewer revisions and asset names are checked against the running server; the issue filer checks MCP versions against releases. A hostile client can still choose any valid allowlisted values.

The service writes structured reports to logs, without a GitHub credential. A scheduled filer may publish them as public issues, and an automated agent may propose a fix for a person to review. Report logs are retained for 30 days; a public issue stays until deleted. The report request is still in ordinary request logs with the sender's IP, so it can be matched by time and address. Counts are lower bounds because aggregation flushes on later requests and runs no timers.

## 2026-12-29: Public copies, and the service holds a key for them

This reverses the rule that the operator never holds a decryption key, for one kind of relik only. The owner of a private relik, or of a link relik with a bound owner, can re-encrypt one version in the browser with one passkey tap. The service holds the new key, wrapped by a cloud key service, so `/{id}` opens with no fragment and the operator can read that copy. The original's key never leaves the owner's browser. Agents and the MCP server cannot make copies.

The wire name is `public_copy`; readers see "public relik". The old meaning of "public relik" (the key is in the fragment) is now "link relik" in words people read. Wire values and identifiers are unchanged.

A copy has no open limit: it never consumes the download cap, which would otherwise kill a public page at 200 opens. It opens to everyone once the post-deploy checks pass; until then `RELIC_PUBLIC_COPIES` is off or names one address.

The costs accepted: the operator, and anyone who controls the runtime account or running code, can read a copy. Its title and cover, both off by default, are readable by anyone, and a saved link preview cannot be recalled. Destroying a key is not erasure: storage soft-delete keeps the deleted wrapped key and ciphertext restorable for 7 days. Expiry of a copy refuses at once but erases later, through the bucket lifecycle. Removing or expiring the original removes its copies; a takedown of a copy does not remove the original.

## 2026-12-29: Publishing needs a verified owner

Jason Waldrip: "In order to publish, require a passkey and designate them as an owner", and "cannot publish a relik without passkey or some other form of id verification".

This reverses the rule that publishing stays anonymous and that the publish token alone authorizes a republish (`docs/frame.md`, Non-goals). Reading is unchanged: opening, commenting on and deciding on existing relics work as before. The plan is `docs/plans/owned-publish/plan.md`.

- **Enforcement** is always on: the server boots requiring it, and refuses to start in production otherwise. A publish or republish without verified identity is refused. It first shipped behind `RELIC_PUBLISH_IDENTITY`, which was removed once `required` was live.
- **Evidence** is a signature from an approved device (MCP), or a signed-in browser session from the service origin (web). Any verified session counts, including an email code, so a passkey is not the only form. A passkey tap on every web publish was rejected.
- **Owner representation.** An approved device, or a session whose address has an identity, records that identity as owner. A session with no identity records the address (`ownerAddress`): that person is the owner of record but cannot change settings, sign or delete until they register a passkey that can derive an identity, which then claims those relics.
- **Who may republish** with a valid token: the current owner; anyone verified, when the relic has no owner (this binds them); the device or session whose address matches `ownerAddress`; and, for a link relic only, a new identity at the address of a retired one. Anyone else gets `owner_required`. The other owner is never named.
- **Private relics** keep their existing publish checks; a private republish now also needs the device signature.

Costs accepted: the operator now learns the verified address of who published each new relic; a machine needs a one-time approval before its first publish, and each CI host needs an approved device file (`RELIC_DEVICE_KEYS`); someone else holding a copied publish token can no longer update an owned relic; and clients older than relic-mcp 0.26.1 stop publishing once the flag is `required`. Open for counsel, not blocking: whether holding publisher addresses brings the DSA Article 17 statement-of-reasons duty into play (`docs/design/operations.md`, section 7, question 11).

## 2026-12-29: Shared state reopens the exit from the frame

Signed-in readers can save values that everyone who opens a relik sees: Markdown task ticks, named HTML fields, and values a page saves by name. The plan is `docs/plans/shared-state/plan.md`, and Jason accepted its four product defaults on 2026-12-29.

This reverses an earlier position: a rendered HTML or JSX page could send nothing (`docs/frame.md`). It can now send what a consenting reader enters, through the viewer. The sandboxed marker therefore changes from "Runs author code, isolated" (the 2026-08-18 entry and its route table above) to **"Runs author code, saves if you agree"**. A public copy saves nothing and keeps "Runs author code, isolated".

- **The service stores ciphertext under opaque slots.** It does see who saved, when, on which version, which slot, and sizes. It could roll a value back to an older one; this is accepted.
- **Attribution is visible to everyone.** The saver's email address is returned to anyone who can open the relik, signed in or not.
- **Consent for HTML and JSX** is asked in Relik's own bar and remembered per relik and version. Markdown needs none, because the click is the act.
- **The gesture gate** accepts a change from a page only while the viewer reports user activation, plus one resend within five seconds of a conflict on a non-text value. It does not stop page code from saving something else inside that window.
- **The comments switch also closes saving** for everyone but the owner. A separate switch would change the signed settings statement.
- **Existing HTML reliks with forms start offering to save**, since nothing is sent without consent.
- **A publisher's changed `[ ]` or `[x]`** beats a saved tick for that item only.
- **Latest value and who saved it** is all that is kept. No history.

## 2026-12-30: Sharing links

Authorized by Jason Waldrip on 2026-12-30. The build plan is `docs/plans/sharing-links/plan.md`, which holds the contracts and the evidence. This entry records the decisions and what they reverse in "Private shares" below. Server and clients ship with `RELIC_SHARING_LINKS` (empty) and `RELIC_LINK_PUBLISH` (`allowed`) off by default.

- **Decided.** Every new relik is private to the owner's passkey. A link is its own revocable grant at view, comment or edit; the content key never appears in it. Making a relik public makes a separate public copy. Agents make view or comment links when asked; edit links are made only by the owner in the browser. Existing link reliks keep working unchanged.
- **Reversed: the forced private profile.** Private reliks were regulated: no title, no cover, always expiring. A new private relik now has no expiry unless one is set, and `link_preview` opts a title and cover into link previews. A client that sends neither `lifetime` nor `ttl_days` still gets 30 days.
- **Reversed: session-only web publishing.** An owner offered sharing publishes from `/publish` only with a passkey that returns PRF output. An email-code session alone no longer publishes, and `RELIC_LINK_PUBLISH=refused` closes new key-in-URL publishes from every client.
- **Reversed: private links carrying no key.** The relik's own URL still has no fragment. A share link is `/{id}#s1<22 chars>`: a link secret from which the link ID, the proof sent to the server and the key that opens the link's wraps are derived. The server stores only the proof's hash and never receives the secret.
- **Limits.** Turning a link off refuses its next request; it cannot recall what was already read, and a download URL already issued works for up to 15 minutes. Levels are enforced by the server, since every reader holds the content key. Making a link is not proof a person asked for it: machine-made links are labelled with the machine.
- **Editing.** A person with `edit` access, by the owner's level on them or by joining an edit link, signs in, sets up a passkey and uploads a new version from the browser; the owner has the same button. Editors see who has access, since their browser wraps the new key to everyone. Agents do not publish as editors. A machine-made link never becomes an edit link.
- **Proof.** `packages/relic-mcp/test/link-sharing-path.ts` runs the reader, level, revocation, republish, editor upload, old-link and outdated-client cases against the real server, the built relic-mcp and a headless browser.

## 2026-12-30: Relik emails links from Access

Jason Waldrip asked for one place to manage a private relik's access, and for Access to send the emails itself: "access should send emails, no reason why we need to paste it into our own systems". He chose to have Relik send the link over drafting it in the owner's own mail.

- **Decided.** Access is the only place a private relik is shared from. The band loses Share on every private relik, and Copy link for the owner. Public copies move there from Settings. Link reliks have no Access panel, so they keep Share, Copy link and public copies where they were.
- **Reversed: Relik mail never carries a key.** The 2026-11-25 entry said Relik cannot send an invitation link and that its mail never carries a key. Relik emails a share link when the owner presses Send, and an invitation as soon as the owner makes it. Relik and its mail provider see the link while sending. Relik keeps neither the secret nor the message. An owner who does not want that makes a share link and copies it: inviting always emails.
- **Removed: the invitation notice.** Inviting used to email the invitee that a link would come separately. One email now carries the invitation and its link, and inviting sends it in the same action.
- **Bounds.** Owner's session only, 60 addresses an hour per owner, a fixed message, and a secret that must open the named live link. The request has no URL field, so the route cannot send anything else.
- **Cost.** A compromised service could read a link while sending it. A copied share link never gives it that chance. `/policy` and `docs/spec/service.md` 10.11 say so.

## 2026-12-31: An authorized browser acts as the owner

Authorized by Jason Waldrip on 2026-12-31. He asked: "I need a way for tern and other browsers that dont support passkeys to access my private repos [reliks] ... via url with #...key or qr code". His answers: a QR code, plus a sign-in through the relik MCP that needs nobody to touch anything; an authorized browser "Authorizes as me the owner", which is every owner action, stamps and signing included; and it lasts until removed. The build plan is `docs/plans/authorized-browsers/plan.md`, which holds the contracts and the threat model. `RELIC_AUTHORIZED_BROWSERS` gates it: empty is off, otherwise an address list or `all`.

- **Decided.** A browser makes its own non-extractable signing and ECDH keys. The owner approves it once, with a passkey tap on a device that has one, with another authorized browser, or from a machine the owner allowed. The owner's identity bundle is sealed to the browser's key and kept on the server. The browser's signature then stands where a passkey assertion would. It signs in with its key, with no email, opens what the owner can open, and takes every owner action. The owner is emailed whenever a browser is added or a machine is allowed to authorize browsers.
- **Decided: the signing sentence.** A document signed in an authorized browser is signed against the words he approved: "I agree to sign this document electronically. My approval in this authorized browser is my signature on this exact version." It is consent `relic/sign-consent/v2`, and a certificate holding such an approval is `relic/signing-certificate/v2`.
- **Reversed: stamps need a passkey, so an agent cannot approve** (2026-10-24, "Decisions are a deliberate stamp"). An authorized browser records decisions. The cost: an agent that drives one can approve or reject as the owner, including approvals Backlot treats as permission to spend. Each decision says `confirmed_by: passkey` or `authorized_browser`, and relic-mcp releases from before this entry do not show it.
- **Reversed: owner actions need a passkey tap** (2026-11-11 private shares, 2026-11-24 live settings, 2026-12-29 public copies, and the entries after them). Grants, revocations, deletion, settings, links, public copies, device approvals and signing requests work from an authorized browser, after a confirm step on the page and no tap. The cost: whoever can use that browser can do all of them.
- **Reversed: identity keys open only under a passkey's PRF output.** A copy of the bundle is also sealed to each authorized browser, and to each machine allowed to authorize browsers. The cost: script served by the service can use the identity's keys in an authorized browser with no tap.
- **Reversed: sign-in is by link, code or passkey.** An authorized browser is a fourth way. Its session cannot add a passkey or replace the identity.
- **Reversed: a machine cannot grant, decide or delete.** A machine allowed to authorize browsers can authorize one that does. The cost: whoever steals that machine's device key can do the same from anywhere, and can open the identity keys, until the owner revokes the machine. The allowance is separate from approving a machine to publish, and is made again when a machine key is renewed.
- **Reversed: a document signature is a passkey assertion** (2026-11-24 signing). It may be an authorized browser's signature. Verifiers from before v2 refuse such a certificate and never report it as passkey-verified.
- **What stays.** Creating or replacing an identity and adding a passkey need a passkey. No tool records a decision or a signature. A public relik's readers and other people's passkeys are unchanged.
- **Removal, and its limits.** The owner removes a browser on the dashboard and its next request is refused. The same tap removes the browsers it authorized, revokes the machines it approved, and withdraws the machine allowances it granted. Revoking a machine removes the browsers it authorized. Nothing recalls a file already opened, or a download URL already issued (up to 15 minutes). Identity keys copied out of a page or a machine before removal can still open wraps; the service refuses owner actions signed with them alone. The cure is replacing the identity, which gives up owner actions on existing private reliks.
- **Accepted: a program on the Mac can finish the machine flow.** The loopback listener's header checks stop a web page's script and a rebound host name, not a plain HTTP client. A process that can run commands on the Mac, an agent included, can open the address `relic_authorize_browser` returns and complete the flow with an enrollment of its own. Accepted because such a process can already use the machine key, which the allowance trusts to do exactly this.
- **Link reliks and browser signers.** Nothing in a certificate ties a signer's address on a link relik to the identity that certified their browser, so the offline verifier never calls such a certificate valid. Signing still works there, the service still records and completes it, and the file still shows every signature intact. A passkey signer's address is no better bound by the file; that stays the trust-on-first-use it was.
- **Turning it off.** With the gate off for an address, enrollment approval, machine allowances, browser sign-in and browser signatures are refused and browser sessions stop. Listing and removal still work.
- **Proof.** `packages/relic-mcp/test/authorized-browser-path.ts` is the end-to-end test, in headless Chrome. It cannot show that Tern keeps the browser's keys across restarts or completes the loopback return; both stay unverified until tried in Tern.
