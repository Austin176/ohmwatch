use std::io::{BufRead, BufReader};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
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

fn spawn_bridge_command(
    node_executable: &PathBuf,
    script_path: &PathBuf,
    work_dir: &PathBuf,
    resources_root: Option<&PathBuf>,
    log: std::fs::File,
    session_token: &str,
) -> std::io::Result<(Bridge, u16)> {
    let mut cmd = Command::new(node_executable);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(log)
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
        return Err(std::io::ErrorKind::Interrupted.into());
    }
    let mut child = cmd.spawn()?;
    #[cfg(windows)]
    let job = attach_job(&child).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let stdout = child.stdout.take().unwrap();
    let bridge = Bridge {
        child,
        #[cfg(windows)]
        _job: job,
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        if reader.read_line(&mut line).is_ok() {
            let _ = tx.send(line);
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        }
    });
    let port = rx
        .recv_timeout(std::time::Duration::from_secs(30))
        .ok()
        .and_then(|line| {
            line.trim()
                .strip_prefix("OHMWATCH_UI_PORT=")?
                .parse::<u16>()
                .ok()
        })
        .filter(|port| *port != 0)
        .ok_or_else(|| std::io::Error::other("Missing sidecar port handshake"))?;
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
            // In production builds, spawn embedded Node + bundled server on a background thread
            // so the main WebView window opens immediately with zero synchronous TCP-probe blocking.
            if !cfg!(debug_assertions) {
                let dir = app.path().app_local_data_dir()?;
                std::fs::create_dir_all(&dir)?;
                let log = std::fs::OpenOptions::new()
                    .append(true)
                    .create(true)
                    .open(dir.join("server.log"))?;
                let token = generate_session_token();
                let (bridge, port) = if let Some((node, script, root)) =
                    locate_bundled_runtime(app.handle())
                {
                    spawn_bridge_command(&node, &script, &root, Some(&root), log, &token)?
                } else {
                    let script = locate_dev_server_script()
                        .ok_or_else(|| std::io::Error::other("Missing bridge script"))?;
                    let dir = script.parent().unwrap().parent().unwrap().to_path_buf();
                    spawn_bridge_command(&PathBuf::from("node"), &script, &dir, None, log, &token)?
                };
                *app.state::<NodeBridgeState>().0.lock().unwrap() = Some(bridge);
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
