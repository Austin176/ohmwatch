use std::io::Write;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

struct NodeBridgeState(Mutex<Option<Child>>);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeConfig {
    base_url: String,
    token: String,
}

struct BridgeConfigState(Mutex<BridgeConfig>);

#[tauri::command]
fn get_bridge_config(state: tauri::State<'_, BridgeConfigState>) -> BridgeConfig {
    state
        .0
        .lock()
        .map(|g| g.clone())
        .unwrap_or(BridgeConfig {
            base_url: String::new(),
            token: String::new(),
        })
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    let _ = getrandom::fill(&mut bytes);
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

fn is_bridge_port_alive() -> bool {
    let addr: SocketAddr = "127.0.0.1:4317".parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_millis(25)).is_ok()
}

fn reserve_bridge_port() -> u16 {
    if !is_bridge_port_alive() {
        return 4317;
    }
    request_bridge_shutdown();
    if wait_for_bridge_port_release(800) {
        return 4317;
    }
    TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(4317)
}

fn request_bridge_shutdown() {
    let addr: SocketAddr = "127.0.0.1:4317".parse().unwrap();
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(150)) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(150)));
        let req = "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
        let _ = stream.write_all(req.as_bytes());
    }
}

fn wait_for_bridge_port_release(max_ms: u64) -> bool {
    let mut waited = 0u64;
    while waited < max_ms {
        if !is_bridge_port_alive() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(60));
        waited += 60;
    }
    !is_bridge_port_alive()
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
    port: u16,
    session_token: &str,
) -> Option<Child> {
    let mut cmd = Command::new(node_executable);
    cmd.arg(script_path)
        .current_dir(work_dir)
        .env("OHMWATCH_UI_PORT", port.to_string())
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
    cmd.spawn().ok()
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
                let port = reserve_bridge_port();
                let session_token = generate_session_token();
                if let Ok(mut guard) = app.state::<BridgeConfigState>().0.lock() {
                    *guard = BridgeConfig {
                        base_url: format!("http://127.0.0.1:{}", port),
                        token: session_token.clone(),
                    };
                }
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let child_opt = if let Some((node_bin, server_bundle, res_base)) =
                        locate_bundled_runtime(&handle)
                    {
                        spawn_bridge_command(
                            &node_bin,
                            &server_bundle,
                            &res_base,
                            Some(&res_base),
                            port,
                            &session_token,
                        )
                    } else if let Some(script) = locate_dev_server_script() {
                        if let Some(ui_dir) = script.parent().and_then(|p| p.parent()) {
                            spawn_bridge_command(
                                &PathBuf::from("node"),
                                &script,
                                &ui_dir.to_path_buf(),
                                None,
                                port,
                                &session_token,
                            )
                        } else {
                            None
                        }
                    } else {
                        None
                    };

                    if let Some(child) = child_opt {
                        if let Ok(mut guard) = handle.state::<NodeBridgeState>().0.lock() {
                            *guard = Some(child);
                        }
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Ok(mut guard) = window.app_handle().state::<NodeBridgeState>().0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running OhmWatch Desktop");
}
