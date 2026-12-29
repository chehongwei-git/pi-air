//! 应用服务入口：Tauri 命令只表达业务意图；平台与协议实现不泄漏到 UI。
mod clipboard_files;
mod diagnostics;
mod file_import;
mod file_preview;
mod history;
mod images;
mod managed_pi;
mod model_config;
mod model_discovery;
mod new_session;
mod npm_registry;
mod pi_environment;
mod platform;
mod project_commands;
mod project_merge;
mod projects;
use project_commands::{
    browse_project_directories, cancel_project_merge, merge_projects, preview_project_merge,
    refresh_project_locations,
};
mod plugin_commands;
mod plugins;
mod rpc;
mod runtime;
mod session_export;
mod settings;
mod storage;
mod supervisor;
mod text_presentation;
mod tool;
mod types;
mod updates;

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{ipc::Channel, Manager, State};
use tokio::sync::Mutex as AsyncMutex;
use types::*;

/// connect/disconnect gate 保护生命周期，不持有普通锁跨 await。
struct AppState {
    config_dir: PathBuf,
    settings: Mutex<Settings>,
    catalog: Mutex<history::Catalog>,
    runtimes: Arc<supervisor::Supervisor>,
    sessions: Mutex<HashMap<String, String>>,
    lifecycle: AsyncMutex<()>,
    drops: Mutex<file_import::Drops>,
    file_reads: AsyncMutex<()>,
    plugin_operations: AsyncMutex<()>,
    project_operations: AsyncMutex<()>,
    project_watch: Mutex<Option<projects::ProjectWatch>>,
}
impl AppState {
    /// 克隆句柄后立即释放锁，让响应和停止可并发进入 actor。
    async fn handle(&self, id: &str) -> Result<runtime::Handle> {
        self.runtimes.handle(id)
    }
    /// 配置快照不包含任何凭据，普通互斥锁只用于短暂内存读取。
    fn config(&self) -> Result<Settings> {
        self.settings
            .lock()
            .map(|s| s.clone())
            .map_err(|_| AppError::new("LOCK", "配置锁异常"))
    }
}

/// 任务启动前的最后检查，避免监听尚未送达时使用失效路径。
fn ensure_project_available(settings: &Settings, project: &str) -> Result<()> {
    if let Some(record) = projects::record(settings, project) {
        let location = projects::inspect(record);
        if location.state != "available" {
            return Err(AppError::new("PROJECT_UNAVAILABLE", location.message));
        }
    }
    Ok(())
}

