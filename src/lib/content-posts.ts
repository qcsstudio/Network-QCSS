import { Prisma } from "@prisma/client";
import { z } from "zod";
import { blogPosts, type BlogPost } from "@/lib/blog";
import {
  assertContentPostAction,
  contentPostStatuses,
  emptyContentPostStatusCounts,
  type ContentPostListQuery,
  type ContentPostStatus
} from "@/lib/content-admin-domain";
import { buildRadarPublicationPost, normalizeRadarSlug, type RadarDraftInput } from "@/lib/content-radar-domain";
import {
  editorialAutomationFromTrace,
  editorialAutomationIsDue,
  editorialTraceWithAutomation,
  finishEditorialAutomation,
  startEditorialAutomation,
  type EditorialAutomationState
} from "@/lib/editorial-completion-domain";
import {
  createResearchedBlog,
  type BlogEditorialInput,
  type EditorialResearchCoverage
} from "@/lib/editorial-content-agents";
import { evaluateEditorialReadiness } from "@/lib/editorial-publication-policy";
import { isTrustedEditorialUrl } from "@/lib/editorial-source-policy";
import { getPrismaClient } from "@/lib/prisma";
import { publicBlogRows } from "@/lib/public-blog-rows";

export type { RadarDraftInput } from "@/lib/content-radar-domain";
export { contentPostStatuses } from "@/lib/content-admin-domain";
export type { ContentPostListQuery, ContentPostStatus } from "@/lib/content-admin-domain";

const internalLinkSchema = z.object({
  label: z.string().trim().min(2).max(140),
  href: z.string().trim().min(1).max(500).refine((value) => value.startsWith("/"), "Internal links must start with /.")
});

const sourceLinkSchema = z.object({
  label: z.string().trim().min(2).max(180),
  url: z.string().trim().url().max(1000)
});

export const blogPostSchema = z.object({
  contentVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  contentType: z.enum(["blog", "resource"]).default("blog"),
  slug: z.string().trim().min(3).max(180).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().trim().min(10).max(180),
  metaTitle: z.string().trim().min(10).max(70),
  description: z.string().trim().min(50).max(180),
  excerpt: z.string().trim().min(60).max(400),
  answer: z.string().trim().min(60).max(900),
  category: z.string().trim().min(2).max(100),
  audience: z.string().trim().min(2).max(240),
  primaryKeyword: z.string().trim().min(2).max(140),
  keywords: z.array(z.string().trim().min(2).max(140)).min(3).max(20),
  publishedAt: z.string().date(),
  updatedAt: z.string().date(),
  readTime: z.string().trim().min(3).max(40),
  image: z.string().trim().min(2).max(500).refine((value) => value.startsWith("/"), "Image paths must start with /."),
  imageAlt: z.string().trim().min(20).max(240),
  readerOutcome: z.string().trim().min(40).max(360).optional(),
  reviewedBy: z
    .object({
      name: z.string().trim().min(3).max(140),
      role: z.string().trim().min(3).max(140)
    })
    .optional(),
  editorialMethod: z.string().trim().min(40).max(700).optional(),
  definitions: z
    .array(z.object({ term: z.string().trim().min(2).max(100), definition: z.string().trim().min(30).max(500) }))
    .max(8)
    .optional(),
  visualBrief: z
    .object({
      storyThesis: z.string().trim().min(30).max(500),
      sceneConcept: z.string().trim().min(50).max(1000),
      factualAnchors: z.array(z.string().trim().min(15).max(320)).min(2).max(6),
      avoid: z.array(z.string().trim().min(10).max(240)).min(3).max(8)
    })
    .optional(),
  storySpine: z
    .object({
      primarySubject: z.string().trim().min(20).max(240),
      trigger: z.string().trim().min(20).max(500),
      mechanism: z.string().trim().min(20).max(700),
      consequence: z.string().trim().min(20).max(500),
      operatorDecision: z.string().trim().min(20).max(500),
      verification: z.string().trim().min(20).max(500),
      secondaryContext: z.array(z.string().trim().min(10).max(240)).max(4),
      visualSequence: z.tuple([
        z.string().trim().min(12).max(300),
        z.string().trim().min(12).max(300),
        z.string().trim().min(12).max(300)
      ])
    })
    .optional(),
  relatedTools: z.array(internalLinkSchema).min(1).max(8),
  relatedServices: z.array(internalLinkSchema).min(1).max(8),
  takeaways: z.array(z.string().trim().min(20).max(500)).min(3).max(12),
  sections: z
    .array(
      z.object({
        heading: z.string().trim().min(5).max(180),
        body: z.string().trim().min(80).max(5000),
        bullets: z.array(z.string().trim().min(10).max(700)).min(2).max(15).optional(),
        sourceUrls: z.array(z.string().trim().url().max(1000)).max(4).optional()
      })
    )
    .min(3)
    .max(20),
  checklist: z.array(z.string().trim().min(12).max(500)).min(5).max(20),
  questions: z
    .array(
      z.object({
        question: z.string().trim().min(10).max(240),
        answer: z.string().trim().min(30).max(1200),
        sourceUrls: z.array(z.string().trim().url().max(1000)).max(4).optional()
      })
    )
    .min(3)
    .max(15),
  sources: z.array(sourceLinkSchema).min(1).max(15)
});

