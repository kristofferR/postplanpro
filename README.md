# Postplan

Postplan is a small service and CLI for publishing static HTML drafts from agents.

## CLI

Install the CLI once on each machine. It needs Node 20 or newer. Sign in with an account key and confirm the server is reachable.

```sh
npm install -g postplan
postplan auth login
postplan check --json
postplan check ./report.html --json
postplan upload ./report.html --private --json
```

`postplan auth login` prints a URL you can open on any device. Paste the key at the prompt. For automation, set `POSTPLAN_API_KEY`. Use `--api-url` or `POSTPLAN_API_URL` for a custom deployment. Only use an API you trust with your key.

**New drafts are public by default.** Anyone with the link can read every version of a public draft. Use `--private` to restrict a new draft to its owner. Updates keep the current audience. Use `--public` to require a public destination. Explicit visibility flags fail on a mismatch.

`check` reports the account, limits, and capabilities. With a file or folder it includes validation issues and suggested fixes. A folder needs an `index.html` file. Use relative links between pages. The upload limit applies to all pages combined. When the service is unreachable, the CLI checks the markup locally and returns `offline: true` with a nonzero exit status.

### Resume an edit

```sh
postplan list --search "connection setup" --json
postplan download https://postplan.dev/d/abc123def456/v/3/ --json
postplan upload ./abc123def456-v3.html --draft abc123def456 --if-version 3 --json
```

Search matches the title, project, description, repository, harness, model, headings, and static page text of your latest versions. Results include matching text and a pinned link to the section when possible. Postplan indexes older drafts in the background after startup.

A download saves all pages of the requested version in a new file or folder. It uses the latest version if you omit the pin. It adds a numeric suffix if the name is taken. Your own drafts keep their ID and base version. Other people's public drafts produce independent copies.

Use the latest receipt's `updateCommand`, or upload the same path from the same machine. When moving a file to another machine, pass both the draft ID and the version you edited. On a version conflict, download the latest version, reconcile the edits, and upload the new file. Use `--new` for a separate draft.

Use `postplan diff <draft-id> 3 4 --json` to compare v3 with v4. A stale update returns `changesUrl` and a ready-to-run `diffCommand` when both versions exist. The dashboard and comparisons link to the same changes. The preview lists all changed pages, replaces large embedded images with hashes, and skips line previews for large edits. Download both versions for the full source.

Clients that change existing HTML must supply the base version. Upgrade older clients before editing. The CLI sends new uploads to `/api/v2/uploads` so an older server cannot silently ignore a private upload request.

A JSON receipt includes the live URL, version URL, ID, visibility, operation ID, and content hash. Use the live URL to follow changes. Cite the version URL to record a decision. On failure, check the exit status and JSON `code`, `stage`, `error`, and `retryable` fields.

- **Lost response.** Repeat the same upload command. The CLI saves a pending ID before transmission, including for `--new`. The server returns the original version on a retry. To retry across machines, choose a unique `--operation-id` of 16 to 128 letters, digits, underscores or hyphens. Use an explicit target (`--new`, `--draft`, or `--slug`). Reuse the same ID, file contents, target, base version, description, and audience.
- **Repository.** The CLI reads the file's Git remote. For a new scratch file outside Git, it can use the calling directory's remote. Use `--repo owner/name` to choose a GitHub repository explicitly. Later edits from other checkouts keep the saved tag.
- **Project.** Use `--project` or `POSTPLAN_PROJECT` to group drafts under a custom label and `--description` for context. The CLI can capture the originating T3 Code thread automatically or from `--thread` or `POSTPLAN_THREAD`. Only the owner sees the thread link.
- **Agent.** Add `--harness "Claude Code" --model "Claude Opus 5.5"` to an upload, or set `POSTPLAN_HARNESS` and `POSTPLAN_MODEL`. Either tag can be omitted. Use the verified names of the tools that wrote this version. These self-reported tags appear only to the owner, including in search, version history and JSON receipts. Uploading identical content keeps the original author tags. A new version starts with no tags unless you supply them.
- **Custom URL.** Accounts with `custom-urls` can set `--slug q3-plan`. Use `check --slug q3-plan` to inspect availability. Supply `--draft <id> --if-version <n> --slug <name>` to rename an existing draft. Pinned URLs use the permanent ID. You cannot combine `--new` with a draft ID or slug.

The CLI stores credentials, pending operations, and per-path bindings under `~/.postplan`. It also reads older bindings from `drafts.json`.

### Share one private version

```sh
postplan private abc123def456
postplan share abc123def456 --version 3 --days 7 --json
postplan shares abc123def456
postplan revoke <share-id>
```