/// 返回应用配置，不隐式启动 Pi。
#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Result<Settings> {
    state.config()
}
/// 保存设置后下次连接生效；当前 Agent 环境不被运行中修改。
#[tauri::command]
fn save_settings(state: State<'_, AppState>, mut settings: Settings) -> Result<()> {
    let mut stored = state
        .settings
        .lock()
        .map_err(|_| AppError::new("LOCK", "配置锁异常"))?;
    if settings.project_revision != stored.project_revision {
        return Err(AppError::new(
            "PROJECT_REVISION",
            "项目目录已更新，请重新读取设置后保存",
        ));
    }
    // 项目注册表只能经专用迁移接口修改，旧设置表单不能抹掉目录关联。
    settings.projects = stored.projects.clone();
    settings::save(&state.config_dir, &settings)?;
    *stored = settings.clone();
    state
        .runtimes
        .set_limit(settings.max_concurrent_tasks as usize);
    Ok(())
}
/// 显式版本探测，无项目时可在设置中运行，不创建会话。
#[tauri::command]
async fn detect_pi(state: State<'_, AppState>, settings: Option<Settings>) -> Result<Value> {
    platform::version(&settings.unwrap_or(state.config()?)).await
}
/// 页面同步只影响缓存资格；业务调度和 Actor 共同确认是否可复用。
#[tauri::command]
async fn sync_process_pool(
    state: State<'_, AppState>,
    revision: u64,
    selected: String,
    eligible: Vec<String>,
) -> Result<()> {
    state
        .runtimes
        .sync_pool(revision, selected, eligible, &state.config()?)
        .await
}
/// 获取会话租约，物理进程可从全局空闲池复用。
#[tauri::command]
async fn connect_pi(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    project: String,
    channel: Channel<Value>,
    session_path: Option<String>,
) -> Result<Value> {
    // 未指定项目时使用系统用户目录，绝不继承应用安装目录。
    let project = if project.is_empty() {
        app.path()
            .home_dir()
            .map_err(|error| AppError::new("HOME", error.to_string()))?
            .to_string_lossy()
            .into_owned()
    } else {
        project
    };
    let _gate = state.lifecycle.lock().await;
    let settings = state.config()?;
    ensure_project_available(&settings, &project)?;
    if let Some(path) = session_path.clone() {
        let cwd = tokio::task::spawn_blocking(move || history::session_cwd(&path))
            .await
            .map_err(|_| AppError::new("SESSION_HEADER", "读取会话头失败"))??;
        let effective =
            projects::session_project(&settings, session_path.as_deref().unwrap(), &cwd);
        if session_identity(effective)? != session_identity(&project)? {
            return Err(AppError::new(
                "PROJECT_MISMATCH",
                "历史会话不属于所选项目，请刷新侧栏",
            ));
        }
    }
    let detected = platform::version(&settings).await?;
    if let Some(path) = &session_path {
        let key = session_identity(path)?;
        let existing = state.sessions.lock().unwrap().get(&key).cloned();
        if let Some(id) = existing {
            if state.runtimes.is_queued(&id)
                || state.runtimes.is_running(&id)
                || state.runtimes.handle(&id).is_ok_and(|handle| {
                    handle.lifecycle.borrow().state != runtime::Lifecycle::Stopped
                })
            {
                return Err(AppError::new("SESSION_OPEN", "该会话已在本窗口中打开"));
            }
            // 崩溃实例不再拥有写权限，清除身份映射以允许显式恢复。
            state.runtimes.remove(&id);
            state.sessions.lock().unwrap().remove(&key);
        }
    }
    // 跨项目复用在真实 Pi 集成测试覆盖后按精确版本开放。
    let cross_project = detected["version"]
        .as_str()
        .is_some_and(|v| v.trim() == "1.5.0");
    let (handle, snapshot, reused) = state
        .runtimes
        .acquire(
            &settings,
            &project,
            session_path.as_deref(),
            channel,
            None,
            cross_project,
        )
        .await?;
    if let Some(path) = snapshot["sessionFile"].as_str() {
        state
            .sessions
            .lock()
            .unwrap()
            .insert(session_identity(path)?, handle.id.clone());
    }
    Ok(
        json!({"runtimeId":handle.id,"leaseId":handle.id,"processId":handle.process_id,"acquisition":if reused { "switched" } else { "started" },"project":project,"snapshot":snapshot,"version":detected["version"],"verified":detected["verified"]}),
    )
}
/// 定向关闭一个运行时，其他项目和会话继续执行。
#[tauri::command]
async fn disconnect_pi(
    state: State<'_, AppState>,
    runtime_id: String,
    force: Option<bool>,
) -> Result<()> {
    let _gate = state.lifecycle.lock().await;
    if let Ok(handle) = state.runtimes.handle(&runtime_id) {
        handle.close(force.unwrap_or(false)).await?;
    }
    state.runtimes.remove(&runtime_id);
    state
        .sessions
        .lock()
        .unwrap()
        .retain(|_, runtime| runtime != &runtime_id);
    state
        .runtimes
        .set_limit(state.config()?.max_concurrent_tasks as usize);
    Ok(())
}
/// 文件存在时使用规范路径；Windows 忽略大小写与分隔符别名。
fn session_identity(path: &str) -> Result<String> {
    let path = PathBuf::from(path);
    let absolute = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()?.join(path)
    };
    let key = std::fs::canonicalize(&absolute)
        .unwrap_or(absolute)
        .to_string_lossy()
        .into_owned();
    #[cfg(windows)]
    let key = {
        let normalized = key.replace('\\', "/").to_lowercase();
        normalized
            .strip_prefix("//?/unc/")
            .map(|unc| format!("//{unc}"))
            .unwrap_or_else(|| normalized.trim_start_matches("//?/").to_owned())
    };
    Ok(key)
}
/// 新会话只在领取执行名额后启动；提交时快照模型和图片，不读取任意文件。
#[tauri::command]
async fn submit_new_task(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    request: NewTaskRequest,
    channel: Channel<Value>,
) -> Result<Value> {
    let NewTaskRequest {
        project,
        submission_id,
        action,
        model,
        thinking,
    } = request;
    if !matches!(action, Action::Prompt { .. }) {
        return Err(AppError::new("TASK", "新会话只接受初始提示词"));
    }
    let project = if project.is_empty() {
        app.path()
            .home_dir()
            .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?
            .to_string_lossy()
            .into_owned()
    } else {
        project
    };
    if !std::path::Path::new(&project).is_dir() {
        return Err(AppError::new("PROJECT", "项目目录不存在"));
    }
    ensure_project_available(&state.config()?, &project)?;
    state.runtimes.submit_new(
        submission_id,
        action,
        supervisor::Launch {
            session_path: None,
            settings: state.config()?,
            project,
            channel,
            model,
            thinking,
        },
    )
}
#[tauri::command]
fn list_activity(state: State<'_, AppState>) -> Vec<supervisor::Activity> {
    state.runtimes.list()
}
#[tauri::command]
fn get_submission(
    state: State<'_, AppState>,
    submission_id: String,
) -> Option<supervisor::Activity> {
    state.runtimes.submission(&submission_id)
}
#[tauri::command]
fn cancel_queued_task(state: State<'_, AppState>, task_id: String) -> Result<()> {
    state.runtimes.cancel(&task_id)
}
#[tauri::command]
fn pause_tasks(state: State<'_, AppState>, paused: bool) {
    state.runtimes.pause(paused);
    if !paused {
        state.runtimes.set_limit(
            state
                .config()
                .map(|s| s.max_concurrent_tasks as usize)
                .unwrap_or(4),
        );
    }
}
#[tauri::command]
async fn exit_app(app: tauri::AppHandle, state: State<'_, AppState>, force: bool) -> Result<()> {
    // 强制退出可越过先前正常关闭的等待，不让同一个生命周期锁屏蔽恢复入口。
    let _gate = if force {
        None
    } else {
        Some(state.lifecycle.lock().await)
    };
    state.runtimes.pause(true);
    state.runtimes.close_all(force).await?;
    app.exit(0);
    Ok(())
}
/// 白名单业务调用；runtimeId 检查防止旧 UI 请求影响新会话。
#[tauri::command]
async fn perform(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    runtime_id: String,
    action: Action,
    submission_id: Option<String>,
) -> Result<Value> {
    if matches!(action, Action::Stop) && state.runtimes.is_running(&runtime_id) {
        state.runtimes.mark_stopping(&runtime_id);
        if state.runtimes.handle(&runtime_id).is_err() {
            return Ok(json!({"steering":[],"followUp":[]}));
        }
    }
    let handle = state.handle(&runtime_id).await?;
    if handle.id != runtime_id {
        return Err(AppError::new("STALE_RUNTIME", "会话连接已更新"));
    }
    if let Some(submission) = &submission_id {
        if let Some(task) = state.runtimes.submission(submission) {
            return Ok(json!({"desktopTask":task.task_id}));
        }
    }
    if let Action::SwitchSession { path } = &action {
        if state
            .sessions
            .lock()
            .unwrap()
            .get(&session_identity(path)?)
            .is_some_and(|owner| owner != &runtime_id)
        {
            return Err(AppError::new(
                "SESSION_OPEN",
                "目标会话已有独立运行实例，请从侧栏打开",
            ));
        }
    }
    if state.runtimes.is_queued(&runtime_id)
        && !matches!(
            action,
            Action::State
                | Action::History { .. }
                | Action::Models
                | Action::ThinkingLevels
                | Action::Commands
                | Action::SessionStats
                | Action::ExtensionResponse { .. }
        )
    {
        return Err(AppError::new("TASK_QUEUED", "会话正在排队，请先取消排队"));
    }
    if matches!(action, Action::Stop) {
        state.runtimes.mark_stopping(&runtime_id);
    }
    if matches!(
        action,
        Action::Prompt { .. }
            | Action::Compact { .. }
            | Action::NavigateTree {
                summarize: true,
                ..
            }
    ) && !state.runtimes.is_running(&runtime_id)
    {
        let submission = submission_id.ok_or_else(|| {
            AppError::new(
                "SUBMISSION_REQUIRED",
                "新任务需要提交标识，请重新打开会话后发送",
            )
        })?;
        return state.runtimes.submit(runtime_id, submission, action);
    }
    if let Action::NewProjectSession { project } = action {
        let project = if project.is_empty() {
            app.path()
                .home_dir()
                .map_err(|error| AppError::new("HOME", error.to_string()))?
                .to_string_lossy()
                .into_owned()
        } else {
            project
        };
        let settings = state.config()?;
        let empty = tokio::task::spawn_blocking(move || {
            new_session::EmptySession::create(&settings, &project)
        })
        .await
        .map_err(|_| AppError::new("SESSION", "创建空白会话失败"))??;
        let result = handle
            .action(Action::SwitchSession {
                path: empty.path.to_string_lossy().into(),
            })
            .await;
        // 超时结果未知时保留文件，避免删掉 Pi 已打开的会话。
        if result
            .as_ref()
            .is_ok_and(|value| value["cancelled"] == true)
        {
            empty.discard_if_empty();
        }
        result
    } else {
        let tracks_session = matches!(action, Action::State);
        let user_action = !matches!(
            action,
            Action::State
                | Action::History { .. }
                | Action::Models
                | Action::ThinkingLevels
                | Action::Commands
                | Action::SessionStats
                | Action::LastAssistant
                | Action::ForkMessages
                | Action::SessionTree
                | Action::ExtensionResponse { .. }
        );
        let result = handle.action(action).await?;
        if user_action {
            state.runtimes.touch(&runtime_id);
        }
        if tracks_session {
            if let Some(path) = result["sessionFile"].as_str() {
                let key = session_identity(path)?;
                let mut sessions = state.sessions.lock().unwrap();
                if sessions.get(&key).is_some_and(|owner| {
                    owner != &runtime_id && state.runtimes.handle(owner).is_ok()
                }) {
                    return Err(AppError::new(
                        "SESSION_OPEN",
                        "该会话已被另一个运行实例打开",
                    ));
                }
                sessions.retain(|_, owner| owner != &runtime_id);
                sessions.insert(key, runtime_id);
            }
        }
        Ok(result)
    }
}
/// 可靠批次拉取，前端确认游标才回收 spool。
#[tauri::command]
async fn next_events(state: State<'_, AppState>, runtime_id: String, ack: u64) -> Result<Value> {
    let handle = state.handle(&runtime_id).await?;
    handle.events(ack).await
}
/// 大正文分页仅接受宿主引用，不接受文件路径。
#[tauri::command]
async fn read_content(
    state: State<'_, AppState>,
    runtime_id: String,
    id: String,
    offset: usize,
) -> Result<Value> {
    let handle = state.handle(&runtime_id).await?;
    handle.content(id, offset).await
}
/// 文件扫描放到 blocking 池，不阻塞 Tokio 管道读取或窗口线程。
#[tauri::command]
async fn list_sessions(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    project: String,
    search: String,
) -> Result<Vec<SessionSummary>> {
    let settings = state.config()?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut catalog = state
            .catalog
            .lock()
            .map_err(|_| AppError::new("LOCK", "历史索引锁异常"))?;
        let mut summaries = catalog.list(&settings, "", "")?;
        let owners = projects::session_owners(&settings);
        for summary in &mut summaries {
            if let Some(project) = owners.get(&projects::key(&summary.path)) {
                summary.cwd = project.clone();
            }
        }
        summaries.retain(|s| {
            (project.is_empty() || history::same_project(&s.cwd, &project))
                && (search.is_empty()
                    || format!("{} {} {}", s.name, s.preview, s.cwd)
                        .to_lowercase()
                        .contains(&search.to_lowercase()))
        });
        Ok(summaries)
    })
    .await
    .map_err(|_| AppError::new("HISTORY", "历史扫描任务异常"))?
}

