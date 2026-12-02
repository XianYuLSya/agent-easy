# agent-easy

防止 AI 把提示词、Skill、插件、MCP 和工具越改越胖、堆成垃圾的极简规范 Skill。

## 解决什么问题

AI 维护 Skill、提示词或工具时有三个通病：
1. **爱加戏解释原因**：满篇“为了彻底杜绝……”，真正要执行的规矩埋在废话里白烧 Token；
2. **拿单次特例冒充共性**：踩一次坑就往通用规则里塞一条专有补丁，越叠越碎；
3. **把复杂度甩给 Agent**：工具做一堆模式配几千字说明书，每次回包还刷一整屏静态状态。

`agent-easy` 用 4 份极短切片把规矩定死——做哪类活只读哪份文件，动笔前先在临时区出五栏纵向变更单（`改前 / 改后 / 改动原因 / 痛点、阻塞 / 期望结果`）供用户审阅确认，点头后再改正文、验完即清零，落进 Agent 视野的只剩纯粹的规矩、行为与最简命令。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `SKILL.md` | 纯分类入口索引（按目标分流，不跨类白读） |
| `通用规范.md` | 第一性原理、只写规矩与行为、禁特例充共性（限 1 直白例）、逐项判去留与单点归并、有错即失职禁推责、会话实地探查、改前五栏变更单 |
| `skill与提示词.md` | 按需挂 `<skills>` 禁占全局提示词、多模块纯索引目录规矩 |
| `工具.md` | MCP / 插件 / CLI 专规：复杂入码只露最简命令（如 ≤20 字级调用说明）、Schema 与回包极简、实景视角展示 |

## 安装

放到对应客户端的 `skills` 目录即可按需触发加载（零全局提示词占用）：

```powershell
# 通用 ~/.agents/skills（Codex / Antigravity 等）
git clone https://github.com/XianYuLSya/agent-easy.git "$env:USERPROFILE\.agents\skills\agent-easy"

# Claude Code
git clone https://github.com/XianYuLSya/agent-easy.git "$env:USERPROFILE\.claude\skills\agent-easy"
```

## 交流

QQ 群：**259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
