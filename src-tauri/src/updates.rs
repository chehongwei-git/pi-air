//! 版本发现不写入；官方受管 Pi 和插件分别走独立更新端口。
use crate::{
    managed_pi, model_config, npm_registry, pi_environment, plugin_commands, plugins,
    types::{AppError, Result, Settings},
};
use semver::Version;
use serde::Serialize;
use std::{collections::BTreeSet, path::Path};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    source: Option<String>,
    name: String,
    installed: String,
    latest: String,
    managed: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub items: Vec<Update>,
    warnings: Vec<String>,
}

fn fail(message: &str) -> AppError {
    AppError::new("UPDATE", message)
}

fn offline() -> bool {
    std::env::var_os("PI_OFFLINE").is_some_and(|value| !value.is_empty())
}

fn directory(home: &Path, project: Option<&Path>) -> Result<std::path::PathBuf> {
    match project {
        Some(path) if path.is_absolute() && path.is_dir() => Ok(path.join(".pi")),
        Some(_) => Err(fail("项目目录不可用")),
        None => Ok(model_config::directory(home)),
    }
}

fn npm_target(source: &str) -> Option<(&str, &str)> {
    source.strip_prefix("npm:")?;
    let (name, tag) = npm_registry::spec(source)?;
    (!npm_registry::version(tag)).then_some((name, tag))
}

fn installed_npm(dir: &Path, name: &str) -> Result<Option<Version>> {
    let manifest =
        plugins::document(&dir.join("npm/node_modules").join(name).join("package.json"))?;
    Ok((manifest["name"].as_str() == Some(name))
        .then(|| manifest["version"].as_str()?.parse().ok())
        .flatten())
}

fn update(
    source: Option<String>,
    name: String,
    installed: Version,
    latest: &str,
) -> Result<Option<Update>> {
    let latest: Version = latest.parse().map_err(|_| fail("更新服务返回了无效版本"))?;
    Ok(latest.cmp_precedence(&installed).is_gt().then(|| Update {
        source,
        name,
        installed: installed.to_string(),
        latest: latest.to_string(),
        managed: false,
    }))
}

async fn check_pi(settings: &Settings, client: &reqwest::Client) -> Result<Option<Update>> {
    let value = npm_registry::fetch(
        client,
        reqwest::Url::parse("https://pi.dev/api/latest-version").expect("fixed Pi release URL"),
        64 * 1024,
    )
    .await
    .map_err(|_| fail("无法连接 Pi 更新服务，请稍后重试"))?;
    let latest = value
        .as_ref()
        .and_then(|value| value["version"].as_str())
        .ok_or_else(|| fail("Pi 更新服务未返回版本"))?;
    let settings = settings.clone();
    let (installed, managed) = tokio::task::spawn_blocking(move || {
        (
            pi_environment::declared_version(&settings),
            managed_pi::eligible(&settings),
        )
    })
    .await
    .map_err(|_| fail("Pi 环境检测未完成"))?;
    let installed =
        installed.ok_or_else(|| fail("未能从选中的 Pi 入口核对声明版本。请查看 Pi 环境诊断。"))?;
    let mut item = update(None, "Pi".into(), installed, latest.trim())?;
    if let Some(row) = item.as_mut() {
        row.managed = managed && managed_pi::supported_version(&row.latest);
    }
    Ok(item)
}