export type ContentPostRecord = {
  id: string;
  slug: string;
  title: string;
  status: ContentPostStatus;
  content: BlogPost;
  sourceUrl: string;
  createdBy: string;
  approvedBy: string;
  approvedAt: string;
  publishedAt: string;
  qualityScore: number | null;
  researchCoverage: EditorialResearchCoverage | null;
  editorialAutomation: EditorialAutomationState;
  createdAt: string;
  updatedAt: string;
  revisions: {
    id: string;
    version: number;
    action: string;
    actor: string;
    createdAt: string;
  }[];
};

const researchCoverageSchema = z.object({
  liveWebResearch: z.boolean(),
  webQueries: z.number().int().nonnegative(),
  researchQuestions: z.number().int().nonnegative(),
  evidenceSources: z.number().int().nonnegative(),
  citedSections: z.number().int().nonnegative(),
  sectionCount: z.number().int().nonnegative(),
  technicalSteps: z.number().int().nonnegative(),
  unknownsRecorded: z.number().int().nonnegative()
});

function parseResearchCoverage(value: unknown) {
  if (!value || typeof value !== "object" || !("research" in value)) return null;
  const research = (value as { research?: unknown }).research;
  if (!research || typeof research !== "object" || !("coverage" in research)) return null;
  const parsed = researchCoverageSchema.safeParse((research as { coverage?: unknown }).coverage);
  return parsed.success ? parsed.data : null;
}

export type ContentPostListResult = {
  counts: Record<ContentPostStatus, number>;
  page: number;
  pageSize: number;
  posts: ContentPostRecord[];
  total: number;
  totalPages: number;
};

function inputJson(value: unknown) {
  return value as Prisma.InputJsonValue;
}

function parseStatus(value: string): ContentPostStatus {
  return contentPostStatuses.includes(value as ContentPostStatus) ? (value as ContentPostStatus) : "draft";
}

function parsePost(value: unknown) {
  return blogPostSchema.parse(value) as BlogPost;
}

function mapContentPost(record: {
  id: string;
  slug: string;
  title: string;
  status: string;
  content: unknown;
  sourceUrl: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  approvedAt: Date | null;
  publishedAt: Date | null;
  qualityScore?: number | null;
  researchTrace?: unknown;
  createdAt: Date;
  updatedAt: Date;
  revisions?: { id: string; version: number; action: string; actor: string | null; createdAt: Date }[];
}): ContentPostRecord {
  const content = parsePost(record.content);
  const qualityScore = record.qualityScore ?? null;
  const researchCoverage = parseResearchCoverage(record.researchTrace);
  const completionIssues = editorialCompletionIssues(content, qualityScore, record.researchTrace);
  return {
    id: record.id,
    slug: record.slug,
    title: record.title,
    status: parseStatus(record.status),
    content,
    sourceUrl: record.sourceUrl || "",
    createdBy: record.createdBy || "",
    approvedBy: record.approvedBy || "",
    approvedAt: record.approvedAt?.toISOString() || "",
    publishedAt: record.publishedAt?.toISOString() || "",
    qualityScore,
    researchCoverage,
    editorialAutomation: editorialAutomationFromTrace(record.researchTrace, completionIssues.length === 0),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    revisions: (record.revisions || []).map((revision) => ({
      id: revision.id,
      version: revision.version,
      action: revision.action,
      actor: revision.actor || "",
      createdAt: revision.createdAt.toISOString()
    }))
  };
}

const editorialRevisions = { revisions: { orderBy: { version: "desc" as const }, take: 20 } };

function loadContentPost(id: string) {
  return getPrismaClient().contentPost.findUnique({ where: { id }, include: editorialRevisions });
}

function revisionData(content: BlogPost, action: string, actor: string, version = 1) {
  return { version, action, actor, content: inputJson(content) };
}

type LoadedContentPost = NonNullable<Awaited<ReturnType<typeof loadContentPost>>>;
type ContentEdit = { content: unknown; sourceUrl: string };

