# 仓库构建与验证

本目录维护仓库级检查、提示词调试、安装器构建和发布。命令默认在仓库根执行；Client 自有脚本由 [package.json](../client/package.json) 调用。

## 按改动选择验证

按改动选择专项检查，提交前执行完整入口：

```bash
uv tool run --python 3.13 pre-commit run -a
```

该命令含自动修正，**仅在修改完成、准备提交时执行**，随后检查差异并复验；开发过程中使用只读检查。hook 清单以 [.pre-commit-config.yaml](../.pre-commit-config.yaml) 为准，不包含 Client typecheck、Backend 分层或原生实机验收。

| 改动 | 专项验证 |
|---|---|
| 文档 | 核对源码事实、相对路径、标题锚点、图表分支与渲染；`git diff --check` 只查空白 |
| Python | 导入门禁；Backend 或 Runner 边界变化另跑本页架构检查 |
| Client | `pnpm --dir client lint`、`pnpm --dir client typecheck`；preload、资源或构建入口变化再跑 `pnpm --dir client build` 并检查产物 |
| Remote | `pnpm --dir remote lint`、`pnpm --dir remote typecheck`、`pnpm --dir remote build`；扫码、麦克风和后台恢复另测 iOS Safari 与 Android Chrome |
| 共享协议／预设 | `uv run --project backend --locked python scripts/generate_protocol.py --check`，再跑 Client 和 Remote 的 lint、typecheck、build |
| Windows 原生 | `pnpm --dir client build:native` 构建 Rust host 与同架构托盘 DLL；`cargo check --locked` 只覆盖 Rust，另执行 Windows 实机清单 |
| macOS 原生 | 在 macOS 执行 `pnpm --dir client build:native`，再以 `pnpm --dir client exec electron-builder --dir --mac --arm64` 构建对应包（x64 替换架构参数），并执行本页实机清单 |
| Installer／wheel | `pnpm --dir installer build`、完整载荷下的目标平台 Tauri 构建及安装修复；wheel 另做隔离安装检查 |
| 音频／模型行为 | 音频专项检查与试听；模型修改核对实际请求、真实返回和消费结果 |

协议修改后用 `generate_protocol.py` 更新生成契约；它同时核对 Backend 与 Runner 预设清单，`--check` 只查漂移。构建可能修改版本清单与构建信息，检查最终差异，并区分静态、构建与真实运行证据。

## 持续生活验收

完成伙伴引导并配置所需模型与能力，记录代码版本、时区、平台与供应商。首轮可连续观察七个本地日；未覆盖跨日、等待或恢复时延长观察，不能只以天数达标。选择可核对来源或成果的生活目标，不每天人工下发步骤冒充自主推进。

以生活页、手机伙伴页和自然交流观察变化，必要时经[生活接口](../backend/entrypoints/http/routes/companion_life.py)关联事项、步骤、业务任务与成果。记录“缘由 → 行动或等待 → 结果 → 后续影响”，并观察用户不查看执行详情能否察觉延续。

