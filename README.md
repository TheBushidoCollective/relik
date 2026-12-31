# Relik

[![Net CI time saved in this repository over the last 30 days](https://metrics.stoop.build/b/jbdskx5cbxece7dxjyscuph7bd.svg)](https://reports.stoop.build/TheBushidoCollective/relik)

Zero-knowledge publishing for agent output. Your coding agent encrypts a file on your machine, uploads only ciphertext, and hands you a link. For a link relik and a private relik, the service never receives the key. Public reliks are the exception: the service holds their keys and can read them. Both private and public reliks are covered below.

A link relik's link carries its key in the fragment:

```
https://relik.link/{id}#{secret}
```

For a link relik, the fragment is never sent to a server, so the operator holds ciphertext and nothing that opens it. A recipient's browser fetches the ciphertext, decrypts it locally, and renders it by type.

## Public reliks

The owner of a private relik, or of a link relik they own, can make a public copy of one version in the browser, with one passkey tap or one confirmation in a browser they authorized. The result is a public relik: `https://relik.link/{id}`, which opens for anyone, signed out, with no fragment. The browser re-encrypts the version under a fresh key and sends that key to the service, which stores it wrapped by a cloud key service and hands it to every browser that opens the link. **The operator can read a public relik.** The original's key never leaves the owner's browser, so the original, its comments and its signatures stay unreadable.

A public relik's title and cover are off unless the owner turns them on, and both are readable without the key. It asks search engines not to index it unless the owner turns indexing on. It has no limit on opens and takes no comments, decisions, signing or republishing. The owner can revoke it, and removing, expiring or taking down the original (or that version) removes it, after which it stops opening. Storage soft-delete keeps the deleted wrapped key and ciphertext restorable by the operator for 7 days, so this is not immediate erasure. No MCP tool makes public copies, though an agent that drives an authorized browser can.

## Private reliks

A private relik's link has no fragment: `https://relik.link/{id}`. Each version's content key is wrapped separately to each reader's identity, and each wrap opens only with that reader's passkey, or in a browser that reader authorized. The owner is emailed who asked, with their fingerprint and a link, and grants access per relik with one passkey tap or one confirmation in an authorized browser. Revoking a reader stops the service serving them at once, and the current content is republished under a fresh key. Private reliks carry no title or cover, always expire, send generic notification mail (the access request email names the requester), and keep an access log. Their trade is stated plainly: the service holds requesters' and grantees' email addresses, their public keys, signed grant and revocation records, and the access log, so the operator learns who was let in and when. The operator still cannot read the content, unless the owner makes a public copy of a version, which the operator can read. Expired private reliks are removed from live storage one day after expiry, but deleted copies stay restorable by the operator under the bucket's soft-delete retention, so this is not immediate permanent erasure. Private mode needs a passkey whose provider supports the WebAuthn PRF extension. A browser that cannot use a passkey, such as Tern, can be authorized once to act as the owner until removed; see [Authorized browsers](#authorized-browsers). The disclosure in [`docs/spec/service.md`](docs/spec/service.md) section 5 has the full statement.

## Authorized browsers

A browser with no passkey can be authorized to act as you, where the service offers it for your address. Choose "Authorize this browser" there, scan the QR code (or open its link) on a device that has your passkey, and tap once. On a machine you have allowed from your dashboard, an agent can instead call `relic_authorize_browser` and open the address it returns, with nothing to tap.

An authorized browser is you: it signs in without email, opens your private reliks, shares, deletes, approves, rejects and signs documents, until you remove it under Browsers on your dashboard. Anything that can drive that browser can do the same, an agent included. A machine you allow can authorize browsers, so whoever holds its device key can act as you until you revoke it. `/policy` and [`docs/plans/authorized-browsers/plan.md`](docs/plans/authorized-browsers/plan.md) have the full statement.

## Saved values

A signed-in reader can tick a `- [ ]` item in a Markdown relik, fill a named field in an HTML one, or use a control built on `useRelikState` in a JSX one, and everyone who opens the link sees it. The values survive a republish where the item, field or key still exists, and `relic_read_state` reads them back. Values are encrypted in the browser with a key derived from the relik's key, so the service stores ciphertext.

**A saver's email address is visible to everyone who can open the relik**, along with the time and version. The service sees the same three, an opaque slot per value and its size. The publisher and every reader can read what is saved. An HTML or JSX page's own code chooses what gets saved, including anything typed in it, so it saves nothing until the reader agrees in Relik's own bar; after that its code can save something other than what the reader did, within about five seconds of a click or key press. If someone else saved the same checkbox or menu first, the change is sent once more, which from such a page can happen within five seconds without another click. Text fields ask before overwriting. See `/policy` and [`docs/plans/shared-state/plan.md`](docs/plans/shared-state/plan.md).

## What is honest about the claim

The JavaScript that performs the decryption, and on `/publish` the encryption
of a file you drop there, is served by the same party the zero-knowledge claim
is made against, and that party could serve different
JavaScript tomorrow. This is a statement about operator intent, not a property
a recipient can verify. Anyone claiming otherwise for a service of this shape
is overclaiming.

For a link relik, the publish tool returns the full URL including the fragment, because handing you a usable link is the product. **The key therefore enters your model's context and your session transcript on every link publish.** Zero-knowledge holds against the Relik operator. It does not hold against your model provider or whoever stores your transcripts, and that is structural rather than a defect on a schedule. A private relik's publish output carries no key. Its device keys stay on this machine, in the Secure Enclave where it is available and in an owner-only file otherwise.

Drop a file on `/publish`, the homepage or a relik page, or use Upload in the top bar. Before publishing, choose the encrypted filename, lifetime and decision settings; ZIP files can be expanded into folders. For a link relik, the title and an optional preview image are unencrypted. For a private relik, the link holds no key and access requires an authorized passkey or authorized browser. Link reliks published in the browser cannot be republished at the same link because the browser does not keep the publish token. Publishing in the browser needs a signed-in session, and the signed-in person is recorded as the relik's owner. Nothing about your file is sent until you confirm. Reading needs no account.

The browser holds decrypted content in a browser-managed Blob. The browser
may keep that plaintext in memory or temporary disk, and the operating system
may swap memory to disk. Downloading writes plaintext to a file. Relik cannot
guarantee that the plaintext never touches disk or is erased on close.

Rendered content is not inert. A relik that renders as HTML or JSX runs its
author's code in a sandboxed frame whose policy permits no remote source, so
the code cannot make outbound HTTP, WebSocket, or worker requests, and a page
that expects external images, fonts, or scripts renders without them. Because
browsers do not enforce Content-Security-Policy over WebRTC ICE candidate
gathering, the frame bootstrap installs a tested deny-list inside the frame's
JavaScript realm: it neutralizes WebRTC constructors across the global prototype
chain and blocks nested browsing context creation (iframe, frame, object, embed,
portal) to prevent UDP STUN candidate gathering. This is defense in depth
alongside the opaque sandbox, not an architectural impossibility. Future browser
APIs or parser entry points could reopen egress channels before we patch them,
and the containment costs relik capabilities: nested frames and workers in HTML
and JSX reliks are denied. One thing does leave a rendered page: saved values,
which Relik carries for a signed-in reader who has agreed (above), so the taskbar
reads "Runs author code, saves if you agree". The sandbox keeps rendered content away from the
decryption key. For a link relik that key never leaves the link and your
browser; a public relik's key comes from the service. The isolation is
about network reach, not safety: the code runs in your browser, can use your
CPU, and can render whatever it wants. The viewer says so on the page before the
content renders, and so does `/policy`.

The viewer renders Markdown, code, text, images including SVG, PDFs, and 3D
models from STL, OBJ and 3MF files. CSV and TSV open as sortable tables, JSON as
a collapsible tree, SRT and VTT as cue lists, and Jupyter notebooks with their
outputs. It also plays audio, video, and OpenTimelineIO timelines (`.otiod`
directories packaged as `.otioz`, or `.otioz` archives). HTML and JSX render
in a sandboxed frame. OBJ materials and external resources are not loaded. A
3MF shows its build in millimetres, with base material, color group and Bambu
Studio, OrcaSlicer or PrusaSlicer filament colors. Painted triangles and
textures are not drawn.
General archives and other binaries remain download-only. Unencrypted
first-screen previews are skipped for models and OpenTimelineIO timelines.

The plaintext limit is 500 MiB (524,288,000 bytes) per version. For a file
larger than 100 MiB, the viewer authenticates its envelope and asks before a
full-file fetch. The initial request needs a mint and reads record 0; buffering
can transfer additional bytes. The 200-mint limit is shared across versions.

Code and plain text larger than 100 MiB open as a windowed source view of the
whole file. Larger Markdown, HTML, and JSX also use that source view rather
than rendering or executing the full document. Original bytes remain
downloadable.

OTIO archives and aggregate expanded data can reach 500 MiB, subject to
separate 100 MiB limits on inflated ZIP data and timeline documents, and a
16 MiB ZIP directory limit. STL and OBJ preview retains its 16 MiB,
250,000-triangle, 500,000-source-vertex, and 1,024-vertices-per-face limits.
3MF preview admits a 32 MiB package, 192 MiB of unzipped XML, 2,000,000
distinct triangles, 3,000,000 vertices and 16,000,000 placed triangles. Larger
models remain downloadable.

OTIO comment rows show the sealed revision, rational range and stable track ID
with the feedback, distinguishing same-named tracks. Native reader screenshots,
measurements and interaction results are recorded in
[`docs/plans/otio/proof/native-interactions.json`](docs/plans/otio/proof/native-interactions.json).

Select a timeline clip or other element to focus its preview and attach
feedback to that item. Use Back to composition to restore the full timeline
playback.
Drag the divider between the player and timeline to change how much space each
gets. The divider also supports keyboard adjustment.

`/policy` states the whole trade: the telemetry, the optional plaintext title,
the per-relic cover image raster stored in the clear for unfurl cards
(rendered by default and declined with `cover: false`, with generic cards for
OpenTimelineIO), and what the operator learns. The frame conditions the
telemetry on that statement being readable before anybody publishes.

## The packages

| Package | What it is |
|---|---|
| `@relic/format` | The wire format. RFC 8188 `aes128gcm` framing around an envelope that lives inside the encrypted stream. Imported by both ends so the encryptor and the decryptor cannot drift apart. The private-share statements and key wraps live in its `private` subpath. |
| `@relic/server` | The app server. Grants, mints, the abuse surface, delete-by-id, private-share access checks and the access log, and the published disclosure. Never handles relik bytes on either leg. |
| `relic-mcp` | The local MCP server, published to npm. Holds the key, encrypts in process, returns no script, and persists the key and publish token that republish needs. For private reliks it also keeps a device key on this machine. |
| `@relic/viewer` | The PWA. Decrypts in the browser and renders by type under a taskbar. Private reliks open after a passkey check. `/publish` encrypts a dropped file in the page and uploads it. |

## Running it

```bash
mise install          # bun, biome, node, pinned in mise.toml
bun install
bun run verify        # lint, typecheck, and the full suite
bun run --filter '@relic/server' dev
```

The server refuses to start on memory storage when `NODE_ENV=production`. In
development it warns and continues, because a service that silently serves
from memory looks healthy, accepts publishes, and loses every relik on
restart.

### Configuration

| Variable | Meaning |
|---|---|
| `RELIC_SERVICE_ORIGIN` | The API and the PWA shell. |
| `RELIC_USERCONTENT_ORIGIN` | Where untrusted HTML renders. A **different registrable domain**, never a subdomain. |
| `RELIC_GCS_BUCKET`, `RELIC_GCS_CLIENT_EMAIL`, `RELIC_GCS_PRIVATE_KEY` | Service account for V4 signed URLs. |
| `RELIC_OPERATOR_TOKENS` | `name:secret` pairs. Per-operator, because every delete writes an audit record naming one. |
| `RELIC_KILL_SWITCH` | Refuses every mint and every publish. |
| `RELIC_AUTHORIZED_BROWSERS` | Who may authorize a browser and use one: empty is nobody, a comma-separated address list, or `all`. Listing and removing browsers work either way. |

## Connecting the MCP server

Relik exposes `relic_publish`, which takes a filesystem path (and optional
`title` and `cover` arguments for link unfurls) and never inline content.
Standard OpenTimelineIO directories (`.otiod`) are automatically packaged into
standard `.otioz` archives for native in-browser timeline viewing while
preserving the directory path as source identity; arbitrary directories are
refused. `relic_describe_client` explains what the client does with your file
without reading it or contacting anything.

Publishing needs a verified owner once the service requires it, and the hosted
service will. A machine needs one approval, once:

1. Call `relic_enroll_device` and open the link it returns.
2. Sign in, set up your passkey if asked, type the device fingerprint and
   approve.
3. Call `relic_confirm_device` with the owner fingerprint shown.

After that, publishing and republishing take no prompt, and the relik appears
under your dashboard. Use `relic-mcp` 0.26.1 or later. CI and other unattended
hosts need an approved device file, supplied through `RELIC_DEVICE_KEYS`. The
service stores the verified address or identity of who published each new relik.
A deployment of your own enforces this too.

It also exposes `relic_republish`, which posts a new version of a file to an
existing relik's URL. It takes the relik id and a path (with an optional
`title` to replace or clear the card title, an optional `cover` argument to
replace or clear the cover image, and an optional `notify` flag to control change
notices, defaulting to true); the publish token is never an argument and
never printed, because the client stored it beside the relik's key at first
publish and reads it back from there. Each new version emails a change notice to
commenters and shared addresses unless `notify: false` is passed. At most one
email per person per relik per 10 minutes is sent, and one stop link stops
every email about that relik. The server issued that token once and keeps only
its hash, so the machine that published is the only machine that can
republish: lose that state and nobody, the operator
included, can authorize another version. Opening the link always serves the
current version, and the download cap is shared across all versions. A relik
taken down for abuse refuses every future version whatever token is presented,
because a takedown an abuser could out-publish would not be a takedown. Where
publishing requires an owner, the token alone is not enough: an owned relik takes
a new version only from its owner.

`relic_share` sends a relik this machine published to named people. It registers
up to 20 email addresses with the service for change and comment notices,
and returns a ready share email and mailto link to draft in the sharer's own
mailbox so the key never leaves the client. Addresses are stored in the clear by
the service, linked to the relik id. A new comment emails everyone on the list
except the author, naming the commenter's address (or 'The publisher'). At most
one email per person per relik per 10 minutes, and one stop link stops every
email about that relik. Readers holding the link can also share from
the viewer once the relik was published or republished by this client version.

`relic_list` and `relic_show` are how a publisher finds a relik again. Lookup
by source only answers when you are still holding the file, so a relik whose
path was never recorded, or has since moved, was addressable by nothing: on
one real state file, four of forty one reliks were findable and the other
thirty seven held a key and a publish token that no tool could name. The list
enumerates every one of them and recovers a name this machine never wrote
down by decrypting the relik's own envelope rather than guessing from its id,
reporting a relik the service will not serve with which of removed, expired,
exhausted or unreachable it is rather than leaving the row out. Every row
carries the share URL including its fragment, which is the key, so a listing
is a list of credentials. `relic_show` returns what a link currently serves,
which is what makes replacing it an edit rather than an overwrite from
memory.

Two more tools cover comments. `relic_read_comments` and `relic_comment` are
how an agent takes part in the conversation on a relik rather than only
creating one. Both take the relik id rather than the share URL, because the
URL carries the key in its fragment. Comment bodies are encrypted on the
publishing machine under a key derived from that relik's key, so the service
stores comment ciphertext it cannot read, and both tools work only on that
machine for the same reason republish does. An agent has no mailbox to verify,
so its comments are authorized by the publish token and attributed as
`publisher` rather than as an email address. Posting with `relic_comment` emails
everyone following the relik, naming "The publisher". A new comment on a relik
emails everyone on its list (commenters, shared addresses, and the owner address)
except the comment's author, naming the commenter's address (or "The publisher").
At most one email per person per relik per 10 minutes is sent, and one stop link
stops every email about that relik. What the service does learn is
who commented on which relik and when; now also whether a comment was
edited, the `edited_at` stamp, and whether it was settled and by which
address. There is no edit history, because the service holds one ciphertext
per comment and an edit overwrites it. A resolution cannot be encrypted for
the same shape of reason: it decides whether a republish is blocked, which
is an answer the service gives before any key exists on its side. `relic_read_comments` reads the current
version's comments by default, takes an explicit version or `'*'` for every
version, and each comment names the version it was made on, so remarks left
on content a republish removed do not read as if they were about what is
latest now. Sign-in emails carry both a magic link and a six-digit code you can type to sign in without leaving the page, and returning human readers who verified their email once and registered a passkey can sign in directly with that passkey to comment without waiting for another email.

Approval decisions are read back with `relic_read_decisions`. Decisions are recorded only by human readers in the web viewer confirmed by a passkey: no MCP tool can record a decision, and comment text never creates one. The tool takes a relik id and an optional version (or `'*'` for every version) and returns the verdicts, verified authors, creation timestamps, and version digests. Reading decisions costs no opens and runs only on the machine that published the relik, where the decryption key is held locally to generate the required share proof.

```bash
npx -y relic-mcp@latest   # nothing to clone, nothing to build
```

### Any harness, one command

The npm package installs itself. It knows where each harness keeps its config,
merges into what is already there, and backs the file up first.

```bash
npx -y relic-mcp@latest install                 # what is installed on this machine
npx -y relic-mcp@latest install --client cursor # add it there
```

| `--client` | Writes |
|---|---|
| `claude-code` | installs as a plugin, skill included |
| `claude-desktop` | `claude_desktop_config.json` |
| `cursor` | `.cursor/mcp.json` |
| `windsurf` | `.codeium/windsurf/mcp_config.json` |
| `gemini` | `.gemini/settings.json` |
| `vscode` | VS Code's `mcp.json` |
| `codex` | `.codex/config.toml` |

Useful flags: `--origin <url>` for your own deployment, `--dry-run` to see what
would change, `--print` to write nothing and print the config to paste (which
is also the answer for any harness not in that table), and `--force` to replace
an entry that is already there.

Nothing is overwritten silently. An existing server of the same name refuses
until you pass `--force`, an unparseable config refuses rather than replacing
it, and any file that already existed is copied to `<file>.relic-backup` before
the write.

### Claude Code, as a plugin

The plugin is the packaged version: it wires the server, points at the hosted
service, and adds a skill telling the agent when publishing is the right move
and what to disclose when it hands over a link.

`npx -y relic-mcp@latest install --client claude-code` installs it at user scope.
By hand, from the marketplace in this repository:

```bash
claude plugin marketplace add TheBushidoCollective/relik
claude plugin install relik@relik
```

or from the installed package, with no clone and no network:

```bash
npm i -g relic-mcp
claude plugin marketplace add "$(npm root -g)/relic-mcp"
claude plugin install relik@relik
```

Both install the published npm package. The repository's marketplace entry
sources the plugin from npm rather than from this checkout, because the plugin
manifest is generated at build time and is not committed: a checkout has the
skill but no manifest wiring the server. The npm package **is** the plugin: the
manifests are generated from `package.json` at build time and ship in the
tarball, so the version can never disagree with itself.

#### Upgrading an existing Claude Code plugin

The old `relic@relic` installation does not migrate automatically. To replace
it without losing your configuration or publisher state:

1. Run `claude plugin list --json` from each project where you use the old
   plugin. Record each `relic@relic` installation's scope and whether it is
   enabled. Run `claude plugin marketplace list --json` to find the `relic`
   marketplace's source. Check `extraKnownMarketplaces` in the relevant user,
   project, and local Claude settings files to find its registration scopes.
   A managed installation must be changed by its administrator. Project-scope
   changes affect the repository's shared settings, so coordinate those with
   your collaborators.
2. Keep a secure backup of your publisher state, which contains the keys and
   tokens needed to republish. The default path is
   `~/.config/relic-mcp/publish-state.json`; `XDG_CONFIG_HOME` changes its
   parent and `RELIC_PUBLISH_STATE` can set the file directly. Record any
   custom plugin settings and environment, including `RELIC_SERVICE_ORIGIN`,
   and retain them for the new installation.
3. For every recorded plugin scope, run the following command, replacing
   `<plugin-scope>` with `user`, `project`, or `local`. Run project and local
   commands from the relevant project. Repeat for each project before removing
   the marketplace.

   ```bash
   claude plugin uninstall relic@relic --scope <plugin-scope> --keep-data
   ```

   `--keep-data` preserves Claude's old plugin-data directory, but does not
   copy it to the new plugin's directory. Leave it in place.
4. After removing the old plugin from every scope, remove the old marketplace
   registration from each of its recorded scopes. Marketplace removal also
   uninstalls any remaining plugins from that marketplace, so check its source
   and other plugins before doing this.

   ```bash
   claude plugin marketplace remove relic --scope <marketplace-scope>
   ```

5. Add the marketplace back in the same registration scope. For a project or
   local registration, run this in the relevant project:

   ```bash
   claude plugin marketplace add TheBushidoCollective/relik --scope <marketplace-scope>
   ```

   If you use the globally installed package as the marketplace source, update
   it with `npm i -g relic-mcp` first and use
   `"$(npm root -g)/relic-mcp"` in place of the repository. If `relik` is
   already registered, check its source before adding it again.
6. Install the new plugin in each recorded plugin scope and project:

   ```bash
   claude plugin install relik@relik --scope <plugin-scope>
   ```

   Restore any disabled state and custom settings, then restart Claude Code or
   run `/reload-plugins` in the session. Leave an existing standalone `relic`
   MCP server configuration in place if you use it.

### Claude Code, server only

```bash
claude mcp add relic -- npx -y relic-mcp@latest
```

No clone and no build step. `npx` fetches on first use and caches. It
publishes to the hosted service at `https://relik.link`; to publish to your
own, see [Publishing to your own service](#publishing-to-your-own-service).

Then ask your agent to publish something: *"publish ./report.md as a relik."*

### Any client that takes a JSON config

Claude Desktop, Cursor, Windsurf, Cline, and most others read a variant of
this. The key names differ; the shape does not.

```json
{
  "mcpServers": {
    "relic": {
      "command": "npx",
      "args": ["-y", "relic-mcp@latest"]
    }
  }
}
```

### Publishing to your own service

Everything above publishes to the hosted service. Point the client at a
deployment of your own with `RELIC_SERVICE_ORIGIN`:

```bash
claude mcp add relic \
  --env RELIC_SERVICE_ORIGIN=https://relic.your-domain.example \
  -- npx -y relic-mcp@latest
```

The variable is validated, not merely read: it has to be `https`, or a
loopback host for development, because the grant that authorizes an upload
travels over it even though the plaintext never does.

**A self-hosted deployment serves this instruction itself.** Its own
`/install` page carries the variable and the hosted one does not, from a
single constant, so the two cannot drift into a page that tells a reader to
configure the host they are already on.

Leaving it unset publishes to the hosted service, which is why
`relic_publish` returns the URL it created and `relic_describe_client` names
the origin it is pointed at. If you self-host and forget the variable, the
destination is visible in the answer rather than buried in a config file.

### Over HTTP instead of stdio

```bash
RELIC_MCP_HTTP=1 npx -y relic-mcp@latest
# -> http://127.0.0.1:7333/mcp
```

Useful when several agents on one machine should share a single process, or
when it runs under a supervisor. Loopback by default: this process can read
any file its user can, so binding it to a network interface hands that reach
to the network. `RELIC_MCP_ALLOWED_ORIGINS` is a comma-separated allowlist for
browser callers, and an origin outside it is refused to defeat DNS rebinding.

### Environment

| Variable | Meaning |
|---|---|
| `RELIC_SERVICE_ORIGIN` | The Relik service to publish to. Unset means the hosted service, `https://relik.link`. |
| `RELIC_ORIGIN` | Origin used to build the shareable URL. Defaults to the service origin. |
| `RELIC_CLIENT_NAME` | Reported to the service as the publishing client. |
| `RELIC_MCP_HTTP` | `1` to serve Streamable HTTP instead of stdio. |
| `RELIC_MCP_PORT`, `RELIC_MCP_HOST` | HTTP bind. Defaults to `127.0.0.1:7333`. |
| `RELIC_MCP_ALLOWED_ORIGINS` | Comma-separated `Origin` allowlist for HTTP. |

## Protocol

Pinned to revision **`2026-07-28`**, the revision that made the MCP core
stateless. There is no `initialize` handshake, no session, and no
`Mcp-Session-Id`: every request declares its own version in `_meta`, and the
server accepts or rejects each one independently.

Relik holds nothing between calls, so the server can be restarted,
round-robined behind a load balancer, or run one-shot without a client
noticing. `server/discover` is implemented, as the revision requires.

The handshake-based revisions (`2025-11-25` and earlier) are still answered,
which the spec calls a dual-era server. A client that only speaks the newest
revision is unusable in most of the agents this product exists to serve.

On HTTP the mirrored routing headers are enforced rather than merely accepted:
`MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` must agree with the body,
and a mismatch is refused with `-32020`. That check exists because a gateway
routing on the header while the server executes on the body is a split-brain
with security consequences, not a cosmetic inconsistency.

### It runs locally, and you can read it

Something has to run on your machine, because encryption has to happen where
the plaintext is. That is forced by the product, not chosen.

What is chosen is that its JavaScript arrives as readable source.
`dist/relic-mcp.js` is a single unminified file and the TypeScript it was built
from ships in the same package. The deliberate exception is automatic `.otiod`
directory packaging: a source-included Node-API helper, prebuilt in the npm
tarball for macOS arm64 and x64 with a 15.0 binary deployment floor, plus Linux
glibc 2.28+ arm64 and x64. On either platform, before it reads a bundle, the
helper verifies on the running kernel that beneath-root resolution refuses
parent and absolute escapes from a held directory and that the no-symlink flag
is accepted. Symlink refusal, held-descriptor behavior, and replacement
behavior are verified by the CI probe on the listed versions. A kernel that
lacks the primitive refuses the directory feature rather than reopening paths
in JavaScript. The helper never downloads, invokes Python, or compiles on an
installed machine. The cover
rendering page assets in `dist/cover/` contain the unminified cover bundle built
from `@relic/viewer`, with vendored React, pdfjs, and sucrase for local document
rendering in headless Chrome. Releases carry [npm provenance][provenance], which
is a cryptographic attestation binding the published tarball to a specific
commit and workflow in this repository.

There is also a `relic_describe_client` tool. Call it and the client tells you
what it does with your file, what leaves the machine, and what the service can
see, without reading a byte or sending a request. Inspection decoupled from
execution, which is strictly better than inspecting code that is about to run.
The cover is plaintext pixels of the first screen, stored server-side and
served to anyone holding the link without its fragment, including unfurl
services and their caches; `cover: false` declines; republishing with it
clears; takedown deletes it.

[provenance]: https://docs.npmjs.com/generating-provenance-statements

### Why this is not a hosted MCP server

It is the question everybody asks, so: a remote server would have to receive
your file in order to encrypt it, which destroys the product. Zero-knowledge
is not a feature layered on top, it is a consequence of the encryption
happening on the machine that already holds the plaintext. The transport can
be stdio or HTTP; the process runs next to the file either way.

The tempting variant is a remote server that returns a script for the agent to
run, so the plaintext still never leaves. That trades a confidentiality
property for remote code execution: whoever controls the server, or one
response, runs arbitrary code on every user's machine on every publish.
CVE-2025-6514 scored 9.6 for the accidental version of that shape. The claim
would also degrade from "we never receive your bytes" to "trust the script we
sent this time", re-decided per call and unauditable in practice.

## Where the decisions live

`docs/` holds the design, and it is the source of truth rather than a summary
written afterwards.

- `docs/frame.md` and `docs/preconditions.md` are locked. Anything downstream
  contradicting them is drift and routes back rather than getting absorbed.
- `docs/spec/` fixes the format, the publish contract, the service surface,
  and the viewer.
- `docs/decisions.md` makes the thirteen picks those documents deliberately
  routed forward, each citing the rule that constrains it. No constant in the
  code is unaccounted for.

## Not done

These are launch obligations, and nothing here claims them:

- The two registrable domains, and Search Console verification on both. The
  build runs against placeholder names.
- The pre-launch empirical test of what enterprise mail security does to a URL
  fragment. Until it runs, the disclosure statement stays correct under all
  three possible outcomes rather than asserting one.
- The named abuse-response human and their named backup.
- A deploy pipeline. Deploys run in CI, never from a workstation.
