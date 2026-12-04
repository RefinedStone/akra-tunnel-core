import { execFile } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";

const runFile = promisify(execFile);

// Preserve the launcher's private descriptor-directory policy in the shared host.
export async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(directory, 0o700);
    return;
  }
  const username = process.env.USERNAME?.trim() || os.userInfo().username;
  if (!username) throw new Error("WINDOWS_ACCOUNT_UNAVAILABLE");
  await runFile("icacls.exe", [directory, "/inheritance:r", "/grant:r", username + ":(OI)(CI)F"], {
    timeout: 15_000, windowsHide: true,
  });
}
