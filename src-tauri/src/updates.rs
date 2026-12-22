//! 检测只读取版本和公开元数据，安装交由用户明确触发的 Pi CLI 操作。
use crate::{
    model_config, npm_registry, platform, plugin_commands, plugins,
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

async fn installed_pi(settings: &Settings) -> Result<Version> {
    platform::version(settings).await?["version"]
        .as_str()
        .and_then(|value| value.trim().trim_start_matches('v').parse().ok())
        .ok_or_else(|| fail("无法识别当前 Pi 版本"))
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
    }))
}

async fn check_pi(settings: &Settings, client: &reqwest::Client) -> Result<Option<Update>> {
    let installed = installed_pi(settings).await?;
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
    update(None, "Pi".into(), installed, latest.trim())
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

pub async fn apply(
    settings: &Settings,
    home: &Path,
    project: Option<&Path>,
    source: Option<String>,
    latest: String,
) -> Result<String> {
    if offline() {
        return Err(fail("Pi 当前处于离线模式，无法更新"));
    }
    let expected: Version = latest
        .parse()
        .map_err(|_| fail("更新版本无效，请重新检测"))?;
    let dir = directory(home, project)?;
    let probe = || async {
        if let Some(source) = source.as_ref() {
            let (name, _) = npm_target(source).ok_or_else(|| fail("此插件来源不支持版本更新"))?;
            installed_npm(&dir, name)?.ok_or_else(|| fail("未找到插件的已安装版本"))
        } else if project.is_some() {
            Err(fail("Pi 本体只能从全局范围更新"))
        } else {
            installed_pi(settings).await
        }
    };
    if let Some(source) = source.as_ref() {
        if !plugins::package_sources(&dir)?.contains(source) {
            return Err(fail("插件配置已变化，请重新检测"));
        }
    }
    if probe().await?.cmp_precedence(&expected).is_lt() {
        // 检查后镜像可能尚未同步或已不可用，执行前按用户确认的版本重新选源。
        let registry = if let Some((name, tag)) = source.as_deref().and_then(npm_target) {
            Some(
                resolve_package(&npm_registry::client()?, name, tag, &expected)
                    .await?
                    .0,
            )
        } else {
            None
        };
        plugin_commands::run_with_registry(
            settings,
            home,
            project,
            plugin_commands::Request {
                action: if source.is_some() {
                    "update"
                } else {
                    "update-self"
                }
                .into(),
                source: source.clone().unwrap_or_default(),
            },
            registry,
        )
        .await?;
    }
    // CLI 可能因信任、离线或 registry 缓存没有安装目标版本，必须复核磁盘。
    let current = probe().await?;
    if current.cmp_precedence(&expected).is_lt() {
        let target = source.as_deref().unwrap_or("Pi");
        return Err(fail(&format!(
            "{target} 当前版本为 {current}，未达到目标版本 {expected}。请重新检查更新，或在终端核对 Pi 的安装来源和更新结果。"
        )));
    }
    Ok(if source.is_some() {
        format!("插件已更新至 {current}。重新连接 Pi 后生效。")
    } else {
        format!("Pi 已更新至 {current}。重启 Pi Air 后使用新版本。")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