async function saveContentRevision(existing: LoadedContentPost, data: Prisma.ContentPostUpdateInput, content: BlogPost,
  action: string, actor: string, editedContent?: BlogPost) {
  // A nested write commits editorial state and its revision under one fence.
  // The revision's unique version also catches another writer of the same row.
  const version = existing.revisions[0]?.version ?? 0;
  const revisions = editedContent
    ? [revisionData(editedContent, "updated", actor, version + 1), revisionData(content, action, actor, version + 2)]
    : [revisionData(content, action, actor, version + 1)];
  const record = await getPrismaClient().$transaction(tx => tx.contentPost.update({
    where: { id: existing.id, status: existing.status, updatedAt: existing.updatedAt },
    data: { ...data, revisions: { create: revisions } },
    include: editorialRevisions
  }));
  return mapContentPost(record);
}

function draftChanges(content: BlogPost, sourceUrl: string): Prisma.ContentPostUpdateInput {
  return {
    slug: content.slug, title: content.title, content: inputJson(content), sourceUrl,
    status: "draft", approvedAt: null, approvedBy: null, publishedAt: null,
    qualityScore: null, researchTrace: Prisma.DbNull
  };
}

export function publicationIssues(post: BlogPost) {
  const issues = [...evaluateEditorialReadiness(post).issues];
  if (!post.sources.some((source) => isTrustedEditorialUrl(source.url))) issues.push("Add at least one approved authoritative source.");
  if (post.sources.some((source) => !isTrustedEditorialUrl(source.url))) issues.push("Remove research sources outside the approved authority list.");
  return issues;
}

function editorialCompletionIssues(content: BlogPost, qualityScore: number | null, researchTrace: unknown) {
  const issues = publicationIssues(content);
  const researchCoverage = parseResearchCoverage(researchTrace);
  if (content.contentVersion === 3 && qualityScore === null) {
    issues.push("Run Complete draft after editing so the research and editorial QA can be verified.");
  } else if (qualityScore !== null && qualityScore < 84) {
    issues.push("Regenerate or manually review this article because its editorial quality score is below 84.");
  }
  if (content.contentVersion === 3) {
    if (!researchCoverage?.liveWebResearch) issues.push("Complete a live-web research pass before approval.");
    if ((researchCoverage?.webQueries || 0) < 3) issues.push("Complete at least three distinct web research queries before approval.");
    if ((researchCoverage?.researchQuestions || 0) < 4) issues.push("Resolve at least four source-backed research questions before approval.");
    if ((researchCoverage?.evidenceSources || 0) < 3) issues.push("Verify at least three authoritative evidence sources before approval.");
    if ((researchCoverage?.technicalSteps || 0) < 5) issues.push("Build a researched technical guide with at least five validated steps.");
  }
  return [...new Set(issues)];
}

function recordPublicationIssues(post: ContentPostRecord) {
  return editorialCompletionIssues(post.content, post.qualityScore, {
    research: post.researchCoverage ? { coverage: post.researchCoverage } : undefined
  });
}

export function starterPostFromRadar(draft: RadarDraftInput): BlogPost {
  return buildRadarPublicationPost(draft);
}

export function starterContentPost(kind: "blog" | "resource"): BlogPost {
  const today = new Date().toISOString().slice(0, 10);
  const unique = Date.now().toString(36);
  const label = kind === "resource" ? "Network Operations Resource" : "Network Engineering Article";
  const slug = `new-${kind}-${unique}`;
  return {
    contentVersion: 3,
    contentType: kind,
    slug,
    title: `New ${label}`,
    metaTitle: `New ${label} | QCS`,
    description: `Draft required: add a concise search description explaining the practical network outcome delivered by this ${kind}.`,
    excerpt: `Draft required: summarize the operational question, the evidence readers need, and the useful next action this ${kind} provides.`,
    answer: `Draft required: give readers a direct, evidence-based answer before expanding into technical context, validation, and next steps.`,
    category: kind === "resource" ? "Network Resource" : "Network Engineering",
    audience: "IT leaders, network engineers, security teams, cloud teams, and managed service providers",
    primaryKeyword: kind === "resource" ? "network operations resource" : "network engineering guide",
    keywords: ["network engineering", "network security", kind === "resource" ? "network resource" : "network guide"],
    publishedAt: today,
    updatedAt: today,
    readTime: "7 min read",
    image: `/resources/${slug}/visual`,
    imageAlt: `Topic-specific QCS ${label.toLowerCase()} visual for practical network and security teams`,
    relatedTools: [{ label: "Network Tools", href: "/network-tools" }],
    relatedServices: [{ label: "Managed Network Services", href: "/services/managed-network-services" }],
    takeaways: [
      "Draft required: state the primary technical or operational finding for the reader.",
      "Draft required: identify the evidence, ownership, and risk that shape the decision.",
      "Draft required: provide a specific next action that can be validated and recorded."
    ],
    sections: ["Short answer", "Why this matters", "Evidence to collect", "Recommended next action"].map((heading) => ({
      heading,
      body: `Draft required: develop ${heading.toLowerCase()} with verified facts, practical network context, accountable ownership, and a clear validation step before publication.`
    })),
    checklist: [
      "Draft required: confirm the scope, affected assets, and accountable owner.",
      "Draft required: collect current configuration, version, and topology evidence.",
      "Draft required: validate the authoritative technical source and publication date.",
      "Draft required: document the controlled change or troubleshooting sequence.",
      "Draft required: record validation results, exceptions, and the next review date."
    ],
    questions: [
      { question: "Draft required: who should use this guidance?", answer: "Draft required: define the intended team, environment, and decision context clearly." },
      { question: "Draft required: what evidence is needed?", answer: "Draft required: list the minimum technical evidence required before action." },
      { question: "Draft required: when should QCS be engaged?", answer: "Draft required: identify the risk, complexity, or ownership conditions that justify escalation." }
    ],
    sources: [{ label: "QCS editorial source placeholder", url: "https://www.qcsstudio.com" }]
  };
}

