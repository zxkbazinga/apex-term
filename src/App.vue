<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { check } from "@tauri-apps/plugin-updater";
import type { Update } from "@tauri-apps/plugin-updater";
import { FitAddon } from "@xterm/addon-fit";
import type { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import packageJson from "../package.json";
import {
  ArrowRight, Check, ChevronDown, Clock, Columns2, Download, File, Folder, FolderPlus, LayoutGrid,
  Plus, Radio, RefreshCw, Rows2, Server, Settings2, Star, TerminalSquare, Trash2, Upload, X,
} from "lucide-vue-next";
import "@xterm/xterm/css/xterm.css";
import AppDialog from "./components/AppDialog.vue";
import AppLogo from "./components/AppLogo.vue";
import { createDialogs } from "./composables/useDialogs";
import type { HostProfile } from "./lib/profiles";
import { parseProfiles, serializeProfiles, recentProfiles, favoriteProfiles, mergeProfiles } from "./lib/profiles";
import { parseSshConfig } from "./lib/sshConfig";
import { SessionLogBuffer } from "./lib/sessionLog";
import { TRUST_STORAGE_KEY, endpointKey as trustEndpointKey, parseTrustMap, getTrusted, withTrusted, withoutTrusted, serializeTrustMap } from "./lib/hostTrust";

type AuthMethod = "password" | "privateKey";
type SessionKind = "local" | "ssh";
type ConnectionState = "connected" | "connecting" | "disconnected";
type TerminalSession = { id: string; kind: SessionKind; profile: HostProfile };
type ThemeName = "graphite" | "midnight" | "paper" | "homebrew" | "dracula" | "nord" | "solarized" | "monokai" | "macos-glass";
type AppearanceMode = "light" | "dark" | "system";
type UpdateStatus = "idle" | "checking" | "current" | "available" | "error" | "installing" | "installed";
type UpdateInfo = { version: string; notes: string; date: string | null };
type SftpEntry = { name: string; path: string; isDir: boolean; size: number | null; modified: number | null };
type TerminalRuntime = {
  terminal: Terminal;
  fitAddon: FitAddon;
  outputUnlisten?: () => void;
  connectionEndedUnlisten?: () => void;
  resizeObserver: ResizeObserver;
  resizeTimer?: ReturnType<typeof setTimeout>;
  lastPtySize?: { cols: number; rows: number };
  pendingInput: string;
  inputFlushTimer?: ReturnType<typeof setTimeout>;
  writeQueue: Promise<void>;
  flushInput: () => void;
  clipboardKeyHandler: (event: KeyboardEvent) => void;
};
const APP_VERSION = packageJson.version;
const APP_AUTHOR = "zzbazinga";
const SFTP_CHUNK_SIZE = 1024 * 1024;
const DISMISSED_UPDATE_VERSION_KEY = "apex-dismissed-update-version";
const HOST_KEY_CONFIRM_PATTERN = /HOST_KEY_CONFIRM:(SHA256:[A-Za-z0-9+/=]+)/;
const HOST_KEY_CHANGED_PATTERN = /HOST_KEY_CHANGED:(SHA256:[A-Za-z0-9+/=]+)/;

// localStorage 在隐私模式、配额耗尽或 WebView 限制下可能直接抛异常。
// 统一收口，避免顶层读取失败导致整个应用白屏。
function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch (error) { console.error(`读取本地设置 ${key} 失败：`, error); return null; }
}
function storageSet(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true; } catch (error) { console.error(`保存本地设置 ${key} 失败：`, error); return false; }
}
function storageRemove(key: string): void {
  try { localStorage.removeItem(key); } catch (error) { console.error(`删除本地设置 ${key} 失败：`, error); }
}
function clampStoredNumber(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

const profiles = ref<HostProfile[]>([]);
const connectionStates = reactive<Record<string, ConnectionState>>({});
const sessionStates = reactive<Record<string, ConnectionState>>({});
const sessions = ref<TerminalSession[]>([]);
const activeSessionId = ref<string | null>(null);
const activeSession = computed(() => sessions.value.find((session) => session.id === activeSessionId.value) || null);

type SplitMode = "none" | "vertical" | "horizontal" | "quad";
type CommandSnippet = { id: string; label: string; command: string };
const SPLIT_PANE_LIMIT = 4;
const SNIPPETS_STORAGE_KEY = "apex-command-snippets";
const splitMode = ref<SplitMode>("none");
const splitSessionIds = ref<string[]>([]);
const splitMenuOpen = ref(false);
const contextMenu = ref<{ x: number; y: number } | null>(null);
const broadcastEnabled = ref(false);
const snippetLabel = ref("");
const snippetCommand = ref("");
const splitActive = computed(() => splitMode.value !== "none");
const visibleSessionIds = computed(() => {
  if (!splitActive.value) return activeSessionId.value ? [activeSessionId.value] : [];
  return splitSessionIds.value
    .filter((id) => sessions.value.some((session) => session.id === id))
    .slice(0, SPLIT_PANE_LIMIT);
});
const splitCandidates = computed(() => sessions.value.filter((session) => !visibleSessionIds.value.includes(session.id)));
const snippets = ref<CommandSnippet[]>(parseSnippets(storageGet(SNIPPETS_STORAGE_KEY)));
const runtimeAvailable = ref(isTauri());
const availableThemes: { id: ThemeName; label: string }[] = [
  { id: "graphite", label: "石墨灰" },
  { id: "homebrew", label: "Homebrew" },
  { id: "midnight", label: "午夜" },
  { id: "dracula", label: "Dracula" },
  { id: "nord", label: "Nord" },
  { id: "solarized", label: "Solarized Dark" },
  { id: "monokai", label: "Monokai" },
  { id: "macos-glass", label: "macOS 玻璃" },
  { id: "paper", label: "浅色" },
];
const appearanceOptions: { id: AppearanceMode; label: string }[] = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" },
];
const savedTheme = storageGet("apex-theme") as ThemeName | null;
const themeMigrationKey = "apex-theme-homebrew-default-v2";
const migrateLegacyTheme = !storageGet(themeMigrationKey);
if (migrateLegacyTheme) {
  if (savedTheme === "graphite") storageSet("apex-theme", "homebrew");
  storageSet(themeMigrationKey, "1");
}
const theme = ref<ThemeName>(migrateLegacyTheme && savedTheme === "graphite" ? "homebrew" : availableThemes.some((item) => item.id === savedTheme) ? savedTheme! : "homebrew");
const savedAppearance = storageGet("apex-appearance");
const appearanceMode = ref<AppearanceMode>(
  savedAppearance === "light" || savedAppearance === "system" ? savedAppearance : "dark",
);
const systemColorScheme = window.matchMedia("(prefers-color-scheme: dark)");
const systemIsDark = ref(systemColorScheme.matches);
const updateSystemColorScheme = (event: MediaQueryListEvent) => { systemIsDark.value = event.matches; };
const resolvedAppearance = computed(() => {
  if (appearanceMode.value !== "system") return appearanceMode.value;
  return systemIsDark.value ? "dark" : "light";
});
const isMacOS = navigator.platform.toLowerCase().includes("mac");
const isWindowsOS = navigator.platform.toLowerCase().includes("win");
const defaultFontFamily = isMacOS ? "MesloLGS NF" : "DejaVu Sans Mono";
const savedFontFamily = storageGet("apex-font");
const fontFamily = ref(!savedFontFamily || (isMacOS && savedFontFamily === "Cascadia Code") ? defaultFontFamily : savedFontFamily);
const fontSize = ref(clampStoredNumber(storageGet("apex-font-size"), 14, 8, 32));
const wallpaper = ref(storageGet("apex-wallpaper") || "");
const wallpaperTransparency = ref(clampStoredNumber(storageGet("apex-wallpaper-transparency"), 30, 0, 80));
const wallpaperError = ref("");
const wallpaperInput = ref<HTMLInputElement | null>(null);
const search = ref("");
const isModalOpen = ref(false);
const windowMenuOpen = ref(false);
const settingsOpen = ref(false);
const sessionsOpen = ref(false);
const aboutOpen = ref(false);
const updateStatus = ref<UpdateStatus>("idle");
const updateInfo = ref<UpdateInfo | null>(null);
const updateError = ref("");
const updateProgress = ref<number | null>(null);
const updateToastVisible = ref(false);
type AuthInput = { authMethod: AuthMethod; password: string; privateKey: string; passphrase: string };
const hostTrustRequest = ref<({ sessionId: string; profile: HostProfile; fingerprint: string; knownFingerprint?: string } & AuthInput) | null>(null);
const sftpOpen = ref(false);
// SFTP 面板绑定到打开它时的会话，避免切换标签后把文件操作发到另一台主机。
const sftpSessionId = ref<string | null>(null);
const sftpPath = ref(".");
const sftpEntries = ref<SftpEntry[]>([]);
const sftpSelected = ref<string[]>([]);
const sftpLoading = ref(false);
const sftpError = ref("");
const sftpTransfer = ref("");
const uploadInput = ref<HTMLInputElement | null>(null);
const editingProfileId = ref<string | null>(null);
const profileToDelete = ref<HostProfile | null>(null);
const profileDeleteError = ref("");
const profileDeleteLoading = ref(false);
const formError = ref("");
const testError = ref("");
const testStatus = ref("");
const testLoading = ref(false);
const testFingerprintToTrust = ref("");
const profileFormFingerprint = ref<string | undefined>();
const profileFingerprintEndpoint = ref<string | null>(null);
const profileForm = reactive<{
  name: string; host: string; port: number; username: string;
  authMethod: AuthMethod; password: string; privateKey: string; passphrase: string;
  group: string; favorite: boolean;
}>({ name: "", host: "", port: 22, username: "", authMethod: "password", password: "", privateKey: "", passphrase: "", group: "", favorite: false });

const dialogs = createDialogs();
const dialogState = dialogs.state;
const dialogVisible = dialogs.visible;
const autoReconnect = ref(storageGet("apex-auto-reconnect") !== "0");
const scrollbackLines = ref(clampStoredNumber(storageGet("apex-scrollback"), 5000, 500, 50000));
const disconnectReasons = reactive<Record<string, string>>({});
const reconnectAttempts = new Map<string, number>();
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
const settingsTab = ref<"appearance" | "terminal" | "session">("appearance");
const advancedOpen = ref(false);
const importInput = ref<HTMLInputElement | null>(null);
const sftpSort = ref<"name" | "size" | "modified">("name");
const sftpSortAsc = ref(true);
const sftpCancelled = ref(false);
const sftpRate = ref("");
const sftpDragOver = ref(false);

const credentialCache = new Map<string, AuthInput>();
const sshCredentials = new Map<string, AuthInput>();
const terminalElements = new Map<string, HTMLElement>();
const terminalRuntimes = new Map<string, TerminalRuntime>();
const sessionLogs = new Map<string, SessionLogBuffer>();
const pendingCredentials = new Map<string, AuthInput>();

function currentAuthInput(): AuthInput {
  return {
    authMethod: profileForm.authMethod,
    password: profileForm.password,
    privateKey: profileForm.privateKey,
    passphrase: profileForm.passphrase,
  };
}
function credentialKeyFor(profileId: string, field: "privateKey" | "passphrase") {
  return `${profileId}:${field}`;
}
async function readCredential(key: string): Promise<string> {
  return (await invoke<string | null>("credential_get", { profileId: key })) || "";
}
async function loadCredential(profile: HostProfile): Promise<AuthInput | null> {
  const cached = credentialCache.get(profile.id);
  if (cached) return cached;
  const method: AuthMethod = profile.authMethod || "password";
  if (method === "privateKey") {
    const privateKey = await readCredential(credentialKeyFor(profile.id, "privateKey"));
    if (!privateKey) return null;
    const passphrase = await readCredential(credentialKeyFor(profile.id, "passphrase"));
    const input: AuthInput = { authMethod: "privateKey", password: "", privateKey, passphrase };
    credentialCache.set(profile.id, input);
    return input;
  }
  const password = await readCredential(profile.id);
  if (!password) return null;
  const input: AuthInput = { authMethod: "password", password, privateKey: "", passphrase: "" };
  credentialCache.set(profile.id, input);
  return input;
}
async function storeCredential(profile: HostProfile, input: AuthInput): Promise<void> {
  if (input.authMethod === "privateKey") {
    if (!input.privateKey.trim()) throw new Error("请输入私钥内容");
    await invoke("credential_store", { profileId: credentialKeyFor(profile.id, "privateKey"), password: input.privateKey });
    if (input.passphrase) {
      await invoke("credential_store", { profileId: credentialKeyFor(profile.id, "passphrase"), password: input.passphrase });
    } else {
      await invoke("credential_delete", { profileId: credentialKeyFor(profile.id, "passphrase") });
    }
  } else {
    if (!input.password) throw new Error("请输入 SSH 密码");
    await invoke("credential_store", { profileId: profile.id, password: input.password });
  }
  // 切换认证方式后，另一种方式的凭据不应继续留在系统凭据管理器中。
  const staleKeys = input.authMethod === "privateKey"
    ? [profile.id]
    : [credentialKeyFor(profile.id, "privateKey"), credentialKeyFor(profile.id, "passphrase")];
  for (const key of staleKeys) {
    try {
      await invoke("credential_delete", { profileId: key });
    } catch (error) {
      console.warn(`清理旧认证凭据 ${key} 失败：`, error);
    }
  }
  credentialCache.set(profile.id, { ...input });
}
let resolveHostTrust: (() => void) | undefined;
let rejectHostTrust: ((error: Error) => void) | undefined;
let unlistenNativeMenu: (() => void) | undefined;

