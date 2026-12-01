import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validatePayload } from './static-release.mjs';
import required from './expected-urls.json' with { type: 'json' };
import additional from './additional-image-urls.json' with { type: 'json' };
import staticMedia from './editorial-static-manifest.json' with { type: 'json' };
const maxImageBytes = 2 * 1024 * 1024;
const mediaTypes = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const scope = [
  ...required.urls.map(({ path, kind }) => ({ path, kind, optional: false })),
  ...additional.urls.map(({ path, kind }) => ({ path, kind, optional: true }))
].filter(entry => entry.kind !== 'rss').map(entry => {
  const [, family, slug] = entry.path.split('/');
  assert.match(slug, /^[a-z0-9-]+$/);
  assert.ok(family === 'resources' || family === 'security-advisories');
  return { ...entry, slug, content_type: family === 'resources' ? 'content_post' : 'security_advisory' };
});

// A single statement gives all requested publications, exact editorial variants
// and the existing feed's first 100 candidates from the same database snapshot.
// Targeted slug and revision lookups use the existing unique indexes.
const exportSql = `
WITH requested AS (
  SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(path text, kind text, slug text, content_type text)
), advisory_targets AS (
  SELECT DISTINCT slug FROM requested WHERE content_type = 'security_advisory'
), article_targets AS (
  SELECT DISTINCT slug FROM requested WHERE content_type = 'content_post'
), current_content AS (
  SELECT 'security_advisory' AS content_type, a.slug, a.id, a.status, a."deletedAt" IS NOT NULL AS deleted,
         a."updatedAt" AS updated_at, rev.version AS revision_version, rev."createdAt" AS revision_created_at,
         CASE WHEN a.status = 'published' AND a."deletedAt" IS NULL THEN a.title END AS title,
         CASE WHEN a.status = 'published' AND a."deletedAt" IS NULL THEN a."contentHash" END AS content_hash,
         COALESCE(a."editorialTrace"::jsonb ? 'automatedAdvisory', false) AS automatic_bound
    FROM advisory_targets t
    JOIN "SecurityAdvisory" a ON a.slug = t.slug
    LEFT JOIN LATERAL (
      SELECT v.version, v."createdAt" FROM "SecurityAdvisoryRevision" v WHERE v."advisoryId" = a.id ORDER BY v.version DESC LIMIT 1
    ) rev ON true
  UNION ALL
  SELECT 'content_post', p.slug, p.id, p.status, false, p."updatedAt", rev.version, rev."createdAt",
         CASE WHEN p.status = 'published' THEN p.title END, NULL::text, false
    FROM article_targets t
    JOIN "ContentPost" p ON p.slug = t.slug
    LEFT JOIN LATERAL (
      SELECT v.version, v."createdAt" FROM "ContentRevision" v WHERE v."postId" = p.id ORDER BY v.version DESC LIMIT 1
    ) rev ON true
), media_candidates AS (
  SELECT r.path, c.status, c.deleted, c.updated_at, c.revision_version, c.revision_created_at, c.title, c.content_hash,
         c.automatic_bound, e.id AS image_id, e."contentId" AS image_content_id,
         e."generatedAt" AS image_generated_at, e."mimeType" AS mime_type,
         CASE r.kind WHEN 'hero-image' THEN e."heroImage" WHEN 'social-image' THEN e."socialImage" END AS media
    FROM requested r
    LEFT JOIN current_content c ON c.slug = r.slug AND c.content_type = r.content_type
    LEFT JOIN "EditorialImage" e ON r.kind IN ('hero-image', 'social-image')
      AND c.status = 'published' AND NOT c.deleted AND NOT c.automatic_bound
      AND e."contentId" = c.id AND e."contentType" = c.content_type AND e.status = 'ready'
      AND e."contentRevision" = COALESCE(c.revision_version::text, to_char(c.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
), feed_candidates AS (
  SELECT a.slug, a.status, a.title, CASE WHEN a.status = 'published' THEN a.summary END AS summary,
         a.severity, to_char(a."vendorPublishedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "vendorPublishedAt",
         a."priorityScore" AS "priorityScore", a.id AS id
    FROM "SecurityAdvisory" a
   WHERE a.status IN ('published', 'withdrawn') AND a."deletedAt" IS NULL
   ORDER BY a."priorityScore" DESC, a."vendorPublishedAt" DESC, a.id ASC
   LIMIT 100
)
SELECT m.path, m.status, m.deleted, m.updated_at AT TIME ZONE 'UTC' AS updated_at, m.revision_version,
       m.revision_created_at AT TIME ZONE 'UTC' AS revision_created_at, m.title, m.content_hash,
       m.automatic_bound, m.image_id, m.image_content_id, m.image_generated_at AT TIME ZONE 'UTC' AS image_generated_at, m.mime_type,
       octet_length(m.media) AS byte_length,
       CASE WHEN octet_length(m.media) BETWEEN 1 AND $2::int THEN m.media END AS media,
       statement_timestamp() AS captured_at, current_setting('transaction_read_only') AS read_only, NULL::jsonb AS feed
  FROM media_candidates m
UNION ALL
SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       statement_timestamp(), current_setting('transaction_read_only'),
       (SELECT jsonb_agg(to_jsonb(f) - 'priorityScore' - 'id' ORDER BY f."priorityScore" DESC, f."vendorPublishedAt" DESC, f.id ASC)
          FROM feed_candidates f)
`;