| 场景 | 核对内容 |
|---|---|
| 自主开始与跨日继续 | 动机有性格或经历依据；条件允许时实际行动，等待有原因，后续选择承接已有结果 |
| 回应与接听 | 同一发言分别用不同人设、用户记忆与作息回放。核对回复、沉默、延后、接听与未接听。沉默没有助手气泡，断线或模型失败保留真实状态，未接听不打开麦克风或创建记录 |
| 相处的连续性 | 同一句近况交叉回放不同性格与已从对话学得的偏好，保留沉默、开口与错误样本。合并连续点击，上次沉默后可回应新的不同手势；同一手势重放只交付一次，公开的发言回到原会话能接续。核对同类两条认识并存，修订或撤回一条只影响其本身。 |
| 私下制作与主动联系 | 日间从一段实际经历选择联系，离线、重启、切换接收端后按原意图和有效期处理。私下作品在各素材入口不可见；只谈感受时仍私有，明确分享时原件可用且没有第二次制作。 |
| 私下成长与分享 | 独处经历可以改变下一次选择。核对生活列表、搜索、事项详情、舞台通知与账户边界，只在选定渠道看到获准分享的部分。用户参与的事项可以核对真实结果 |
| 独处与真实互动 | 复验用户从未提及晚茶、随口谈到茶、明确约定三种情况。独处日常可推进，交流和约定分别有实际来源。跨日选择、聊天与日记保留虚拟情境及真实成果的不同依据 |
| 制作长时间暂停 | 回放暂停三天、例行扫描、重启及迟到结果。轨迹没有轮询记录，其它主题继续，人工重做和继续制作等待同一执行位，恢复后沿原请求继续并重新呈现制作活动 |
| 事实与分享 | 阅读范围、来源和作品可核查；共享成果在各关联事项可查，总轨迹合并展示，影像重做后旧经历仍打开当时的版本。计划、虚拟情景、执行与成果不混淆；经历进入后续选择、聊天或日记，允许不分享 |
| 摘录与跨日阅读 | 近况只显示获准公开的经历。日记可读取单独选给它的摘录，摘录的选择日和经历发生时间各按原值处理。核对超长原文末段和读到一半重启后的接续，聊天首次提及相关旧藏时可核对原链接与日期。 |
| 近况媒体 | 用实际模型选择文字、组图和视频，查看对应画面与配文。另测纯媒体首个成品到达、配文先读、组图部分失败、视频重启续接及跨账户文件访问。桌面和手机分别核对放大、点播和补图时的阅读位置 |
| 暂停、放下与转向 | 明确指令、普通闲聊和自主决定的来源分别核对；用户暂停不被擅自恢复，旧事项保留迟到成果及转向关系 |
| 安静与多端 | 反复切回聊天只恢复历史，单击精灵可回应，拖动只移动。两端离线时形成的留言按原时间恢复，归档留言可在手机打开。验证快照先于实时事件、设备时钟偏差及派生会话后的实际留言数。手动静止暂停主动联系，临时安静和全屏只抑制现场提醒。三端读取同一事项，解除锁屏后按当前生活情境和宿主资格恢复舞台 |
| 桌面作息 | 用可控时钟核对入睡、沉默或未接听后继续睡、连续交流只醒一次、交流结束后多次复查直至清晨、回睡后自然醒、本地时区和夏令时，以及错过过渡后恢复当前画面。实机核对安睡首帧、起身与清醒接续，分别记录两种桌面宿主和供应商 |
| 影像选择 | 两个合格循环与连续制作刷新同时存在时应按开播期限轮换。仅可点播或不适合当前场景的循环数超过目录限额时，仍应选到较早的合格整景。覆盖默认完整壁纸让位、缺夜间环境的光线降级、无睡姿素材、视频解码失败和同场景静图回退 |
| 失败与恢复 | 在隔离环境覆盖能力不可用、执行位占用、明确失败、未知提交、断线与重启；沿原请求核对，不伪造成功、不重复付费、不串账户 |

自然使用与故障注入分开留证；记录人工介入、配置变化、失败样本和未覆盖项，材料脱敏。数据库恢复与平台呈现仍须各自验收，单次成功或静态检查不能证明长期行为稳定。

## macOS 桌面验收

记录系统、Electron、架构、屏幕和权限状态；开发版与打包版都需验证，跨平台构建结果不能替代实机行为。

