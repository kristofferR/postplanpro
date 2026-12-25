import express from "express";
import { fileURLToPath } from "node:url";
import { libraryPage } from "./dashboard.js";
import { createShare, listShares, revokeShare, restrictDraft } from "./access.js";
import { listComparisons, readComparison, createComparison, changeComparison } from "./comparisons.js";
import { config } from "./config.js";
import { findOrCreateAccountForIdentity, pool } from "./db.js";
import { newInternalId } from "./ids.js";
import { clientIp } from "./client-ip.js";
import { createRateLimiter } from "./rate-limit.js";
import { randomToken, sha256 } from "./crypto.js";
import { getAccountDraftWithVersions, listAccountDrafts, loadDashboardSnippets, setDraftFavorite } from "./drafts.js";
import { getDraftRefFromHost, getHomeUrl, getRequestBaseUrl } from "./public-url.js";
import { buildAuthorizeUrl, buildPkce, exchangeCode, verifyIdToken } from "./shoo.js";
import {
  clearAuthStateCookie,
  clearSessionCookie,
  createAuthStateCookie,
  createSessionCookie,
  readAuthState,
  readSession,
  previewCookie
} from "./web-auth.js";
import {
  renderAuthError,
  renderCliAuth,
  renderCliAuthKey,
  renderActionError,
  renderComparison,
  renderShare,
  renderDashboard,
  renderDraftDetail,
  renderSignIn
} from "./render-web.js";

