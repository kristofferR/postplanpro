import pg from "pg";
import { config, requireEnv } from "./config.js";
import { sha256 } from "./crypto.js";
import { DRAFT_ID_PATTERN, newInternalId } from "./ids.js";

const { Pool } = pg;
export const publicUploadAuth = {
  id: "key_public_upload",
  account_id: "acct_public_upload",
  name: "Public Uploads",
  account_name: "Public Uploads",
  flags: []
};

// Per-account feature flags, stored in accounts.flags. Set them with SQL:
//   UPDATE accounts SET flags = ARRAY['large-uploads', 'custom-urls']
//   WHERE id IN (SELECT account_id FROM identities WHERE email = '...');
export const FLAGS = {
  largeUploads: "large-uploads",
  customUrls: "custom-urls"
};

export const pool = new Pool({
  connectionString: requireEnv("DATABASE_URL", config.databaseUrl)
});

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      title TEXT NOT NULL,
      description TEXT,
      current_version_id TEXT,
      repo_org TEXT,
      repo_name TEXT,
      repo_host TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      deleted_at TIMESTAMPTZ,
      disabled_at TIMESTAMPTZ,
      disabled_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS draft_versions (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL REFERENCES drafts(id),
      version_number INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by_api_key_id TEXT NOT NULL REFERENCES api_keys(id),
      source_ip TEXT,
      user_agent TEXT,
      cli_version TEXT,
      git_branch TEXT,
      git_commit_sha TEXT,
      git_commit_subject TEXT,
      git_dirty BOOLEAN,
      original_filename TEXT,
      request_id TEXT,
      has_inline_script BOOLEAN,
      external_image_hosts JSONB,
      ci_run_url TEXT,
      ci_actor TEXT,
      UNIQUE (draft_id, version_number)
    );

    CREATE TABLE IF NOT EXISTS upload_events (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL REFERENCES drafts(id),
      draft_version_id TEXT REFERENCES draft_versions(id),
      api_key_id TEXT NOT NULL REFERENCES api_keys(id),
      event_type TEXT NOT NULL,
      source_ip TEXT,
      user_agent TEXT,
      metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS identities (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      provider TEXT NOT NULL,
      subject TEXT NOT NULL,
      email TEXT,
      email_verified BOOLEAN,
      display_name TEXT,
      picture_url TEXT,
      pii_subject TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_login_at TIMESTAMPTZ,
      UNIQUE (provider, subject)
    );

    -- Pages of a multi-page version other than index.html, which stays on
    -- draft_versions.object_key so single-page versions need no rows here.
    CREATE TABLE IF NOT EXISTS draft_pages (
      draft_version_id TEXT NOT NULL REFERENCES draft_versions(id),
      path TEXT NOT NULL,
      object_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      title TEXT,
      has_inline_script BOOLEAN NOT NULL,
      PRIMARY KEY (draft_version_id, path)
    );

    CREATE INDEX IF NOT EXISTS draft_versions_draft_id_idx ON draft_versions(draft_id);
    CREATE INDEX IF NOT EXISTS upload_events_draft_id_idx ON upload_events(draft_id);
    CREATE INDEX IF NOT EXISTS drafts_account_id_idx ON drafts(account_id);

    -- Backfill columns for databases created before they were introduced.
    ALTER TABLE identities ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE identities ADD COLUMN IF NOT EXISTS email_verified BOOLEAN;
    ALTER TABLE identities ADD COLUMN IF NOT EXISTS display_name TEXT;
    ALTER TABLE identities ADD COLUMN IF NOT EXISTS picture_url TEXT;
    ALTER TABLE identities ADD COLUMN IF NOT EXISTS pii_subject TEXT;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS description TEXT;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS repo_host TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS git_commit_subject TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS git_dirty BOOLEAN;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS request_id TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS has_inline_script BOOLEAN;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS external_image_hosts JSONB;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS ci_run_url TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS ci_actor TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS page_count INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS slug TEXT;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS favorited_at TIMESTAMPTZ;
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS flags TEXT[] NOT NULL DEFAULT '{}';
    CREATE UNIQUE INDEX IF NOT EXISTS drafts_slug_idx ON drafts(slug);
    -- Older servers allow 26-character slugs and look up IDs and slugs
    -- interchangeably. Grandfather unchanged slugs, but never overlap them.
    CREATE OR REPLACE FUNCTION reserve_draft_ids() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (NEW.slug ~ '${DRAFT_ID_PATTERN.source}' AND (TG_OP = 'INSERT' OR NEW.slug IS DISTINCT FROM OLD.slug))
        OR (TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM drafts WHERE slug = NEW.id)) THEN
        RAISE EXCEPTION 'Custom URL conflicts with a draft ID'
          USING ERRCODE = '23505', CONSTRAINT = 'drafts_slug_idx';
      END IF;
      RETURN NEW;
    END;
    $$;
    DROP TRIGGER IF EXISTS reserve_draft_ids ON drafts;
    CREATE TRIGGER reserve_draft_ids
      BEFORE INSERT OR UPDATE OF slug ON drafts FOR EACH ROW
      EXECUTE FUNCTION reserve_draft_ids();
    -- Private drafts also set disabled_at so old releases fail closed on rollback.
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS access_disabled BOOLEAN NOT NULL DEFAULT false;
    -- A rolled-back server only writes disabled_at when the owner disables a draft.
    -- Keep that write permanent even if the draft already had a privacy timestamp.
    CREATE OR REPLACE FUNCTION preserve_draft_disable() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.access_disabled := true;
      RETURN NEW;
    END;
    $$;
    DROP TRIGGER IF EXISTS preserve_draft_disable ON drafts;
    CREATE TRIGGER preserve_draft_disable
      BEFORE UPDATE OF disabled_at ON drafts FOR EACH ROW
      WHEN (OLD.is_private AND NEW.disabled_at IS NOT NULL AND NEW.disabled_at IS DISTINCT FROM OLD.disabled_at)
      EXECUTE FUNCTION preserve_draft_disable();
    -- Every legacy upload selects its version in the same transaction as
    -- the insert. Only a server that checked the private draft's base version
    -- sets this transaction-local ID. Disabled drafts always reject uploads.
    CREATE OR REPLACE FUNCTION guard_draft_upload() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.access_disabled OR NOT OLD.is_private
        OR current_setting('postplan.private_draft', true) IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'Upload to protected draft refused' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END;
    $$;
    DROP TRIGGER IF EXISTS guard_draft_upload ON drafts;
    CREATE TRIGGER guard_draft_upload
      BEFORE UPDATE OF current_version_id ON drafts FOR EACH ROW
      WHEN (OLD.is_private OR OLD.access_disabled OR OLD.disabled_at IS NOT NULL)
      EXECUTE FUNCTION guard_draft_upload();
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS project TEXT;
    ALTER TABLE drafts ADD COLUMN IF NOT EXISTS source_thread TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS title TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS harness TEXT;
    ALTER TABLE draft_versions ADD COLUMN IF NOT EXISTS model TEXT;

    CREATE TABLE IF NOT EXISTS upload_operations (
      account_id TEXT NOT NULL REFERENCES accounts(id),
      operation_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      receipt JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id, operation_id)
    );

    CREATE TABLE IF NOT EXISTS draft_shares (
      id TEXT PRIMARY KEY,
      version_id TEXT NOT NULL REFERENCES draft_versions(id),
      token_hash TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS draft_shares_version_idx ON draft_shares(version_id);

    CREATE TABLE IF NOT EXISTS draft_search (
      draft_id TEXT NOT NULL REFERENCES drafts(id),
      version_id TEXT NOT NULL REFERENCES draft_versions(id),
      path TEXT NOT NULL,
      section_number INTEGER NOT NULL,
      anchor TEXT,
      heading TEXT,
      body TEXT NOT NULL,
      terms TSVECTOR GENERATED ALWAYS AS
        (to_tsvector('simple', coalesce(heading, '') || ' ' || body)) STORED,
      PRIMARY KEY (draft_id, section_number)
    );
    CREATE INDEX IF NOT EXISTS draft_search_terms_idx ON draft_search USING gin(terms);

    CREATE TABLE IF NOT EXISTS comparisons (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      title TEXT NOT NULL,
      is_public BOOLEAN NOT NULL DEFAULT false,
      picked INTEGER,
      picked_version_id TEXT REFERENCES draft_versions(id),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS comparisons_account_idx ON comparisons(account_id);
    CREATE TABLE IF NOT EXISTS comparison_entries (
      comparison_id TEXT NOT NULL REFERENCES comparisons(id),
      position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 25),
      draft_id TEXT NOT NULL REFERENCES drafts(id),
      version_id TEXT NOT NULL REFERENCES draft_versions(id),
      PRIMARY KEY (comparison_id, position),
      UNIQUE (comparison_id, draft_id)
    );
  `);

  await ensurePublicUploadApiKey();
}

export async function ensureBootstrapApiKey() {
  if (!config.bootstrapApiKey) return;

  const accountId = "acct_bootstrap";
  const apiKeyId = "key_bootstrap";
  const keyHash = sha256(config.bootstrapApiKey);

  await pool.query(
    `
      INSERT INTO accounts (id, name)
      VALUES ($1, $2)
      ON CONFLICT (id) DO UPDATE SET updated_at = now()
    `,
    [accountId, "Bootstrap Account"]
  );

  await pool.query(
    `
      INSERT INTO api_keys (id, account_id, name, key_hash)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE
        SET key_hash = EXCLUDED.key_hash,
            name = EXCLUDED.name,
            revoked_at = NULL
    `,
    [apiKeyId, accountId, "Bootstrap API Key", keyHash]
  );
}

export async function findApiKeyByToken(token) {
  const keyHash = sha256(token);
  const result = await pool.query(
    `
      SELECT api_keys.id, api_keys.account_id, api_keys.name, accounts.name AS account_name,
             accounts.flags
      FROM api_keys
      JOIN accounts ON accounts.id = api_keys.account_id
      WHERE api_keys.key_hash = $1
        AND api_keys.id <> $2
        AND api_keys.revoked_at IS NULL
      LIMIT 1
    `,
    [keyHash, publicUploadAuth.id]
  );

  const apiKey = result.rows[0] || null;
  if (apiKey) {
    apiKey.flags ||= [];
    await pool.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [apiKey.id]);
  }
  return apiKey;
}

async function ensurePublicUploadApiKey() {
  await pool.query(
    `
      INSERT INTO accounts (id, name)
      VALUES ($1, $2)
      ON CONFLICT (id) DO UPDATE
        SET name = EXCLUDED.name,
            updated_at = now()
    `,
    [publicUploadAuth.account_id, publicUploadAuth.account_name]
  );

  await pool.query(
    `
      INSERT INTO api_keys (id, account_id, name, key_hash)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE
        SET key_hash = EXCLUDED.key_hash,
            name = EXCLUDED.name,
            revoked_at = NULL
    `,
    [
      publicUploadAuth.id,
      publicUploadAuth.account_id,
      publicUploadAuth.name,
      sha256("postplan-public-upload-sentinel")
    ]
  );
}

export async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function newEventId() {
  return newInternalId();
}

// Maps a verified external identity (e.g. shoo's pairwise_sub) to a postplan
// account, creating both on first sign-in. Profile claims (from shoo's pii
// consent) are refreshed on every login — they can change at Google any time.
// Returns { accountId, accountName, email, pictureUrl }.
export async function findOrCreateAccountForIdentity({ provider, subject, profile = {} }) {
  try {
    return await upsertIdentity({ provider, subject, profile });
  } catch (error) {
    // Two concurrent first sign-ins (e.g. two devices) can both miss the
    // SELECT and collide on UNIQUE(provider, subject). The loser's transaction
    // rolled back entirely (including its orphan account), so one retry hits
    // the existing-identity path and succeeds.
    if (error.code === "23505") {
      return upsertIdentity({ provider, subject, profile });
    }
    throw error;
  }
}

async function upsertIdentity({ provider, subject, profile }) {
  const profileParams = [
    profile.email ?? null,
    profile.emailVerified ?? null,
    profile.displayName ?? null,
    profile.pictureUrl ?? null,
    profile.piiSubject ?? null
  ];

  return withTransaction(async (client) => {
    const existing = await client.query(
      `
        SELECT identities.account_id, accounts.name AS account_name
        FROM identities
        JOIN accounts ON accounts.id = identities.account_id
        WHERE identities.provider = $1 AND identities.subject = $2
        LIMIT 1
      `,
      [provider, subject]
    );

    if (existing.rows[0]) {
      const accountId = existing.rows[0].account_id;
      // The verified token is authoritative for profile fields: a claim absent
      // from this login (e.g. the user removed their Google picture) clears the
      // stored value, so DB, session, and header always agree. pii_subject is
      // the one exception — it is a stable identifier, not editable profile,
      // and a transient absence must not unlink the account.
      await client.query(
        `
          UPDATE identities
          SET last_login_at = now(),
              email = $3,
              email_verified = $4,
              display_name = $5,
              picture_url = $6,
              pii_subject = COALESCE($7, pii_subject)
          WHERE provider = $1 AND subject = $2
        `,
        [provider, subject, ...profileParams]
      );

      // Same authoritative-token rule for the derived account name: if the
      // user clears their Google name/email, the account label degrades to the
      // neutral fallback instead of retaining old PII.
      const accountName =
        profile.displayName || profile.email || `Postplan ${subject.slice(-6)}`;
      if (accountName !== existing.rows[0].account_name) {
        await client.query("UPDATE accounts SET name = $2, updated_at = now() WHERE id = $1", [
          accountId,
          accountName
        ]);
      }
      return { accountId, accountName, email: profile.email ?? null, pictureUrl: profile.pictureUrl ?? null };
    }

    const accountId = `acct_${newInternalId()}`;
    const accountName = profile.displayName || profile.email || `Postplan ${subject.slice(-6)}`;
    await client.query("INSERT INTO accounts (id, name) VALUES ($1, $2)", [
      accountId,
      accountName
    ]);
    await client.query(
      `
        INSERT INTO identities (
          id, account_id, provider, subject,
          email, email_verified, display_name, picture_url, pii_subject,
          last_login_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
      `,
      [newInternalId(), accountId, provider, subject, ...profileParams]
    );
    return { accountId, accountName, email: profile.email ?? null, pictureUrl: profile.pictureUrl ?? null };
  });
}