The first command permanently closes public access to the draft and its history. A share link grants access to exactly one version. Later edits stay private. The CLI defaults to seven days. The dashboard also lets you choose a link that lasts until revoked. The token appears once and the service stores only its hash. Anyone with the URL can use it, including software that records URLs. Only share HTML and scripts you trust.

Use **Access controls** on the draft details page or `postplan disable <id>` to turn off all access permanently. Revocation cannot recall saved copies.

### Compare proposals

```sh
postplan compare create "Onboarding options" --json
postplan compare add <comparison-url> <draft-url>
postplan compare show <comparison-url> --json
postplan compare pick <comparison-url> B --version 2
```

On the dashboard, select **Compare drafts**. Search by title or project, select the drafts, then use the selection count to check your choices. Each proposal gets a stable letter and the version shown in the picker. Agents on the same account can submit up to 26 drafts. Adding another version of a draft keeps its letter and preserves the version you picked. The comparison shows when a newer version exists.

Comparisons default to owner-only access. Use `compare create --public` to share a comparison of public drafts. Withdrawing a draft hides its entry and preserves the other letters.

## Environment

Required service variables:

- `DATABASE_URL`
- `POSTPLAN_BOOTSTRAP_API_KEY`
- `AWS_ENDPOINT_URL`
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `AWS_S3_BUCKET_NAME`
- `AWS_DEFAULT_REGION`

Optional service variables:

- `POSTPLAN_PUBLIC_BASE_URL` - set to a normal base URL for `/d/<draft-id>` URLs, or a wildcard URL such as `https://*.postplan.dev` for draft subdomains.
- `POSTPLAN_SESSION_SECRET` - together with `POSTPLAN_PUBLIC_BASE_URL`, enables web sign-in (the dashboard and `/cli/auth`). If either is absent, those routes return 503 and uploads/serving are unaffected.
- `SHOO_BASE_URL` - identity broker for web sign-in (default `https://shoo.dev`).
- `MAX_ACCOUNT_HTML_BYTES` - upload limit (default 4 MiB).
- `MAX_LARGE_HTML_BYTES` - limit for accounts with the `large-uploads` flag (default 16 MiB).
- `MAX_PAGES_PER_UPLOAD` - pages per folder upload (default 50).
- `DIFF_RATE_LIMIT_WINDOW_MS` and `DIFF_RATE_LIMIT_MAX` control version comparisons per IP (default 30 per minute).
- `UPLOAD_IP_RATE_LIMIT_WINDOW_MS`
- `UPLOAD_IP_RATE_LIMIT_MAX`
- `UPLOAD_RATE_LIMIT_WINDOW_MS`
- `UPLOAD_RATE_LIMIT_MAX`

Uploads and `/api/check` need a Bearer API key. A request with no key, or a key the server rejects, fails with 401. Public drafts remain readable until the owner restricts or disables them. The bootstrap key is inserted into Postgres on startup if present.

Size limits apply to the HTML of one upload (all pages combined). Accounts with the `large-uploads` flag get a larger limit.

## Account flags

`accounts.flags` holds per-account features:

- `large-uploads` - raises the upload limit to `MAX_LARGE_HTML_BYTES`.
- `custom-urls` - allows `--slug` custom URLs.

Set them with SQL:

```sql
UPDATE accounts SET flags = ARRAY['large-uploads', 'custom-urls']
WHERE id IN (SELECT account_id FROM identities WHERE email = 'someone@example.com');
```

`postplan whoami` and `postplan check` show an account's flags.

## Dashboard & web sign-in

With `POSTPLAN_SESSION_SECRET` set, `/dashboard` opens the signed-in account’s library. Favorites appear first, followed by recent drafts. Select a project, filter by access, or press `/` to search. Open a draft by its title, copy its latest link from the row, or select its version to review history and copy a pinned link.