export async function listContentPosts() {
  const prisma = getPrismaClient();
  const records = await prisma.contentPost.findMany({
    orderBy: { updatedAt: "desc" },
    include: { revisions: { orderBy: { version: "desc" }, take: 8 } }
  });
  return records.map(mapContentPost);
}

export async function searchContentPosts(query: ContentPostListQuery): Promise<ContentPostListResult> {
  const prisma = getPrismaClient();
  const filters: Prisma.ContentPostWhereInput[] = [];
  if (query.status !== "all") filters.push({ status: query.status });
  if (query.format !== "all") {
    filters.push({ content: { path: ["contentType"], equals: query.format } });
  }
  if (query.query) {
    filters.push({
      OR: [
        { title: { contains: query.query, mode: "insensitive" } },
        { slug: { contains: query.query, mode: "insensitive" } },
        { sourceUrl: { contains: query.query, mode: "insensitive" } }
      ]
    });
  }
  const where: Prisma.ContentPostWhereInput = filters.length ? { AND: filters } : {};
  const orderBy: Prisma.ContentPostOrderByWithRelationInput[] =
    query.sort === "updated-asc"
      ? [{ updatedAt: "asc" }]
      : query.sort === "published-desc"
        ? [{ publishedAt: "desc" }, { updatedAt: "desc" }]
        : query.sort === "title-asc"
          ? [{ title: "asc" }]
          : [{ updatedAt: "desc" }];
  const [total, groupedCounts] = await Promise.all([
    prisma.contentPost.count({ where }),
    prisma.contentPost.groupBy({ by: ["status"], _count: { _all: true } })
  ]);
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
  const page = Math.min(query.page, totalPages);
  const records = await prisma.contentPost.findMany({
    where,
    orderBy,
    skip: (page - 1) * query.pageSize,
    take: query.pageSize,
    include: { revisions: { orderBy: { version: "desc" }, take: 8 } }
  });
  const counts = emptyContentPostStatusCounts();
  for (const group of groupedCounts) {
    if (contentPostStatuses.includes(group.status as ContentPostStatus)) {
      counts[group.status as ContentPostStatus] = group._count._all;
    }
  }
  return {
    counts,
    page,
    pageSize: query.pageSize,
    posts: records.map(mapContentPost),
    total,
    totalPages
  };
}

export async function importBuiltInContentPosts(actor: string) {
  const prisma = getPrismaClient();
  const existing = await prisma.contentPost.findMany({ where: { slug: { in: blogPosts.map(post => post.slug) } }, select: { slug: true } });
  const existingSlugs = new Set(existing.map(post => post.slug));
  const missing = blogPosts.filter(post => !existingSlugs.has(post.slug)).map(parsePost);
  let imported = 0;
  if (missing.length) {
    const bySlug = new Map(missing.map(content => [content.slug, content]));
    imported = await prisma.$transaction(async tx => {
      const inserted = await tx.contentPost.createManyAndReturn({
        data: missing.map(content => ({
          slug: content.slug, title: content.title, status: "published", content: inputJson(content),
          sourceUrl: content.sources[0]?.url || "", createdBy: "site-library-import", approvedBy: actor,
          approvedAt: new Date(), publishedAt: new Date(`${content.publishedAt}T00:00:00.000Z`)
        })),
        skipDuplicates: true,
        select: { id: true, slug: true }
      });
      if (inserted.length) {
        await tx.contentRevision.createMany({ data: inserted.map(({ id, slug }) => {
          const content = bySlug.get(slug);
          if (!content) throw new Error("Imported article content does not match its source.");
          return { postId: id, ...revisionData(content, "site_library_imported", actor) };
        }) });
      }
      return inserted.length;
    });
  }
  return { imported, posts: await listContentPosts() };
}

