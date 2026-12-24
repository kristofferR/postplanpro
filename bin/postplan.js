#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Command, CommanderError } from "commander";
import { formatBytes, formatIssue, validateUpload } from "../src/html-policy.js";
import { isDraftId } from "../src/ids.js";
import { validRepo } from "../src/repo.js";

// Single source of truth for the version: package.json. CI bumps it on every
// merge to main, so a hardcoded copy here would immediately drift.
const { version: VERSION } = createRequire(import.meta.url)("../package.json");
const DEFAULT_API_URL = "https://postplan.dev";
// The stock CLI rejects this fork's long IDs, even after a successful write.
const cliCommand = `node ${shellQuote(fileURLToPath(import.meta.url))}`;
const POSTPLAN_DIR = path.join(os.homedir(), ".postplan");
const CONFIG_PATH = path.join(POSTPLAN_DIR, "config.json");
const CREDENTIALS_PATH = path.join(POSTPLAN_DIR, "credentials.json");
// Draft mappings from older CLIs. Read only; new mappings go to DRAFT_BINDINGS_DIR.
const DRAFTS_PATH = path.join(POSTPLAN_DIR, "drafts.json");
const DRAFT_BINDINGS_DIR = path.join(POSTPLAN_DIR, "drafts");
const PENDING_DIR = path.join(POSTPLAN_DIR, "pending");

class CliError extends Error {}
// Postplan could not be reached at all: DNS, TLS, timeouts, refused sockets.
class NetworkError extends CliError {}

// Commander copies exit and output settings when it creates each subcommand.
const jsonOutput = process.argv.includes("--json");
const program = new Command().exitOverride().enablePositionalOptions();
if (jsonOutput) program.configureOutput({ writeErr() {} });

program
  .name("postplan")
  .description("Upload static HTML drafts to Postplan.")
  .version(VERSION);

const authCommand = program.command("auth").description("Manage CLI authentication.");

authCommand
  .command("set")
  .argument("<api-key>", "Postplan API key")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .action((apiKey, options) => {
    saveCredentials(apiKey, options.apiUrl);
    console.log("Postplan credentials saved.");
  });

authCommand
  .command("login")
  .description("Log in by pasting an API key from the browser. Works over SSH.")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .action(async (options) => {
    const { apiUrl } = readAuth(options.apiUrl, { requireApiKey: false });

    console.log("Open this in your browser (any device):\n");
    console.log(`  ${apiUrl}/cli/auth\n`);
    console.log("Sign in, generate a key, then paste it below.\n");

    const readline = await import("node:readline/promises");
    const { once } = await import("node:events");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let apiKey;
    try {
      // rl.question never resolves if stdin closes (EOF/ctrl-d) — race the
      // close event so that path hits the "No key entered" error below
      // instead of exiting 0 silently.
      apiKey = (
        await Promise.race([
          rl.question("Paste your API key: "),
          once(rl, "close").then(() => "")
        ])
      ).trim();
    } finally {
      rl.close();
    }

    if (!apiKey) {
      throw new CliError("No key entered. Nothing saved.");
    }

    const { ok, body } = await requestJson(`${apiUrl}/api/me`, { apiKey });
    if (!ok) {
      throw new CliError(body.error || "That key was rejected. Nothing saved.");
    }

    saveCredentials(apiKey, options.apiUrl);
    console.log(`\nLogged in as ${body.accountName} (key: ${body.apiKeyName}).`);
  });

program
  .command("whoami")
  .description("Check the configured Postplan credentials.")
  .action(async () => {
    const { apiUrl, apiKey } = readAuth();
    const { ok, body } = await requestJson(`${apiUrl}/api/me`, { apiKey });
    if (!ok) {
      throw new CliError(body.error || "Authentication failed.");
    }
    console.log(`Account: ${body.accountName} (${body.accountId})`);
    console.log(`API key: ${body.apiKeyName} (${body.apiKeyId})`);
    console.log(`Flags: ${body.flags?.length ? body.flags.join(", ") : "none"}`);
  });