/// 共享模型配置不要求先启动会话，文件 IO 在 blocking 池执行。
#[tauri::command]
async fn get_model_config(app: tauri::AppHandle) -> Result<model_config::ModelSettings> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    tokio::task::spawn_blocking(move || model_config::load(&model_config::directory(&home)))
        .await
        .map_err(|_| AppError::new("MODEL_CONFIG", "读取模型配置任务失败"))?
}
/// 提交版本检查及字段补丁，密钥不经通用 Settings 或诊断接口。
#[tauri::command]
async fn save_model_config(
    app: tauri::AppHandle,
    config: model_config::ModelSettings,
) -> Result<model_config::ModelSettings> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    tokio::task::spawn_blocking(move || model_config::save(&model_config::directory(&home), config))
        .await
        .map_err(|_| AppError::new("MODEL_CONFIG", "保存模型配置任务失败，请重新读取确认状态"))?
}
/// 仅执行指定协议的模型发现，不接受任意 HTTP 方法或请求头。
#[tauri::command]
async fn discover_models(
    app: tauri::AppHandle,
    provider: model_config::ProviderConfig,
) -> Result<model_discovery::Discovery> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    model_discovery::discover(&model_config::directory(&home), provider).await
}

/// 选择器与拖放共用分类；预算包含前端已有图片，宿主仍执行自身的硬上限。
#[tauri::command]
async fn pick_files(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    budget: file_import::Budget,
) -> Result<Vec<Value>> {
    let _gate = state.file_reads.lock().await;
    tokio::task::spawn_blocking(move || file_import::pick(app, budget))
        .await
        .map_err(|_| AppError::new("FILE", "文件选择任务失败，请重试。"))?
}
/// 立即捕获剪贴板来源，再排队复用附件分类，避免排队期间剪贴板被后续复制替换。
#[tauri::command]
async fn paste_files(
    state: State<'_, AppState>,
    budget: file_import::Budget,
) -> Result<Vec<Value>> {
    let paths = tokio::task::spawn_blocking(clipboard_files::paths)
        .await
        .map_err(|_| AppError::new("CLIPBOARD", "剪贴板读取任务失败，请重试。"))??;
    let _gate = state.file_reads.lock().await;
    tokio::task::spawn_blocking(move || file_import::read(paths, budget))
        .await
        .map_err(|_| AppError::new("CLIPBOARD", "粘贴文件读取失败，请重试。"))
}

