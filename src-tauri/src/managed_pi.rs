//! Windows 官方受管安装：Pi Air 与 PowerShell 共用 current-version，不修改启动入口。
use crate::types::{AppError, LaunchSpec, Result, Settings};
use semver::Version;
use std::path::Path;

pub(crate) fn launch(entry: &Path, settings: &Settings) -> Option<LaunchSpec> {
    #[cfg(windows)]
    if let Some(install) = windows::Install::inspect(entry, settings) {
        return Some(install.spec(install.script.clone()));
    }
    let _ = (entry, settings);
    None
}

pub(crate) fn eligible(settings: &Settings) -> bool {
    #[cfg(windows)]
    return windows::selected(settings).is_ok();
    #[cfg(not(windows))]
    {
        let _ = settings;
        false
    }
}

pub(crate) async fn apply(
    settings: &Settings,
    installed: String,
    latest: String,
) -> Result<String> {
    #[cfg(windows)]
    return windows::apply(settings, &installed, &latest).await;
    #[cfg(not(windows))]
    {
        let _ = (settings, installed, latest);
        Err(error("此平台尚不支持在 Pi Air 内切换官方受管版本。"))
    }
}

pub(crate) fn rollback_target(settings: &Settings) -> Option<String> {
    #[cfg(windows)]
    return windows::rollback_target(settings).map(|v| v.to_string());
    #[cfg(not(windows))]
    {
        let _ = settings;
        None
    }
}

pub(crate) async fn rollback(settings: &Settings, expected: String) -> Result<String> {
    #[cfg(windows)]
    return windows::rollback(settings, &expected).await;
    #[cfg(not(windows))]
    {
        let _ = (settings, expected);
        Err(error("此平台尚不支持受管版本回退。"))
    }
}

fn error(message: &str) -> AppError {
    AppError::new("PI_MANAGED_UPDATE", message)
}

pub(crate) fn supported_version(text: &str) -> bool {
    version(text).is_some()
}

