# agent-easy

防止 AI 把提示词、Skill、插件、MCP 和工具越改越胖、堆成垃圾的极简规范 Skill。

## 解决什么问题

AI 维护 Skill、提示词或工具时有三个通病：
1. **爱加戏解释原因**：满篇“为了彻底杜绝……”，真正要执行的规矩埋在废话里白烧 Token；
2. **拿单次特例冒充共性**：踩一次坑就往通用规则里塞一条专有补丁，越叠越碎；
3. **把复杂度甩给 Agent**：工具做一堆模式配几千字说明书，每次回包还刷一整屏静态状态。

`agent-easy` 按任务分类加载规范。修改前在 `.work/changes/` 写五栏纵向变更单（`改前 / 改后 / 改动原因 / 痛点、阻塞 / 期望结果`），列全拟改路径。常规自优化当轮直改，经独立审查验收后清理变更单。触及用户拍板边界的事项先经用户确认。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `SKILL.md` | 纯分类入口索引（按目标分流，不跨类白读） |
| `通用规范.md` | 第一性原理、共性表达、全包单点归并、写前立五栏单与按权放行 |
| `skill与提示词.md` | 按需加载，顶层纯索引，公共规则归共享层，子文件只留差量 |
| `工具.md` | MCP / 插件 / CLI 专规：复杂入码只露最简命令（如 ≤20 字级调用说明）、Schema 与回包极简、实景视角展示 |
| `scripts/guard.mjs` | 三端 `PreToolUse` 0-Token 写前守卫，无合规五栏变更单或漏列目标路径时原地拦截 |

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
