//! 只读安装线索：不启动 Pi、Node 或包管理器，不推断全局目录的所有权。
use crate::{platform, plugins, types::Settings};
use semver::Version;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    env, fs,
    path::{Component, Path, PathBuf},
};

const PACKAGE: &str = "@earendil-works/pi-coding-agent";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    configured: bool,
    entry: Option<PathBuf>,
    target: Option<PathBuf>,
    version: Option<String>,
    resolution_error: Option<String>,
    inherited_path: bool,
    candidate_locations: usize,
    node_found: bool,
    npm_found: bool,
    missing_entry_packages: Vec<PathBuf>,
    incomplete_packages: Vec<PathBuf>,
    denied: bool,
    partial_scan: bool,
    rollback_version: Option<String>,
}

/// 只报告与实际启动目标对应的 manifest，不将同目录中另一个包当作运行版本。
fn manifest_version(manifest: &Path, target: Option<&Path>) -> Option<Version> {
    if !manifest.is_file() {
        return None;
    }
    let doc = plugins::document(manifest).ok()?;
    if doc["name"].as_str()? != PACKAGE {
        return None;
    }
    let bin = Path::new(doc.pointer("/bin/pi")?.as_str()?);
    if !bin
        .components()
        .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    let root = manifest.parent()?.canonicalize().ok()?;
    let script = root.join(bin).canonicalize().ok()?;
    if !script.is_file() || !script.starts_with(&root) || target.is_some_and(|path| path != script)
    {
        return None;
    }
    doc["version"].as_str()?.parse().ok()
}

fn selected_version(target: &Path) -> Option<Version> {
    let target = target.canonicalize().ok()?;
    target.ancestors().skip(1).take(8).find_map(|dir| {
        (dir.file_name()?.to_str()? == "pi-coding-agent")
            .then(|| manifest_version(&dir.join("package.json"), Some(&target)))
            .flatten()
    })
}

/// 上游部分版本在处理 --version 前会清理安装资源；自动检查不执行外部程序。
pub(crate) fn declared_version(settings: &Settings) -> Option<Version> {
    let (_, spec) = platform::discover_entry(settings).ok()?;
    selected_version(Path::new(spec.args.first().unwrap_or(&spec.executable)))
}

