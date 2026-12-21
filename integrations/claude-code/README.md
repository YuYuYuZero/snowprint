# Snowprint for Claude Code

在 Claude Code 里输入 `/snowprint:review`，在浏览器打开当前仓库最近一次 agent 会话的工作脑图，代码改动在最深一层。

- 需要先安装命令行：在 Snowprint 项目目录运行 `npm install && npm run build && npm link`
- 参数会原样传给 `snowprint review`，例如 `/snowprint:review --llm`、`/snowprint:review --last 2`

安装插件：

```
/plugin marketplace add <Snowprint 项目目录>
/plugin install snowprint@snowprint
```
