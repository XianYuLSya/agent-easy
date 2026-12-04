# agent-easy

为 Agent 提供按需加载的编写规范、三端写前守卫和本地反馈工具。规范入口见 [SKILL.md](SKILL.md)。

## 安装

使用 Node.js 22 或更新版本。从发布仓的克隆根目录运行安装器。

```sh
node install.mjs
```

安装器为已存在的 Antigravity、Claude Code 和 Codex 配置守卫和反馈入口。Codex 需要支持 `hooks/list` 的 CLI。找不到 CLI 时传 `--codex <可执行文件>`。Windows 使用 PowerShell 5.1 或更新版本。含空格的 home 可传 `--hook-root <空闲的无空格路径>` 创建受管启动链接。重启或重连客户端后测试反馈入口和写前守卫。

`--home <目录>` 指定隔离安装目录，`--no-sync` 跳过已存在客户端 MCP 配置同步和 LS 刷新。`--uninstall` 卸载套件，`--rollback` 恢复最近一次操作快照。确认新入口可用并关闭旧工具进程后，运行 `--retire-legacy` 清理旧 Skill 和 Stop 注册。快照位于 `~/.agents/agent-easy-install/`。反馈和归档保存在 `~/.agents/feedback/`，可用 `AGENT_FEEDBACK_DIR` 指定其他目录。

恢复反馈箱时，将快照复制到独立目录并保留硬链接关系。核对待办和归档后再切换反馈箱。

## 规范和写前守卫

八条规范集中在 [SKILL.md](SKILL.md)。原来的四份细则链接仍可跳转到同一正文。新任务免建五栏变更单，旧单可继续用 `agent-easy audit` 体检。

任务点名本套件、写明受管路径或带有已明确的受管范围时，宿主会在写入前送达规范。同一会话和物理工作树只接收一次同一版本。若守卫首次在写入时识别到受管目标，它会拦下该批写入并给出一整条读规命令。原样执行命令，读完输出后重试写入。

## 反馈

MCP 服务键为 `agent-feedback`，工具名为 `feedback`。Antigravity 默认直接展示 `feedback`，已显式关闭 `eager` 的配置继续生效。普通新增、查单和结案默认静默。Antigravity 用户可选用桥接适配，向已置顶的维护会话发送显式紧急反馈或阶段汇总。

```sh
agent-easy 文档生成器 "导出遗漏表头。复用预览列定义。"
agent-easy 文档生成器
agent-easy bind 文档生成器
agent-easy digest 文档生成器
agent-easy -d <单号> --commit <已验证提交号>
agent-easy audit 0
```

已有脚本可继续使用 `agent-feedback`。`agent-easy audit` 默认列出超过七天或关联反馈已全部归档的旧单，`agent-easy audit 0` 列出全部旧单。运行 `agent-easy --help` 查看参数。

## 交流

QQ 群 **259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