// Server-rendered web UI: shoo sign-in, the drafts dashboard, and the /cli/auth
// key page. Apex-domain only — on draft subdomains these paths fall through to
// the 404 handler so a draft origin can never serve dashboard UI.
export function registerWebRoutes(app, limitReads) {
  const web = [onlyApex, requireConfigured];
  app.get("/assets/geist-latin.woff2", onlyApex, (req, res) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.sendFile("geist-latin.woff2", { root: fileURLToPath(new URL("./assets/", import.meta.url)) });
  });
  const ownerPost = [...web, express.urlencoded({ extended: false }), (req, res, next) => {
    if (req.get("origin") !== new URL(webOrigin()).origin) return res.sendStatus(403);
    const session = readSession(req);
    if (!session) return res.redirect(303, "/dashboard");
    req.accountId = session.accountId;
    next();
  }];
  const keyMintRateLimit = createRateLimiter({
    windowMs: Number(process.env.KEY_MINT_RATE_LIMIT_WINDOW_MS || 3_600_000),
    max: Number(process.env.KEY_MINT_RATE_LIMIT_MAX || 10),
    key: (req) => readSession(req)?.accountId || clientIp(req) || "anonymous"
  });

  app.get("/auth/sign-in", ...web, (req, res) => {
    const { verifier, challenge, state } = buildPkce();
    const next = safeNextPath(req.query.next);
    res.append(
      "Set-Cookie",
      createAuthStateCookie({ state, verifier, next })
    );
    res.redirect(buildAuthorizeUrl({ redirectUri: callbackUrl(), state, challenge }));
  });

  app.get("/auth/callback", ...web, async (req, res, next) => {
    try {
      res.append("Set-Cookie", clearAuthStateCookie());

      // The only error shoo redirects back is user consent denial.
      if (req.query.error === "access_denied") {
        return res
          .status(403)
          .type("html")
          .send(
            renderAuthError({
              message:
                "Sign-in was cancelled or consent was declined. Postplan uses your email and profile picture to identify your account — retry and approve to continue."
            })
          );
      }

      const authState = readAuthState(req);
      const { code, state } = req.query;
      if (!authState || typeof state !== "string" || state !== authState.state) {
        return res
          .status(400)
          .type("html")
          .send(renderAuthError({ message: "Sign-in expired or state mismatch. Please retry." }));
      }
      if (typeof code !== "string" || !code) {
        return res
          .status(400)
          .type("html")
          .send(renderAuthError({ message: "Missing authorization code." }));
      }

      // Exchange/verification failures are expected OAuth outcomes (expired
      // or replayed 120s codes, shoo hiccups) — render a retryable page, not
      // the JSON 500 handler.
      let claims;
      try {
        const tokens = await exchangeCode({
          code,
          verifier: authState.verifier,
          redirectUri: callbackUrl()
        });
        claims = await verifyIdToken(tokens.id_token, { audOrigin: webOrigin() });
      } catch (error) {
        console.error("shoo sign-in failed:", error.message);
        return res
          .status(502)
          .type("html")
          .send(renderAuthError({ message: "Sign-in could not be completed. Please retry." }));
      }

      const account = await findOrCreateAccountForIdentity({
        provider: "shoo",
        subject: claims.pairwise_sub,
        // Profile claims are present only with pii consent, and each is
        // individually optional (depends on the Google profile). Blank or
        // whitespace-only strings mean "absent", never a stored value.
        profile: {
          email: claimText(claims.email),
          emailVerified: typeof claims.email_verified === "boolean" ? claims.email_verified : null,
          displayName: claimText(claims.name),
          pictureUrl: claimText(claims.picture),
          piiSubject: claimText(claims.pii_sub)
        }
      });

      res.append("Set-Cookie", createSessionCookie(account));
      res.append("Set-Cookie", previewCookie(null));
      res.redirect(safeNextPath(authState.next));
    } catch (error) {
      next(error);
    }
  });

  app.post("/auth/sign-out", onlyApex, (req, res) => {
    res.append("Set-Cookie", clearSessionCookie());
    res.append("Set-Cookie", previewCookie(null));
    res.redirect("/");
  });

  app.get("/dashboard", ...web, async (req, res, next) => {
    try {
      const session = readSession(req);
      if (!session) {
        return res.type("html").send(renderSignIn({ next: req.originalUrl }));
      }
      const params = req.query;
      const query = typeof params.q === "string" && !["new", "comparisons"].includes(params.view)
        ? params.q.trim().slice(0, 250) : "";
      const requestBaseUrl = getRequestBaseUrl(req);
      const [drafts, comparisons, results] = await Promise.all([
        listAccountDrafts(session.accountId, { requestBaseUrl }),
        listComparisons(session.accountId),
        query ? listAccountDrafts(session.accountId, { requestBaseUrl, query, deferSnippets: true }) : undefined
      ]);
      const model = libraryPage({ session, drafts, results, query, comparisons, params });
      if (query) await loadDashboardSnippets(session.accountId, query, model.range);
      // Owner forms need a same-origin Origin header and the dashboard's return filters.
      res.setHeader("Referrer-Policy", "same-origin");
      res.type("html").send(renderDashboard(model));
    } catch (error) {
      next(error);
    }
  });

  app.get("/dashboard/drafts/:draftId", ...web, async (req, res, next) => {
    try {
      const session = readSession(req);
      if (!session) {
        return res.type("html").send(renderSignIn({ next: req.originalUrl }));
      }
      const result = await getAccountDraftWithVersions(session.accountId, req.params.draftId, {
        requestBaseUrl: getRequestBaseUrl(req)
      });
      if (!result) return next();
      res.setHeader("Referrer-Policy", "same-origin");
      res.type("html").send(
        renderDraftDetail({
          session,
          draft: result.draft,
          versions: result.versions,
          shares: result.draft.visibility === "private" ? await listShares(session.accountId, result.draft.draftId) : []
        })
      );
    } catch (error) {
      next(error);
    }
  });

  app.post("/dashboard/drafts/:id/share", ...ownerPost, async (req, res) => {
    const share = await createShare(req.accountId, req.params.id, Number(req.body.version),
      req.body.days ? Number(req.body.days) : null, webOrigin());
    res.type("html").send(renderShare(share, req.params.id));
  });
  app.post("/dashboard/drafts/:id/revoke", ...ownerPost, async (req, res) => {
    await revokeShare(req.accountId, req.body.share);
    res.redirect(303, "/dashboard/drafts/" + encodeURIComponent(req.params.id));
  });
  for (const action of ["private", "disable"]) {
    app.post(`/dashboard/drafts/:id/${action}`, ...ownerPost, async (req, res) => {
      await restrictDraft(req.accountId, req.params.id, action);
      res.redirect(303, "/dashboard/drafts/" + encodeURIComponent(req.params.id));
    });
  }

  app.post("/dashboard/comparisons", ...ownerPost, async (req, res) => {
    const entries = [req.body.draft].flat().filter(Boolean).map(value => {
      // Honor the revision shown in the picker even if another agent just edited it.
      const [ref, number] = value.split("@");
      return { ref, version: number === undefined ? undefined : Number(number) };
    });
    const id = await createComparison(req.accountId, {
      title: req.body.title, isPublic: req.body.public === "on", entries
    });
    res.redirect(303, "/c/" + id);
  });
  app.get("/c/:id", onlyApex, limitReads(async (req, res) => {
    const session = readSession(req);
    const comparison = await readComparison(req.params.id, session?.accountId, getRequestBaseUrl(req)).catch(error => {
      if (error.statusCode === 404) {
        req.recordReadMiss("comparison", req.params.id);
        if (!session) return null;
      }
      throw error;
    });
    if (!comparison) return res.status(404).type("html").send(renderSignIn({ next: req.path }));
    if (comparison.owner && !comparison.isPublic) res.append("Set-Cookie", previewCookie(session.accountId));
    if (comparison.owner) res.setHeader("Referrer-Policy", "same-origin");
    res.vary("Cookie");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.type("html").send(renderComparison(comparison, session));
  }));
  app.post("/c/:id/:action", ...ownerPost, async (req, res) => {
    const { ref, letter, versionId, version } = req.body;
    await changeComparison(req.accountId, req.params.id, req.params.action,
      { ref, letter, versionId, version: version ? Number(version) : undefined });
    res.redirect(303, "/c/" + encodeURIComponent(req.params.id));
  });

  for (const [action, favorite] of [["favorite", true], ["unfavorite", false]]) {
    app.post(`/dashboard/drafts/:draftId/${action}`, ...ownerPost, async (req, res) => {
      const id = await setDraftFavorite(req.accountId, req.params.draftId, favorite);
      if (req.accepts(["html", "json"]) === "json") return res.status(id ? 200 : 404).json({ ok: Boolean(id), favorite });
      const referrer = req.get("referer");
      const previous = referrer && URL.canParse(referrer) ? new URL(referrer) : null;
      const query = previous?.origin === new URL(webOrigin()).origin && previous.pathname === "/dashboard" ? previous.search : "";
      res.redirect("/dashboard" + query);
    });
  }

  app.use(["/dashboard", "/c"], (error, req, res, next) => {
    if (res.headersSent || error.statusCode < 400 || error.statusCode >= 500 || !error.statusCode) return next(error);
    res.status(error.statusCode).type("html").send(renderActionError(error.message));
  });

  app.get("/cli/auth", ...web, async (req, res, next) => {
    try {
      const session = readSession(req);
      if (!session) {
        return res.type("html").send(renderSignIn({ next: "/cli/auth" }));
      }
      res.type("html").send(
        renderCliAuth({
          session,
          keys: await listAccountApiKeys(session.accountId)
        })
      );
    } catch (error) {
      next(error);
    }
  });

  // Mints a fresh named key for the signed-in account and shows it once.
  // POST + SameSite=Lax session cookie keeps cross-site requests out.
  app.post("/cli/auth/keys", ...web, keyMintRateLimit, async (req, res, next) => {
    try {
      const session = readSession(req);
      if (!session) {
        return res.type("html").send(renderSignIn({ next: "/cli/auth" }));
      }

      const token = `pp_${randomToken(32)}`;
      const keyName = `CLI · ${new Date().toISOString().slice(0, 10)}`;
      await pool.query(
        "INSERT INTO api_keys (id, account_id, name, key_hash) VALUES ($1, $2, $3, $4)",
        [newInternalId(), session.accountId, keyName, sha256(token)]
      );

      res.type("html").send(
        renderCliAuthKey({ session, token, keyName })
      );
    } catch (error) {
      next(error);
    }
  });

  app.post("/cli/auth/keys/:apiKeyId/revoke", ...web, async (req, res, next) => {
    try {
      const session = readSession(req);
      if (!session) {
        return res.type("html").send(renderSignIn({ next: "/cli/auth" }));
      }
      await pool.query(
        `
          UPDATE api_keys
          SET revoked_at = now()
          WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL
        `,
        [req.params.apiKeyId, session.accountId]
      );
      res.redirect("/cli/auth");
    } catch (error) {
      next(error);
    }
  });
}

