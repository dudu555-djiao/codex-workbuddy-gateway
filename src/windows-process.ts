// Windows process helpers for the desktop-queue route.
//
// The macOS equivalents use lsof/ps/osascript (see native-desktop-trigger.ts
// and desktop-queue.ts). These helpers use only tools present on stock
// Windows 10/11: netstat, tasklist, taskkill and PowerShell (Get-CimInstance).
import { execFileSync, spawn } from "node:child_process";

export interface WindowsProcessInfo {
  pid: number;
  parentPid: number;
  commandLine: string;
  executablePath?: string;
}

function run(file: string, args: string[], timeoutMs: number): string {
  return execFileSync(file, args, { encoding: "utf8", timeout: timeoutMs });
}

function parseCimJson(output: string): Array<Record<string, unknown>> {
  const text = output.trim();
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [parsed as Record<string, unknown>];
}

function cimProcesses(filter: string, timeoutMs = 8000): WindowsProcessInfo[] {
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath | ConvertTo-Json -Compress`;
  const output = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], timeoutMs);
  return parseCimJson(output)
    .map((row) => ({
      pid: Number(row.ProcessId),
      parentPid: Number(row.ParentProcessId),
      commandLine: typeof row.CommandLine === "string" ? row.CommandLine : "",
      executablePath: typeof row.ExecutablePath === "string" ? row.ExecutablePath : undefined,
    }))
    .filter((info) => Number.isSafeInteger(info.pid) && info.pid > 0);
}

/** One process by PID, or undefined when it does not exist. */
export function windowsProcessInfo(pid: number): WindowsProcessInfo | undefined {
  try {
    return cimProcesses(`ProcessId=${pid}`)[0];
  } catch {
    return undefined;
  }
}

/** All processes with this image name (case-insensitive), with command lines. */
export function windowsProcessesByImage(imageName: string): WindowsProcessInfo[] {
  try {
    return cimProcesses(`Name='${imageName.replaceAll("'", "''")}'`);
  } catch {
    return [];
  }
}

/** PID and image name of the process listening on a local TCP port, if any. */
export function windowsPortOwner(port: number): { pid: number; image: string } | undefined {
  const output = run("netstat.exe", ["-ano"], 5000);
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (!match || Number(match[1]) !== port) continue;
    const pid = Number(match[2]);
    try {
      const list = run("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], 5000);
      const image = list.trim().match(/^"([^"]+)"/)?.[1] ?? "";
      return { pid, image };
    } catch {
      return { pid, image: "" };
    }
  }
  return undefined;
}

/** Graceful close (WM_CLOSE), the Windows equivalent of the macOS osascript quit. No /F: never force-kill. */
export function windowsQuitProcess(pid: number): void {
  run("taskkill.exe", ["/PID", String(pid)], 15000);
}

export function windowsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** First token of a Windows command line (handles a quoted executable path). */
export function windowsCommandExe(commandLine: string): string | undefined {
  const match = commandLine.match(/^\s*"([^"]+)"|^\s*(\S+)/);
  return match?.[1] ?? match?.[2];
}

/** NativeDesktopProcessControl-compatible runner for Windows (same shape as the macOS default). */
export const windowsProcessControl = {
  run,
  launch(executable: string, cdpPort: number): void {
    const child = spawn(executable, [], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort) },
    });
    child.on("error", () => undefined);
    child.unref();
  },
  pause: (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
};
