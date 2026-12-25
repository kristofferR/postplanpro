import { readFileSync } from "node:fs";
import express from "express";
import { randomToken, sha256 } from "./crypto.js";
import { config, uploadMaxBytes } from "./config.js";
import {
  FLAGS,
  findApiKeyByToken,
  newEventId,
  pool,
  publicUploadAuth,
  withTransaction
} from "./db.js";
import { isDraftId, newDraftId, newInternalId } from "./ids.js";
import { validRepo } from "./repo.js";
import { renderActionError, renderChanges, renderSignIn } from "./render-web.js";
import { pageChanges } from "./changes.js";
import { renderNotFound } from "./render.js";
import { createRateLimiter, createReadLimiter } from "./rate-limit.js";
import { getHtmlObject, putHtmlObject } from "./storage.js";
import { formatBytes, validateUpload } from "./html-policy.js";
import { FULL_ACCESS_LIMITS, FULL_ACCESS_SANDBOX, renderViewer } from "./viewer.js";
import { clientIp } from "./client-ip.js";
import { changeRepos, listAccountDrafts, setDraftFavorite } from "./drafts.js";
import { createShare, draftUrl, httpError, listShares, resolveShare, restrictDraft, revokeShare } from "./access.js";
import { changeComparison, createComparison, readComparison } from "./comparisons.js";
import { previewViewer, readSession } from "./web-auth.js";
import { indexDraft, searchSections } from "./search.js";
import { onlyApex, registerWebRoutes } from "./web.js";
import {
  getDraftRawUrl,
  getDraftRefFromHost,
  getHomeUrl,
  getRequestBaseUrl,
  slugProblem
} from "./public-url.js";

// What scripted drafts cannot do, reported by /api/check so agents can plan
// around the sandbox before they build a page.
const SANDBOX_LIMITS = [
  "script src (external scripts)",
  "fetch, XHR, WebSocket, and EventSource",
  "localStorage, sessionStorage, indexedDB, and cookies",
  "alert, confirm, and prompt",
  "workers",
  "forms",
  "iframes, embeds, and objects",
  "meta refresh"
];

