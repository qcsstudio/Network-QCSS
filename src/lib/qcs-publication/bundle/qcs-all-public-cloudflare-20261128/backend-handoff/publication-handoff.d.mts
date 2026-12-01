export function publicationControl(options: { origin: string; token: string }): {
  state: () => Promise<unknown>;
  begin: (intent: unknown) => Promise<unknown>;
  refine: (intent: unknown) => Promise<unknown>;
  stage: (digest: string, bytes: Buffer) => Promise<unknown>;
  commit: (manifest: unknown) => Promise<unknown>;
};