| 范围 | 必测条件与结果 |
|---|---|
| 加载与打包 | arm64、x64 分别构建；缺文件、错误架构、接口不匹配时拒绝交接并保留来源窗口；正式包验证签名与公证 |
| 图层与输入 | Finder 图标位于背景之上，原生框选、键盘和拖放可用。外部应用可覆盖内置窗口。头像展开时验证弧形入口完整置顶、聊天居中、悬停保留前台、透明空白穿透及首击进入。 |
| 屏幕与工作区 | 系统 Dock 各方向、自动隐藏、菜单栏、混合 Retina、负坐标、旋转、拔屏与切屏；产品避让系统区域，头像对齐交互屏中线，不改变其他应用工作区 |
| Spaces 与全屏 | 切换 Space、Mission Control、Stage Manager、全屏时媒体与交互层同步；旧窗口 ID 不可操作，首次最小化窗口不猜归属，恢复不抢焦点 |
| 辅助功能 | 无权限仍能进入、交接、浏览、固定与启动，窗口投影提供引导、关闭迁移禁用；授予或撤销后刷新，动作前重核权限，启动受理不冒称窗口已定位 |
| 目录与运行窗口 | 系统／共享／用户应用、多层目录、中文、符号链接、坏包及卸载；搜索、图标分批、拖入、修复、排序和固定恢复；本屏恢复、跨屏迁移、新启动定位、最小化及模态限制均核实真实窗口 |
| 生命周期 | 双向交接页面、会话、草稿和阅读位置；录音／转写／上传阻止切换；换号、撤权、退出、renderer 崩溃、休眠与进入中取消均收敛；迟到动作不作用新会话，原生崩溃后首启留窗口模式 |

## 常驻影像验收

用三套已入柜造型、两个环境及静图和视频混合库存核对备片。确认伙伴先为当前造型备片，再逐套补齐。记录后台受理数，验证重启、重复通知和未知供应商结果沿原工作项接续。归档首套造型的工作项后再补发新造型，核对名额与请求重放。仅配置图片及视觉模型时验证聊天默认制作照片，明确要求视频时不产生制作费用，恢复视频能力后仍能重放原请求。

在 macOS 和 Windows 的可见桌面各观察五分钟。用同时有静图和两段合格循环的环境，检查实际开播后至少两次在循环边界自然换片。另测单片持续、静态壁纸等待同一场景的视频、损坏文件回退、锁屏暂停、安睡与起身、模式交接。换装以可见宿主的开播为准，核对精灵、生活区和聊天读取的穿着。

真实生成样片应能看到角色自身的自然变化，并核对面容、穿戴、身体支撑和循环接点。桌面和手机影像库分别验证直接创作的图片仍可搜索，视频起始图可从任务与成品版本查看。

## Windows 桌面验收

记录 Windows、Electron、host／DLL 架构、屏幕与 DPI，保留失败后的恢复结果；输入、层级或恢复不成立时使用窗口模式。

