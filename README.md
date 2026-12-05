# agent-easy

为 Agent 提供按需加载的编写规范、三端写前守卫和本地反馈工具。规范入口见 [SKILL.md](SKILL.md)。

## 安装

使用 Node.js 22 或更新版本。从发布仓的克隆根目录运行安装器。

```sh
node install.mjs
```

安装器为已存在的 Antigravity、Claude Code 和 Codex 配置守卫和反馈入口。Codex 需要支持 `hooks/list` 的 CLI。找不到 CLI 时传 `--codex <可执行文件>`。Windows 使用 PowerShell 5.1 或更新版本。含空格的 home 可传 `--hook-root <空闲的无空格路径>` 创建受管启动链接。重启或重连客户端后测试反馈入口和写前守卫。

`--home <目录>` 指定隔离安装目录，`--no-sync` 跳过已存在客户端 MCP 配置同步和 LS 刷新。`--uninstall` 卸载套件，`--rollback` 恢复最近一次操作快照。确认新入口可用并关闭旧工具进程后，运行 `--retire-legacy` 清理旧 Skill 和 Stop 注册。快照位于 `~/.agents/agent-easy-install/`。反馈和归档保存在 `~/.agents/feedback/`，可用 `AGENT_FEEDBACK_DIR` 指定其他目录。

恢复反馈箱时，将同一快照的待办、归档和短号号簿目录 `.agent-easy-seq/` 复制到独立目录，保留硬链接关系。核对票据和号簿后再切换反馈箱，保留已有的较新号簿水位。

## 规范送达

明确开发、修改或审查受管内容时，守卫会在模型调用前送达五份完整规范。同一宿主会话在同一物理工作树只需读取当前版本一次。

首次受管写入若尚未送达，完整执行提示中的读规命令，然后重试原写入。读规命令过期或规范换版时，重试原写入可领取新命令。

## 反馈

MCP 服务键为 `agent-feedback`，工具名为 `feedback`。普通新增、查单和结案默认静默。Antigravity 用户可选用桥接适配，向已置顶的维护会话发送显式紧急反馈或阶段汇总。按需加载 [反馈与闭环](反馈与闭环.md)。

新反馈按目标分配短号，例如 `文档生成器/#1`。通过 MCP 结案可传 `target` 和 `done: ["#1"]`，也可在 `done` 里直接使用 `目标/#短号`。旧反馈继续使用完整单号或唯一四位尾号。

```sh
agent-easy 文档生成器 "导出遗漏表头。复用预览列定义。"
agent-easy 文档生成器
agent-easy bind 文档生成器
agent-easy digest 文档生成器
agent-easy -d 文档生成器/#1 --commit <已验证提交号>
agent-easy audit
```

`agent-easy audit` 用于检查历史变更单。已有脚本可继续使用 `agent-feedback`。运行 `agent-easy --help` 查看参数。

## 交流

QQ 群 **259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