/// 路径只来自当前窗口的原生 Drop，票据消费后无法再次读取。
#[tauri::command]
async fn read_dropped_files(
    window: tauri::Window,
    state: State<'_, AppState>,
    drop_id: String,
    budget: file_import::Budget,
) -> Result<Vec<Value>> {
    let paths = state
        .drops
        .lock()
        .map_err(|_| AppError::new("LOCK", "拖放状态不可用"))?
        .take(window.label(), &drop_id)?;
    // 先消费票据再排队，连续拖入不会让尚未读取的上一批次被替换。
    let _gate = state.file_reads.lock().await;
    tokio::task::spawn_blocking(move || file_import::read(paths, budget))
        .await
        .map_err(|_| AppError::new("FILE", "文件读取任务失败，请重试。"))
}

/// 插件扫描和写入均在 blocking 池执行，不启动 Pi 或执行项目代码。
#[tauri::command]
async fn plugin_catalog(
    app: tauri::AppHandle,
    project: Option<String>,
) -> Result<plugins::Catalog> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    tokio::task::spawn_blocking(move || {
        plugins::load(
            &model_config::directory(&home),
            &home,
            project.as_deref().map(std::path::Path::new),
        )
    })
    .await
    .map_err(|_| AppError::new("PLUGINS", "读取插件任务失败"))?
}
#[tauri::command]
async fn change_plugin(
    app: tauri::AppHandle,
    project: Option<String>,
    change: plugins::Change,
) -> Result<plugins::Catalog> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    tokio::task::spawn_blocking(move || {
        plugins::change(
            &model_config::directory(&home),
            &home,
            project.as_deref().map(std::path::Path::new),
            change,
        )
    })
    .await
    .map_err(|_| AppError::new("PLUGINS", "插件保存任务失败，请重新读取确认状态"))?
}
#[tauri::command]
async fn plugin_detail(
    app: tauri::AppHandle,
    project: Option<String>,
    kind: String,
    id: String,
) -> Result<String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    tokio::task::spawn_blocking(move || {
        plugins::detail(
            &model_config::directory(&home),
            &home,
            project.as_deref().map(std::path::Path::new),
            &kind,
            &id,
        )
    })
    .await
    .map_err(|_| AppError::new("PLUGINS", "读取插件详情失败"))?
}
/// 公开 npm 查询不读取本机凭据，也不启动 Pi。
#[tauri::command]
async fn npm_search(query: String) -> Result<npm_registry::Search> {
    npm_registry::search(query).await
}
#[tauri::command]
async fn npm_detail(name: String, version: String) -> Result<npm_registry::Package> {
    npm_registry::detail(name, version).await
}

