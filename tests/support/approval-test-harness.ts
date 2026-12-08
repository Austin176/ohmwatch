// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InteractiveDatasheetApprovalResult } from '../../src/security/approval.ts';

const SUPPORT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SUPPORT_DIR, '..', '..');
const CHILD_RUNNER_SCRIPT = join(SUPPORT_DIR, 'approval-pty-child.ts');

const WIN_CONPTY_RUNNER_CS = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class ConPtyRunner {
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
    private const uint WAIT_TIMEOUT = 0x00000102;

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOEX {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    static string StripAnsi(string s) {
        string noOsc = Regex.Replace(s, "\x1b\\][^\\x07\\x1b]*(\\x07|\x1b\\\\)", "");
        string noCsi = Regex.Replace(noOsc, "\x1b\\[[0-9;?]*[ -/]*[@-~]", "");
        return noCsi;
    }

    static int Main(string[] args) {
        if (args.Length < 2) {
            Console.Error.WriteLine("Usage: ConPtyRunner <cwd> <commandLine>");
            return 2;
        }
        string cwd = args[0];
        string cmdLine = args[1];
        string answerMode = Environment.GetEnvironmentVariable("OW_PTY_ANSWER_MODE") ?? "confirm";
        string customAnswer = Environment.GetEnvironmentVariable("OW_PTY_CUSTOM_ANSWER") ?? "";
        string outputFile = Environment.GetEnvironmentVariable("OW_PTY_OUTPUT_FILE") ?? "";
        string tamperFile = Environment.GetEnvironmentVariable("OW_PTY_TAMPER_FILE") ?? "";
        string tamperB64 = Environment.GetEnvironmentVariable("OW_PTY_TAMPER_CONTENT_B64") ?? "";
        int timeoutMs = 30000;
        int parsedTimeout;
        if (int.TryParse(Environment.GetEnvironmentVariable("OW_PTY_TIMEOUT_MS"), out parsedTimeout) && parsedTimeout > 0) {
            timeoutMs = parsedTimeout;
        }

        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = 0;

        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) return 10;
        if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) return 11;

        COORD size = new COORD { X = 160, Y = 40 };
        IntPtr hPC = IntPtr.Zero;
        int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);
        if (hr != 0) {
            Console.Error.WriteLine("CreatePseudoConsole failed: 0x" + hr.ToString("X"));
            return 12;
        }

        IntPtr lpSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
        IntPtr attrList = Marshal.AllocHGlobal(lpSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) return 13;
        if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) return 14;

        STARTUPINFOEX si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        // Clear inherited parent pipe handles so the child binds stdin/stdout/stderr strictly to ConPTY
        si.StartupInfo.dwFlags = 0x00000100; // STARTF_USESTDHANDLES
        si.StartupInfo.hStdInput = IntPtr.Zero;
        si.StartupInfo.hStdOutput = IntPtr.Zero;
        si.StartupInfo.hStdError = IntPtr.Zero;
        si.lpAttributeList = attrList;

        PROCESS_INFORMATION pi;
        bool created = CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi);
        DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);

        // Close ConPTY-side pipe ends in parent so EOF propagates cleanly on ClosePseudoConsole
        inRead.Dispose();
        outWrite.Dispose();

        if (!created) {
            int err = Marshal.GetLastWin32Error();
            Console.Error.WriteLine("CreateProcessW failed: " + err);
            ClosePseudoConsole(hPC);
            inWrite.Dispose();
            outRead.Dispose();
            return 15;
        }

        StringBuilder rawOutput = new StringBuilder();
        object sync = new object();
        bool answered = false;

        FileStream outStream = new FileStream(outRead, FileAccess.Read);
        FileStream inStream = new FileStream(inWrite, FileAccess.Write);

        Thread reader = new Thread(() => {
            byte[] buf = new byte[4096];
            try {
                while (true) {
                    int n = outStream.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    string chunk = Encoding.UTF8.GetString(buf, 0, n);
                    string cleanSnapshot;
                    lock (sync) {
                        rawOutput.Append(chunk);
                        cleanSnapshot = StripAnsi(rawOutput.ToString());
                    }
                    if (!answered && answerMode != "none") {
                        Match m = Regex.Match(cleanSnapshot, "\"((?:APPROVE|REVOKE) [^\"\\r\\n]+)\"");
                        if (m.Success && (cleanSnapshot.Contains("REJECT") || cleanSnapshot.Contains("确认"))) {
                            answered = true;
                            if (!string.IsNullOrEmpty(tamperFile) && !string.IsNullOrEmpty(tamperB64)) {
                                File.WriteAllBytes(tamperFile, Convert.FromBase64String(tamperB64));
                            }
                            string toSend;
                            if (answerMode == "confirm") toSend = m.Groups[1].Value;
                            else if (answerMode == "reject") toSend = "REJECT";
                            else toSend = customAnswer;
                            byte[] bytes = Encoding.UTF8.GetBytes(toSend + "\r\n");
                            try {
                                inStream.Write(bytes, 0, bytes.Length);
                                inStream.Flush();
                            } catch { }
                        }
                    }
                }
            } catch { }
        });
        reader.IsBackground = true;
        reader.Start();

        uint waitRes = WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
        uint exitCode = 1;
        if (waitRes == WAIT_TIMEOUT) {
            TerminateProcess(pi.hProcess, 124);
            exitCode = 124;
        } else {
            GetExitCodeProcess(pi.hProcess, out exitCode);
        }

        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        Thread.Sleep(100);
        ClosePseudoConsole(hPC);
        try { inStream.Dispose(); } catch { }
        reader.Join(3000);
        try { outStream.Dispose(); } catch { }

        string finalClean;
        lock (sync) {
            finalClean = StripAnsi(rawOutput.ToString());
        }
        if (!string.IsNullOrEmpty(outputFile)) {
            File.WriteAllText(outputFile, finalClean, new UTF8Encoding(false));
        }
        return (int)exitCode;
    }
}
`;

let cachedConPtyExe: string | null = null;

function ensureWindowsConPtyRunnerExe(): string {
  if (cachedConPtyExe && existsSync(cachedConPtyExe)) return cachedConPtyExe;
  const hash = createHash('sha256').update(WIN_CONPTY_RUNNER_CS, 'utf-8').digest('hex').slice(0, 12);
  const buildDir = join(tmpdir(), 'ohmwatch-test-pty-bin');
  mkdirSync(buildDir, { recursive: true });
  const exePath = join(buildDir, `conpty-runner-${hash}.exe`);
  if (existsSync(exePath)) {
    cachedConPtyExe = exePath;
    return exePath;
  }
  const cscPath = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!existsSync(cscPath)) {
    throw new Error(`Windows C# compiler not found at ${cscPath}; cannot compile real ConPTY test harness.`);
  }
  const csPath = join(buildDir, `conpty-runner-${hash}.cs`);
  writeFileSync(csPath, WIN_CONPTY_RUNNER_CS, 'utf-8');
  const tmpExe = join(buildDir, `conpty-runner-${hash}-${process.pid}.exe`);
  const compile = spawnSync(cscPath, ['/nologo', '/optimize+', '/target:exe', `/out:${tmpExe}`, csPath], {
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (compile.status !== 0 || !existsSync(tmpExe)) {
    throw new Error(`Failed to compile ConPTY runner: ${compile.stdout}\n${compile.stderr}`);
  }
  try {
    if (!existsSync(exePath)) {
      writeFileSync(exePath, readFileSync(tmpExe));
    }
  } finally {
    rmSync(tmpExe, { force: true });
  }
  cachedConPtyExe = exePath;
  return exePath;
}

const POSIX_PTY_RUNNER_PY = String.raw`
import base64, os, pty, re, select, subprocess, sys, time

cwd = sys.argv[1]
cmd = sys.argv[2:]
answer_mode = os.environ.get("OW_PTY_ANSWER_MODE", "confirm")
custom_answer = os.environ.get("OW_PTY_CUSTOM_ANSWER", "")
output_file = os.environ.get("OW_PTY_OUTPUT_FILE", "")
tamper_file = os.environ.get("OW_PTY_TAMPER_FILE", "")
tamper_b64 = os.environ.get("OW_PTY_TAMPER_CONTENT_B64", "")
timeout_s = float(os.environ.get("OW_PTY_TIMEOUT_MS", "30000")) / 1000.0

master_fd, slave_fd = pty.openpty()
proc = subprocess.Popen(cmd, cwd=cwd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, close_fds=True)
os.close(slave_fd)

chunks = []
answered = False
deadline = time.time() + timeout_s
ansi_re = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
phrase_re = re.compile(r'"((?:APPROVE|REVOKE) [^"\r\n]+)"')

while True:
    if time.time() > deadline:
        proc.kill()
        break
    r, _, _ = select.select([master_fd], [], [], 0.05)
    if r:
        try:
            data = os.read(master_fd, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data.decode("utf-8", errors="replace"))
        clean = ansi_re.sub("", "".join(chunks))
        if not answered and answer_mode != "none":
            m = phrase_re.search(clean)
            if m and ("REJECT" in clean or "确认" in clean):
                answered = true_flag = True
                if tamper_file and tamper_b64:
                    with open(tamper_file, "wb") as tf:
                        tf.write(base64.b64decode(tamper_b64))
                if answer_mode == "confirm":
                    send = m.group(1)
                elif answer_mode == "reject":
                    send = "REJECT"
                else:
                    send = custom_answer
                os.write(master_fd, (send + "\n").encode("utf-8"))
    if proc.poll() is not None:
        # drain remaining output
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.05)
            if not r2:
                break
            try:
                d2 = os.read(master_fd, 4096)
            except OSError:
                break
            if not d2:
                break
            chunks.append(d2.decode("utf-8", errors="replace"))
        break

os.close(master_fd)
rc = proc.wait()
final_clean = ansi_re.sub("", "".join(chunks))
if output_file:
    with open(output_file, "w", encoding="utf-8") as of:
        of.write(final_clean)
sys.exit(rc)
`;

function quoteWinArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg) && arg.length > 0) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export interface RealPtyProcessOptions {
  cwd?: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  answerMode?: 'confirm' | 'reject' | 'custom' | 'none';
  customAnswer?: string;
  tamperFileBeforeAnswer?: { path: string; content: Buffer | string };
  timeoutMs?: number;
}