program
  .command("upload")
  .argument("<path>", "HTML file, or a folder of .html pages with an index.html")
  .option("--slug <name>", "Publish at a custom URL (<name>.postplan.dev); the same slug always updates the same draft. With --draft, renames that draft")
  .option("--draft <draft-id>", "Update a specific draft")
  .option("--new", "Always create a new draft")
  .option("--private", "Create or update an owner-only draft")
  .option("--public", "Require a public draft")
  .option("--if-version <number>", "Only update the version you reviewed")
  .option("--project <name>", "Set a project label independent of the Git repository")
  .option("--repo <owner/name>", "Set the GitHub repository instead of detecting it from Git")
  .option("--harness <name>", "Harness that made this version (owner only)")
  .option("--model <name>", "Model that made this version (owner only)")
  .option("--thread <url>", "Link the originating T3 thread for the owner")
  .option("--operation-id <id>", "Reuse this unique ID when retrying from another machine")
  .option("--description <text>", "Set a short description for the draft")
  .option("--json", "Print the publication receipt as JSON")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .description("Upload or update an HTML draft.")
  .action(async (target, options) => {
    if (options.new && (options.draft || options.slug !== undefined)) {
      throw new CliError(
        "--new cannot be combined with --draft or --slug: those name an existing draft. Use an unused slug to create a new draft at a custom URL."
      );
    }
    const { apiUrl, apiKey } = readAuth(options.apiUrl);
    const source = readUploadSource(target);
    if (options.private && options.public) throw new CliError("Choose either --private or --public.");
    const mapping = findDraftMapping(apiUrl, source.resolved);
    const targetId = options.draft || (options.new || options.slug !== undefined ? null : mapping?.draftId || null);
    if (options.operationId && !options.new && !options.draft && !options.slug) {
      throw new CliError("With --operation-id, specify --new, --draft, or --slug so retries name the same destination.");
    }
    const slug = options.slug?.trim().toLowerCase();
    const sameTarget = !options.new && mapping && (targetId ? targetId === mapping.draftId : slug && slug === mapping.slug);
    const baseVersion = options.ifVersion !== undefined ? parseVersion(options.ifVersion)
      : sameTarget ? mapping.latestVersionNumber : undefined;
    if (baseVersion && !targetId && !options.slug) throw new CliError("--if-version needs an existing draft.");
    const gitMetadata = collectGitMetadata(source.dir);
    const project = options.project || (options.repo === undefined ? process.env.POSTPLAN_PROJECT : undefined);
    if (options.repo !== undefined) {
      const parts = options.repo.split("/");
      if (parts.length !== 2 || !validRepo(parts[0], parts[1], "github.com")) {
        throw new CliError("Use --repo owner/name.");
      }
      if (gitMetadata.repoHost !== "github.com" ||
          options.repo.toLowerCase() !== `${gitMetadata.repoOrg}/${gitMetadata.repoName}`.toLowerCase()) {
        Object.assign(gitMetadata, { gitBranch: null, gitCommitSha: null, gitCommitSubject: null, gitDirty: null });
      }
      Object.assign(gitMetadata, { repoOrg: parts[0], repoName: parts[1], repoHost: "github.com", repoExplicit: true });
    } else if (!gitMetadata.repoName && gitMetadata.gitDirty === null && !project && !targetId) {
      // A scratch file can belong to the calling repo. Do not claim that its
      // contents came from the checkout's branch or commit.
      const remote = parseRemote(git(["config", "--local", "--get", "remote.origin.url"], process.cwd()));
      if (remote.host) Object.assign(gitMetadata, { repoOrg: remote.org, repoName: remote.name, repoHost: remote.host });
    }
    const payload = {
      ...source.body,
      filename: source.filename,
      draftId: targetId,
      expectedVersion: baseVersion,
      visibility: options.private ? "private" : options.public ? "public" : undefined,
      slug: options.slug,
      description: options.description,
      metadata: {
        ...gitMetadata,
        project,
        harness: options.harness ?? (process.env.POSTPLAN_HARNESS?.trim() || undefined),
        model: options.model ?? (process.env.POSTPLAN_MODEL?.trim() || undefined),
        sourceThread: options.thread || currentThread(),
        ...collectCiMetadata(),
        cliVersion: VERSION,
        ...(source.body.html ? { fileSha256: sha256(source.body.html) } : {})
      }
    };

    const binding = { draftId: mapping?.draftId, slug: mapping?.slug, latestVersionNumber: mapping?.latestVersionNumber };
    const pending = await pendingUpload(apiUrl, apiKey, source.resolved, payload, options, binding);
    payload.operationId = pending.id;
    const { draftId, expectedVersion, visibility } = payload;
    const original = pending.binding ?? binding;
    // A slug can move. Protect a bound slug like an edit, but only let
    // operations pinned to the same immutable draft overlap freely.
    const boundSlug = !draftId && slug && (slug === original.slug || slug === binding.slug);
    const kind = draftId && draftId === binding.draftId ? "edit" : boundSlug ? "slug" : visibility ? "explicit" : "copy";
    const editing = kind === "edit" || kind === "slug";
    const checkpoint = bindingCheckpoint(apiUrl, source.resolved, pending, kind);
    // Recovery can replace the binding and remove its checkpoint during /api/me.
    // Recheck after scanning checkpoints so we never use the previous destination.
    const changed = pending.isOpen?.() === false || !isDeepStrictEqual(mapping, findDraftMapping(apiUrl, source.resolved));
    const block = mapping?.unresolvedOperation;
    // Older bindings stored only the operation ID.
    const blocked = block && pending.id !== (block.id ?? block);
    const replayOnly = !visibility && (checkpoint.blocked || blocked);
    if (changed || checkpoint.busy || checkpoint.unconfirmedEdit || (replayOnly && !pending.recovered && !options.operationId)) {
      checkpoint.cancel();
      if (!pending.recovered) pending.finish();
      if (changed) throw Object.assign(new CliError("The draft for this file changed while preparing the upload. Check the destination before retrying."),
        { code: "binding_changed" });
      if (checkpoint.busy) throw Object.assign(new CliError("Another upload may change this file's destination. Wait for it to finish. If it stopped, retry its original command with unchanged input."),
        { code: "upload_in_progress", report: { retryable: true } });
      if (checkpoint.unconfirmedEdit) throw Object.assign(new CliError("An earlier edit may still reach the previous draft. Retry that edit with unchanged input before switching drafts."),
        { code: "unconfirmed_edit" });
      throw Object.assign(new CliError("A previous upload could not be recovered safely. Choose --private or --public explicitly."),
        { code: "audience_required" });
    }
    // Another upload can rebind the path while a receipt is missing. Keep the
    // original operation ID and respect the privacy of both drafts on retry.
    const sources = visibility ? [] : [...new Set([original.draftId, binding.draftId].filter(id => id && id !== draftId))];
    if (sources.length) {
      payload.visibility = "inherit";
      payload.copyFrom = sources;
    }
    if (!options.json) {
      console.error(replayOnly ? "Checking for a committed upload without publishing." :
        visibility === "private" ? "Uploading a private draft." :
        sources.length ? "Checking the original draft's privacy before copying." :
        draftId || options.slug ? "Updating a draft keeps its visibility. New drafts are public." :
          "Uploading a public draft. Anyone with the link can read every version.");
    }
    const endpoint = replayOnly ? "/api/v2/uploads/replay" : "/api/v2/uploads";
    // A lost response can hide a private copy or an edit still committing to
    // the old draft. Receipt lookups and public creates cannot do either.
    const keepIfUncertain = !replayOnly && (editing || visibility === "private" ||
      (!visibility && (sources.length || draftId || options.slug)));
    const { ok, status, body, uploadResponse } = await requestJson(apiUrl + endpoint, {
      apiKey, body: payload, timeoutMs: 300_000
    }).catch(error => {
      if (!keepIfUncertain) checkpoint.cancel();
      throw error;
    });

    if (!ok) {
      const missingDraft = status === 404 && body.code === "not_found";
      const missingEndpoint = status === 404 && !missingDraft;
      const unavailable = status === 409 && body.code === "target_unavailable";
      const hint = missingDraft && draftId && !options.draft
        ? "\nThe saved draft for this path belongs to another account or was deleted. Re-run with --new to publish a new draft."
        : missingEndpoint ? "\nRetry this command when the server supports v2 uploads." : "";
      // A refusal during recovery cannot tell us that the first attempt failed.
      const refused = uploadResponse && body.ok === false && status >= 400 && status < 500 && status !== 408;
      // Once a locked target is disabled, gone or past the requested version,
      // even an earlier attempt that hasn't reached the lock cannot append.
      const stale = body.code === "version_conflict" && isDraftId(body.draftId) && expectedVersion &&
        Number.isSafeInteger(body.currentVersion) && body.currentVersion > expectedVersion;
      const settledEdit = refused && editing &&
        (missingDraft || body.code === "draft_disabled" || (stale && body.draftId === (draftId || original.draftId)));
      if (refused && !pending.recovered && !missingEndpoint && !unavailable && !body.committed &&
          body.code !== "source_unavailable" && status !== 429 && !settledEdit) pending.finish();
      const error = apiError(status, body, `Upload rejected (HTTP ${status}): ${serverErrorMessage(body)}${hint}`);
      const saved = body.committed;
      const privateCopy = status === 409 && body.currentVisibility === "private" && saved?.operationId === pending.id &&
        isDraftId(saved.draftId) && Number.isSafeInteger(saved.versionNumber) && saved.versionNumber > 0;
      const inheritedConflict = status === 409 && sources.length && ["visibility_conflict", "source_unavailable"].includes(body.code);
      if (unavailable || privateCopy || inheritedConflict) {
        // Only a verified, active private copy is safe to adopt. Otherwise
        // preserve the binding and require an audience for subsequent edits.
        const entry = privateCopy && body.code === "visibility_conflict"
          ? { draftId: saved.draftId, latestVersionNumber: saved.versionNumber, visibility: "private" }
          : { unresolvedOperation: { id: pending.id, token: randomUUID() } };
        try {
          await saveDraftMapping(apiUrl, source.resolved, entry, { original: {}, checkpoint });
        } catch (cause) {
          error.message += `\nCould not protect the local draft mapping: ${cause.message}. Specify the draft and audience for future edits.`;
        }
      } else if (settledEdit) {
        checkpoint.finish();
        checkpoint.retire();
      } else if (refused || !keepIfUncertain) checkpoint.cancel();
      if (stale) {
        error.report.diffCommand = `${cliCommand} diff ${body.draftId} ${expectedVersion} ${body.currentVersion} --json` +
          (apiUrl === DEFAULT_API_URL ? "" : ` --api-url ${shellQuote(apiUrl)}`);
      }
      throw error;
    }
    if (body?.ok !== true || !isDraftId(body.draftId) || !Number.isSafeInteger(body.versionNumber) || !body.publicUrl ||
        (visibility && body.visibility !== visibility)) {
      throw new NetworkError("Missing or inconsistent upload receipt. Retry this command.");
    }

    const receipt = {
      ok: true,
      // Servers before receipts sent no `created`; fall back to what was asked.
      action: (body.created ?? !draftId) ? "created" : body.unchanged ? "unchanged" : "updated",
      draftId: body.draftId,
      operationId: pending.id,
      visibility: body.visibility || "public",
      slug: body.slug || null,
      versionNumber: body.versionNumber,
      harness: body.harness ?? null,
      model: body.model ?? null,
      url: body.publicUrl,
      rawUrl: body.rawUrl,
      versionUrl: body.versionUrl,
      contentHash: body.contentHash,
      totalBytes: body.totalBytes,
      account: body.account?.name || null,
      pages: body.pages || null,
      // The draft ID never moves; a slug can be renamed and reused by
      // another draft, so it would not reliably name this one.
      updateCommand: [
        `${cliCommand} upload`,
        shellQuote(source.resolved),
        `--draft ${body.draftId} --if-version ${body.versionNumber}`,
        body.visibility === "private" ? "--private" : null,
        apiUrl === DEFAULT_API_URL ? null : `--api-url ${shellQuote(apiUrl)}`
      ]
        .filter(Boolean)
        .join(" "),
      warnings: body.warnings || []
    };

    try {
      // Check the original destination, but only honor an explicit public
      // choice for a block this invocation actually saw before uploading.
      const baseline = options.operationId && body.replayed !== false ? {} : original;
      const result = await saveDraftMapping(apiUrl, source.resolved, {
        draftId: receipt.draftId,
        slug: receipt.slug,
        publicUrl: receipt.url,
        rawUrl: receipt.rawUrl,
        latestVersionNumber: receipt.versionNumber,
        visibility: receipt.visibility
      }, {
        original: { ...baseline, unresolvedOperation: options.public ? block : undefined },
        checkpoint, acknowledged: true, replace: visibility && body.replayed === false
      });
      if (result === "preserved") {
        receipt.warnings.push("The saved draft or audience restriction for this file differs from this receipt. Specify --draft and --private or --public for future edits.");
      }
    } catch (error) {
      if (!options.json) printReceipt(receipt);
      throw Object.assign(new CliError(`Published, but could not save the local draft mapping: ${error.message}. Retry the same command with unchanged input.`),
        { code: "mapping_failed", report: { committed: receipt, retryable: true } });
    }
    if (options.json) printJson(receipt);
    else printReceipt(receipt);
  });

