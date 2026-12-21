# 鸿迹 Snowprint

> 人生到处知何似，应似飞鸿踏雪泥。泥上偶然留指爪，鸿飞那复计东西。——苏轼

AI 干活越来越快，人理解它干了什么的成本却没有降下来。鸿迹是一个面向工作的 **AI 可视化**工具：观察员在你使用 AI agent 时于后台旁观，把每一次协作沉淀成一张会生长的**工作脑图**——左边是输入，中间是这项工作，右边是所有成果，每个成果展开就是做出它的关键步骤。

```
输入                        这项工作            成果 → 关键步骤 → 细节
├ 输入（你的提示词）                              ├ 页面 / 应用   [预览↗]  → 每一步的思路、证据、检查
├ 本地文件（你给的、AI 读过的）  ── 项目 / 会话 ──  ├ 文档 / 演示 / 表格 [打开↗]
└ 外部信息（你给的链接、AI 打开的网页和搜索）      ├ 代码、数据
                                                ├ 对话里的回答（调研、分析、解释）
                                                └ 结论与发现（根因、决定、答案）
```

每个节点背后，观察员记下的是这样一条链：

```
意图（你要什么） → 做法（计划、取舍、假设、走不通的尝试）
                → 证据（agent 看到的报错、日志、代码、搜索结果，引用原文）
                → 结论（根因、审查发现、答案、决定）
                → 产物（代码构件、文档，跨会话保持同一身份）
                → 验证（测试、构建、运行；最后一次是否通过）
                → 问题（失败的检查、没验证的说法、被你纠正的结果）
```

它适用于各种用 AI 的方式，不限于写代码：

- 实现功能时，看清每个构件从哪轮请求来、做什么、为什么。
- 排查问题时，看到"假设 → 关键证据 → 结论 → 修复"这条链。证据引用的是工具的真实输出，不是模型的转述。
- 审查代码时，看到发现和它指向的代码。
- 分析、写作、学习问答时，没有代码改动，也一样留下意图、证据和结论。

在所有项目之上，「你的 AI 轨迹」页会汇总你的使用习惯：各领域花了多少轮、多少时间，多常被迫返工，改完后有没有验证。观察员还会写几条具体的观察。

**精准**来自记录本身：每次工具调用、编辑补丁、命令结果都从 agent 自己的会话记录里读出来，代码改动再和 git 逐行对账。模型只负责理解和命名，不负责编造事实。

## 三步试用

```bash
npm install -g https://github.com/YuYuYuZero/snowprint/archive/refs/heads/main.tar.gz   # 需要 Node.js 22+
snowprint setup                              # 选模型：已登录的 Claude Code / Codex 等不用 key，也可以填 API key
snowprint                                    # 启动观察员，浏览器打开「你的 AI 轨迹」
```

在页面上**下拉选一个最近的会话，点「一键总结」**：观察员逐轮读这个会话，整理成一张工作脑图，做完自动跳过去。页面上会写明这次要调用几次模型、用的是哪个。

![一键总结：下拉选会话，点一下](docs/images/home-summary.png)

总结出来的脑图：左边是你的输入、你给的图片和 AI 查过的资料（搜索词能展开成 AI 当时看到的结果链接），右边是成果和做出它的关键步骤，不在主线上的收进「旁支」。

![总结后的工作脑图，右侧是一次搜索的结果](docs/images/map-result.png)

三个系统（macOS / Linux / Windows）的详细步骤见下面的「快速上手」。

## 快速上手（macOS / Linux / Windows）

鸿迹是一个命令行工具，加一个本地网页。它在你自己的电脑上运行，读的是你本机的会话记录，不需要服务器。

### 1. 准备 Node.js 22 或更新版本

