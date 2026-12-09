[English](./README.md) | 简体中文

# File Explorer 文件浏览器

在 Orca 侧栏浏览本机文件夹和 SSH 主机。双击文件可以在 Orca 标签页中打开，按空格可以直接预览。

![本地文件夹与 SSH 主机共用一棵文件树，旁边打开了 train.py](./assets/cover.png)

## 安装

需要 **Orca 1.4.291 或更高版本**。社区市场发布后，在 Orca 的社区插件目录搜索 **File Explorer**，确认作者为 **Wuuu-uu**，阅读权限说明后安装。

也可以通过 Orca 命令行从已发布的 GitHub 仓库安装。运行下面的命令后，Orca 会列出所需权限，并给出对应版本的确认命令。

```sh
orca plugin install Wuuu-uu/orca-file-explorer
```

要浏览远端文件，请在 Orca 中配置 SSH 主机，使用可以免交互登录的主机别名。插件使用本机的 OpenSSH 配置。远端主机需要提供类 Unix 环境，并已安装 `python3`。

## 浏览与预览

- 点击**添加本地文件夹**选择目录。点击**导入 Orca 项目**，可以选择已有工作区，也可以输入 `~/Documents` 等路径。输入远端路径前先选择对应主机。
- 展开目录时会加载该层内容。工具栏可以刷新、显示隐藏文件或折叠全部目录。按文件名搜索的范围是**已挂载的本地文件夹**。
- 右键点击本地项目可以新建、重命名、定位文件、复制链接或移到废纸篓。在同一菜单中再次点击即可确认删除。从列表移除已挂载的文件夹会保留磁盘文件。
- 面板可以预览代码、Markdown、HTML、JSON/JSONL、日志以及 CSV/TSV 表格。JSON 和表格支持查看原文。表格保留引号内的分隔符与换行，数值列靠右排列。预览显示表头和最多 499 行数据，摘要仅统计数据行。文本最多预览前 256 KiB。
- 文件树优先使用本机已安装的 Material Icons 图标主题，也提供内置文件和文件夹图标。在 macOS 上按空格会打开 Quick Look（快速查看），支持预览不超过 25 MiB 的远端文件。Windows 和 Linux 会在面板中预览。

![深色界面中选中了 gpu-cluster 上的 train.py，旁边的编辑器显示该文件的内容](./assets/screenshot-dark.png)

![浅色界面中，打开的 Markdown 文档旁边显示含 24 行数据的 CSV 表格](./assets/screenshot-light.png)

| 快捷键 | 操作 |
| --- | --- |
| ↑ / ↓ | 选择上一项或下一项 |
| → / ← | 展开或进入目录 / 折叠或选择上级目录 |
| 回车或双击 | 在 Orca 标签页中打开文件 |
| 空格 | 预览选中的文件 |
| F2 | 重命名本地项目 |
| / 或 Cmd/Ctrl+F | 将光标移入文件名搜索框 |
| Esc | 关闭当前预览或菜单，或者清空文件树中的搜索 |
| Cmd+S / Ctrl+S | 在编辑器中保存，符合条件的远端文本会同步回服务器 |

## 编辑远端文件

打开不超过 **15 MiB** 的远端普通文件时，插件会下载一份本地副本，放在同一个隐藏 Orca 工作区。再次打开时，会核对远端版本和本地内容，符合条件即可复用。图片、PDF 和 Office 文档可以使用 Orca 对应的查看器阅读。

要写回 UTF-8 文本，请在编辑器中手动保存，保存内容上限为 **4 MiB**。插件会通过 SSH 比较远端当前文件和打开时记录的 SHA-256 摘要，用它判断内容是否发生变化。摘要一致时，插件在远端同目录写入临时文件，保留权限位，再一次性替换原文件。看到**已同步回远端**，即表示服务器已经确认写入。Orca 的自动保存仅更新本地副本。

提示正在连接时，等待几秒后再次保存。遇到版本冲突或服务器回复超时，请先复制自己的修改，再从文件浏览器重新打开文件，核对远端内容。

macOS 和 Linux 的副本目录为 `~/.cache/orca-file-explorer/remote-shadow/`，旁边的 `remote-shadow-index.json` 保存同步记录。Windows 使用 `%LOCALAPPDATA%` 下的 `orca-file-explorer` 目录。副本合计超过 100 MiB 时，插件会在关闭时清理超过七天未访问、内容仍与已记录版本一致的副本。Quick Look 使用独立的临时目录。

## 权限与隐私

插件的 Node.js 后台进程以当前系统账号运行，会使用本地文件系统、系统工具和 SSH。插件没有遥测，也不请求外部网络服务。远端浏览和保存使用 Orca 中配置的 SSH 主机。预览和图标均无需联网下载。在 Markdown 中主动点击外部链接时，Orca 会交给浏览器打开。

| Orca 权限或钩子 | 实际用途 |
| --- | --- |
| `workspace:read` | 列出可导入的工作区和项目，确定文件所属的工作区。 |
| `workspace:write` | 打开工作区和编辑器标签页，按需注册并隐藏文件夹工作区，返回之前的 Orca 页面。 |
| `storage:own` | 保存插件的挂载目录、顺序、置顶和文件树展开状态。 |
| `settings:own` | 读取五项插件设置，接收变更，保存在面板中修改的选项。 |
| `notifications:show` | 显示远端保存结果、版本冲突或重新连接提示。 |
| `editor.save.before` | 在手动保存时检查本插件影子工作区内的文件。其他文件立即放行，不触发文件读取、网络请求或保存流程修改。 |

## 设置

在 Orca 设置中修改选项后，已打开的面板会自动更新。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `language` | `auto` | 自动跟随系统，也可以指定英文（`en`）或简体中文（`zh-CN`）。系统语言以 `zh` 开头时使用简体中文，其他语言使用英文。 |
| `showHiddenFiles` | `false` | 显示名称以点开头的文件和目录。排除规则仍然有效。 |
| `excludePatterns` | `.git,node_modules,__pycache__,.DS_Store,.venv,dist,build,.next,.cache` | 用逗号分隔需要隐藏的名称或模式。`*` 匹配任意数量的字符，`?` 匹配一个字符。 |
| `iconThemePlugin` | `auto` | 自动发现已安装的图标主题，优先使用 `stablyai.orca-material-icons`。也可以指定插件目录名或绝对路径。 |
| `autoBridgeLocalFolders` | `true` | 打开尚未注册的本地目录中的文件时，自动注册隐藏工作区。挂载主目录或磁盘根目录时，请选择更具体的子目录。 |

## 本地开发

Orca 直接加载 TypeScript 源码。确保终端可以运行 Orca 命令行，然后在仓库根目录执行以下命令。测试需要 Node.js、Python 3 和 `mkfifo` 等 Unix 工具。如果 Linux 上的命令名为 `orca-ide`，请使用该名称。

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin release-entry . --json
```

最后一条命令会为当前 Git 提交生成社区目录可用的发布条目。测试覆盖文件操作、SSH 会话、远端保存冲突、文件预览、语言切换，以及全部 21 个面板请求的严格 JSON 序列化。

## 许可证

本项目采用 [MIT 许可证](./LICENSE)。随附的 CSV 解析器保留了[上游许可证](./src/vendor/csv-parse/LICENSE)。