export async function getContentPost(id: string) {
  const record = await loadContentPost(id);
  return record ? mapContentPost(record) : null;
}

export async function createContentPost(
  contentValue: unknown,
  sourceUrl: string,
  actor: string,
  editorial?: { qualityScore: number; researchTrace: unknown }
) {
  const content = parsePost(contentValue);
  const prisma = getPrismaClient();
  const researchTrace = editorial
    ? completedResearchTrace(content, editorial.qualityScore, editorial.researchTrace, editorialAutomationFromTrace(null))
    : undefined;
  const record = await prisma.$transaction(tx => tx.contentPost.create({
    data: {
      slug: content.slug,
      title: content.title,
      content: inputJson(content),
      sourceUrl,
      createdBy: actor,
      qualityScore: editorial?.qualityScore,
      researchTrace: researchTrace ? inputJson(researchTrace) : undefined,
      revisions: { create: revisionData(content, "created", actor) }
    },
    include: editorialRevisions
  }));
  return mapContentPost(record);
}

function completedResearchTrace(
  content: BlogPost,
  qualityScore: number,
  researchTrace: unknown,
  currentAutomation: EditorialAutomationState
) {
  const issues = editorialCompletionIssues(content, qualityScore, researchTrace);
  const automation = finishEditorialAutomation(currentAutomation, {
    ready: issues.length === 0,
    error: issues.join(" ")
  });
  return editorialTraceWithAutomation(researchTrace, automation);
}

function researchSourcesForDraft(draft: RadarDraftInput) {
  const candidates = [
    ...(draft.sourceRole === "authority"
      ? [{ label: draft.sourceName || "Primary technical source", url: draft.sourceUrl, suppliedSummary: draft.sourceSummary }]
      : []),
    ...(draft.supportingSources || []).map((source) => ({
      label: source.label,
      url: source.url,
      suppliedSummary: source.summary
    }))
  ];
  const unique = new Map(candidates.filter((source) => isTrustedEditorialUrl(source.url)).map((source) => [source.url, source]));
  return [...unique.values()].slice(0, 4);
}

export async function createResearchedContentPostFromRadar(draft: RadarDraftInput, actor: string) {
  const slug = normalizeRadarSlug(draft.slug || draft.title);
  const sources = researchSourcesForDraft(draft);
  if (!sources.length) throw new Error("This trend needs an approved primary source before it can become an article draft.");
  const researched = await createResearchedBlog({
    slug,
    topic: draft.title,
    businessAngle: draft.businessAngle || draft.answerBlock,
    keywordCluster: draft.keywordCluster || [draft.title],
    internalLinks: draft.internalLinks,
    servicePath: draft.servicePath,
    sources,
    mode: "draft"
  });
  return createContentPost(researched.content, sources[0].url, actor, {
    qualityScore: researched.qualityScore,
    researchTrace: researched.trace
  });
}

export async function updateContentPost(id: string, contentValue: unknown, sourceUrl: string, actor: string) {
  const content = parsePost(contentValue);
  const existing = await loadContentPost(id);
  if (!existing) return null;
  assertContentPostAction(parseStatus(existing.status), "save");
  return saveContentRevision(existing, draftChanges(content, sourceUrl), content, "updated", actor);
}