fn version(text: &str) -> Option<Version> {
    let version: Version = text.parse().ok()?;
    // 当前官方 Windows 布局按版本号命名目录，仅开放正式、不含构建标识的版本。
    (text.len() <= 32 && version.pre.is_empty() && version.build.is_empty()).then_some(version)
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::{npm_registry, platform};
    use serde_json::Value;
    use std::{
        env, fs,
        io::{Read, Write},
        os::windows::fs::{MetadataExt, OpenOptionsExt},
        path::{Component, PathBuf},
        process::Stdio,
        time::Duration,
    };
    use tokio::{io::AsyncReadExt, process::Command};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    const PACKAGE: &str = "@earendil-works/pi-coding-agent";
    const NPM_ROOT: &str = "node_modules/npm/bin/npm-cli.js";
    const INSTALL_HINT: &str =
        "所选入口不是可验证的 Windows 官方受管安装。请先按迁移指引核对 PowerShell 的 pi。";

    pub(super) struct Install {
        root: PathBuf,
        bin: PathBuf,
        node: PathBuf,
        current: Version,
        pub(super) script: PathBuf,
        // 比较文件身份不能靠版本字符串；切换前复核启动脚本和两个 shim。
        launcher: [String; 3],
    }

    fn plain(path: &Path, directory: bool) -> bool {
        fs::symlink_metadata(path).is_ok_and(|m| {
            m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && if directory { m.is_dir() } else { m.is_file() }
        })
    }

    fn read(path: &Path, limit: usize) -> Option<String> {
        if !plain(path, false) {
            return None;
        }
        let mut text = String::new();
        fs::File::open(path)
            .ok()?
            .take(limit as u64 + 1)
            .read_to_string(&mut text)
            .ok()?;
        (text.len() <= limit).then_some(text)
    }

    fn shell_node() -> Option<PathBuf> {
        env::split_paths(&env::var_os("PATH")?)
            .filter(|p| p.is_absolute())
            .map(|p| p.join("node.exe"))
            .find(|p| p.is_file())
    }

    fn package_script(release: &Path, expected: &Version) -> Option<PathBuf> {
        let mut root = release.to_owned();
        if !plain(&root, true) {
            return None;
        }
        for part in ["node_modules", "@earendil-works", "pi-coding-agent"] {
            root.push(part);
            if !plain(&root, true) {
                return None;
            }
        }
        let manifest: Value =
            serde_json::from_str(&read(&root.join("package.json"), 256 * 1024)?).ok()?;
        if manifest["name"].as_str()? != PACKAGE
            || version(manifest["version"].as_str()?).as_ref()? != expected
        {
            return None;
        }
        let bin = manifest["bin"]
            .as_str()
            .or_else(|| manifest["bin"]["pi"].as_str())?;
        let mut parts = Path::new(bin).components().peekable();
        while let Some(part) = parts.next() {
            match part {
                Component::Normal(name) => root.push(name),
                Component::CurDir => continue,
                _ => return None,
            }
            if !plain(&root, parts.peek().is_some()) {
                return None;
            }
        }
        matches!(
            root.extension().and_then(|x| x.to_str()),
            Some("js" | "mjs" | "cjs")
        )
        .then_some(root)
    }

    impl Install {
        pub(super) fn at(entry: &Path, settings: &Settings) -> Result<Self> {
            Self::inspect(entry, settings).ok_or_else(|| error(INSTALL_HINT))
        }

        pub(super) fn inspect(entry: &Path, settings: &Settings) -> Option<Self> {
            if !entry.is_absolute()
                || !["pi.cmd", "pi.ps1", "pi"].iter().any(|name| {
                    entry
                        .file_name()
                        .is_some_and(|n| n.eq_ignore_ascii_case(name))
                })
            {
                return None;
            }
            // 从固定相邻布局推导路径；绝不拿标记中的 path 当写入目标。
            let bin = entry.parent()?;
            let agent = bin.parent()?;
            let root = agent.join("install");
            for dir in [agent, bin, &root, &root.join("releases")] {
                if !plain(dir, true) {
                    return None;
                }
            }
            let marker = read(&root.join("managed-install.json"), 8 * 1024)?;
            let marker: Value = serde_json::from_str(marker.trim_start_matches('\u{feff}')).ok()?;
            if marker["kind"] != "pi-managed-install"
                || marker["schemaVersion"] != 1
                || marker["layout"] != "releases-v1"
                || marker["entrypoint"]["type"] != "script"
            {
                return None;
            }
            let marked = Path::new(marker["entrypoint"]["path"].as_str()?);
            let cmd_path = bin.join("pi.cmd");
            if !marked.is_absolute()
                || marked.canonicalize().ok()? != cmd_path.canonicalize().ok()?
            {
                return None;
            }
            let cmd = read(&cmd_path, 8 * 1024)?;
            let ps1 = read(&bin.join("pi.ps1"), 8 * 1024)?;
            let js = read(&bin.join("pi-launcher.js"), 16 * 1024)?;
            if !cmd.contains("pi-launcher.js")
                || !ps1.contains("pi-launcher.js")
                || !js.contains("\"current-version\"")
                || !js.contains(PACKAGE)
                || !js.contains("PI_MANAGED_INSTALL_ROOT: installRoot")
            {
                return None;
            }
            let standalone = cmd.contains("%LOCALAPPDATA%\\pi-node\\current\\node.exe");
            if standalone != ps1.contains("pi-node/current/node.exe") {
                return None;
            }
            let node = standalone
                .then(|| {
                    env::var_os("LOCALAPPDATA")
                        .map(|p| PathBuf::from(p).join("pi-node/current/node.exe"))
                })
                .flatten()
                .filter(|p| p.is_file())
                .or_else(shell_node)?;
            if !settings.runtime_path.is_empty()
                && Path::new(&settings.runtime_path).canonicalize().ok()?
                    != node.canonicalize().ok()?
            {
                return None;
            }
            let current = version(read(&root.join("current-version"), 64)?.trim())?;
            let script =
                package_script(&root.join("releases").join(current.to_string()), &current)?;
            Some(Self {
                root,
                bin: bin.to_owned(),
                node,
                current,
                script,
                launcher: [cmd, ps1, js],
            })
        }

        pub(super) fn spec(&self, script: PathBuf) -> LaunchSpec {
            LaunchSpec {
                executable: self.node.to_string_lossy().into_owned(),
                args: vec![script.to_string_lossy().into_owned()],
            }
        }
    }

    pub(super) fn selected(settings: &Settings) -> Result<Install> {
        let (entry, spec) = platform::discover_entry(settings)?;
        let install = Install::at(&entry, settings)?;
        if spec.args.first().map(Path::new) != Some(install.script.as_path()) {
            return Err(error(INSTALL_HINT));
        }
        // 只按继承的 PATH 核对 Windows 常见文件入口，无法验证用户 shell 的别名/函数。
        let first = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|dir| dir.is_absolute())
            .find(|dir| {
                ["pi.ps1", "pi.cmd", "pi.exe", "pi.bat", "pi.com"]
                    .iter()
                    .any(|name| dir.join(name).is_file())
            });
        if first.as_ref().and_then(|dir| dir.canonicalize().ok()) != install.bin.canonicalize().ok()
            || ["pi.exe", "pi.bat", "pi.com"]
                .iter()
                .any(|name| install.bin.join(name).is_file())
            || !install.node.with_file_name(NPM_ROOT).is_file()
        {
            return Err(error(
                "请确认官方受管入口在 PATH 中优先，且对应 Node 安装包含 npm。",
            ));
        }
        Ok(install)
    }

    /// 只从官方固定 HTTPS 端点取得精确版本的两个文档，不接受调用方的 URL。
    async fn artifact(
        client: &reqwest::Client,
        target: &Version,
        name: &str,
        bound: usize,
    ) -> Result<Value> {
        let url = reqwest::Url::parse(&format!(
            "https://pi.dev/api/installer/releases/{target}/{name}"
        ))
        .expect("fixed release path and semver");
        npm_registry::fetch(client, url, bound)
            .await?
            .ok_or_else(|| error("官方安装源没有返回目标版本。"))
    }

    // 有些官方第一方条目没有 SRI；只接受同版本的官方 scope 固定 tarball URL。
    fn official_tarball(path: &str, entry: &Value, target: &str) -> bool {
        let Some(name) = path.strip_prefix("node_modules/@earendil-works/") else {
            return false;
        };
        !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && entry["version"] == target
            && entry["resolved"]
                == format!(
                    "https://registry.npmjs.org/@earendil-works/{name}/-/{name}-{target}.tgz"
                )
    }

    fn validate(pkg: &Value, lock: &Value, target: &Version) -> bool {
        let target = target.to_string();
        let Some(packages) = lock["packages"].as_object() else {
            return false;
        };
        pkg["name"] == "@earendil-works/pi-coding-agent-install"
            && pkg["version"] == target
            && pkg["private"] == true
            && pkg["dependencies"]
                .as_object()
                .is_some_and(|d| d.len() == 1 && d.get(PACKAGE).is_some_and(|v| v == &target))
            && lock["lockfileVersion"] == 3
            && lock["version"] == target
            && packages
                .get("")
                .is_some_and(|root| root["dependencies"] == pkg["dependencies"])
            && packages
                .get(&format!("node_modules/{PACKAGE}"))
                .is_some_and(|entry| entry["version"] == target)
            && packages.iter().all(|(path, entry)| {
                path.is_empty() || {
                    path.starts_with("node_modules/")
                        && !path.contains(['\\', ':'])
                        && path
                            .split('/')
                            .all(|part| !part.is_empty() && part != "." && part != "..")
                        && entry.get("link").is_none()
                        && (entry["integrity"]
                            .as_str()
                            .is_some_and(|s| s.starts_with("sha512-"))
                            || official_tarball(path, entry, &target))
                        && entry["resolved"]
                            .as_str()
                            .and_then(|s| reqwest::Url::parse(s).ok())
                            .is_some_and(|url| {
                                url.scheme() == "https"
                                    && url.host_str() == Some("registry.npmjs.org")
                                    && url.port().is_none()
                                    && url.username().is_empty()
                                    && url.password().is_none()
                                    && url.query().is_none()
                                    && url.fragment().is_none()
                            })
                }
            })
    }

    /// 不继承 npm/Node/Pi 配置；脚本、缓存、工作目录及用户目录只指向准备区。
    fn isolated(install: &Install, scratch: &Path) -> Command {
        let mut command = Command::new(&install.node);
        command
            .env_clear()
            .current_dir(scratch)
            .kill_on_drop(true)
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for key in ["SystemRoot", "SystemDrive", "windir", "ComSpec"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command.env("PATH", install.node.parent().unwrap());
        for key in [
            "TEMP",
            "TMP",
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "PI_CODING_AGENT_DIR",
        ] {
            command.env(key, scratch);
        }
        command
    }

    /// 限时只作用于隔离准备/探测；指针切换在无 await 的短临界区完成。
    async fn run(command: &mut Command, timeout: Duration) -> Result<String> {
        let mut child = command
            .spawn()
            .map_err(|_| error("无法启动受管更新所需的 Node 进程。"))?;
        let tree = match platform::ProcessTree::attach(&child) {
            Ok(tree) => tree,
            Err(_) => {
                let _ = child.kill().await;
                return Err(error("无法隔离更新进程。"));
            }
        };
        let mut out = child
            .stdout
            .take()
            .ok_or_else(|| error("无法读取更新进程状态。"))?;
        let result = tokio::time::timeout(timeout, async {
            let mut sample = Vec::new();
            (&mut out).take(4097).read_to_end(&mut sample).await?;
            if sample.len() > 4096 {
                return Ok(None);
            }
            let status = child.wait().await?;
            Ok::<_, std::io::Error>(status.success().then_some(sample))
        })
        .await;
        drop(tree);
        // Windows Job 终止后尽量等待直接子进程退出，再返回并释放临时工作区。
        if !matches!(result, Ok(Ok(Some(_)))) {
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
        match result {
            Ok(Ok(Some(sample))) => Ok(String::from_utf8_lossy(&sample).trim().to_owned()),
            Err(_) => Err(error("受管准备或启动检查超时；Pi Air 未切换当前版本。")),
            _ => Err(error("受管准备或启动检查失败；Pi Air 未切换当前版本。")),
        }
    }

    async fn probe(
        install: &Install,
        script: &Path,
        scratch: &Path,
        expected: &Version,
    ) -> Result<()> {
        let text = run(
            isolated(install, scratch)
                .arg(script)
                .args(["--offline", "--version"]),
            Duration::from_secs(15),
        )
        .await?;
        if version(&text).as_ref() != Some(expected) {
            return Err(error(
                "Pi 启动报告的版本不符合预期；Pi Air 未切换当前版本。",
            ));
        }
        Ok(())
    }

    fn write_version(root: &Path, file: &str, target: &Version) -> Result<()> {
        let mut next = tempfile::NamedTempFile::new_in(root)?;
        writeln!(next, "{target}")?;
        next.as_file().sync_all()?;
        next.persist(root.join(file))
            .map_err(|_| error("无法写入受管版本状态，未改写终端入口。"))?;
        Ok(())
    }

    fn record(current: &Version) -> String {
        format!("pi-air-previous-{current}")
    }

    fn previous(install: &Install) -> Option<Version> {
        let previous = version(read(&install.root.join(record(&install.current)), 64)?.trim())?;
        if previous >= install.current {
            return None;
        }
        package_script(
            &install.root.join("releases").join(previous.to_string()),
            &previous,
        )?;
        Some(previous)
    }

    pub(super) fn rollback_target(settings: &Settings) -> Option<Version> {
        previous(&selected(settings).ok()?)
    }

    pub(super) async fn rollback(settings: &Settings, expected: &str) -> Result<String> {
        let install = selected(settings)?;
        let _lease = lease(&install)?;
        let target = previous(&install)
            .filter(|v| v.to_string() == expected)
            .ok_or_else(|| error("找不到与本次确认匹配的可回退版本，请重新检测。"))?;
        let script = package_script(
            &install.root.join("releases").join(target.to_string()),
            &target,
        )
        .ok_or_else(|| error("保留的版本不完整，未切换。"))?;
        let work = tempfile::Builder::new()
            .prefix("pi-air-check-")
            .tempdir_in(&install.root)?;
        probe(&install, &script, work.path(), &target).await?;
        let _guard = DirectoryLock::new(&install.root.join("update.lock"))?;
        let now = selected(settings)?;
        if !same_install(&install, &now)? || previous(&now).as_ref() != Some(&target) {
            return Err(error("回退期间原安装发生变化，未切换。"));
        }
        write_version(&install.root, "current-version", &target)?;
        Ok(format!("已切换回 Pi {target}。已有会话不会重启。"))
    }

    fn same_install(install: &Install, now: &Install) -> Result<bool> {
        Ok(now.current == install.current
            && now.root.canonicalize()? == install.root.canonicalize()?
            && now.node == install.node
            && now.launcher == install.launcher)
    }

    fn lease(install: &Install) -> Result<fs::File> {
        let lock = install.root.join("pi-air-update.lock");
        if lock.exists() && !plain(&lock, false) {
            return Err(error("受管更新锁不是普通文件。"));
        }
        // 同一用户的多个实例共享独占句柄；Windows 在退出时释放，不依赖 PID。
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&lock)
            .map_err(|_| error("已有更新任务，或受管目录不可写。"))
    }

    pub(super) async fn apply(
        settings: &Settings,
        installed: &str,
        latest: &str,
    ) -> Result<String> {
        let before = version(installed).ok_or_else(|| error("当前版本无效，请重新检查。"))?;
        let target = version(latest)
            .filter(|v| *v > before)
            .ok_or_else(|| error("目标版本无效，请重新检查。"))?;
        if env::var_os("PI_OFFLINE").is_some_and(|v| !v.is_empty()) {
            return Err(error("当前处于离线模式，未开始更新。"));
        }
        let install = selected(settings)?;
        if install.current != before {
            return Err(error("当前版本已变化，请重新检查更新。"));
        }
        let _lease = lease(&install)?;
        if fs::symlink_metadata(install.root.join("update.lock")).is_ok() {
            return Err(error("官方更新锁仍存在，请先确认原工具已结束。"));
        }
        let client = npm_registry::client()?;
        let (pkg, lock) = tokio::try_join!(
            artifact(&client, &target, "package.json", 64 * 1024),
            artifact(&client, &target, "package-lock.json", 4 * 1024 * 1024)
        )?;
        if !validate(&pkg, &lock, &target) {
            return Err(error("官方受管发布材料与预期格式不符，未执行安装。"));
        }
        // 官方清理只碰 staging/update-* 和版本名目录；准备区与任何生效版本独立。
        let work = tempfile::Builder::new()
            .prefix("pi-air-stage-")
            .tempdir_in(&install.root)?;
        let scratch = work.path().join("scratch");
        let prepared = work.path().join("release");
        fs::create_dir(&scratch)?;
        fs::create_dir(&prepared)?;
        probe(&install, &install.script, &scratch, &before).await?;
        let release = install.root.join("releases").join(target.to_string());
        if fs::symlink_metadata(&release).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            fs::write(
                prepared.join("package.json"),
                serde_json::to_vec(&pkg).map_err(|_| error("无法准备发布清单。"))?,
            )?;
            fs::write(
                prepared.join("package-lock.json"),
                serde_json::to_vec(&lock).map_err(|_| error("无法准备发布锁文件。"))?,
            )?;
            let config = scratch.join("empty.npmrc");
            fs::write(&config, "")?;
            let global_config = scratch.join("global.npmrc");
            fs::write(&global_config, "")?;
            run(
                isolated(&install, &scratch)
                    .current_dir(&prepared)
                    .arg(install.node.with_file_name(NPM_ROOT))
                    .args([
                        "ci",
                        "--global=false",
                        "--ignore-scripts",
                        "--omit=dev",
                        "--include=optional",
                        "--no-fund",
                        "--no-audit",
                        "--progress=false",
                        "--loglevel=error",
                        "--registry=https://registry.npmjs.org/",
                        "--fetch-retries=1",
                        "--fetch-timeout=60000",
                        "--prefix",
                    ])
                    .arg(&prepared)
                    .arg("--userconfig")
                    .arg(&config)
                    .arg("--globalconfig")
                    .arg(&global_config)
                    .arg("--cache")
                    .arg(scratch.join("cache")),
                Duration::from_secs(480),
            )
            .await?;
        }
        // 与官方 updater 的 proper-lockfile 使用同一个短期目录锁。只在锁内发布及切换；
        // 不清理其他实例的锁，且补做指针比较，避免覆盖外部刚完成的升级。
        let official = install.root.join("update.lock");
        if prepared.join("node_modules").is_dir() {
            let script = package_script(&prepared, &target)
                .ok_or_else(|| error("新版本包不完整；当前版本未切换。"))?;
            probe(&install, &script, &scratch, &target).await?;
            // 目标目录由验证后的准备区晋升。即使此后被中断，当前指针仍是旧版。
            let guard = DirectoryLock::new(&official)?;
            if fs::symlink_metadata(&release)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                fs::rename(&prepared, &release).map_err(|_| error("无法发布已准备的新版本。"))?;
            }
            drop(guard);
        }
        let local_lock = read(&release.join("package-lock.json"), 4 * 1024 * 1024)
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        if local_lock.as_ref() != Some(&lock) {
            return Err(error("同名版本的发布锁文件不符，未覆盖已有文件。"));
        }
        let script = package_script(&release, &target)
            .ok_or_else(|| error("目标目录不完整，未切换当前版本。"))?;
        probe(&install, &script, &scratch, &target).await?;
        let _guard = DirectoryLock::new(&official)?;
        let now = selected(settings)?;
        if !same_install(&install, &now)?
            || package_script(&release, &target).as_ref() != Some(&script)
        {
            return Err(error("更新期间入口或版本已变化；未覆盖外部改动。"));
        }
        // 先记录可回退版本，再切指针；异常中断时只有活动版本对应的记录可读。
        write_version(&install.root, &record(&target), &before)?;
        write_version(&install.root, "current-version", &target)?;
        Ok(format!("已切换到 Pi {target}，保留了 Pi {before}。下次启动 Pi 将使用新版本，已有会话不会重启。"))
    }

    struct DirectoryLock(PathBuf);
    impl DirectoryLock {
        fn new(path: &Path) -> Result<Self> {
            fs::create_dir(path).map_err(|_| error("原安装工具可能正在修改版本，请稍后重试。"))?;
            Ok(Self(path.to_owned()))
        }
    }
    impl Drop for DirectoryLock {
        fn drop(&mut self) {
            let _ = fs::remove_dir(&self.0);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        fn fake_release(root: &Path, version: &str) -> PathBuf {
            let dir = root
                .join("releases")
                .join(version)
                .join("node_modules")
                .join(PACKAGE);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("package.json"),
                json!({"name": PACKAGE, "version": version, "bin": {"pi": "cli.js"}}).to_string(),
            )
            .unwrap();
            let script = dir.join("cli.js");
            fs::write(&script, format!("console.log('{version}')")).unwrap();
            script
        }

        #[test]
        fn pointer_commit_keeps_old_files_entry_and_local_rollback() {
            let temp = tempfile::Builder::new()
                .prefix("中文 路径 ")
                .tempdir()
                .unwrap();
            let root = temp.path();
            let bin = root.join("bin");
            fs::create_dir(&bin).unwrap();
            let ps1 = bin.join("pi.ps1");
            fs::write(&ps1, "stable shim").unwrap();
            let old_script = fake_release(root, "1.2.3");
            let new_script = fake_release(root, "1.2.4");
            let old = version("1.2.3").unwrap();
            let new = version("1.2.4").unwrap();
            write_version(root, "current-version", &old).unwrap();
            // 模拟准备成功但提交前退出：旧指针仍是唯一生效状态。
            write_version(root, &record(&new), &old).unwrap();
            assert_eq!(
                read(&root.join("current-version"), 64).unwrap().trim(),
                "1.2.3"
            );
            assert_eq!(
                package_script(&root.join("releases/1.2.4"), &new),
                Some(new_script.clone())
            );
            write_version(root, "current-version", &new).unwrap();
            let install = Install {
                root: root.to_owned(),
                bin,
                node: root.join("node.exe"),
                current: new,
                script: new_script.clone(),
                launcher: Default::default(),
            };
            assert_eq!(previous(&install), Some(old.clone()));
            write_version(root, "current-version", &old).unwrap();
            assert!(old_script.is_file() && new_script.is_file());
            assert_eq!(fs::read_to_string(ps1).unwrap(), "stable shim");
        }

        #[test]
        fn lock_and_manifest_fail_closed() {
            let temp = tempfile::tempdir().unwrap();
            let official = temp.path().join("update.lock");
            let guard = DirectoryLock::new(&official).unwrap();
            assert!(DirectoryLock::new(&official).is_err());
            drop(guard);
            assert!(!official.exists());
            let target = version("1.12.0").unwrap();
            assert!(version("../1.12.0").is_none());
            let dependencies = json!({PACKAGE: "1.12.0"});
            let package = json!({"name": "@earendil-works/pi-coding-agent-install", "version": "1.12.0", "private": true, "dependencies": dependencies});
            let index = format!("node_modules/{PACKAGE}");
            let mut lock = json!({"version":"1.12.0", "lockfileVersion": 3, "packages": {"": {"dependencies": dependencies}, (index.clone()): {"version":"1.12.0", "resolved": "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.12.0.tgz"}}});
            assert!(validate(&package, &lock, &target));
            lock["packages"][&index]["resolved"] = json!("file:../../outside.tgz");
            assert!(!validate(&package, &lock, &target));
        }
    }
}
