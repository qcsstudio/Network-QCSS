import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const caps = { advisories: 2500, articles: 300, lessons: 100, contentBytes: 262144 };
const prefixes = {
  advisories: '/security-advisories/',
  articles: '/resources/',
  lessons: '/courses/ccna/lessons/',
};

const advisoryQuery = `
  WITH archive AS MATERIALIZED (
    SELECT "slug" FROM "SecurityAdvisory"
    WHERE "status" IN ('published', 'withdrawn') AND "deletedAt" IS NULL
    ORDER BY "status", "vendorPublishedAt" DESC LIMIT $2
  ), routes AS (
    SELECT slug FROM archive UNION SELECT unnest($1::text[])
  )
  SELECT routes.slug, a."status", a."deletedAt" IS NULL AS "notDeleted",
    EXISTS(SELECT 1 FROM archive WHERE archive.slug = routes.slug) AS "archive",
    CASE WHEN a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL THEN a."updatedAt" AT TIME ZONE 'UTC' END AS "updatedAt",
    CASE WHEN a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL THEN a."contentHash" END AS "contentHash",
    CASE WHEN a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL
      THEN COALESCE(jsonb_typeof(a."editorialTrace") = 'object' AND a."editorialTrace" ? 'automatedAdvisory', false) ELSE false END AS "automaticMarker",
    CASE WHEN a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL
      THEN a."editorialTrace"->'automatedAdvisory'->>'releaseId' END AS "releaseId",
    CASE WHEN a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL
      THEN a."editorialTrace"->'automatedAdvisory'->>'candidateSha256' END AS "candidateSha256",
    rev."version" AS "revision", rev."createdAt" AT TIME ZONE 'UTC' AS "revisionCreatedAt",
    rev."contentHash" = a."contentHash" AS "revisionMatches"
  FROM routes
  LEFT JOIN "SecurityAdvisory" a ON a."slug" = routes.slug
  LEFT JOIN LATERAL (
    SELECT "version", "createdAt", "contentHash" FROM "SecurityAdvisoryRevision"
    WHERE "advisoryId" = a."id" AND a."status" IN ('published', 'withdrawn') AND a."deletedAt" IS NULL
    ORDER BY "version" DESC LIMIT 1
  ) rev ON true ORDER BY routes.slug`;

const articleQuery = `
  WITH archive AS MATERIALIZED (
    SELECT "slug" FROM "ContentPost" WHERE "status" = 'published'
    ORDER BY "publishedAt" DESC NULLS FIRST LIMIT $2
  ), routes AS (
    SELECT slug FROM archive UNION SELECT unnest($1::text[])
  )
  SELECT routes.slug, p."status", p."id" IS NOT NULL AS "owned",
    EXISTS(SELECT 1 FROM archive WHERE archive.slug = routes.slug) AS "archive",
    CASE WHEN p."status" = 'published' THEN p."updatedAt" AT TIME ZONE 'UTC' END AS "updatedAt",
    CASE WHEN p."status" = 'published' THEN p."publishedAt" AT TIME ZONE 'UTC' END AS "publishedAt",
    CASE WHEN p."status" = 'published' AND octet_length(p."content"::text) <= $3 THEN p."content" END AS "content",
    rev."version" AS "revision", rev."createdAt" AT TIME ZONE 'UTC' AS "revisionCreatedAt",
    rev."matches" AS "revisionMatches"
  FROM routes LEFT JOIN "ContentPost" p ON p."slug" = routes.slug
  LEFT JOIN LATERAL (
    SELECT "version", "createdAt", "content" = p."content" AS "matches" FROM "ContentRevision"
    WHERE "postId" = p."id" AND p."status" = 'published' ORDER BY "version" DESC LIMIT 1
  ) rev ON true ORDER BY routes.slug`;