export async function regenerateRadarContentPost(
  id: string,
  actor: string,
  briefOverride: Partial<Pick<BlogEditorialInput, "slug" | "topic" | "businessAngle" | "keywordCluster">> = {},
  options: { claimedAt?: Date; edit?: ContentEdit } = {}
) {
  const original = await loadContentPost(id);
  if (!original) return null;
  if (options.claimedAt && original.updatedAt.getTime() !== options.claimedAt.getTime()) {
    throw new Error("The editorial draft changed while automatic completion was running.");
  }
  const status = parseStatus(original.status);
  if (options.edit) assertContentPostAction(status, "save");
  assertContentPostAction(options.edit ? "draft" : status, "regenerate");
  const draft = parsePost(options.edit ? options.edit.content : original.content);
  const origin = options.edit ? options.edit.sourceUrl : original.sourceUrl;
  const source = draft.sources[0];
  const primarySourceUrl = origin || source?.url || "https://www.qcsstudio.com/resources";
  const internalLinks = [
    ...draft.relatedServices.map((link) => link.href),
    ...draft.relatedTools.map((link) => link.href)
  ];
  const sources = draft.sources
    .filter((item) => isTrustedEditorialUrl(item.url))
    .map((item) => ({ label: sourceName(item.url, item.label), url: item.url }));
  if (!sources.length && isTrustedEditorialUrl(primarySourceUrl)) {
    sources.push({ label: sourceName(primarySourceUrl, source?.label), url: primarySourceUrl });
  }
  const researched = await createResearchedBlog({
    slug: normalizeRadarSlug(briefOverride.slug || draft.slug),
    topic: briefOverride.topic || draft.title,
    businessAngle: briefOverride.businessAngle || draft.answer,
    keywordCluster: briefOverride.keywordCluster || draft.keywords,
    internalLinks,
    servicePath: draft.relatedServices[0]?.href,
    sources,
    mode: "draft"
  });
  const content = researched.content;
  const currentAutomation = options.edit ? editorialAutomationFromTrace(null) : mapContentPost(original).editorialAutomation;
  const researchTrace = completedResearchTrace(content, researched.qualityScore, researched.trace, currentAutomation);
  return saveContentRevision(original, {
    ...draftChanges(content, primarySourceUrl),
    qualityScore: researched.qualityScore,
    researchTrace: inputJson(researchTrace)
  }, content, "radar_content_regenerated", actor, options.edit ? draft : undefined);
}

export async function upgradePublishedContentPost(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  if (existing.status !== "published") throw new Error("Only a published article can be upgraded in place.");
  const sources = existing.content.sources
    .filter((item) => isTrustedEditorialUrl(item.url))
    .map((item) => ({ label: sourceName(item.url, item.label), url: item.url }));
  if (!sources.length) throw new Error("Add an approved primary source before upgrading this article.");
  const internalLinks = [
    ...existing.content.relatedServices.map((link) => link.href),
    ...existing.content.relatedTools.map((link) => link.href)
  ];
  const researched = await createResearchedBlog({
    slug: existing.content.slug,
    topic: existing.content.title,
    businessAngle: existing.content.answer,
    keywordCluster: existing.content.keywords,
    internalLinks,
    servicePath: existing.content.relatedServices[0]?.href,
    sources
  });
  const today = new Date().toISOString().slice(0, 10);
  const content = {
    ...researched.content,
    publishedAt: existing.content.publishedAt,
    updatedAt: today
  };
  return saveContentRevision(original, {
    content: inputJson(content),
    qualityScore: researched.qualityScore,
    researchTrace: inputJson(researched.trace),
    sourceUrl: sources[0].url,
    title: content.title
  }, content, "seo_aeo_content_upgraded", actor);
}

function sourceName(url: string, current?: string) {
  if (current && !/^primary (source|technical source)$/i.test(current)) return current;
  if (/sec\.cloudapps\.cisco\.com/i.test(url)) return "Cisco PSIRT Security Advisory";
  if (/fortiguard\.fortinet\.com/i.test(url)) return "Fortinet PSIRT Advisory";
  if (/security\.paloaltonetworks\.com/i.test(url)) return "Palo Alto Networks Security Advisory";
  if (/supportportal\.juniper\.net|mist\.com/i.test(url)) return "Juniper Security Advisory";
  if (/cisa\.gov/i.test(url)) return "CISA Cybersecurity Guidance";
  if (/cert-in\.org\.in/i.test(url)) return "CERT-In Advisory";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Primary technical source";
  }
}