/// 后台检查与手动检查共用只读端口，不启动 Agent 或安装包。
#[tauri::command]
async fn check_updates(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    project: Option<String>,
) -> Result<updates::Report> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    updates::check(
        &state.config()?,
        &home,
        project.as_deref().map(std::path::Path::new),
    )
    .await
}

/// 独立于 Pi 启动和网络读取本机线索。
#[tauri::command]
async fn diagnose_pi_environment(state: State<'_, AppState>) -> Result<pi_environment::Report> {
    let settings = state.config()?;
    tokio::task::spawn_blocking(move || pi_environment::inspect(&settings))
        .await
        .map_err(|_| AppError::new("PI_DIAGNOSTIC", "Pi 环境诊断未完成"))
}

/// 独立 IPC 要求明确提交升级前/目标版本，旧版插件端口仍不能升级本体。
#[tauri::command]
async fn apply_managed_pi_update(
    state: State<'_, AppState>,
    installed: String,
    latest: String,
) -> Result<String> {
    let _gate = state
        .plugin_operations
        .try_lock()
        .map_err(|_| AppError::new("UPDATE_BUSY", "另一个插件或 Pi 更新操作正在执行"))?;
    managed_pi::apply(&state.config()?, installed, latest).await
}

/// 回退只读取本地记录和版本目录，与更新共用宿主锁和文件锁。
#[tauri::command]
async fn rollback_managed_pi(state: State<'_, AppState>, expected: String) -> Result<String> {
    let _gate = state
        .plugin_operations
        .try_lock()
        .map_err(|_| AppError::new("UPDATE_BUSY", "另一个插件或 Pi 更新操作正在执行"))?;
    managed_pi::rollback(&state.config()?, expected).await
}