function handleApplicationShortcut(event: KeyboardEvent) {
  if (event.key === "Escape" && contextMenu.value) {
    contextMenu.value = null;
    return;
  }
  if (event.repeat || (!event.metaKey && !event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key === "q" && runtimeAvailable.value) {
    event.preventDefault();
    event.stopImmediatePropagation();
    void exitApplication();
    return;
  }
  if (key === "v") {
    const target = event.target;
    if (target instanceof HTMLElement && target.closest(".terminal-mount")) return;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    if (target instanceof HTMLInputElement && !["text", "search", "url", "tel", "password", "number"].includes(target.type)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const clipboardText = isTauri() ? readText() : navigator.clipboard.readText();
    void clipboardText.then((text) => {
      if (target.disabled || target.readOnly) return;
      if (target instanceof HTMLInputElement && target.type === "number") {
        target.value = text;
        target.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        target.focus();
        const inserted = document.execCommand("insertText", false, text);
        if (!inserted) {
          const start = target.selectionStart ?? target.value.length;
          const end = target.selectionEnd ?? start;
          target.setRangeText(text, start, end, "end");
          target.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    }).catch((error: unknown) => console.error("粘贴到输入框失败：", error));
    return;
  }
  if (key === "z") {
    const target = event.target;
    if (target instanceof HTMLElement && target.closest(".terminal-mount")) return;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    if (target instanceof HTMLInputElement && !["text", "search", "url", "tel", "password", "number"].includes(target.type)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    document.execCommand("undo");
    return;
  }
  if (key === "d" && runtimeAvailable.value) {
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable);
    if (typing || isModalOpen.value || hostTrustRequest.value || aboutOpen.value) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.shiftKey) setSplitMode("quad");
    else setSplitMode(splitActive.value && splitMode.value === "vertical" ? "none" : "vertical");
    return;
  }
  if (key === "h" && event.shiftKey && runtimeAvailable.value) {
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable);
    if (typing || isModalOpen.value || hostTrustRequest.value || aboutOpen.value) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    setSplitMode(splitActive.value && splitMode.value === "horizontal" ? "none" : "horizontal");
    return;
  }
  if (key === "b" && event.shiftKey && splitActive.value) {
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable);
    if (typing || isModalOpen.value || hostTrustRequest.value || aboutOpen.value) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    toggleBroadcast();
    return;
  }
  if (key === "r" && runtimeAvailable.value && activeSession.value) {
    // 输入框、弹窗中的 Cmd/Ctrl+R 不应触发终端重连，也不应吞掉默认行为。
    const target = event.target;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || (target instanceof HTMLElement && target.isContentEditable);
    if (typing || isModalOpen.value || hostTrustRequest.value || aboutOpen.value) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void reconnectActiveSession();
  }
}

async function exitApplication() {
  try {
    await invoke("app_exit");
  } catch (error) {
    console.error("退出 Apex Term 失败：", error);
  }
}

async function syncNativeBackground() {
  if (!runtimeAvailable.value) return;
  const color = resolvedAppearance.value === "dark" ? "#14181a" : "#f3f5f1";
  try {
    await Promise.all([
      getCurrentWindow().setBackgroundColor(color),
      getCurrentWebviewWindow().setBackgroundColor(color),
    ]);
  } catch (error) {
    console.error("同步窗口背景色失败：", error);
  }
}

const filteredProfiles = computed(() => {
  const query = search.value.trim().toLowerCase();
  return query ? profiles.value.filter((profile) => `${profile.name} ${profile.host} ${profile.username}`.toLowerCase().includes(query)) : profiles.value;
});
const activeState = computed(() => activeSession.value ? sessionStates[activeSession.value.id] : undefined);

function loadProfiles() {
  // 损坏或被篡改的本地数据不应让界面崩溃：只保留字段完整的主机资料。
  profiles.value = parseProfiles(storageGet("apex-hosts"));
  // 旧版本把指纹存在 profile.fingerprint 里，迁移到按 host:port 索引的独立信任表。
  let trust = readTrustMap();
  let changed = false;
  for (const profile of profiles.value) {
    if (!profile.fingerprint) continue;
    if (trust[trustEndpointKey(profile.host, profile.port)]) continue;
    trust = withTrusted(trust, profile.host, profile.port, profile.fingerprint);
    changed = true;
  }
  if (changed) storageSet(TRUST_STORAGE_KEY, serializeTrustMap(trust));
}
const recentHosts = computed(() => recentProfiles(profiles.value, 5));
const favoriteHosts = computed(() => favoriteProfiles(profiles.value));
const showWindowMenu = computed(() => (isMacOS || isWindowsOS) && runtimeAvailable.value);
const showSessionStrip = computed(() => sessions.value.length > 0 || showWindowMenu.value);
function setTheme(value: ThemeName) { theme.value = value; storageSet("apex-theme", value); }
function setAppearanceMode(value: AppearanceMode) { appearanceMode.value = value; storageSet("apex-appearance", value); }
function setFont(value: string) { fontFamily.value = value; storageSet("apex-font", value); }
function setFontSize(value: number) { fontSize.value = clampStoredNumber(String(value), 14, 8, 32); storageSet("apex-font-size", String(fontSize.value)); }
function describeUpdateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/signature|verify|invalid signature/i.test(message)) return "更新包签名校验失败，已拒绝安装。";
  if (/404|not found|failed to fetch|network/i.test(message)) return "暂时无法获取更新清单，请稍后重试。";
  return message.replace(/^Error:\s*/, "");
}
async function checkForUpdates() {
  if (!runtimeAvailable.value) {
    updateStatus.value = "error";
    updateError.value = "请在 ApexTerm 桌面版中检查更新。";
    return;
  }
  if (updateStatus.value === "checking" || updateStatus.value === "installing") return;
  updateStatus.value = "checking";
  updateInfo.value = null;
  updateError.value = "";
  updateProgress.value = null;
  let update: Update | null = null;
  try {
    update = await check();
    if (!update) {
      updateStatus.value = "current";
      return;
    }
    updateInfo.value = {
      version: update.version,
      notes: update.body ?? "",
      date: update.date ?? null,
    };
    updateStatus.value = "available";
  } catch (error) {
    updateStatus.value = "error";
    updateError.value = `检查更新失败：${describeUpdateError(error)}`;
    console.error(updateError.value, error);
  } finally {
    if (update) await update.close().catch(() => undefined);
  }
}
async function installUpdate() {
  if (!runtimeAvailable.value || updateStatus.value === "installing") return;
  updateStatus.value = "installing";
  updateError.value = "";
  updateProgress.value = null;
  let update: Update | null = null;
  try {
    update = await check();
    if (!update) {
      updateStatus.value = "current";
      updateInfo.value = null;
      return;
    }
    let downloaded = 0;
    let total = 0;
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        updateProgress.value = total > 0 ? Math.min(99, Math.floor(downloaded / total * 100)) : null;
      } else if (event.event === "Finished") {
        updateProgress.value = 100;
      }
    });
    updateProgress.value = 100;
    updateStatus.value = "installed";
    updateToastVisible.value = false;
  } catch (error) {
    updateStatus.value = "available";
    updateError.value = `更新失败：${describeUpdateError(error)}`;
    console.error(updateError.value, error);
  } finally {
    if (update) await update.close().catch(() => undefined);
  }
}
async function checkForUpdatesAutomatically() {
  await checkForUpdates();
  const info = updateInfo.value;
  if (updateStatus.value !== "available" || !info) return;
  updateToastVisible.value = storageGet(DISMISSED_UPDATE_VERSION_KEY) !== info.version;
}
function dismissUpdateToast() {
  const info = updateInfo.value;
  if (info) storageSet(DISMISSED_UPDATE_VERSION_KEY, info.version);
  updateToastVisible.value = false;
}
function openUpdateDetails() {
  dismissUpdateToast();
  aboutOpen.value = true;
}
function setWallpaperTransparency(value: number) {
  wallpaperTransparency.value = clampStoredNumber(String(value), 30, 0, 80);
  storageSet("apex-wallpaper-transparency", String(wallpaperTransparency.value));
}
function loadWallpaper(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  wallpaperError.value = "";
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
    wallpaperError.value = "请选择 PNG、JPEG、WebP 或 GIF 图片。";
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    wallpaperError.value = "图片不能超过 2 MB。";
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result !== "string") {
      wallpaperError.value = "无法读取所选图片。";
      return;
    }
    if (storageSet("apex-wallpaper", reader.result)) {
      wallpaper.value = reader.result;
    } else {
      wallpaperError.value = "保存背景图失败：本地存储空间不足或不可用。";
    }
  };
  reader.onerror = () => {
    wallpaperError.value = "读取背景图失败。";
  };
  reader.readAsDataURL(file);
}
function clearWallpaper() {
  storageRemove("apex-wallpaper");
  wallpaper.value = "";
  wallpaperError.value = "";
}
function persistProfiles(): boolean {
  return storageSet("apex-hosts", serializeProfiles(profiles.value));
}
function readTrustMap() { return parseTrustMap(storageGet(TRUST_STORAGE_KEY)); }
function trustedFingerprintFor(host: string, port: number): string | null {
  return getTrusted(readTrustMap(), host, port);
}
function trustFingerprint(host: string, port: number, fingerprint: string): boolean {
  return storageSet(TRUST_STORAGE_KEY, serializeTrustMap(withTrusted(readTrustMap(), host, port, fingerprint)));
}
function revokeFingerprint(host: string, port: number) {
  storageSet(TRUST_STORAGE_KEY, serializeTrustMap(withoutTrusted(readTrustMap(), host, port)));
}
function touchProfile(profile: HostProfile) {
  const target = profiles.value.find((item) => item.id === profile.id);
  if (!target) return;
  target.lastUsedAt = Date.now();
  void persistProfiles();
}
function setAutoReconnect(value: boolean) {
  autoReconnect.value = value;
  storageSet("apex-auto-reconnect", value ? "1" : "0");
  if (!value) for (const [id, timer] of reconnectTimers) { clearTimeout(timer); reconnectTimers.delete(id); }
}
function setScrollback(value: number) {
  scrollbackLines.value = clampStoredNumber(String(value), 5000, 500, 50000);
  storageSet("apex-scrollback", String(scrollbackLines.value));
}
function exportProfiles() {
  const blob = new Blob([serializeProfiles(profiles.value)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "apex-term-hosts.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportSessionLog() {
  const id = activeSessionId.value;
  const buffer = id ? sessionLogs.get(id) : undefined;
  if (!buffer || !buffer.length) {
    void dialogs.alert("当前会话还没有可导出的终端输出。", "导出会话日志");
    return;
  }
  const rawName = activeSession.value?.kind === "local" ? "本机" : (activeSession.value?.profile.name || "会话");
  const name = rawName.replace(/[^\w\u4e00-\u9fa5-]+/g, "-") || "会话";
  const blob = new Blob([buffer.text()], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `apex-term-${name}-${new Date().toISOString().slice(0, 10)}.log`;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function importProfiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const incoming = parseProfiles(await file.text());
    if (!incoming.length) { void dialogs.alert("文件中没有有效的主机资料。", "导入失败"); return; }
    const before = profiles.value.length;
    profiles.value = mergeProfiles(profiles.value, incoming);
    if (!persistProfiles()) { void dialogs.alert("主机资料写入失败，导入未保存。", "导入失败"); return; }
    void dialogs.alert(`已导入 ${profiles.value.length - before} 条新主机资料。`, "导入完成");
  } catch (error) {
    void dialogs.alert(`读取文件失败：${String(error)}`, "导入失败");
  }
}
const sshConfigImporting = ref(false);
async function importSshConfig() {
  if (!runtimeAvailable.value || sshConfigImporting.value) return;
  sshConfigImporting.value = true;
  try {
    const text = await invoke<string>("read_ssh_config");
    const incoming = parseSshConfig(text);
    if (!incoming.length) {
      void dialogs.alert("未在 ~/.ssh/config 中找到可导入的 Host 条目（通配符与 Match 块会跳过）。", "导入完成");
      return;
    }
    const before = profiles.value.length;
    profiles.value = mergeProfiles(profiles.value, incoming);
    if (!persistProfiles()) { void dialogs.alert("主机资料写入失败，导入未保存。", "导入失败"); return; }
    void dialogs.alert(`已从 SSH 配置导入 ${profiles.value.length - before} 条新主机资料；用户名与凭据仍需确认。`, "导入完成");
  } catch (error) {
    void dialogs.alert(`读取 SSH 配置失败：${String(error)}`, "导入失败");
  } finally {
    sshConfigImporting.value = false;
  }
}
function profileEndpoint(host: string, port: number | string) {
  return `${host.trim().toLowerCase()}:${Number(port)}`;
}
function currentProfileFingerprint() {
  return profileFingerprintEndpoint.value === profileEndpoint(profileForm.host, profileForm.port)
    ? profileFormFingerprint.value
    : undefined;
}
function parseSnippets(raw: string | null): CommandSnippet[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is CommandSnippet => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<CommandSnippet>;
      return typeof candidate.id === "string" && typeof candidate.label === "string"
        && typeof candidate.command === "string" && candidate.command.trim().length > 0;
    }).slice(0, 50);
  } catch (error) {
    console.error("读取命令片段失败：", error);
    return [];
  }
}
function persistSnippets() { storageSet(SNIPPETS_STORAGE_KEY, JSON.stringify(snippets.value)); }