export interface RealPtyProcessResult {
  exitCode: number;
  terminalOutput: string;
}

/**
 * Spawns Node.js with `args` attached to a GENUINE OS pseudo-terminal (Windows ConPTY or POSIX PTY)
 * so production `process.stdin.isTTY === true` and `process.stdout.isTTY === true` hold natively.
 */
export function runNodeInRealPty(options: RealPtyProcessOptions): RealPtyProcessResult {
  const workDir = mkdtempSync(join(tmpdir(), 'ow-pty-run-'));
  const outputFile = join(workDir, 'terminal-output.txt');
  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      OW_PTY_ANSWER_MODE: options.answerMode ?? 'confirm',
      OW_PTY_CUSTOM_ANSWER: options.customAnswer ?? '',
      OW_PTY_OUTPUT_FILE: outputFile,
      OW_PTY_TIMEOUT_MS: String(options.timeoutMs ?? 30_000),
    };
    if (options.tamperFileBeforeAnswer) {
      const buf = Buffer.isBuffer(options.tamperFileBeforeAnswer.content)
        ? options.tamperFileBeforeAnswer.content
        : Buffer.from(options.tamperFileBeforeAnswer.content, 'utf-8');
      childEnv.OW_PTY_TAMPER_FILE = options.tamperFileBeforeAnswer.path;
      childEnv.OW_PTY_TAMPER_CONTENT_B64 = buf.toString('base64');
    }

    const cwd = options.cwd ?? REPO_ROOT;
    let status: number | null;
    if (process.platform === 'win32') {
      const conptyExe = ensureWindowsConPtyRunnerExe();
      const cmdLine = [process.execPath, ...options.args].map(quoteWinArg).join(' ');
      const proc = spawnSync(conptyExe, [cwd, cmdLine], {
        encoding: 'utf-8',
        env: childEnv,
        timeout: (options.timeoutMs ?? 30_000) + 10_000,
      });
      status = proc.status;
    } else {
      const proc = spawnSync('python3', ['-c', POSIX_PTY_RUNNER_PY, cwd, process.execPath, ...options.args], {
        encoding: 'utf-8',
        env: childEnv,
        timeout: (options.timeoutMs ?? 30_000) + 10_000,
      });
      status = proc.status;
    }

    const terminalOutput = existsSync(outputFile) ? readFileSync(outputFile, 'utf-8') : '';
    return { exitCode: status ?? 1, terminalOutput };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export interface RealPtyApprovalOptions {
  stateDir: string;
  projectPath: string;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  profile: Record<string, unknown>;
  documentPath: string;
  documentSource?: string;
  documentRevision?: string;
  decision?: 'APPROVED' | 'REVOKED';
  nonInteractiveYes?: boolean;
  ttlMs?: number;
  now?: Date;
  notes?: string;
  actorId?: string;
  sessionId?: string;
  expectedDocumentSha256?: string;
  answerMode?: 'confirm' | 'reject' | 'custom' | 'none';
  customAnswer?: string;
  tamperFileBeforeAnswer?: { path: string; content: Buffer | string };
  env?: NodeJS.ProcessEnv;
}