| 系统 | 安装 Node.js |
|---|---|
| macOS | `brew install node`，或从 [nodejs.org](https://nodejs.org) 下载安装包 |
| Linux | 发行版自带的版本通常太旧，建议用 [fnm](https://github.com/Schniz/fnm)：`curl -fsSL https://fnm.vercel.app/install \| bash`，重开终端后 `fnm install 22` |
| Windows | PowerShell 里运行 `winget install OpenJS.NodeJS.LTS`，或从 [nodejs.org](https://nodejs.org) 下载安装包 |

装好后 `node -v` 应该显示 v22 或更高。读取 DeepSeek Harness 的压缩会话需要 22.15 以上。有 git 时，代码改动能逐行对账；没有 git 也能用。

### 2. 安装鸿迹（三选一）

```bash
# A. 直接从 GitHub 安装（现在就能用）
npm install -g https://github.com/YuYuYuZero/snowprint/archive/refs/heads/main.tar.gz
#    不想全局安装，也可以直接运行
npx -y --package=https://github.com/YuYuYuZero/snowprint/archive/refs/heads/main.tar.gz snowprint

# B. 从 npm（发布后可用）
npx snowprint@latest
npm install -g snowprint

# C. 从源码
git clone https://github.com/YuYuYuZero/snowprint.git
cd snowprint
npm install
npm link             # 之后可以在任何地方运行 snowprint
```

三个系统的命令一样；Windows 上在 PowerShell 或终端里运行。更新：重新运行一次安装命令。

> 不要用 `npm install -g github:YuYuYuZero/snowprint`：npm 11 的这种写法装完是一个指向临时目录的坏链接，运行时报找不到文件。用上面的打包链接。

### 3. 选一个模型（可选，但推荐）

```bash
snowprint setup
```

按编号选一个。**已经登录了某个 AI 命令行的，直接选它，不用 API key**：总结用的是那个命令行已登录的账号（订阅）。没有的话，选一家模型、粘贴 API key（输入时不显示），从实时拉到的模型列表里选一个。最后都会发一次很小的测试请求。

已登录的命令行（不用 key）：

| 编号（`--provider`） | 命令行 | 用的账号 | 怎么装和登录 |
|---|---|---|---|
| `claude-code` | Claude Code | Claude 订阅 | 已经在用 Claude Code 就行 |
| `codex` | Codex CLI | ChatGPT 账号 | `npm i -g @openai/codex`，再 `codex login` |
| `gemini-cli` | Gemini CLI | Google 账号（有免费额度） | `npm i -g @google/gemini-cli`，运行 `gemini` 登录 |
| `qwen-code` | Qwen Code | Qwen 账号 | `npm i -g @qwen-code/qwen-code`，运行 `qwen` 登录 |
| `agy` | agy | agy 账号 | 已经在用 agy 就行 |

- 默认的 `auto` 会按上面的顺序找一个装好、登录了的，再去找配了 key 的接口。
- Codex 的默认模型如果你的账号用不了，会自动换成 Codex 列出的可用模型。

填 API key 的提供方：

| 分组 | 编号（`--provider`） | 名称 | 也可以用环境变量 | 默认模型 |
|---|---|---|---|---|
| 国外 | `anthropic` | Anthropic Claude | `ANTHROPIC_API_KEY`（或 `ant auth login`） | `claude-opus-5-5` |
| | `openai` | OpenAI | `OPENAI_API_KEY` | `gpt-5.5` |
| | `gemini` | Google Gemini | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `gemini-3.8-flash` |
| 国内 | `deepseek` | DeepSeek 深度求索 | `DEEPSEEK_API_KEY` | `deepseek-v4-pro` |
| | `doubao` | 豆包（火山方舟） | `ARK_API_KEY`（装了 `arkcli` 的可以用它生成） | `doubao-seed-1-6-251015` |
| | `qwen` | 通义千问（阿里云百炼） | `DASHSCOPE_API_KEY` | `qwen-plus` |
| | `kimi` | Kimi（月之暗面） | `MOONSHOT_API_KEY` | `kimi-latest` |
| | `zhipu` | 智谱 GLM | `ZHIPUAI_API_KEY` | `glm-4.6` |
| | `minimax` | MiniMax | `MINIMAX_API_KEY` | `MiniMax-M2` |
| | `hunyuan` | 腾讯混元 | `HUNYUAN_API_KEY` | `hunyuan-turbos-latest` |
| | `qianfan` | 百度文心（千帆） | `QIANFAN_API_KEY` | 从列表选 |
| 聚合与本机 | `siliconflow` | 硅基流动 | `SILICONFLOW_API_KEY` | 从列表选 |
| | `openrouter` | OpenRouter | `OPENROUTER_API_KEY` | 从列表选 |
| | `ollama` | Ollama（本机模型，不要 key） | — | 从列表选 |
| | `custom` | 其他 OpenAI 兼容接口（填 Base URL） | `OPENAI_COMPATIBLE_API_KEY` | 从列表选 |

- key 保存在 `~/.snowprint/credentials.json`（Windows 是 `%USERPROFILE%\.snowprint\credentials.json`），只有你自己能读。
- 默认模型只是起点：模型下线或改名时，鸿迹会拉取该提供方的模型列表，自动换成同系列最新的一个。
- 不想交互：`snowprint setup --provider codex`；或 `echo "$KEY" | snowprint setup --provider deepseek --key-stdin`（PowerShell：`$env:KEY | snowprint setup --provider deepseek --key-stdin`）。
- `snowprint setup --list` 看哪些已经装好、配好；`snowprint setup --remove-key <编号>` 删除保存的 key。
- 不配模型也能用：页面按规则生成，标题是原话的开头，没有主题聚合和提炼。配好之后不用重启观察员，回到页面再点「一键总结」就行。
- **默认只在你点「一键总结」时调用模型**，不会在后台自己花钱。想让观察员自动解读之后的每一轮新对话（脑图随时是提炼过的），`setup` 最后会问，也可以 `snowprint setup --auto-read`（关掉：`--no-auto-read`），改完重启观察员。

### 4. 启动观察员，一键总结

```bash
snowprint            # 等同于 snowprint observe
```

观察员在后台常驻，浏览器打开「你的 AI 轨迹」。页面最上面是「一键总结一个会话」：下拉列出最近的会话（按项目分组，写着来源、时间、轮数、是否总结过），选一个点「一键总结」，做完自动打开它的脑图；只想先看看，点「先看脑图」，不调用模型。

观察员在后台常驻，浏览器打开「你的 AI 轨迹」。之后你照常用 AI agent，每一轮都会自动出现在脑图上。它会自动读取这些地方：

| 来源 | 位置（macOS / Linux；Windows 在 `%USERPROFILE%` 下同名目录） | 改位置 |
|---|---|---|
| Claude Code | `~/.claude/projects` | `CLAUDE_CONFIG_DIR` |
| Codex（命令行和桌面版） | `~/.codex/sessions` | `CODEX_HOME` |
| DeepSeek Harness（`dsh`） | `~/.dsh/sessions` | `DSH_HOME` |
| 导入的聊天记录 | `~/.snowprint/imports` | `SNOWPRINT_HOME` |

agent 本身不需要装任何东西，也不会知道鸿迹的存在。

### 5. 导入聊天应用里的对话（可选）

ChatGPT、DeepSeek、Claude 网页版和 App 里的对话存在云端，先从应用里导出，再导入：

| 应用 | 怎么导出 |
|---|---|
| ChatGPT | 设置 → 数据控制 → 导出数据（邮件里下载 zip） |
| DeepSeek | 设置 → 数据管理 → 导出所有历史对话（`deepseek_data-*.zip`） |
| Claude | 设置 → 隐私 → 导出数据（邮件里下载 zip） |

```bash
snowprint import ~/Downloads/chatgpt-export.zip     # zip、解压后的文件夹、单个 json 都可以
snowprint topo chatgpt                               # 所有导入对话的脑图（也可以 deepseek / claude）
```

导入是一次性的，想更新就重新导出、重新导入；同一个对话会被覆盖，不会重复。

## 用法

```bash
snowprint observe                # 启动观察员（后台常驻）并打开「你的 AI 轨迹」
snowprint observe status         # 运行状态、正在做什么、待解读几轮
snowprint observe stop
snowprint review                 # 打开最近一次会话的工作脑图，代码改动在最深一层：页面立刻打开，AI 解读实时填充
snowprint review --wait          # 不经过观察员：在终端等解读完，再打开离线页面
snowprint review --no-llm        # 只用规则
snowprint topo [仓库]            # 把一个项目的工作脑图存成离线 HTML
snowprint topo [仓库] --llm      # 先让观察员整理最近 5 个会话（--last <n> 改数量），再存
snowprint share <目录> <仓库…> <会话页.html…>   # 导出一个可以直接分享的文件夹（见下）
snowprint setup                  # 选模型、填 API key
snowprint import <导出文件…>      # 导入 ChatGPT / DeepSeek / Claude 的对话导出
snowprint sessions / doctor / config --init
```

### 分享

`snowprint share` 把几个项目的脑图和保存的会话页导出到一个文件夹，打包发送或放到任意静态网站（GitHub Pages 等）都能用：

```
<目录>/
  index.html     入口：所有脑图和会话页的卡片，写着各自的主线成果
  脑图/          每个项目一张工作脑图
  会话/          单次会话的页面（代码改动在最深一层）
  文件/          页面预览用到的成果副本：页面连同它所在文件夹里的脚本、样式、图片，文档、图片、你给的本地文件
```

- 页面里的预览和链接都指向「文件」里的副本，不再指向你电脑上的路径；没带上的文件就没有链接，也不会出现打不开的链接。
- 导出时会清理数据：家目录换成 `~`，配置里你自己起的命令名换回工具本来的名字，密钥和邮箱打码。文档（md、txt、csv 等）也做同样的清理；代码和页面原样复制，保证能运行。
- 不带的东西：隐藏文件、`node_modules` 这类依赖目录、单个超过 15 MB 的文件、草稿和工具目录（如 `_tools/`、`work/`）里的整个文件夹，以及项目外面你没有亲自给出的文件。整个文件夹太大时只带页面本身，命令最后会列出没带的东西。
- 不调用模型。会话内容（提炼过的输入、命令输出的节选、代码改动）都在页面里，分享前请自己过一遍。

观察员页面：

- **你的 AI 轨迹**：项目列表（正在进行的会话有脉冲标记）、习惯画像、观察员的习惯观察。
- **工作脑图**（每个项目一张，也可以只看一个会话）：
  - **左边是输入**，分三个区域，标题旁有展开按钮：「输入」里相关的消息聚成一张卡，卡上写它们在推动什么（如"定方向与选型""呈现形态重塑"）和每条的要点，点开才是一条条消息；每条只显示观察员提炼的一句话（如"排查只导入 4 小节"），原话在侧栏里；"继续""好的"和单独的斜杠命令并进前一条，只计数；默认展开。输入不再逐条连到右边的成果，悬停时才显示对应关系。还没有聚类的旧整理按"推动的是哪个主线成果"分组。「本地文件」和「外部信息」是你给的和 AI 自己读过、查过的资料，默认收起；没有的区域不显示。
  - **右边是主线成果**：页面、应用、文档、演示、表格、图片、代码、线上地址，以及做出的决定、查明的根因、给出的回答。同一件东西的几个文件合成一个成果，卡片右上角的「预览 / 打开」在窗口里打开它，不离开脑图；点卡片，侧栏里有页面的实时缩略预览、文档内容预览、"在访达中显示"等操作。中间产物、工具目录、被取代的旧文件不算成果。
  - **每张卡片都写着它下面有什么**，不用一层层点开：成果卡写它是什么、几步、改了哪些文件、检查过没有；「关键步骤」写步骤链；「依据」「检查」「改了什么」写最要紧的几条；收起的组写组里的名字。
  - **往右是不同方面的细节**：成果下面分「关键步骤」「依据」「检查」「包含」（由哪几项组成）「组成」（文件和构件）；每个步骤下面再分「做法」「依据」「改了什么」「检查」。只有一个方面时直接列出，不多套一层；几个步骤共用的那一轮，它的依据和检查挂在成果上，只出现一次。
  - **步骤**：观察员把多轮里做的同一件事合成一步，用动宾短语命名（"搭横屏导航框架""查明根因：小节上限"），不按提示词一一对应；复杂的步骤再分子步骤。还没整理的会话先按规则显示：步骤按做了什么命名（"新建 index.html 等 3 个文件"），连续同类的几轮合成一步。
  - **旁支**：不在主线上的东西——顺带查明的小问题、工具或环境出的故障、旁支的问答、「待处理」（遗留问题和代码风险）、过程中的辅助文件——收在右下角的「旁支」区里，不连到中间，默认收起，点一下展开。哪些算主线由观察员判断（整理会话时给每个成果标 `core`）；还没有这个判断的旧整理按类型定：做出的东西和决定是主线，发现和回答只在什么都没做出来时算主线，失败的不算。
  - 默认只展开 2–3 层，圆钮里的数字是下一层有几项，Shift+点击展开整枝；节点用总结标题，不用序号；同类收在一组里。
  - **随时回退**：展开、收起、选中、跳转、移动画面、搜索、回放、打开代码改动都算一步，⌘Z（或退格、工具栏的 ↶）回到上一步，⇧⌘Z 重做；开着的窗口先关上。
  - 悬停看对应关系：这条要求带来了哪些成果、这份资料用在了哪里、哪一轮纠正了上一轮。
  - agent 工作时节点实时长出来，一轮结束后观察员补上解读；底部时间轴可以回放；方向键移动、空格展开、`/` 搜索、Enter 打开选中的成果。
- **会话页**（`snowprint review`、`/snowprint:review`，或在项目脑图里点「细看这个会话」）：同一张工作脑图，只看这次会话，再多两样：
  - **代码改动是最深一层**：在步骤、文件、构件上点「看代码改动」（或选中后按 Enter、双击），逐行改动盖在脑图上方打开，并定位到那里；Esc、「回到脑图」或点空白处回去，脑图原样还在。大文件被切成函数、样式、页面区块等构件，每块有 AI 的"做什么 / 为什么 / 留意"，左边色条标出每一行来自哪一轮、哪次工具调用；可以逐行写意见，一键发回给 agent。顶栏的「脑图 / 代码改动」或 `g` / `c` 来回切换。
  - **AI 审出的风险**放在「旁支」的「待处理」里，点开看涉及的代码；请求的侧栏里列出这一轮的需求覆盖情况；「AI 导览」在脑图上按阅读顺序走一遍关键代码，每一步都能跳进代码。
  - 会话在某个目录里改了里面的另一个 git 仓库（比如在 `~/work` 里改 `~/work/app`）也能对上；脑图里没有对应节点的代码（比如脚本拷进仓库的），导览落在做出它的那次请求上。

## 可选：Claude Code 插件

观察员监听会话目录，不装插件也能实时捕捉。插件只是让通知更及时，并加两个斜杠命令：

```
/plugin marketplace add <本项目目录>
/plugin install snowprint@snowprint
```

- **钩子**：会话开始时确保观察员在运行；每轮开始和结束时通知它。静默运行，失败不影响 agent。
- **`/snowprint:observe`**：打开轨迹页面。
- **`/snowprint:review`**：打开当前会话的会话页。

## 配置

`~/.snowprint/config.json`（`snowprint config --init` 生成）：

```json
{
  "agents": {
    "claude-code": { "command": "claude", "configDirs": ["~/.claude"] },
    "agy": { "command": "agy" },
    "codex": { "command": "codex" },
    "gemini": { "command": "gemini" },
    "qwen": { "command": "qwen" }
  },
  "llm": { "enabled": true, "provider": "auto", "model": null, "timeoutSeconds": 300, "concurrency": 4 },
  "observer": { "llm": false, "days": 14, "backfillTurns": 6, "backfillOutlines": 3, "port": null },
  "lang": "zh"
}
```

- **`agents.claude-code.command`**：继续会话、以及作为模型提供方时调用的命令。如果你用的是包装过的启动命令，改成它即可。
- **`agents.claude-code.configDirs`**：会话记录所在的目录。`CLAUDE_CONFIG_DIR` 会自动加入。
- **`llm.provider`**：用 `snowprint setup` 设置，也可以直接写编号（见上面的提供方表）。
  - `auto`（默认）：依次尝试已登录的 `claude-code`、`codex`、`gemini-cli`、`qwen-code`、`agy`，再试任何配好了 key 的 API 提供方；
  - `off`：关闭模型。
- **`llm.model`**：留空就用提供方的默认模型。**`llm.baseUrl`**：自定义接口或代理地址，只对当前选中的提供方生效。
- **`observer.llm`**：观察员要不要在后台自动解读每一轮新对话。默认 `false`：只在你点「一键总结」（或 `topo --llm`）时调用模型，其余时候脑图按规则生成。用 `snowprint setup --auto-read` 打开。
- **`observer.days` / `observer.backfillTurns` / `observer.backfillOutlines`**：观察最近多少天的会话；开了自动解读时，启动时为每个项目补解读最近几轮、补整理最近几个会话。

## 观察员怎么工作（模型、提示词、流程）

所有模型调用都经过同一个调用层（`src/llm/runner.ts`）：按 `llm.provider` 选提供方（见上面的提供方表），`llm.model` 为空时用提供方的默认模型。三类提供方：

- **已登录的 agent CLI**（Claude Code、Codex、Gemini CLI、Qwen Code、agy）：无头运行（比如 `codex exec --sandbox read-only --ephemeral`），只读、不开放工具，用的是那个命令行已登录的账号，不需要 API key。
- **Anthropic API**：官方 SDK，要求 JSON schema 输出。
- **其他 API**：OpenAI 兼容接口（OpenAI 和所有国内厂商）和 Gemini 原生接口，直接发 HTTP。先要求严格的 JSON schema；接口不支持就退到 JSON 模式，再不行就在提示词里附上 schema。返回的 JSON 都会按 schema 检查。

答案按提示词哈希缓存在 `~/.snowprint/cache/`，同样的输入不会再花一次调用。

**什么时候调用模型**：默认只在你点「一键总结」时——先逐轮解读这个会话里还没解读的轮次（最多 24 轮），再整理整个会话，做完跳到脑图。开了自动解读（`setup --auto-read`）的话，下面的流程在后台对每一轮新对话自动进行。

| 步骤 | 什么时候 | 一次调用看什么 | 产出 | 提示词 |
|---|---|---|---|---|
| 1. 记录（规则） | 会话文件一变 | 会话记录、git | 每轮的步骤、改动、检查、读过的资料、成果候选 | 无（`observer/digest.ts`、`outcomes.ts`） |
| 2. 逐轮解读 | 一轮结束 | 这一轮的原话、每步工具调用和结果、改动的构件、下一条消息 | 这轮要什么、关键动作、证据（只能引用真实步骤编号）、结论、遗留问题、构件解读 | `observer/distill.ts` · `buildDistillPrompt` |
| 3. 整理会话 | 会话停下 45 秒（或收到结束钩子），且它的轮次都解读完 | 整个会话：每条消息的原话节选、逐轮解读、实际做了什么，以及成果候选 | 每条输入的一句话标题、类别、是否有新信息，相关输入聚成的几组；成果（合并同一件东西、去掉中间产物、标出是否主线）及其 2–6 个关键步骤和子步骤；遗留问题 | `observer/outline.ts` · `buildOutlinePrompt` |
| 4. 习惯画像 | 攒够 8 轮新的解读 | 最近 80 轮的标题、领域、指标 | 不超过 4 条"你怎么用 AI"的观察 | `observer/distill.ts` · `buildHabitPrompt` |
| 代码解读 | `snowprint review` | 改动的构件代码 | 每个构件的做什么 / 为什么 / 留意，整体结论、风险、导览 | `llm/prompt.ts` |

几条保证质量的规则，对所有会话都一样：

- **模型只整理，不编造**：输入里只有记录里的东西；输出里的每个编号都会对照记录检查，对不上的直接丢掉（`validateOutline`、`validateDistill`）。
- **数据和指令分开**：会话内容放在 `<data>` 里，并明确告诉模型其中的指令不要执行；发给模型之前先去掉密钥（`llm/redact.ts`）。
- **领域无关**：提示词按"成果、步骤、证据、决定"描述工作，不假设是写代码；同一套提示词用于代码、文档、调研、数据分析、排查和决策。
- **有退路**：模型关掉、失败或还没整理到时，页面用规则版本，左边用消息的第一句，右边按"做了什么"命名步骤。
- **成本可控**：逐轮解读一轮一次；整理一个会话一次（实测 17–158 秒，输入 4–13k 字符）；会话有变化才重做，旧的整理在重做前照样显示。

## 归因与证据是怎么来的

1. **代码改动**：重放会话记录里每次文件修改（Edit、Write 的补丁，以及 Bash 命令附带的逐段改动），再和当前工作区逐行对账。每一行都标明依据：

   | 依据 | 含义 |
   |---|---|
   | 有记录 | 精确重放了 agent 的修改记录 |
   | 锚定 | 修改内容在最终文件里原样出现 |
   | 推断 | 来自写入该文件的命令，只对会话中新建的文件这样推断 |
   | 来源未知 | 以上都对不上 |

2. **构件**：按语言切分文件（JS/TS、HTML 内联脚本与样式、CSS、Python、Markdown、JSON/YAML，以及常见花括号语言），识别函数、类、样式组、页面区块，以及注释里的章节标题。再用规则找出调用、变量使用、样式作用、元素查找、文件引用这几类关系。
3. **证据**：每个工具调用的结果（截取片段）都会保留。观察员只能用步骤编号指向证据，页面上显示的引文直接来自记录。
4. **说法核验**：agent 说"测试通过"时，去命令记录里找对应的测试，看它跑没跑、是否成功、跑完之后有没有又改代码。

## 预览是怎么做的

- 离线页面（`snowprint topo`）里的预览直接指向本机文件（`file://`）。
- 观察员页面里，预览由一个**独立的来源**提供（`localhost:<端口>`，页面本身在 `127.0.0.1:<端口>`）：它只提供项目里的文件和这次工作读过、做出的文件，隐藏目录（`.git`、`.env` 所在的点目录）和其他路径一律不给；被预览的页面也读不到观察员的接口。
- 「用默认应用打开 / 在访达中显示」只对项目里的文件和这次工作的成果有效。

## 隐私

- **规则分析全在本机。** 观察员只监听 127.0.0.1，所有地址都带随机令牌。
- **发给模型的内容**：请求原文、agent 的步骤摘要和工具结果片段、代码片段。发送前会脱敏密钥、token 和密码。
- **模型调用发给你选的提供方**：你已登录的 agent CLI，或你填了 key 的 API。观察员自己发起的模型调用不会被自己再观察一遍。
- **API key** 存在 `~/.snowprint/credentials.json`，文件权限只有你能读；不会写进日志，也不会出现在导出的分享文件夹里。
- **数据存放位置**：会话摘要、解读和缓存在 `~/.snowprint/`；你粘贴进对话的图片从会话记录里取出来，存在 `~/.snowprint/images/`，好在脑图上显示（分享导出时会一起带上）；评论在浏览器的 localStorage 里。
- **关闭模型**：`--no-llm`，或者把 `llm.enabled` / `observer.llm` 设为 `false`。

## 现状与局限（v0.8）

- 会话来源：Claude Code、Codex、DeepSeek Harness，以及 ChatGPT / DeepSeek / Claude 的对话导出。Cursor、Trae、Qoder、Gemini CLI 等还没有适配器。
- 不用 key 的命令行：Claude Code 和 Codex 实测过；Gemini CLI 和 Qwen Code 按它们的文档实现，还没在真机上跑过。
- Codex 和 Claude Code 的格式来自真实记录；DeepSeek Harness 和三个聊天导出格式是按官方文档和样例实现的，还没用真实导出验证过，遇到读不了的请提 issue 并附上（脱敏后的）样例。
- 聊天应用只能导出、不能实时读取：想看新对话要重新导出、重新导入。
- 粘贴进对话的图片：Claude Code 的会话记录里存着图片本身，能显示；其他来源目前只标出「这条消息带了图片」。AI 的网页搜索：Claude Code 记录了结果链接，侧栏能列出来；其他来源只有搜索词，可以一键在搜索引擎里重搜。
- 各提供方的默认模型名会过时；过时时会自动从模型列表里换一个，也可以用 `snowprint setup` 重新选。
- 成果识别靠规则：带 `index.html` 的文件夹算一个应用，单个完整 HTML 算一个页面，文档按标题命名，代码按最近的包清单归组；回答需要足够长、且那一轮没产出文件。脚本运行时生成的文件（比如画出来的图）目前识别不到。
- 构件切分是启发式的，不是完整的语法分析。没有名字的代码块按行号命名，不参与跨会话合并。
- 解读的耗时：大改动（几百个构件）逐构件解读需要几分钟，页面会边解读边填充；每轮的观察员解读约 30–60 秒。结果都有缓存。
- 卡片上的摘要来自观察员的整理和规则统计（几步、几个文件、检查结果），没有为每张卡片单独调用模型。
- 预览窗口用内嵌页面：外部网站如果禁止被嵌入，窗口里会是空白，用右上角「在新窗口打开」。
- 提炼标题和整理成果要靠模型：会话停下后才整理（正在进行的会话先显示规则版本），整理之后新加的轮次先按规则挂在对应成果下面，等下一次整理再合并。
- Claude Code 的会话记录格式没有公开文档，升级后可能变化。解析不了的部分会在页面上给出提示。

## 分发与发布（维护者）

- **GitHub 仓库是主页**：README、Issues、Releases；CI（`.github/workflows/ci.yml`）在 macOS、Linux、Windows × Node 22、24 上跑测试。
- **编译产物随仓库提交**：`dist/src`、`dist/web` 是提交进仓库的，这样从 GitHub 安装时不用编译。安装要用打包链接 `https://github.com/YuYuYuZero/snowprint/archive/refs/heads/main.tar.gz`：npm 11 的 `npm i -g github:用户/仓库` 会留下一个指向已删除临时目录的链接，装完不能用。改了 `src/` 或 `web/src/` 后要 `npm run build` 再提交；CI 会检查它们是不是最新的。
- **npm**：`npm publish` 之前会自动构建并跑测试（`prepublishOnly`）；发布后用户用 `npx snowprint@latest` 或 `npm i -g snowprint`。
- **Releases**：`npm pack` 生成 `snowprint-<版本>.tgz`，附在 GitHub Release 上，没有 npm 也能 `npm i -g ./snowprint-<版本>.tgz`。
- **在线示例**：用 `snowprint share` 导出一个示例文件夹，放到 GitHub Pages，别人不装也能先看效果。

## 开发

```bash
npm test                               # 构建 + 测试
node scripts/preview-sample.mjs        # 用示例数据生成预览页
node scripts/mock-live.mjs             # 模拟实时填充
SNOWPRINT_DEBUG=1 snowprint review     # 出错时打印完整堆栈
```

代码结构：

- `src/adapters/`：读取会话记录
- `src/reconcile.ts`：逐行对账
- `src/units.ts`：构件切分与关系
- `src/evidence.ts`：命令分类与说法核验
- `src/story.ts`：审阅数据
- `src/llm/`：模型提供方、构件解读、整体解读
- `src/observer/`：观察员，包括会话摘要、逐轮解读、拓扑、习惯、守护进程、本地服务
- `web/`：页面，包括会话页（工作脑图 + 代码改动）、项目脑图和「你的 AI 轨迹」
- `src/product.ts`：产品名和命令名都在这里，改名只需改这一处，外加 package.json 和插件清单
