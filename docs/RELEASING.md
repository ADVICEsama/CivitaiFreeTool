# 修复后的发布流程

## 固定交付：推送源码并更新桌面版

除非用户另有说明，每次项目修改完成后都执行以下步骤。只读检查、咨询不触发部署。

1. 运行相关回归检查，审核待提交文件，排除凭据、用户数据、缓存和临时产物。只提交本次交付所需的源码、测试和文档。
2. 核对仓库为 `ADVICEsama/CivitaiFreeTool`，正常推送 `main`，核对远端分支和本地提交的完整 SHA。遇到分叉不得强推。
3. 用已验证的对应构建覆盖桌面 `工具/CivitaiFreeTool/CivitaiFreeToolWeb.exe`。目录版使用 `CivitaiFreeToolWeb-onedir.spec`，同步匹配的 `_internal` 文件。先确认程序已退出、备份将被替换的文件；运行中请用户正常退出，不强行结束进程。不得清空目录或覆盖配置、下载队列、历史、模型和旧版发布包。
4. 比对文件哈希，在安装位置执行 `--verify-bundle <报告路径>`。若验证失败，安全恢复原文件。分别报告远端提交、桌面验证结果、备份位置和未完成事项。

## 正式版本发布

日常同步不改写已发布版本。正式发布修复版时，在上述交付之外发布对应的 GitHub Release，附带 Chrome 与 Firefox 扩展。

1. 在隔离目录运行后端、桥服务与前端回归检查；涉及原生窗口时另做实际窗口验证。
2. 同步版本号、更新日志与 `docs/releases/v<版本>.md`。保留现有下载任务、历史及模型数据。
3. Windows 使用 Python 3.12，安装 `requirements.txt` 与 PyInstaller，执行 `python -m PyInstaller -y CivitaiFreeToolWeb.spec`。Spec 自动用 Windows 自带 .NET Framework 编译器编译 `native/CftChrome.cs`。
4. 校验 EXE 中的页面、后端版本、原生 DLL、托盘、图片处理与卡片分享。Web 版不再需要旧版窗口的 Tcl/Tk 和构建工具 setuptools；旧入口 main.py 仍需 Tk。备份旧 EXE 后替换本机安装，确认原生窗口启动。
5. 只提交应用源码、长期测试与发布文档；**不能上传 API Key、用户配置、任务/历史 JSON、图片缓存或用户模型/素材目录**。
6. 正常推送 main，不强推。附件清单须绑定这次提交的完整 SHA。
7. Release 附件按发行形态命名：`CivitaiFreeTool-<版本>-Standalone.exe`（纯 EXE）、`CivitaiFreeTool-<版本>-Setup.exe`（安装器）、`CivitaiFreeTool-<版本>-Portable.zip`（免安装 exe+文件），另加 Chrome 扩展 ZIP、Firefox 扩展 ZIP、源码 ZIP、SHA256SUMS.txt；扩展 ZIP 的 manifest.json 必须位于根目录，不嵌套旧 ZIP。
   - 使用同一提交的根 `LICENSE`：源码、便携版及两种扩展 ZIP 均在包内附上原文，安装版随程序附带；独立 EXE 通过 Spec 内嵌。断网检查“关于”可读全文，保留第三方声明。发布说明注明 CFT-PL-2.0：限个人非商业使用，保留署名及许可可免费转载、网盘分享完整官方原版，不得分发修改版或自行编译版。不得改写历史版本授权。
8. `python scripts/release_github.py <版本> docs/releases/v<版本>.md --assets-dir <附件目录>` 只发布完整、哈希匹配的附件：先草稿，上传并验证远端 SHA256/大小，全部通过后才公开。出错保持草稿，不把“建了 Release”当作完成。

认证使用环境变量或 Git Credential Manager，认证信息不写日志、源码、清单或聊天。Firefox 包未签名，仅支持临时加载；永久安装需要 Mozilla 签名。

## 项目说明与首页

应用功能变化时同步维护根 README.md 与 docs/index.html；不要在首页叠加旧版本教程。历史细节放 CHANGELOG.md 和 docs/releases/。首页截图由 scripts/capture_public_docs.cjs 使用隔离示例生成，不能发布用户模型、凭据和个人路径。docs/ 通过 main 分支 GitHub Pages 发布；提交后核对 Pages 构建和线上内容。仅文档变更不重打或覆盖已发布的应用二进制附件。

本机发布目录遵循 `发布\v<版本号>`：`CivitaiFreeToolWeb-<版本号>.exe`、`CivitaiFreeTool-EXE-v<版本号>.zip`、`CivitaiFreeTool-ChromeExtension-v<版本号>.zip`、`CivitaiFreeTool-FirefoxExtension-v<版本号>.zip`。保留旧版本目录。
