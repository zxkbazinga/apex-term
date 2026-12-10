/**
 * 主机指纹信任表。
 *
 * 与主机资料（apex-hosts）分开存储，且以 host:port 为键，而不是 profile.id：
 * 修改主机地址或端口后不会再沿用旧指纹，避免把一台新主机误当成已信任主机。
 */
export const TRUST_STORAGE_KEY = "apex-trusted-hosts";

export type TrustMap = Record<string, string>;

const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/=]+$/;

export function endpointKey(host: string, port: number | string): string {
  return `${host.trim().toLowerCase()}:${port}`;
}

export function parseTrustMap(raw: string | null): TrustMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: TrustMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && FINGERPRINT_PATTERN.test(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function getTrusted(map: TrustMap, host: string, port: number | string): string | null {
  return map[endpointKey(host, port)] || null;
}

export function withTrusted(map: TrustMap, host: string, port: number | string, fingerprint: string): TrustMap {
  return { ...map, [endpointKey(host, port)]: fingerprint };
}

export function withoutTrusted(map: TrustMap, host: string, port: number | string): TrustMap {
  const next: TrustMap = { ...map };
  delete next[endpointKey(host, port)];
  return next;
}

export function serializeTrustMap(map: TrustMap): string {
  return JSON.stringify(map);
}
