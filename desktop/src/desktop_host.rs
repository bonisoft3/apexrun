//! Cross-platform desktop launcher for Windows and Linux installers.
//! Serves the packaged offline Apex Run bundle (`index.html` + sha256 `seed-assets/`)
//! over loopback HTTP so WebGPU/WebGL2 + WebAudio run natively with zero external
//! network dependency, opening a standalone frameless app window.

use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread;

pub fn content_type_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("glb") => "model/gltf-binary",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

pub fn resolve_share_dir() -> Result<PathBuf, String> {
    if let Ok(from_env) = env::var("APEXRUN_SHARE_DIR") {
        let p = PathBuf::from(from_env);
        if p.join("index.html").is_file() {
            return Ok(p);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in ["share", "../share/apexrun", "../../share/apexrun"] {
                let candidate = exe_dir.join(rel);
                if candidate.join("index.html").is_file() {
                    return Ok(candidate);
                }
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        for rel in ["dist/browser", "apps/apexrun/dist/browser", "share"] {
            let candidate = cwd.join(rel);
            if candidate.join("index.html").is_file() {
                return Ok(candidate);
            }
        }
    }
    Err("Could not locate Apex Run share directory containing index.html".to_string())
}

pub fn safe_resolve_asset(root: &Path, request_target: &str) -> Option<PathBuf> {
    let raw_path = request_target.split('?').next().unwrap_or("/");
    let trimmed = raw_path.trim_start_matches('/');
    let rel_str = if trimmed.is_empty() { "index.html" } else { trimmed };
    let mut joined = root.to_path_buf();
    for comp in Path::new(rel_str).components() {
        match comp {
            Component::Normal(seg) => joined.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if joined.is_file() {
        return Some(joined);
    }
    None
}

fn write_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

pub fn handle_connection(mut stream: TcpStream, root: &Path) {
    let mut buf = [0u8; 4096];
    let n = match stream.read(&mut buf) {
        Ok(n) if n > 0 => n,
        _ => return,
    };
    let req_line = String::from_utf8_lossy(&buf[..n]);
    let target = req_line
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");

    if target.contains("..") {
        write_http_response(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden");
        return;
    }

    if let Some(asset_path) = safe_resolve_asset(root, target) {
        match fs::read(&asset_path) {
            Ok(bytes) => write_http_response(&mut stream, "200 OK", content_type_for_path(&asset_path), &bytes),
            Err(_) => write_http_response(&mut stream, "500 Internal Server Error", "text/plain; charset=utf-8", b"Read error"),
        }
    } else {
        let fallback = root.join("index.html");
        match fs::read(&fallback) {
            Ok(bytes) => write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", &bytes),
            Err(_) => write_http_response(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not Found"),
        }
    }
}

struct SpawnedWindow {
    child: Child,
    tracks_window: bool,
    profile_dir: Option<PathBuf>,
}

pub fn chromium_app_args(url: &str, profile_dir: &Path) -> Vec<String> {
    vec![
        format!("--app={url}"),
        format!("--user-data-dir={}", profile_dir.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
    ]
}

fn spawn_app_window(url: &str) -> Result<SpawnedWindow, String> {
    let profile_dir = env::temp_dir().join(format!("apexrun-browser-{}", std::process::id()));
    let _ = fs::create_dir_all(&profile_dir);
    let chrome_args = chromium_app_args(url, &profile_dir);

    let candidates: Vec<(&str, Vec<String>, bool)> = if cfg!(target_os = "windows") {
        vec![
            ("msedge", chrome_args.clone(), true),
            ("chrome", chrome_args.clone(), true),
            (
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                chrome_args.clone(),
                true,
            ),
            (
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                chrome_args.clone(),
                true,
            ),
            (
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                chrome_args,
                true,
            ),
            (
                "cmd",
                vec!["/C".into(), "start".into(), "".into(), url.into()],
                false,
            ),
        ]
    } else {
        vec![
            ("chromium", chrome_args.clone(), true),
            ("chromium-browser", chrome_args.clone(), true),
            ("google-chrome", chrome_args.clone(), true),
            ("brave-browser", chrome_args.clone(), true),
            ("microsoft-edge", chrome_args, true),
            ("xdg-open", vec![url.into()], false),
        ]
    };

    for (bin, args, tracks_window) in candidates {
        if let Ok(child) = Command::new(bin)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if !tracks_window {
                let _ = fs::remove_dir_all(&profile_dir);
            }
            return Ok(SpawnedWindow {
                child,
                tracks_window,
                profile_dir: tracks_window.then_some(profile_dir),
            });
        }
    }
    let _ = fs::remove_dir_all(&profile_dir);
    Err(format!("No supported desktop browser/webview launcher found for {url}"))
}

pub fn run_desktop_app() {
    let share_dir = match resolve_share_dir() {
        Ok(dir) => Arc::new(dir),
        Err(err) => {
            eprintln!("ApexRun desktop startup error: {err}");
            std::process::exit(1);
        }
    };
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(err) => {
            eprintln!("ApexRun failed to bind loopback HTTP server: {err}");
            std::process::exit(1);
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let root_bg = Arc::clone(&share_dir);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let r = Arc::clone(&root_bg);
            thread::spawn(move || handle_connection(stream, &r));
        }
    });

    let url = format!("http://127.0.0.1:{port}/");
    match spawn_app_window(&url) {
        Ok(mut spawned) => {
            let _ = spawned.child.wait();
            if let Some(profile_dir) = spawned.profile_dir {
                let _ = fs::remove_dir_all(profile_dir);
            }
            if !spawned.tracks_window {
                eprintln!("ApexRun running at {url} — keep this process open while playing");
                loop {
                    thread::park();
                }
            }
        }
        Err(err) => {
            eprintln!("ApexRun window launch failed: {err}");
            eprintln!("Open manually in browser: {url}");
            loop {
                thread::park();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn desktop_host_serves_assets_and_blocks_traversal() {
        assert_eq!(
            chromium_app_args("http://127.0.0.1:1234/", Path::new("/tmp/apex-prof")),
            vec![
                "--app=http://127.0.0.1:1234/",
                "--user-data-dir=/tmp/apex-prof",
                "--no-first-run",
                "--no-default-browser-check",
            ]
        );
        let tmp = env::temp_dir().join(format!("apexrun-host-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("seed-assets")).expect("create tmp share dir");
        fs::write(tmp.join("index.html"), b"<h1>ApexRun</h1>").expect("write index");
        fs::write(tmp.join("seed-assets/test.webp"), b"WEBP").expect("write asset");

        assert_eq!(
            content_type_for_path(Path::new("scene.glb")),
            "model/gltf-binary"
        );
        assert!(safe_resolve_asset(&tmp, "/../etc/passwd").is_none());
        assert_eq!(
            safe_resolve_asset(&tmp, "/seed-assets/test.webp?v=1").as_deref(),
            Some(tmp.join("seed-assets/test.webp").as_path())
        );

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral");
        let addr = listener.local_addr().expect("addr");
        let root = tmp.clone();
        let srv = thread::spawn(move || {
            for stream in listener.incoming().take(2).flatten() {
                handle_connection(stream, &root);
            }
        });

        let mut s1 = TcpStream::connect(addr).expect("connect 1");
        s1.write_all(b"GET /seed-assets/test.webp HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .expect("write req 1");
        let mut r1 = String::new();
        s1.read_to_string(&mut r1).expect("read resp 1");
        assert!(r1.starts_with("HTTP/1.1 200 OK"));
        assert!(r1.contains("Content-Type: image/webp"));
        assert!(r1.ends_with("WEBP"));

        let mut s2 = TcpStream::connect(addr).expect("connect 2");
        s2.write_all(b"GET /../secret HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .expect("write req 2");
        let mut r2 = String::new();
        s2.read_to_string(&mut r2).expect("read resp 2");
        assert!(r2.starts_with("HTTP/1.1 403 Forbidden"));

        srv.join().expect("join server");
        let _ = fs::remove_dir_all(&tmp);
    }
}
