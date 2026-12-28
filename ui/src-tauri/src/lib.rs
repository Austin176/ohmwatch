use std::io::{BufRead, BufReader};
use std::io::{Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
static EXITING: AtomicBool = AtomicBool::new(false);
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::Manager;

struct Bridge {
    child: Child,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
fn attach_job(child: &Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // The handle stays owned by Bridge until shutdown, including on startup errors.
    unsafe {
        let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(handle);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}
struct NodeBridgeState(Mutex<Option<Bridge>>);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeConfig {
    base_url: String,
    token: String,
}

struct BridgeConfigState(Mutex<BridgeConfig>);

#[tauri::command]
fn get_bridge_config(state: tauri::State<'_, BridgeConfigState>) -> BridgeConfig {
    state.0.lock().map(|g| g.clone()).unwrap_or(BridgeConfig {
        base_url: String::new(),
        token: String::new(),
    })
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS CSPRNG failure while generating OhmWatch session token");
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

/// Strips the Windows verbatim local-drive prefix (`\\?\C:\...` -> `C:\...`)
/// emitted by `resource_dir()` / `canonicalize()` on Windows, while preserving
/// UNC paths (`\\?\UNC\...`) so downstream security guards still reject them.
fn normalize_local_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            let b = rest.as_bytes();
            if b.len() >= 3
                && b[0].is_ascii_alphabetic()
                && b[1] == b':'
                && (b[2] == b'\\' || b[2] == b'/')
            {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

fn locate_bundled_runtime(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let res_dir = normalize_local_path(app.path().resource_dir().ok()?);
    let roots = [res_dir.join("resources"), res_dir];
    let node_bin_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };

    for base in roots {
        let base = normalize_local_path(base);
        let node_bin = base.join("runtime").join(node_bin_name);
        let server_bundle = base.join("server").join("ohmwatch-server.mjs");
        if node_bin.exists() && server_bundle.exists() {
            return Some((node_bin, server_bundle, base));
        }
    }
    None
}

fn locate_dev_server_script() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }

    for root in roots {
        for ancestor in root.ancestors() {
            let direct = ancestor.join("server").join("index.ts");
            if direct.exists() {
                return Some(direct);
            }
            let nested = ancestor.join("ui").join("server").join("index.ts");
            if nested.exists() {
                return Some(nested);
            }
        }
    }
    None
}

#[derive(Debug, PartialEq)]
enum StartupError {
    MissingRuntime,
    SpawnFailed,
    EarlyExit(Option<i32>),
    Timeout,
}

impl StartupError {
    fn report(&self, dir: &Path) -> std::io::Error {
        let (code, recovery) = match self {
            Self::MissingRuntime => (
                "runtime_missing",
                "Reinstall the desktop runtime and server.",
            ),
            Self::SpawnFailed => ("spawn_failed", "Check execution permissions and restart."),
            Self::EarlyExit(_) => ("early_exit", "Check the runtime installation and restart."),
            Self::Timeout => (
                "handshake_timeout",
                "Restart the app and check local runtime availability.",
            ),
        };
        let exit = if let Self::EarlyExit(exit) = self {
            *exit
        } else {
            None
        };
        record(dir, code, exit, recovery);
        std::io::Error::other(format!("{code}: {recovery}"))
    }
}

// Only internal event names, numeric status and fixed recovery text reach disk.
fn record(dir: &Path, code: &'static str, exit: Option<i32>, recovery: &'static str) {
    let line = serde_json::json!({
        "timeMs": SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis(),
        "event": "sidecar", "code": code, "exitCode": exit, "recovery": recovery,
    }).to_string() + "\n";
    let path = dir.join("sidecar.jsonl");
    let rotate = path
        .metadata()
        .is_ok_and(|m| m.len() + line.len() as u64 > 512 * 1024);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(rotate)
        .append(!rotate)
        .open(path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

fn parse_port(line: &[u8]) -> Option<u16> {
    let line = line.strip_suffix(b"\n")?;
    let digits = line
        .strip_suffix(b"\r")
        .unwrap_or(line)
        .strip_prefix(b"OHMWATCH_UI_PORT=")?;
    if digits.len() > 5 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits)
        .ok()?
        .parse()
        .ok()
        .filter(|p| *p != 0)
}

fn await_port(bridge: &mut Bridge, dir: &Path, timeout: Duration) -> Result<u16, StartupError> {
    let stdout = bridge.child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::with_capacity(64);
        let mut noisy = false;
        loop {
            line.clear();
            match reader.by_ref().take(64).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            if let Some(port) = parse_port(&line) {
                let _ = tx.send((port, noisy));
                let _ = std::io::copy(&mut reader, &mut std::io::sink());
                break;
            }
            noisy = true;
            if !line.ends_with(b"\n") && reader.skip_until(b'\n').is_err() {
                break;
            }
        }
    });
    let start = Instant::now();
    loop {
        if let Some(status) = bridge
            .child
            .try_wait()
            .map_err(|_| StartupError::SpawnFailed)?
        {
            return Err(StartupError::EarlyExit(status.code()));
        }
        let remaining = timeout.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Err(StartupError::Timeout);
        }
        let slice = remaining.min(Duration::from_millis(25));
        match rx.recv_timeout(slice) {
            Ok((port, noisy)) => {
                if noisy {
                    record(dir, "noise_skipped", None, "");
                }
                return Ok(port);
            }
            // EOF may precede the exit status, or a live process may just close stdout.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(slice),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

fn spawn_bridge_command(
    node_executable: &PathBuf,
    script_path: &PathBuf,
    work_dir: &PathBuf,
    resources_root: Option<&PathBuf>,
    dir: &Path,
    timeout: Duration,
    session_token: &str,
) -> Result<(Bridge, u16), StartupError> {
    let mut cmd = Command::new(node_executable);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("OHMWATCH_DIAGNOSTICS_DIR", dir)
        .arg(script_path)
        .current_dir(work_dir)
        .env("OHMWATCH_UI_PORT", "0")
        .env("OHMWATCH_SESSION_TOKEN", session_token)
        .env("OHMWATCH_TAURI_MODE", "1");
    if let Some(root) = resources_root {
        cmd.env("OHMWATCH_REPO_ROOT", root);
        cmd.env("OHMWATCH_UI_ROOT", root);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    if EXITING.load(Ordering::Acquire) {
        return Err(StartupError::SpawnFailed);
    }
    let mut child = cmd.spawn().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => StartupError::MissingRuntime,
        _ => StartupError::SpawnFailed,
    })?;
    #[cfg(windows)]
    let job = attach_job(&child)
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
        .map_err(|_| StartupError::SpawnFailed)?;
    // Drop owns kill + wait on every failure, including timeout and early exit.
    let mut bridge = Bridge {
        child,
        #[cfg(windows)]
        _job: job,
    };
    let port = await_port(&mut bridge, dir, timeout)?;
    record(dir, "ready", None, "");
    Ok((bridge, port))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(NodeBridgeState(Mutex::new(None)))
        .manage(BridgeConfigState(Mutex::new(BridgeConfig {
            base_url: String::new(),
            token: String::new(),
        })))
        .invoke_handler(tauri::generate_handler![get_bridge_config])
        .setup(|app| {
            if !cfg!(debug_assertions) {
                let dir = app.path().app_local_data_dir()?.join("diagnostics");
                let _ = std::fs::create_dir_all(&dir);
                let token = generate_session_token();
                let timeout = Duration::from_secs(30);
                let (bridge, port) = if let Some((node, script, root)) =
                    locate_bundled_runtime(app.handle())
                {
                    spawn_bridge_command(&node, &script, &root, Some(&root), &dir, timeout, &token)
                } else if let Some(script) = locate_dev_server_script() {
                    let work = script.parent().unwrap().parent().unwrap().to_path_buf();
                    spawn_bridge_command(
                        &PathBuf::from("node"),
                        &script,
                        &work,
                        None,
                        &dir,
                        timeout,
                        &token,
                    )
                } else {
                    Err(StartupError::MissingRuntime)
                }
                .map_err(|error| error.report(&dir))?;
                *app.state::<NodeBridgeState>().0.lock().unwrap() = Some(bridge);
                let handle = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(1));
                    let state = handle.state::<NodeBridgeState>();
                    let Ok(mut slot) = state.0.lock() else { break };
                    let Some(bridge) = slot.as_mut() else { break };
                    if let Ok(Some(status)) = bridge.child.try_wait() {
                        record(&dir, "unexpected_exit", status.code(), "Restart the app.");
                        slot.take();
                        break;
                    }
                });
                *app.state::<BridgeConfigState>().0.lock().unwrap() = BridgeConfig {
                    base_url: format!("http://127.0.0.1:{}", port),
                    token,
                };
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error building OhmWatch Desktop")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                EXITING.store(true, Ordering::Release);
                app.state::<NodeBridgeState>().0.lock().unwrap().take();
            }
        });
}

#[cfg(test)]
mod sidecar_tests;
