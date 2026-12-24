---
name: html-communication
description: Publish HTML plans, specs, reports, comparisons, and UI mocks to Postplan for a shareable link. Excludes HTML that ships in the product.
---

# HTML Communication

Use Postplan to share a page when requested. To read a link, use `postplan-read`.

Start with what the reader needs to understand, decide, or do. Choose the
structure, depth, and visual design for this page. When it helps, let the
reader try an idea or change an assumption and see the result. Make clear
which results you measured and which are examples or estimates.

## Publish

For PostplanPro use this fork's `bin/postplan.js` with Node. The stock 0.0.15
CLI rejects long draft IDs. For stock Postplan use the installed `postplan`
CLI. In PowerShell use `postplan.cmd`. If the stock CLI is
missing, run `npx --yes --ignore-scripts postplan@latest` outside a project
with package manager restrictions. Run `postplan check --json` for account
access, limits and sandbox capabilities. An offline check only tests markup.
If sign-in is needed, use `postplan auth login` securely. Never print credentials.

For an edit, start with `postplan download <url> --json`. Only update the
downloaded copy if `owned` is true. To find a draft, use
`postplan list --search "words" --json`.

Postplan hosts HTML. A folder needs an `index.html` and relative page links.
The byte limit covers the whole upload. Scripts must be inline. The sandbox
blocks fetch, storage, frames and forms. Images, fonts and media can use data
URLs or HTTPS. Stylesheets can be inline or served over HTTPS. Use
`rel="noopener noreferrer"` when an external link opens a new tab.

For visual or interactive work, check your local page at phone and desktop
widths and try the key interaction when practical. Use headless tools unless
the user asks for a visible browser.

1. Run `postplan check <path> --json`. Fix errors and review warnings.
2. Run `postplan upload <path> --json`. New drafts are public by default.
   Use `--private` for owner-only work. Public links expose every version.
   Never include secrets. Keep private URLs and local paths out of public pages.
3. Verify the exit status and `ok: true`. Return the local path, visibility,
   live `url` and pinned `versionUrl`. Keep the draft ID and version for edits.
   Cite the pinned version when recording a decision.

Use `--repo owner/name` for a GitHub plan when the checkout is missing or wrong.
Use `--project` for a custom group. Tag the agent that wrote this version with
`--harness` and `--model`. Use verified display names, follow disclosure rules
and omit unknown tags. Only the owner sees these tags.

## Retry and edit

Use the downloaded path or the latest receipt’s `updateCommand` for edits.
After a network failure, repeat the same command with the same file.
If the file moved, pass `--draft <id> --if-version <number>` with the version
you edited. On a conflict, use `postplan diff <id> <base> <current> --json`,
download the latest version and reconcile the changes. Use `--new` only for
a separate draft.

## Share and compare

For an approved private share, use `postplan share <version-url> --days 7 --json`.
Give the link only to the intended reader. Use `postplan shares <id>` and
`postplan revoke <share-id>` to manage links.

`postplan compare create "Title" <url-a> <url-b> --json` creates an owner-only
comparison. Use `--public` only for a public comparison of public drafts.
Use `postplan compare add <comparison-url> <version-url>` to add or revise a
proposal. Revisions keep the same letter. Check the entries with
`postplan compare show <comparison-url> --json`. To select B at version 2, run
`postplan compare pick <comparison-url> B --version 2` after reviewing that version.
