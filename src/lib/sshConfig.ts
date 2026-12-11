/**
 * 解析 OpenSSH 客户端配置（~/.ssh/config）为可导入的主机资料。
 * 只读取连接参数，不展开 Include、不执行 Match、不触碰 IdentityFile 内容。
 * 这是纯函数，便于脱离 Tauri 单独测试。
 */
import type { HostProfile } from "./profiles";

type ConfigBlock = { patterns: string[]; values: Record<string, string> };

function splitKeyValue(line: string): [string, string] | null {
  const match = /^([^\s=]+)\s*(?:=\s*|\s+)(.*)$/.exec(line.trim());
  if (!match) return null;
  return [match[1].toLowerCase(), match[2].trim()];
}

/** 按 Host / Match 分块；Match 块需要运行时条件求值，整块丢弃。 */
export function parseSshConfigBlocks(text: string): ConfigBlock[] {
  const blocks: ConfigBlock[] = [];
  let current: ConfigBlock | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*#.*$/, "").trim();
    if (!line) continue;
    const pair = splitKeyValue(line);
    if (!pair) continue;
    const [key, value] = pair;
    if (key === "host" || key === "match") {
      current = key === "host" ? { patterns: value.split(/\s+/).filter(Boolean), values: {} } : null;
      if (current) blocks.push(current);
    } else if (current && !(key in current.values)) {
      // OpenSSH 语义：同一参数以首次出现的值为准。
      current.values[key] = value;
    }
  }
  return blocks;
}

function unquote(value: string): string {
  return value.replace(/^"(.*)"$/, "$1").trim();
}
function parsePort(value: string | undefined): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22;
}

export function parseSshConfig(text: string): HostProfile[] {
  const blocks = parseSshConfigBlocks(text);
  const wildcard = blocks.find((block) => block.patterns.length === 1 && block.patterns[0] === "*");
  // 约定俗成的写法是 `Host *` 放最后作默认值；具体 Host 块优先。
  const defaults = wildcard?.values ?? {};
  const result: HostProfile[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block === wildcard) continue;
    const values = { ...defaults, ...block.values };
    for (const alias of block.patterns) {
      // 通配符、取反模式无法对应到一台确定主机。
      if (!alias || /[*?!]/.test(alias) || seen.has(alias)) continue;
      const host = unquote(values.hostname || alias);
      if (!host) continue;
      seen.add(alias);
      result.push({
        id: `ssh-config:${alias}`,
        name: alias,
        host,
        port: parsePort(values.port),
        username: unquote(values.user || ""),
      });
    }
  }
  return result;
}