function mediaEntry(row, target, revision) {
  const variant = target.kind === 'hero-image' ? 'hero' : 'social';
  if (!row.image_id || !row.image_generated_at || !mediaTypes.has(row.mime_type)) return null;
  const generatedAt = row.image_generated_at.toISOString();
  const matches = staticMedia.entries.filter(entry => entry.id === row.image_id && entry.contentId === row.image_content_id
    && entry.contentType === target.content_type && entry.contentRevision === revision && entry.variant === variant
    && entry.generatedAt === generatedAt && entry.mimeType === row.mime_type);
  assert.ok(matches.length < 2, 'Multiple static entries for one editorial variant');
  const stored = matches[0];
  if (stored) assert.match(stored.path, /^\/assets\/[a-f0-9]{64}\.(?:jpg|png|webp)$/);
  return {
    editorialId: row.image_id,
    mimeType: row.mime_type,
    generation: generatedAt,
    databaseBytes: row.byte_length ?? null,
    approvedStaticIdentity: stored ? { assetPath: stored.path, bytes: stored.bytes, sha256: stored.sha256 } : null
  };
}

export async function exportCurrentScope(client, { includeOptional = true } = {}) {
  const targets = includeOptional ? scope : scope.filter(target => !target.optional);
  const { rows } = await client.query(exportSql, [JSON.stringify(targets), maxImageBytes]);
  assert.equal(rows.length, targets.length + 1, 'Unexpected number of export rows');
  assert.ok(rows.every(row => row.read_only === 'on'), 'The publication export requires a read-only transaction');
  const feedRow = rows.find(row => row.path === null);
  assert.ok(feedRow?.captured_at instanceof Date, 'The export lacks a database snapshot timestamp');
  const byPath = new Map(rows.filter(row => row.path).map(row => [row.path, row]));
  assert.equal(byPath.size, targets.length, 'Duplicate export route');
  const files = [];
  const routes = targets.map((target, index) => {
    const row = byPath.get(target.path);
    assert.ok(row, 'Missing scoped publication row');
    const eligible = row.status === 'published' && !row.deleted && !row.automatic_bound;
    const revision = eligible ? String(row.revision_version ?? row.updated_at.toISOString()) : null;
    const media = eligible && target.kind !== 'html' ? mediaEntry(row, target, revision) : null;
    if (media && row.media) {
      validatePayload(target, media.mimeType, row.media);
      const sha256 = createHash('sha256').update(row.media).digest('hex');
      assert.equal(row.media.length, media.databaseBytes);
      media.payloadCandidate = `variant-${index + 1}.${mediaTypes.get(media.mimeType)}`;
      media.payloadSha256 = sha256;
      files.push({ name: media.payloadCandidate, bytes: row.media });
    }
    let disposition = 'needs-public-render-verification';
    if (!row.status) disposition = target.content_type === 'content_post' ? 'check-bundled-source' : 'no-current-record';
    else if (row.deleted || row.status !== 'published') disposition = row.deleted ? 'deleted' : row.status;
    else if (row.automatic_bound) disposition = 'needs-automatic-release-verification';
    else if (target.kind !== 'html' && !media?.payloadCandidate && !media?.approvedStaticIdentity) disposition = 'matching-image-unavailable';
    return {
      path: target.path, kind: target.kind, optional: target.optional, disposition,
      revision, revisionAt: eligible ? (row.revision_created_at ?? row.updated_at).toISOString() : null,
      ...(eligible && target.kind === 'html' ? { title: row.title, contentHash: row.content_hash } : {}),
      ...(media ? { media } : {})
    };
  });
  return { capturedAt: feedRow.captured_at.toISOString(), routes, feed: feedRow.feed ?? [], files };
}

