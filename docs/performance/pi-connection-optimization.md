# Pi 连接准备性能专项记录

## 结论范围

本轮针对代码可直接证明、且会落在新建任务关键路径上的重复工作做了最小优化：`Supervisor::launch` 不再先启动一次 `pi --version` 子进程，再启动 RPC Pi。Pi 版本只用于精确版本的跨项目历史会话池复用判定；新草稿首次发送不做跨项目历史会话切换；有待恢复的历史会话时仍按原逻辑检测 1.5.0 白名单。因此这次探测不影响首次发送正确性，也不削弱迁移历史任务的既有跨项目复用门控。

已增加低开销阶段日志，包含 Runtime ID、阶段、耗时和池命中标记，不包含项目路径、消息、密钥或环境变量。当前日志覆盖子进程 spawn、Runtime acquire 和 RPC 初始化。它仍不能单独测得前端 T0、IPC 延迟、用户可输入/可发送时间，也没有覆盖完整 T0–T15，因此本报告不把 CLI 独立测试冒充 Pi Air 端到端基线。

## 连接调用链

```text
用户触发/提交
  → Workspace.ensure / Desktop.connectLocal
  → Tauri connect_pi（已有会话/项目绑定）或 submit_new_task（新草稿首次提交）
  → Supervisor acquire / FIFO 调度
  → 查找可借用池项；复用时 Actor rebind，否则 runtime::start_reserved
  → platform::discover + 构造命令 + spawn Pi RPC 子进程
  → stdout reader / Actor 建立 RPC 通道
  → 必要的 switch_session/new_session（如果需要）
  → get_state、验证桌面桥接 commands、history 首屏投影
  → 返回 snapshot / initialized 唤醒前端
  → Desktop 标记 ready，加载历史、模型/命令、统计、变更等页面数据
  → 用户提交；实际模型服务网络响应从此之后开始，不计入连接准备
```

```mermaid
sequenceDiagram
    actor User as 用户
    participant UI as Workspace/Desktop
    participant IPC as Tauri IPC
    participant S as Supervisor
    participant Pool as Runtime Pool / Actor
    participant Pi as Pi CLI RPC

    User->>UI: 新建会话并首次发送
    UI->>IPC: submit_new_task
    IPC->>S: 排队并取得 Runtime
    Note over S: 优化前额外串行执行 pi --version
    S->>Pool: 按项目/配置查找空闲 Runtime
    alt 命中
        Pool->>Pi: rebind + new_session/switch_session
    else 未命中
        S->>Pi: spawn --mode rpc
    end
    Pi-->>Pool: 首个 RPC response
    Pool->>Pi: get_state + history
    Pool-->>UI: initialized(snapshot)
    UI->>UI: ready；后台刷新非关键视图数据
    User->>UI: 后续提交
    UI->>Pi: prompt RPC
    Pi->>Pi: 模型服务请求（连接计时之外）
```

## 关键路径审查

| 领域 | 代码审查发现 | 结论 |
|---|---|---|
| Rust/Tokio | Supervisor 注册表锁只覆盖同步状态操作；进程、RPC 和关闭都在锁外 await。Actor 串行拥有 stdin 和请求处理。 | 未发现可安全改成无约束并行的协议请求；保留 Actor 顺序和现有取消/租约检查。 |
| Pi CLI/RPC | 新任务启动前额外 `platform::version`，随后真正启动 RPC Pi。`connect_pi` 的版本信息还承担 1.5.0 跨项目池复用门控。 | 只移除新任务路径上的无关版本进程；历史会话连接的版本门控保持原样。 |
| Runtime 池 | 已存在有界空闲池、配置键、LRU、项目隔离、任务保护及 Actor 复核。 | 没有另造进程池；本次不改池容量、租约或运行任务保护。 |
| Tauri/前端 | 连接之后才等待若干会话/展示数据；模型目录有同 runtime/config 合并机制，历史正文分页。`connectLocal` 对不同目标保留串行切换语义。 | 没有证据证明可以安全取消串行导航或将所有 RPC 并发化，本次不调整。 |
| 文件系统 | 启动读取历史头和历史页，历史索引有增量与分页策略。 | 未取得复杂仓库、超大 JSONL 的本轮数据；不做猜测性缓存或扫描优化。 |

