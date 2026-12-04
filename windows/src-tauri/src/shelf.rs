// File Shelf (Dropover-style staging tray): file metadata inspection,
// CF_HDROP clipboard copy for pasting files anywhere, Explorer reveal,
// and pure-Rust ZIP bundling using `miniz_oxide`.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfFileMeta {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub ext: String,
}

#[tauri::command]
pub fn shelf_stat_files(paths: Vec<String>) -> Vec<ShelfFileMeta> {
    let mut out = Vec::new();
    for raw in paths {
        let p = Path::new(&raw);
        let Ok(meta) = fs::metadata(p) else { continue };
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
            .unwrap_or("")
            .to_ascii_lowercase();
        out.push(ShelfFileMeta {
            name,
            path: raw,
            size: meta.len(),
            ext,
        });
    }
    out
}

#[tauri::command]
pub fn shelf_reveal_file(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err("File not found".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", p.to_string_lossy()))
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(parent) = p.parent() {
            let _ = std::process::Command::new("xdg-open").arg(parent).spawn();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn shelf_copy_files(paths: Vec<String>) -> Result<usize, String> {
    let valid: Vec<String> = paths
        .into_iter()
        .filter(|p| Path::new(p).is_file())
        .collect();
    if valid.is_empty() {
        return Err("No valid files to copy".to_string());
    }
    let count = valid.len();
    tokio::task::spawn_blocking(move || copy_files_to_clipboard(&valid))
        .await
        .map_err(|e| e.to_string())??;
    Ok(count)
}

#[cfg(target_os = "windows")]
fn copy_files_to_clipboard(paths: &[String]) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let joined = paths.join("\n");
    let script = concat!(
        "Add-Type -AssemblyName System.Windows.Forms; ",
        "$sc = New-Object System.Collections.Specialized.StringCollection; ",
        "foreach ($p in ($env:AIRA_SHELF_PATHS -split \"`n\")) { ",
        "  if ($p -and (Test-Path -LiteralPath $p)) { [void]$sc.Add($p) } ",
        "}; ",
        "if ($sc.Count -gt 0) { [System.Windows.Forms.Clipboard]::SetFileDropList($sc) }"
    );
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
        .env("AIRA_SHELF_PATHS", joined)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Failed to copy files: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Clipboard file copy failed: {}", err.trim()));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn copy_files_to_clipboard(_paths: &[String]) -> Result<(), String> {
    Err("File clipboard copy is only supported on Windows".to_string())
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

pub fn write_zip_archive(dest: &Path, paths: &[PathBuf]) -> Result<usize, String> {
    let mut file = File::create(dest).map_err(|e| format!("Could not create ZIP: {e}"))?;
    struct CentralEntry {
        name: Vec<u8>,
        crc: u32,
        comp_size: u32,
        uncomp_size: u32,
        offset: u32,
    }

    let mut central = Vec::new();
    let mut offset: u32 = 0;
    let mut used_names = std::collections::HashSet::new();

    for path in paths {
        let Ok(raw) = fs::read(path) else { continue };
        let base = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let mut unique = base.clone();
        let mut n = 2u32;
        while !used_names.insert(unique.clone()) {
            unique = format!("{n}_{base}");
            n += 1;
        }
        let name_bytes = unique.as_bytes().to_vec();
        let crc = crc32(&raw);
        let compressed = miniz_oxide::deflate::compress_to_vec(&raw, 6);
        let uncomp_size = u32::try_from(raw.len()).map_err(|_| "File too large for ZIP".to_string())?;
        let comp_size =
            u32::try_from(compressed.len()).map_err(|_| "Compressed data too large".to_string())?;

        // Local file header (30 bytes + filename)
        let mut lfh = Vec::with_capacity(30 + name_bytes.len());
        lfh.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        lfh.extend_from_slice(&20u16.to_le_bytes()); // version needed
        lfh.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        lfh.extend_from_slice(&8u16.to_le_bytes()); // Deflate
        lfh.extend_from_slice(&0u16.to_le_bytes()); // mod time
        lfh.extend_from_slice(&0x5421u16.to_le_bytes()); // mod date
        lfh.extend_from_slice(&crc.to_le_bytes());
        lfh.extend_from_slice(&comp_size.to_le_bytes());
        lfh.extend_from_slice(&uncomp_size.to_le_bytes());
        lfh.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes()); // extra len
        lfh.extend_from_slice(&name_bytes);

        file.write_all(&lfh).map_err(|e| e.to_string())?;
        file.write_all(&compressed).map_err(|e| e.to_string())?;

        central.push(CentralEntry {
            name: name_bytes,
            crc,
            comp_size,
            uncomp_size,
            offset,
        });
        offset = offset
            .checked_add((lfh.len() + compressed.len()) as u32)
            .ok_or_else(|| "ZIP archive exceeds 4GB".to_string())?;
    }

    if central.is_empty() {
        return Err("No readable files to zip".to_string());
    }

    let cd_start = offset;
    let mut cd_size: u32 = 0;
    for entry in &central {
        let mut cdh = Vec::with_capacity(46 + entry.name.len());
        cdh.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        cdh.extend_from_slice(&20u16.to_le_bytes());
        cdh.extend_from_slice(&20u16.to_le_bytes());
        cdh.extend_from_slice(&0x0800u16.to_le_bytes());
        cdh.extend_from_slice(&8u16.to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes());
        cdh.extend_from_slice(&0x5421u16.to_le_bytes());
        cdh.extend_from_slice(&entry.crc.to_le_bytes());
        cdh.extend_from_slice(&entry.comp_size.to_le_bytes());
        cdh.extend_from_slice(&entry.uncomp_size.to_le_bytes());
        cdh.extend_from_slice(&(entry.name.len() as u16).to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes());
        cdh.extend_from_slice(&0u16.to_le_bytes());
        cdh.extend_from_slice(&0u32.to_le_bytes());
        cdh.extend_from_slice(&entry.offset.to_le_bytes());
        cdh.extend_from_slice(&entry.name);
        file.write_all(&cdh).map_err(|e| e.to_string())?;
        cd_size += cdh.len() as u32;
    }

    // End of central directory
    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&(central.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&(central.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&cd_size.to_le_bytes());
    eocd.extend_from_slice(&cd_start.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    file.write_all(&eocd).map_err(|e| e.to_string())?;

    Ok(central.len())
}

#[tauri::command]
pub async fn shelf_zip_files(app: AppHandle, paths: Vec<String>) -> Result<String, String> {
    let valid: Vec<PathBuf> = paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .collect();
    if valid.is_empty() {
        return Err("No valid files to zip".to_string());
    }
    let downloads = app
        .path()
        .download_dir()
        .or_else(|_| std::env::var("USERPROFILE").map(|p| PathBuf::from(p).join("Downloads")))
        .map_err(|_| "Downloads folder unavailable".to_string())?;
    let _ = fs::create_dir_all(&downloads);
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dest = downloads.join(format!("Aira_Shelf_{secs}.zip"));
    let dest_clone = dest.clone();
    tokio::task::spawn_blocking(move || write_zip_archive(&dest_clone, &valid))
        .await
        .map_err(|e| e.to_string())??;

    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer")
            .arg(format!("/select,{}", dest.to_string_lossy()))
            .spawn();
    }
    Ok(dest.to_string_lossy().to_string())
}

const MAX_THUMB_BYTES: u64 = 6 * 1024 * 1024;

fn thumb_mime(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

#[tauri::command]
pub async fn shelf_read_thumb_data_url(path: String) -> Option<String> {
    let p = PathBuf::from(&path);
    let ext = p.extension().and_then(|e| e.to_str())?;
    let mime = thumb_mime(ext)?;
    let meta = tokio::fs::metadata(&p).await.ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_THUMB_BYTES {
        return None;
    }
    let bytes = tokio::fs::read(&p).await.ok()?;
    Some(format!(
        "data:{mime};base64,{}",
        crate::claude::base64_for(&bytes)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zip_archive_writes_valid_header_and_handles_duplicate_names() {
        let tmp = std::env::temp_dir().join(format!("aira-shelf-test-{}", std::process::id()));
        let dir_a = tmp.join("a");
        let dir_b = tmp.join("b");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        let f1 = dir_a.join("doc.txt");
        let f2 = dir_b.join("doc.txt");
        fs::write(&f1, b"hello shelf").unwrap();
        fs::write(&f2, b"second doc").unwrap();

        let zip_path = tmp.join("bundle.zip");
        let count = write_zip_archive(&zip_path, &[f1, f2]).unwrap();
        assert_eq!(count, 2);
        let bytes = fs::read(&zip_path).unwrap();
        assert_eq!(&bytes[0..4], b"PK\x03\x04");
        assert!(bytes.windows(9).any(|w| w == b"2_doc.txt"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn shelf_read_thumb_data_url_reads_images_only() {
        let tmp = std::env::temp_dir().join(format!("aira-thumb-test-{}", std::process::id()));
        fs::create_dir_all(&tmp).unwrap();
        let png = tmp.join("sample.png");
        let txt = tmp.join("note.txt");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(&txt, b"plain text").unwrap();

        let data = shelf_read_thumb_data_url(png.to_string_lossy().to_string()).await;
        assert!(data.as_deref().unwrap_or("").starts_with("data:image/png;base64,"));
        assert_eq!(shelf_read_thumb_data_url(txt.to_string_lossy().to_string()).await, None);

        let _ = fs::remove_dir_all(&tmp);
    }
}