/// 与现有安装命令共用锁，避免同时修改包目录。
#[tauri::command]
async fn apply_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    project: Option<String>,
    source: Option<String>,
    latest: String,
) -> Result<String> {
    let source = updates::require_plugin_source(source)?;
    let _gate = state
        .plugin_operations
        .try_lock()
        .map_err(|_| AppError::new("UPDATE_BUSY", "另一个插件操作正在执行，请稍后重试"))?;
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    updates::apply(
        &state.config()?,
        &home,
        project.as_deref().map(std::path::Path::new),
        source,
        latest,
    )
    .await
}

/// 来源操作有独立串行锁；不与会话生命周期锁耦合，不阻塞停止任务。
#[tauri::command]
async fn plugin_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    project: Option<String>,
    request: plugin_commands::Request,
) -> Result<Value> {
    let _gate = state.plugin_operations.lock().await;
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::new("HOME", "无法读取用户目录"))?;
    plugin_commands::run(
        &state.config()?,
        &home,
        project.as_deref().map(std::path::Path::new),
        request,
    )
    .await
}

/// 点击才读取磁盘；限量 IO 在 blocking 池执行，不阻塞窗口与事件管道。
#[tauri::command]
async fn preview_file(
    project: String,
    path: String,
    approved: bool,
) -> Result<file_preview::Preview> {
    tokio::task::spawn_blocking(move || file_preview::preview(&project, &path, approved))
        .await
        .map_err(|_| AppError::new("FILE", "文件预览任务失败"))?
}
/// 不开放通用 opener 权限；宿主再次校验当前路径、项目边界及安全类型。
#[tauri::command]
async fn open_message_file(
    app: tauri::AppHandle,
    project: String,
    path: String,
    approved: bool,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tokio::task::spawn_blocking(move || {
        let path = file_preview::openable(&project, &path, approved)?;
        app.opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|error| AppError::new("FILE", format!("无法使用系统应用打开：{error}")))
    })
    .await
    .map_err(|_| AppError::new("FILE", "系统打开任务失败"))?
}
/// 在系统文件管理器中定位并选中文件，不交给默认应用执行，因此不受文档白名单限制。
/// 插件按平台实现：Windows 使用资源管理器选中项，macOS 激活 Finder 选中，
/// Linux 优先 FileManager1 并回退桌面 portal；失败由前端就地反馈。
#[tauri::command]
async fn reveal_message_file(
    app: tauri::AppHandle,
    project: String,
    path: String,
    approved: bool,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    tokio::task::spawn_blocking(move || {
        let path = file_preview::revealable(&project, &path, approved)?;
        app.opener()
            .reveal_item_in_dir(path.as_path())
            .map_err(|error| AppError::new("FILE", format!("无法打开所在目录：{error}")))
    })
    .await
    .map_err(|_| AppError::new("FILE", "打开所在目录任务失败"))?
}