| 范围 | 必测条件与结果 |
|---|---|
| 层级与输入 | 透明图标层及传统 WorkerW。视频位于原生图标下，透明空白穿透。检查输入法、焦点、文件选择、拖放和复制粘贴。用外部普通及最大化窗口压住头像菜单区域，验证入口完整置顶、聊天居中、悬停保留前台及首击进入。 |
| 原生桌面 | 用户／公共／OneDrive 项目、回收站、大量图标和不同排列；双击、右键、框选、改名、删除撤销及拖放保持原生行为，退出保留用户整理与显隐偏好 |
| 托盘显示与交互 | 图标多寡及 100%／150% 缩放下，两行靠托板右端，空隙留在功能图标与系统栏之间。检查折叠箭头和应用图标在上，输入法、网络、音量、电池和时间在下。验证时钟显隐、系统时间格式、电池状态、日期隐藏、空白穿透及窄屏滚动裁剪。主题前景和第三方位图可辨，单／双击、右键、悬停、Win+B、隐藏图标菜单及系统弹窗正确定位。反复开关不漂移、不误判全屏，退出恢复原生日期及布局。分行条件不足时沿用系统布局，承载失败时回窗口 |
| 工作区与系统行为 | 底部预留采用共享布局，顶部无额外空带，内部窗口不重复扣除；已有／新启动窗口的还原、最大化、贴边与拖动遵守实际工作区；激活桌面与 Dock 不触发系统全屏勿扰或通知图标反复增减；弹层不扩大预留，Win+D、Alt+Tab、任务视图及全屏可恢复且不抢焦点 |
| 多屏与电源 | 混合 DPI、负坐标、竖屏、三屏、切屏、拔屏、首选屏缺失与重接；只交互屏受影响，其余屏任务栏和图标可用；锁屏、休眠恢复；缺屏回退保留首选，重接不自动接管 |
| 正常与异常恢复 | 快捷键冲突拒绝接管；返回窗口、切屏、换号、撤权、退出与紧急恢复释放 AppBar，并恢复托盘样式、任务栏几何／裁剪／显隐和系统壁纸；验单屏静态图片、逐屏图片、幻灯片、聚焦与纯色背景，核对退出后实际显示和系统设置；Explorer 重启重识别，失败回退；外部程序摆放保留 |
| 透明样式初始化与恢复 | Windows 11 原生任务栏从正式入口冷启动、按偏好自动恢复，并在同一 Explorer 中连续进入和退出 30 次。用同主题、缩放和原生图标对照成功画面并实点菜单。记录组件 hash、缓存命中、阶段耗时和恢复结果。覆盖只回放其他屏幕、首次样式前换根、解除订阅连续超时后恢复、同会话升级及 Explorer 重建。准备超过 10 秒时核对心跳、草稿编辑和取消，目标视图恢复前核对系统任务栏及工作区。准备期间开始录音或上传后，复核下次按偏好启动 |
| 进程与 journal | 分别终止主进程、renderer、host、guardian，核对失联兜底；host 死亡或续租失效恢复样式；不完整 journal 拒绝读取并留诊断，恢复失败保留记录，下次启动先恢复；使用新 hash DLL，不覆盖已加载文件 |
| 交接与界面 | 窗口／桌面接续页面、会话、草稿、附件和阅读位置，目标失败回来源；录音／转写／上传阻止切换；宽窄屏与高 DPI 下头像对齐交互屏中线，两翼可滚动，悬停动效完整且点击和拖放稳定；菜单互斥、键盘与焦点恢复、实底内容可读；账户切换、添加和移除从桌面设置进入 |
| 业务与媒体 | 同会话无重复提交或播放，未读与未听按真实阅读／收听分别清除；日记搜索预览保留未读，打开正文后同步已读；首帧切换、循环、短动作返回、静态回退、加载失败保留旧画面，换号清除旧媒体 |
| 目录与固定 | 各来源、去重、排除项、无快捷方式和打包应用；长名称／中文搜索、分批图标与局部失败不阻断目录；缓存过期重新验证启动，重扫拒绝旧句柄；固定与启动分离，拖放、带参数快捷方式、排序、修复和写盘失败保留配置 |
| 运行与窗口动作 | 本屏优先、异屏迁移、多窗口／模态、最大化／最小化、末窗关闭与虚拟桌面切换；关闭保留保存提示且不波及异屏；慢响应、并发预算耗尽、前台暂空、取消与旧授权回执不导致重复启动或抢前台；新启动和 Jump List 定位本屏，匹配歧义不误搬窗口 |
| Dock 右键菜单 | 对照系统任务栏核对任务、直接打开程序及窗口操作。覆盖有任务和无任务的图标、普通操作首帧可见、短时间重开复用读取、空白穿透和拖拽排序。让其他 Jump List 文件耗尽扫描预算后点击已显示的任务，再检查来源变更及旧请求失败时重开菜单的结果。窗口查询失败或移走本屏末窗时拒绝启动未固定项，固定项可凭有效目标直接启动 |
| Dock 窗口预览 | 同时测试单窗、多窗、同名、最小化、受保护窗口和应用在前台时仍露出的 Dock。确认缩略图实时更新、指针可移进浮层、悬停保持前台、普通点击激活指定窗口、按住 Ctrl 点击或选择已在前台的窗口时保持前台。检查末尾应用退出导致来源图标移位时收起旧浮层、窄屏翻页、混合 DPI、右键／拖放／滚动互斥，以及关窗、移屏、虚拟桌面切换、锁屏和退出后的释放 |
| 安装产物 | 各架构 helper、托盘样式 DLL 与应用一致，无外部 VC／UCRT 依赖；manifest 指向随包 hash 文件，打包页面加载图标与本地资源 |

