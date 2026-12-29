<p align="center">
  <a href="https://advicesama.github.io/CivitaiFreeTool/">
    <img src="docs/assets/repository-cover.png" alt="CivitaiFreeTool — 模型收藏，从这里开始。下载、归档、反向解析与工作流分析。" width="100%">
  </a>
</p>

<div align="center">

### 你的模型，一个工作台。

下载 · 整理 · 检查更新 · 反向解析 · 工作流分析

**[下载 Windows 版 ↗](https://github.com/ADVICEsama/CivitaiFreeTool/releases/tag/v3.1.0)**　 /　 **[探索软件官网 ↗](https://advicesama.github.io/CivitaiFreeTool/)**　 /　 [反馈问题](https://github.com/ADVICEsama/CivitaiFreeTool/issues)

Windows 10 / 11 · 便携应用 · 亮 / 暗主题 · [个人非商业使用，原版可免费转载](LICENSE)

</div>

---

## 从链接到收藏，不必反复切换工具。

CivitaiFreeTool 将 Civitai / Hugging Face 模型下载、本地归档与生成信息分析连成一个工作台。浏览器负责发现，CFT 负责接收、整理和查看。

| 收集与管理 | 来源与过程 | 自己的使用习惯 |
| :--- | :--- | :--- |
| 批量链接 → 下载队列 → 分批历史 | 哈希反查、同底模版本检查 | 亮暗主题、字体回退与快捷键 |
| 瀑布流 / 方格 / 列表，收藏与筛选 | 真实节点连接、提示词与引用模型 | 四档性能、后台降占用 |

**当前稳定版 3.1.0** · Chrome 扩展 1.3.1 · Firefox 扩展 1.3.2

> 十语言为预览：目前覆盖新手引导与导航，其他页面尚未全量翻译。本文界面截图采用隔离示例数据，不含个人模型、账号与任务。

## 3.1.0 更新

适配竖屏、小窗口和超宽屏。模型列表按宽度展示信息，置顶不再立即打乱浏览位置。详见[更新说明](docs/releases/v3.1.0.md)。

## 下载与更新

| 需要什么 | 下载入口 |
| --- | --- |
| Windows 10 / 11 主程序 | [免安装 Portable ZIP](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-3.1.0-Portable.zip) · [纯 EXE](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-3.1.0-Standalone.exe) · [安装器 Setup](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-3.1.0-Setup.exe) |
| Chrome / Edge 插件 | [Chrome ZIP](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-ChromeExtension-v3.1.0.zip) |
| Firefox 插件 | [Firefox ZIP](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-FirefoxExtension-v3.1.0.zip)（未签名，临时加载） |
| 对应源码与校验 | [源码 ZIP](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/CivitaiFreeTool-Source-v3.1.0.zip) · [SHA256SUMS](https://github.com/ADVICEsama/CivitaiFreeTool/releases/download/v3.1.0/SHA256SUMS.txt) |

- ZIP 解压后运行 `CivitaiFreeToolWeb.exe`，不是安装向导；Windows 窗口使用 WebView2。
- **更新前正常退出旧版**，再替换 EXE。保留原有配置、任务、历史和缓存，不需要重新下载模型。
- 请从本仓库 Releases 获取文件。上表对应 3.1.0；后续版本见「所有版本」。
- Linux / macOS 使用源码与 Qt 后端，见 [平台说明](LINUX.md)；本文的 EXE、原生窗框与桌面悬浮窗说明针对 Windows。

## 三步开始

1. **选择模型目录**：设置 → 目录与账号，加入现有模型文件夹并扫描。扫描不会移动模型。
2. **按需填写账号**：在设置保存 Civitai API Key。新手引导可跳过，之后再配置；联网查询和下载仍需满足来源的访问要求。个人用户也可选用[自建模型下载中转](worker/README.md)（默认关闭，仅限 Safetensors 模型）。
3. **发送模型链接**：在批量下载页粘贴链接，或使用浏览器插件。先检查保存位置，再到下载管理查看状态。

## 一个工作台，七种能力

| 页面 | 可以做什么 |
| --- | --- |
| **批量下载** | 输入模型链接、选择下载文件与保存位置，发送到队列。 |
| **下载管理** | 开始 / 继续、暂停、重试、移除；按实际字节显示进度，完成动画后自动转入按日期与批次分组的历史。 |
| **模型管理** | 瀑布流、方格、列表三种视图；收藏、筛选、封面和示例图、触发词、简介，以及批量整理操作。 |
| **检查更新** | 对比同底模可用版本，按检查批次保留结果；单击选择，信息按钮查看详情，全选和反选只作用于当前筛选结果，支持跨页。 |
| **反向解析** | 对本地文件匹配来源模型信息，查看匹配、失败和待处理状态。不能保证来源已删除或无记录的模型一定可匹配。 |
| **工作流分析** | 读取图片或工作流文件中的生成信息，查看真实 ComfyUI 节点连接、正负提示词、引用模型和本地缺失情况。支持 3D 沙盘与 2D 图。 |
| **设置** | 管理目录、账号、字体回退、快捷键、网络代理、翻译、性能及启动行为。 |

![检查更新与筛选选择示例](docs/screenshots/overview-updates-v3.png)

### 用 DeepSeek 翻译模型简介

在 **设置 → 翻译服务** 选择 **DeepSeek**，填写 [API Key](https://platform.deepseek.com/api_keys)，默认模型为 `deepseek-flash`。可编辑「简介翻译提示词」，清空后保存会恢复默认值。「测试翻译服务」使用当前表单和一条示例短句，测试后请点「保存设置」。密钥保存在本机配置中，请勿分享配置文件。

- 在模型详情点「翻译简介」或「重新翻译简介」。批量翻译会跳过已有译文，保留原文与触发词。提示词不影响文件名翻译。
- 由程序保留 HTML 标签、链接目标、常见 Markdown 标记和换行，再将译文放回原处。译文另存为 `description_zh`，响应异常时不以错误文本替换原文。
- 测试、手动翻译以及开启的反向解析自动翻译都会向所选服务发送待译文字，使用 DeepSeek 可能产生费用。只想手动翻译时，请关闭「反向解析自动翻译」。已有其他服务的用户可以保留原选择。

### 工作流分析：看懂图片背后的生成过程

- 按文件实际包含的信息解析。支持的 ComfyUI 工作流会保留节点连接；没有节点图的数据使用参数展示，不凭空补出原始工作流。
- 3D 模式左键默认拖动，空格 + 左键旋转；顶部可切换左键功能，右下角可切回 2D。
- 2D 可以拖动节点重新排布，连接随之更新；位置仅保留在本次会话，**不写回原图片**。
- 提示词可单独复制，节点详情支持调整尺寸与固定；底部列出引用模型及可判断的本地缺失信息。
- 这是分析与查看功能，**不执行工作流，不生成图片**；元数据被剥离、外部动态节点或无法还原的内容会存在解析限制。

![工作流分析示例](docs/screenshots/overview-workflow-v3.png)

## 外观与性能

界面采用终末地亮 / 暗两套主题：黄色强调、等高线背景、一体化导航和统一胶囊操作按钮。字体与回退顺序、卡片信息遮罩、底模 / 文件夹外观分配可以单独设置；不会修改系统字体。

设置 → **性能**集中管理界面动画、背景帧率、拖动暂缓、帧数显示、GPU 兼容性和缓存。

| 档位 | 行为 |
| --- | --- |
| **极致** | 完整动画，高精度背景，背景不锁 60 FPS，跟随屏幕刷新调度。 |
| **高** | 完整动画，背景上限 60 FPS；拖动窗口时暂缓动效，松手恢复。 |
| **均衡** | 保留动画，背景上限 30 FPS，降低背景绘制负担。 |
| **低** | 关闭界面动画，保留静态外观，不停止下载或视频。 |

实际帧率取决于屏幕、设备与 WebView，不保证达到设定上限。首次升级可选择档位或保留现有设置。GPU 默认不禁用；“禁用 GPU 加速”是兼容性排障选项，不是性能加速开关。

<details>
<summary><strong>浏览器插件 · 安装、权限与使用边界</strong></summary>

## 浏览器插件

插件可发送当前 C 站模型页，或从当前 / 全部浏览器窗口勾选模型标签页批量发送。支持搜索和重复链接合并；提交在扩展后台执行，关闭小窗不会中断已开始的提交。

- **Chrome / Edge**：解压 Chrome ZIP → 扩展管理页 → 开启开发者模式 → 加载已解压目录。更新原目录后点重新加载。
- **Firefox**：解压 Firefox ZIP → `about:debugging` → 此 Firefox → 临时载入附加组件 → 选择 `manifest.json`。当前包未签名，重启需重新加载；不宣称永久安装。
- 插件 1.3.1 采用与软件一致的终末地风格，亮暗配色跟随系统。
- “已提交”表示 CFT 已接收链接，**不表示下载完成**；多文件选择和实际进度在软件内查看。
- 仅向本机 `127.0.0.1:47531` 发送所选模型链接，不发送 Cookie、API Key 或网页正文。不需要在插件填写 Key。

详细安装与权限说明：[Chrome / Edge](chrome-extension/README.md) · [Firefox](firefox-extension/README.md)。


</details>

## 数据与操作边界

- 软件数据默认位于 EXE 附近，也可在设置迁移；模型目录与软件数据目录不是同一个概念。
- 显示 / 排除文件夹只改变模型筛选，不移动或删除文件。移动、改名、删除等操作请先核对所选范围。
- 关闭桌面下载悬浮窗只隐藏窗口，不停止任务；该功能限 Windows 软件窗口模式。
- 校验不一致会保留警告，手动关联来源不会被当作 SHA256 校验成功。
- 网络、来源权限与模型可用性会影响查询和下载。请勿公开用户配置、API Key、代理凭据或个人模型路径。

## 软件许可

**个人可以免费使用、修改和二次开发，也可以免费转载、通过网盘分享完整的官方原版。** 请保留署名、版权和许可声明，不收取费用、不捆绑其他软件、不冒充官方。修改版和自行编译版仅供本人非商业自用，不得对外分发。

本项目采用自定义的 [CFT 个人非商业许可 2.0（CFT-PL-2.0）](LICENSE)，不是 MIT 等开源许可。

- 商用、组织或团队使用、收费代装、对外提供在线服务均须另行书面授权。
- 个人可按协议使用 AI 辅助开发。协议不授予将本项目纳入 AI 数据集、训练、微调、蒸馏或评测模型的权利；针对 Anthropic 及其关联方的限制见第五条。
- GitHub 服务条款已授予的平台权利不受影响。许可范围以各版本随附条款为准。第三方依赖、字体、素材及下载的模型等仍遵循各自的授权。

## 源码运行与反馈

```powershell
python -m pip install -r requirements.txt
python main_web.py
```

Windows 发布构建使用 PyInstaller 与 `CivitaiFreeToolWeb.spec`；构建环境还需 .NET Framework 编译器。常规后端回归：

```powershell
python -m unittest discover -s tests -p "test_*.py"
```

[更新日志](CHANGELOG.md)保留历史版本；[发布说明](docs/releases/v3.1.0.md)记录本版修复；[发布流程](docs/RELEASING.md)供维护者使用。反馈问题请附版本、操作步骤与脱敏日志，不要附账号凭据。

字体与素材请遵守各自授权，见 [字体声明](docs/FONT-NOTICES.md)。终末地风格为视觉参考，本项目不代表《明日方舟：终末地》官方，也不承诺对所有元数据和来源提供完整兼容。

### v3.1.0 界面与后台占用
独立设置面板保持居中的操作范围；非前台背景上限 10 FPS，隐藏/最小化暂停视觉动效，返回前台恢复。下载任务照常运行。