async function listAccountApiKeys(accountId) {
  const result = await pool.query(
    `
      SELECT id, name, created_at, last_used_at
      FROM api_keys
      WHERE account_id = $1 AND revoked_at IS NULL
      ORDER BY created_at DESC
    `,
    [accountId]
  );
  return result.rows;
}

// Web sign-in needs a session secret and a configured public base URL (the
// shoo redirect_uri must be a stable, exact string — never request-derived).
function requireConfigured(req, res, next) {
  if (!config.sessionSecret || !config.publicBaseUrl) {
    return res
      .status(503)
      .type("html")
      .send(
        renderAuthError({
          message:
            "Web sign-in is not configured on this deployment (POSTPLAN_SESSION_SECRET / POSTPLAN_PUBLIC_BASE_URL)."
        })
      );
  }
  next();
}

export function onlyApex(req, res, next) {
  const draftRef = getDraftRefFromHost({
    publicBaseUrl: config.publicBaseUrl,
    host: req.hostname || req.get("host")
  });
  if (draftRef) return next("route");
  next();
}

function webOrigin() {
  return getHomeUrl({ publicBaseUrl: config.publicBaseUrl, requestBaseUrl: "" });
}

function callbackUrl() {
  return `${webOrigin()}/auth/callback`;
}

function claimText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

// Only allow same-site relative paths as post-login destinations, so the
// `next` param can never become an open redirect.
function safeNextPath(value) {
  if (typeof value !== "string") return "/dashboard";
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/dashboard";
  }
  return value;
}