所有恢复进程同时被强制终止时不保证即时复原，必须另验下次启动处理待恢复 journal。

## 导入检查

```bash
uv run --no-project --python 3.13 python scripts/check_imports.py --strict-imports
uv run --no-project --python 3.13 python scripts/check_runner_architecture.py
```

[导入检查](check_imports.py)覆盖 Backend／Runner 的 future annotations、TYPE_CHECKING 泄漏与包级 facade。不加 `--strict-imports` 时违规仅诊断、退出码仍为 0；`--fix` 只移除 future annotations，修正后须重跑严格模式。默认跳过构建目录、虚拟环境和缓存，显式文件仍检查。

[Runner 分层检查](check_runner_architecture.py)静态核对依赖、跨能力私有访问、导入环、导入副作用与资源所有权；`--runner <目录>` 可检查临时样本，不启动 Runner。实际 wheel 和资源回收须另验。

## Backend 架构检查

```bash
uv run --no-project --python 3.13 python scripts/check_services_architecture.py
```

[检查器](check_services_architecture.py)核对 Backend 导入、依赖环、目录方向、跨业务 ORM／私有入口、公开返回 ORM、入口 SQL 和禁用目录；纯类型与静态词表不算业务依赖。`--backend <目录>` 可检查临时样本。

## 媒体质量样本

在 Backend 对应环境运行 `python scripts/media_quality_samples.py --user-id ID`，按任务与槽位列出最近七天有过纠偏、择优交付或未交付的样本。查询范围包括已结算的任务和提交结果未知的任务。指定 `--job-id ID` 也可查看首轮通过的对照作品。命令使用只读事务。输出包含候选文件、模型、参考摘要、检查判断与选中依据。检查中断时仍能回查已冻结的原片和参考摘要。本地图片和视频提供成品种子。图片纠偏提供构图阶段的种子；本地视频使用图像模型构图时可按所列的开场构图种子重放。视频可回查开场要求原文、首帧的独立判断、分区运动和可靠的足部轨迹。对需要停住的动作，还可查看被选作起始和到位姿势的原片帧、哈希与选用理由。

## 提示词调试

模型决策契约的只读门禁：

```bash
uv run --project backend --locked python scripts/check_llm_contracts.py
```

[检查器](check_llm_contracts.py)从显式声明 `preserve_choices` 的调用点读取实际输出 Schema，复用运行时校验，并核对公共视觉包装的参数传递；目录无效、无有效检查项或相关入口无法解析时均报错。它同时检查可识别的固定候选正则模式，不连接数据库或供应商，提交门禁包含此项。动态候选集合、格式修复、回退中的决策保持和真实模型效果仍按受影响链路另验，临时验证程序不提交。

```bash
uv run --project backend python scripts/debug_prompt.py
uv run --project backend python scripts/debug_prompt.py -m "你好" --persona-name "星奈" --json
uv run --project backend python scripts/debug_prompt.py --db --user-id 1 --preset companion
```

[调试器](debug_prompt.py)展示基础预设、画像、工具与单条输入，默认用模拟资料，`--db` 需要配置及数据库。它不执行模型回合，也不覆盖全部动态协议；不能把调试输出当成供应商实际输入。

## Client 开发与打包脚本

[Client scripts](../client/scripts/) 的安装、构建和打包门禁由 [package.json](../client/package.json)调用：根依赖校验、构建来源记录、全入口页面／资源检查，以及目标平台原生模块准备。`build` 与 `beforePack` 都验证产物，直接调用 builder 仍需先构建。

