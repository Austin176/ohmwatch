// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './approval-test-harness.ts';

const WIN_WHOAMI_STUB_CS = String.raw`
using System;
using System.Diagnostics;

static class WhoamiFaultStub {
    static int Main(string[] args) {
        string mode = Environment.GetEnvironmentVariable("OW_TEST_WHOAMI_MODE") ?? "pass";
        if (mode == "fail") {
            Console.Error.WriteLine("ERROR: Unable to query user SID (simulated OS fault).");
            return 1;
        }
        string realExe = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "whoami.exe");
        ProcessStartInfo psi = new ProcessStartInfo(realExe);
        psi.Arguments = string.Join(" ", args);
        psi.UseShellExecute = false;
        Process p = Process.Start(psi);
        p.WaitForExit();
        return p.ExitCode;
    }
}
`;

const WIN_ICACLS_STUB_CS = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

static class IcaclsFaultStub {
    static string QuoteArg(string a) {
        if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
        return "\"" + a.Replace("\"", "\\\"") + "\"";
    }

    static int DelegateReal(string[] args) {
        string realExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "icacls.exe");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++) {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        ProcessStartInfo psi = new ProcessStartInfo(realExe, sb.ToString());
        psi.UseShellExecute = false;
        Process p = Process.Start(psi);
        p.WaitForExit();
        return p.ExitCode;
    }

    static int Main(string[] args) {
        string mode = Environment.GetEnvironmentVariable("OW_TEST_ICACLS_MODE") ?? "pass";
        string target = args.Length > 0 ? args[0] : "";
        bool isQueryOnly = args.Length == 1;

        if (mode == "fail_all") {
            Console.Error.WriteLine("Access is denied.");
            return 5;
        }
        if (mode == "bad_verify") {
            if (!isQueryOnly) {
                Console.WriteLine("processed file: " + target);
                return 0;
            }
            Console.WriteLine(target + " BUILTIN\\Users:(I)(RX)");
            Console.WriteLine(new string(' ', target.Length) + " NT AUTHORITY\\SYSTEM:(OI)(CI)(F)");
            return 0;
        }
        if (mode == "fail_key_file" && target.EndsWith("approval-hmac.key", StringComparison.OrdinalIgnoreCase)) {
            Console.Error.WriteLine("Access is denied on approval-hmac.key.");
            return 5;
        }
        if (mode == "fail_approval_file" && target.EndsWith(".json", StringComparison.OrdinalIgnoreCase)) {
            Console.Error.WriteLine("Access is denied on approval record JSON.");
            return 5;
        }
        return DelegateReal(args);
    }
}
`;

const compiledStubCache = new Map<string, string>();

function compileWindowsStubExe(name: 'whoami' | 'icacls', source: string): string {
  const hash = createHash('sha256').update(source, 'utf-8').digest('hex').slice(0, 12);
  const cacheKey = `${name}-${hash}`;
  const cached = compiledStubCache.get(cacheKey);
  if (cached && existsSync(cached)) return cached;

  const buildDir = join(tmpdir(), 'ohmwatch-test-perm-bin');
  mkdirSync(buildDir, { recursive: true });
  const exePath = join(buildDir, `${name}-${hash}.exe`);
  if (existsSync(exePath)) {
    compiledStubCache.set(cacheKey, exePath);
    return exePath;
  }

  const cscPath = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!existsSync(cscPath)) {
    throw new Error(`Windows C# compiler not found at ${cscPath}; cannot compile OS permission fault stub.`);
  }
  const csPath = join(buildDir, `${name}-${hash}.cs`);
  writeFileSync(csPath, source, 'utf-8');
  const tmpExe = join(buildDir, `${name}-${hash}-${process.pid}.exe`);
  const compile = spawnSync(cscPath, ['/nologo', '/optimize+', '/target:exe', `/out:${tmpExe}`, csPath], {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (compile.status !== 0 || !existsSync(tmpExe)) {
    throw new Error(`Failed to compile ${name} stub: ${compile.stdout}\n${compile.stderr}`);
  }
  try {
    if (!existsSync(exePath)) {
      writeFileSync(exePath, readFileSync(tmpExe));
    }
  } finally {
    rmSync(tmpExe, { force: true });
  }
  compiledStubCache.set(cacheKey, exePath);
  return exePath;
}

export type WindowsPermissionFaultMode =
  | 'whoami_fail'
  | 'icacls_fail_all'
  | 'icacls_bad_verify'
  | 'icacls_fail_key_file'
  | 'icacls_fail_approval_file';

export interface IsolatedFaultEnv {
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
}

/**
 * Builds an isolated per-test PATH environment with OS-level `whoami.exe` / `icacls.exe` fault stubs
 * so isolated child test processes exercise 100% unmodified production `src/security/approval.ts`.
 */
export function createWindowsPermissionFaultEnv(
  mode: WindowsPermissionFaultMode,
  extraEnv?: NodeJS.ProcessEnv,
): IsolatedFaultEnv {
  const binDir = mkdtempSync(join(tmpdir(), 'ow-perm-fault-bin-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(extraEnv ?? {}),
  };

  if (mode === 'whoami_fail') {
    const stub = compileWindowsStubExe('whoami', WIN_WHOAMI_STUB_CS);
    copyFileSync(stub, join(binDir, 'whoami.exe'));
    env.OW_TEST_WHOAMI_MODE = 'fail';
  } else {
    const stub = compileWindowsStubExe('icacls', WIN_ICACLS_STUB_CS);
    copyFileSync(stub, join(binDir, 'icacls.exe'));
    env.OW_TEST_ICACLS_MODE = mode.replace(/^icacls_/, '');
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const existingPath = env.PATH ?? env.Path ?? '';
  env.PATH = `${binDir}${sep}${existingPath}`;
  // Windows case-insensitive Path env var hygiene
  if ('Path' in env && 'PATH' in env) {
    delete env.Path;
  }

  return {
    env,
    cleanup: () => {
      rmSync(binDir, { recursive: true, force: true });
    },
  };
}

/**
 * Runs an inline ESM probe script inside a fresh, isolated Node.js child process with OS-level
 * permission fault simulation (zero test hooks in production `src/`).
 */
export function runIsolatedPermissionProbe(options: {
  mode: WindowsPermissionFaultMode;
  esmCode: string;
  extraEnv?: NodeJS.ProcessEnv;
}): { status: number | null; stdout: string; stderr: string } {
  const fault = createWindowsPermissionFaultEnv(options.mode, options.extraEnv);
  try {
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', options.esmCode], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: fault.env,
      timeout: 30_000,
    });
    return {
      status: proc.status,
      stdout: proc.stdout ?? '',
      stderr: proc.stderr ?? '',
    };
  } finally {
    fault.cleanup();
  }
}
