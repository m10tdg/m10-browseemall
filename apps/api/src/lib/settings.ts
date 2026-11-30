import { DEFAULT_HEALING } from "@m10/bea-core";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client.js";
import type { TenantSettingsData } from "../db/schema.js";

export const DEFAULT_SETTINGS: TenantSettingsData = {
  testIdAttributes: [],
  healing: DEFAULT_HEALING,
  run: { retries: 1, stepTimeoutMs: 10_000, assertionTimeoutMs: 5_000, healAfterMs: 3_000 },
  // Oldest browser versions a site must support (Page Analytics compatibility checks).
  compatTargets: { chrome: "109", edge: "109", firefox: "115", safari: "15.4" },
};

export async function getSettings(tenantId: string): Promise<TenantSettingsData> {
  const [row] = await db.select().from(schema.tenantSettings).where(eq(schema.tenantSettings.tenantId, tenantId));
  const data = row?.data;
  return {
    ...DEFAULT_SETTINGS,
    ...data,
    healing: { ...DEFAULT_SETTINGS.healing, ...data?.healing },
    run: { ...DEFAULT_SETTINGS.run, ...data?.run },
    compatTargets: { ...DEFAULT_SETTINGS.compatTargets, ...data?.compatTargets },
  };
}

export async function saveSettings(tenantId: string, data: TenantSettingsData): Promise<void> {
  await db
    .insert(schema.tenantSettings)
    .values({ tenantId, data })
    .onConflictDoUpdate({ target: schema.tenantSettings.tenantId, set: { data, updatedAt: new Date() } });
}
