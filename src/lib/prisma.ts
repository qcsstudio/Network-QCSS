import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { createScopedPublication, scopedPublicationEnabled } from "./qcs-publication/scoped-publication";

type PrismaGlobal = {
  prisma?: PrismaClient;
  pgPool?: Pool;
  scopedPublication?: ReturnType<typeof createScopedPublication>;
};

const prismaGlobal = globalThis as typeof globalThis & PrismaGlobal;

function connectionConfig(connectionString: string) {
  const url = new URL(connectionString);
  const sslMode = url.searchParams.get("sslmode");
  const schema = url.searchParams.get("schema")?.trim() || undefined;

  if (sslMode && ["prefer", "require", "verify-ca"].includes(sslMode)) {
    url.searchParams.set("sslmode", "verify-full");
  }

  url.searchParams.delete("schema");
  return { connectionString: url.toString(), schema };
}

export function getPrismaClient() {
  if (prismaGlobal.prisma) return prismaGlobal.prisma;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required when STORE_DRIVER=postgres.");
  }

  const config = connectionConfig(connectionString);
  const pool = new Pool({ connectionString: config.connectionString });
  const adapter = new PrismaPg(pool, { schema: config.schema });
  const publication = scopedPublicationEnabled() ? createScopedPublication(adapter, pool) : undefined;
  const prisma = new PrismaClient({ adapter: publication?.adapter ?? adapter });

  prismaGlobal.pgPool = pool;
  prismaGlobal.scopedPublication = publication;
  prismaGlobal.prisma = prisma;
  return prisma;
}

export function retryScopedPublication(eventId?: string) {
  getPrismaClient();
  const publication = prismaGlobal.scopedPublication;
  if (!publication) throw new Error("Scoped publication is disabled.");
  return publication.retryPending(eventId);
}
