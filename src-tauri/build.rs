use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

fn collect_ui_entries(dir: &Path, dirs: &mut Vec<PathBuf>, files: &mut Vec<PathBuf>) {
    dirs.push(dir.to_path_buf());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            collect_ui_entries(&path, dirs, files);
        } else if path.is_file() {
            files.push(path);
        }
    }
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= b as u64;
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into()));
    let ui_dir = manifest_dir.join("..").join("ui");
    let mut stamp_hash: u64 = 0xcbf29ce484222325;
    fnv1a_update(&mut stamp_hash, env!("CARGO_PKG_VERSION").as_bytes());
    println!("cargo:rerun-if-changed=../ui");

    if ui_dir.exists() {
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        collect_ui_entries(&ui_dir, &mut dirs, &mut files);

        for d in &dirs {
            println!("cargo:rerun-if-changed={}", d.display());
        }
        for f in &files {
            println!("cargo:rerun-if-changed={}", f.display());
            if let Ok(rel) = f.strip_prefix(&ui_dir) {
                fnv1a_update(&mut stamp_hash, rel.to_string_lossy().as_bytes());
            }
            if let Ok(meta) = fs::metadata(f) {
                fnv1a_update(&mut stamp_hash, &meta.len().to_le_bytes());
                let nanos = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                fnv1a_update(&mut stamp_hash, &nanos.to_le_bytes());
            }
        }
    } else {
        println!("cargo:rerun-if-changed=../ui");
    }

    println!("cargo:rustc-env=CUESQL_UI_STAMP={:016x}", stamp_hash);
    tauri_build::build()
}