program
  .command("check")
  .argument("[path]", "HTML file or folder to validate; omit for a readiness check only")
  .option("--slug <name>", "Also check whether a custom URL is available to you")
  .option("--json", "Print the report as JSON")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .description("Check account, limits, and capabilities, and validate a page. Never publishes.")
  .action(async (target, options) => {
    const { apiUrl, apiKey } = readAuth(options.apiUrl, { requireApiKey: false });
    const source = target ? readUploadSource(target) : null;

    let report;
    try {
      const { ok, status, body } = await requestJson(`${apiUrl}/api/check`, {
        apiKey,
        body: { ...source?.body, slug: options.slug },
        timeoutMs: 60_000
      });
      report = ok
        ? { ...body, offline: false }
        : { ok: false, offline: false, status, errors: body.errors || [body.error] };
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
      report = offlineReport(source, error);
    }

    if (!report.ok) {
      if (report.status === 401 && source) {
        const local = validateUpload(source.body.files || [{ path: "index.html", html: source.body.html }]);
        report.markupOk = local.ok;
        report.issues = local.issues;
      }
      report.code = report.offline ? "network" : errorCode(report.status || 422);
      Object.assign(report, recovery(report.code));
      report.error = report.networkError || report.errors?.[0] || report.slug?.message || "Not ready.";
    }
    report = { cliVersion: VERSION, apiUrl, path: source?.resolved || null, ...report };
    if (options.json) {
      printJson(report);
    } else {
      printCheckReport(report);
    }
    if (!report.ok) process.exitCode = 1;
  });

program
  .command("list")
  .option("--search <query>", "Search project, title, harness, model, headings, and page text")
  .description("List the drafts published to your account.")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .option("--json", "Print the raw JSON response")
  .action(async (options) => {
    const { apiUrl, apiKey } = readAuth(options.apiUrl);
    const params = options.search ? `?q=${encodeURIComponent(options.search)}` : "";
    const { ok, body, status } = await requestJson(`${apiUrl}/api/drafts${params}`, { apiKey });
    if (!ok) throw apiError(status, body);

    const drafts = body.drafts || [];

    if (options.json) {
      console.log(JSON.stringify(drafts, null, 2));
      return;
    }

    if (!drafts.length) {
      console.log(options.search ? "No matching drafts." : "No drafts yet. Publish one with: postplan upload <file>");
      return;
    }

    console.log(`Drafts (${drafts.length})\n`);
    for (const draft of drafts) {
      const repo = draft.repoOrg && draft.repoName ? `${draft.repoOrg}/${draft.repoName}` : "no repo";
      const version = draft.latestVersionNumber ? `v${draft.latestVersionNumber}` : "no versions";
      const count = `${draft.versionCount} version${draft.versionCount === 1 ? "" : "s"}`;
      const disabled = draft.disabled ? " · disabled" : "";

      console.log(`${draft.favorite ? "★ " : ""}${draft.title || "Untitled Draft"}`);
      console.log(`  ${repo} · ${version} · ${count} · updated ${timeAgo(draft.updatedAt)}${disabled}`);
      console.log(`  ${draft.match?.url || draft.publicUrl} · ${draft.visibility || "public"}`);
      if (draft.project) console.log(`  Project: ${draft.project}`);
      if (draft.harness || draft.model) console.log("  " + [draft.harness, draft.model].filter(Boolean).join(" · "));
      if (draft.match) console.log(`  ${draft.match.snippet}`);
      if (draft.sourceThread) console.log(`  Thread: ${draft.sourceThread}`);
      if (draft.description) {
        console.log(`  ${draft.description}`);
      }
      console.log("");
    }
  });

const DRAFT_ARGUMENT = "Draft ID, custom URL name, or draft URL";

program
  .command("favorite")
  .argument("<draft>", DRAFT_ARGUMENT)
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .description("Pin one of your drafts to the top of the dashboard and `postplan list`.")
  .action((input, options) => setFavorite(input, options, true));

program
  .command("unfavorite")
  .argument("<draft>", DRAFT_ARGUMENT)
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .description("Remove a draft from your favorites.")
  .action((input, options) => setFavorite(input, options, false));