/// 统一安装受限插件和命令；关闭窗口必须先 await 自有进程回收。
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            diagnostics::init(&config_dir);
            let settings = settings::load(&config_dir)?;
            let catalog = history::Catalog::load(&config_dir);
            app.manage(AppState {
                config_dir,
                settings: Mutex::new(settings),
                catalog: Mutex::new(catalog),
                runtimes: Arc::new(supervisor::Supervisor::default()),
                sessions: Mutex::new(HashMap::new()),
                lifecycle: AsyncMutex::new(()),
                drops: Mutex::new(file_import::Drops::default()),
                file_reads: AsyncMutex::new(()),
                project_operations: AsyncMutex::new(()),
                project_watch: Mutex::new(None),
                plugin_operations: AsyncMutex::new(()),
            });
            let state = app.state::<AppState>();
            state
                .runtimes
                .set_limit(state.config()?.max_concurrent_tasks as usize);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            refresh_project_locations,
            preview_project_merge,
            merge_projects,
            cancel_project_merge,
            browse_project_directories,
            plugin_catalog,
            npm_search,
            npm_detail,
            change_plugin,
            plugin_detail,
            plugin_command,
            check_updates,
            diagnose_pi_environment,
            apply_managed_pi_update,
            rollback_managed_pi,
            apply_update,
            pick_files,
            paste_files,
            preview_file,
            open_message_file,
            reveal_message_file,
            read_dropped_files,
            save_settings,
            get_model_config,
            save_model_config,
            discover_models,
            detect_pi,
            connect_pi,
            sync_process_pool,
            disconnect_pi,
            list_activity,
            submit_new_task,
            cancel_queued_task,
            get_submission,
            pause_tasks,
            exit_app,
            perform,
            next_events,
            read_content,
            list_sessions,
            session_export::export_session
        ])
        .on_window_event(|window, event| {
            use tauri::Emitter;
            match event {
                tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) => {
                    if let Ok(mut drops) = window.state::<AppState>().drops.lock() {
                        let event = drops.insert(window.label(), paths.clone(), *position);
                        let _ = window.emit("desktop-file-drop", event);
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if let Ok(mut drops) = window.state::<AppState>().drops.lock() {
                        drops.remove(window.label());
                    }
                }
                _ => {}
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                // 关闭请求交给页内确认条；确认后由 exit_app 回收各自进程树。
                let _ = window.emit("desktop-close-requested", ());
            }
        })
        .run(tauri::generate_context!())
        .expect("pi-air 启动失败");
}
