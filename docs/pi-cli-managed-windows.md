# Windows：在 Pi Air 更新 PowerShell 使用的 Pi

## 一次性迁移

应用内升级只对 Pi 官方 Windows `releases-v1` 受管布局开放。已有同类安装的用户无需重新安装。旧式 npm、其他包管理器、自定义脚本不能就地覆盖。要迁移，请在终端使用 [Pi 官方安装器](https://pi.dev/) 的迁移流程，阅读安装器关于原入口、旧包及用户 PATH 的提示后自行确认；Pi Air 不下载执行安装器，不替用户卸载或改 PATH。若此前命令已损坏，先按[排障说明](troubleshooting.md)确认原安装工具是否已退出，避免并行修改。

迁移后重启 PowerShell 与 Pi Air；在 PowerShell 运行 `Get-Command pi -All`，确认首选是官方受管目录 `bin` 中的 `pi.ps1` 或 `pi.cmd`，而非别名、函数或旧目录。桌面若仍固定到原路径，在「Pi 连接」改为该启动入口，或清空配置重新自动发现。若 Node 或 npm 不在相同的 Node 安装下，或当前系统进程环境不把受管入口排在首位，请不要通过自定义代理绕过检查。Pi Air 仅比较继承的 PATH，不能代表另一个已打开终端的别名、执行策略或 PATH。

## 应用内更新与回退

在「插件 → 更新」确认已识别的 Pi 新版本。升级请求包含显示的当前版本和精确目标；后端重新解析入口、标记、包名、有效版本与运行时。Windows `pi.cmd` 和 `pi.ps1` 留在原处，与 Pi Air 的启动解析都读取同一个 `install/current-version`。当前运行会话保持运行；下一次**启动 Pi 进程**才读取新版本，切换到已缓存的会话不会重启它。

1. **准备**：只查官方 `pi.dev` 固定端点，使用官方发布锁文件、固定 npm 官方源和匹配的 Node 安装。禁止生命周期脚本、全局模式、继承用户 npm/Node 配置；安装、探测及缓存均在受管目录中的独立临时工作区。官方锁中带 SRI 的条目按 npm 标准安装；缺 SRI 仅容许同版本首方包的固定 npm 官方 tarball URL。不会调用 `pi update --self`。
2. **验证**：旧版本和目标脚本分别以隔离配置执行离线 `--version`，验证其确切版本；目标还在最终目录重复探测。不执行会话，不读取用户 token。包名、脚本路径、锁文件或出口不符时不切换。此探测不保证每个用户扩展或外部工具均兼容。
3. **切换**：Windows 句柄阻止 Pi Air 实例并发写入；与官方自更新共用 `update.lock` 目录锁协调短提交，切换前复查原入口、当前版本及目标。先写入该目标对应的前版号记录，再替换一个同步过的版本指针。两份版本目录保留，不改写入口、不清理全局目录、不改 PATH。官方安装器不是此锁的保证对象，不要与之并行运行。
4. **回退**：「Pi 环境诊断 → 检测 Pi 环境」找到仍可解析的受管安装，且本地记录与可用的旧版本目录匹配时，显示「回退到 Pi…」。确认后离线验证旧版再切指针。找不到可信的本地旧版本时不自动重装。如果当前指针、标记或入口已损坏，或外部官方工具已经清理旧发行目录，仍需原安装器修复；Pi Air 不猜测该恢复哪个外部版本。

下载错误、权限问题、磁盘空间不足、准备超时或新版启动探测失败，均不提交当前指针。网络元数据有 15 秒上限，独立 npm 准备有 480 秒上限；界面等待不取消安装。应用关闭或崩溃会结束其 Windows Job 已归属的准备进程；安装材料只写准备区。切换是不含网络等待的短临界区。重启按当前指针读取有效版本，不重放 npm；硬断电下不承诺文件系统持久性，崩溃可能留下临时目录、已准备但未启用的版本或官方锁。不会根据 PID 或排查记录自动删除遗留锁；若锁仍在，先确认没有运行中的任务，再交由原工具处理。没有新增 macOS/Linux 的本体写入能力。

## Windows 验证记录

- 隔离目录使用官方 Pi 1.12.0 发布材料执行同参数的 `npm ci`：成功；独立配置下执行 `--offline --version` 返回 `1.12.0`。另用从官方安装器提取的 PowerShell 启动脚本和假 CLI 验证，同一个 `pi.ps1` 顺序解析到 `2.1.0 → 2.2.0 → 2.1.0`，启动文件保持不变。实验仅使用临时目录，不执行官方迁移、不触及真实 Pi 安装。实验夹具先后修正了隔离 PowerShell 的 `PATHEXT` 及 Windows 短路径比较。
- Rust：`cargo fmt --manifest-path src-tauri/Cargo.toml --check` 和 `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings` 通过；`cargo test --manifest-path src-tauri/Cargo.toml --locked` 为 131 通过、0 失败、1 既有忽略项（需真实 Pi 安装）。新增测试核对激活前仍指向旧版、回退记录、入口不变、锁冲突和不安全发布材料拦截。
- `npm run check` 无错误和警告；`npm test -- --maxWorkers=2` 全量 488 通过、0 失败、0 跳过；`node --test scripts/desktop.test.mjs` 和 `node --test scripts/release-notes.test.mjs` 各 3 通过、0 失败、0 跳过；`npm run build`、修改文件的 Prettier 检查和 `git diff --check` 通过。
- `CI=1 npm run test:browser` 全量 **147 通过、2 失败、0 跳过**，包括新增的受管更新、返回对话后查看结果及回退用例通过。已检查 Edge 的行内确认渲染。失败来自项目自动合并用例（项目计数仍为 2，清理时另有 trace 文件 ENOENT）和长历史滚动夹具（`page.goto` 在收到网络事件前超时）。没有修改这两个用例或提高超时，尚需定位根因并在稳定的 Windows runner 上全量复验。浏览器使用模拟 IPC，未执行原生应用整链迁移或系统级断电测试。macOS/Linux 和原生打包也未验收。

目前为待验证，不能发布。验证后段同一工作区出现本专项之外的 `runtime.rs`、`supervisor.rs` 和 `tests/fixtures/mock-pi.mjs` 改动；上面的 Rust 结果是这些改动出现前的版本，不代表已验证合并状态。
