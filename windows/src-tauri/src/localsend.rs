// LocalSend v2 LAN discovery/upload + Instant QR Web Drop server.
// Reuses existing `reqwest`, `ring`, `qrcode`, and `tokio` dependencies so zero new crates are added.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

use crate::phone_link::pairing::{
    computer_name, lan_address, lan_ipv4_candidates, lan_ipv4_priority, qr_svg,
};

pub const LOCALSEND_PORT: u16 = 53317;
pub const LOCALSEND_MULTICAST: &str = "224.0.0.167";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendDevice {
    pub id: String,
    pub alias: String,
    pub device_model: Option<String>,
    pub device_type: String,
    pub ip: String,
    pub port: u16,
    pub protocol: String,
    pub version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSelfInfo {
    pub alias: String,
    pub ip: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTransferResult {
    pub sent: usize,
    pub failed: usize,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendProgressEvent {
    pub file_name: String,
    pub index: usize,
    pub total: usize,
    pub status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrShareStatus {
    pub active: bool,
    pub url: Option<String>,
    pub qr_svg: Option<String>,
    pub file_count: usize,
    pub downloads: usize,
}

struct QrSharedFile {
    name: String,
    path: PathBuf,
    size: u64,
    mime: &'static str,
}

struct QrSession {
    token: String,
    url: String,
    qr_svg: String,
    files: Vec<QrSharedFile>,
    downloads: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

static QR_SESSION: LazyLock<Mutex<Option<Arc<QrSession>>>> = LazyLock::new(|| Mutex::new(None));
static RECENT_IPS: LazyLock<Mutex<Vec<(String, u16)>>> = LazyLock::new(|| Mutex::new(Vec::new()));

fn remember_endpoint(ip: String, port: u16) {
    let mut guard = RECENT_IPS.lock().unwrap_or_else(|e| e.into_inner());
    if !guard.iter().any(|(x, p)| x == &ip && *p == port) {
        guard.push((ip, port));
        if guard.len() > 16 {
            guard.remove(0);
        }
    }
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "zip" => "application/zip",
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn tls_tolerant_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(timeout)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))
}

fn random_hex_token(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    let rng = SystemRandom::new();
    if rng.fill(&mut buf).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(1);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((nanos >> ((i % 16) * 4)) & 0xff) as u8;
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn self_fingerprint() -> &'static str {
    static FP: LazyLock<String> = LazyLock::new(|| random_hex_token(16));
    &FP
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MulticastPayload {
    alias: Option<String>,
    version: Option<String>,
    device_model: Option<String>,
    device_type: Option<String>,
    fingerprint: Option<String>,
    port: Option<u16>,
    protocol: Option<String>,
}

fn parse_device_from_json(raw: &[u8], ip: IpAddr, default_port: u16) -> Option<SendDevice> {
    let msg: MulticastPayload = serde_json::from_slice(raw).ok()?;
    let fp = msg.fingerprint.unwrap_or_default();
    if fp == self_fingerprint() {
        return None;
    }
    let alias = msg.alias.filter(|s| !s.trim().is_empty())?;
    let port = msg.port.unwrap_or(default_port);
    let protocol = msg
        .protocol
        .as_deref()
        .map(|s| if s.eq_ignore_ascii_case("http") { "http" } else { "https" })
        .unwrap_or("https")
        .to_string();
    let device_type = msg
        .device_type
        .unwrap_or_else(|| "mobile".to_string())
        .to_ascii_lowercase();
    let id = if fp.is_empty() {
        format!("{ip}:{port}")
    } else {
        fp
    };
    Some(SendDevice {
        id,
        alias,
        device_model: msg.device_model,
        device_type,
        ip: ip.to_string(),
        port,
        protocol,
        version: msg.version.unwrap_or_else(|| "2.0".to_string()),
    })
}

fn send_multicast_announce() -> Vec<SendDevice> {
    let mut found: HashMap<String, SendDevice> = HashMap::new();
    let local_iface = match lan_address() {
        Some(IpAddr::V4(v4)) => v4,
        _ => Ipv4Addr::UNSPECIFIED,
    };
    let socket = UdpSocket::bind((local_iface, LOCALSEND_PORT))
        .or_else(|_| UdpSocket::bind((local_iface, 0)))
        .or_else(|_| UdpSocket::bind(("0.0.0.0", 0)));
    let Ok(socket) = socket else {
        return Vec::new();
    };
    let multicast_ip = Ipv4Addr::new(224, 0, 0, 167);
    let _ = socket.join_multicast_v4(&multicast_ip, &local_iface);
    let _ = socket.set_read_timeout(Some(Duration::from_millis(220)));
    let _ = socket.set_multicast_loop_v4(false);

    let announce = json!({
        "alias": computer_name(),
        "version": "2.0",
        "deviceModel": "Aira",
        "deviceType": "desktop",
        "fingerprint": self_fingerprint(),
        "port": LOCALSEND_PORT,
        "protocol": "https",
        "announce": true,
    });
    if let Ok(bytes) = serde_json::to_vec(&announce) {
        let target: SocketAddr = format!("{LOCALSEND_MULTICAST}:{LOCALSEND_PORT}")
            .parse()
            .unwrap();
        let _ = socket.send_to(&bytes, target);
        // Second burst improves UDP delivery reliability on Wi-Fi
        std::thread::sleep(Duration::from_millis(120));
        let _ = socket.send_to(&bytes, target);
    }

    let deadline = Instant::now() + Duration::from_millis(1400);
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline {
        match socket.recv_from(&mut buf) {
            Ok((n, addr)) => {
                if let Some(dev) = parse_device_from_json(&buf[..n], addr.ip(), LOCALSEND_PORT) {
                    found.insert(dev.ip.clone(), dev);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                continue;
            }
            Err(_) => break,
        }
    }
    found.into_values().collect()
}

async fn scan_lan_subnet_http() -> Vec<SendDevice> {
    let mut targets: Vec<Ipv4Addr> = lan_ipv4_candidates()
        .into_iter()
        .filter(|ip| lan_ipv4_priority(*ip).unwrap_or(u8::MAX) < 180)
        .take(2)
        .collect();
    if targets.is_empty() {
        if let Some(IpAddr::V4(local_v4)) = lan_address() {
            targets.push(local_v4);
        } else {
            return Vec::new();
        }
    }

    let Ok(client) = tls_tolerant_client(Duration::from_millis(1500)) else {
        return Vec::new();
    };
    let sem = Arc::new(Semaphore::new(64));
    let mut handles = Vec::with_capacity(targets.len() * 253);
    let mut seen_subnets: Vec<[u8; 3]> = Vec::new();

    for local_v4 in targets {
        let octets = local_v4.octets();
        let prefix = [octets[0], octets[1], octets[2]];
        if seen_subnets.contains(&prefix) {
            continue;
        }
        seen_subnets.push(prefix);

        for host in 1u8..=254u8 {
            if host == octets[3] {
                continue;
            }
            let ip = Ipv4Addr::new(octets[0], octets[1], octets[2], host);
            let ip_str = ip.to_string();
            let permit_sem = sem.clone();
            let http = client.clone();
            handles.push(tokio::spawn(async move {
                let Ok(_permit) = permit_sem.acquire().await else {
                    return None;
                };
                let addr = SocketAddr::new(IpAddr::V4(ip), LOCALSEND_PORT);
                match tokio::time::timeout(Duration::from_millis(650), TcpStream::connect(addr)).await {
                    Ok(Ok(_stream)) => probe_endpoint(&http, &ip_str, LOCALSEND_PORT).await,
                    _ => None,
                }
            }));
        }
    }

    let mut out = Vec::new();
    for h in handles {
        if let Ok(Some(dev)) = h.await {
            out.push(dev);
        }
    }
    out
}

async fn probe_endpoint(client: &reqwest::Client, ip: &str, port: u16) -> Option<SendDevice> {
    let clean_ip = ip.trim();
    if clean_ip.is_empty() {
        return None;
    }
    for proto in ["https", "http"] {
        let url = format!("{proto}://{clean_ip}:{port}/api/localsend/v2/info");
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes().await {
                    if let Ok(parsed_ip) = clean_ip.parse::<IpAddr>() {
                        if let Some(mut dev) = parse_device_from_json(&bytes, parsed_ip, port) {
                            dev.protocol = proto.to_string();
                            return Some(dev);
                        }
                    } else if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                        if let Some(alias) = v.get("alias").and_then(|x| x.as_str()) {
                            return Some(SendDevice {
                                id: format!("{clean_ip}:{port}"),
                                alias: alias.to_string(),
                                device_model: v.get("deviceModel").and_then(|x| x.as_str()).map(String::from),
                                device_type: v
                                    .get("deviceType")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("mobile")
                                    .to_ascii_lowercase(),
                                ip: clean_ip.to_string(),
                                port,
                                protocol: proto.to_string(),
                                version: v.get("version").and_then(|x| x.as_str()).unwrap_or("2.0").to_string(),
                            });
                        }
                    }
                }
            }
        }
    }
    None
}

#[tauri::command]
pub async fn localsend_discover() -> Vec<SendDevice> {
    let multicast_task = tokio::task::spawn_blocking(send_multicast_announce);
    let subnet_task = tokio::spawn(scan_lan_subnet_http());
    let recent: Vec<(String, u16)> = RECENT_IPS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let mut by_ip: HashMap<String, SendDevice> = HashMap::new();
    if let Ok(devices) = multicast_task.await {
        for dev in devices {
            remember_endpoint(dev.ip.clone(), dev.port);
            by_ip.insert(dev.ip.clone(), dev);
        }
    }
    if let Ok(devices) = subnet_task.await {
        for dev in devices {
            remember_endpoint(dev.ip.clone(), dev.port);
            by_ip.entry(dev.ip.clone()).or_insert(dev);
        }
    }

    if let Ok(client) = tls_tolerant_client(Duration::from_millis(1200)) {
        for (ip, port) in recent {
            if by_ip.contains_key(&ip) {
                continue;
            }
            if let Some(dev) = probe_endpoint(&client, &ip, port).await {
                by_ip.insert(dev.ip.clone(), dev);
            }
        }
    }

    let mut out: Vec<SendDevice> = by_ip.into_values().collect();
    out.sort_by(|a, b| a.alias.to_lowercase().cmp(&b.alias.to_lowercase()));
    out
}

#[tauri::command]
pub fn localsend_self_info() -> SendSelfInfo {
    SendSelfInfo {
        alias: computer_name(),
        ip: lan_address().map(|a| a.to_string()),
    }
}

#[tauri::command]
pub async fn localsend_probe_ip(ip: String, port: Option<u16>) -> Result<SendDevice, String> {
    let trimmed = ip.trim().to_string();
    if trimmed.is_empty() {
        return Err("Enter a device IP address".to_string());
    }
    let (host, parsed_port) = if let Some((h, p)) = trimmed.rsplit_once(':') {
        if let Ok(num) = p.parse::<u16>() {
            (h.to_string(), num)
        } else {
            (trimmed, port.unwrap_or(LOCALSEND_PORT))
        }
    } else {
        (trimmed, port.unwrap_or(LOCALSEND_PORT))
    };

    let client = tls_tolerant_client(Duration::from_millis(2400))?;
    match probe_endpoint(&client, &host, parsed_port).await {
        Some(dev) => {
            remember_endpoint(dev.ip.clone(), dev.port);
            Ok(dev)
        }
        None => Err(format!(
            "No LocalSend receiver responded at {host}:{parsed_port}. Open LocalSend on your phone on the same Wi-Fi."
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareUploadResp {
    session_id: String,
    files: HashMap<String, String>,
}

#[tauri::command]
pub async fn localsend_send_files(
    app: AppHandle,
    device: SendDevice,
    paths: Vec<String>,
) -> Result<SendTransferResult, String> {
    let valid_paths: Vec<PathBuf> = paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .collect();
    if valid_paths.is_empty() {
        return Err("No valid files selected".to_string());
    }

    let client = tls_tolerant_client(Duration::from_secs(300))?;
    let base = format!("{}://{}:{}", device.protocol, device.ip, device.port);

    struct FileEntry {
        id: String,
        name: String,
        ext: String,
        size: u64,
        path: PathBuf,
    }

    let mut entries = Vec::with_capacity(valid_paths.len());
    let mut files_meta = serde_json::Map::new();
    for (i, path) in valid_paths.into_iter().enumerate() {
        let meta = tokio::fs::metadata(&path)
            .await
            .map_err(|e| format!("Cannot read file: {e}"))?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let id = format!("f{i}");
        files_meta.insert(
            id.clone(),
            json!({
                "id": id,
                "fileName": name,
                "size": meta.len(),
                "fileType": mime_for_ext(&ext),
            }),
        );
        entries.push(FileEntry {
            id,
            name,
            ext,
            size: meta.len(),
            path,
        });
    }

    let body = json!({
        "info": {
            "alias": computer_name(),
            "version": "2.0",
            "deviceModel": "Aira",
            "deviceType": "desktop",
            "fingerprint": self_fingerprint(),
            "port": LOCALSEND_PORT,
            "protocol": "https",
        },
        "files": files_meta,
    });

    let prepare_url = format!("{base}/api/localsend/v2/prepare-upload");
    let resp = client
        .post(&prepare_url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Could not reach {}: {e}", device.alias))?;

    let status = resp.status();
    if status.as_u16() == 204 {
        return Ok(SendTransferResult {
            sent: 0,
            failed: 0,
            message: "Skipped by receiver".to_string(),
        });
    }
    if status.as_u16() == 403 {
        return Err(format!("{} declined the transfer", device.alias));
    }
    if !status.is_success() {
        return Err(format!("Receiver returned HTTP {}", status.as_u16()));
    }

    let prep: PrepareUploadResp = resp
        .json()
        .await
        .map_err(|e| format!("Invalid LocalSend response: {e}"))?;

    let total = entries.len();
    let mut sent = 0usize;
    let mut failed = 0usize;

    for (idx, entry) in entries.iter().enumerate() {
        let Some(token) = prep.files.get(&entry.id) else {
            continue;
        };
        let _ = app.emit(
            "localsend-progress",
            SendProgressEvent {
                file_name: entry.name.clone(),
                index: idx + 1,
                total,
                status: "sending".to_string(),
            },
        );
        let file = match tokio::fs::File::open(&entry.path).await {
            Ok(f) => f,
            Err(_) => {
                failed += 1;
                continue;
            }
        };
        let stream = futures_util::stream::unfold(file, |mut f| async move {
            let mut buf = vec![0u8; 64 * 1024];
            match f.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok::<Vec<u8>, std::io::Error>(buf), f))
                }
                Err(e) => Some((Err(e), f)),
            }
        });
        let upload_url = format!(
            "{base}/api/localsend/v2/upload?sessionId={}&fileId={}&token={}",
            url_encode(&prep.session_id),
            url_encode(&entry.id),
            url_encode(token),
        );
        let mime = mime_for_ext(&entry.ext);
        let up = client
            .post(&upload_url)
            .header("Content-Type", mime)
            .header("Content-Length", entry.size.to_string())
            .body(reqwest::Body::wrap_stream(stream))
            .send()
            .await;
        match up {
            Ok(r) if r.status().is_success() => {
                sent += 1;
                let _ = app.emit(
                    "localsend-progress",
                    SendProgressEvent {
                        file_name: entry.name.clone(),
                        index: idx + 1,
                        total,
                        status: "done".to_string(),
                    },
                );
            }
            _ => {
                failed += 1;
            }
        }
    }

    remember_endpoint(device.ip, device.port);
    if failed > 0 && sent == 0 {
        return Err(format!("Failed to upload files to {}", device.alias));
    }
    let message = if failed > 0 {
        format!("Sent {sent} of {} files ({failed} failed)", sent + failed)
    } else {
        format!("Sent to {}", device.alias)
    };
    Ok(SendTransferResult {
        sent,
        failed,
        message,
    })
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let kb = bytes as f64 / 1024.0;
    if kb < 1024.0 {
        return format!("{kb:.1} KB");
    }
    let mb = kb / 1024.0;
    if mb < 1024.0 {
        return format!("{mb:.1} MB");
    }
    format!("{:.1} GB", mb / 1024.0)
}

fn render_qr_landing_html(session: &QrSession) -> String {
    let host = escape_html(&computer_name());
    let mut items = String::new();
    for (idx, f) in session.files.iter().enumerate() {
        let name = escape_html(&f.name);
        let size = format_bytes(f.size);
        let href = format!("/dl/{}/file/{idx}", session.token);
        items.push_str(&format!(
            r#"<a class="row" href="{href}" download="{name}">
  <div class="meta">
    <div class="name">{name}</div>
    <div class="size">{size}</div>
  </div>
  <span class="btn">Download</span>
</a>"#
        ));
    }
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Aira Drop — {host}</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{
    margin: 0; padding: 24px 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #0d0e11; color: #f5f6f8;
    display: flex; justify-content: center;
  }}
  .card {{
    width: 100%; max-width: 420px;
    background: rgba(255,255,255,0.06);
    border: 1px solid rgba(255,255,255,0.12);
    border-radius: 20px; padding: 20px;
    box-sizing: border-box;
  }}
  .badge {{ font-size: 12px; color: #9ea4b0; margin-bottom: 4px; }}
  h1 {{ font-size: 20px; margin: 0 0 16px; font-weight: 600; }}
  .list {{ display: flex; flex-direction: column; gap: 10px; }}
  .row {{
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 12px 14px; border-radius: 14px;
    background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08);
    text-decoration: none; color: inherit;
  }}
  .meta {{ min-width: 0; flex: 1; }}
  .name {{ font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }}
  .size {{ font-size: 12px; color: #9ea4b0; margin-top: 2px; }}
  .btn {{
    flex-shrink: 0; font-size: 13px; font-weight: 600;
    background: #f5f6f8; color: #0d0e11; padding: 7px 14px; border-radius: 999px;
  }}
</style>
</head>
<body>
  <div class="card">
    <div class="badge">Shared from {host} · Local Wi-Fi</div>
    <h1>Ready to download</h1>
    <div class="list">{items}</div>
  </div>
</body>
</html>"#
    )
}

async fn handle_qr_conn(mut stream: TcpStream, session: Arc<QrSession>) {
    let mut reader = BufReader::new(&mut stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).await.is_err() {
        return;
    }
    // Drain headers up to blank line
    let mut line = String::new();
    for _ in 0..64 {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) if line == "\r\n" || line == "\n" => break,
            Ok(_) => {}
        }
    }

    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");
    let path = raw_target.split('?').next().unwrap_or(raw_target);
    if method != "GET" {
        let _ = stream
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }

    let landing_path = format!("/dl/{}", session.token);
    if path == landing_path || path == format!("{landing_path}/") {
        let html = render_qr_landing_html(&session);
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            html.len()
        );
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.write_all(html.as_bytes()).await;
        return;
    }

    let file_prefix = format!("/dl/{}/file/", session.token);
    if let Some(rest) = path.strip_prefix(&file_prefix) {
        if let Ok(idx) = rest.parse::<usize>() {
            if let Some(shared) = session.files.get(idx) {
                if let Ok(mut f) = tokio::fs::File::open(&shared.path).await {
                    session.downloads.fetch_add(1, Ordering::Relaxed);
                    let ascii_name: String = shared
                        .name
                        .chars()
                        .map(|c| {
                            if c.is_ascii() && !matches!(c, '"' | '\\' | '\r' | '\n') {
                                c
                            } else {
                                '_'
                            }
                        })
                        .collect();
                    let utf8_name = url_encode(&shared.name);
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nContent-Disposition: attachment; filename=\"{}\"; filename*=UTF-8''{}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                        shared.mime, shared.size, ascii_name, utf8_name
                    );
                    if stream.write_all(head.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut buf = vec![0u8; 64 * 1024];
                    loop {
                        match f.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if stream.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    return;
                }
            }
        }
    }

    let _ = stream
        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found")
        .await;
}

fn stop_active_qr_locked(guard: &mut Option<Arc<QrSession>>) {
    if let Some(old) = guard.take() {
        old.stop.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn localsend_start_qr(paths: Vec<String>) -> Result<QrShareStatus, String> {
    let mut files = Vec::new();
    for raw in paths {
        let p = Path::new(&raw);
        let Ok(meta) = tokio::fs::metadata(p).await else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        files.push(QrSharedFile {
            name,
            path: p.to_path_buf(),
            size: meta.len(),
            mime: mime_for_ext(ext),
        });
    }
    if files.is_empty() {
        return Err("Select at least one valid file first".to_string());
    }

    let ip = lan_address().ok_or_else(|| "Not connected to a local Wi-Fi network".to_string())?;
    let listener = TcpListener::bind("0.0.0.0:0")
        .await
        .map_err(|e| format!("Could not start share server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();
    let token = random_hex_token(10);
    let url = format!("http://{ip}:{port}/dl/{token}");
    let svg = qr_svg(&url).ok_or_else(|| "Failed to render QR code".to_string())?;

    let session = Arc::new(QrSession {
        token,
        url: url.clone(),
        qr_svg: svg.clone(),
        files,
        downloads: Arc::new(AtomicUsize::new(0)),
        stop: Arc::new(AtomicBool::new(false)),
    });
    let file_count = session.files.len();

    {
        let mut guard = QR_SESSION.lock().unwrap_or_else(|e| e.into_inner());
        stop_active_qr_locked(&mut guard);
        *guard = Some(session.clone());
    }

    let bg = session.clone();
    tokio::spawn(async move {
        let started = Instant::now();
        while !bg.stop.load(Ordering::Relaxed) && started.elapsed() < Duration::from_secs(1800) {
            match tokio::time::timeout(Duration::from_millis(500), listener.accept()).await {
                Ok(Ok((stream, _))) => {
                    let s = bg.clone();
                    tokio::spawn(handle_qr_conn(stream, s));
                }
                Ok(Err(_)) => break,
                Err(_) => continue,
            }
        }
        bg.stop.store(true, Ordering::Relaxed);
    });

    Ok(QrShareStatus {
        active: true,
        url: Some(url),
        qr_svg: Some(svg),
        file_count,
        downloads: 0,
    })
}

#[tauri::command]
pub fn localsend_stop_qr() -> QrShareStatus {
    let mut guard = QR_SESSION.lock().unwrap_or_else(|e| e.into_inner());
    stop_active_qr_locked(&mut guard);
    QrShareStatus {
        active: false,
        url: None,
        qr_svg: None,
        file_count: 0,
        downloads: 0,
    }
}

#[tauri::command]
pub async fn localsend_pick_files(app: AppHandle) -> Vec<String> {
    let title = crate::i18n::t("Choose files");
    let picked = tauri::async_runtime::spawn_blocking(move || crate::platform::pick_files(&app, &title))
        .await
        .unwrap_or_default();
    for p in &picked {
        crate::files::allow_source(p.clone());
    }
    picked
}

#[tauri::command]
pub fn localsend_qr_status() -> QrShareStatus {
    let guard = QR_SESSION.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = guard.as_ref() {
        QrShareStatus {
            active: !s.stop.load(Ordering::Relaxed),
            url: Some(s.url.clone()),
            qr_svg: Some(s.qr_svg.clone()),
            file_count: s.files.len(),
            downloads: s.downloads.load(Ordering::Relaxed),
        }
    } else {
        QrShareStatus {
            active: false,
            url: None,
            qr_svg: None,
            file_count: 0,
            downloads: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_device_ignores_self_and_keeps_valid_peer() {
        let self_json = json!({
            "alias": "Me",
            "fingerprint": self_fingerprint(),
            "port": 53317
        })
        .to_string();
        assert!(parse_device_from_json(
            self_json.as_bytes(),
            "192.168.1.10".parse().unwrap(),
            53317
        )
        .is_none());

        let peer_json = json!({
            "alias": "My Phone",
            "deviceModel": "Pixel 9",
            "deviceType": "mobile",
            "fingerprint": "peer-fp-1",
            "port": 53317,
            "protocol": "https"
        })
        .to_string();
        let dev = parse_device_from_json(
            peer_json.as_bytes(),
            "192.168.1.24".parse().unwrap(),
            53317,
        )
        .expect("peer parses");
        assert_eq!(dev.alias, "My Phone");
        assert_eq!(dev.ip, "192.168.1.24");
        assert_eq!(dev.device_type, "mobile");
        assert_eq!(dev.protocol, "https");
    }
}
