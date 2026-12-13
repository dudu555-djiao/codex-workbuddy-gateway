import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function integer(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export interface Config {
  backend: "cli" | "api" | "gateway" | "desktop-acp" | "desktop-queue";
  apiBaseUrl: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  tokenFile: string;
  dbFile: string;
  oauthRedirectUri: string;
  oauthPort: number;
  oauthScopes: string;
  requestTimeoutMs: number;
  cliElectronPath: string;
  cliScriptPath: string;
  cliPermissionMode: string;
  acpPermissionMode: "deny" | "allow_once";
  gatewayUrl: string;
  gatewayPassword?: string;
  workbuddyConfigDir: string;
  runsDir?: string;
  taskTimeoutSeconds?: number;
  serviceConfigFile?: string;
}

function defaultElectronPath(): string {
  if (process.platform !== "win32") return "/Applications/WorkBuddy.app/Contents/MacOS/Electron";
  // WorkBuddyCN installs versioned builds under D:\WorkBuddyCN\versions\<semver>\WorkBuddy-app.exe.
  try {
    const versions = fs.readdirSync("D:\\WorkBuddyCN\\versions", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const latest = versions[versions.length - 1];
    if (latest) {
      const candidate = path.join("D:\\WorkBuddyCN\\versions", latest, "WorkBuddy-app.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* fall through to the pinned fallback below */ }
  return "D:\\WorkBuddyCN\\versions\\5.12.3\\WorkBuddy-app.exe";
}

function defaultCliScriptPath(): string {
  if (process.platform !== "win32") return "/Applications/WorkBuddy.app/Contents/Resources/app.asar/cli/bin/codebuddy";
  return path.join(path.dirname(defaultElectronPath()), "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
}

function defaultWorkbuddyConfigDir(): string {
  const home = process.env.HOME ?? os.homedir();
  if (process.platform !== "win32") return path.join(home, ".workbuddy");
  // WorkBuddyCN on Windows stores its live history in ~/.workbuddy; the
  // ~/.workbuddy-ai directory is stale on machines where it exists. Prefer
  // whichever directory actually holds the newer workbuddy.db, falling back
  // to ~/.workbuddy (the WorkBuddyCN default) when neither has one.
  const primary = path.join(home, ".workbuddy");
  const legacy = path.join(home, ".workbuddy-ai");
  let best = primary;
  let bestMtime = -1;
  for (const dir of [primary, legacy]) {
    try {
      const mtime = fs.statSync(path.join(dir, "workbuddy.db")).mtimeMs;
      if (mtime > bestMtime) { bestMtime = mtime; best = dir; }
    } catch { /* no database in this directory */ }
  }
  return best;
}

export function loadConfig(): Config {
  const configuredBackend = optional("WORKBUDDY_BACKEND");
  const backend = configuredBackend === "api"
    ? "api"
    : configuredBackend === "cli"
      ? "cli"
      : configuredBackend === "desktop-queue" ? "desktop-queue" : configuredBackend === "desktop-acp" || configuredBackend === "live"
        ? "desktop-acp"
        : configuredBackend === "gateway"
          ? "gateway"
          : "desktop-queue";
  return {
    backend,
    apiBaseUrl: (optional("WORKBUDDY_API_BASE_URL") ?? "https://www.workbuddy.cn/openapi/v2").replace(/\/$/, ""),
    clientId: optional("WORKBUDDY_CLIENT_ID"),
    clientSecret: optional("WORKBUDDY_CLIENT_SECRET"),
    accessToken: optional("WORKBUDDY_ACCESS_TOKEN"),
    tokenFile: path.resolve(optional("WORKBUDDY_TOKEN_FILE") ?? "./data/credentials.json"),
    dbFile: path.resolve(optional("WORKBUDDY_DB_FILE") ?? "./data/tasks.sqlite"),
    oauthRedirectUri: optional("WORKBUDDY_OAUTH_REDIRECT_URI") ?? "http://127.0.0.1:8787/oauth/callback",
    oauthPort: integer("WORKBUDDY_OAUTH_PORT", 8787),
    oauthScopes: optional("WORKBUDDY_OAUTH_SCOPES") ?? "user.localassistant.invokable user.localassistant.readable",
    requestTimeoutMs: integer("WORKBUDDY_REQUEST_TIMEOUT_MS", 30_000),
    cliElectronPath: optional("WORKBUDDY_CLI_ELECTRON") ?? defaultElectronPath(),
    cliScriptPath: optional("WORKBUDDY_CLI_SCRIPT") ?? defaultCliScriptPath(),
    cliPermissionMode: optional("WORKBUDDY_CLI_PERMISSION_MODE") ?? "acceptEdits",
    // Allow one explicit WorkBuddy action by default so delegated coding
    // tasks can actually edit files; set WORKBUDDY_ACP_PERMISSION_MODE=deny
    // for read-only review runs.
    acpPermissionMode: optional("WORKBUDDY_ACP_PERMISSION_MODE") === "deny" ? "deny" : "allow_once",
    gatewayUrl: (optional("WORKBUDDY_GATEWAY_URL") ?? "http://127.0.0.1:64523").replace(/\/$/, ""),
    gatewayPassword: optional("WORKBUDDY_GATEWAY_PASSWORD"),
    workbuddyConfigDir: optional("WORKBUDDY_CONFIG_DIR") ?? defaultWorkbuddyConfigDir(),
    runsDir: optional("WORKBUDDY_RUNS_DIR") ? path.resolve(optional("WORKBUDDY_RUNS_DIR")!) : undefined,
    taskTimeoutSeconds: Math.min(integer("WORKBUDDY_TASK_TIMEOUT_SECONDS", 1800), 86_400),
    serviceConfigFile: path.resolve(optional("WORKBUDDY_SERVICE_CONFIG") ?? "./data/persistent-service.json"),
  };
}

export function requireOAuthConfig(config: Config): { clientId: string; clientSecret: string } {
  if (!config.clientId || !config.clientSecret) {
    throw new Error("OAuth requires WORKBUDDY_CLIENT_ID and WORKBUDDY_CLIENT_SECRET. Run the auth setup after creating an enabled WorkBuddy app.");
  }
  return { clientId: config.clientId, clientSecret: config.clientSecret };
}
