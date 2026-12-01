import type { PrismaPg } from "@prisma/adapter-pg";
import { after } from "next/server";
import type { Pool } from "pg";
import { createPublicationApplication } from "./bundle/qcs-gsc-5xx-migration/publication-application.mjs";
import { publicationControl } from "./bundle/qcs-all-public-cloudflare-20261128/backend-handoff/publication-handoff.mjs";
import { createPublicationRuntime } from "./live-runtime.mjs";

const workerOrigin = /^https:\/\/qcs-scoped-publication-(?:production-candidate|rehearsal|preview|fixture)-[0-9]{8}\.qcssmgmt\.workers\.dev$/;
const secretHex = /^[a-f0-9]{64}$/;
const databaseUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const keyIdPattern = /^[a-z0-9][a-z0-9_-]{7,47}$/;

export function scopedPublicationEnabled() {
  return process.env.QCS_SCOPED_PUBLICATION_ENABLED === "1";
}

function configured(name: string, pattern: RegExp) {
  const value = process.env[name];
  if (!value || !pattern.test(value)) throw new Error(`Invalid server configuration for ${name}.`);
  return value;
}

async function loadRuntime() {
  const [{ blogPostSchema }, { blogPosts }, { ccnaLessonContentSchema }, advisories] = await Promise.all([
    import("@/lib/content-posts"), import("@/lib/blog"), import("@/lib/ccna-lesson-schema"), import("@/lib/automated-advisory-domain")
  ]);
  return createPublicationRuntime({ validators: {
    blogPostSchema,
    bundled: new Map(blogPosts.map(row => [row.slug, row])),
    ccnaLessonContentSchema,
    automatedReleaseBySlug: advisories.automatedReleaseBySlug,
    automatedCandidateHash: advisories.automatedCandidateHash,
  } });
}

type Runtime = Awaited<ReturnType<typeof loadRuntime>>;
type Snapshot = Awaited<ReturnType<Runtime["captureSnapshot"]>>;
type WorkerState = Parameters<Runtime["rebuild"]>[1];

export function logScopedPublicationFailure({ code, id }: { code?: unknown; id?: string }) {
  const errorCode = typeof code === "string" && /^[a-z0-9_-]{1,48}$/i.test(code) ? code : "Error";
  console.error("Scoped publication refresh needs recovery.", { code: errorCode, ...(id ? { id } : {}) });
}

export function createScopedPublication(adapter: PrismaPg, pool: Pool) {
  const control = publicationControl({
    origin: configured("QCS_SCOPED_PUBLICATION_WORKER_ORIGIN", workerOrigin),
    token: configured("QCS_SCOPED_PUBLICATION_CONTROL_TOKEN", secretHex),
  });
  let runtime: ReturnType<typeof loadRuntime> | undefined;
  const getRuntime = () => runtime ??= loadRuntime().catch(error => {
    runtime = undefined;
    throw error;
  });
  return createPublicationApplication<Snapshot, WorkerState>({
    adapter, pool, control,
    databaseId: configured("QCS_SCOPED_PUBLICATION_DATABASE_ID", databaseUuid),
    signingKeyId: configured("QCS_SCOPED_PUBLICATION_SIGNING_KEY_ID", keyIdPattern),
    signingKey: Buffer.from(configured("QCS_SCOPED_PUBLICATION_SIGNING_KEY_HEX", secretHex), "hex"),
    ready: async () => { await getRuntime(); },
    captureSnapshot: async client => (await getRuntime()).captureSnapshot(client),
    rebuild: async (snapshot, state) => (await getRuntime()).rebuild(snapshot, state),
    schedule: work => after(work),
    logFailure: logScopedPublicationFailure,
  });
}
