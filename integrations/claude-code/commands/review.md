---
description: 打开本次会话的工作脑图（输入、成果、关键步骤），代码改动在最深一层
argument-hint: "[--llm] [--last N] [--base <ref>]"
allowed-tools: Bash(snowprint:*)
---

下面是 `snowprint review` 为当前仓库生成会话页的结果（默认取最近一次改过本仓库的会话，也就是当前会话）：

!`snowprint review --quiet $ARGUMENTS 2>&1`

请用两三句话向用户转述其中的结论和最需要注意的风险，并给出页面地址。不要自行修改代码：用户会在页面里看脑图、逐行看代码并写意见，然后把"复制反馈"的内容发回给你。

如果上面提示找不到 `snowprint` 命令，告诉用户先在 Snowprint 项目目录里运行 `npm install && npm run build && npm link`。