/// 无法判断不等于未安装。包管理器入口存在也不等于可运行或拥有写权限。
pub(crate) fn inspect(settings: &Settings) -> Report {
    let inherited: BTreeSet<_> =
        env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect();
    let search = platform::search_path(settings);
    let mut dirs: Vec<_> = search.as_ref().map_or_else(
        |_| inherited.iter().cloned().collect(),
        |path| env::split_paths(path).collect(),
    );
    let configured = !settings.pi_path.trim().is_empty();
    if let Some(parent) = configured
        .then(|| Path::new(&settings.pi_path).parent())
        .flatten()
    {
        dirs.insert(0, parent.to_path_buf());
    }
    let resolved = platform::discover_entry(settings);
    let resolution_error = resolved.as_ref().err().map(|error| error.code.clone());
    let (entry, target) = resolved.map_or((None, None), |(entry, spec)| {
        (
            Some(entry),
            Some(PathBuf::from(spec.args.first().unwrap_or(&spec.executable))),
        )
    });
    let mut report = Report {
        configured,
        inherited_path: entry
            .as_deref()
            .and_then(Path::parent)
            .is_some_and(|p| inherited.contains(p)),
        version: target
            .as_deref()
            .and_then(selected_version)
            .map(|v| v.to_string()),
        entry,
        target,
        resolution_error,
        candidate_locations: 0,
        node_found: !settings.runtime_path.is_empty()
            && Path::new(&settings.runtime_path).is_file(),
        npm_found: false,
        missing_entry_packages: vec![],
        incomplete_packages: vec![],
        denied: false,
        partial_scan: dirs.len() > 128,
        rollback_version: crate::managed_pi::rollback_target(settings),
    };
    let mut locations = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for dir in dirs.into_iter().take(128) {
        if !dir.is_absolute() || !seen.insert(dir.clone()) {
            continue;
        }
        report.node_found |= dir
            .join(if cfg!(windows) { "node.exe" } else { "node" })
            .is_file();
        report.npm_found |= dir
            .join(if cfg!(windows) { "npm.cmd" } else { "npm" })
            .is_file();
        let terminal_names: &[&str] = if cfg!(windows) {
            &["pi.exe", "pi.cmd", "pi.ps1", "pi.bat", "pi.com"]
        } else {
            &["pi"]
        };
        let has_entry = terminal_names.iter().any(|name| {
            let path = dir.join(name);
            match fs::metadata(&path) {
                Ok(meta) if meta.is_file() => {
                    locations.insert(dir.canonicalize().unwrap_or_else(|_| dir.clone()));
                    true
                }
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                    report.denied = true;
                    false
                }
                _ => false,
            }
        });
        // 此布局只提示可能的 npm 前缀；不运行 npm 读取用户配置，也不据此授权写入。
        let modules = if cfg!(windows) {
            dir.join("node_modules")
        } else if dir.file_name().is_some_and(|name| name == "bin") {
            dir.with_file_name("lib").join("node_modules")
        } else {
            continue;
        };
        let package = modules.join(PACKAGE);
        match fs::metadata(&package) {
            Ok(meta) if meta.is_dir() => {
                if !has_entry && report.missing_entry_packages.len() < 5 {
                    report.missing_entry_packages.push(package.clone());
                }
                if report.incomplete_packages.len() < 5
                    && manifest_version(&package.join("package.json"), None).is_none()
                {
                    report.incomplete_packages.push(package);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => report.denied = true,
            _ => {}
        }
    }
    report.candidate_locations = locations.len();
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_package_when_terminal_entry_and_then_script_disappear() {
        let temp = tempfile::Builder::new()
            .prefix("中文 Pi prefix ")
            .tempdir()
            .unwrap();
        let bin = if cfg!(windows) {
            temp.path().to_owned()
        } else {
            temp.path().join("bin")
        };
        let modules = if cfg!(windows) {
            temp.path().join("node_modules")
        } else {
            temp.path().join("lib/node_modules")
        };
        let package = modules.join(PACKAGE);
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&package).unwrap();
        let script = package.join("cli.js");
        let entry = bin.join(if cfg!(windows) { "pi.cmd" } else { "pi" });
        // 若误调用脚本，探测会失败，而只读诊断依然应取得声明版本。
        fs::write(&script, "throw new Error('fixture must not execute');").unwrap();
        fs::write(
            package.join("package.json"),
            format!(r#"{{"name":"{PACKAGE}","version":"1.2.3","bin":{{"pi":"cli.js"}}}}"#),
        )
        .unwrap();
        fs::write(&entry, "fixture").unwrap();
        let mut settings = Settings {
            pi_path: script.to_string_lossy().into_owned(),
            runtime_path: script.to_string_lossy().into_owned(),
            extra_path: vec![bin.to_string_lossy().into_owned()],
            ..Settings::default()
        };
        let report = inspect(&settings);
        assert_eq!(report.version.as_deref(), Some("1.2.3"));
        assert!(!report.missing_entry_packages.contains(&package));
        fs::remove_file(entry).unwrap();
        assert!(inspect(&settings).missing_entry_packages.contains(&package));
        fs::remove_file(&script).unwrap();
        settings.runtime_path.clear();
        let report = inspect(&settings);
        assert_eq!(report.resolution_error.as_deref(), Some("PI_PATH"));
        assert!(report.entry.is_none());
        assert!(report.incomplete_packages.contains(&package));
    }

    #[test]
    fn unrelated_files_and_traversal_cannot_supply_a_version() {
        let temp = tempfile::tempdir().unwrap();
        let package = temp.path().join("pi-coding-agent");
        fs::create_dir(&package).unwrap();
        fs::write(package.join("other.js"), "").unwrap();
        let script = package.join("cli.js");
        fs::write(&script, "").unwrap();
        let manifest = package.join("package.json");
        for bin in ["other.js", "../pi-coding-agent/cli.js"] {
            fs::write(
                &manifest,
                format!(r#"{{"name":"{PACKAGE}","version":"1.2.3","bin":{{"pi":"{bin}"}}}}"#),
            )
            .unwrap();
            assert_eq!(selected_version(&script), None);
        }
    }
}
