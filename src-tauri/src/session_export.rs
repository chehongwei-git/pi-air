//! 导出落盘会话。JSONL 直接复制原始记录，HTML 由 Pi 在临时副本上生成。
use crate::{
    history, platform,
    types::{AppError, Result},
    AppState,
};
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{Manager, State};

/// 显式选择格式，避免扩展名与实际写出的内容不一致。
#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Html,
    Jsonl,
}

#[tauri::command]
pub async fn export_session(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_path: String,
    output_path: String,
    format: ExportFormat,
) -> Result<PathBuf> {
    let settings = state.config()?;
    let downloads = app.path().download_dir().ok();
    let home = app.path().home_dir().ok();
    let root = history::root(&settings);
    let (workspace, destination) = tokio::task::spawn_blocking(move || {
        let source = fs::canonicalize(&session_path)
            .map_err(|_| AppError::new("EXPORT_SOURCE", "找不到可导出的会话文件"))?;
        let in_history = fs::canonicalize(root).is_ok_and(|root| source.starts_with(root));
        let state = app.state::<AppState>();
        let identity = crate::session_identity(&session_path)?;
        let registered = state
            .sessions
            .lock()
            .map_err(|_| AppError::new("LOCK", "会话锁异常"))?
            .contains_key(&identity);
        if !(registered || in_history) || !is_extension(&source, "jsonl") || !source.is_file() {
            return Err(AppError::new("EXPORT_SOURCE", "找不到可导出的会话文件"));
        }
        let requested = PathBuf::from(output_path);
        let destination = if requested.is_absolute() {
            requested
        } else if requested.file_name() == Some(requested.as_os_str()) {
            downloads
                .filter(|directory| directory.is_dir())
                .or(home)
                .ok_or_else(|| AppError::new("EXPORT_PATH", "无法定位下载目录，请填写完整路径"))?
                .join(requested)
        } else {
            return Err(AppError::new("EXPORT_PATH", "请填写文件名或完整路径"));
        };
        validate_destination(&destination, format)?;
        if destination.symlink_metadata().is_ok() {
            return Err(file_exists());
        }

        let input = File::open(&source)?;
        if matches!(format, ExportFormat::Jsonl) {
            copy_jsonl(input, &destination)?;
            return Ok((None, destination));
        }
        let temporary = tempfile::tempdir()?;
        let snapshot_path = temporary.path().join("session.jsonl");
        copy_snapshot(input, &mut File::create(&snapshot_path)?)?;
        history::session_cwd(&snapshot_path)?;
        Ok((Some(temporary), destination))
    })
    .await
    .map_err(|_| AppError::new("EXPORT_SOURCE", "读取会话失败"))??;

    let Some(workspace) = workspace else {
        return Ok(destination);
    };
    let executable = platform::discover(&settings)?;
    let html = workspace.path().join("export.html");
    let status = tokio::time::timeout(
        Duration::from_secs(120),
        platform::command(&executable, &settings)?
            .current_dir(workspace.path())
            .arg("--export")
            .arg(workspace.path().join("session.jsonl"))
            .arg(&html)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| AppError::new("EXPORT_TIMEOUT", "生成 HTML 超时，请重试"))??;
    if !status.success() {
        return Err(AppError::new(
            "EXPORT_HTML",
            "Pi 无法生成 HTML，请检查会话文件与 Pi 版本",
        ));
    }
    tokio::task::spawn_blocking(move || {
        let _workspace = workspace;
        save_html(&html, &destination)?;
        Ok(destination)
    })
    .await
    .map_err(|_| AppError::new("EXPORT_HTML", "保存 HTML 失败"))?
}

fn validate_destination(destination: &Path, format: ExportFormat) -> Result<()> {
    let (valid_extension, message) = match format {
        ExportFormat::Html => (
            is_extension(destination, "html") || is_extension(destination, "htm"),
            "请填写以 .html 或 .htm 结尾的文件路径",
        ),
        ExportFormat::Jsonl => (
            is_extension(destination, "jsonl"),
            "请填写以 .jsonl 结尾的文件路径",
        ),
    };
    if !destination.is_absolute() || !valid_extension {
        return Err(AppError::new("EXPORT_PATH", message));
    }
    Ok(())
}

