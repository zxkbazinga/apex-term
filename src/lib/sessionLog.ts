/**
 * 会话日志缓冲：只在内存里累积终端输出，导出时剥离 ANSI 控制序列。
 * 有大小上限，避免长时间挂机把内存吃满。
 */
export const LOG_LIMIT = 2 * 1024 * 1024;

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}

export class SessionLogBuffer {
  private chunks: string[] = [];
  private size = 0;
  private truncated = false;
  private limit: number;

  constructor(limit = LOG_LIMIT) { this.limit = limit; }

  append(data: string): void {
    if (!data) return;
    if (this.size + data.length > this.limit) {
      while (this.chunks.length && this.size + data.length > this.limit) {
        this.size -= this.chunks[0].length;
        this.chunks.shift();
      }
      this.truncated = true;
      if (data.length > this.limit) data = data.slice(-this.limit);
    }
    this.chunks.push(data);
    this.size += data.length;
  }

  text(): string {
    const body = stripAnsi(this.chunks.join(""));
    return this.truncated ? `[日志已裁剪，仅保留最近约 ${Math.round(this.limit / 1024)} KB]\n${body}` : body;
  }

  get length(): number { return this.size; }

  clear(): void {
    this.chunks = [];
    this.size = 0;
    this.truncated = false;
  }
}
