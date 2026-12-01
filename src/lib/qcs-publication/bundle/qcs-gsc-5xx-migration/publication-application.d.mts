import type { PrismaPg } from "@prisma/adapter-pg";
import type { Pool, PoolClient } from "pg";
import type { publicationControl } from "../qcs-all-public-cloudflare-20261128/backend-handoff/publication-handoff.mjs";

type RefreshResult = { status: "idle" | "waiting-for-commit" } |
  { status: "already-active" | "active" | "rolled-back"; generation: number };

export function createPublicationApplication<Snapshot, WorkerState>(options: {
  adapter: PrismaPg;
  pool: Pool;
  control: ReturnType<typeof publicationControl>;
  databaseId: string;
  signingKeyId: string;
  signingKey: Uint8Array;
  ready?: () => Promise<void>;
  captureSnapshot: (client: PoolClient) => Promise<Snapshot>;
  rebuild: (snapshot: Snapshot, state: WorkerState) => Promise<unknown>;
  schedule: (work: () => Promise<void>) => void;
  logFailure: (failure: { id?: string; code?: unknown }) => void;
}): {
  adapter: PrismaPg;
  refresh: (id: string) => Promise<RefreshResult>;
  retryPending: (id?: string) => Promise<RefreshResult>;
};
