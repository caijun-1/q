// 环境上下文快照：cwd / OS / 时区 / 选中目录 / git 状态。
// 这是模板占位符的取值来源（对齐 Claude 的 folderSelected / currentTimezone 等）。
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface EnvSnapshot {
  cwd: string;
  os: string;
  currentTimezone: string;
  folderSelected: string;
  gitStatus: string;
}

export function collectEnv(cwd: string = process.cwd()): EnvSnapshot {
  return {
    cwd,
    os: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    currentTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown",
    folderSelected: path.basename(cwd) || cwd,
    gitStatus: readGitStatus(cwd),
  };
}

function readGitStatus(cwd: string): string {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const changed = porcelain ? porcelain.split(/\r?\n/).length : 0;
    return `${branch}${changed ? ` (${changed} changed)` : " (clean)"}`;
  } catch {
    return "not a git repository";
  }
}