## 实测数据

### 环境与方法

- Windows，Node.js v24.13.0，Pi CLI 1.11.0，当前工作树；真实项目配置没有被改写。
- 使用 `scripts/verify-process-pool.mjs` 对临时配置目录和临时项目运行隔离 RPC 验证；该脚本关闭用户扩展/Skills/MCP 等功能，仅验证 CLI RPC、Desktop bridge、会话切换与工作目录隔离，不代表用户真实扩展负载。
- 每个前后版本各运行 5 轮独立脚本；每轮有 1 次冷 RPC ready 以及 3 次同进程切换/只读验证，共各 15 个切换样本。
- 单独顺序运行 `pi --version` 5 次，避免 30 进程并发造成测量污染。
- 统计使用样本 P50 与 nearest-rank P95。样本数较小；偶发慢切换会明显拉高 P95。

| 指标 | 修改前 | 修改后 | 说明 |
|---|---:|---:|---|
| 隔离 CLI 冷 RPC ready，P50 | 3,863 ms | 4,011 ms | n=5；此脚本不经过 `Supervisor::launch` 的版本探测，故不会体现被移除的开销。 |
| 隔离 CLI 冷 RPC ready，P95 | 4,217 ms | 4,469 ms | n=5；差异处于小样本与系统噪声范围，不能据此声称冷启动提升或退化。 |
| 同进程会话切换 + RPC 探针，P50 | 386 ms | 417 ms | n=15；包含少数 1.2 秒慢样本。 |
| 同进程会话切换 + RPC 探针，P95 | 1,209 ms | 1,248 ms | n=15；本优化没有改该路径。 |
| `pi --version` 单独启动耗时 | 4,319 ms P50；4,426 ms P95 | 已从新草稿任务关键路径移除 | n=5；这是实际被串行移除的额外 CLI 子进程成本，不等价于已测得完整应用 P50/P95。 |
| Runtime 池复用验证 | 5/5 轮通过 | 5/5 轮通过 | 每轮同一 Pi PID 完成 A→B→A 及新会话验证；目标进程未重复创建。 |

**端到端对比的限制：**本轮没有在旧版与修改版上各采集 30 次 Pi Air Release 桌面 T0→T13/T14；当前可执行 CLI 是 1.11.0，而仓库已记录的受支持跨项目验证版本是 1.5.0；也没有把 Pi Air 的真实用户扩展配置纳入实验。因此不填造“应用冷启动/新建会话”的前后百分比，也不把移除的 4.3 秒说成已确认的端到端收益。代码路径上新草稿启动少一个串行进程，预计可避免该项约 4.3 秒成本；真实端到端收益需要目标发行版及用户配置做同机对照。

## 瓶颈排序与证据

| 优先级 | 瓶颈 | 位置 | 实测/证据 | 原因与处理 | 风险 |
|---|---|---|---|---|---|
| P0 | 新草稿首次任务前串行启动版本探测进程 | `src-tauri/src/supervisor.rs` 原 `launch` | 独立 Pi 1.11.0 `--version` n=5：P50 4.307s | 此路径 `session_path` 通常为空，跨项目历史复用门控不参与；删掉探测并以 `cross_project=false` 获取 Runtime。 | 项目迁移后的排队历史任务不会尝试借用其他项目 Runtime；仍可启动独立进程，隔离正确性不变。 |
| P1 | 普通会话连接也需要版本探测 | `src-tauri/src/lib.rs::connect_pi` | 代码确认存在，未单独分解其完整耗时 | 为保持 Pi 1.5.0 跨项目复用白名单，本轮保留；应后续按“同项目/冷连接不需要探测、仅可能跨项目池命中时探测”方向做专门设计和真实验证。 | 直接删除会改变跨项目 Runtime 复用行为，未做。 |
| P1 | 首屏 ready 后仍有模型、统计、变更和会话数据刷新 | `src/lib/state/desktop.svelte.ts::connectProject` | 代码确认连接结果后等待多项 Promise；未测出其是否阻塞用户提交 | 当前统一 Promise.all 已并行；须用 UI 标记测 T12→T13/T14 后再拆解。 | 擅自延迟必要模型/历史状态可能破坏发送语义。 |
| P2 | CLI 冷启动自身约 3.8–4.5 秒 | 隔离 CLI RPC 脚本 | 前后各 n=5 | 进程 spawn、Node 模块及 CLI 初始化为当前主要剩余成本；非 Pi Air 单独可以控制。 | 用户扩展/配置可能进一步增加耗时，尚未覆盖。 |