const lessonQuery = `
  WITH course AS MATERIALIZED (
    SELECT "slug" FROM "CcnaLesson" WHERE "status" = 'published' ORDER BY "sequence" LIMIT $2
  ), routes AS (
    SELECT slug FROM course UNION SELECT unnest($1::text[])
  )
  SELECT routes.slug, lesson."status",
    EXISTS(SELECT 1 FROM course WHERE course.slug = routes.slug) AS "archive",
    CASE WHEN lesson."status" = 'published' THEN lesson."sequence" END AS "sequence",
    CASE WHEN lesson."status" = 'published' THEN lesson."publishedAt" AT TIME ZONE 'UTC' END AS "publishedAt",
    CASE WHEN lesson."status" = 'published' THEN lesson."updatedAt" AT TIME ZONE 'UTC' END AS "updatedAt",
    CASE WHEN lesson."status" = 'published'
      AND octet_length(lesson."content"::text) <= $3 THEN lesson."content" END AS "content"
  FROM routes LEFT JOIN "CcnaLesson" lesson ON lesson."slug" = routes.slug ORDER BY routes.slug`;

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function advisoryState(row, validators) {
  if (!row.status) return { state: 'missing' };
  if (!row.notDeleted || !['published', 'withdrawn'].includes(row.status)) return { state: 'not-public' };
  if (row.automaticMarker) {
    const release = validators.automatedReleaseBySlug(row.slug);
    const sha256 = release && validators.automatedCandidateHash(release);
    if (row.status !== 'published' || !release || release.releaseId !== row.releaseId || sha256 !== row.contentHash
      || sha256 !== row.candidateSha256) return { state: 'held-automatic-binding' };
  }
  if (!row.revisionMatches) return { state: 'held-revision-mismatch' };
  return {
    state: row.status === 'published' ? 'verified-public-source' : 'withdrawn-notice',
    updatedAt: row.updatedAt, contentHash: row.contentHash, revision: row.revision, revisionCreatedAt: row.revisionCreatedAt,
  };
}

function articleState(row, validators) {
  if (!row.owned) {
    const bundled = validators.bundled.get(row.slug);
    return bundled ? {
      state: 'verified-bundled-source', updatedAt: bundled.updatedAt, contentSha256: digest(bundled),
    } : { state: 'missing-from-content-store' };
  }
  if (row.status !== 'published') return { state: 'not-public' };
  const parsed = validators.blogPostSchema.safeParse(row.content);
  if (!parsed.success || parsed.data.slug !== row.slug || !row.publishedAt) return { state: 'held-content-validation' };
  if (!row.revisionMatches) return { state: 'held-revision-mismatch' };
  return {
    state: 'verified-public-source', publishedAt: row.publishedAt, updatedAt: row.updatedAt,
    revision: row.revision, revisionCreatedAt: row.revisionCreatedAt, contentSha256: digest(parsed.data),
  };
}

function lessonState(row, validators) {
  if (!row.status) return { state: 'missing' };
  if (row.status !== 'published') return { state: 'not-public' };
  const parsed = validators.ccnaLessonContentSchema.safeParse(row.content);
  if (!parsed.success || !row.publishedAt) return { state: 'held-content-validation' };
  return {
    state: 'verified-public-source', publishedAt: row.publishedAt, updatedAt: row.updatedAt,
    sequence: row.sequence, contentSha256: digest(parsed.data),
  };
}

// Run inside a single REPEATABLE READ READ ONLY transaction owned by the caller.
export async function capturePublicationInventory(client, { history, validators } = {}) {
  assert(history && validators, "The runtime requires verified inventory inputs.");
  const publicOrHistoricalResources = [...new Set([...history.articles, ...validators.bundled.keys()])];
  assert(publicOrHistoricalResources.length <= caps.articles && publicOrHistoricalResources.every(slug => slugPattern.test(slug)));
  const scopes = [
    ['advisories', advisoryQuery, history.advisories, advisoryState],
    ['articles', articleQuery, publicOrHistoricalResources, articleState],
    ['lessons', lessonQuery, history.lessons, lessonState],
  ];
  const families = {};
  for (const [family, query, slugs, decide] of scopes) {
    const parameters = [slugs, caps[family] + 1];
    if (family !== 'advisories') parameters.push(caps.contentBytes);
    const { rows } = await client.query(query, parameters);
    assert(rows.filter(row => row.archive).length <= caps[family], `Current ${family} exceeds the index export cap`);
    assert(rows.every(row => slugPattern.test(row.slug)), `Unsupported ${family} slug`);
    const historical = new Set(history[family]);
    const entries = rows.map(row => ({
      path: prefixes[family] + row.slug, historical: historical.has(row.slug), ...decide(row, validators),
    }));
    const counts = {};
    for (const { state } of entries) counts[state] = (counts[state] ?? 0) + 1;
    families[family] = { counts, entries };
  }
  return {
    schemaVersion: 1, capturedAtUtc: new Date().toISOString(), families,
    purpose: 'Current source metadata for migration reconciliation. This file does not approve a sitemap or a live route.',
    indexRoutes: ['/security-advisories', '/security-advisories/feed.xml', '/intelligence', '/resources', '/courses/ccna'],
    requires: ['current-route and asset evidence', 'tested revision and withdrawal routing', 'origin and live verification'],
  };
}

