/**
 * 主机资料的纯数据结构与校验，独立于 UI，便于单独测试。
 */
export type AuthMethod = "password" | "privateKey";

export type HostProfile = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  fingerprint?: string;
  authMethod?: AuthMethod;
  group?: string;
  favorite?: boolean;
  lastUsedAt?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

export function isHostProfile(value: unknown): value is HostProfile {
  if (!isRecord(value)) return false;
  const port = Number(value.port);
  return typeof value.id === "string" && value.id.length > 0
    && typeof value.name === "string"
    && typeof value.host === "string" && value.host.length > 0
    && typeof value.username === "string"
    && Number.isFinite(port) && port >= 0 && port <= 65535
    && optionalString(value.fingerprint)
    && (value.authMethod === undefined || value.authMethod === "password" || value.authMethod === "privateKey")
    && optionalString(value.group)
    && (value.favorite === undefined || typeof value.favorite === "boolean")
    && optionalNumber(value.lastUsedAt);
}

export function parseProfiles(raw: string | null): HostProfile[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isHostProfile) : [];
  } catch {
    return [];
  }
}

export function serializeProfiles(list: HostProfile[]): string {
  return JSON.stringify(list);
}

export function recentProfiles(list: HostProfile[], limit = 5): HostProfile[] {
  return [...list]
    .filter((profile) => typeof profile.lastUsedAt === "number")
    .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0))
    .slice(0, limit);
}

export function favoriteProfiles(list: HostProfile[]): HostProfile[] {
  return list.filter((profile) => profile.favorite === true);
}

/** 导入主机资料：按 id 去重，已存在的保留现有条目，避免覆盖本地凭据关联。 */
export function mergeProfiles(current: HostProfile[], incoming: HostProfile[]): HostProfile[] {
  const result = [...current];
  const seen = new Set(current.map((profile) => profile.id));
  for (const profile of incoming) {
    if (seen.has(profile.id)) continue;
    seen.add(profile.id);
    result.push(profile);
  }
  return result;
}