CPU、磁盘 I/O、内存、句柄及模型网络响应均未在本轮隔离测量；不能据此声称无变化或瓶颈已解决。没有进行预热，因此不存在把连接耗时转移到启动阶段的情况。

## 实施与回退

- `src-tauri/src/supervisor.rs`：仅在 `session_path` 存在时保留版本门控；新草稿首次任务没有历史路径，跳过版本子进程。记录 Runtime 获取及 RPC 初始化阶段耗时，Runtime ID 用作关联 ID。
- `src-tauri/src/runtime.rs`：记录真正 OS 子进程 spawn 耗时及 Runtime ID。
- 回退方式：恢复 `Supervisor::launch` 中 `platform::version` 和基于版本计算 `cross_project` 的逻辑，并移除本次 `tracing::info!` 阶段记录。其余 Runtime 池设计没有变化。
- 对连接语义的影响：同项目池复用、新建会话、队列准入、模型快照、History 初始化及失败清理均不变；新草稿任务不再有一次额外的 Pi 进程启动与退出。具有历史路径的迁移任务仍保留原版检测与复用资格。

## 验证记录

| 命令 | 结果 |
|---|---|
| `npm run check` | 通过，0 错误、0 警告 |
| `npm test` | 首次与 Rust 编译并行时 1 项超时；串行完整重跑通过，64 文件、488 测试通过 |
| `node --test scripts/desktop.test.mjs` | 3 通过、0 失败 |
| `node --test scripts/release-notes.test.mjs` | 3 通过、0 失败 |
| `npm run test:browser` | 146 通过、0 失败 |
| `npm run build` | 通过 |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | 通过 |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings` | 通过；并行编译时 Windows incremental 目录报告拒绝访问警告，但 Clippy 退出成功 |
| `cargo test --manifest-path src-tauri/Cargo.toml --locked` | 126 通过、0 失败、1 忽略；忽略项要求本机 Pi 版本通过专门环境执行 |
| `scripts/verify-process-pool.mjs` | 修改前/后各 5 轮通过；每轮真实 CLI RPC，无模型推理 |

已验证平台为 Windows。macOS、Linux 原生进程、真实 Pi Air Release 冷启动、复杂第三方扩展配置、资源泄漏/长稳与运行中快速切换压力没有在本机实测，不能宣称这些项目已验证。

## 联合审查结论

按架构、Rust 并发、Pi CLI/RPC、Runtime 生命周期、Tauri/Svelte、文件系统、跨平台和稳定性视角复核后，移除新草稿路径的版本探测有明确因果链和独立耗时证据，改动不碰 Runtime 租约、运行任务、会话隔离或消息提交机制。没有证据支持更大范围的 RPC 并发或进程池改造。

结论：此项浪费已在代码层消除，隔离 CLI 的冷启动和切换指标没有出现可归因于该改动的变化。完整 Pi Air 端到端 P50/P95、CPU/I/O/内存对比及三平台验证仍待具备目标 Pi 版本和发行构建的实机采样；所以整体专项只能标记为“部分优化完成，端到端性能结论待验证”，不能据此宣称所有目标达成或已具备发布条件。