program
  .command("download")
  .option("--version <number>", "Download this version instead of the latest")
  .argument("<draft>", DRAFT_ARGUMENT)
  .option("--json", "Print the download receipt as JSON")
  .option("--api-url <url>", "Override the default Postplan API base URL")
  .description(
    "Save the requested version of a draft to a new file (a folder for multi-page drafts) to edit and upload again."
  )
  .action(async (input, options) => {
    const { apiUrl, apiKey } = readAuth(options.apiUrl, { requireApiKey: false });
    const { ref, version } = draftTarget(input, apiUrl, options.version);
    const { ok, status, body } = await requestJson(
      `${apiUrl}/api/drafts/${encodeURIComponent(ref)}/source${version ? "?version=" + version : ""}`,
      { apiKey, timeoutMs: 120_000 }
    );
    if (!ok) {
      throw apiError(status, body, `Download failed (HTTP ${status}): ${body.error || "unknown error"}`);
    }
    if (version && body.versionNumber !== version) throw new CliError("The server returned a different version. No files written.");
    if (!isDraftId(body.draftId) || (body.slug && !/^[a-z0-9-]+$/.test(body.slug))) {
      throw new CliError("Server returned an invalid draft name.");
    }

    // Never overwrite: "<name>-v3.html", then "<name>-v3-2.html", and so on.
    const multiPage = body.pages.length > 1;
    const target = uniquePath(
      path.resolve(`${body.slug || body.draftId}-v${body.versionNumber}${multiPage ? "" : ".html"}`)
    );
    if (multiPage) {
      fs.mkdirSync(target, { mode: 0o700 });
      for (const page of body.pages) {
        const file = path.resolve(target, page.path);
        if (!file.startsWith(target + path.sep)) {
          throw new CliError(`Refusing to write a page outside ${target}: ${page.path}`);
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, page.html, { flag: "wx", mode: 0o600 });
      }
    } else {
      fs.writeFileSync(target, body.pages[0].html, { flag: "wx", mode: 0o600 });
    }

    // Only the owner can update the draft. Anyone else's upload of this copy
    // publishes a new draft, so their command uses --new.
    const receipt = {
      ok: true,
      draftId: body.draftId,
      slug: body.slug,
      title: body.title,
      versionNumber: body.versionNumber,
      owned: body.owned,
      ...(body.owned && { harness: body.harness ?? null, model: body.model ?? null }),
      visibility: body.visibility || "public",
      path: target,
      pages: body.pages.map((page) => page.path),
      uploadCommand: [
        `${cliCommand} upload`,
        shellQuote(path.relative(process.cwd(), target)),
        body.owned ? `--draft ${body.draftId} --if-version ${body.versionNumber}` : "--new",
        body.visibility === "private" ? "--private" : null,
        apiUrl === DEFAULT_API_URL ? null : `--api-url ${shellQuote(apiUrl)}`
      ]
        .filter(Boolean)
        .join(" ")
    };

    if (options.json) {
      printJson(receipt);
    } else {
      console.log(`Downloaded "${receipt.title}" v${receipt.versionNumber} to ${receipt.path}`);
      if (!receipt.owned) {
        console.log("This draft is not on your account, so uploading it publishes a new draft.");
      }
      console.log(`Upload edits: ${receipt.uploadCommand}`);
    }

    // Lets a plain `postplan upload <path>` update the draft too.
    if (body.owned) {
      try {
        await saveDraftMapping(apiUrl, target, {
          draftId: body.draftId,
          slug: body.slug,
          latestVersionNumber: body.versionNumber,
          visibility: body.visibility || "public"
        });
      } catch (error) {
        console.error(`Warning: could not save the local draft mapping: ${error.message}`);
      }
    }
  });

for (const action of ["private", "disable", "share", "shares", "revoke"]) {
  const command = program.command(action)
    .argument(action === "revoke" ? "<share-id>" : "<draft>", action === "revoke" ? "Share ID" : DRAFT_ARGUMENT)
    .option("--json", "Print JSON")
    .option("--api-url <url>", "Override the API base URL")
    .description({
      private: "Restrict a draft and its history to its owner.",
      disable: "Disable all links to a draft, including shares.",
      share: "Share a single version of a private draft.",
      shares: "List active share IDs for a private draft.",
      revoke: "Revoke a version share link."
    }[action]);
  if (action === "share") command.option("--days <days>", "Expire in 1 to 365 days").option("--version <number>");
  command.action(async (input, options) => {
    const { apiUrl, apiKey } = readAuth(options.apiUrl);
    const { ref, version } = action === "revoke" ? { ref: input } : draftTarget(input, apiUrl, options.version);
    if (version && ["disable", "private"].includes(action)) {
      throw new CliError("This affects every version. Supply the draft ID or its unpinned URL.");
    }
    const id = encodeURIComponent(ref);
    const endpoint = action === "revoke" ? `shares/${id}/revoke` :
      `drafts/${id}/${action === "share" ? "shares" : action}`;
    const result = await requestJson(`${apiUrl}/api/${endpoint}`, {
      apiKey, body: action === "shares" ? undefined : {
        version, days: action === "share" ? parseVersion(options.days ?? "7") : undefined
      }
    });
    if (!result.ok) throw apiError(result.status, result.body);
    if (options.json || action === "shares") printJson(result.body);
    else if (action === "share") console.log(`Anyone with this link can read v${result.body.version}: ${result.body.url}\nExpires: ${result.body.expiresAt || "never"}\nRevoke: postplan revoke ${result.body.id}`);
    else console.log("Done.");
  });
}