export interface RealPtyApprovalRunOutcome {
  ok: boolean;
  result?: InteractiveDatasheetApprovalResult;
  errorMessage?: string;
  terminalOutput: string;
  exitCode: number;
}

/**
 * Executes the REAL, unmodified production `executeInteractiveDatasheetApproval()` inside a genuine
 * OS pseudo-terminal (ConPTY on Windows / PTY on POSIX). Zero production test hooks required.
 */
export function runProductionApprovalInRealPty(options: RealPtyApprovalOptions): RealPtyApprovalRunOutcome {
  const workDir = mkdtempSync(join(tmpdir(), 'ow-pty-apr-'));
  const reqPath = join(workDir, 'request.json');
  const resPath = join(workDir, 'result.json');
  try {
    writeFileSync(
      reqPath,
      JSON.stringify({
        stateDir: options.stateDir,
        projectPath: options.projectPath,
        allowedRoots: options.allowedRoots,
        enforceAllowedRoots: options.enforceAllowedRoots,
        profile: options.profile,
        documentPath: options.documentPath,
        documentSource: options.documentSource,
        documentRevision: options.documentRevision,
        decision: options.decision,
        nonInteractiveYes: options.nonInteractiveYes,
        ttlMs: options.ttlMs,
        nowIso: options.now?.toISOString(),
        notes: options.notes,
        actorId: options.actorId,
        sessionId: options.sessionId,
        expectedDocumentSha256: options.expectedDocumentSha256,
      }),
      'utf-8',
    );

    const ptyRes = runNodeInRealPty({
      cwd: REPO_ROOT,
      args: [CHILD_RUNNER_SCRIPT, reqPath, resPath],
      env: options.env,
      answerMode: options.answerMode ?? 'confirm',
      customAnswer: options.customAnswer,
      tamperFileBeforeAnswer: options.tamperFileBeforeAnswer,
    });

    if (existsSync(resPath)) {
      const parsed = JSON.parse(readFileSync(resPath, 'utf-8')) as {
        ok: boolean;
        result?: InteractiveDatasheetApprovalResult;
        errorMessage?: string;
      };
      return {
        ok: parsed.ok,
        result: parsed.result,
        errorMessage: parsed.errorMessage,
        terminalOutput: ptyRes.terminalOutput,
        exitCode: ptyRes.exitCode,
      };
    }
    return {
      ok: false,
      errorMessage: ptyRes.terminalOutput.trim() || `PTY child exited with code ${ptyRes.exitCode}`,
      terminalOutput: ptyRes.terminalOutput,
      exitCode: ptyRes.exitCode,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Executes the REAL production CLI `node src/index.ts datasheet approve|revoke ...` inside a genuine
 * OS pseudo-terminal.
 */
export function runProductionCliDatasheetInRealPty(options: {
  subcommand: 'approve' | 'revoke';
  projectPath: string;
  profileId: string;
  documentPath: string;
  documentSource?: string;
  documentRevision?: string;
  extraArgs?: string[];
  stateDir: string;
  allowedRoots: string[];
  answerMode?: 'confirm' | 'reject' | 'custom' | 'none';
  customAnswer?: string;
  tamperFileBeforeAnswer?: { path: string; content: Buffer | string };
}): RealPtyProcessResult {
  const cliArgs = [
    'src/index.ts',
    'datasheet',
    options.subcommand,
    '--project',
    options.projectPath,
    '--profile',
    options.profileId,
    '--document',
    options.documentPath,
  ];
  if (options.documentSource) cliArgs.push('--source', options.documentSource);
  if (options.documentRevision) cliArgs.push('--revision', options.documentRevision);
  if (options.extraArgs) cliArgs.push(...options.extraArgs);

  return runNodeInRealPty({
    cwd: REPO_ROOT,
    args: cliArgs,
    env: {
      ...process.env,
      OHMWATCH_STATE_DIR: options.stateDir,
      OHMWATCH_ALLOWED_ROOTS: options.allowedRoots.join(process.platform === 'win32' ? ';' : ':'),
    },
    answerMode: options.answerMode ?? 'confirm',
    customAnswer: options.customAnswer,
    tamperFileBeforeAnswer: options.tamperFileBeforeAnswer,
  });
}
