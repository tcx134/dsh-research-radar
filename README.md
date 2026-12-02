# 研究前沿雷达 / Research Radar

一个 DeepSeek Harness 插件：按你关心的研究方向自动跟踪新论文，用 LLM 总结成结构化卡片，在 Web 面板里看，也可以定时发到邮箱。

## 功能

- **多维度检索**：关键词、作者、期刊、单位、排除词、文献语言。同一维度内取或，维度之间取与。
- **严格过滤**：`MR`、`AI` 这类短缩写容易误命中。strict 模式下只把多词短语、带连字符或长度 ≥ 6 的词当主要关键词，结果必须命中其中之一。
- **多路召回**：OpenAlex 同时走精确短语、相关度检索、高被引三路再合并去重，精度交给本地打分过滤。
- **六个数据源**：OpenAlex、Crossref、PubMed、arXiv、bioRxiv、自定义 RSS。
- **结构化摘要**：输出研究问题、方法、结论、创新点、局限、相关性、标签；三档解析深度控制 token 消耗。
- **质量分与分区**：按期刊影响因子在其子学科内的排位算 Q1–Q4，卡片上单独显示，顶部可按分区筛选。
- **全文精读**：默认只用摘要生成总结。需要深读时点卡片上的「精读」，让 Agent 在新会话里抓全文再讨论。
- **面板与推送**：已读、收藏、按方向与分区筛选、分页；另有论文库（按年份分架）、趋势统计、研究关系网三个页签。纯 Node 实现的 SMTP 客户端，默认每 12 小时扫一次。

## 安装

在 DeepSeek Harness 里用插件管理器把本目录作为本地包安装：

```
plugin_manager install_bundle(target: "<本目录的绝对路径>")
```

装好后 Host 半边立即生效，客户端（面板）半边需要刷新一次页面才会出现在侧边栏。

不想用图形界面的话，等价的命令行方式：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH 安装目录>\DeepSeek Harness.exe' --expose-internals `
  '<DSH 安装目录>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js' `
  plugin --profile desktop add "link:<本目录的绝对路径>"
```

之后还要把 `@local/dsh-research-radar` 加到 profile `package.json` 的 `dsh.profile.bundles` 末尾（插件管理器会自动做这一步）。

代码里没有硬编码路径，整个目录拷到别的机器上也能用，重新 `install_bundle` 一次即可。想保留方向和邮箱配置，把 `%USERPROFILE%\.dsh\research-radar\state.json` 一起拷过去。

## 使用

1. 侧边栏点「研究前沿雷达」→ 切到**研究方向** → **添加方向**。填名称，至少给一项关键词 / 作者 / 期刊 / 单位，勾选要检索的数据库（建议先只勾 OpenAlex）。
2. 点**试检索**看返回结果对不对路，不对就调整关键词，再保存。
3. 切到**设置**：调扫描间隔与每方向抓取数量，按需调解析深度；要收邮件就填 SMTP（QQ 邮箱用 `smtp.qq.com:465` + 授权码）。
4. 回面板点**立即扫描**，之后到点自动扫描，只有新的论文会进面板和邮件。
5. 看过的卡片可以标为已读或收藏；顶部能在全部 / 未读 / 收藏之间切换，也能只勾 Q1、Q2 这类分区。

也可以直接在对话里让 Agent 操作，比如：「帮我加一个方向：金属橡胶，关键词 metal rubber / MR / EMWM，订阅 OpenAlex 和 Crossref」。

> OpenAlex 的检索接口对没带 API key 的请求按 IP 共享一份每日额度，用完了当天就不再返回新的检索结果，表现是「列表能刷新，但一直搜不到新论文」。到 openalex.org/rest-api 申请一个免费 key 填进设置页即可，额度是原来的十倍。

## 配置

在 profile 的 `cordis.patch.yml`（或用 `plugin_manager`）里覆盖以下字段，全部可选：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `dataDir` | `''`（= `DSH_HOME/research-radar`） | 数据目录 |
| `llmProvider` | `''`（= 当前默认模型） | 摘要用的 provider |
| `llmModel` | `''`（= 当前默认模型） | 摘要用的模型 |
| `locale` | `'zh'` | 邮件与摘要的语言，`zh` / `en` |

数据默认存在 `%USERPROFILE%\.dsh\research-radar\state.json`，SMTP 密码只保存在这个文件里，面板返回时脱敏为 `********`。`state.json` 和临时文件都已被 `.gitignore` 排除。

## 结构

```
index.js            Host 半边：HTTP 路由、定时器、Agent 工具
client.js           Client 半边：侧边栏图标 + 面板
radar/              检索、打分、摘要、邮件、质量分、全文、统计、关系网等模块
locale/{zh,en}.json 显示元数据
test/               node:test 单测
```

## 开发

```powershell
# 单测，零依赖
node --test test/*.test.js
# 在 DSH 的 Windows 沙箱里跑要加 --experimental-test-isolation=none
```

## 许可

MIT