program.command("diff")
  .description("Show source changes between two versions of a draft.")
  .argument("<draft>", DRAFT_ARGUMENT)
  .argument("<from>", "Earlier version")
  .argument("<to>", "Later version")
  .option("--json", "Print changed pages and lines as JSON")
  .option("--api-url <url>", "Override the API base URL")
  .action(async (input, from, to, options) => {
    const { apiUrl, apiKey } = readAuth(options.apiUrl, { requireApiKey: false });
    const { ref, version } = draftTarget(input, apiUrl);
    if (version && version !== parseVersion(from) && version !== parseVersion(to)) {
      throw new CliError("The pinned URL must name one of the two versions.");
    }
    const result = await requestJson(`${apiUrl}/changes/${ref}/${parseVersion(from)}/${parseVersion(to)}`, { apiKey, timeoutMs: 120_000 });
    if (!result.ok) throw apiError(result.status, result.body);
    if (options.json) return printJson(result.body);
    if (!result.body.changes.length) console.log("The HTML is identical.");
    for (const file of result.body.changes) {
      console.log(`${file.path} · ${file.status}`);
      if (!file.hunks) console.log("Preview unavailable. Download both versions to compare this page.");
      for (const hunk of file.hunks || []) {
        console.log(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
        console.log(hunk.lines.join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
      }
    }
  });

const compare = program.command("compare").description("Collect proposals and record a versioned decision.");
for (const action of ["create", "add", "pick", "show"]) {
  const command = compare.command(action)
    .option("--json", "Print JSON")
    .option("--api-url <url>", "Override the API base URL");
  if (action === "create") {
    command.argument("<title>").argument("[drafts...]").option("--public", "Allow anyone to see this comparison");
  } else {
    command.argument("<comparison>", "Comparison ID or URL");
    if (action === "add") command.argument("<draft>", DRAFT_ARGUMENT).option("--version <number>");
    if (action === "pick") command.argument("<letter>").requiredOption("--version <number>", "Version you reviewed");
  }
  command.action(async (...args) => {
    const options = command.opts();
    const { apiUrl, apiKey } = readAuth(options.apiUrl, { requireApiKey: action !== "show" });
    const [input, value] = args;
    let endpoint = "/api/comparisons";
    let body;
    if (action === "create") {
      body = { title: input, isPublic: Boolean(options.public), entries: value.map(item => draftTarget(item, apiUrl)) };
    } else {
      const id = input.includes("://") ? new URL(input).pathname.match(/^\/c\/([a-zA-Z0-9]+)\/?$/)?.[1] : input;
      if (!id || !/^[a-zA-Z0-9]+$/.test(id)) throw new CliError("Invalid comparison ID or URL.");
      endpoint += "/" + id;
      if (action !== "show") {
        endpoint += "/" + action;
        body = action === "add" ? draftTarget(value, apiUrl, options.version) : { letter: value, version: parseVersion(options.version) };
      }
    }
    const result = await requestJson(apiUrl + endpoint, { apiKey, body });
    if (!result.ok) throw apiError(result.status, result.body);
    const board = result.body;
    if (options.json) return printJson(board);
    console.log(`${board.title} · ${board.isPublic ? "public" : "private"}\n${board.url}`);
    for (const entry of board.entries) {
      console.log(`${entry.letter}  ${entry.unavailable ? "Unavailable" : entry.title + " · v" + entry.version + " · " + entry.url}`);
      if (entry.pickedUrl) console.log(`   Picked v${entry.pickedVersion}: ${entry.pickedUrl}`);
    }
  });
}

let stage = "input";
for (const group of [program, authCommand, compare]) {
  group.hook("preSubcommand", (parent, child) => {
    stage = parent === program ? child.name() : `${parent.name()} ${child.name()}`;
  });
}
program.parseAsync(process.argv).catch((error) => {
  if (error instanceof CommanderError && error.exitCode === 0) return;
  if (jsonOutput) {
    const code = error instanceof CommanderError ? "invalid_input" :
      error instanceof NetworkError ? "network" : error.code || "invalid_input";
    printJson({ ok: false, code, ...recovery(code),
      error: error.message, ...error.report });
  } else if (!(error instanceof CommanderError)) {
    console.error(error.message || error);
  }
  process.exitCode = 1;
});

function recovery(code) {
  if (code === "version_conflict") return { stage, retryable: false, advice: "Compare versions, download the latest, and reconcile your edits." };
  if (["network", "rate_limit", "server"].includes(code) && ["check", "upload", "list", "diff", "download", "shares", "compare show"].includes(stage)) {
    return { stage, retryable: true, advice: "Wait and retry the same command with unchanged input." };
  }
  return { stage, retryable: false };
}

function errorCode(status) {
  return ({ 401: "authentication", 403: "forbidden", 404: "not_found", 408: "network", 409: "conflict",
    413: "too_large", 422: "validation", 429: "rate_limit" })[status] || (status >= 500 ? "server" : "request");
}

function apiError(status, body, message) {
  return Object.assign(new CliError(message || body.error || `HTTP ${status}`), {
    code: body.code || errorCode(status),
    report: { status, errors: body.errors || [], issues: body.issues || [],
      committed: body.committed, currentVisibility: body.currentVisibility,
      currentVersion: body.currentVersion, expectedVersion: body.expectedVersion, draftId: body.draftId, changesUrl: body.changesUrl }
  });
}

function parseVersion(value) {
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new CliError(`Invalid positive number: ${value}`);
  return Number(value);
}

function draftTarget(input, apiUrl, versionFlag) {
  const { ref, pathname } = parseDraftRef(input, apiUrl);
  if (!/^[a-z0-9-]+$/.test(ref)) throw new CliError("Invalid draft ID or slug.");
  const version = /^\/v(?:\/|$)/.test(pathname) ? parseVersion(pathname.split("/")[2]) : undefined;
  if (versionFlag !== undefined && version && version !== parseVersion(versionFlag)) {
    throw new CliError("URL and --version name different versions.");
  }
  return { ref, version: versionFlag === undefined ? version : parseVersion(versionFlag) };
}

function currentThread() {
  if (process.env.POSTPLAN_THREAD) return process.env.POSTPLAN_THREAD;
  const thread = process.env.T3CODE_THREAD_ID;
  if (!thread) return;
  try {
    const home = process.env.T3CODE_BASE_DIR || path.join(os.homedir(), ".t3");
    const environment = fs.readFileSync(path.join(home, "userdata", "environment-id"), "utf8").trim();
    return `t3-thread://v2/${environment}/${encodeURIComponent(thread)}`;
  } catch {
    return undefined;
  }
}

// Publish a complete pending record atomically. Lost responses (including --new)
// reuse the key, while the next deliberate create after a receipt gets a new key.
async function pendingUpload(apiUrl, apiKey, file, payload, options, binding) {
  if (options.operationId) return { id: options.operationId, finish() {} };
  // Upload operations belong to an account, even after its key is revoked.
  const { ok, status, body } = await requestJson(`${apiUrl}/api/me`, { apiKey });
  if (!ok) throw apiError(status, body);
  if (typeof body?.accountId !== "string" || !body.accountId) throw new NetworkError("Missing account ID. Retry this command.");
  const keyFor = (visibility, target = payload, scope = sha256(apiKey)) => sha256(JSON.stringify([apiUrl, scope, file, options.new, options.project, options.thread,
    ...(options.repo || options.harness || options.model ? [options.repo, options.harness, options.model] : []),
    { ...payload, draftId: target.draftId, expectedVersion: target.expectedVersion, visibility, metadata: undefined }]));
  const directory = PENDING_DIR;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Identify the command before applying defaults from a mutable path binding.
  const target = {
    draftId: options.draft || null,
    expectedVersion: options.ifVersion === undefined ? undefined : payload.expectedVersion
  };
  const entries = fs.readdirSync(directory);
  const key = keyFor(payload.visibility, target, ["account", body.accountId]);
  let record = path.join(directory, key + ".pending");
  if (entries.length && !entries.includes(key + ".pending")) {
    const previous = keyFor(payload.visibility, target) + ".pending";
    if (entries.includes(previous)) record = path.join(directory, previous);
  }
  // The old CLI included automatic privacy in the key. The path's current
  // binding cannot tell us which key it used before a lost response.
  const hasLegacy = entries.some(name => /^[a-f0-9]{64}$/.test(name));
  const legacy = hasLegacy && legacyUpload(keyFor(payload.visibility));
  const privateCopy = hasLegacy && !payload.visibility && legacyUpload(keyFor("private"));
  const saved = privateCopy || legacy;
  if (saved) {
    if (!payload.visibility && ((privateCopy && legacy) || fs.existsSync(record))) {
      throw new CliError("Multiple pending uploads match this file. Choose --private or --public explicitly. " +
        "If no pending upload matches your choice, the CLI starts a separate upload and leaves the others pending.");
    }
    if (privateCopy) payload.visibility = "private";
    payload.metadata = saved.metadata;
    return saved;
  }
  const candidate = randomUUID();
  const { metadata, draftId, expectedVersion } = payload;
  const contents = JSON.stringify({ metadata, draftId, expectedVersion, binding });
  for (;;) {
    const id = claimRecord(record, candidate, contents);
    if (id === candidate) return operation(id);
    try {
      const pending = JSON.parse(fs.readFileSync(path.join(record, id), "utf8"));
      payload.metadata = pending.metadata;
      if (Object.hasOwn(pending, "draftId")) {
        payload.draftId = pending.draftId;
        payload.expectedVersion = pending.expectedVersion;
      }
      return operation(id, pending);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  function legacyUpload(legacyKey) {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(path.join(directory, legacyKey), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    // A delayed finish must never delete a replacement at the same path.
    const completed = path.join(directory, sha256(saved.id) + ".done");
    if (fs.existsSync(completed)) return null;
    return { id: saved.id, metadata: saved.metadata, recovered: true,
      isOpen() { return !fs.existsSync(completed); },
      finish() { fs.writeFileSync(completed, "", { mode: 0o600 }); }
    };
  }

  function operation(id, pending) {
    const previous = pending?.binding ?? (pending?.copyFrom ? { draftId: pending.copyFrom } : undefined);
    return {
      id, recovered: Boolean(pending), binding: previous,
      isOpen() { return fs.existsSync(path.join(record, id)); },
      finish() { releaseRecord(record, id); }
    };
  }
}

// Rename publishes a complete directory and cannot replace a nonempty one.
// Return the winning ID so delayed cleanup can only unlink its own generation.
function claimRecord(record, candidate, contents) {
  const temporary = record + "." + candidate;
  fs.mkdirSync(temporary, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(temporary, candidate), contents, { mode: 0o600 });
    for (;;) {
      try {
        fs.renameSync(temporary, record);
        return candidate;
      } catch (error) {
        // Windows can report a destination directory as a permission error.
        const occupied = process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code) && fs.existsSync(record);
        if (!occupied && !["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
      try {
        const [id] = fs.readdirSync(record);
        if (id) return id;
        releaseRecord(record);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function releaseRecord(record, id) {
  if (id) fs.rmSync(path.join(record, id), { force: true });
  try {
    fs.rmdirSync(record);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function readAuth(apiUrlOverride, { requireApiKey = true } = {}) {
  const config = readJson(CONFIG_PATH, {});
  const credentials = readJson(CREDENTIALS_PATH, {});
  const apiUrl = (
    apiUrlOverride ||
    process.env.POSTPLAN_API_URL ||
    config.apiUrl ||
    DEFAULT_API_URL
  ).replace(/\/+$/, "");
  const apiKey = process.env.POSTPLAN_API_KEY || credentials.apiKey;

  if (requireApiKey && !apiKey) {
    throw Object.assign(new CliError("Missing API key. Run: postplan auth login"), { code: "authentication" });
  }

  return { apiUrl, apiKey };
}

async function setFavorite(input, options, favorite) {
  const { apiUrl, apiKey } = readAuth(options.apiUrl);
  const { ref } = draftTarget(input, apiUrl);
  const { ok, status, body } = await requestJson(`${apiUrl}/api/drafts/${encodeURIComponent(ref)}/favorite`, {
    apiKey,
    body: { favorite }
  });
  if (!ok) {
    throw apiError(status, body);
  }
  console.log(favorite ? `Added ${ref} to favorites.` : `Removed ${ref} from favorites.`);
}

// Turns a draft ID, custom URL name, or draft URL into the draft's ref.
// Draft URLs look like https://<ref>.postplan.dev/... or https://postplan.dev/d/<ref>/...
function parseDraftRef(input, apiUrl) {
  if (!input.includes("://")) return { ref: input.toLowerCase(), pathname: "" };
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new CliError(`Not a valid URL: ${input}`);
  }
  const apiHost = new URL(apiUrl).hostname;
  const apexMatch = url.pathname.match(/^\/d\/([^/]+)/);
  if (apexMatch && [apiHost, "postplan.dev"].includes(url.hostname)) {
    return { ref: apexMatch[1].toLowerCase(), pathname: url.pathname.slice(apexMatch[0].length) };
  }
  if (url.hostname.endsWith(`.${apiHost}`)) {
    return { ref: url.hostname.slice(0, -(apiHost.length + 1)), pathname: url.pathname };
  }
  throw new CliError(`${input} is not a Postplan draft URL.`);
}

// Returns `file`, or the first free "<name>-2<ext>", "<name>-3<ext>", ...
function uniquePath(file) {
  const { dir, name, ext } = path.parse(file);
  let candidate = file;
  for (let n = 2; fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${name}-${n}${ext}`);
  }
  return candidate;
}

function ensureStateDir() {
  fs.mkdirSync(POSTPLAN_DIR, { recursive: true, mode: 0o700 });
}

function saveCredentials(apiKey, apiUrlOverride) {
  ensureStateDir();

  if (apiUrlOverride) {
    writeJson(CONFIG_PATH, {
      ...readJson(CONFIG_PATH, {}),
      apiUrl: apiUrlOverride.replace(/\/+$/, "")
    });
  }

  writeJson(
    CREDENTIALS_PATH,
    {
      apiKey,
      updatedAt: new Date().toISOString()
    },
    0o600
  );
}

// Each (API URL, path) binding is its own file, so concurrent uploads and
// uploads to different APIs never rewrite each other's mappings.
function draftBindingPath(apiUrl, file) {
  return path.join(DRAFT_BINDINGS_DIR, `${sha256(`${apiUrl}\n${file}`)}.json`);
}

// Finds the draft a path was last published to on this API. Older CLIs kept
// one mapping per path in drafts.json with no API URL, and used it for
// whichever API they called; this CLI does the same until the path gets a
// binding of its own.
function findDraftMapping(apiUrl, file) {
  const binding = readStateJson(draftBindingPath(apiUrl, file));
  if (binding) return binding;
  const legacy = readStateJson(DRAFTS_PATH)?.files?.[file];
  return legacy && (!legacy.apiUrl || legacy.apiUrl === apiUrl) ? legacy : null;
}

// Reserve space outside the binding directory before posting. If the process
// dies or saving fails, a different upload must not trust an old public binding.
function bindingCheckpoint(apiUrl, file, pending, kind) {
  fs.mkdirSync(PENDING_DIR, { recursive: true, mode: 0o700 });
  const prefix = path.basename(draftBindingPath(apiUrl, file)) + ".saving.";
  const suffix = "." + sha256(pending.id);
  const token = randomUUID() + (pending.isOpen ? ".auto" : "") + suffix;
  const name = prefix + process.pid + "." + kind + "." + token;
  let marker = path.join(PENDING_DIR, name);
  // Publish before scanning so two starts cannot both miss each other.
  // Same-draft edits can overlap, as can two explicit audience choices.
  fs.writeFileSync(marker, linuxProcessId(process.pid), { flag: "wx", mode: 0o600 });
  let busy = false;
  let unconfirmedEdit = false;
  const previous = fs.readdirSync(PENDING_DIR).filter(other => {
    if (other === name || !other.startsWith(prefix)) return false;
    const [owner, otherKind] = other.slice(prefix.length).split(".");
    if (owner === "confirmed") return true;
    if (!processAlive(Number(owner), path.join(PENDING_DIR, other))) {
      // An explicit audience choice can replace an abandoned copy, but
      // cannot stop a previous edit reaching its original draft.
      if (other.endsWith(suffix) || (otherKind !== "edit" && otherKind !== "slug")) return true;
      if (kind !== "edit" || otherKind !== "edit") unconfirmedEdit = true;
      return false;
    }
    if (otherKind !== kind || ((kind === "copy" || kind === "slug") && !other.endsWith(suffix))) busy = true;
    return false;
  });
  return {
    busy,
    unconfirmedEdit,
    blocked: previous.some(name => !name.endsWith(suffix)),
    confirm() {
      // Confirmation and retirement share the binding lock. A sibling that
      // already saved this receipt removed both the record and our marker.
      if (pending.isOpen?.() === false && !fs.existsSync(marker)) return false;
      const confirmed = path.join(PENDING_DIR, prefix + "confirmed." + token);
      fs.renameSync(marker, confirmed);
      marker = confirmed;
      return true;
    },
    cancel() { fs.rmSync(marker, { force: true }); },
    finish(replace = false) {
      // A replay settles only its own operation. A fresh, explicit audience
      // can supersede other abandoned attempts observed at startup.
      for (const name of previous) {
        if (replace || name.endsWith(suffix)) fs.rmSync(path.join(PENDING_DIR, name), { force: true });
      }
      this.cancel();
    },
    retire() {
      try {
        pending.finish();
        if (!pending.isOpen) return;
        // Retire this generation before sweeping. A sibling that registers
        // later sees the closed record before it can post. Other IDs survive.
        for (const name of fs.readdirSync(PENDING_DIR)) {
          if (name.startsWith(prefix) && name.endsWith(".auto" + suffix)) fs.rmSync(path.join(PENDING_DIR, name), { force: true });
        }
      } catch (error) {
        console.error(`Warning: could not remove pending upload record: ${error.message}`);
      }
    }
  };
}

// Linux exposes a boot-relative start tick (field 22). The command name
// between parentheses can itself contain spaces and closing parentheses.
function linuxProcessId(pid) {
  if (process.platform !== "linux") return "";
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return sha256(fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8") + start);
  } catch {
    return "";
  }
}

function processAlive(pid, marker) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM") throw error;
  }
  try {
    const stamp = fs.readFileSync(marker, "utf8");
    const current = stamp.length === 64 && linuxProcessId(pid);
    if (current) return current === stamp;
    // Older markers and other platforms have only the creation timestamp.
    const written = fs.statSync(marker).mtimeMs;
    const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 };
    const started = process.platform === "win32"
      ? Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          `([DateTimeOffset](Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`], options))
      : Date.parse(execFileSync("ps", ["-p", String(pid), "-o", "lstart="],
          { ...options, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim() + " UTC");
    return !(started > written);
  } catch (error) {
    // An unreadable start time is not evidence that an upload stopped.
    return !(error.code === "ENOENT" && error.path === marker);
  }
}

async function saveDraftMapping(apiUrl, file, entry, { original, checkpoint, acknowledged, replace } = {}) {
  // Apply a receipt and retire its pending operation under the same lock.
  fs.mkdirSync(DRAFT_BINDINGS_DIR, { recursive: true, mode: 0o700 });
  const binding = draftBindingPath(apiUrl, file);
  const lock = binding + ".lock";
  const token = process.pid + "-" + randomUUID();
  const stamp = linuxProcessId(process.pid);
  const deadline = Date.now() + 2000;
  for (;;) {
    const owner = claimRecord(lock, token, stamp);
    if (owner === token) break;
    if (!processAlive(Number(owner.split("-")[0]), path.join(lock, owner))) {
      // Reclaim only a dead process's marker, never a replacement lock.
      releaseRecord(lock, owner);
      continue;
    }
    if (Date.now() >= deadline) throw new CliError(`Draft mapping is busy: ${binding}`);
    await delay(10);
  }
  try {
    const current = original && findDraftMapping(apiUrl, file);
    if (checkpoint && !checkpoint.confirm()) {
      return current?.draftId === entry.draftId && current?.visibility === entry.visibility &&
        !current?.unresolvedOperation ? "current" : "preserved";
    }
    const result = applyMapping(current);
    checkpoint?.finish(result !== "preserved" && replace);
    if (acknowledged) checkpoint.retire();
    return result;
  } finally {
    releaseRecord(lock, token);
  }

  function applyMapping(current) {
    if (original) {
      if (entry.unresolvedOperation) {
        if (current?.visibility !== "private") writeJson(binding, { ...current, ...entry, apiUrl, file });
        return;
      }
      // Retrying the same failed operation can install a new block while a
      // public reply is in flight. Only clear the exact block we observed.
      if (current?.unresolvedOperation && entry.visibility !== "private" &&
          !isDeepStrictEqual(current.unresolvedOperation, original.unresolvedOperation)) {
        return "preserved";
      }
      const sameDraft = current?.draftId === entry.draftId;
      const older = sameDraft && entry.latestVersionNumber < current.latestVersionNumber;
      const unchanged = current?.draftId === original.draftId && current?.latestVersionNumber === original.latestVersionNumber;
      const advances = sameDraft && entry.latestVersionNumber > current.latestVersionNumber;
      // Never leave a recovered private file bound to a public draft.
      const protectPrivate = entry.visibility === "private" && current?.visibility !== "private";
      if (older || (!unchanged && !advances && !protectPrivate)) {
        if (!sameDraft || current.visibility !== entry.visibility) return "preserved";
        // A replay can acknowledge the block without rewinding a newer version.
        if (current.unresolvedOperation) {
          const { unresolvedOperation, ...cleared } = current;
          writeJson(binding, cleared);
        }
        return "current";
      }
    }
    writeJson(binding, { ...entry, apiUrl, file, updatedAt: new Date().toISOString() });
    return "saved";
  }
}

// Only a missing binding may fall back to older state or the public default.
function readStateJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CliError(`Could not read draft state at ${file}: ${error.message}`);
  }
}

// Reads an upload target: one HTML file, or every .html file under a folder
// (skipping dotfiles and node_modules) as pages keyed by relative path.
function readUploadSource(target) {
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`Path does not exist: ${resolved}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    return {
      resolved,
      dir: path.dirname(resolved),
      filename: path.basename(resolved),
      body: { html: fs.readFileSync(resolved, "utf8") }
    };
  }

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".html")) {
        files.push({
          path: path.relative(resolved, full).split(path.sep).join("/"),
          html: fs.readFileSync(full, "utf8")
        });
      }
    }
  };
  walk(resolved);
  if (!files.length) {
    throw new CliError(`No .html files found in ${resolved}`);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { resolved, dir: resolved, filename: path.basename(resolved), body: { files } };
}

// POSTs `body` as JSON (GET when absent) and returns { ok, status, body }.
// Unreachable servers throw NetworkError, so callers can tell "could not
// reach Postplan" apart from "Postplan rejected this".
async function requestJson(url, { apiKey, body, timeoutMs = 30_000 } = {}) {
  const headers = { "User-Agent": `postplan/${VERSION}`, Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const reason =
      error.name === "TimeoutError"
        ? `timed out after ${timeoutMs / 1000}s`
        : error.cause?.message || error.message;
    throw new NetworkError(`Could not reach ${new URL(url).origin}: ${reason}`);
  }

  // The connection can also drop or time out while the body streams in.
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw new NetworkError(`Lost the connection to ${new URL(url).origin}: ${error.cause?.message || error.message}`);
  }
  try {
    return { ok: response.ok, status: response.status, body: JSON.parse(text) ?? {},
      uploadResponse: response.headers.get("x-postplan-upload") === "1" };
  } catch {
    return {
      ok: false,
      status: response.status,
      body: { error: `Postplan returned HTTP ${response.status}: ${text.slice(0, 200)}` }
    };
  }
}

function serverErrorMessage(body) {
  const details = body.errors?.length ? `\n- ${body.errors.join("\n- ")}` : "";
  return `${body.error || "HTML failed Postplan validation."}${details}`;
}

// Offline fallback for `check`: the bundled validator knows the markup rules,
// but not the account, its limits, or whether scripts are allowed.
function offlineReport(source, error) {
  const validation = source
    ? validateUpload(source.body.files || [{ path: "index.html", html: source.body.html }])
    : null;
  return {
    ok: false,
    offline: true,
    networkError: error.message,
    ...(validation && {
      markupOk: validation.ok,
      totalBytes: validation.totalBytes,
      pages: validation.pages.map((page) => ({ path: page.path, bytes: page.bytes, title: page.title, hasScripts: page.hasScripts })),
      issues: validation.issues,
      errors: validation.errors,
      warnings: validation.warnings
    })
  };
}

function printReceipt(receipt) {
  const headline = {
    created: "Uploaded draft",
    updated: "Updated draft",
    unchanged: `Unchanged: this content is already version ${receipt.versionNumber}`
  }[receipt.action];
  console.log(headline);
  console.log(receipt.visibility === "private" ? "Private: owner only" : "Public: anyone with the URL can read this draft and its history.");
  console.log(`URL: ${receipt.url}`);
  console.log(`Raw HTML: ${receipt.rawUrl}`);
  if (receipt.versionUrl) console.log(`Version URL: ${receipt.versionUrl}`);
  console.log(`Draft ID: ${receipt.draftId}`);
  console.log(`Version: ${receipt.versionNumber}`);
  if (receipt.harness || receipt.model) console.log([receipt.harness, receipt.model].filter(Boolean).join(" · "));
  if (receipt.pages) console.log(`Pages: ${receipt.pages.map((page) => page.path).join(", ")}`);
  console.log(`Account: ${receipt.account}`);
  console.log(`Update: ${receipt.updateCommand}`);
  for (const warning of receipt.warnings) {
    console.warn(`Warning: ${warning}`);
  }
}

function printCheckReport(report) {
  console.log(`postplan ${report.cliVersion} -> ${report.apiUrl}`);
  if (report.offline) {
    console.log(`Offline: ${report.networkError}`);
    console.log("Checked markup locally. Account, limits, and script permission were not checked.");
  } else if (report.limits) {
    console.log(`Account: ${report.account.name} (key: ${report.account.apiKeyName})`);
    console.log(`Flags: ${report.flags.length ? report.flags.join(", ") : "none"}`);
    console.log(`Limit: ${formatBytes(report.limits.maxBytes)} per upload, ${report.limits.maxPages} page(s)`);
    console.log(`Custom URLs: ${report.capabilities.customUrls ? "enabled" : "not enabled"}`);
  }
  if (report.slug) {
    console.log(`Custom URL "${report.slug.slug}": ${report.slug.status}${report.slug.message ? `. ${report.slug.message}` : ""}`);
  }
  if (report.path && report.pages) {
    const count = `${report.pages.length} page${report.pages.length === 1 ? "" : "s"}`;
    console.log(`\n${report.path} (${count}, ${formatBytes(report.totalBytes)})`);
  }
  for (const issue of report.issues || []) {
    console.log(`${issue.level === "error" ? "Error" : "Warning"}: ${formatIssue(issue)}`);
  }
  if (!report.issues) {
    for (const error of report.errors || []) console.log(`Error: ${error}`);
  }
  console.log(report.ok ? "\nReady." : "\nNot ready.");
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function shellQuote(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Writes through a temp file and rename, so a crash or a concurrent CLI run
// never leaves half-written JSON behind.
function writeJson(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

function collectGitMetadata(cwd) {
  const remote = git(["config", "--local", "--get", "remote.origin.url"], cwd);
  const parsedRemote = parseRemote(remote);
  const status = git(["status", "--porcelain"], cwd);

  return {
    repoOrg: parsedRemote.org || null,
    repoName: parsedRemote.name || null,
    repoHost: parsedRemote.host || null,
    gitBranch: git(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
    gitCommitSha: git(["rev-parse", "HEAD"], cwd),
    gitCommitSubject: git(["log", "-1", "--format=%s"], cwd),
    // null when not a git repo; true/false when a working tree is present.
    gitDirty: status === null ? null : status.length > 0
  };
}

// Best-effort CI provenance. GitHub Actions is detected precisely (with a run
// URL); other CI systems are flagged generically. Nothing here is trusted for
// authorization — it is metadata for the dashboard and audit trail only.
function collectCiMetadata() {
  const env = process.env;
  if (env.GITHUB_ACTIONS === "true") {
    const server = env.GITHUB_SERVER_URL || "https://github.com";
    const repo = env.GITHUB_REPOSITORY;
    const runId = env.GITHUB_RUN_ID;
    return {
      ciProvider: "github_actions",
      ciRunUrl: repo && runId ? `${server}/${repo}/actions/runs/${runId}` : null,
      ciActor: env.GITHUB_ACTOR || null
    };
  }
  if (env.CI) {
    return { ciProvider: "unknown" };
  }
  return {};
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

function parseRemote(remote) {
  if (!remote) return {};

  const cleaned = remote.replace(/\.git$/, "");
  const sshMatch = cleaned.match(/^[^@/:]+@([^:]+):([^/]+)\/(.+)$/);
  if (sshMatch) {
    return { host: sshMatch[1], org: sshMatch[2], name: path.basename(sshMatch[3]) };
  }

  try {
    const url = new URL(cleaned);
    const parts = url.pathname.split("/").filter(Boolean);
    if (["http:", "https:", "ssh:", "git:"].includes(url.protocol) && url.hostname && parts.length >= 2) {
      return { host: url.hostname, org: parts[0], name: parts.at(-1) };
    }
  } catch {
    // A local path is not a repository identity.
  }

  return {};
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function timeAgo(value) {
  if (!value) return "unknown";
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return "unknown";

  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  const units = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60]
  ];

  for (const [name, secs] of units) {
    const amount = Math.floor(seconds / secs);
    if (amount >= 1) return `${amount} ${name}${amount === 1 ? "" : "s"} ago`;
  }
  return "just now";
}
