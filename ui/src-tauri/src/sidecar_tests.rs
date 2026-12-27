use super::*;

#[test]
fn exact_handshake_only() {
    assert_eq!(parse_port(b"OHMWATCH_UI_PORT=65535\r\n"), Some(65535));
    for line in [
        "noise OHMWATCH_UI_PORT=80\n",
        "OHMWATCH_UI_PORT=0\n",
        "OHMWATCH_UI_PORT=65536\n",
        "OHMWATCH_UI_PORT=+80\n",
        "OHMWATCH_UI_PORT=80 extra\n",
        "OHMWATCH_UI_PORT=80",
    ] {
        assert_eq!(parse_port(line.as_bytes()), None);
    }
}

#[test]
fn node_startup_and_reaping() {
    let dir = std::env::temp_dir().join(format!(
        "ohmwatch-test-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("stub.cjs");
    let run = |node: &str| {
        spawn_bridge_command(
            &node.into(),
            &script,
            &dir,
            None,
            &dir,
            Duration::from_secs(2),
            "sk-test-secret-9999",
        )
    };
    assert!(matches!(
        run("ohmwatch-missing-runtime-126"),
        Err(StartupError::MissingRuntime)
    ));
    StartupError::MissingRuntime.report(&dir);
    for (code, expected) in [
        ("console.log('x'.repeat(10000)); console.log('OHMWATCH_UI_PORT=12345'); setInterval(()=>{},1000)", None),
        ("setInterval(()=>{},1000)", Some(StartupError::Timeout)),
        ("process.exit(17)", Some(StartupError::EarlyExit(Some(17)))),
    ] {
        let stub = format!(r#"
            require('fs').writeFileSync('pid', String(process.pid));
            console.error(process.env.OHMWATCH_SESSION_TOKEN);
            console.log(process.env.OHMWATCH_SESSION_TOKEN);
            {code}
        "#);
        std::fs::write(&script, stub).unwrap();
        match run("node") {
            Ok((bridge, port)) => {
                assert_eq!(expected, None);
                assert_eq!(port, 12345);
                drop(bridge);
            }
            Err(err) => {
                err.report(&dir);
                assert_eq!(Some(err), expected);
            }
        }
        let check = r#"
            const pid = Number(require('fs').readFileSync('pid'));
            try {
                process.kill(pid, 0);
                process.exit(1);
            } catch (e) {
                if (e.code !== 'ESRCH') throw e;
            }
        "#;
        assert!(Command::new("node")
            .current_dir(&dir)
            .args(["-e", check])
            .status().unwrap().success());
    }
    let log = std::fs::read_to_string(dir.join("sidecar.jsonl")).unwrap();
    assert!(!log.contains("sk-test") && !log.contains("ohmwatch-test"));
    let events: Vec<serde_json::Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        events
            .iter()
            .map(|e| e["code"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "runtime_missing",
            "noise_skipped",
            "ready",
            "handshake_timeout",
            "early_exit"
        ]
    );
    assert_eq!(events.last().unwrap()["exitCode"], 17);
}
