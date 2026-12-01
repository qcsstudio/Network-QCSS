type SafeParse = (value: unknown) => { success: true; data: unknown } | { success: false };
type Validators = {
  bundled: ReadonlyMap<string, unknown>;
  blogPostSchema: { safeParse: SafeParse };
  ccnaLessonContentSchema: { safeParse: SafeParse };
  automatedReleaseBySlug: (slug: string) => unknown;
  automatedCandidateHash: (release: never) => string;
};

export function createPublicationRuntime(input: {
  validators: Validators;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
}): {
  captureSnapshot: (client: import('pg').PoolClient) => Promise<{
    scope: unknown;
    catalog: unknown;
    versionedMedia: { path: string; owner: string }[];
  }>;
  rebuild: (snapshot: {scope: unknown; catalog: unknown}, state: {
    pending?: {initialAffected?: string[]; affected: string[]} | null;
    entries: Record<string, { state: string; mime: string }>;
    tombstones: Record<string, unknown>;
  }) => Promise<{ changes: unknown[] }>;
};