`/cli/auth` mints API keys for `postplan auth login`. Sign-in is delegated to [shoo](https://github.com/pingdotgg/shoo) — postplan is auto-registered as a client by its origin, exchanges the OAuth code server-side (PKCE S256), verifies the ES256 `id_token` against shoo's JWKS, and keys accounts off the stable `pairwise_sub` claim (stored in the `identities` table). Postplan then runs its own 30-day HMAC-signed session cookie; it never sees Google credentials. Dashboard pages are apex-domain only — draft subdomains cannot serve them.

Sign-in requests shoo's `pii` consent, so each user approves sharing their email, name, and profile picture once. Those claims are stored on `identities` and overwritten from the token at every login — removing your picture or email at Google clears it here too (only the stable `pii_subject` identifier is retained across logins). The header shows the avatar and email. To find the email behind an upload, join `draft_versions.created_by_api_key_id → api_keys.account_id → identities.email` — nothing is denormalized onto version rows. Declining consent denies the sign-in.

An uploaded draft is attributed to whichever account's API key published it (drafts from the old anonymous uploads stay public, but are not attributed to any account). `GET /api/drafts` returns the authenticated account's drafts — favorites first, then newest first, with each draft's description, auto-linked git repo, latest version number, and total version count — which is what `postplan list` and the dashboard read.

To fix repository tags without uploading content, send an authenticated `POST /api/drafts/repos` with up to 100 edits. Copy the draft ID, latest version number and previous repository from `GET /api/drafts`. Use `null` for a missing tag or to remove one. If any version or previous tag has changed, the whole batch fails with 409. This operation changes only the repository fields and preserves timestamps, favorites and version history.

```json
{"edits":[{"draftId":"abc123def456","expectedVersion":3,"before":null,"after":{"org":"acme","name":"web","host":"github.com"}}]}
```

The upload API accepts optional `metadata.harness` and `metadata.model` strings of up to 100 characters. Each uploaded version also records the client IP, Railway request ID, Git branch, commit, working tree status, CI run URL and actor, and content signals such as external image hosts. Client-supplied metadata is for display and audit only.

Uploads may contain inline JavaScript: classic or `type="module"` `<script>` blocks and inline event-handler attributes such as `onclick`. Data blocks such as `<script type="application/json">` never run, so they are allowed in any upload. External script sources, JavaScript URLs, forms, iframes/embeds, and meta-refresh redirects are rejected at upload time. `<link>` is allowed for https stylesheets, icons, and preconnects.

## Serving

Each authorized draft request returns the exact uploaded HTML, byte for byte, to every client — browsers, `curl`, agent fetch tools, and HTTP libraries alike. There is no browser detection, no wrapper page, and no consent interstitial: a draft URL is just its HTML, so an agent that fetches one always gets the content a user uploaded. Responses carry `X-Postplan-Draft-Id` and `X-Postplan-Draft-Version` headers.

Responses also set a Content-Security-Policy. The CSP never changes the bytes a client reads, so it does not gate content for `curl` or agents in any way. Script-free drafts keep `script-src 'none'`. Scripted drafts use `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox` without `allow-same-origin`, so their inline code can update the document but runs with an opaque origin and cannot read Postplan cookies or storage. Links with `target="_blank"` can open new tabs, and destination pages do not inherit the draft's sandbox restrictions. Use `rel="noopener noreferrer"` on external links. External scripts, fetch/XHR, workers, frames, objects, and forms remain blocked in the draft.

Images, video, audio, and fonts may load from any https or data: URL, and stylesheets from any https URL, so assets hosted elsewhere embed directly. Postplan itself hosts only HTML.

The upload API returns both `publicUrl` and `rawUrl`, and the CLI prints the raw URL as `Raw HTML`. With wildcard draft domains the raw URL uses the stable apex form (`https://postplan.dev/d/<draft-id>/raw`). The `/raw` suffix is an alias kept for the API and CLI; it serves the same bytes as the canonical URL:

- `https://<draft-id>.postplan.dev/` (or `/raw`)
- `https://<draft-id>.postplan.dev/v/<n>/raw`
- `https://postplan.dev/d/<draft-id>/raw`
- `https://postplan.dev/d/<draft-id>/v/<n>/raw`

A custom URL slug works anywhere a draft ID does (`https://q3-plan.postplan.dev/`, `https://postplan.dev/d/q3-plan/raw`). Deleting a draft frees its slug.

Pages of a multi-page draft are served below the draft root, by file name or clean URL: `/details.html` and `/details` serve `details.html`, and `/docs/` serves `docs/index.html`. `/v/<n>/details` pins a version. Bare directory URLs such as `/docs` or `/d/<draft-id>` redirect to add a trailing slash, so relative links between pages resolve. Page paths cannot start with `v`, `raw`, `api`, or `healthz`.

## Verification

Run `npm test`. To include concurrency, search, and access checks, set `POSTPLAN_TEST_DATABASE_URL` to a disposable PostgreSQL database. The integration test creates and removes an isolated schema and runs a local object store. It ignores the application's `DATABASE_URL`.

## Railway Provisioning

After `railway login` succeeds, provision and deploy the first-pass stack:

```sh
chmod +x scripts/provision-railway.sh
scripts/provision-railway.sh
```

The script creates a Railway project, app service, Postgres service, object storage bucket, service variables, Railway domain, and first deployment. It stores the generated bootstrap API key under `~/.postplan/deployments/`.

Verify the deployed service:

```sh
POSTPLAN_URL=https://your-railway-domain \
POSTPLAN_API_KEY=your-bootstrap-or-cli-key \
scripts/verify-deployment.sh
```

Create a named key from the bootstrap key:

```sh
curl -X POST "$POSTPLAN_URL/api/api-keys" \
  -H "Authorization: Bearer $POSTPLAN_BOOTSTRAP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"local-cli"}'
```