export async function getAutomatedPostForUtcDate(date: string, actor = "content-radar-cron") {
  const start = new Date(`${date}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 86_400_000);
  const record = await getPrismaClient().contentPost.findFirst({
    where: { createdBy: actor, createdAt: { gte: start, lt: end }, status: { notIn: ["deleted", "archived"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true }
  });
  return record ? getContentPost(record.id) : null;
}

export async function createAutomatedRadarDraft(draft: RadarDraftInput, actor = "content-radar-cron") {
  const prisma = getPrismaClient();
  const normalizedDraft = { ...draft, slug: normalizeRadarSlug(draft.slug || draft.title) };
  const existing = await prisma.contentPost.findUnique({ where: { slug: normalizedDraft.slug }, select: { id: true, status: true } });
  if (existing) {
    return { post: await getContentPost(existing.id), created: false, reason: `slug_${existing.status}` };
  }

  const created = await createResearchedContentPostFromRadar(normalizedDraft, actor);
  if (!created) throw new Error("The researched article draft could not be created.");
  return { post: created, created: true, reason: "drafted" };
}

export type EditorialCompletionOutcome = {
  postId: string;
  slug: string;
  status: EditorialAutomationState["status"] | "skipped";
  attempts: number;
  ready: boolean;
  message: string;
};

function hasIndependentEditorialSource(content: BlogPost) {
  return content.sources.some((source) => {
    if (!isTrustedEditorialUrl(source.url)) return false;
    try {
      const host = new URL(source.url).hostname.toLowerCase().replace(/^www\./, "");
      return host !== "qcsstudio.com" && !host.endsWith(".qcsstudio.com");
    } catch {
      return false;
    }
  });
}

export async function processEditorialCompletionQueue(limit = 1): Promise<EditorialCompletionOutcome[]> {
  const prisma = getPrismaClient();
  const now = new Date();
  const records = await prisma.contentPost.findMany({
    where: { status: "draft" },
    orderBy: { updatedAt: "asc" },
    take: 30,
    select: {
      id: true,
      slug: true,
      content: true,
      qualityScore: true,
      researchTrace: true,
      updatedAt: true
    }
  });
  const outcomes: EditorialCompletionOutcome[] = [];

  for (const record of records) {
    if (outcomes.length >= Math.max(1, Math.min(2, limit))) break;
    const parsed = blogPostSchema.safeParse(record.content);
    if (!parsed.success || parsed.data.contentVersion !== 3 || !hasIndependentEditorialSource(parsed.data as BlogPost)) continue;
    const content = parsed.data as BlogPost;
    const issues = editorialCompletionIssues(content, record.qualityScore, record.researchTrace);
    if (!issues.length) continue;

    const storedState = editorialAutomationFromTrace(record.researchTrace);
    const state = storedState.status === "ready" ? { ...storedState, status: "pending" as const } : storedState;
    if (!editorialAutomationIsDue(state, now)) continue;

    const running = startEditorialAutomation(state, now);
    const claimedAt = new Date(Math.max(Date.now(), record.updatedAt.getTime() + 1));
    const claimTrace = editorialTraceWithAutomation(record.researchTrace, running);
    const claimed = await prisma.contentPost.updateMany({
      where: { id: record.id, status: "draft", updatedAt: record.updatedAt },
      data: { researchTrace: inputJson(claimTrace), updatedAt: claimedAt }
    });
    if (!claimed.count) continue;

    try {
      const post = await regenerateRadarContentPost(record.id, "content-editorial-automation", {}, { claimedAt });
      if (!post) throw new Error("The queued draft no longer exists.");
      outcomes.push({
        postId: post.id,
        slug: post.slug,
        status: post.editorialAutomation.status,
        attempts: post.editorialAutomation.attempts,
        ready: post.editorialAutomation.status === "ready",
        message:
          post.editorialAutomation.status === "ready"
            ? "Research, citations, technical guidance, and editorial QA are complete. Human approval is still required."
            : post.editorialAutomation.lastError || "The draft remains in the automatic completion queue."
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Automatic editorial completion failed.";
      const failedState = finishEditorialAutomation(running, { ready: false, error: message });
      const recorded = await prisma.contentPost.updateMany({
        where: { id: record.id, status: "draft", updatedAt: claimedAt },
        data: { researchTrace: inputJson(editorialTraceWithAutomation(claimTrace, failedState)) }
      });
      outcomes.push({
        postId: record.id,
        slug: record.slug,
        status: recorded.count ? failedState.status : "skipped",
        attempts: failedState.attempts,
        ready: false,
        message: recorded.count ? failedState.lastError : "The editorial draft changed while automatic completion was running."
      });
    }
  }

  return outcomes;
}

export async function approveContentPost(id: string, actor: string, edit?: ContentEdit) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const status = parseStatus(original.status);
  if (edit) assertContentPostAction(status, "save");
  assertContentPostAction(edit ? "draft" : status, "approve");
  const content = parsePost(edit ? edit.content : original.content);
  const issues = edit ? editorialCompletionIssues(content, null, null) : recordPublicationIssues(mapContentPost(original));
  if (issues.length) throw new Error(issues.join(" "));
  return saveContentRevision(original, { ...(edit && draftChanges(content, edit.sourceUrl)),
    status: "approved", approvedAt: new Date(), approvedBy: actor }, content, "approved", actor, edit ? content : undefined);
}

export async function publishContentPost(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  assertContentPostAction(existing.status, "publish");
  const issues = recordPublicationIssues(existing);
  if (issues.length) throw new Error(issues.join(" "));
  const today = new Date().toISOString().slice(0, 10);
  const content = { ...existing.content, publishedAt: existing.content.publishedAt || today, updatedAt: today };
  return saveContentRevision(original, {
    status: "published", content: inputJson(content), publishedAt: new Date(`${content.publishedAt}T00:00:00Z`)
  }, content, "published", actor);
}

export async function archiveContentPost(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  assertContentPostAction(existing.status, "archive");
  return saveContentRevision(original, { status: "archived" }, existing.content, "archived", actor);
}

export async function deleteContentPost(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  assertContentPostAction(existing.status, "delete");
  return saveContentRevision(original, { status: "deleted", approvedAt: null, approvedBy: null, publishedAt: null },
    existing.content, "deleted", actor);
}

export async function restoreContentPost(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  assertContentPostAction(existing.status, "restore");
  return saveContentRevision(original, { status: "draft", approvedAt: null, approvedBy: null, publishedAt: null },
    existing.content, "restored", actor);
}

export async function moveContentPostToDraft(id: string, actor: string) {
  const original = await loadContentPost(id);
  if (!original) return null;
  const existing = mapContentPost(original);
  assertContentPostAction(existing.status, "draft");
  return saveContentRevision(original, { status: "draft", approvedAt: null, approvedBy: null, publishedAt: null },
    existing.content, "moved_to_draft", actor);
}

export async function getPublishedDatabasePosts() {
  if (process.env.STORE_DRIVER !== "postgres" || !process.env.DATABASE_URL) return [];
  try {
    const { data: records } = await publicBlogRows();
    return records.flatMap((record) => {
      const parsed = blogPostSchema.safeParse(record.content);
      if (!parsed.success) {
        console.error(`Published content post ${record.id} is invalid.`, parsed.error.flatten());
        return [];
      }
      return [parsed.data as BlogPost];
    });
  } catch (error) {
    console.error("Published database posts are unavailable.", error);
    return [];
  }
}

export async function getAllPublishedBlogPosts(options: { strict?: boolean; slug?: string } = {}) {
  const merged = new Map(blogPosts.filter(post => !options.slug || post.slug === options.slug).map((post) => [post.slug, post]));
  if (process.env.STORE_DRIVER === "postgres" && process.env.DATABASE_URL) {
    try {
      const { current, data: records } = await publicBlogRows(options.slug);
      // A database-owned draft/withdrawal must never fall through to a bundled copy.
      for (const record of current) merged.delete(record.slug);
      for (const record of records) {
        const parsed = blogPostSchema.safeParse(record.content);
        if (parsed.success) merged.set(record.slug, parsed.data as BlogPost);
        else console.error(`Published content post ${record.id} is invalid.`, parsed.error.flatten());
      }
    } catch (error) {
      console.error("Published database posts are unavailable.", error);
      // Without a live gate, an old bundled copy might now be private.
      throw error;
    }
  }
  return [...merged.values()].sort((left, right) => right.publishedAt.localeCompare(left.publishedAt));
}

export async function getPublishedBlogPost(slug: string) {
  const posts = await getAllPublishedBlogPosts({ slug, strict: true });
  return posts.find((post) => post.slug === slug);
}

// The protected route proves the exact data passed to the artwork renderer.
// One statement binds ownership, current revision and the content.
export async function getPublicationResourceArtworkSource(slug: string) {
  if (!process.env.DATABASE_URL) throw new Error("The publication source is unavailable.");
  const rows = await getPrismaClient().$queryRaw<{
    status: string;
    updatedAt: Date;
    publishedAt: Date | null;
    content: unknown;
    revision: number | null;
    revisionMatches: boolean | null;
  }[]>(Prisma.sql`
    SELECT p."status", p."updatedAt" AT TIME ZONE 'UTC' AS "updatedAt",
      p."publishedAt" AT TIME ZONE 'UTC' AS "publishedAt",
      CASE WHEN p."status" = 'published' AND octet_length(p."content"::text) <= 262144
        THEN p."content" END AS "content",
      latest."version" AS "revision", latest."matches" AS "revisionMatches"
    FROM "ContentPost" p LEFT JOIN LATERAL (
      SELECT "version", "content" = p."content" AS "matches"
      FROM "ContentRevision" WHERE "postId" = p."id" AND p."status" = 'published'
      ORDER BY "version" DESC LIMIT 1
    ) latest ON true WHERE p."slug" = ${slug}
  `);
  const row = rows[0];
  if (!row) {
    const bundled = blogPosts.find(post => post.slug === slug);
    return bundled ? { post: bundled, revision: null, updatedAt: bundled.updatedAt } : null;
  }
  if (row.status !== "published" || !row.publishedAt || !row.revision || !row.revisionMatches) return null;
  const parsed = blogPostSchema.safeParse(row.content);
  if (!parsed.success || parsed.data.slug !== slug) return null;
  return { post: parsed.data as BlogPost, revision: row.revision, updatedAt: row.updatedAt };
}