function fitVisibleTerminals() {
  for (const id of visibleSessionIds.value) {
    const runtime = terminalRuntimes.get(id);
    const session = sessions.value.find((item) => item.id === id);
    if (runtime && session) scheduleTerminalResize(session, runtime, 60);
  }
}
function newLocalPane(): string | null {
  const previous = activeSessionId.value;
  startLocalSession();
  const id = activeSessionId.value;
  if (previous && previous !== id) activeSessionId.value = previous;
  return id;
}
function setSplitMode(mode: SplitMode) {
  if (mode === "none") { exitSplit(); return; }
  const target = mode === "quad" ? 4 : 2;
  const base = splitActive.value ? [...splitSessionIds.value] : (activeSessionId.value ? [activeSessionId.value] : []);
  const panes = base.filter((id) => sessions.value.some((session) => session.id === id)).slice(0, target);
  for (const session of sessions.value) {
    if (panes.length >= target) break;
    if (!panes.includes(session.id)) panes.push(session.id);
  }
  while (panes.length < target) {
    const id = newLocalPane();
    if (!id || panes.includes(id)) break;
    panes.push(id);
  }
  if (panes.length < 2) return;
  splitMode.value = mode;
  splitSessionIds.value = panes;
  windowMenuOpen.value = false;
  void nextTick(() => fitVisibleTerminals());
}
function exitSplit() {
  splitMode.value = "none";
  splitSessionIds.value = [];
  windowMenuOpen.value = false;
  broadcastEnabled.value = false;
  void nextTick(() => fitVisibleTerminals());
}
function addSplitPane(sessionId: string) {
  if (!sessions.value.some((session) => session.id === sessionId)) return;
  const mode: SplitMode = splitActive.value && splitMode.value !== "none" ? splitMode.value : "vertical";
  const target = mode === "quad" ? 4 : 2;
  const panes = splitActive.value ? [...splitSessionIds.value] : (activeSessionId.value ? [activeSessionId.value] : []);
  if (panes.includes(sessionId)) {
    activeSessionId.value = sessionId;
    windowMenuOpen.value = false;
    return;
  }
  if (panes.length >= target) panes[panes.length - 1] = sessionId;
  else panes.push(sessionId);
  splitMode.value = mode;
  splitSessionIds.value = panes;
  windowMenuOpen.value = false;
  activeSessionId.value = sessionId;
  void nextTick(() => fitVisibleTerminals());
}
function removeSplitPane(sessionId: string) {
  if (!splitActive.value) return;
  const panes = splitSessionIds.value.filter((id) => id !== sessionId);
  if (panes.length < 2) { exitSplit(); return; }
  splitSessionIds.value = panes;
  if (splitMode.value === "quad" && panes.length <= 2) splitMode.value = "vertical";
  if (activeSessionId.value === sessionId) activeSessionId.value = panes[0];
  void nextTick(() => fitVisibleTerminals());
}
function openTerminalContextMenu(event: MouseEvent, sessionId: string) {
  event.preventDefault();
  event.stopPropagation();
  closeMenuPanels();
  activeSessionId.value = sessionId;
  const width = 214;
  const height = 196;
  contextMenu.value = {
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)),
  };
}
function runContextMenuAction(mode: SplitMode) {
  contextMenu.value = null;
  if (mode === "none") exitSplit();
  else setSplitMode(mode);
}
function toggleBroadcast() {
  broadcastEnabled.value = !broadcastEnabled.value;
}
function broadcastInput(sourceId: string, data: string) {
  for (const id of visibleSessionIds.value) {
    if (id === sourceId) continue;
    const runtime = terminalRuntimes.get(id);
    if (!runtime || sessionStates[id] !== "connected") continue;
    runtime.pendingInput += data;
    if (!runtime.inputFlushTimer) runtime.inputFlushTimer = setTimeout(runtime.flushInput, 8);
  }
}
function sendSnippet(snippet: CommandSnippet) {
  const id = activeSessionId.value || visibleSessionIds.value[0];
  if (!id) return;
  const runtime = terminalRuntimes.get(id);
  if (!runtime || sessionStates[id] !== "connected") return;
  runtime.pendingInput += `${snippet.command}\r`;
  runtime.flushInput();
  if (broadcastEnabled.value && splitActive.value) broadcastInput(id, `${snippet.command}\r`);
  windowMenuOpen.value = false;
  runtime.terminal.focus();
}
function addSnippet() {
  const command = snippetCommand.value.trim();
  if (!command || snippets.value.length >= 50) return;
  const label = snippetLabel.value.trim() || (command.length > 26 ? `${command.slice(0, 26)}…` : command);
  snippets.value = [...snippets.value, { id: `snip-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, label, command }];
  persistSnippets();
  snippetLabel.value = "";
  snippetCommand.value = "";
}
function removeSnippet(id: string) {
  snippets.value = snippets.value.filter((snippet) => snippet.id !== id);
  persistSnippets();
}

function closeMenuPanels() {
  windowMenuOpen.value = false;
  splitMenuOpen.value = false;
  settingsOpen.value = false;
  sessionsOpen.value = false;
  contextMenu.value = null;
}

function toggleWindowMenu() {
  if (windowMenuOpen.value) {
    windowMenuOpen.value = false;
    return;
  }
  closeMenuPanels();
  windowMenuOpen.value = true;
}

async function toggleSplitMenu(event: MouseEvent) {
  const item = event.currentTarget as HTMLElement | null;
  splitMenuOpen.value = !splitMenuOpen.value;
  if (!splitMenuOpen.value) return;
  // 展开后菜单变为可滚动面板，直接把分屏入口滚到可视区顶部。
  await nextTick();
  const menu = item?.parentElement;
  if (item && menu) menu.scrollTop = Math.max(0, item.offsetTop - 8);
}

function handleMenuAction(payload: string) {
  windowMenuOpen.value = false;
  aboutOpen.value = false;
  if (payload === "open-settings") {
    settingsOpen.value = !settingsOpen.value;
    sessionsOpen.value = false;
  } else if (payload === "manage-sessions") {
    sessionsOpen.value = !sessionsOpen.value;
    settingsOpen.value = false;
  } else if (payload === "open-local-terminal") {
    closeMenuPanels();
    startLocalSession();
  } else if (payload === "add-session") {
    closeMenuPanels();
    openNewProfile();
  } else if (payload === "open-about") {
    settingsOpen.value = false;
    sessionsOpen.value = false;
    aboutOpen.value = true;
  } else if (payload === "open-sftp") {
    void openSftp();
  } else if (payload === "toggle-split") {
    closeMenuPanels();
    setSplitMode(splitActive.value ? "none" : "vertical");
  } else if (payload === "export-log") {
    closeMenuPanels();
    exportSessionLog();
  }
}

function openSessionsList() {
  windowMenuOpen.value = false;
  settingsOpen.value = false;
  sessionsOpen.value = true;
}

function clearSensitiveInputs() {
  profileForm.password = "";
  profileForm.privateKey = "";
  profileForm.passphrase = "";
}
function closeConnectionModal() {
  isModalOpen.value = false;
  // 关闭弹窗后不要把密码/私钥留在内存里的响应式表单中。
  clearSensitiveInputs();
  formError.value = "";
  testError.value = "";
  testFingerprintToTrust.value = "";
}
function openNewProfile() {
  sessionsOpen.value = false;
  editingProfileId.value = null;
  Object.assign(profileForm, { name: "", host: "", port: 22, username: "", authMethod: "password", password: "", privateKey: "", passphrase: "", group: "", favorite: false });
  formError.value = "";
  testError.value = "";
  testStatus.value = "";
  testFingerprintToTrust.value = "";
  profileFormFingerprint.value = undefined;
  profileFingerprintEndpoint.value = null;
  isModalOpen.value = true;
}
function openProfile(profile: HostProfile) {
  sessionsOpen.value = false;
  editingProfileId.value = profile.id;
  Object.assign(profileForm, {
    name: profile.name, host: profile.host, port: profile.port, username: profile.username,
    authMethod: profile.authMethod || "password", password: "", privateKey: "", passphrase: "",
    group: profile.group || "", favorite: profile.favorite === true,
  });
  formError.value = "";
  testError.value = "";
  testStatus.value = "";
  testFingerprintToTrust.value = "";
  profileFormFingerprint.value = trustedFingerprintFor(profile.host, profile.port) || profile.fingerprint;
  profileFingerprintEndpoint.value = profileEndpoint(profile.host, profile.port);
  isModalOpen.value = true;
}
function requestDeleteProfile(profile: HostProfile) {
  profileToDelete.value = profile;
  profileDeleteError.value = "";
}
async function confirmDeleteProfile() {
  const profile = profileToDelete.value;
  if (!profile || profileDeleteLoading.value) return;
  profileDeleteLoading.value = true;
  profileDeleteError.value = "";
  if (runtimeAvailable.value) {
    try {
      await invoke("credential_delete", { profileId: profile.id });
      await invoke("credential_delete", { profileId: credentialKeyFor(profile.id, "privateKey") });
      await invoke("credential_delete", { profileId: credentialKeyFor(profile.id, "passphrase") });
    } catch (error) {
      profileDeleteError.value = `无法删除保存的 SSH 凭据：${String(error)}`;
      profileDeleteLoading.value = false;
      return;
    }
  }
  credentialCache.delete(profile.id);
  const remaining = profiles.value.filter((item) => item.id !== profile.id);
  profiles.value = remaining;
  delete connectionStates[profile.id];
  if (!persistProfiles()) {
    // 内存与磁盘保持一致，避免"删了但重启又出现"的静默失败。
    profiles.value.push(profile);
    profileDeleteError.value = "删除失败：主机资料无法写入本地存储，请检查存储空间后重试。";
    profileDeleteLoading.value = false;
    return;
  }
  // 同一 host:port 没有其他主机资料时，一并撤销该端点的指纹信任。
  const endpoint = trustEndpointKey(profile.host, profile.port);
  if (!profiles.value.some((item) => trustEndpointKey(item.host, item.port) === endpoint)) {
    revokeFingerprint(profile.host, profile.port);
  }
  profileToDelete.value = null;
  profileDeleteLoading.value = false;
}
async function connectSavedProfile(profile: HostProfile) {
  sessionsOpen.value = false;
  if (!runtimeAvailable.value) {
    openProfile(profile);
    formError.value = "SSH 连接需要在 Tauri 桌面应用中运行。";
    return;
  }
  try {
    const credential = await loadCredential(profile);
    if (!credential) {
      openProfile(profile);
      formError.value = "此会话尚未保存凭据。输入凭据并保存后，下次即可直接连接。";
      return;
    }
    await connectProfile(profile, credential);
  } catch (error) {
    void dialogs.alert(`读取保存的 SSH 凭据失败：${String(error)}`, "凭据读取失败");
  }
}

async function testConnection(trustFingerprint = currentProfileFingerprint()) {
  testError.value = "";
  testStatus.value = "";
  formError.value = "";
  if (!runtimeAvailable.value) {
    testError.value = "测试连接需要在 Tauri 桌面应用中运行。";
    return;
  }
  if (!profileForm.host.trim() || !profileForm.username.trim()) {
    testError.value = "请先填写主机地址和用户名。";
    return;
  }
  if (!Number.isInteger(Number(profileForm.port)) || Number(profileForm.port) < 1 || Number(profileForm.port) > 65535) {
    testError.value = "端口范围应为 1–65535。";
    return;
  }
  let credential = currentAuthInput();
  if (credential.authMethod === "password" && !credential.password && editingProfileId.value) {
    const profileId = editingProfileId.value;
    const cached = credentialCache.get(profileId);
    if (cached?.authMethod === "password") {
      credential = { ...cached };
    } else {
      try {
        const saved = await readCredential(profileId);
        if (saved) credential = { authMethod: "password", password: saved, privateKey: "", passphrase: "" };
      } catch (error) {
        testError.value = `读取已保存密码失败：${String(error)}`;
        return;
      }
    }
  }
  if (credential.authMethod === "privateKey" && !credential.privateKey.trim() && editingProfileId.value) {
    const saved = await loadCredential({ ...profileForm, id: editingProfileId.value, fingerprint: undefined } as HostProfile);
    if (saved?.authMethod === "privateKey") credential = { ...saved };
  }
  if (credential.authMethod === "password" && !credential.password) {
    testError.value = "请先输入 SSH 密码。";
    return;
  }
  if (credential.authMethod === "privateKey" && !credential.privateKey.trim()) {
    testError.value = "请先粘贴私钥内容。";
    return;
  }
  testLoading.value = true;
  try {
    await invoke<void>("ssh_test_connection", {
      host: profileForm.host.trim(),
      port: Number(profileForm.port),
      username: profileForm.username.trim(),
      password: credential.password,
      trustedFingerprint: trustFingerprint || null,
      authMethod: credential.authMethod,
      privateKey: credential.privateKey || null,
      passphrase: credential.passphrase || null,
    });
    profileFormFingerprint.value = trustFingerprint;
    profileFingerprintEndpoint.value = profileEndpoint(profileForm.host, profileForm.port);
    testFingerprintToTrust.value = "";
    testStatus.value = "连接成功，主机和认证信息有效。";
  } catch (error) {
    const message = String(error);
    const unknownFingerprint = message.match(HOST_KEY_CONFIRM_PATTERN)?.[1];
    const changedFingerprint = message.match(HOST_KEY_CHANGED_PATTERN)?.[1];
    if (unknownFingerprint && !trustFingerprint) {
      testFingerprintToTrust.value = unknownFingerprint;
      testError.value = "";
    } else if (changedFingerprint) {
      testError.value = `主机指纹与已信任值不一致，已拒绝连接：${changedFingerprint}`;
    } else {
      testError.value = message.replace(/^Error:\s*/, "");
    }
  } finally {
    testLoading.value = false;
  }
}
async function startLocalSessionFromMenu() {
  sessionsOpen.value = false;
  startLocalSession();
}

function destroyTerminal(sessionId: string) {
  sessionLogs.delete(sessionId);
  const runtime = terminalRuntimes.get(sessionId);
  if (!runtime) {
    terminalElements.delete(sessionId);
    return;
  }
  if (runtime.resizeTimer) clearTimeout(runtime.resizeTimer);
  runtime.flushInput();
  terminalElements.get(sessionId)?.removeEventListener("keydown", runtime.clipboardKeyHandler, true);
  runtime.outputUnlisten?.();
  runtime.connectionEndedUnlisten?.();
  runtime.resizeObserver.disconnect();
  terminalRuntimes.delete(sessionId);
  terminalElements.delete(sessionId);
  try {
    runtime.terminal.dispose();
  } catch (error) {
    console.error(`释放会话 ${sessionId} 的终端资源失败：`, error);
  }
}

// 同一主机可能开多个页签，主机级状态要由所有相关会话共同决定，
// 避免关闭其中一个页签后状态错误地停在 connected / connecting。
function syncConnectionState(profileId: string) {
  const related = sessions.value.filter((item) => item.profile.id === profileId);
  if (related.some((item) => sessionStates[item.id] === "connected")) connectionStates[profileId] = "connected";
  else if (related.some((item) => sessionStates[item.id] === "connecting")) connectionStates[profileId] = "connecting";
  else connectionStates[profileId] = "disconnected";
}
function markSessionDisconnected(sessionId: string, reason?: string) {
  const session = sessions.value.find((item) => item.id === sessionId);
  // 连接过程中也可能收到结束事件（例如旧会话线程刚退出）。
  // 只忽略已断开状态，否则会话会永久卡在 "connecting"。
  if (!session || sessionStates[sessionId] === "disconnected") return;
  sessionStates[sessionId] = "disconnected";
  syncConnectionState(session.profile.id);
  if (reason) console.warn(`会话 ${session.profile.name || session.profile.host} 已断开：${reason}`);
  disconnectReasons[sessionId] = reason || "连接已断开";
  const shortcut = isMacOS ? "Command+R" : "Ctrl+R";
  terminalRuntimes.get(sessionId)?.terminal.writeln(
    `\r\n${reason ? `\x1b[90m断开原因：${reason}\x1b[0m\r\n` : ""}\x1b[31m连接已断开。按 ${shortcut} 重新连接。\x1b[0m\r\n`,
  );
  scheduleAutoReconnect(sessionId);
}
function clearReconnectTimer(sessionId: string) {
  const timer = reconnectTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  reconnectTimers.delete(sessionId);
}
function scheduleAutoReconnect(sessionId: string) {
  clearReconnectTimer(sessionId);
  const session = sessions.value.find((item) => item.id === sessionId);
  if (!session || session.kind !== "ssh" || !autoReconnect.value || !runtimeAvailable.value) return;
  const attempt = (reconnectAttempts.get(sessionId) || 0) + 1;
  if (attempt > 3) return;
  reconnectAttempts.set(sessionId, attempt);
  const delay = Math.min(8000, 1000 * 2 ** (attempt - 1));
  disconnectReasons[sessionId] = `${reasonOf(sessionId)}（${delay / 1000}s 后第 ${attempt} 次自动重连）`;
  reconnectTimers.set(sessionId, setTimeout(() => {
    reconnectTimers.delete(sessionId);
    if (activeSessionId.value === sessionId && sessionStates[sessionId] === "disconnected") void reconnectActiveSession();
  }, delay));
}
function reasonOf(sessionId: string) {
  return (disconnectReasons[sessionId] || "连接已断开").split("（")[0];
}
function retryActiveSession() {
  const id = activeSessionId.value;
  if (!id) return;
  clearReconnectTimer(id);
  reconnectAttempts.delete(id);
  disconnectReasons[id] = "";
  void reconnectActiveSession();
}

function startLocalSession() {
  if (!runtimeAvailable.value) return;
  const profile: HostProfile = {
    id: "local-terminal",
    name: "本地终端",
    host: "本机",
    port: 0,
    username: "Shell",
  };
  const id = `local-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  connectionStates[profile.id] = "connecting";
  sessionStates[id] = "connecting";
  sessions.value.push({ id, kind: "local", profile });
  activeSessionId.value = id;
}

async function establishSshSession(sessionId: string, profile: HostProfile, credential: AuthInput, cols: number, rows: number) {
  const connect = (trustedFingerprint: string | null) => invoke("ssh_connect", {
    sessionId,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    password: credential.password,
    trustedFingerprint,
    authMethod: credential.authMethod,
    privateKey: credential.privateKey || null,
    passphrase: credential.passphrase || null,
    cols,
    rows,
  });

  try {
    await connect(trustedFingerprintFor(profile.host, profile.port) || profile.fingerprint || null);
  } catch (error) {
    // Tauri 的 invoke 错误可能带有前缀/后缀，统一用正则提取，
    // 指纹采用 OpenSSH base64 格式（含 + / 字符），不能只用 [a-f0-9] 匹配。
    const message = String(error);
    const unknown = message.match(HOST_KEY_CONFIRM_PATTERN)?.[1];
    const changed = message.match(HOST_KEY_CHANGED_PATTERN)?.[1];
    if (unknown) {
      await new Promise<void>((resolve, reject) => {
        hostTrustRequest.value = { sessionId, profile, ...credential, fingerprint: unknown };
        resolveHostTrust = resolve;
        rejectHostTrust = reject;
      });
    } else if (changed) {
      await new Promise<void>((resolve, reject) => {
        hostTrustRequest.value = {
          sessionId,
          profile,
          ...credential,
          fingerprint: changed,
          knownFingerprint: trustedFingerprintFor(profile.host, profile.port) || profile.fingerprint,
        };
        resolveHostTrust = resolve;
        rejectHostTrust = reject;
      });
    } else {
      throw error;
    }
  }
  connectionStates[profile.id] = "connected";
}

async function trustHostFingerprint() {
  const request = hostTrustRequest.value;
  if (!request) return;
  const runtime = terminalRuntimes.get(request.sessionId);
  try {
    await invoke("ssh_connect", {
      sessionId: request.sessionId,
      host: request.profile.host,
      port: request.profile.port,
      username: request.profile.username,
      password: request.password,
      trustedFingerprint: request.fingerprint,
      authMethod: request.authMethod,
      privateKey: request.privateKey || null,
      passphrase: request.passphrase || null,
      cols: runtime?.terminal.cols || 80,
      rows: runtime?.terminal.rows || 24,
    });
    // 指纹按 host:port 存入独立信任表，不再写回可编辑的主机资料。
    if (!trustFingerprint(request.profile.host, request.profile.port, request.fingerprint)) {
      console.warn("主机指纹已信任，但写入信任表失败，下次启动可能需要重新确认。");
    }
    hostTrustRequest.value = null;
    resolveHostTrust?.();
  } catch (error) {
    hostTrustRequest.value = null;
    rejectHostTrust?.(new Error(String(error)));
  } finally {
    resolveHostTrust = undefined;
    rejectHostTrust = undefined;
  }
}

function cancelHostTrust() {
  hostTrustRequest.value = null;
  rejectHostTrust?.(new Error("已取消连接，服务器指纹尚未受信任。"));
  resolveHostTrust = undefined;
  rejectHostTrust = undefined;
}

function getTerminalPalette(value: ThemeName) {
  const palettes = {
    graphite: {
      background: "#151719", foreground: "#e1e4e8", cursor: "#c2c8d0", selectionBackground: "#3a4048",
      black: "#151719", red: "#d07b7b", green: "#93b58f", yellow: "#c9b37e", blue: "#829bb8", magenta: "#ae91b8", cyan: "#83aaa9", white: "#c8cdd3",
      brightBlack: "#747b84", brightRed: "#e39a9a", brightGreen: "#a9c9a5", brightYellow: "#ddc992", brightBlue: "#9bb5d2", brightMagenta: "#c2a6cc", brightCyan: "#9ac1c0", brightWhite: "#f0f2f4",
    },
    paper: {
      background: "#f5f4ef", foreground: "#343833", cursor: "#4c795e", selectionBackground: "#cad8ca",
      black: "#343833", red: "#b04c45", green: "#4c795e", yellow: "#a88138", blue: "#4f708a", magenta: "#916587", cyan: "#4d8583", white: "#d5d4cd",
      brightBlack: "#77796f", brightRed: "#c35e55", brightGreen: "#659270", brightYellow: "#ba984f", brightBlue: "#6689a5", brightMagenta: "#a67ba0", brightCyan: "#65a09d", brightWhite: "#fffefa",
    },
    homebrew: {
      background: "#000000", foreground: "#00ff00", cursor: "#00ff00", selectionBackground: "#1b3b1b",
      black: "#000000", red: "#990000", green: "#00a600", yellow: "#999900", blue: "#0000b2", magenta: "#b200b2", cyan: "#00a6b2", white: "#bfbfbf",
      brightBlack: "#666666", brightRed: "#e50000", brightGreen: "#00d900", brightYellow: "#e5e500", brightBlue: "#0000ff", brightMagenta: "#e500e5", brightCyan: "#00e5e5", brightWhite: "#e5e5e5",
    },
    midnight: {
      background: "#111827", foreground: "#dbeafe", cursor: "#93c5fd", selectionBackground: "#334155",
      black: "#111827", red: "#f87171", green: "#86efac", yellow: "#fde68a", blue: "#93c5fd", magenta: "#d8b4fe", cyan: "#67e8f9", white: "#dbeafe",
      brightBlack: "#64748b", brightRed: "#fca5a5", brightGreen: "#bbf7d0", brightYellow: "#fef3c7", brightBlue: "#bfdbfe", brightMagenta: "#e9d5ff", brightCyan: "#a5f3fc", brightWhite: "#f8fafc",
    },
    dracula: {
      background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", selectionBackground: "#44475a",
      black: "#21222c", red: "#ff5555", green: "#50fa7b", yellow: "#f1fa8c", blue: "#bd93f9", magenta: "#ff79c6", cyan: "#8be9fd", white: "#f8f8f2",
      brightBlack: "#6272a4", brightRed: "#ff6e6e", brightGreen: "#69ff94", brightYellow: "#ffffa5", brightBlue: "#d6acff", brightMagenta: "#ff92df", brightCyan: "#a4ffff", brightWhite: "#ffffff",
    },
    nord: {
      background: "#2e3440", foreground: "#d8dee9", cursor: "#88c0d0", selectionBackground: "#434c5e",
      black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b", blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
      brightBlack: "#4c566a", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b", brightBlue: "#81a1c1", brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4",
    },
    solarized: {
      background: "#002b36", foreground: "#839496", cursor: "#93a1a1", selectionBackground: "#073642",
      black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
      brightBlack: "#002b36", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83", brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3",
    },
    monokai: {
      background: "#272822", foreground: "#f8f8f2", cursor: "#f8f8f0", selectionBackground: "#49483e",
      black: "#272822", red: "#f92672", green: "#a6e22e", yellow: "#f4bf75", blue: "#66d9ef", magenta: "#ae81ff", cyan: "#a1efe4", white: "#f8f8f2",
      brightBlack: "#75715e", brightRed: "#f92672", brightGreen: "#a6e22e", brightYellow: "#f4bf75", brightBlue: "#66d9ef", brightMagenta: "#ae81ff", brightCyan: "#a1efe4", brightWhite: "#f9f8f5",
    },
    "macos-glass": {
      background: "#151b26", foreground: "#e5edf8", cursor: "#d7e5ff", selectionBackground: "#536985",
      black: "#151b26", red: "#ff7f8e", green: "#83d6a5", yellow: "#f3ce83", blue: "#8ab8ff", magenta: "#d4a9f5", cyan: "#82d8e2", white: "#dce6f2",
      brightBlack: "#7c8ca2", brightRed: "#ff9daa", brightGreen: "#a6e9bd", brightYellow: "#ffe2a1", brightBlue: "#a9cbff", brightMagenta: "#e1c0fb", brightCyan: "#a2e8ef", brightWhite: "#f5f8ff",
    },
  } satisfies Record<ThemeName, Terminal["options"]["theme"]>;
  const palette = palettes[value];
  if (wallpaper.value) {
    return { ...palette, background: `${palette.background}00` };
  }
  return palette;
}

function getTerminalBackgroundColor(value: ThemeName) {
  return getTerminalPalette(value).background?.slice(0, 7) || "#151719";
}

function setTerminalElement(sessionId: string, element: unknown) {
  if (!(element instanceof HTMLElement)) return;
  terminalElements.set(sessionId, element);
  const session = sessions.value.find((item) => item.id === sessionId);
  if (session && !terminalRuntimes.has(sessionId)) createTerminal(session, element);
}

async function enableGpuRenderer(sessionId: string, terminal: Terminal) {
  let webglAddon: WebglAddon | undefined;
  try {
    const { WebglAddon: WebGLAddon } = await import("@xterm/addon-webgl");
    if (terminalRuntimes.get(sessionId)?.terminal !== terminal) return;
    webglAddon = new WebGLAddon();
    webglAddon.onContextLoss(() => {
      console.warn("终端 WebGL 上下文丢失，已切换到 CPU 渲染");
      webglAddon?.dispose();
    });
    terminal.loadAddon(webglAddon);
  } catch (error) {
    webglAddon?.dispose();
    if (terminalRuntimes.get(sessionId)?.terminal === terminal) {
      console.warn("终端 GPU 渲染不可用，已切换到 CPU 渲染：", error);
    }
  }
}

function createTerminal(session: TerminalSession, element: HTMLElement) {
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: `"${fontFamily.value}", Menlo, "SFMono-Regular", Consolas, monospace`,
    fontSize: fontSize.value,
    lineHeight: 1.38,
    scrollback: scrollbackLines.value,
    theme: getTerminalPalette(theme.value),
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(element);
  if (visibleSessionIds.value.includes(session.id)) fitAddon.fit();
  const copySelectionToClipboard = (text: string) => {
    const copyText = isTauri() ? writeText(text) : navigator.clipboard.writeText(text);
    void copyText.catch((error: unknown) => console.error("复制终端选区失败：", error));
  };
  terminal.onSelectionChange(() => {
    const selection = terminal.getSelection();
    if (selection) copySelectionToClipboard(selection);
  });
  const clipboardKeyHandler = (event: KeyboardEvent) => {
    if (event.type !== "keydown" || (!event.ctrlKey && !event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "c" && terminal.hasSelection()) {
      event.preventDefault();
      event.stopPropagation();
      copySelectionToClipboard(terminal.getSelection());
      terminal.clearSelection();
    } else if (key === "v") {
      event.preventDefault();
      event.stopPropagation();
      const pasteText = isTauri() ? readText() : navigator.clipboard.readText();
      void pasteText
        .then((text) => terminal.paste(text))
        .catch((error: unknown) => console.error("读取剪贴板内容失败：", error));
    }
  };
  element.addEventListener("keydown", clipboardKeyHandler, true);

  let runtime: TerminalRuntime;
  runtime = {
    terminal,
    fitAddon,
    clipboardKeyHandler,
    resizeObserver: new ResizeObserver(() => scheduleTerminalResize(session, runtime, 180)),
    pendingInput: "",
    writeQueue: Promise.resolve(),
    flushInput: () => undefined,
  };
  terminalRuntimes.set(session.id, runtime);

  runtime.flushInput = () => {
    if (runtime.inputFlushTimer) {
      clearTimeout(runtime.inputFlushTimer);
      runtime.inputFlushTimer = undefined;
    }
    const data = runtime.pendingInput;
    runtime.pendingInput = "";
    if (!data || !terminalRuntimes.has(session.id) || sessionStates[session.id] !== "connected") return;
    const command = session.kind === "local" ? "local_write" : "ssh_write";
    runtime.writeQueue = runtime.writeQueue
      .then(() => invoke<void>(command, { sessionId: session.id, data }))
      .catch((error: unknown) => {
        if (terminalRuntimes.get(session.id) === runtime) {
          terminal.writeln(`\r\n\x1b[31m${String(error)}\x1b[0m`);
        }
      });
  };
  terminal.onData((data) => {
    if (!visibleSessionIds.value.includes(session.id) || sessionStates[session.id] !== "connected") return;
    runtime.pendingInput += data;
    if (!runtime.inputFlushTimer) runtime.inputFlushTimer = setTimeout(runtime.flushInput, 8);
    // 广播开启时，把同一份输入同步到其它可见 pane，仍走各自的 flush 队列。
    if (broadcastEnabled.value && splitActive.value) broadcastInput(session.id, data);
  });
  sessionLogs.set(session.id, new SessionLogBuffer());
  const outputListener = listen<string>(`${session.kind}-output-${session.id}`, (event) => {
    sessionLogs.get(session.id)?.append(event.payload);
    terminal.write(event.payload);
  });
  const endedListener = listen<string>(`${session.kind}-session-ended-${session.id}`, (event) => {
    markSessionDisconnected(session.id, event.payload);
  });
  void Promise.all([outputListener, endedListener]).then(([unlistenOutput, unlistenEnded]) => {
    if (!terminalRuntimes.has(session.id)) {
      unlistenOutput();
      unlistenEnded?.();
      return;
    }
    runtime.outputUnlisten = unlistenOutput;
    runtime.connectionEndedUnlisten = unlistenEnded;
    const credential = pendingCredentials.get(session.id) || { authMethod: "password" as AuthMethod, password: "", privateKey: "", passphrase: "" };
    pendingCredentials.delete(session.id);
    runtime.lastPtySize = { cols: terminal.cols || 80, rows: terminal.rows || 24 };
    const start = session.kind === "local"
      ? invoke("local_start", { sessionId: session.id, cols: terminal.cols || 80, rows: terminal.rows || 24 })
      : establishSshSession(session.id, session.profile, credential, terminal.cols || 80, terminal.rows || 24);
    void start.then(() => {
      // 会话可能在连接尚未完成时就被关闭，此时终端已 dispose。
      if (terminalRuntimes.get(session.id) !== runtime) return;
      if (sessionStates[session.id] === "connecting") {
        sessionStates[session.id] = "connected";
        connectionStates[session.profile.id] = "connected";
        scheduleTerminalResize(session, runtime, 180);
      }
    }).catch((error: unknown) => {
      if (terminalRuntimes.get(session.id) !== runtime) return;
      sessionStates[session.id] = "disconnected";
      syncConnectionState(session.profile.id);
      terminal.writeln(`\r\n\x1b[31m${session.kind === "local" ? "本地终端启动失败" : "SSH 连接失败"}：${String(error)}\x1b[0m\r\n`);
    });
  }).catch((error: unknown) => {
    if (terminalRuntimes.get(session.id) !== runtime) return;
    sessionStates[session.id] = "disconnected";
    syncConnectionState(session.profile.id);
    terminal.writeln(`\r\n\x1b[31m无法监听终端输出：${String(error)}\x1b[0m\r\n`);
  });
  runtime.resizeObserver.observe(element);
  void enableGpuRenderer(session.id, terminal);
}

function scheduleTerminalResize(session: TerminalSession, runtime: TerminalRuntime, delay = 0) {
  // 分屏时所有可见 pane 都要跟随容器尺寸变化，不再只认 activeSessionId。
  if (!visibleSessionIds.value.includes(session.id)) return;
  runtime.fitAddon.fit();
  if (runtime.resizeTimer) clearTimeout(runtime.resizeTimer);
  runtime.resizeTimer = setTimeout(() => {
    runtime.resizeTimer = undefined;
    if (!terminalRuntimes.has(session.id) || !visibleSessionIds.value.includes(session.id) || sessionStates[session.id] !== "connected") return;
    const size = { cols: runtime.terminal.cols, rows: runtime.terminal.rows };
    if (runtime.lastPtySize?.cols === size.cols && runtime.lastPtySize.rows === size.rows) return;
    runtime.lastPtySize = size;
    const command = session.kind === "local" ? "local_resize" : "ssh_resize";
    void invoke(command, { sessionId: session.id, ...size }).catch((error: unknown) => {
      if (runtime.lastPtySize?.cols === size.cols && runtime.lastPtySize.rows === size.rows) runtime.lastPtySize = undefined;
      if (terminalRuntimes.has(session.id) && sessionStates[session.id] === "connected") {
        runtime.terminal.writeln(`\r\n\x1b[31m终端尺寸调整失败：${String(error)}\x1b[0m\r\n`);
      }
    });
  }, delay);
}

async function connectProfile(profile: HostProfile, credential: AuthInput) {
  if (!runtimeAvailable.value) {
    formError.value = "SSH 连接需要在 Tauri 桌面应用中运行。";
    return;
  }
  touchProfile(profile);
  const sessionId = `ssh-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  pendingCredentials.set(sessionId, credential);
  sshCredentials.set(sessionId, credential);
  sessionStates[sessionId] = "connecting";
  connectionStates[profile.id] = "connecting";
  sessions.value.push({ id: sessionId, kind: "ssh", profile });
  activeSessionId.value = sessionId;
  closeConnectionModal();
}
async function reconnectActiveSession() {
  const session = activeSession.value;
  if (!session || !runtimeAvailable.value || sessionStates[session.id] === "connecting") return;

  let credential: AuthInput = { authMethod: "password", password: "", privateKey: "", passphrase: "" };
  if (session.kind === "ssh") {
    try {
      credential = sshCredentials.get(session.id)
        || await loadCredential(session.profile)
        || { authMethod: "password" as AuthMethod, password: "", privateKey: "", passphrase: "" };
    } catch (error) {
      const runtime = terminalRuntimes.get(session.id);
      runtime?.terminal.writeln(`\r\n\x1b[31m读取已保存的 SSH 凭据失败：${String(error)}\x1b[0m\r\n`);
      return;
    }
    const hasCredential = credential.authMethod === "privateKey" ? !!credential.privateKey.trim() : !!credential.password;
    if (!hasCredential) {
      openProfile(session.profile);
      formError.value = "此会话没有已保存的凭据，请输入后重新连接。";
      return;
    }
  }

  const sessionId = session.id;
  const runtime = terminalRuntimes.get(sessionId);
  // 重连过程中会话可能被关闭；后续每个 await 之后都要确认它仍然存在，
  // 否则会对已 dispose 的 xterm 实例操作，或把已删除的会话重新标记为已连接。
  const sessionAlive = () => sessions.value.some((item) => item.id === sessionId)
    && terminalRuntimes.get(sessionId) === runtime;
  const reconnectPending = () => sessionAlive() && sessionStates[sessionId] === "connecting";
  const abortReconnect = () => {
    // 放弃重连时把会话从 connecting 落到 disconnected，避免状态卡住。
    if (sessions.value.some((item) => item.id === sessionId) && sessionStates[sessionId] === "connecting") {
      sessionStates[sessionId] = "disconnected";
    }
    syncConnectionState(session.profile.id);
  };
  runtime?.flushInput();
  sessionStates[sessionId] = "connecting";
  connectionStates[session.profile.id] = "connecting";
  await runtime?.writeQueue;
  if (!reconnectPending()) { abortReconnect(); return; }

  const stopCommand = session.kind === "local" ? "local_stop" : "ssh_disconnect";
  await invoke(stopCommand, { sessionId }).catch((error: unknown) => {
    console.error(`重新连接前关闭旧会话失败：${String(error)}`);
  });
  if (!reconnectPending()) { abortReconnect(); return; }
  if (sftpSessionId.value === sessionId) closeSftpPanel();

  const cols = runtime?.terminal.cols || 80;
  const rows = runtime?.terminal.rows || 24;
  // 重连保留 scrollback，不清空现场，只写一行分隔提示。
  if (runtime) runtime.terminal.writeln("\r\n\x1b[90m正在重新连接…\x1b[0m");
  try {
    if (session.kind === "local") {
      await invoke("local_start", { sessionId, cols, rows });
    } else {
      sshCredentials.set(sessionId, credential);
      await establishSshSession(sessionId, session.profile, credential, cols, rows);
    }
    if (!reconnectPending()) {
      await invoke(stopCommand, { sessionId }).catch(() => undefined);
      abortReconnect();
      return;
    }
    sessionStates[sessionId] = "connected";
    connectionStates[session.profile.id] = "connected";
    reconnectAttempts.delete(sessionId);
    disconnectReasons[sessionId] = "";
    if (runtime) {
      runtime.lastPtySize = { cols, rows };
      scheduleTerminalResize(session, runtime, 180);
      runtime.terminal.focus();
    }
  } catch (error) {
    if (sessionAlive()) {
      sessionStates[sessionId] = "disconnected";
      syncConnectionState(session.profile.id);
      runtime?.terminal.writeln(`\r\n\x1b[31m重新连接失败：${String(error)}\x1b[0m\r\n`);
      scheduleAutoReconnect(sessionId);
    }
  }
}
function formatSftpError(error: unknown): string {
  const message = String(error).replace(/^SFTP 任务失败：/, "");
  // 服务器未开启 SFTP 子系统（如群晖 NAS 默认只开 SSH）时给出明确、友好的提示。
  if (/SFTP 子系统|subsystem|Unable to request SFTP|未开启 SFTP/i.test(message)) {
    return "该服务器未提供 SFTP 文件服务（可能未开启 SFTP 子系统）。SSH 终端不受影响，可继续正常使用。";
  }
  return message;
}

function sftpSession(): { sessionId: string; session: TerminalSession } | null {
  const sessionId = sftpSessionId.value;
  const session = sessions.value.find((item) => item.id === sessionId);
  if (!sessionId || !session || session.kind !== "ssh" || sessionStates[sessionId] !== "connected") return null;
  return { sessionId, session };
}
function requireSftpSession() {
  const target = sftpSession();
  if (!target) {
    sftpError.value = "SSH 会话已断开，请重新连接后再使用 SFTP。";
    return null;
  }
  return target.sessionId;
}
function closeSftpPanel() {
  sftpOpen.value = false;
  sftpSessionId.value = null;
  sftpEntries.value = [];
  sftpSelected.value = [];
  sftpError.value = "";
  sftpTransfer.value = "";
  sftpLoading.value = false;
}
function toggleSftpSelection(path: string) {
  sftpSelected.value = sftpSelected.value.includes(path)
    ? sftpSelected.value.filter((item) => item !== path)
    : [...sftpSelected.value, path];
}
function toggleSelectAllSftp() {
  sftpSelected.value = sftpSelected.value.length === sftpEntries.value.length
    ? []
    : sftpEntries.value.map((entry) => entry.path);
}
async function deleteSelectedSftp() {
  const selected = sftpEntries.value.filter((entry) => sftpSelected.value.includes(entry.path));
  if (!selected.length) return;
  if (!await dialogs.confirm(`确定删除选中的 ${selected.length} 项吗？`, { title: "批量删除远程文件", danger: true, confirmLabel: "删除" })) return;
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  sftpLoading.value = true;
  sftpError.value = "";
  try {
    for (const [index, entry] of selected.entries()) {
      sftpTransfer.value = `删除中 ${index + 1}/${selected.length}：${entry.name}`;
      await invoke("sftp_delete", { sessionId, path: entry.path });
      if (sftpSessionId.value !== sessionId) return;
    }
    sftpSelected.value = [];
    await refreshSftp();
  } catch (error) {
    sftpError.value = formatSftpError(error);
  } finally {
    sftpLoading.value = false;
    sftpTransfer.value = "";
  }
}
async function refreshSftp(path = sftpPath.value) {
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  sftpLoading.value = true;
  sftpError.value = "";
  try {
    const result = await invoke<{ path: string; entries: SftpEntry[] }>("sftp_list", {
      sessionId,
      path,
    });
    // 请求返回时用户可能已经切换到别的会话，丢弃过期结果。
    if (sftpSessionId.value !== sessionId) return;
    sftpPath.value = result.path;
    sftpEntries.value = result.entries;
    // 目录已变，旧的选择集不再对应当前列表。
    sftpSelected.value = [];
  } catch (error) {
    if (sftpSessionId.value === sessionId) sftpError.value = formatSftpError(error);
  } finally {
    sftpLoading.value = false;
  }
}
async function openSftp() {
  settingsOpen.value = false;
  sessionsOpen.value = false;
  windowMenuOpen.value = false;
  const session = activeSession.value;
  if (!session || session.kind !== "ssh" || activeState.value !== "connected") {
    void dialogs.alert("请先连接 SSH 主机，再使用 SFTP。", "无法打开 SFTP");
    return;
  }
  // 绑定打开面板时的会话，之后的每个文件操作都只发往这台主机。
  sftpSessionId.value = session.id;
  sftpPath.value = ".";
  sftpEntries.value = [];
  sftpError.value = "";
  sftpCancelled.value = false;
  sftpOpen.value = true;
  await refreshSftp(sftpPath.value);
}
function remoteChildPath(name: string) {
  return `${sftpPath.value.replace(/\/+$/, "")}/${name}` || `/${name}`;
}
function parentSftpPath() {
  const path = sftpPath.value.replace(/\/+$/, "");
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : "/";
}
function formatBytes(size: number | null) {
  if (size === null) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
async function uploadSftpFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = "";
  for (const file of files) await uploadOneFile(file);
}
async function handleSftpDrop(event: DragEvent) {
  sftpDragOver.value = false;
  const files = Array.from(event.dataTransfer?.files || []);
  for (const file of files) await uploadOneFile(file);
}
async function uploadOneFile(file: File) {
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  const existing = sftpEntries.value.find((entry) => entry.name === file.name);
  const overwrite = existing
    ? await dialogs.confirm(`远程目录中已存在“${file.name}”，是否覆盖？`, { title: "覆盖文件", danger: true, confirmLabel: "覆盖" })
    : false;
  if (existing && !overwrite) return;
  sftpLoading.value = true;
  sftpCancelled.value = false;
  sftpError.value = "";
  sftpRate.value = "";
  const path = remoteChildPath(file.name);
  const startedAt = Date.now();
  try {
    let offset = 0;
    let create = true;
    while (offset < file.size || create) {
      if (sftpCancelled.value) throw new Error("传输已取消");
      const end = Math.min(offset + SFTP_CHUNK_SIZE, file.size);
      const bytes = Array.from(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
      await invoke("sftp_upload_chunk", { sessionId, path, offset, data: bytes, overwrite, create });
      offset = end;
      create = false;
      const seconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
      sftpRate.value = `${formatBytes(Math.round(offset / seconds))}/s`;
      sftpTransfer.value = `上传中 ${Math.floor((offset / Math.max(file.size, 1)) * 100)}%`;
    }
    await refreshSftp();
  } catch (error) {
    sftpError.value = sftpCancelled.value ? "传输已取消。" : formatSftpError(error);
  } finally {
    sftpLoading.value = false;
    sftpTransfer.value = "";
    sftpRate.value = "";
  }
}
function formatModified(timestamp: number | null) {
  if (!timestamp) return "—";
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}
function toggleSftpSort(key: "name" | "size" | "modified") {
  if (sftpSort.value === key) sftpSortAsc.value = !sftpSortAsc.value;
  else { sftpSort.value = key; sftpSortAsc.value = true; }
}
const sortedSftpEntries = computed(() => {
  const direction = sftpSortAsc.value ? 1 : -1;
  return [...sftpEntries.value].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let diff = 0;
    if (sftpSort.value === "name") diff = a.name.localeCompare(b.name);
    else if (sftpSort.value === "size") diff = (a.size || 0) - (b.size || 0);
    else diff = (a.modified || 0) - (b.modified || 0);
    return diff * direction;
  });
});
async function downloadSftpFile(entry: SftpEntry) {
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  sftpError.value = "";
  sftpLoading.value = true;
  sftpCancelled.value = false;
  try {
    const chunks: BlobPart[] = [];
    let offset = 0;
    while (true) {
      if (sftpCancelled.value) throw new Error("传输已取消");
      const bytes = await invoke<number[]>("sftp_download_chunk", {
        sessionId,
        path: entry.path,
        offset,
      });
      if (bytes.length === 0) break;
      const buffer = new ArrayBuffer(bytes.length);
      new Uint8Array(buffer).set(bytes);
      chunks.push(buffer);
      offset += bytes.length;
      if (bytes.length < SFTP_CHUNK_SIZE) break;
      sftpTransfer.value = `下载中 ${formatBytes(offset)}`;
    }
    const url = URL.createObjectURL(new Blob(chunks));
    const link = document.createElement("a");
    link.href = url;
    link.download = entry.name;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    // WebView 需要在点击后异步取走 Blob，立即 revoke 会让下载静默失败。
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
      link.remove();
    }, 1000);
  } catch (error) {
    sftpError.value = formatSftpError(error);
  } finally {
    sftpLoading.value = false;
    sftpTransfer.value = "";
  }
}
async function createSftpDirectory() {
  const name = await dialogs.prompt("输入新目录名称", { title: "新建目录", placeholder: "目录名称", confirmLabel: "创建" });
  if (!name?.trim()) return;
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  try {
    await invoke("sftp_mkdir", {
      sessionId,
      path: remoteChildPath(name.trim()),
    });
    await refreshSftp();
  } catch (error) {
    sftpError.value = formatSftpError(error);
  }
}
async function deleteSftpEntry(entry: SftpEntry) {
  if (!await dialogs.confirm(`确定删除“${entry.name}”吗？`, { title: "删除远程文件", danger: true, confirmLabel: "删除" })) return;
  const sessionId = requireSftpSession();
  if (!sessionId) return;
  try {
    await invoke("sftp_delete", {
      sessionId,
      path: entry.path,
    });
    await refreshSftp();
  } catch (error) {
    sftpError.value = formatSftpError(error);
  }
}
async function saveAndConnect() {
  formError.value = "";
  if (!runtimeAvailable.value) {
    formError.value = "SSH 连接需要在 Tauri 桌面应用中运行。";
    return;
  }
  if (!profileForm.name.trim() || !profileForm.host.trim() || !profileForm.username.trim()) {
    formError.value = "请填写连接名称、主机地址和用户名。";
    return;
  }
  if (!Number.isInteger(Number(profileForm.port)) || Number(profileForm.port) < 1 || Number(profileForm.port) > 65535) {
    formError.value = "端口范围应为 1–65535。";
    return;
  }
  let credential = currentAuthInput();
  if (credential.authMethod === "password" && !credential.password && editingProfileId.value) {
    try {
      credential.password = await readCredential(editingProfileId.value);
    } catch (error) {
      formError.value = `读取已保存的 SSH 密码失败：${String(error)}`;
      return;
    }
  }
  if (credential.authMethod === "privateKey" && !credential.privateKey.trim() && editingProfileId.value) {
    const saved = await loadCredential({ id: editingProfileId.value, authMethod: "privateKey" } as HostProfile);
    if (saved) credential = { ...saved };
  }
  if (credential.authMethod === "password" && !credential.password) {
    formError.value = "请输入 SSH 密码。首次保存后，之后可从会话管理直接连接。";
    return;
  }
  if (credential.authMethod === "privateKey" && !credential.privateKey.trim()) {
    formError.value = "请粘贴私钥内容。首次保存后，之后可从会话管理直接连接。";
    return;
  }
  const profile: HostProfile = {
    id: editingProfileId.value || `host-${Date.now()}`,
    name: profileForm.name.trim(), host: profileForm.host.trim(), port: Number(profileForm.port), username: profileForm.username.trim(),
    authMethod: credential.authMethod,
    group: profileForm.group.trim(),
    favorite: profileForm.favorite,
    lastUsedAt: Date.now(),
  };
  try {
    await storeCredential(profile, credential);
  } catch (error) {
    formError.value = `无法将凭据保存到系统凭据管理器：${String(error instanceof Error ? error.message : String(error))}`;
    return;
  }
  if (editingProfileId.value) profiles.value = profiles.value.map((item) => item.id === profile.id ? profile : item);
  else profiles.value.unshift(profile);
  if (!persistProfiles()) {
    formError.value = "主机资料无法写入本地存储（空间不足或存储不可用），已取消连接，请检查后重试。";
    return;
  }
  clearSensitiveInputs();
  await connectProfile(profile, credential);
}
async function closeSession(sessionId = activeSessionId.value) {
  if (!sessionId) return;
  const session = sessions.value.find((item) => item.id === sessionId);
  if (!session) return;
  const index = sessions.value.findIndex((item) => item.id === sessionId);
  sessions.value = sessions.value.filter((item) => item.id !== sessionId);
  // 关闭会话时把它从分屏里摘掉；不足两个 pane 就退回单栏，避免留下空格子。
  if (splitSessionIds.value.includes(sessionId)) {
    const panes = splitSessionIds.value.filter((id) => id !== sessionId);
    if (panes.length < 2) {
      splitMode.value = "none";
      splitSessionIds.value = [];
      broadcastEnabled.value = false;
    } else {
      splitSessionIds.value = panes;
      if (splitMode.value === "quad" && panes.length <= 2) splitMode.value = "vertical";
    }
  }
  if (activeSessionId.value === sessionId) {
    activeSessionId.value = sessions.value[Math.max(0, index - 1)]?.id || sessions.value[0]?.id || null;
  }

  const runtime = terminalRuntimes.get(sessionId);
  runtime?.flushInput();
  const pendingWrites = runtime?.writeQueue;
  sessionStates[sessionId] = "disconnected";
  syncConnectionState(session.profile.id);
  clearReconnectTimer(sessionId);
  reconnectAttempts.delete(sessionId);
  delete disconnectReasons[sessionId];
  if (hostTrustRequest.value?.sessionId === sessionId) cancelHostTrust();
  pendingCredentials.delete(sessionId);
  sshCredentials.delete(sessionId);
  delete sessionStates[sessionId];
  if (sftpSessionId.value === sessionId) closeSftpPanel();
  destroyTerminal(sessionId);
  const command = session.kind === "local" ? "local_stop" : "ssh_disconnect";
  await pendingWrites;
  await invoke(command, { sessionId }).catch((error: unknown) => {
    console.error(`关闭会话失败：${String(error)}`);
  });
}

watch([appearanceMode, systemIsDark], () => { void syncNativeBackground(); });
watch(scrollbackLines, (value) => {
  for (const runtime of terminalRuntimes.values()) runtime.terminal.options.scrollback = value;
});
watch([theme, fontFamily, fontSize, wallpaper, wallpaperTransparency], async ([nextTheme, nextFont, nextSize], [, previousFont, previousSize]) => {
  const fontChanged = nextFont !== previousFont || nextSize !== previousSize;
  for (const runtime of terminalRuntimes.values()) {
    runtime.terminal.options.fontFamily = `"${nextFont}", Menlo, "SFMono-Regular", Consolas, monospace`;
    runtime.terminal.options.fontSize = nextSize;
    runtime.terminal.options.theme = getTerminalPalette(nextTheme);
  }
  await nextTick();
  if (fontChanged) {
    for (const runtime of terminalRuntimes.values()) {
      const lastRow = runtime.terminal.rows - 1;
      if (lastRow >= 0) runtime.terminal.refresh(0, lastRow);
    }
  }
  void nextTick(() => fitVisibleTerminals());
});
watch([splitMode, splitSessionIds], () => { void nextTick(() => fitVisibleTerminals()); });
watch(activeSessionId, async (sessionId) => {
  // SFTP 面板属于打开时的那个会话，切走后不再保留。
  if (sftpOpen.value && sftpSessionId.value !== sessionId) closeSftpPanel();
  if (!sessionId) return;
  await nextTick();
  const runtime = terminalRuntimes.get(sessionId);
  const session = sessions.value.find((item) => item.id === sessionId);
  if (!runtime || !session) return;
  scheduleTerminalResize(session, runtime, 120);
  runtime.terminal.focus();
});
onMounted(() => {
  window.addEventListener("keydown", handleApplicationShortcut, true);
  systemColorScheme.addEventListener("change", updateSystemColorScheme);
  void syncNativeBackground();
  void listen<string>("native-menu-action", ({ payload }) => handleMenuAction(payload)).then((unlisten) => {
    unlistenNativeMenu = unlisten;
  }).catch((error: unknown) => {
    console.error("无法监听系统菜单操作：", error);
  });
});
onMounted(loadProfiles);
onMounted(() => {
  if (runtimeAvailable.value) startLocalSession();
});
onMounted(() => {
  if (runtimeAvailable.value) void checkForUpdatesAutomatically();
});
onUnmounted(() => {
  window.removeEventListener("keydown", handleApplicationShortcut, true);
  systemColorScheme.removeEventListener("change", updateSystemColorScheme);
  unlistenNativeMenu?.();
  for (const sessionId of terminalRuntimes.keys()) destroyTerminal(sessionId);
});
</script>

<template>
  <main
    class="app-shell"
    :class="`appearance-${resolvedAppearance}`"
    @click="closeMenuPanels"
  >
    <div class="native-menu-panels">
        <div v-if="settingsOpen" class="modal-backdrop menu-backdrop" @click.self="closeMenuPanels">
          <section class="settings-popover menu-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" @click.stop>
            <div id="settings-title" class="settings-title">设置</div>
            <div class="settings-tabs">
              <button type="button" :class="{ active: settingsTab === 'appearance' }" @click="settingsTab = 'appearance'">外观</button>
              <button type="button" :class="{ active: settingsTab === 'terminal' }" @click="settingsTab = 'terminal'">终端</button>
              <button type="button" :class="{ active: settingsTab === 'session' }" @click="settingsTab = 'session'">会话</button>
            </div>
            <template v-if="settingsTab === 'appearance'">
            <label class="settings-select">应用外观
              <select :value="appearanceMode" @change="setAppearanceMode(($event.target as HTMLSelectElement).value as AppearanceMode)">
                <option v-for="item in appearanceOptions" :key="item.id" :value="item.id">{{ item.label }}</option>
              </select>
            </label>
            <label class="settings-select">终端主题
              <select :value="theme" @change="setTheme(($event.target as HTMLSelectElement).value as ThemeName)">
                <option v-for="item in availableThemes" :key="item.id" :value="item.id">{{ item.label }}</option>
              </select>
            </label>
            <label class="settings-select">字体
              <select :value="fontFamily" @change="setFont(($event.target as HTMLSelectElement).value)">
                <option>MesloLGS NF</option><option>Menlo</option><option>SFMono-Regular</option><option>Cascadia Code</option><option>Consolas</option><option>JetBrains Mono</option><option>Courier New</option>
              </select>
            </label>
            <label class="settings-select">字号
              <select :value="fontSize" @change="setFontSize(Number(($event.target as HTMLSelectElement).value))">
                <option :value="12">12 px</option><option :value="13">13 px</option><option :value="14">14 px</option><option :value="15">15 px</option><option :value="16">16 px</option><option :value="18">18 px</option>
              </select>
            </label>
            <div class="wallpaper-setting">
              <span>背景图</span>
              <div class="wallpaper-actions">
                <button type="button" @click="wallpaperInput?.click()">{{ wallpaper ? "更换图片" : "选择图片" }}</button>
                <button v-if="wallpaper" type="button" @click="clearWallpaper">移除</button>
              </div>
              <input ref="wallpaperInput" class="hidden-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" @change="loadWallpaper" />
              <label v-if="wallpaper" class="wallpaper-opacity">
                <span>壁纸可见度 <strong>{{ wallpaperTransparency }}%</strong></span>
                <input :value="wallpaperTransparency" type="range" min="0" max="80" step="5" @input="setWallpaperTransparency(Number(($event.target as HTMLInputElement).value))" />
              </label>
              <span v-if="wallpaperError" class="wallpaper-error" role="alert">{{ wallpaperError }}</span>
              <span class="wallpaper-hint">支持 PNG、JPEG、WebP、GIF，最大 2 MB</span>
            </div>
            </template>
            <div v-else-if="settingsTab === 'terminal'" class="settings-section">
              <label class="settings-select">回滚行数
                <select :value="scrollbackLines" @change="setScrollback(Number(($event.target as HTMLSelectElement).value))">
                  <option :value="1000">1000 行</option><option :value="5000">5000 行</option><option :value="10000">10000 行</option><option :value="30000">30000 行</option>
                </select>
              </label>
              <label class="settings-check"><input type="checkbox" :checked="autoReconnect" @change="setAutoReconnect(($event.target as HTMLInputElement).checked)" /> 断线自动重连（最多 3 次，指数退避）</label>
              <p class="settings-hint">重连不会清空终端回滚内容。关闭自动重连后仍可用 ⌘/Ctrl+R 手动重连。</p>
            </div>
            <div v-else class="settings-section">
              <p class="settings-hint">主机资料保存在本机；密码与私钥存入系统凭据管理器，不随导出文件一起导出。</p>
              <div class="settings-actions">
                <button class="secondary-button" type="button" @click="exportProfiles">导出资料</button>
                <button class="secondary-button" type="button" @click="importInput?.click()">导入资料</button>
                <button class="secondary-button" type="button" :disabled="!runtimeAvailable || sshConfigImporting" @click="importSshConfig">{{ sshConfigImporting ? "读取中…" : "导入 SSH 配置" }}</button>
                <input ref="importInput" class="hidden-file-input" type="file" accept="application/json,.json" @change="importProfiles" />
              </div>
            </div>
          </section>
        </div>
        <div v-if="sessionsOpen" class="modal-backdrop menu-backdrop" @click.self="closeMenuPanels">
          <section class="sessions-popover menu-dialog" role="dialog" aria-modal="true" aria-labelledby="sessions-title" @click.stop>
            <div id="sessions-title" class="sessions-popover-heading"><span>会话列表</span><button type="button" @click="openNewProfile"><Plus :size="14" /> 添加主机</button></div>
            <button class="local-session-button" type="button" title="新建本机终端" aria-label="新建本机终端，在新标签页打开这台设备的 Shell" @click="startLocalSessionFromMenu">
              <span class="local-session-icon"><TerminalSquare :size="19" /></span>
              <span class="local-session-copy">
                <strong>本机终端</strong>
                <small>在新标签页打开这台设备的 Shell</small>
              </span>
              <span class="local-session-cta">新建 <ArrowRight :size="14" /></span>
            </button>
            <div class="sessions-divider"></div>
            <label class="search-box session-search">
              <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.8" cy="8.8" r="5.5" /><path d="m13 13 4 4" /></svg>
              <input v-model="search" aria-label="搜索已保存的 SSH 会话" placeholder="搜索已保存的主机" />
            </label>
            <div class="saved-session-list">
              <div v-if="filteredProfiles.length === 0" class="sessions-empty">{{ profiles.length ? "没有匹配的会话" : "还没有保存的 SSH 会话" }}</div>
              <div v-for="profile in filteredProfiles" :key="profile.id" class="saved-session-row">
                <button class="saved-session" type="button" @click="connectSavedProfile(profile)">
                  <Server :size="15" /><span class="saved-session-copy"><strong>{{ profile.name }}</strong><small>{{ profile.username }}@{{ profile.host }}:{{ profile.port }}</small></span><span class="status-dot" :class="connectionStates[profile.id] || 'disconnected'"></span>
                </button>
                <button class="saved-session-edit" type="button" :title="`编辑 ${profile.name}`" @click="openProfile(profile)"><Settings2 :size="14" /></button>
                <button class="saved-session-delete" type="button" :title="`删除 ${profile.name}`" :aria-label="`删除 ${profile.name}`" @click.stop="requestDeleteProfile(profile)"><Trash2 :size="14" /></button>
              </div>
            </div>
            <div class="sessions-footnote">连接资料保存在本机 · 密码存入系统凭据管理器</div>
          </section>
        </div>
    </div>

    <div class="app-body">
      <section class="main-panel">
        <div v-if="showSessionStrip" class="session-strip" :class="{ 'app-titlebar': showWindowMenu, 'no-sessions': sessions.length === 0 }">
          <div class="session-tabs">
            <div v-for="session in sessions" :key="session.id" class="session-tab" :class="{ 'session-tab-active': activeSessionId === session.id }" @click="activeSessionId = session.id">
              <span class="tab-live-dot" :class="sessionStates[session.id] || 'disconnected'"></span>
              <TerminalSquare :size="15" />
              <span class="tab-title">{{ session.kind === "local" ? "本机" : (session.profile.name?.trim() || session.profile.host) }}</span>
              <button type="button" :title="session.kind === 'local' ? '关闭本机终端' : '关闭会话'" :aria-label="session.kind === 'local' ? '关闭本机终端' : `关闭 ${session.profile.name}`" @click.stop="closeSession(session.id)"><X :size="14" /></button>
            </div>
          </div>
          <div class="session-strip-actions">
            <button class="new-tab-button" type="button" title="打开会话列表" aria-label="打开会话列表" @click.stop="openSessionsList"><Plus :size="15" /></button>
            <div v-if="showWindowMenu" class="window-menu-wrap">
              <button class="window-menu-button" type="button" aria-label="打开应用菜单" :aria-expanded="windowMenuOpen" @click.stop="toggleWindowMenu">
                <ChevronDown :size="14" />
              </button>
              <div v-if="windowMenuOpen" class="window-menu-dropdown" :class="{ 'split-picker-dropdown': splitMenuOpen }" @click.stop>
                <button type="button" @click="handleMenuAction('open-settings')"><Settings2 :size="14" />外观</button>
                <button type="button" @click="handleMenuAction('manage-sessions')"><Server :size="14" />会话列表</button>
                <button type="button" @click="handleMenuAction('open-local-terminal')"><TerminalSquare :size="14" />本机终端</button>
                <button type="button" @click="handleMenuAction('add-session')"><Plus :size="14" />添加 SSH 主机</button>
                <button type="button" @click="handleMenuAction('open-sftp')"><Folder :size="14" />SFTP 文件</button>
                <button type="button" class="menu-expand-item" :class="{ 'menu-expanded': splitMenuOpen }" :aria-expanded="splitMenuOpen" @click="toggleSplitMenu"><Columns2 :size="14" />分屏与命令片段<ChevronDown :size="12" class="menu-expand-arrow" /></button>
                <template v-if="splitMenuOpen">
                  <div class="window-menu-divider"></div>
                  <div class="split-picker-heading">分屏布局</div>
                  <div class="split-mode-grid">
                    <button type="button" :class="{ active: splitMode === 'vertical' }" @click="setSplitMode('vertical')"><Columns2 :size="14" />左右</button>
                    <button type="button" :class="{ active: splitMode === 'horizontal' }" @click="setSplitMode('horizontal')"><Rows2 :size="14" />上下</button>
                    <button type="button" :class="{ active: splitMode === 'quad' }" @click="setSplitMode('quad')"><LayoutGrid :size="14" />四宫格</button>
                    <button type="button" :class="{ active: splitMode === 'none' }" @click="exitSplit"><X :size="14" />单栏</button>
                  </div>
                  <div class="window-menu-divider"></div>
                  <button class="split-toggle-row" type="button" :class="{ 'broadcast-on': broadcastEnabled }" @click="toggleBroadcast"><Radio :size="14" />广播输入 <span>{{ broadcastEnabled ? "开" : "关" }}</span></button>
                  <div v-if="splitCandidates.length" class="split-candidates">
                    <div class="split-picker-heading">加入分屏的会话</div>
                    <button v-for="candidate in splitCandidates" :key="candidate.id" type="button" @click="addSplitPane(candidate.id)"><TerminalSquare :size="13" /><span>{{ candidate.kind === "local" ? "本机" : (candidate.profile.name?.trim() || candidate.profile.host) }}</span></button>
                  </div>
                  <div class="window-menu-divider"></div>
                  <div class="split-picker-heading">命令片段 <span class="split-picker-count">{{ snippets.length }}</span></div>
                  <div v-if="snippets.length" class="snippet-list">
                    <div v-for="snippet in snippets" :key="snippet.id" class="snippet-row">
                      <button class="snippet-run" type="button" :title="snippet.command" @click="sendSnippet(snippet)"><span>{{ snippet.label }}</span><small>{{ snippet.command }}</small></button>
                      <button class="snippet-delete" type="button" :aria-label="`删除 ${snippet.label}`" @click="removeSnippet(snippet.id)"><X :size="12" /></button>
                    </div>
                  </div>
                  <p v-else class="split-picker-hint">保存常用命令，点击即发送到当前终端。</p>
                  <div class="snippet-form">
                    <input v-model="snippetLabel" type="text" placeholder="名称（可选）" aria-label="片段名称" />
                    <input v-model="snippetCommand" type="text" placeholder="命令，如 ls -la" aria-label="片段命令" @keydown.enter="addSnippet" />
                    <button class="secondary-button" type="button" @click="addSnippet"><Plus :size="12" />添加</button>
                  </div>
                  <p class="split-picker-hint">快捷键：⌘/Ctrl+D 左右，⌘/Ctrl+Shift+H 上下，⌘/Ctrl+Shift+D 四宫格，⌘/Ctrl+Shift+B 广播。终端内右键也可切换分屏。</p>
                </template>
                <div class="window-menu-divider"></div>
                <button type="button" @click="handleMenuAction('export-log')"><Download :size="14" />导出会话日志</button>
                <button type="button" @click="handleMenuAction('open-about')"><TerminalSquare :size="14" />关于 Apex Term</button>
                <div class="window-menu-divider"></div>
                <button type="button" @click="exitApplication"><X :size="14" />退出 ApexTerm</button>
              </div>
            </div>
          </div>
        </div>
        <div v-if="activeState === 'disconnected' && disconnectReasons[activeSessionId || '']" class="connection-notice" role="status">
          <span class="status-dot disconnected"></span>
          <span class="connection-notice-text">{{ disconnectReasons[activeSessionId || ''] }}</span>
          <button class="secondary-button" type="button" @click="retryActiveSession">重新连接</button>
          <button class="icon-button" type="button" aria-label="忽略提示" @click="disconnectReasons[activeSessionId || ''] = ''"><X :size="14" /></button>
        </div>
        <div class="terminal-grid" :class="[`split-${splitMode}`, { 'split-active': splitActive, 'no-sessions': sessions.length === 0 }]">
          <div
            v-for="session in sessions"
            v-show="visibleSessionIds.includes(session.id)"
            :key="session.id"
            class="terminal-stage"
            @contextmenu="openTerminalContextMenu($event, session.id)"
            :class="[`terminal-${theme}`, { 'has-wallpaper': wallpaper, 'pane-focused': splitActive && activeSessionId === session.id }]"
            :style="{
              order: splitActive ? splitSessionIds.indexOf(session.id) : 0,
              '--terminal-background': getTerminalBackgroundColor(theme),
              '--wallpaper-image': wallpaper ? `url('${wallpaper}')` : 'none',
              '--wallpaper-overlay-opacity': String((100 - wallpaperTransparency) / 100),
            }"
          >
            <div v-if="splitActive" class="pane-header" @click="activeSessionId = session.id">
              <span class="tab-live-dot" :class="sessionStates[session.id] || 'disconnected'"></span>
              <span class="pane-title">{{ session.kind === "local" ? "本机" : (session.profile.name?.trim() || session.profile.host) }}</span>
              <span v-if="broadcastEnabled" class="pane-broadcast"><Radio :size="11" />广播</span>
              <button class="pane-close" type="button" title="移出分屏" aria-label="移出分屏" @click.stop="removeSplitPane(session.id)"><X :size="12" /></button>
            </div>
            <div :ref="(element) => setTerminalElement(session.id, element)" class="terminal-mount"></div>
          </div>
        </div>
        <div v-if="sessions.length === 0" class="welcome-stage">
          <div class="welcome-content">
            <AppLogo :size="96" class="welcome-logo" />
            <div class="welcome-kicker"><span></span> SECURE SHELL, SIMPLIFIED</div>
            <h2>从本机出发，<br /><em>连接下一台主机。</em></h2>
            <p v-if="runtimeAvailable">本机 Shell 与远程主机，都在同一个清爽的终端里。</p>
            <p v-else class="runtime-message">请通过 Tauri 桌面应用启动，以使用终端和 SSH。</p>
            <div class="welcome-actions">
              <button class="primary-button" type="button" :disabled="!runtimeAvailable" @click="openNewProfile"><Plus :size="17" /> 新建 SSH 连接</button>
              <button class="secondary-button" type="button" :disabled="!runtimeAvailable" @click="startLocalSession"><TerminalSquare :size="16" /> 本机终端</button>
            </div>
            <div class="welcome-footnote"><span class="footnote-line"></span>{{ runtimeAvailable ? "SSH 密码安全保存" : "当前为浏览器预览" }}<span class="footnote-line"></span></div>
            <div v-if="favoriteHosts.length || recentHosts.length" class="welcome-workbench">
              <div v-if="favoriteHosts.length" class="welcome-host-group">
                <span class="eyebrow">收藏</span>
                <div class="welcome-host-list">
                  <button v-for="host in favoriteHosts" :key="host.id" class="welcome-host" type="button" @click="connectSavedProfile(host)"><Star :size="13" /><span>{{ host.name }}</span></button>
                </div>
              </div>
              <div v-if="recentHosts.length" class="welcome-host-group">
                <span class="eyebrow">最近连接</span>
                <div class="welcome-host-list">
                  <button v-for="host in recentHosts" :key="host.id" class="welcome-host" type="button" @click="connectSavedProfile(host)"><Clock :size="13" /><span>{{ host.name }}</span><small>{{ host.username }}@{{ host.host }}</small></button>
                </div>
              </div>
            </div>
          </div>
          <div class="welcome-corner"><span>01</span> / WORKSPACE</div>
        </div>
      </section>
    </div>

    <div v-if="isModalOpen" class="modal-backdrop" @click.self="closeConnectionModal()">
      <section class="connection-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <header class="modal-header">
          <div class="modal-icon"><Server :size="18" /></div><div><span class="eyebrow">SSH CONNECTION</span><h2 id="modal-title">{{ editingProfileId ? "连接主机" : "新建连接" }}</h2></div>
          <button class="icon-button modal-close" type="button" aria-label="关闭" @click="closeConnectionModal()"><X :size="18" /></button>
        </header>
        <form class="connection-form" @submit.prevent="saveAndConnect">
          <label class="field-label">连接名称<input v-model="profileForm.name" autofocus autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="例如：生产环境" /></label>
          <div class="form-row"><label class="field-label grow-field">主机地址<input v-model="profileForm.host" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="服务器 IP 或域名" /></label><label class="field-label port-field">端口<input v-model.number="profileForm.port" type="number" min="1" max="65535" /></label></div>
          <label class="field-label">用户名<input v-model="profileForm.username" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="root" /></label>
          <div class="field-label">认证方式
            <div class="auth-method-switch">
              <button type="button" :class="['auth-method-option', { active: profileForm.authMethod === 'password' }]" @click="profileForm.authMethod = 'password'">密码</button>
              <button type="button" :class="['auth-method-option', { active: profileForm.authMethod === 'privateKey' }]" @click="profileForm.authMethod = 'privateKey'">私钥</button>
            </div>
          </div>
          <label v-if="profileForm.authMethod === 'password'" class="field-label">密码<input v-model="profileForm.password" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="输入 SSH 密码" /></label>
          <template v-else>
            <label class="field-label">私钥内容<textarea v-model="profileForm.privateKey" class="private-key-input" rows="5" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 开头的完整私钥" /></label>
            <label class="field-label">私钥口令（可选）<input v-model="profileForm.passphrase" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="私钥未加密则留空" /></label>
          </template>
          <p v-if="formError" class="form-error">{{ formError }}</p>
          <p v-if="testError" class="form-error">{{ testError }}</p>
          <p v-if="testStatus" class="test-status">{{ testStatus }}</p>
          <div v-if="testFingerprintToTrust" class="fingerprint-confirm">
            <span>主机指纹：<code>{{ testFingerprintToTrust }}</code></span>
            <button class="secondary-button" type="button" :disabled="testLoading" @click="testConnection(testFingerprintToTrust)">信任指纹并重试</button>
          </div>
          <div class="advanced-options">
            <button class="advanced-toggle" type="button" :aria-expanded="advancedOpen" @click="advancedOpen = !advancedOpen"><ChevronDown :size="14" :class="{ rotated: advancedOpen }" />高级选项</button>
            <div v-if="advancedOpen" class="advanced-fields">
              <label class="field-label">分组<input v-model="profileForm.group" placeholder="例如：生产环境" /></label>
              <label class="settings-check"><input v-model="profileForm.favorite" type="checkbox" /> 加入收藏</label>
            </div>
          </div>
          <div class="credential-note"><Check :size="14" />凭据保存于系统凭据管理器，不写入主机资料。</div>
          <div class="modal-actions"><button class="secondary-button" type="button" :disabled="testLoading" @click="testConnection()">{{ testLoading ? "测试中…" : "测试连接" }}</button><button class="secondary-button" type="button" @click="closeConnectionModal()">取消</button><button class="primary-button modal-submit" type="submit"><TerminalSquare :size="16" /> 保存并连接</button></div>
        </form>
      </section>
    </div>
    <div v-if="hostTrustRequest" class="modal-backdrop" @click.self="cancelHostTrust">
      <section class="about-modal trust-modal" role="dialog" aria-modal="true" aria-labelledby="trust-title">
        <div class="about-mark"><Server :size="22" /></div>
        <h2 id="trust-title">验证服务器指纹</h2>
        <p class="about-description">{{ hostTrustRequest.knownFingerprint ? "该连接保存的指纹与服务器当前提供的指纹不同。不同端口可能对应不同服务器；请通过可信渠道核对当前指纹后再决定是否更新信任。" : "首次连接此主机。请通过可信渠道核对以下指纹；只有确认匹配时才继续连接。" }}</p>
        <div v-if="hostTrustRequest.knownFingerprint" class="known-fingerprint"><span>已保存</span><code>{{ hostTrustRequest.knownFingerprint }}</code></div>
        <span v-if="hostTrustRequest.knownFingerprint" class="fingerprint-arrow">当前服务器指纹</span>
        <code class="host-fingerprint">{{ hostTrustRequest.fingerprint }}</code>
        <div class="modal-actions trust-actions">
          <button class="secondary-button" type="button" @click="cancelHostTrust">取消连接</button>
          <button class="primary-button modal-submit" type="button" @click="trustHostFingerprint">信任并连接</button>
        </div>
      </section>
    </div>
    <div v-if="aboutOpen" class="modal-backdrop" @click.self="aboutOpen = false">
      <section class="about-modal" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <button class="icon-button modal-close" type="button" aria-label="关闭关于窗口" @click="aboutOpen = false"><X :size="18" /></button>
        <AppLogo :size="52" class="about-logo" />
        <h2 id="about-title">apex.term</h2>
        <p class="about-version">版本 {{ APP_VERSION }}</p>
        <p class="about-description">一款简洁的桌面终端与 SSH 会话管理工具。</p>
        <p class="about-author">作者：{{ APP_AUTHOR }}</p>
        <div class="about-update">
          <button class="secondary-button" type="button" :disabled="updateStatus === 'checking' || updateStatus === 'installing'" @click="checkForUpdates">
            <RefreshCw :size="14" :class="{ spin: updateStatus === 'checking' || updateStatus === 'installing' }" />
            {{ updateStatus === "checking" ? "检查中…" : updateStatus === "installing" ? "更新中…" : "检查更新" }}
          </button>
          <p v-if="updateStatus === 'current'" class="update-message" role="status">当前已是最新版本（{{ APP_VERSION }}）。</p>
          <p v-if="updateInfo" class="update-message" role="status">
            发现新版本 {{ updateInfo.version }}<span v-if="updateInfo.date"> · {{ updateInfo.date.slice(0, 10) }}</span>。
          </p>
          <p v-if="updateInfo && updateInfo.notes" class="update-message update-notes" role="status">{{ updateInfo.notes }}</p>
          <p v-if="updateStatus === 'installing'" class="update-message" role="status">
            正在下载并安装更新<span v-if="updateProgress !== null">：{{ updateProgress }}%</span>
          </p>
          <p v-if="updateStatus === 'installed'" class="update-message" role="status">更新已安装，重启应用后生效。</p>
          <p v-if="updateError" class="update-error" role="alert">{{ updateError }}</p>
          <button
            v-if="updateStatus === 'available' && runtimeAvailable"
            class="primary-button"
            type="button"
            @click="installUpdate"
          >
            <Download :size="14" />
            下载并安装
          </button>
          <p v-if="updateStatus === 'available' && !runtimeAvailable" class="update-message">请在 ApexTerm 桌面版中安装更新。</p>
        </div>
        <div class="about-credits">Built with Tauri · Vue · Rust</div>
        <button class="secondary-button about-close" type="button" @click="aboutOpen = false">关闭</button>
      </section>
    </div>
    <div v-if="profileToDelete" class="modal-backdrop delete-profile-backdrop" @click.self="profileToDelete = null">
      <section class="about-modal delete-profile-modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-profile-title">
        <button class="icon-button modal-close" type="button" aria-label="取消删除" :disabled="profileDeleteLoading" @click="profileToDelete = null"><X :size="18" /></button>
        <div class="about-mark"><Trash2 :size="22" /></div>
        <h2 id="delete-profile-title">删除连接</h2>
        <p class="about-description">确定删除“{{ profileToDelete.name }}”吗？已保存的 SSH 密码也会从系统凭据管理器中删除。</p>
        <p v-if="profileDeleteError" class="form-error delete-profile-error">{{ profileDeleteError }}</p>
        <div class="modal-actions delete-profile-actions">
          <button class="secondary-button" type="button" :disabled="profileDeleteLoading" @click="profileToDelete = null">取消</button>
          <button class="danger-button" type="button" :disabled="profileDeleteLoading" @click="confirmDeleteProfile">{{ profileDeleteLoading ? "删除中…" : "删除" }}</button>
        </div>
      </section>
    </div>
    <section v-if="updateToastVisible && updateInfo" class="update-toast" role="status" aria-live="polite" aria-label="发现软件更新">
      <div class="update-toast-icon"><Download :size="17" /></div>
      <div class="update-toast-copy">
        <strong>Apex Term 有新版本</strong>
        <span>{{ updateInfo.version }} 已发布，可自动下载安装。</span>
        <button class="update-toast-action" type="button" @click="openUpdateDetails">查看更新详情</button>
      </div>
      <button class="update-toast-close" type="button" :aria-label="`忽略 ${updateInfo.version} 更新提示`" @click="dismissUpdateToast"><X :size="15" /></button>
    </section>
    <div v-if="sftpOpen" class="modal-backdrop sftp-backdrop" @click.self="closeSftpPanel()">
      <section class="sftp-modal" role="dialog" aria-modal="true" aria-labelledby="sftp-title">
        <header class="sftp-header">
          <div class="modal-icon"><Folder :size="18" /></div>
          <div class="sftp-heading"><span class="eyebrow">SECURE FILE TRANSFER</span><h2 id="sftp-title">SFTP 文件</h2></div>
          <button class="icon-button modal-close" type="button" aria-label="关闭 SFTP" @click="closeSftpPanel()"><X :size="18" /></button>
        </header>
        <div class="sftp-toolbar">
          <button class="sftp-tool-button" type="button" title="上级目录" :disabled="sftpPath === '/'" @click="refreshSftp(parentSftpPath())"><ChevronDown class="sftp-up-icon" :size="15" /></button>
          <form class="sftp-path-form" @submit.prevent="refreshSftp(sftpPath)"><input v-model="sftpPath" aria-label="远程目录路径" /><button type="submit" title="打开目录"><ChevronDown class="sftp-open-icon" :size="14" /></button></form>
          <button class="sftp-tool-button" type="button" title="新建目录" @click="createSftpDirectory"><FolderPlus :size="16" /></button>
          <button class="sftp-tool-button" type="button" title="上传文件" :disabled="sftpLoading" @click="uploadInput?.click()"><Upload :size="16" /></button>
          <button class="sftp-tool-button" type="button" :title="sftpSelected.length === sftpEntries.length && sftpEntries.length ? '取消全选' : '全选'" :disabled="!sftpEntries.length" @click="toggleSelectAllSftp"><Check :size="15" /></button>
          <button v-if="sftpSelected.length" class="sftp-tool-button sftp-tool-danger" type="button" :title="`删除选中的 ${sftpSelected.length} 项`" @click="deleteSelectedSftp"><Trash2 :size="15" /></button>
          <button class="sftp-tool-button" type="button" title="刷新" :disabled="sftpLoading" @click="refreshSftp()"><RefreshCw :size="15" :class="{ spin: sftpLoading }" /></button>
          <button v-if="sftpLoading" class="sftp-tool-button" type="button" title="取消传输" @click="sftpCancelled = true"><X :size="15" /></button>
          <input ref="uploadInput" class="hidden-file-input" type="file" multiple @change="uploadSftpFile" />
        </div>
        <div class="sftp-columns">
          <button class="sftp-sort" type="button" @click="toggleSftpSort('name')">名称<span v-if="sftpSort === 'name'">{{ sftpSortAsc ? " ↑" : " ↓" }}</span></button>
          <button class="sftp-sort" type="button" @click="toggleSftpSort('size')">大小<span v-if="sftpSort === 'size'">{{ sftpSortAsc ? " ↑" : " ↓" }}</span></button>
          <button class="sftp-sort" type="button" @click="toggleSftpSort('modified')">修改时间<span v-if="sftpSort === 'modified'">{{ sftpSortAsc ? " ↑" : " ↓" }}</span></button>
          <span>操作</span>
        </div>
        <div
          class="sftp-list"
          :class="{ 'sftp-drop-active': sftpDragOver }"
          @dragover.prevent="sftpDragOver = true"
          @dragleave.prevent="sftpDragOver = false"
          @drop.prevent="handleSftpDrop"
        >
          <button v-for="entry in sortedSftpEntries" :key="entry.path" class="sftp-entry" :class="{ 'sftp-selected': sftpSelected.includes(entry.path) }" type="button" @click="entry.isDir ? refreshSftp(entry.path) : undefined">
            <span class="sftp-entry-name">
              <input class="sftp-select-box" type="checkbox" :checked="sftpSelected.includes(entry.path)" :aria-label="`选择 ${entry.name}`" @click.stop @change="toggleSftpSelection(entry.path)" />
              <Folder v-if="entry.isDir" :size="16" /><File v-else :size="16" /><span>{{ entry.name }}</span>
            </span>
            <span class="sftp-entry-size">{{ entry.isDir ? "文件夹" : formatBytes(entry.size) }}</span>
            <span class="sftp-entry-modified">{{ entry.isDir ? "—" : formatModified(entry.modified) }}</span>
            <span class="sftp-entry-actions" @click.stop>
              <button v-if="!entry.isDir" type="button" :title="`下载 ${entry.name}`" @click="downloadSftpFile(entry)"><Download :size="15" /></button>
              <button type="button" :title="`删除 ${entry.name}`" @click="deleteSftpEntry(entry)"><Trash2 :size="15" /></button>
            </span>
          </button>
          <div v-if="sftpDragOver" class="sftp-drop-hint">松开即可上传到当前目录</div>
          <div v-if="!sftpLoading && sftpEntries.length === 0 && !sftpError" class="sftp-empty">此目录为空 · 可直接拖入文件上传</div>
          <div v-if="sftpLoading" class="sftp-empty">{{ sftpTransfer || "正在读取远程目录…" }}<span v-if="sftpRate"> · {{ sftpRate }}</span></div>
          <p v-if="sftpError" class="sftp-error">{{ sftpError }}</p>
        </div>
        <footer class="sftp-footer">通过 SSH 加密传输 · 分块传输，支持多选、拖拽、取消与排序<span v-if="sftpSelected.length"> · 已选 {{ sftpSelected.length }} 项</span><span v-if="sftpRate"> · {{ sftpRate }}</span></footer>
      </section>
    </div>
    <div
      v-if="contextMenu"
      class="terminal-context-menu"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      role="menu"
      @click.stop
      @contextmenu.prevent.stop
    >
      <div class="context-menu-heading">分屏布局</div>
      <button type="button" role="menuitem" @click="runContextMenuAction('vertical')"><Columns2 :size="14" />左右分屏<span class="context-shortcut">⌘/Ctrl+D</span></button>
      <button type="button" role="menuitem" @click="runContextMenuAction('horizontal')"><Rows2 :size="14" />上下分屏<span class="context-shortcut">⌘/Ctrl+Shift+H</span></button>
      <button type="button" role="menuitem" @click="runContextMenuAction('quad')"><LayoutGrid :size="14" />四宫格<span class="context-shortcut">⌘/Ctrl+Shift+D</span></button>
      <button v-if="splitActive" type="button" role="menuitem" @click="runContextMenuAction('none')"><X :size="14" />退出分屏<span class="context-shortcut">单栏</span></button>
      <div class="window-menu-divider"></div>
      <button type="button" role="menuitem" :class="{ 'context-active': broadcastEnabled }" :disabled="!splitActive" @click="contextMenu = null; toggleBroadcast()"><Radio :size="14" />广播输入<span class="context-shortcut">⌘/Ctrl+Shift+B</span></button>
    </div>
    <AppDialog :visible="dialogVisible" :state="dialogState" @settle="dialogs.settle" />
  </main>
</template>

<style>
/* ============================================================
   Apex Term · 统一设计系统
   一套变量同时驱动浅色 / 深色外观，去掉历史遗留的重复覆盖规则。
   ============================================================ */
:root {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
* { box-sizing: border-box; }
html, body, #app { width: 100%; height: 100%; overflow: hidden; }
body { margin: 0; min-width: 360px; background: #0d1210; }
button, input, select, textarea { font: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .55; }
:focus-visible { outline: 2px solid var(--accent, #2c7d54); outline-offset: 2px; }
* { scrollbar-width: thin; scrollbar-color: var(--border-strong, #cbd6c9) transparent; }
*::-webkit-scrollbar { width: 9px; height: 9px; }
*::-webkit-scrollbar-thumb { background: var(--border-strong, #cbd6c9); border: 2px solid transparent; background-clip: padding-box; border-radius: 8px; }
*::-webkit-scrollbar-track { background: transparent; }

.app-shell {
  --canvas: #f2f5f0;
  --sidebar: #fafbf8;
  --surface: #ffffff;
  --surface-muted: #edf1ea;
  --text: #202a24;
  --text-soft: #5b6a60;
  --text-faint: #8b9a8e;
  --border: #e0e7dd;
  --border-strong: #cbd6c9;
  --accent: #2c7d54;
  --accent-soft: #e3f1e7;
  --accent-bright: #4fae78;
  --success: #2e9e63;
  --warning: #b5812a;
  --warning-soft: #fbf3df;
  --danger: #bd4f48;
  --danger-soft: #fcece9;
  --danger-border: #eec9c4;
  --overlay: #0c1712a6;
  --shadow-sm: 0 1px 2px #172b1f12, 0 3px 10px #172b1f0a;
  --shadow-md: 0 14px 38px #10201724, 0 3px 10px #10201712;
  --shadow-lg: 0 30px 90px #0b16114d, 0 8px 24px #0b161129;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 18px;
  --mono: ui-monospace, "SF Mono", "IBM Plex Mono", Menlo, Consolas, "Liberation Mono", monospace;
  --welcome-bg: radial-gradient(ellipse at 50% 42%, #ffffff 0%, #f4f7f0 52%, #eaf0e6 100%);
  --logo-bg: #e3f1e7;
  --logo-ink: #1f4a31;
  --logo-accent: #2c7d54;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--text);
  background: var(--canvas);
  color-scheme: light;
}
.app-shell.appearance-dark {
  --canvas: #14181a;
  --sidebar: #1a2022;
  --surface: #21282a;
  --surface-muted: #293134;
  --text: #e8eeea;
  --text-soft: #aab8b0;
  --text-faint: #76867c;
  --border: #303a39;
  --border-strong: #414d4a;
  --accent: #6fd39a;
  --accent-soft: #1c3b2c;
  --accent-bright: #9ae8b7;
  --success: #6fd39a;
  --warning: #e0b866;
  --warning-soft: #332b18;
  --danger: #ff938c;
  --danger-soft: #3a211f;
  --danger-border: #6a3a36;
  --overlay: #050907b8;
  --shadow-sm: 0 1px 2px #0006, 0 3px 10px #0003;
  --shadow-md: 0 16px 42px #0008;
  --shadow-lg: 0 32px 96px #000c, 0 8px 26px #0007;
  --welcome-bg: radial-gradient(ellipse at 50% 42%, #222a2a 0%, #171d1e 55%, #101516 100%);
  --logo-bg: #2c3836;
  --logo-ink: #e8eeea;
  --logo-accent: #6fd39a;
  color-scheme: dark;
}

@keyframes fade-up { from { opacity: 0; transform: translateY(10px) scale(.99); } to { opacity: 1; transform: none; } }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse { 50% { opacity: .4; } }
.spin { animation: spin 1.1s linear infinite; }

/* ---------- 布局与标签栏 ---------- */
.native-menu-panels { position: static; }
.app-body { flex: 1; min-height: 0; display: flex; }
.main-panel { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--canvas); }
.session-strip {
  position: relative;
  z-index: 12;
  flex: 0 0 46px;
  height: 46px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  background: var(--sidebar);
  border-bottom: 1px solid var(--border);
}
.app-titlebar { user-select: none; }
.session-tabs {
  flex: 0 1 auto;
  min-width: 92px;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 3px;
  overflow-x: auto;
  scrollbar-width: none;
}
.session-tabs::-webkit-scrollbar { display: none; }
.session-strip.no-sessions .session-tabs { display: none; }
.session-tab {
  min-width: 92px;
  max-width: 230px;
  height: 34px;
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 7px 0 10px;
  border: 1px solid transparent;
  border-radius: 9px;
  color: var(--text-soft);
  font-size: 11px;
  background: transparent;
  transition: background .16s ease, color .16s ease, border-color .16s ease;
}
.session-tab:hover { color: var(--text); background: var(--surface-muted); }
.session-tab-active, .session-tab-active:hover {
  color: var(--text);
  background: var(--surface);
  border-color: var(--border);
  box-shadow: var(--shadow-sm), inset 0 -2px var(--accent);
}
.tab-title { min-width: 24px; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-tab > button {
  width: 20px; height: 20px; flex: 0 0 20px;
  display: grid; place-items: center;
  padding: 0; border: 0; border-radius: 6px;
  color: var(--text-faint); background: transparent;
}
.session-tab > button:hover { color: var(--text); background: var(--surface-muted); }
.status-dot, .tab-live-dot { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: var(--text-faint); }
.status-dot.connected, .tab-live-dot.connected { background: var(--success); box-shadow: 0 0 0 3px var(--accent-soft), 0 0 8px var(--accent-soft); }
.status-dot.connecting, .tab-live-dot.connecting { background: var(--warning); animation: pulse 1.3s ease-in-out infinite; }
.new-tab-button {
  width: 30px; height: 30px; flex: 0 0 30px;
  display: grid; place-items: center;
  margin: 0 3px; padding: 0;
  border: 1px dashed var(--border-strong); border-radius: 9px;
  color: var(--text-soft); background: transparent;
  transition: color .16s ease, border-color .16s ease, background .16s ease;
}
.new-tab-button:hover { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
.window-menu-wrap { position: relative; flex: 0 0 auto; display: flex; align-items: center; }
.window-menu-button {
  width: 30px; height: 30px;
  display: grid; place-items: center;
  padding: 0; border: 1px solid transparent; border-radius: 9px;
  color: var(--text-soft); background: transparent;
}
.window-menu-button:hover, .window-menu-button[aria-expanded="true"] { color: var(--text); border-color: var(--border); background: var(--surface-muted); }
.window-menu-dropdown {
  position: absolute; z-index: 40; top: 36px; left: 0; right: auto;
  width: 196px; padding: 6px;
  border: 1px solid var(--border); border-radius: var(--radius-md);
  background: var(--sidebar); box-shadow: var(--shadow-md);
  animation: fade-up .14s ease-out both;
}
.window-menu-dropdown button {
  width: 100%; min-height: 34px;
  display: flex; align-items: center; gap: 10px;
  padding: 0 10px; border: 0; border-radius: var(--radius-sm);
  color: var(--text-soft); background: transparent; font-size: 11px; text-align: left;
}
.window-menu-dropdown button:hover { color: var(--text); background: var(--surface-muted); }
.window-menu-divider { height: 1px; margin: 5px 4px; background: var(--border); }
.window-menu-dropdown .menu-expand-arrow { margin-left: auto; color: var(--text-faint); transition: transform .15s ease; }
.window-menu-dropdown .menu-expand-item.menu-expanded { color: var(--accent); background: var(--accent-soft); }
.window-menu-dropdown .menu-expand-item.menu-expanded .menu-expand-arrow { transform: rotate(180deg); }

/* ---------- 终端区域 / 分屏 ---------- */
.terminal-grid { flex: 1; min-height: 0; display: flex; }
/* 无会话时终端区不再占一半高度，避免欢迎页整体被挤到下半屏 */
.terminal-grid.no-sessions { display: none; }
.terminal-grid.split-active { display: grid; gap: 8px; padding: 8px; }
.terminal-grid.split-vertical { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: minmax(0, 1fr); }
.terminal-grid.split-horizontal { grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(2, minmax(0, 1fr)); }
.terminal-grid.split-quad { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: repeat(2, minmax(0, 1fr)); }
.split-active .terminal-stage { margin: 0; min-height: 0; }
.split-active .terminal-stage.pane-focused { border-color: var(--accent); }
.split-active .terminal-mount { inset: 36px 10px 10px; }
.pane-header {
  position: absolute; z-index: 2; top: 0; left: 0; right: 0; height: 30px;
  display: flex; align-items: center; gap: 7px; padding: 0 8px;
  border-bottom: 1px solid var(--border); color: var(--text-soft);
  background: var(--surface-muted); font-size: 10px; cursor: pointer; user-select: none;
}
.pane-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pane-broadcast { display: inline-flex; align-items: center; gap: 3px; padding: 2px 5px; border-radius: 5px; color: var(--accent); background: var(--accent-soft); font-size: 9px; }
.pane-close { display: grid; place-items: center; width: 20px; height: 20px; border: 0; border-radius: 5px; color: var(--text-faint); background: transparent; }
.pane-close:hover { color: var(--text); background: var(--surface); }

.terminal-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  margin: 14px 16px 16px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--terminal-background, var(--canvas));
  box-shadow: var(--shadow-sm);
}
.terminal-stage.terminal-paper { border-color: #dedfd5; }
.terminal-stage.terminal-homebrew { border-color: #1c4729; box-shadow: var(--shadow-sm), 0 0 26px #00c8531a; }
.terminal-stage.terminal-macos-glass:not(.has-wallpaper) {
  border-color: #ffffff1f;
  background: linear-gradient(145deg, #202a39, #141b26);
  box-shadow: var(--shadow-md);
}
.terminal-mount { position: absolute; inset: 16px; }
.terminal-mount .xterm { height: 100%; }
.terminal-mount .xterm-viewport { scrollbar-width: none; }
.terminal-mount .xterm-viewport::-webkit-scrollbar { display: none; width: 0; height: 0; }
.terminal-stage.has-wallpaper { margin: 0; border: 0; border-radius: 0; box-shadow: none; isolation: isolate; }
.terminal-stage.has-wallpaper::before, .terminal-stage.has-wallpaper::after { position: absolute; inset: 0; content: ""; pointer-events: none; }
.terminal-stage.has-wallpaper::before { z-index: -2; background-image: var(--wallpaper-image); background-position: center; background-size: cover; background-repeat: no-repeat; }
.terminal-stage.has-wallpaper::after { z-index: -1; background: var(--terminal-background, var(--canvas)); opacity: var(--wallpaper-overlay-opacity); }
.terminal-stage.has-wallpaper .terminal-mount { z-index: 0; }
.terminal-stage.has-wallpaper .terminal-mount .xterm .xterm-viewport { background-color: transparent !important; }

/* ---------- 欢迎页 ---------- */
.welcome-stage { position: relative; flex: 1; min-height: 0; display: grid; place-items: center; overflow: hidden; background: var(--welcome-bg); }
.welcome-stage::before {
  position: absolute; inset: 0; content: "";
  opacity: .35;
  background-image: radial-gradient(var(--border-strong) .6px, transparent .6px);
  background-size: 18px 18px;
  -webkit-mask-image: radial-gradient(ellipse at center, #000 10%, transparent 72%);
  mask-image: radial-gradient(ellipse at center, #000 10%, transparent 72%);
}
.welcome-content { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; padding: 32px 22px; text-align: center; animation: fade-up .55s cubic-bezier(.2,.8,.2,1) both; }
.welcome-logo { margin-bottom: 22px; }
.welcome-kicker { display: flex; align-items: center; gap: 8px; color: var(--text-faint); font-family: var(--mono); font-size: 9px; font-weight: 600; letter-spacing: 2px; }
.welcome-kicker span { width: 18px; height: 1px; background: var(--accent); }
.welcome-content h2 { margin: 14px 0 10px; color: var(--text); font-size: 34px; font-weight: 650; line-height: 1.24; letter-spacing: -.6px; }
.welcome-content h2 em { color: var(--accent); font-style: normal; }
.welcome-content p { margin: 0 0 22px; color: var(--text-soft); font-size: 12px; }
.welcome-content .runtime-message { max-width: 330px; color: var(--warning); }
.welcome-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.welcome-footnote { display: flex; align-items: center; gap: 10px; margin-top: 22px; color: var(--text-faint); font-size: 10px; }
.footnote-line { width: 34px; height: 1px; background: var(--border-strong); }
.welcome-corner { position: absolute; right: 22px; bottom: 18px; color: var(--text-faint); font-family: var(--mono); font-size: 9px; letter-spacing: 1.5px; }
.welcome-corner span { color: var(--accent); }

/* ---------- 弹窗骨架 ---------- */
.modal-backdrop {
  position: fixed; z-index: 20; inset: 0;
  display: grid; place-items: center; padding: 22px;
  background: var(--overlay);
  -webkit-backdrop-filter: blur(9px) saturate(115%);
  backdrop-filter: blur(9px) saturate(115%);
}
.menu-backdrop { z-index: 24; }
.delete-profile-backdrop { z-index: 28; }
.sftp-backdrop { z-index: 22; }
.connection-modal, .about-modal, .sftp-modal {
  position: relative;
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--sidebar);
  box-shadow: var(--shadow-lg), inset 0 1px #ffffff0f;
  animation: fade-up .2s cubic-bezier(.2,.8,.2,1) both;
}
.connection-modal { width: min(100%, 448px); max-height: calc(100vh - 44px); overflow-y: auto; padding: 24px; }
.about-modal { width: min(100%, 372px); padding: 30px 26px 24px; text-align: center; }
.menu-dialog { position: relative; z-index: 1; max-height: calc(100vh - 44px); overflow-y: auto; }
.sessions-popover, .settings-popover {
  position: relative; top: auto; left: auto; right: auto;
  border: 1px solid var(--border); border-radius: var(--radius-lg);
  color: var(--text); background: var(--sidebar);
  box-shadow: var(--shadow-lg);
}
.modal-header { display: flex; align-items: center; gap: 12px; margin-bottom: 22px; }
.modal-icon { width: 38px; height: 38px; flex: 0 0 38px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: 10px; color: var(--accent); background: var(--accent-soft); }
.eyebrow { color: var(--text-faint); font-family: var(--mono); font-size: 9px; font-weight: 600; letter-spacing: 1.6px; }
.modal-header h2, .sftp-heading h2 { margin: 3px 0 0; color: var(--text); font-size: 17px; font-weight: 650; }
.icon-button { display: grid; place-items: center; padding: 0; border: 0; color: var(--text-faint); background: transparent; }
.modal-close {
  position: absolute; top: 16px; right: 16px;
  width: 30px; height: 30px;
  border: 1px solid var(--border); border-radius: 9px;
  color: var(--text-soft); background: var(--surface);
  transition: color .16s ease, border-color .16s ease, background .16s ease, transform .16s ease;
}
.modal-close:hover { color: var(--text); border-color: var(--accent); background: var(--surface-muted); transform: rotate(90deg); }
.about-modal .modal-close { top: 14px; right: 14px; }

/* ---------- 表单控件 ---------- */
.connection-form { display: flex; flex-direction: column; gap: 14px; }
.field-label { display: flex; flex-direction: column; gap: 7px; color: var(--text-soft); font-size: 11px; font-weight: 500; }
.field-label input, .field-label textarea.private-key-input, .sftp-path-form input, .settings-select select, .search-box input {
  color: var(--text); background: var(--surface);
  border: 1px solid var(--border); outline: none;
  border-radius: var(--radius-sm); font-size: 11px;
  transition: border-color .16s ease, box-shadow .16s ease;
}
.field-label input { width: 100%; height: 38px; padding: 0 11px; }
.field-label textarea.private-key-input { width: 100%; min-height: 96px; padding: 10px 11px; font-family: var(--mono); font-size: 10px; line-height: 1.55; resize: vertical; }
.field-label input:focus, .field-label textarea.private-key-input:focus, .sftp-path-form:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.field-label input::placeholder, .field-label textarea.private-key-input::placeholder, .search-box input::placeholder { color: var(--text-faint); }
.form-row { display: flex; gap: 10px; }
.grow-field { flex: 1; min-width: 0; }
.port-field { width: 96px; flex: 0 0 96px; }
.auth-method-switch { display: flex; gap: 6px; padding: 3px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-muted); }
.auth-method-option { flex: 1; min-height: 30px; border: 0; border-radius: 7px; color: var(--text-soft); background: transparent; font-size: 11px; transition: color .16s ease, background .16s ease; }
.auth-method-option:hover { color: var(--text); }
.auth-method-option.active { color: var(--text); background: var(--surface); box-shadow: var(--shadow-sm); font-weight: 600; }
.form-error, .update-error, .sftp-error, .wallpaper-error { color: var(--danger); font-size: 10px; line-height: 1.6; overflow-wrap: anywhere; }
.form-error { margin: -4px 0 0; }
.test-status { margin: -4px 0 0; color: var(--success); font-size: 10px; }
.credential-note { display: flex; align-items: center; gap: 7px; color: var(--text-faint); font-size: 10px; }
.credential-note svg { color: var(--accent); }
.fingerprint-confirm { display: flex; flex-direction: column; gap: 9px; padding: 11px; border: 1px solid var(--warning); border-radius: var(--radius-sm); color: var(--text); background: var(--warning-soft); font-size: 10px; overflow-wrap: anywhere; }
.fingerprint-confirm code, .host-fingerprint, .known-fingerprint code { font-family: var(--mono); }
.fingerprint-confirm code { color: var(--warning); }
.hidden-file-input { display: none; }

/* ---------- 按钮 ---------- */
.primary-button, .secondary-button, .danger-button {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 38px; padding: 0 15px; border-radius: 10px;
  font-size: 11px; font-weight: 600;
  transition: filter .16s ease, background .16s ease, border-color .16s ease, transform .16s ease;
}
.primary-button { border: 1px solid transparent; color: var(--canvas); background: var(--accent); box-shadow: 0 3px 10px #1c5c3826; }
.primary-button:hover:not(:disabled) { filter: brightness(1.08); transform: translateY(-1px); }
.primary-button:active:not(:disabled) { transform: translateY(0); }
.secondary-button { border: 1px solid var(--border); color: var(--text-soft); background: var(--surface); }
.secondary-button:hover:not(:disabled) { color: var(--text); border-color: var(--accent); background: var(--surface-muted); }
.danger-button { border: 1px solid transparent; color: #fff; background: var(--danger); }
.danger-button:hover:not(:disabled) { filter: brightness(1.08); }
.danger-button:disabled { cursor: wait; }
.modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 6px; padding-top: 16px; border-top: 1px solid var(--border); }
.modal-submit { min-height: 38px; }

/* ---------- 会话列表 ---------- */
.sessions-popover { width: 328px; display: flex; flex-direction: column; padding: 12px; }
.sessions-popover-heading { display: flex; align-items: center; justify-content: space-between; padding: 2px 2px 10px; color: var(--text); font-size: 12px; font-weight: 650; }
.sessions-popover-heading button { display: inline-flex; align-items: center; gap: 5px; padding: 6px 9px; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--accent); background: var(--surface); font-size: 10px; font-weight: 600; }
.sessions-popover-heading button:hover { border-color: var(--accent); background: var(--accent-soft); }
.local-session-button {
  width: 100%; min-height: 70px;
  display: flex; align-items: center; gap: 11px;
  margin: 0 0 6px; padding: 10px;
  border: 1px solid var(--accent); border-radius: var(--radius-md);
  color: var(--text); text-align: left;
  background: linear-gradient(135deg, var(--accent-soft), var(--surface));
  transition: transform .16s ease, box-shadow .16s ease;
}
.local-session-button:hover { transform: translateY(-1px); box-shadow: var(--shadow-md); }
.local-session-button:active { transform: translateY(0) scale(.99); }
.local-session-icon { width: 38px; height: 38px; flex: 0 0 38px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: 10px; color: var(--accent); background: var(--surface); }
.local-session-copy { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.local-session-copy strong { color: var(--text); font-size: 11px; font-weight: 650; }
.local-session-copy small { color: var(--text-soft); font-size: 9px; line-height: 1.4; }
.local-session-cta { display: flex; align-items: center; gap: 4px; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--accent); background: var(--surface); font-size: 9px; font-weight: 600; white-space: nowrap; }
.sessions-divider { height: 1px; margin: 8px 0; background: var(--border); }
.search-box { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text-faint); }
.search-box svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.6; }
.search-box input { width: 100%; min-width: 0; border: 0; background: transparent; }
.session-search { margin: 0 0 8px; }
.saved-session-list { min-height: 0; max-height: min(280px, calc(100vh - 250px)); flex: 0 1 280px; overflow-y: auto; }
.saved-session-row { display: flex; align-items: center; border-radius: var(--radius-sm); }
.saved-session-row:hover { background: var(--surface-muted); }
.saved-session { min-width: 0; min-height: 44px; flex: 1; display: flex; align-items: center; gap: 10px; padding: 5px 8px; border: 0; color: var(--text-soft); text-align: left; background: transparent; }
.saved-session-copy { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }
.saved-session-copy strong, .saved-session-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.saved-session-copy strong { color: var(--text); font-size: 11px; font-weight: 600; }
.saved-session-copy small { color: var(--text-faint); font-family: var(--mono); font-size: 9px; }
.saved-session-edit, .saved-session-delete { width: 28px; height: 28px; flex: 0 0 28px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 7px; color: var(--text-faint); background: transparent; }
.saved-session-edit:hover { color: var(--accent); background: var(--surface-muted); }
.saved-session-delete:hover { color: var(--danger); background: var(--danger-soft); }
.sessions-empty { padding: 22px 8px; color: var(--text-faint); text-align: center; font-size: 10px; }
.sessions-footnote { padding: 10px 4px 2px; border-top: 1px solid var(--border); color: var(--text-faint); font-size: 9px; }

/* ---------- 外观设置 ---------- */
.settings-popover { width: 320px; padding: 16px; }
.settings-title { margin-bottom: 12px; color: var(--text); font-size: 12px; font-weight: 650; }
.settings-select { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 10px; color: var(--text-soft); font-size: 11px; }
.settings-select select { width: 142px; height: 32px; padding: 0 8px; }
.wallpaper-setting { display: flex; flex-direction: column; gap: 9px; margin-top: 15px; padding-top: 13px; border-top: 1px solid var(--border); color: var(--text-soft); font-size: 10px; }
.wallpaper-actions { display: flex; gap: 7px; }
.wallpaper-actions button { min-height: 30px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--text); background: var(--surface); font-size: 10px; }
.wallpaper-actions button:hover { border-color: var(--accent); color: var(--accent); }
.wallpaper-opacity { display: flex; flex-direction: column; gap: 7px; }
.wallpaper-opacity span { display: flex; justify-content: space-between; color: var(--text-soft); }
.wallpaper-opacity strong { color: var(--accent); font-weight: 650; }
.wallpaper-opacity input { width: 100%; accent-color: var(--accent); }
.wallpaper-hint { color: var(--text-faint); font-size: 9px; }

/* ---------- 关于 / 指纹信任 / 删除确认 ---------- */
.about-logo { margin: 4px auto 14px; }
.about-mark { width: 52px; height: 52px; display: grid; place-items: center; margin: 4px auto 14px; border: 1px solid var(--border); border-radius: 14px; color: var(--accent); background: var(--accent-soft); }
.about-modal h2 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -.4px; }
.about-version { margin: 7px 0 16px; color: var(--text-faint); font-family: var(--mono); font-size: 10px; }
.about-description { max-width: 280px; margin: 0 auto; color: var(--text-soft); font-size: 11px; line-height: 1.75; }
.about-author { margin: 14px 0 0; color: var(--text-soft); font-size: 10px; }
.about-credits { margin: 18px 0 14px; padding-top: 14px; border-top: 1px solid var(--border); color: var(--text-faint); font-family: var(--mono); font-size: 9px; }
.about-close { min-width: 84px; }
.about-update { display: flex; flex-direction: column; align-items: center; gap: 10px; margin: 16px 0 4px; }
.about-update .secondary-button, .about-update .primary-button { min-height: 34px; }
.update-message, .update-error { max-width: 290px; margin: 0; font-size: 10px; line-height: 1.6; overflow-wrap: anywhere; }
.update-message { color: var(--text-soft); }
.update-notes { max-height: 96px; overflow-y: auto; white-space: pre-line; line-height: 1.6; }
.trust-modal { text-align: left; }
.trust-modal .about-mark { margin-left: 0; }
.host-fingerprint { display: block; margin-top: 14px; padding: 12px; overflow-wrap: anywhere; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--accent); background: var(--surface); font-size: 11px; }
.known-fingerprint { display: flex; flex-direction: column; gap: 5px; margin-top: 14px; padding: 10px 12px; overflow-wrap: anywhere; border: 1px solid var(--danger-border); border-radius: var(--radius-sm); color: var(--danger); background: var(--danger-soft); font-size: 10px; }
.fingerprint-arrow { display: block; margin-top: 11px; color: var(--text-soft); font-size: 10px; }
.trust-actions { justify-content: flex-end; }
.delete-profile-modal { text-align: left; }
.delete-profile-modal .about-mark { margin-left: 0; color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
.delete-profile-modal .about-description { margin: 12px 0 0; }
.delete-profile-error { margin-top: 12px; }
.delete-profile-actions { margin-top: 18px; }

/* ---------- 更新提示 ---------- */
.update-toast {
  position: fixed; z-index: 30; top: 58px; right: 18px;
  width: min(360px, calc(100vw - 28px));
  display: grid; grid-template-columns: 36px minmax(0,1fr) 24px;
  align-items: start; gap: 11px; padding: 13px;
  border: 1px solid var(--border); border-radius: 14px;
  color: var(--text); background: var(--sidebar);
  box-shadow: var(--shadow-md);
  animation: fade-up .25s ease-out both;
}
.update-toast-icon { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 10px; color: var(--accent); background: var(--accent-soft); }
.update-toast-copy { min-width: 0; display: flex; flex-direction: column; gap: 4px; padding-top: 1px; }
.update-toast-copy strong { color: var(--text); font-size: 11px; font-weight: 650; }
.update-toast-copy span { color: var(--text-soft); font-size: 10px; }
.update-toast-action { align-self: flex-start; margin: 3px 0 0; padding: 0; border: 0; color: var(--accent); background: transparent; font-size: 10px; font-weight: 650; }
.update-toast-action:hover { text-decoration: underline; }
.update-toast-close { width: 24px; height: 24px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 7px; color: var(--text-faint); background: transparent; }
.update-toast-close:hover { color: var(--text); background: var(--surface-muted); }

/* ---------- SFTP 文件面板 ---------- */
.sftp-modal { width: min(100%, 720px); height: min(720px, calc(100vh - 44px)); min-height: 320px; display: flex; flex-direction: column; overflow: hidden; }
.sftp-header { position: relative; min-height: 74px; display: flex; align-items: center; gap: 12px; padding: 16px 20px; border-bottom: 1px solid var(--border); }
.sftp-toolbar { display: flex; align-items: center; gap: 8px; padding: 11px 16px; border-bottom: 1px solid var(--border); background: var(--surface-muted); }
.sftp-tool-button { width: 34px; height: 34px; flex: 0 0 34px; display: grid; place-items: center; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--text-soft); background: var(--surface); }
.sftp-tool-button:hover:not(:disabled) { color: var(--accent); border-color: var(--accent); }
.sftp-up-icon { transform: rotate(90deg); }
.sftp-path-form { flex: 1; min-width: 0; height: 34px; display: flex; align-items: center; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); }
.sftp-path-form input { flex: 1; min-width: 0; height: 100%; padding: 0 10px; border: 0; background: transparent; font-family: var(--mono); }
.sftp-path-form button { width: 32px; height: 100%; display: grid; place-items: center; border: 0; border-left: 1px solid var(--border); border-radius: 0 7px 7px 0; color: var(--text-soft); background: transparent; }
.sftp-open-icon { transform: rotate(-90deg); }
.sftp-columns, .sftp-entry { display: grid; grid-template-columns: minmax(0,1fr) 90px 132px 84px; gap: 8px; align-items: center; }
.sftp-columns { padding: 8px 20px; border-bottom: 1px solid var(--border); color: var(--text-faint); font-size: 10px; font-weight: 600; }
.sftp-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 12px 12px; }
.sftp-entry { width: 100%; min-height: 40px; padding: 8px 10px; border: 1px solid transparent; border-radius: var(--radius-sm); color: var(--text); text-align: left; background: transparent; }
.sftp-entry:hover { background: var(--surface-muted); border-color: var(--border); }
.sftp-entry.sftp-selected { background: var(--accent-soft); border-color: var(--accent); }
.sftp-select-box { flex: 0 0 auto; width: 13px; height: 13px; margin-right: 1px; accent-color: var(--accent); cursor: pointer; }
.sftp-tool-button.sftp-tool-danger:hover { color: var(--danger); background: var(--danger-soft); }
.sftp-entry-name { display: flex; align-items: center; gap: 9px; min-width: 0; color: var(--accent); }
.sftp-entry-name span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-size: 11px; }
.sftp-entry-size { color: var(--text-faint); font-family: var(--mono); font-size: 10px; }
.sftp-entry-actions { display: flex; justify-content: flex-end; gap: 2px; }
.sftp-entry-actions button { width: 26px; height: 26px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px; color: var(--text-faint); background: transparent; }
.sftp-entry-actions button:hover { color: var(--accent); background: var(--accent-soft); }
.sftp-entry-actions button:last-child:hover { color: var(--danger); background: var(--danger-soft); }
.sftp-empty { padding: 30px 10px; color: var(--text-faint); text-align: center; font-size: 11px; }
.sftp-error { margin: 10px 16px; padding: 9px 11px; border: 1px solid var(--danger-border); border-radius: var(--radius-sm); background: var(--danger-soft); }
.sftp-footer { padding: 10px 18px; border-top: 1px solid var(--border); color: var(--text-faint); font-size: 9px; }

/* ---------- 响应式与动效偏好 ---------- */
@media (max-width: 760px) {
  .terminal-stage { margin: 10px; }
  .terminal-mount { inset: 10px; }
  .welcome-content h2 { font-size: 28px; }
  .welcome-logo { width: 76px; height: 76px; margin-bottom: 10px; }
  .sftp-columns, .sftp-entry { grid-template-columns: minmax(0,1fr) 68px 68px; gap: 4px; }
  .sftp-columns { padding: 8px 12px; }
  .sftp-header { padding: 13px; }
  .sftp-toolbar { gap: 5px; padding: 9px; }
  .connection-modal { padding: 18px; }
  .modal-actions { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
}

/* ---------- 会话栏：+ 与菜单并列，脱离滚动容器 ---------- */
.session-strip-actions { flex: 0 0 auto; margin-right: auto; display: flex; align-items: center; gap: 6px; }
.session-strip-actions .new-tab-button { margin: 0; }
.connection-notice {
  flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
  padding: 8px 16px; border-bottom: 1px solid var(--border);
  color: var(--text-soft); background: var(--surface-muted); font-size: 10px;
}
.connection-notice-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.connection-notice .secondary-button { min-height: 28px; padding: 0 10px; font-size: 10px; }
.connection-notice .icon-button { width: 24px; height: 24px; border-radius: 6px; }
.connection-notice .icon-button:hover { background: var(--surface); }

/* ---------- 欢迎页工作台 ---------- */
.welcome-workbench { display: flex; flex-direction: column; gap: 12px; margin-top: 24px; width: min(420px, 86vw); text-align: left; }
.welcome-host-group { display: flex; flex-direction: column; gap: 7px; }
.welcome-host-list { display: flex; flex-wrap: wrap; gap: 7px; }
.welcome-host {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
  min-height: 30px; padding: 0 10px; border: 1px solid var(--border); border-radius: 9px;
  color: var(--text-soft); background: var(--surface); font-size: 10px;
  transition: color .16s ease, border-color .16s ease, transform .16s ease;
}
.welcome-host:hover { color: var(--accent); border-color: var(--accent); transform: translateY(-1px); }
.welcome-host span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.welcome-host small { color: var(--text-faint); font-family: var(--mono); font-size: 9px; }

/* ---------- 高级选项 ---------- */
.advanced-options { display: flex; flex-direction: column; gap: 8px; }
.advanced-toggle {
  display: inline-flex; align-items: center; gap: 6px; align-self: flex-start;
  padding: 4px 0; border: 0; color: var(--text-faint); background: transparent; font-size: 10px;
}
.advanced-toggle:hover { color: var(--accent); }
.advanced-toggle .rotated { transform: rotate(180deg); }
.advanced-fields { display: flex; flex-direction: column; gap: 10px; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-muted); }

/* ---------- 设置分类 ---------- */
.settings-tabs { display: flex; gap: 4px; margin: -2px 0 14px; padding: 3px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-muted); }
.settings-tabs button { flex: 1; min-height: 28px; border: 0; border-radius: 7px; color: var(--text-soft); background: transparent; font-size: 10px; }
.settings-tabs button.active { color: var(--text); background: var(--surface); box-shadow: var(--shadow-sm); font-weight: 600; }
.settings-section { display: flex; flex-direction: column; gap: 12px; }
.settings-check { display: flex; align-items: center; gap: 8px; color: var(--text-soft); font-size: 10px; line-height: 1.5; }
.settings-check input { accent-color: var(--accent); }
.settings-hint { margin: 0; color: var(--text-faint); font-size: 9px; line-height: 1.7; }
.settings-actions { display: flex; gap: 7px; }
.settings-actions button { min-height: 30px; padding: 0 10px; font-size: 10px; }

/* ---------- SFTP 排序 / 拖拽 ---------- */
.sftp-sort { padding: 0; border: 0; color: var(--text-faint); background: transparent; font: inherit; font-weight: 600; text-align: left; }
.sftp-sort:hover { color: var(--accent); }
.sftp-entry-modified { color: var(--text-faint); font-family: var(--mono); font-size: 9px; white-space: nowrap; }
.sftp-list.sftp-drop-active { outline: 2px dashed var(--accent); outline-offset: -6px; background: var(--accent-soft); }
.sftp-drop-hint { padding: 18px; color: var(--accent); text-align: center; font-size: 11px; }
@media (max-width: 760px) {
  .sftp-columns, .sftp-entry { grid-template-columns: minmax(0,1fr) 60px 60px; gap: 4px; }
  .sftp-entry-modified, .sftp-columns .sftp-sort:nth-child(3) { display: none; }
  .terminal-grid.split-vertical, .terminal-grid.split-quad { grid-template-columns: minmax(0,1fr); grid-template-rows: repeat(2, minmax(0,1fr)); }
}

/* ---------- 分屏面板 / 命令片段 ---------- */
.split-picker-dropdown { width: 280px; max-height: min(460px, 70vh); overflow-y: auto; padding: 8px; }
.split-picker-dropdown button { justify-content: flex-start; gap: 7px; }
.split-picker-heading { padding: 4px 6px 7px; color: var(--text-faint); font-size: 9px; font-weight: 600; letter-spacing: .04em; }
.split-picker-count { color: var(--accent); font-family: var(--mono); }
.split-mode-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px; }
.split-mode-grid button { min-height: 30px; padding: 0 8px; border: 1px solid var(--border); border-radius: 7px; color: var(--text-soft); background: var(--surface); font-size: 10px; }
.split-mode-grid button.active { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
.split-toggle-row { display: flex; align-items: center; width: 100%; min-height: 30px; padding: 0 8px; border: 0; border-radius: 7px; color: var(--text-soft); background: transparent; font-size: 10px; }
.split-toggle-row span { margin-left: auto; color: var(--text-faint); font-family: var(--mono); }
.split-toggle-row.broadcast-on { color: var(--accent); background: var(--accent-soft); }
.split-toggle-row.broadcast-on span { color: var(--accent); }
.split-candidates { display: flex; flex-direction: column; }
.split-candidates button { min-height: 28px; padding: 0 8px; border: 0; border-radius: 6px; color: var(--text-soft); background: transparent; font-size: 10px; }
.split-candidates button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.snippet-list { display: flex; flex-direction: column; gap: 3px; max-height: 150px; overflow-y: auto; }
.snippet-row { display: flex; align-items: center; gap: 3px; }
.snippet-run { flex: 1; min-width: 0; min-height: 30px; padding: 4px 8px; border: 0; border-radius: 6px; background: transparent; text-align: left; }
.snippet-run span { display: block; overflow: hidden; color: var(--text-soft); text-overflow: ellipsis; white-space: nowrap; font-size: 10px; }
.snippet-run small { display: block; overflow: hidden; color: var(--text-faint); text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: 9px; }
.snippet-run:hover { background: var(--surface-muted); }
.snippet-delete { flex: 0 0 22px; display: grid; place-items: center; height: 22px; border: 0; border-radius: 5px; color: var(--text-faint); background: transparent; }
.snippet-delete:hover { color: var(--danger, #d56767); background: var(--surface); }
.snippet-form { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; }
.snippet-form input { width: 100%; min-height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; color: var(--text); background: var(--surface); font-size: 10px; }
.snippet-form .secondary-button { min-height: 28px; justify-content: center; font-size: 10px; }
.split-picker-hint { margin: 6px 4px 0; color: var(--text-faint); font-size: 9px; line-height: 1.6; }

/* ---------- 终端右键菜单 ---------- */
.terminal-context-menu {
  position: fixed; z-index: 45; width: 214px; padding: 6px;
  border: 1px solid var(--border); border-radius: var(--radius-md);
  background: var(--sidebar); box-shadow: var(--shadow-md);
  animation: fade-up .14s ease-out both;
}
.terminal-context-menu button {
  width: 100%; min-height: 34px;
  display: flex; align-items: center; gap: 9px;
  padding: 0 9px; border: 0; border-radius: var(--radius-sm);
  color: var(--text-soft); background: transparent; font-size: 11px; text-align: left;
}
.terminal-context-menu button:hover:not(:disabled) { color: var(--text); background: var(--surface-muted); }
.terminal-context-menu button.context-active { color: var(--accent); background: var(--accent-soft); }
.terminal-context-menu button:disabled { opacity: .45; cursor: default; }
.context-menu-heading { padding: 4px 6px 7px; color: var(--text-faint); font-size: 9px; font-weight: 600; letter-spacing: .04em; }
.context-shortcut { margin-left: auto; color: var(--text-faint); font-family: var(--mono); font-size: 9px; white-space: nowrap; }
</style>