macOS `afterPack` 检查架构，并由 [macos-app-identity.cjs](../client/scripts/macos-app-identity.cjs)给主执行文件派生应用专属 UUID，避免与其他 Electron 应用混淆本地网络授权（[Apple TN3178](https://developer.apple.com/documentation/technotes/tn3178-checking-for-and-resolving-build-uuid-problems)）。该步修复 ad-hoc 签名，不改变 Framework／helper；主执行文件使用应用专属 UUID，Electron 官方 dSYM 不适用。整包本地验签可用 `CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --dir client exec electron-builder --dir --mac --arm64 -c.mac.identity=-`。

`afterSign` 调用 [notarize.cjs](../client/scripts/notarize.cjs)，关闭 builder 内建公证；支持 keychain profile、Apple ID 和 API key，未配置跳过、部分配置报错，超时与临时文件由脚本清理。正式签名和公证必须在 macOS 实机验证，不能由 ad-hoc 结果替代。

## 手机远程页面构建

`pnpm --dir remote dev` 启动浏览器开发入口，`pnpm --dir remote build` 产出 `remote/dist/`。Backend 同源托管 `/remote/`。

[Backend Dockerfile](../backend/Dockerfile)从仓库根上下文构建 Remote 与管理端共享 HTTP 产物，再复制至镜像；[.dockerignore](../.dockerignore)排除桌面产物、数据与凭据。管理端固定文件名脚本不能长期缓存。

## 构建安装器

[build.py](build.py)同步版本、构建 Runner wheel 与 Client、暂存载荷，再构建 Tauri Installer。准备 uv、Node.js／pnpm、Rust／Cargo 与目标平台工具链；Backend 镜像独立构建。

```bash
uv run --no-project --python 3.13 python scripts/build.py --version 1.2.3
```

示例版本会修改版本清单。`--target mac|win` 默认按宿主推断，必须在对应系统构建；`--skip-runner`／`--skip-desktop` 仍要求同版本产物，桌面包还须匹配当前 Node 架构，`--output` 更改输出目录。

Runner 在临时源码副本构建；暂存只接受目标版本的唯一 wheel，核对源码字节并在仓库外 venv 安装检查入口、版本、依赖和工具定义。诊断命令如下，默认选择最新 wheel，正式检查应使用 `--wheel <路径>` 指定产物：

```bash
uv run --no-project --python 3.13 python scripts/check_runner_package.py
```

载荷由 [build_helpers.py](lib/build_helpers.py)暂存，Installer 构建期校验安装脚本、Runner wheel、桌面产物和技能。发布产物为 `SpiritAgent-Setup-<version>.dmg` 或 `SpiritAgent-Setup-<version>.exe`。

`--sign-identity`／`--notary-profile` 与 `--cert-thumbprint` 作用于桌面产物，不签 Installer 本身；Client `.app` 公证另由上一节配置控制。

## 发布

推送三段数字 `vX.Y.Z` tag 后，[发布工作流](../.github/workflows/release.yml)生成发布说明并构建双平台安装器。安装器上传完成后自动发布新建的 GitHub Release。其他 `v*` tag 会因版本格式无效而失败。已有 Release 会更新产物和说明，保留原发布状态。

工作流不执行平台证书签名与 macOS 公证。

涉及跨端契约时同步发布 Backend、Client 与 Remote。切换前停止受理新任务、收敛在途工作；数据库按[配置与迁移](../backend/README.md#配置与迁移)准备。核对记录、关联、素材与草稿后再开放写入。

## Release notes

[gen_release_notes.py](gen_release_notes.py)按版本排序寻找前一 tag，或接受显式起点；用实际 tag 替换示例：

```bash
uv run --project backend python scripts/gen_release_notes.py v1.3.0
uv run --project backend python scripts/gen_release_notes.py v1.3.0 --from-tag v1.2.0 --output notes.md
```

脚本根据提交资料生成发布说明。环境需提供 `LLM_API_KEY`、`LLM_BASE_URL`（含 `/v1`）和 `LLM_MODEL_NAME`，调用 OpenAI 兼容 `chat/completions`。配置缺失或调用失败时脚本报错，CI 使用同名 repo secrets。

## 共享图标资源

[client/assets/icon.png](../client/assets/icon.png) 是母图，保留 alpha；修改时同步 ICO、ICNS 和 [Installer 图标](../installer/src-tauri/icons/)，核对两端打包配置与最终产物。