export function createApp() {
  const app = express();
  app.set("trust proxy", config.trustedProxies);
  const limitReads = createReadLimiter();
  const uploadIpRateLimit = createRateLimiter({
    windowMs: Number(process.env.UPLOAD_IP_RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.UPLOAD_IP_RATE_LIMIT_MAX || 60),
    key: clientIp
  });
  const diffRateLimit = createRateLimiter({
    windowMs: Number(process.env.DIFF_RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.DIFF_RATE_LIMIT_MAX || 30),
    key: clientIp,
    onLimit(req, res) {
      const error = "Too many version comparisons. Try again in a minute.";
      if (req.accepts(["html", "json"]) === "json") return res.json({ ok: false, error });
      res.type("html").send(renderActionError(error));
    }
  });
  const uploadKeyRateLimit = createRateLimiter({
    windowMs: Number(process.env.UPLOAD_RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.UPLOAD_RATE_LIMIT_MAX || 30),
    key: (req) => req.auth.id
  });

  app.use(noStoreHeaders);

  // Registered before the shared /api JSON parser: upload bodies are parsed
  // after auth, with a limit sized to the caller's HTML budget, so requests
  // without a key are rejected before their body is read.
  app.post(
    ["/api/uploads", "/api/v2/uploads", "/api/v2/uploads/replay"],
    (_req, res, next) => {
      // The CLI must distinguish a refusal here from a gateway error after commit.
      res.set("X-Postplan-Upload", "1");
      next();
    },
    uploadIpRateLimit,
    requireUploadAuth,
    uploadKeyRateLimit,
    uploadJson,
    handleUpload
  );
  app.post("/api/check", uploadIpRateLimit, requireUploadAuth, uploadJson, handleCheck);

  // Scoped to /api so that draft GETs carrying a stray JSON body (some HTTP
  // clients always send Content-Type: application/json) can never fail with a
  // body-parser error instead of the draft HTML.
  app.use("/api", express.json());

  // Served on every host (apex and draft subdomains) so browsers that probe
  // /favicon.ico get postplan's icon instead of a 404. Immutable-cached: the
  // icon only changes with a deploy, and these override the global no-store.
  const favicons = [
    { path: "/favicon.svg", type: "image/svg+xml", body: readAsset("favicon.svg") },
    { path: "/favicon.ico", type: "image/png", body: readAsset("favicon.png") },
    { path: "/favicon.png", type: "image/png", body: readAsset("favicon.png") }
  ];
  for (const icon of favicons) {
    app.get(icon.path, (req, res) => {
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.type(icon.type).send(icon.body);
    });
  }

  app.get("/", (req, res, next) => {
    // Draft hosts fall through to the draft route at the end.
    if (getDraftRefFromRequest(req)) return next();
    // PostplanPro: the stock home page is a stub, so the apex opens the dashboard.
    res.redirect("/dashboard");
  });

  app.get("/healthz", async (req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ ok: true });
    } catch (error) {
      res.status(503).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/me", requireAuth, (req, res) => {
    res.json({
      accountId: req.auth.account_id,
      accountName: req.auth.account_name,
      apiKeyId: req.auth.id,
      apiKeyName: req.auth.name,
      flags: req.auth.flags
    });
  });

  // The "my docs" feed — shared with the dashboard (src/drafts.js).
  app.get("/api/drafts", requireAuth, async (req, res, next) => {
    try {
      const drafts = await listAccountDrafts(req.auth.account_id, {
        requestBaseUrl: getRequestBaseUrl(req), query: req.query.q
      });
      res.json({ ok: true, drafts });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/drafts/repos", requireAuth, async (req, res) => {
    const updated = await changeRepos(req.auth.account_id, req.body?.edits);
    res.json({ ok: true, updated });
  });

  app.post("/api/api-keys", requireAuth, async (req, res, next) => {
    try {
      const token = `pp_${randomToken(32)}`;
      const apiKeyId = newInternalId();
      const name = cleanText(req.body?.name) || "CLI API Key";

      await pool.query(
        `
          INSERT INTO api_keys (id, account_id, name, key_hash)
          VALUES ($1, $2, $3, $4)
        `,
        [apiKeyId, req.auth.account_id, name, sha256(token)]
      );

      res.status(201).json({
        ok: true,
        apiKey: {
          id: apiKeyId,
          name
        },
        token
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/api-keys/:apiKeyId/revoke", requireAuth, async (req, res, next) => {
    try {
      const result = await pool.query(
        `
          UPDATE api_keys
          SET revoked_at = now()
          WHERE id = $1
            AND account_id = $2
            AND revoked_at IS NULL
          RETURNING id
        `,
        [req.params.apiKeyId, req.auth.account_id]
      );

      if (!result.rowCount) {
        return res.status(404).json({ ok: false, error: "API key not found." });
      }

      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // Deleting a draft frees its custom URL.
  app.delete("/api/drafts/:draftId", requireAuth, async (req, res, next) => {
    try {
      const result = await pool.query(
        `
          UPDATE drafts
          SET deleted_at = now(), slug = NULL, updated_at = now()
          WHERE id = $1
            AND account_id = $2
            AND deleted_at IS NULL
          RETURNING id
        `,
        [req.params.draftId, req.auth.account_id]
      );

      if (!result.rowCount) {
        return res.status(404).json({ ok: false, error: "Draft not found." });
      }

      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  for (const action of ["disable", "private"]) {
    app.post(`/api/drafts/:draftId/${action}`, requireAuth, async (req, res) => {
      await restrictDraft(req.auth.account_id, req.params.draftId.trim().toLowerCase(), action, cleanText(req.body?.reason));
      res.json({ ok: true });
    });
  }

  app.post("/api/drafts/:ref/shares", requireAuth, async (req, res) => {
    const share = await createShare(req.auth.account_id, req.params.ref.trim().toLowerCase(), req.body?.version, req.body?.days, getHomeUrlForRequest(req));
    res.json({ ok: true, ...share });
  });
  app.get("/api/drafts/:ref/shares", requireAuth, async (req, res) => {
    res.json({ ok: true, shares: await listShares(req.auth.account_id, req.params.ref.trim().toLowerCase()) });
  });
  app.post("/api/shares/:id/revoke", requireAuth, async (req, res) => {
    await revokeShare(req.auth.account_id, req.params.id);
    res.json({ ok: true });
  });

  app.post("/api/comparisons", requireAuth, async (req, res) => {
    const id = await createComparison(req.auth.account_id, req.body || {});
    await comparisonReceipt(req, res, id, req.auth.account_id);
  });
  app.get("/api/comparisons/:id", limitReads(async (req, res) => {
    await comparisonReceipt(req, res, req.params.id, (await optionalAuth(req))?.account_id);
  }));
  app.post("/api/comparisons/:id/:action", requireAuth, async (req, res) => {
    await changeComparison(req.auth.account_id, req.params.id, req.params.action, req.body);
    await comparisonReceipt(req, res, req.params.id, req.auth.account_id);
  });

  // Favorites sort to the top of the dashboard and `postplan list`. `:ref` is
  // a draft ID or custom URL slug; only the owner can favorite a draft.
  app.post("/api/drafts/:ref/favorite", requireAuth, async (req, res, next) => {
    try {
      const favorite = req.body?.favorite;
      if (typeof favorite !== "boolean") {
        return res.status(400).json({ ok: false, error: "favorite must be true or false." });
      }
      const draftId = await setDraftFavorite(req.auth.account_id, req.params.ref.toLowerCase(), favorite);
      if (!draftId) {
        return res.status(404).json({ ok: false, error: "Draft not found on your account." });
      }
      res.json({ ok: true, draftId, favorite });
    } catch (error) {
      next(error);
    }
  });

  // Download one complete version. A share URL never grants API access.
  app.get("/api/drafts/:ref/source", limitReads(async (req, res, next) => {
    try {
      const auth = await optionalAuth(req);
      const number = req.query.version;
      if (number !== undefined && (typeof number !== "string" || !/^[1-9]\d{0,8}$/.test(number))) {
        throw httpError(400, "Invalid version.");
      }
      const { draft, version } = await findDraftVersion(req, req.params.ref.toLowerCase(), Number(number), ownerId(req, auth));
      if (!draft || !version) {
        return res.status(404).json({ ok: false, error: "Draft not found." });
      }
      const files = await versionFiles(version);
      const pages = await Promise.all(files.map(async page => ({
        path: page.path, html: await getHtmlObject(page.object_key)
      })));
      res.json({
        ok: true,
        draftId: draft.id,
        slug: draft.slug ?? null,
        title: version.title || draft.title,
        visibility: draft.is_private ? "private" : "public",
        versionNumber: Number(version.version_number),
        owned: draft.account_id === auth?.account_id,
        ...(draft.account_id === auth?.account_id && { harness: version.harness, model: version.model }),
        pages
      });
    } catch (error) {
      next(error);
    }
  }));

  app.get("/changes/:ref/:from/:to", onlyApex, diffRateLimit, limitReads(async (req, res) => {
    const { ref, from, to } = req.params;
    res.vary("Cookie").vary("Authorization").vary("Accept");
    const json = req.accepts(["html", "json"]) === "json";
    const viewer = ownerId(req, await optionalAuth(req));
    function missing() {
      if (json) return res.status(404).json({ ok: false, error: "Draft or version not found." });
      if (!viewer && config.sessionSecret && config.publicBaseUrl) {
        return res.status(404).type("html").send(renderSignIn({ next: req.path }));
      }
      return sendNotFound(res);
    }
    if (![from, to].every(n => /^[1-9]\d{0,8}$/.test(n))) return missing();
    const { draft, version: before } = await findDraftVersion(req, ref.toLowerCase(), Number(from), viewer);
    if (!before) return missing();
    // Resolve the second version by ID, even if the slug changes hands.
    const { version: after } = await findDraftVersion(req, draft.id, Number(to), viewer);
    if (!after) return missing();
    const changes = before.content_hash === after.content_hash ? [] :
      await pageChanges(await versionFiles(before), await versionFiles(after), viewer === draft.account_id);
    const result = {
      draftId: draft.id, from: Number(from), to: Number(to), changes,
      base: draftUrl(draft, getRequestBaseUrl(req), true)
    };
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    if (json) return res.json({ ok: true, ...result });
    res.type("html").send(renderChanges(result));
  }));

  registerWebRoutes(app, limitReads);

  app.get("/preview/:board/:version{/*path}", onlyApex, limitReads(async (req, res) => {
    const viewer = previewViewer(req);
    if (!viewer) return sendNotFound(res);
    const { rows } = await pool.query(
      `SELECT v.*, d.account_id FROM comparisons c JOIN comparison_entries e ON e.comparison_id = c.id
       JOIN draft_versions v ON v.id = e.version_id JOIN drafts d ON d.id = v.draft_id
       WHERE c.id = $1 AND c.account_id = $2 AND NOT c.is_public AND v.id = $3 AND d.account_id = $2
         AND d.is_private AND NOT d.access_disabled AND d.deleted_at IS NULL`,
      [req.params.board, viewer, req.params.version]
    );
    if (!rows.length) return sendNotFound(res);
    return servePrivateVersion(req, res, rows[0]);
  }));

  // A share resolves directly to a version, never to the draft URL parser.
  app.get("/s/:token{/*path}", onlyApex, limitReads(async (req, res) => {
    const version = await resolveShare(req.params.token);
    if (!version) {
      req.recordReadMiss("share", req.params.token);
      return sendNotFound(res);
    }
    return servePrivateVersion(req, res, version);
  }));

  // A draft subdomain maps its whole path. The apex uses /d/<draft>/...
  // Both accept a draft ID or custom URL.
  app.get("/{*path}", limitReads(async (req, res, next) => {
    try {
      const target = draftTarget(req);
      if (!target) {
        next();
        return;
      }
      await serveDraft(req, res, target);
    } catch (error) {
      next(error);
    }
  }));

  app.use((req, res) => {
    res.status(404).type("html").send(renderNotFound());
  });

  app.use((error, req, res, _next) => {
    // Express's own errors (such as an undecodable URL) set `status`.
    const status = error.statusCode || error.status || 500;
    const message = status >= 500 ? "Internal server error." : error.message;
    if (status >= 500) {
      console.error(error);
    }
    res.status(status).json({ ok: false, error: message, ...error.details });
  });

  return app;
}

async function versionFiles(version) {
  const extra = version.page_count > 1 ? (await pool.query(
    "SELECT path, object_key, content_hash, file_size FROM draft_pages WHERE draft_version_id = $1 ORDER BY path",
    [version.id]
  )).rows : [];
  // For multi-page versions, file_size and content_hash cover the whole folder.
  const index = {
    path: "index.html", object_key: version.object_key,
    file_size: version.file_size - extra.reduce((sum, page) => sum + page.file_size, 0),
    content_hash: extra.length ? null : version.content_hash
  };
  return [index, ...extra];
}

async function comparisonReceipt(req, res, id, accountId) {
  const base = getHomeUrlForRequest(req);
  const comparison = await readComparison(id, accountId, base).catch(error => {
    if (error.statusCode === 404) req.recordReadMiss?.("comparison", id);
    throw error;
  });
  res.json({ ok: true, url: `${base}/c/${id}`, ...comparison });
}

async function handleUpload(req, res, next) {
  try {
    const { filename, metadata = {}, draftId, description, operationId, expectedVersion, copyFrom } = req.body || {};
    const endpoint = req.path.toLowerCase().replace(/\/$/, "");
    const replayOnly = endpoint === "/api/v2/uploads/replay";
    const modern = replayOnly || endpoint === "/api/v2/uploads";
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw httpError(400, "Invalid metadata.");
    if (operationId !== undefined && (typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(operationId))) {
      throw httpError(400, "Invalid operation ID.");
    }
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw httpError(400, "Invalid base version.");
    }
    const inherit = req.body?.visibility === "inherit";
    const sources = inherit ? copyFrom : [];
    if (inherit && (!modern || !Array.isArray(sources) || !sources.length || sources.length > 2 || !sources.every(isDraftId))) {
      throw httpError(400, "Inheriting visibility requires the original draft IDs on the v2 upload endpoint.");
    }
    // Only explicit choices belong in the fingerprint. A retry can have a new local binding.
    const visibility = inherit ? undefined : req.body?.visibility;
    if (visibility !== undefined && (!modern || !["private", "public"].includes(visibility))) {
      throw httpError(400, "Specify private or public on the v2 upload endpoint.");
    }
    const project = cleanText(metadata.project);
    if (!validRepo(metadata.repoOrg, metadata.repoName, metadata.repoHost ?? null)) {
      if (metadata.repoExplicit === true) throw httpError(400, "Invalid repository tag.");
      // Older clients may send partial tags or names derived from local paths.
      delete metadata.repoOrg;
      delete metadata.repoName;
      delete metadata.repoHost;
    }
    for (const field of ["harness", "model"]) {
      const value = metadata[field];
      if (value == null) continue;
      if (typeof value !== "string" || !value.trim() || value.length > 100 || /[\p{Cc}\p{Cs}]/u.test(value)) {
        throw httpError(400, `Use 1 to 100 printable characters for ${field}.`);
      }
      metadata[field] = value.trim();
    }
    const sourceThread = cleanText(metadata.sourceThread, 1024);
    if (sourceThread && !/^t3-thread:\/\/v2\/[a-zA-Z0-9-]+\/[a-zA-Z0-9._:%-]+$/.test(sourceThread)) {
      throw httpError(400, "Expected a t3-thread://v2/ link.");
    }
    const capabilities = uploadCapabilities(req);
    const validation = validateUpload(requestPages(req.body), capabilities);

    if (!validation.ok) {
      return res.status(422).json({
        ok: false,
        errors: validation.errors,
        warnings: validation.warnings,
        issues: validation.issues
      });
    }

    const slug = normalizeSlug(req.body?.slug);
    const slugError = slug === null ? null : slugRequestProblem(slug, capabilities);
    if (slugError) {
      return res.status(slugError.status).json({ ok: false, error: slugError.message });
    }

    const { pages } = validation;
    const sections = searchSections(pages);
    const index = pages.find((page) => page.path === "index.html");
    const extraPages = pages.filter((page) => page !== index);
    const sourceIp = clientIp(req);
    // Railway's edge sets X-Railway-Request-Id and documents it for correlating
    // against network logs, so we store it verbatim rather than minting our own.
    const requestId = cleanText(req.get("x-railway-request-id"));
    const cleanDescription = cleanText(description, 1000);

    const result = await withTransaction(async (client) => {
      // Serialize identical operations before resolving a slug or creating any objects.
      const uploadPath = modern ? "/api/v2/uploads" : "/api/uploads";
      const fingerprintFor = path => sha256(JSON.stringify([path, draftId, slug, expectedVersion,
        visibility, validation.contentHash, cleanDescription,
        ...(metadata.repoExplicit === true ? [metadata.repoOrg, metadata.repoName, metadata.repoHost] : []),
        ...(metadata.harness || metadata.model ? [metadata.harness, metadata.model] : [])]));
      const fingerprint = fingerprintFor(uploadPath);
      const accountId = req.auth.account_id;
      let saved;
      if (operationId) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify([accountId, operationId])]);
        const { rows } = await client.query(
          "SELECT fingerprint, receipt FROM upload_operations WHERE account_id = $1 AND operation_id = $2",
          [accountId, operationId]
        );
        if (rows.length) {
          // Older servers stored the literal upload path. Keep those receipts
          // valid for the original spelling and for the optional trailing slash.
          const stored = rows[0].fingerprint;
          if (stored !== fingerprint && stored !== fingerprintFor(uploadPath + "/") && stored !== fingerprintFor(req.path)) {
            throw httpError(409, "Operation ID was used for a different upload.", { code: "operation_conflict" });
          }
          saved = rows[0].receipt;
        }
      }
      // This separate endpoint must never start a write, even on older servers
      // that would ignore an unfamiliar option in the upload body.
      if (replayOnly && !saved) {
        throw httpError(409, "No matching receipt. Recover the other upload or choose --private or --public explicitly.",
          { code: "audience_required" });
      }
      // Replay by immutable ID even if the slug moved. Check the current
      // audience of every source under the same locks as a fresh upload.
      const targetId = saved?.draftId ?? draftId;
      const targetSlug = saved ? null : slug;
      const drafts = await lockUploadDrafts(client, accountId, targetId, targetSlug, sources);
      const slugDraft = targetSlug && drafts.find(d => d.slug === targetSlug);
      if (!slugDraft && isDraftId(targetSlug)) throw httpError(422, slugProblem(targetSlug));
      if (slugDraft && slugDraft.account_id !== req.auth.account_id) {
        throw httpError(409, `The custom URL "${slug}" belongs to another account.`);
      }
      if (slugDraft && draftId && slugDraft.id !== draftId) {
        throw httpError(
          409,
          `The custom URL "${slug}" already names draft ${slugDraft.id}. Upload with --slug alone to update it.`
        );
      }

      const existingDraft = slugDraft || drafts.find(d => d.id === targetId);
      if (!existingDraft && targetId) {
        if (saved) throw httpError(409, "The original upload was deleted. No new draft was created.", { code: "target_unavailable" });
        throw httpError(404, "Draft not found.", { code: "not_found" });
      }

      // A refused replay still acknowledges the original write. Only report it
      // after verifying the operation, owner and non-deleted target under lock.
      function replayConflict(code, reason) {
        const currentVisibility = existingDraft.is_private ? "private" : "public";
        return httpError(409, `Upload already committed to ${saved.draftId} v${saved.versionNumber}. ${reason} No new upload was made.`,
          { code, committed: { ...saved, operationId }, currentVisibility });
      }
      if (existingDraft?.access_disabled || (existingDraft?.disabled_at && !existingDraft.is_private)) {
        if (saved) throw replayConflict("target_unavailable", "The draft is disabled.");
        throw httpError(409, "Draft is disabled.", { code: "draft_disabled" });
      }
      let requested = visibility;
      for (const id of sources) {
        const source = drafts.find(d => d.id === id);
        if (!source || source.access_disabled || (source.disabled_at && !source.is_private)) {
          if (saved) throw replayConflict("source_unavailable", "Cannot verify the original draft's visibility.");
          throw httpError(409, "Cannot verify the original draft's visibility. Choose --private or --public explicitly.",
            { code: "source_unavailable" });
        }
        if (source.is_private) requested = "private";
      }
      const isPrivate = existingDraft ? Boolean(existingDraft.is_private) : requested === "private";
      const currentVisibility = isPrivate ? "private" : "public";
      if (requested && requested !== currentVisibility) {
        if (saved) throw replayConflict("visibility_conflict", `The draft is currently ${currentVisibility}.`);
        throw httpError(409, "Visibility mismatch. Use the privacy controls or publish a separate draft with --new.");
      }
      if (saved) return { ...saved, slug: existingDraft.slug, visibility: currentVisibility, replayed: true };
      const currentVersion = existingDraft?.current_version_id
        ? (
            await client.query(
              "SELECT id, version_number, content_hash, harness, model FROM draft_versions WHERE id = $1",
              [existingDraft.current_version_id]
            )
          ).rows[0]
        : null;
      // Re-sending identical content (a blind retry) keeps the current version.
      const unchanged = currentVersion?.content_hash === validation.contentHash;

      const versionNumberNow = Number(currentVersion?.version_number);
      // The pinned 0.0.5 publisher updates a public draft by ID without a base version.
      const legacyUpdate = !modern && capabilities.fullAccess && !isPrivate &&
        draftId && !slug && metadata.cliVersion === "0.0.5" && expectedVersion === undefined;
      if ((!existingDraft && expectedVersion !== undefined) ||
          (currentVersion && !unchanged && !legacyUpdate && expectedVersion !== versionNumberNow)) {
        const changesUrl = expectedVersion && expectedVersion < versionNumberNow
          ? `${getHomeUrlForRequest(req)}/changes/${existingDraft.id}/${expectedVersion}/${versionNumberNow}` : undefined;
        throw httpError(409, `Version conflict. Download the current draft${currentVersion ? " (v" + versionNumberNow + ")" : ""} and reconcile your edits with the latest CLI. Use --new only for an independent copy.${changesUrl ? " Review changes at " + changesUrl : ""}`,
          { code: "version_conflict", changesUrl, currentVersion: versionNumberNow || null, draftId: existingDraft?.id, expectedVersion: expectedVersion ?? null });
      }
      const draft = existingDraft || { id: newDraftId(), is_private: isPrivate };
      if (isPrivate) await client.query("SELECT set_config('postplan.private_draft', $1, true)", [draft.id]);
      const title = validation.title || existingDraft?.title || filename || "Untitled Draft";
      let versionId = currentVersion?.id;
      let versionNumber = Number(currentVersion?.version_number);

      if (!unchanged) {
        versionNumber = existingDraft
          ? Number(
              (
                await client.query(
                  "SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM draft_versions WHERE draft_id = $1",
                  [draft.id]
                )
              ).rows[0].next_version
            )
          : 1;
        versionId = newInternalId();
        await insertVersion(client, {
          req,
          draft,
          existingDraft,
          versionId,
          versionNumber,
          title,
          validation,
          index,
          extraPages,
          filename,
          metadata,
          sourceIp,
          requestId,
          cleanDescription,
          slug
        });
      }

      if (!unchanged) await indexDraft(client, draft.id, versionId, sections);

      // A later upload can come from an unrelated checkout. Keep a corrected
      // tag unless the caller explicitly chose a different repository.
      const keepRepo = existingDraft && metadata.repoExplicit !== true;
      await client.query(
        `
          UPDATE drafts
          SET current_version_id = $1,
              title = $2,
              description = COALESCE($3, description),
              repo_org = COALESCE($4, repo_org),
              repo_name = COALESCE($5, repo_name),
              repo_host = CASE WHEN $4::text IS NULL THEN repo_host ELSE $6 END,
              slug = COALESCE($7, slug),
              project = COALESCE($10, project),
              source_thread = COALESCE(source_thread, $11),
              updated_at = CASE WHEN $9::boolean THEN updated_at ELSE now() END
          WHERE id = $8
        `,
        [
          versionId,
          title,
          cleanDescription,
          keepRepo ? null : cleanText(metadata.repoOrg),
          keepRepo ? null : cleanText(metadata.repoName),
          keepRepo ? null : cleanText(metadata.repoHost),
          slug,
          draft.id,
          unchanged, project, sourceThread
        ]
      );

      const receipt = {
        created: !existingDraft,
        visibility: currentVisibility,
        unchanged,
        draftId: draft.id,
        slug: slug || existingDraft?.slug || null,
        versionId,
        versionNumber,
        harness: (unchanged ? currentVersion.harness : metadata.harness) ?? null,
        model: (unchanged ? currentVersion.model : metadata.model) ?? null,
        title
      };
      if (operationId) {
        await client.query(
          "INSERT INTO upload_operations (account_id, operation_id, fingerprint, receipt) VALUES ($1, $2, $3, $4)",
          [accountId, operationId, fingerprint, receipt]
        );
      }
      return { ...receipt, replayed: false };
    });

    const urlOptions = {
      draftId: result.slug || result.draftId,
      publicBaseUrl: config.publicBaseUrl,
      requestBaseUrl: getRequestBaseUrl(req)
    };
    const target = { id: result.draftId, slug: result.slug, is_private: result.visibility === "private" };
    const publicUrl = draftUrl(target, urlOptions.requestBaseUrl);
    const multiPage = pages.length > 1;

    res.status(result.created ? 201 : 200).json({
      ok: true,
      ...result,
      operationId, requestId,
      contentHash: validation.contentHash,
      totalBytes: validation.totalBytes,
      account: { id: req.auth.account_id, name: req.auth.account_name },
      publicUrl,
      rawUrl: getDraftRawUrl(urlOptions),
      // Built from the draft ID, which never moves: a slug can be renamed
      // and later claimed by another draft. Multi-page URLs end in "/" so
      // relative links between pages resolve.
      versionUrl: `${draftUrl(target, urlOptions.requestBaseUrl, true)}/v/${
        result.versionNumber
      }${multiPage ? "/" : ""}`,
      pages: multiPage
        ? pages.map((page) => ({ path: page.path, url: `${publicUrl}/${page.path}` }))
        : undefined,
      warnings: validation.warnings
    });
  } catch (error) {
    // Two uploads racing to claim the same new custom URL.
    if (error.code === "23505" && error.constraint === "drafts_slug_idx") {
      return res.status(409).json({ ok: false, error: "That custom URL was just taken. Pick another." });
    }
    next(error);
  }
}

// Stores a new version: page objects, the draft row for a new draft, the
// version and page rows, and the upload event. Runs inside the upload
// transaction.
async function insertVersion(client, {
  req,
  draft,
  existingDraft,
  versionId,
  versionNumber,
  title,
  validation,
  index,
  extraPages,
  filename,
  metadata,
  sourceIp,
  requestId,
  cleanDescription,
  slug
}) {
  const { pages } = validation;
  const objectKey = `drafts/${draft.id}/versions/${versionId}.html`;
  const pageObjectKey = (page) => `drafts/${draft.id}/versions/${versionId}/${page.path}`;

  await Promise.all([
    putHtmlObject(objectKey, index.html),
    ...extraPages.map((page) => putHtmlObject(pageObjectKey(page), page.html))
  ]);

  if (!existingDraft) {
    await client.query(
      `
        INSERT INTO drafts (id, account_id, title, description, repo_org, repo_name, repo_host, slug, is_private, disabled_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `,
      [
        draft.id,
        req.auth.account_id,
        title,
        cleanDescription,
        cleanText(metadata.repoOrg),
        cleanText(metadata.repoName),
        cleanText(metadata.repoHost),
        slug, draft.is_private, draft.is_private ? new Date() : null
      ]
    );
  }

  const externalImageHosts = [
    ...new Set(pages.flatMap((page) => page.stats.externalImageHosts))
  ].sort();

  await client.query(
    `
      INSERT INTO draft_versions (
        id, draft_id, version_number, object_key, content_hash, file_size,
        created_by_api_key_id, source_ip, user_agent, cli_version,
        git_branch, git_commit_sha, original_filename,
        git_commit_subject, git_dirty, request_id, has_inline_script,
        external_image_hosts, ci_run_url, ci_actor, page_count, title, harness, model
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
              $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
    `,
    [
      versionId,
      draft.id,
      versionNumber,
      objectKey,
      validation.contentHash,
      validation.totalBytes,
      req.auth.id,
      sourceIp,
      req.get("user-agent") || null,
      cleanText(metadata.cliVersion),
      cleanText(metadata.gitBranch),
      cleanText(metadata.gitCommitSha),
      cleanText(filename),
      cleanText(metadata.gitCommitSubject),
      typeof metadata.gitDirty === "boolean" ? metadata.gitDirty : null,
      requestId,
      index.hasScripts,
      JSON.stringify(externalImageHosts),
      cleanText(metadata.ciRunUrl),
      cleanText(metadata.ciActor),
      pages.length, title, metadata.harness ?? null, metadata.model ?? null
    ]
  );

  for (const page of extraPages) {
    await client.query(
      `
        INSERT INTO draft_pages (
          draft_version_id, path, object_key, content_hash, file_size, title, has_inline_script
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [versionId, page.path, pageObjectKey(page), sha256(page.html), page.bytes, page.title, page.hasScripts]
    );
  }

  await client.query(
    `
      INSERT INTO upload_events (
        id, draft_id, draft_version_id, api_key_id, event_type,
        source_ip, user_agent, metadata_json
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `,
    [
      newEventId(),
      draft.id,
      versionId,
      req.auth.id,
      existingDraft ? "draft.updated" : "draft.created",
      sourceIp,
      req.get("user-agent") || null,
      metadata
    ]
  );
}

// A read-only preflight: what the caller can publish, and whether a given
// upload body would pass. It never creates a draft.
async function handleCheck(req, res, next) {
  try {
    const body = req.body || {};
    const capabilities = uploadCapabilities(req);
    const report = {
      ok: true,
      account: { id: req.auth.account_id, name: req.auth.account_name, apiKeyName: req.auth.name },
      flags: capabilities.flags,
      limits: { maxBytes: capabilities.maxBytes, maxPages: capabilities.maxPages },
      capabilities: {
        // Always true now; kept for older CLIs that print it.
        inlineScripts: true,
        fullAccess: capabilities.fullAccess,
        privateDrafts: true,
        safeUpdates: true,
        versionAttribution: true,
        repoEdits: true,
        versionDiffs: true,
        comparisons: true,
        inlineModules: true,
        inlineHandlers: true,
        multiPage: capabilities.maxPages > 1,
        customUrls: capabilities.customUrls,
        externalAssets: "https images, video, audio, fonts, and stylesheets",
        blockedInSandbox: capabilities.fullAccess ? FULL_ACCESS_LIMITS : SANDBOX_LIMITS
      }
    };

    if (body.html !== undefined || body.files !== undefined) {
      const validation = validateUpload(requestPages(body), capabilities);
      Object.assign(report, {
        ok: validation.ok,
        totalBytes: validation.totalBytes,
        pages: validation.pages.map((page) => ({
          path: page.path,
          bytes: page.bytes,
          title: page.title,
          hasScripts: page.hasScripts
        })),
        issues: validation.issues,
        errors: validation.errors,
        warnings: validation.warnings
      });
    }

    const slug = normalizeSlug(body.slug);
    if (slug !== null) {
      report.slug = await slugStatus(slug, req, capabilities);
      if (report.slug.status === "unavailable" || report.slug.status === "taken") {
        report.ok = false;
      }
    }

    res.json(report);
  } catch (error) {
    next(error);
  }
}

// What this request may publish. Shared by uploads and /api/check so a
// passing check means the upload passes too.
function uploadCapabilities(req) {
  const flags = req.auth.flags || [];
  const { limits } = config;
  const fullAccess = config.fullAccessAccountIds.includes(req.auth.account_id);
  return {
    flags,
    fullAccess,
    maxBytes: uploadMaxBytes({ largeUploads: flags.includes(FLAGS.largeUploads), fullAccess }),
    maxPages: limits.maxPages,
    customUrls: flags.includes(FLAGS.customUrls)
  };
}

const uploadJsonParsers = new Map();

// JSON body parsing for uploads, sized to the caller's HTML budget. JSON can
// spend up to 6 bytes per HTML byte: standard encoders write "<" (Go) or "é"
// (Python) as \uXXXX escapes. 6x accepts any encoding of an in-limit page;
// validateUpload then enforces the decoded limit. The extra MiB covers metadata.
function uploadJson(req, res, next) {
  const { maxBytes } = uploadCapabilities(req);
  if (!uploadJsonParsers.has(maxBytes)) {
    uploadJsonParsers.set(maxBytes, express.json({ limit: maxBytes * 6 + 1024 * 1024 }));
  }
  uploadJsonParsers.get(maxBytes)(req, res, (error) => {
    if (error?.type === "entity.too.large") {
      const message = `Upload is over the ${formatBytes(maxBytes)} HTML limit for this account.`;
      return res.status(413).json({ ok: false, error: message, errors: [message] });
    }
    next(error);
  });
}

// An upload is one document (`html`) or a folder of pages (`files`).
function requestPages(body) {
  if (Array.isArray(body?.files)) {
    return body.files.map((file) => ({ path: file?.path, html: file?.html }));
  }
  return [{ path: "index.html", html: body?.html }];
}

// Returns null when no slug was sent. Any other value goes through
// slugProblem, so a blank or non-string slug is rejected, not ignored.
function normalizeSlug(value) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function slugRequestProblem(slug, capabilities) {
  if (!capabilities.customUrls) {
    return {
      status: 403,
      message: "Custom URLs are not enabled for this account. Upload without --slug."
    };
  }
  // A 26-character slug could predate longer IDs. Check availability under
  // the existing slug lookup before refusing to assign a new one.
  if (isDraftId(slug)) return null;
  const problem = slugProblem(slug);
  return problem ? { status: 422, message: problem } : null;
}

async function slugStatus(slug, req, capabilities) {
  const problem = slugRequestProblem(slug, capabilities);
  if (problem) return { slug, status: "unavailable", message: problem.message };

  const result = await pool.query(
    "SELECT account_id FROM drafts WHERE slug = $1 AND deleted_at IS NULL LIMIT 1",
    [slug]
  );
  const owner = result.rows[0];
  if (!owner && isDraftId(slug)) return { slug, status: "unavailable", message: slugProblem(slug) };
  if (!owner) return { slug, status: "available" };
  if (owner.account_id === req.auth.account_id) return { slug, status: "yours" };
  return { slug, status: "taken", message: `The custom URL "${slug}" belongs to another account.` };
}

// Splits a draft request into the draft reference and the path segments
// below the draft root. Returns null for requests that are not for a draft.
// "/d/<ref>" gives [] (no trailing slash); "/d/<ref>/" gives [""].
function draftTarget(req) {
  // Decode each segment once, as Express route params did. An undecodable
  // segment or an encoded "/" names no draft or page.
  const segments = [];
  for (const raw of req.path.split("/").slice(1)) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment.includes("/")) return null;
    segments.push(segment);
  }
  const hostRef = getDraftRefFromRequest(req);
  if (hostRef) return { ref: hostRef, segments };
  if (segments[0] !== "d" || !segments[1]) return null;
  return { ref: segments[1].toLowerCase(), segments: segments.slice(2) };
}

// All clients get the same response. Single-page full-access drafts open in
// the viewer shell. Their /raw URL still serves the exact bytes.
//
// Below the draft root: "v/<n>/" pins a version, "raw" (or "raw/") names the
// index page, and anything else names a page of a multi-page version.
async function serveDraft(req, res, { ref, segments }) {
  let parts = segments;
  let versionNumber;
  if (parts[0] === "v") {
    if (!/^[1-9]\d{0,8}$/.test(parts[1] || "")) return sendNotFound(res);
    versionNumber = Number(parts[1]);
    parts = parts.slice(2);
  }
  const { draft, version } = await findDraftVersion(req, ref, versionNumber, ownerId(req, await optionalAuth(req)));
  if (!draft || !version) return sendNotFound(res);
  return servePages(req, res, draft, version, parts);
}

// Shares and previews grant one version only, without the draft's history or storage bridge.
function servePrivateVersion(req, res, version) {
  if (!req.path.endsWith("/") && !req.params.path) return redirectWithSlash(req, res);
  const draft = { id: version.draft_id, account_id: version.account_id, is_private: true, versionOnly: true };
  return servePages(req, res, draft, version, req.params.path || [""]);
}

async function servePages(req, res, draft, version, parts) {
  const rawWithSlash = parts[0] === "raw" && parts.length === 2 && parts[1] === "";
  const raw = parts[0] === "raw" && (parts.length === 1 || rawWithSlash);
  if (raw) parts = [""];
  const multiPage = Number(version.page_count || 1) > 1;
  const pagePath = parts.join("/");

  // Relative links on ".../raw/" would resolve under "raw/"; ".../raw"
  // resolves them against the draft root, like the index page itself.
  if (rawWithSlash && multiPage) return redirectTo(req, res, req.path.slice(0, -1));

  if (pagePath === "" || pagePath === "index.html") {
    // Relative links between pages only resolve from a URL ending in "/".
    if (parts.length === 0 && multiPage) return redirectWithSlash(req, res);
    return sendPage(res, { draft, version, page: version, req, raw });
  }
  if (!multiPage) return sendNotFound(res);

  const candidates = pagePath.endsWith("/")
    ? [`${pagePath}index.html`]
    : pagePath.endsWith(".html")
      ? [pagePath]
      : [`${pagePath}.html`, `${pagePath}/index.html`];
  const result = await pool.query(
    "SELECT * FROM draft_pages WHERE draft_version_id = $1 AND path = ANY($2)",
    [version.id, candidates]
  );
  const page = candidates.map((path) => result.rows.find((row) => row.path === path)).find(Boolean);
  if (!page) return sendNotFound(res);
  if (page.path === `${pagePath}/index.html`) return redirectWithSlash(req, res);

  return sendPage(res, { draft, version, page, req });
}

// `page` is the version row for index.html, or a draft_pages row.
async function sendPage(res, { draft, version, page, req, raw = false }) {
  const html = await getHtmlObject(page.object_key);
  res.setHeader("X-Postplan-Draft-Id", draft.id);
  res.setHeader("X-Postplan-Draft-Version", String(Number(version.version_number)));
  if (draft.is_private) {
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    res.vary("Cookie").vary("Authorization");
  }
  if (!raw && config.fullAccessAccountIds.includes(draft.account_id)) {
    return sendFullAccessPage(req, res, { draft, version, html });
  }
  // PostplanPro: /raw never runs scripts, so a browser sees the same inert
  // page an agent reads.
  const allowInlineScripts =
    !raw &&
    page.has_inline_script === true &&
    Boolean(version.created_by_api_key_id) &&
    version.created_by_api_key_id !== publicUploadAuth.id;
  res.append("Content-Security-Policy", draftContentSecurityPolicy({ allowInlineScripts }));
  res.type("html").send(html);
}

// PostplanPro: single-page drafts open in the viewer shell (see viewer.js).
// Pages of a multi-page draft are served directly so relative links resolve,
// with the same opaque-origin sandbox applied by CSP.
async function sendFullAccessPage(req, res, { draft, version, html }) {
  if (draft.versionOnly || Number(version.page_count || 1) > 1) {
    res.append("Content-Security-Policy", `sandbox ${FULL_ACCESS_SANDBOX}`);
    return res.type("html").send(html);
  }
  const versions = await pool.query(
    "SELECT version_number FROM draft_versions WHERE draft_id = $1 ORDER BY version_number",
    [draft.id]
  );
  res.type("html").send(
    renderViewer({
      html,
      draftId: draft.id,
      title: draft.title,
      versionNumbers: versions.rows.map((row) => Number(row.version_number)),
      currentVersion: Number(version.version_number),
      draftRoot: getDraftRefFromRequest(req) ? "" : `/d/${draft.id}`
    })
  );
}

function redirectWithSlash(req, res) {
  redirectTo(req, res, `${req.path}/`);
}

// Redirects within the draft, keeping the query. Only called for paths that
// start with a draft root, "/raw", or "/v/<n>", so the target can never
// become a protocol-relative ("//host") URL.
function redirectTo(req, res, path) {
  const queryStart = req.originalUrl.indexOf("?");
  const query = queryStart === -1 ? "" : req.originalUrl.slice(queryStart);
  res.redirect(302, `${path}${query}`);
}

function sendNotFound(res) {
  res.status(404).type("html").send(renderNotFound());
}

// A CSP is the only thing kept from the old serving path. It never alters the
// bytes a curl/agent client reads, so it does not gate content in any way. For
// scripted drafts, the response-level sandbox deliberately omits
// allow-same-origin: JavaScript (inline scripts and inline handlers) can update
// its own DOM but gets an opaque origin, cannot read Postplan cookies/storage,
// and cannot act as the apex UI even when the HTML is fetched through a /d/...
// alias. New tabs are allowed without inheriting the draft's sandbox
// restrictions. Images, media, fonts, and stylesheets may load from any https
// host, so assets uploaded elsewhere (for example with file-upload) embed.
function draftContentSecurityPolicy({ allowInlineScripts = false } = {}) {
  const inline = allowInlineScripts ? "'unsafe-inline'" : "'none'";
  const directives = [
    "default-src 'none'",
    `script-src ${inline}`,
    `script-src-attr ${inline}`,
    "style-src 'unsafe-inline' https:",
    "img-src https: data:",
    "media-src https: data:",
    "font-src https: data:",
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri https:",
    "form-action 'none'"
  ];
  if (allowInlineScripts) {
    directives.push("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox");
  }
  return directives.join("; ");
}

// `ref` is a draft ID or a custom URL slug; the formats never overlap.
async function findDraftVersion(req, ref, versionNumber, accountId) {
  if (!isDraftId(ref) && slugProblem(ref)) {
    req.recordReadMiss("draft", ref);
    return { draft: null, version: null };
  }
  const draftResult = await pool.query(
    `
      SELECT *
      FROM drafts
      WHERE (id = $1 OR slug = $1)
        AND deleted_at IS NULL
        AND NOT access_disabled AND ((disabled_at IS NULL AND NOT is_private) OR (is_private AND drafts.account_id = $2))
      LIMIT 1
    `,
    [ref, accountId]
  );

  const draft = draftResult.rows[0] || null;
  if (!draft) {
    req.recordReadMiss("draft", ref);
    return { draft: null, version: null };
  }

  const versionResult = versionNumber
    ? await pool.query(
        `
          SELECT *
          FROM draft_versions
          WHERE draft_id = $1 AND version_number = $2
          LIMIT 1
        `,
        [draft.id, versionNumber]
      )
    : await pool.query("SELECT * FROM draft_versions WHERE id = $1 LIMIT 1", [
        draft.current_version_id
      ]);

  return { draft, version: versionResult.rows[0] || null };
}

// Lock sources and destination in the same order for concurrent copies in
// opposite directions. A slug can also be claimed by another account.
async function lockUploadDrafts(client, accountId, draftId, slug, sources = []) {
  if (!draftId && !slug && !sources.length) return [];
  const { rows } = await client.query(
    `SELECT * FROM drafts WHERE deleted_at IS NULL
       AND (slug = $1 OR (account_id = $2 AND (id = $3 OR id = ANY($4::text[]))))
     ORDER BY id FOR UPDATE`,
    [slug, accountId, draftId, sources]
  );
  return rows;
}

async function requireAuth(req, res, next) {
  const auth = await optionalAuth(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Missing or invalid API key." });
  }
  req.auth = auth;
  next();
}

// Uploads and /api/check need an account API key. The error tells the CLI
// user how to get one.
async function requireUploadAuth(req, res, next) {
  const auth = await optionalAuth(req);
  if (!auth) {
    const error = req.get("authorization")
      ? "API key was rejected. Run `postplan auth login` for a new key."
      : "Uploads need an account. Run `postplan auth login`, then try again.";
    return res.status(401).json({ ok: false, error });
  }
  req.auth = auth;
  next();
}

async function optionalAuth(req) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return findApiKeyByToken(match[1].trim());
}

function ownerId(req, auth) {
  if (getDraftRefFromRequest(req)) return null;
  return auth?.account_id || readSession(req)?.accountId || null;
}

function readAsset(name) {
  return readFileSync(new URL(`./assets/${name}`, import.meta.url));
}

function noStoreHeaders(req, res, next) {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  next();
}

function getHomeUrlForRequest(req) {
  return getHomeUrl({
    publicBaseUrl: config.publicBaseUrl,
    requestBaseUrl: getRequestBaseUrl(req)
  });
}

function getDraftRefFromRequest(req) {
  return getDraftRefFromHost({
    publicBaseUrl: config.publicBaseUrl,
    host: req.hostname || req.get("host")
  });
}

function cleanText(value, maxLength = 255) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}
