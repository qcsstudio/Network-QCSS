export const publicationRenderHeader: 'x-qcs-publication-render';
export const publicationAdvisorySlug: 'google-cloud-advisory-437a7efc603f4ba6';
export const publicationAdvisoryPath: '/security-advisories/google-cloud-advisory-437a7efc603f4ba6';
export const publicationPrivateHeaders: Readonly<Record<string, string>>;
export function isPublicationResourceSlug(slug: string | undefined): boolean;

type AdvisoryProof = { kind: 'html'; sourceContentHash: string; revision: string; revisionAt: string };
type ResourceProof = { kind: 'hero-image'; resourceImageProof: string };
type AdvisoryClaim = { kind: 'html'; path: string; sourceIdentity: string; revision: string; revisionAt: string };
type ResourceClaim = { kind: 'hero-image'; path: string; sourceIdentity: string; revision: null; revisionAt: null };

export function createPublicationRenderRequest(input: {
  origin: string | URL;
  path: string;
  proof: AdvisoryProof | ResourceProof;
  secret: string;
  now?: number;
}): { url: URL; headers: Record<typeof publicationRenderHeader, string> };
export function verifyPublicationRender(input: {
  url: string | URL;
  method: string;
  header: string | null;
  deployment?: string;
  secret?: string;
  now?: number;
}): AdvisoryClaim | ResourceClaim | null;
export function publicationResourceProof(path: string, post: unknown, revision: number | null, updatedAt: string | Date): string;