/// 国内源能满足最低版本时不访问官方源；只在只读阶段回退，避免重复执行安装脚本。
async fn select_registry<F, Fut>(
    minimum: &Version,
    mut lookup: F,
) -> Option<(&'static str, Version)>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Option<Version>>,
{
    for registry in [npm_registry::MIRROR, npm_registry::REGISTRY] {
        if let Some(version) = lookup(registry).await {
            if !version.cmp_precedence(minimum).is_lt() {
                return Some((registry, version));
            }
        }
    }
    None
}

async fn resolve_package(
    client: &reqwest::Client,
    name: &str,
    tag: &str,
    minimum: &Version,
) -> Result<(&'static str, Version)> {
    select_registry(minimum, |registry| async move {
        npm_registry::detail_with(client, registry, name, tag)
            .await.ok()??.version.parse().ok()
    })
    .await
    .ok_or_else(|| fail(&format!("国内镜像和 npm 官方源均未能确认 {name}@{tag} 可提供 {minimum} 或更高版本，请稍后重新检查")))
}

async fn check_packages(
    home: &Path,
    project: Option<&Path>,
    client: &reqwest::Client,
) -> Result<Report> {
    let dir = directory(home, project)?;
    let sources: BTreeSet<_> = plugins::package_sources(&dir)?.into_iter().collect();
    let mut report = Report::default();
    let mut candidates = vec![];
    for source in sources {
        let Some((name, tag)) = npm_target(&source) else {
            continue;
        };
        match installed_npm(&dir, name) {
            Ok(Some(version)) => {
                candidates.push((source.clone(), name.to_owned(), tag.to_owned(), version))
            }
            Ok(None) => {}
            Err(_) => report
                .warnings
                .push(format!("无法读取 {name} 的已安装版本")),
        }
    }
    // 限制单次查询数量和并发，单个服务失败时仍可显示已查到的更新。
    if candidates.len() > 32 {
        report
            .warnings
            .push("本次仅检查前 32 个可检测的插件".into());
        candidates.truncate(32);
    }
    for batch in candidates.chunks(8) {
        let mut pending = tokio::task::JoinSet::new();
        for (source, name, tag, installed) in batch.iter().cloned() {
            let client = client.clone();
            pending.spawn(async move {
                let result = resolve_package(&client, &name, &tag, &installed)
                    .await
                    .and_then(|(_, latest)| {
                        update(Some(source), name.clone(), installed, &latest.to_string())
                    });
                (name, result)
            });
        }
        while let Some(result) = pending.join_next().await {
            match result {
                Ok((_, Ok(Some(item)))) => report.items.push(item),
                Ok((_, Ok(None))) => {}
                Ok((name, Err(_))) => report.warnings.push(format!("无法查询 {name} 的 npm 版本")),
                Err(_) => report.warnings.push("部分插件检查中断".into()),
            }
        }
    }
    report.items.sort_by(|a, b| a.source.cmp(&b.source));
    report.warnings.sort();
    Ok(report)
}

pub async fn check(settings: &Settings, home: &Path, project: Option<&Path>) -> Result<Report> {
    if offline() {
        return Err(fail("Pi 当前处于离线模式，已跳过更新检查"));
    }
    let client = npm_registry::client()?;
    if project.is_some() {
        return check_packages(home, project, &client).await;
    }
    let (pi, packages) = tokio::join!(
        check_pi(settings, &client),
        check_packages(home, None, &client)
    );
    let mut report = packages.unwrap_or_else(|error| Report {
        items: vec![],
        warnings: vec![error.message],
    });
    match pi {
        Ok(Some(item)) => report.items.insert(0, item),
        Ok(None) => {}
        Err(error) => report.warnings.push(error.message),
    }
    Ok(report)
}

/// 旧客户端仍可能提交 source=null。必须在获取锁、读取配置或起进程之前拒绝。
pub(crate) fn require_plugin_source(source: Option<String>) -> Result<String> {
    source.ok_or_else(|| {
        AppError::new(
            "PI_UPDATE_EXTERNAL",
            "Pi Air 未修改 Pi 安装。当前不支持安全的自动更新，请打开 Pi 环境诊断。",
        )
    })
}

pub async fn apply(
    settings: &Settings,
    home: &Path,
    project: Option<&Path>,
    source: String,
    latest: String,
) -> Result<String> {
    if offline() {
        return Err(fail("Pi 当前处于离线模式，无法更新"));
    }
    let expected: Version = latest
        .parse()
        .map_err(|_| fail("更新版本无效，请重新检测"))?;
    let dir = directory(home, project)?;
    let (name, tag) = npm_target(&source).ok_or_else(|| fail("此插件来源不支持版本更新"))?;
    let probe = || installed_npm(&dir, name)?.ok_or_else(|| fail("未找到插件的已安装版本"));
    if !plugins::package_sources(&dir)?.contains(&source) {
        return Err(fail("插件配置已变化，请重新检测"));
    }
    if probe()?.cmp_precedence(&expected).is_lt() {
        // 检查后镜像可能尚未同步或已不可用，执行前按用户确认的版本重新选源。
        let (registry, _) = resolve_package(&npm_registry::client()?, name, tag, &expected).await?;
        plugin_commands::run_with_registry(
            settings,
            home,
            project,
            plugin_commands::Request {
                action: "update".into(),
                source: source.clone(),
            },
            Some(registry),
        )
        .await?;
    }
    // CLI 可能因信任、离线或 registry 缓存没有安装目标版本，必须复核磁盘。
    let current = probe()?;
    if current.cmp_precedence(&expected).is_lt() {
        return Err(fail(&format!(
            "{source} 当前版本为 {current}，未达到目标版本 {expected}。请重新检查插件安装结果。"
        )));
    }
    Ok(format!("插件已更新至 {current}。重新连接 Pi 后生效。"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_self_update_routes_never_run_the_installer() {
        let temp = tempfile::tempdir().unwrap();
        let shim = temp
            .path()
            .join(if cfg!(windows) { "pi.cmd" } else { "pi" });
        let sibling = temp.path().join("other-package");
        let session = temp.path().join("session.jsonl");
        // 旧入口的内容是破坏性安装夹具：若误放行并运行，它会移走自身再阻塞。
        let script = if cfg!(windows) {
            "@move \"%~f0\" \"%~f0.retired\"\r\n@ping -n 10 127.0.0.1 >nul"
        } else {
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; exit 0; fi\nmv \"$0\" \"$0.retired\"\nsleep 10"
        };
        std::fs::write(&shim, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        std::fs::write(&sibling, "package-data").unwrap();
        std::fs::write(&session, "session-data").unwrap();
        let settings = Settings {
            pi_path: shim.to_string_lossy().into_owned(),
            ..Settings::default()
        };
        assert_eq!(
            require_plugin_source(None).unwrap_err().code,
            "PI_UPDATE_EXTERNAL"
        );
        for project in [None, Some(temp.path())] {
            for (action, source) in [("update-self", ""), ("update", "--self")] {
                let error = plugin_commands::run(
                    &settings,
                    temp.path(),
                    project,
                    plugin_commands::Request {
                        action: action.into(),
                        source: source.into(),
                    },
                )
                .await
                .unwrap_err();
                assert_eq!(
                    error.code,
                    if action == "update-self" {
                        "PLUGIN_ACTION"
                    } else {
                        "PLUGIN_SOURCE"
                    }
                );
            }
        }
        #[cfg(unix)]
        assert_eq!(
            crate::platform::version(&settings).await.unwrap()["version"],
            "1.2.3"
        );
        assert_eq!(std::fs::read_to_string(shim).unwrap(), script);
        assert_eq!(std::fs::read_to_string(sibling).unwrap(), "package-data");
        assert_eq!(std::fs::read_to_string(session).unwrap(), "session-data");
    }

    #[tokio::test]
    async fn mirror_first_and_fallback_only_when_needed() {
        use npm_registry::{MIRROR, REGISTRY};
        let target = Version::new(0, 1, 5);
        for (mirror, official, chosen, calls) in [
            (Some(5), None, Some(MIRROR), vec![MIRROR]),
            (Some(6), Some(7), Some(MIRROR), vec![MIRROR]),
            (Some(4), Some(5), Some(REGISTRY), vec![MIRROR, REGISTRY]),
            (None, Some(5), Some(REGISTRY), vec![MIRROR, REGISTRY]),
            (Some(4), None, None, vec![MIRROR, REGISTRY]),
            (None, None, None, vec![MIRROR, REGISTRY]),
        ] {
            let mut seen = vec![];
            let result = select_registry(&target, |registry| {
                seen.push(registry);
                let patch = if registry == MIRROR { mirror } else { official };
                std::future::ready(patch.map(|p| Version::new(0, 1, p)))
            })
            .await;
            assert_eq!(result.map(|(registry, _)| registry), chosen);
            assert_eq!(seen, calls);
        }
    }

    #[test]
    fn only_floating_npm_tags_are_checked() {
        assert_eq!(
            npm_target("npm:@scope/tool"),
            Some(("@scope/tool", "latest"))
        );
        assert_eq!(npm_target("npm:tool@next"), Some(("tool", "next")));
        for source in [
            "npm:tool@1.2.3",
            "npm:tool@^1.2.3",
            "npm:../tool",
            "./tool",
            "git:github.com/a/tool",
        ] {
            assert_eq!(npm_target(source), None, "{source}");
        }
    }

    #[test]
    fn only_newer_versions_are_reported() {
        let compare = |current: &str, latest: &str| {
            update(None, "Pi".into(), current.parse().unwrap(), latest)
        };
        assert!(compare("1.9.0", "1.10.0").unwrap().is_some());
        assert!(compare("1.2.3-rc.2", "1.2.3").unwrap().is_some());
        assert!(compare("1.2.3", "1.2.3-rc.2").unwrap().is_none());
        assert!(compare("1.2.3+build.1", "1.2.3+build.2").unwrap().is_none());
        assert!(compare("1.2.3", "invalid").is_err());
    }
}