fn copy_snapshot(input: File, output: &mut File) -> Result<()> {
    let size = input.metadata()?.len();
    // 只复制打开时的文件长度，避免运行中的持续追加延长导出。
    if io::copy(&mut input.take(size), output)? != size {
        return Err(AppError::new("EXPORT_SOURCE", "会话文件正在更新，请重试"));
    }
    Ok(())
}

fn copy_jsonl(input: File, destination: &Path) -> Result<()> {
    let mut file = temporary_output(destination)?;
    copy_snapshot(input, file.as_file_mut())?;
    history::session_cwd(file.path())?;
    publish(file, destination)
}

fn is_extension(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(expected))
}

fn file_exists() -> AppError {
    AppError::new("EXPORT_EXISTS", "该文件已存在，请换一个文件名")
}

/// 先在目标目录写完临时文件，再无覆盖发布，防止并发导出或写入失败破坏已有文件。
fn temporary_output(destination: &Path) -> Result<tempfile::NamedTempFile> {
    let parent = destination
        .parent()
        .ok_or_else(|| AppError::new("EXPORT_PATH", "无法定位保存目录，请检查文件路径"))?;
    Ok(tempfile::NamedTempFile::new_in(parent)?)
}

fn save_html(html: &Path, destination: &Path) -> Result<()> {
    let mut file = temporary_output(destination)?;
    let size = io::copy(&mut File::open(html)?, &mut file)?;
    if size == 0 {
        return Err(AppError::new("EXPORT_HTML", "Pi 未生成有效的 HTML 文件"));
    }
    publish(file, destination)
}

fn publish(file: tempfile::NamedTempFile, destination: &Path) -> Result<()> {
    file.persist_noclobber(destination).map_err(|error| {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            file_exists()
        } else {
            error.error.into()
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_complete_html_and_preserves_existing_destination() {
        let temporary = tempfile::tempdir().unwrap();
        let html = temporary.path().join("original.html");
        let destination = temporary.path().join("会话.html");
        fs::write(&html, "<p>你好</p>").unwrap();
        save_html(&html, &destination).unwrap();
        assert_eq!(fs::read_to_string(&destination).unwrap(), "<p>你好</p>");

        fs::write(&html, "<p>第二次导出</p>").unwrap();
        assert_eq!(
            save_html(&html, &destination).unwrap_err().code,
            "EXPORT_EXISTS"
        );
        assert_eq!(fs::read_to_string(&destination).unwrap(), "<p>你好</p>");
    }

    #[test]
    fn jsonl_preserves_original_bytes_and_refuses_an_existing_file() {
        let temporary = tempfile::tempdir().unwrap();
        let source = temporary.path().join("source.jsonl");
        let destination = temporary.path().join("会话.JSONL");
        let contents = concat!(
            "{\"type\":\"session\",\"version\":2,\"id\":\"s\",\"cwd\":\"项目\"}\r\n",
            "{\"type\":\"message\",\"id\":\"u\",\"message\":{\"role\":\"user\",\"content\":\"你好\"}}\r\n",
            "{\"type\":\"custom\",\"id\":\"b\",\"parentId\":null}"
        );
        fs::write(&source, contents).unwrap();
        validate_destination(&destination, ExportFormat::Jsonl).unwrap();
        assert!(validate_destination(&destination, ExportFormat::Html).is_err());
        copy_jsonl(File::open(&source).unwrap(), &destination).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), contents.as_bytes());
        assert_eq!(
            copy_jsonl(File::open(&source).unwrap(), &source)
                .unwrap_err()
                .code,
            "EXPORT_EXISTS"
        );
        assert_eq!(fs::read(&source).unwrap(), contents.as_bytes());
    }

    #[test]
    fn empty_html_is_never_published() {
        let temporary = tempfile::tempdir().unwrap();
        let html = temporary.path().join("original.html");
        let destination = temporary.path().join("export.html");
        File::create(&html).unwrap();
        assert!(save_html(&html, &destination).is_err());
        assert!(!destination.exists());
    }
}
