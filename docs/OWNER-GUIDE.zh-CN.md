# AI Industry Map 主理人使用指南

这份指南写给网站主理人（不需要会写代码）。所有技术性的事情都可以直接交给 Claude，你只需要在网页上写、在 GitHub 上点几下。

---

## 一、整体是怎么运作的

- **公开仓库** `oscarzhang-research/AI-Industry-Map`：网站代码、五层框架、公司库、每日行情、公开研报、你选择公开的观点。任何人都能看。
- **私有仓库** `oscarzhang-research/AI-Industry-Map-private`：你的私有观点和笔记、卖方研报 PDF、私有报告。只有你能看。
- **网站**：GitHub Pages 免费托管，地址将是 `https://oscarzhang-research.github.io/AI-Industry-Map/`（正式上线后生效）。
- **行情**：每个交易日亚洲收盘后、美股收盘后自动更新（GitHub Actions 自动运行，不需要你做任何事）。
- **你写东西**：在网站上登录后直接写，点保存即可。私有内容只进私有仓库；公开内容会自动生成一份“脱敏副本”放进公开仓库。

---

## 二、一次性设置（约 15 分钟）

### 第 1 步：创建私有仓库

1. 打开 github.com，右上角点 **+** → **New repository**。
2. Owner 选 `oscarzhang-research`，Repository name 填 **`AI-Industry-Map-private`**（必须一字不差）。
3. 选择 **Private**（非常重要）。
4. 勾选 **Add a README file**。
5. 点 **Create repository**。

### 第 2 步：让 Claude 能访问这个私有仓库

Claude 需要通过 “Claude GitHub App” 访问仓库，才能帮你把卖方 PDF 等私有材料放进去、翻译你的笔记。

1. 打开 https://github.com/apps/claude/installations/select_target ，选择你的账号 `oscarzhang-research`。
2. 在 **Repository access** 里，如果是 “Only select repositories”，把 **AI-Industry-Map-private** 加进去（公开仓库 AI-Industry-Map 也要在列表里），点 **Save**。
3. 回到和 Claude 的对话，告诉 Claude：“私有仓库建好了”。Claude 会把已经整理好的卖方研报和私有报告放进去。

### 第 3 步：开启网站（GitHub Pages）

1. 打开公开仓库 `AI-Industry-Map` → **Settings** → 左栏 **Pages**。
2. **Build and deployment** → **Source** 选择 **GitHub Actions**。
3. 告诉 Claude：“合并到 main 并上线”。Claude 会把实验版本合并进主分支，网站约 3 分钟后可以访问。

### 第 4 步：生成网站登录用的 Token（钥匙）

网站没有账号密码系统，你用一把只对这两个仓库有效的 GitHub “钥匙”登录。

1. github.com → 右上角头像 → **Settings** → 左栏最下面 **Developer settings**。
2. **Personal access tokens** → **Fine-grained tokens** → **Generate new token**。
3. 填写：
   - **Token name**：`AI Industry Map`
   - **Expiration**：建议选 1 年（到期后按同样步骤再生成一把）
   - **Resource owner**：`oscarzhang-research`
   - **Repository access**：选 **Only select repositories**，勾选 `AI-Industry-Map` 和 `AI-Industry-Map-private` 两个
   - **Permissions → Repository permissions**：
     - **Contents**：**Read and write**（必需）
     - **Actions**：**Read and write**（可选，用于在网站上点“立即刷新行情”）
     - Metadata 会自动设为 Read-only，不用管
4. 点 **Generate token**，复制以 `github_pat_` 开头的那一串。**它只显示一次**，建议存进密码管理器。

### 第 5 步：在网站上登录

1. 打开网站，点右上角的 **Sign in**（手机上：右上角菜单 → **Sign in & settings**）。
2. 在 **Owner sign-in** 粘贴 token，点 **Sign in**。
3. 看到 “Signed in as oscarzhang-research” 和 “Vault loaded” 就成功了。右上角会出现 **New view** 按钮和 “Owner” 标记。

每台设备（电脑、手机）各登录一次即可。在别人的电脑上用完记得点 **Sign out**。

> 还没登录也可以先体验：点预览版顶部横幅里的 **Try the editors**，或 Sign in 页面里的 **Start demo mode**。写的东西只存在当前浏览器，不会上传。

---

## 三、日常使用

### 早上：看新闻、记笔记

- 新闻每天早上自动更新（见第四部分“每天早上的自动任务”）。首页下方和 **News** 页面按五层列出最新的重要新闻（带圆点的是重点）。**Brief** 区块是每层最近十天最重要的三条。
- 看到值得记的，点 **Save as note**：自动带上标题、摘要、来源链接和相关公司，你在 “My take” 后面写自己的看法即可（中文没问题）。
- 随手记：右下角 **Quick note**。

### 写观点（核心功能）

点右上角 **New view**。上面是结构化字段，下面全是可选的自由文本，两者结合：

| 网站上的字段 | 含义 |
| --- | --- |
| About | 观点对象：一家公司 / 一个行业或层 / 一个主题 |
| Direction | 看多 Long、看空 Short、观察 Watching、中性 Neutral |
| Conviction | 信心 1–5 |
| One-line conclusion | 一句话结论（会显示在卡片和地图上） |
| Base price | 基准价：默认是写观点时的最新收盘价，可以改；点 “use it” 一键填入 |
| Target / Stop | 目标价 / 止损价（可选） |
| Horizon | 持有期限（月数，或截止日期） |
| Scenarios | 牛市 / 基准 / 熊市情景价格和概率，网站自动算加权回报 |
| Core logic | 核心逻辑与产业最新动态 |
| Variant perception / Consensus | 你和市场共识的不同之处 / 市场共识 |
| Bear case | 最强的反方论点 |
| Valuation | 估值 |
| Validation signals | 关键数据与验证信号（可设检查日期和状态：待定 / 已验证 / 部分 / 已证伪） |
| Risks and falsification | 风险与证伪条件（写清楚“出现什么就说明我错了”） |
| Catalysts | 催化剂（带日期的会出现在 Calendar 日历里） |
| Industry updates | 跟踪更新（也可以在观点页面底部直接加） |
| Related tickers | 相关标的：同样受益、受损、对冲、同行、供应商、客户 |
| Research behind this view | 引用的研报 |
| Plan / Position | 交易计划 / 仓位（默认不公开） |
| Free-form notes | 任何不适合放在上面的内容 |
| Visibility | 私有（默认）或公开 |

保存后，观点页面会显示：自写观点以来的收益、相对基准指数的超额收益、距离目标价还有多少、价格图上的基准线 / 目标线 / 止损线，以及相对基准的走势图。

### 每天的价格和“判定”

- 价格每个交易日自动更新，不用管。
- 当收盘价触及目标价、止损价，或到达期限时，观点页面和 **Inbox** 会出现提示，比如 “the close on Oct 3 reached your target”。**系统不会自动改状态**，你点 **Mark target hit**（或 “Not now”）确认。
- 修改方向、信心、目标价、止损或期限时，网站会请你写一句原因，自动记录成一条带日期的版本（Revisions），历史永远保留。
- 观点结束时，在编辑器 **Status and review** 里写复盘（Post-mortem）。

### 估值、财报和行业指标（自动更新）

- **估值历史**：每个交易日自动记录每家公司的市盈率（P/E，过去和预期）、EV/EBITDA、市销率、分析师目标价和评级（数据来自 Yahoo Finance，从 2026 年 10 月 13 日开始积累）。
  - 公司页面的 **Valuation over time**：估值随时间的变化（攒满 5 天后出图）。
  - 观点页面右侧的 **Valuation then and now**：你写观点那天的估值和现在对比。10 月 13 日之前写的观点没有“当时”的数据，会注明。
  - ADR（比如 TSM）这类交易币种和财报币种不同的股票，Yahoo 的市销率和 EV/EBITDA 经常算错，网站不显示这两项。
- **财报追踪**：
  - 首页 **This week's reports**：过去一周已发布的财报（EPS、营收和市场预期的差距，以及财报前后两个交易日的股价变化）和未来一周要发布的公司。
  - 公司页面 **Results against consensus**：下次财报日期、市场预期，以及过去几个季度的实际结果对比预期。
  - 观点卡片上会出现 **Reports Oct 27**（快发财报了）或 **Reported Oct 9 · EPS +8% vs est.**（刚发完），提醒你回头看看这个观点。
  - 每天早上的自动任务会为刚发完财报的重要公司写一条新闻：关键数字对比预期，附公司公告链接。
- **行业指标**：顶部导航 **Indicators**，每一层的页面也有 **Key numbers for this layer**：
  - 云厂商资本开支、电力公司资本开支、AI 芯片公司营收、软件公司营收增速（来自美国 SEC 财报）。
  - 台积电月营收、台湾 AI 供应链（服务器、PCB、散热、电源、芯片）月营收同比（来自台湾证交所和柜买中心）。
  - 存储合约价（TrendForce 每季度的预测和实际涨跌幅，每个数字都链接到原始新闻稿）。
  - 私有模型公司的最新估值。
  - 公司页面也会显示该公司每季度（或每月）的营收图。

### 周报 / 半月报 / 月报

- **Journal** → **New entry**：选择周期（周 / 两周 / 月 / 季），自带模板（本期变化、瓶颈移到哪里、我的观点被验证或挑战、下期关注），可以勾选这一期写过的观点和笔记。
- **Update outlook**：更新“当前瓶颈在哪里”和五层各自的立场。每次更新会保存为新的快照，历史判断自动形成时间线，首页右上角显示最新判断。

### 研报库

- **单篇上传**：**Research** → **Add a report**：
  - Claude 写的 HTML 报告：默认公开。上传时网站会自动检查个人信息（邮箱、电话、签证或证件用语等）和券商研报的免责声明；查到任何一项，这份报告只能存为私有。想公开的话，让 Claude 做一个去掉这些内容的版本。自动检查不认识人名、学校和公司名：你可以把不想公开的词告诉 Claude，它会记在私有库的设置里，之后每次归档和上传都会一并检查。
  - 卖方 PDF：**永远私有**，只存在私有仓库，只有你登录后能打开。
- **批量上传**（几十上百份时用这个）：
  1. 打开私有仓库 https://github.com/oscarzhang-research/AI-Industry-Map-private ，点进 `inbox` 文件夹。
  2. 点 **Add file** → **Upload files**，把文件拖进去（一次最多 100 个，单个文件不超过 25 MB），再点 **Commit changes**。
  3. 第二天早上的自动任务会自动归档（等不及也可以告诉 Claude：**“收件箱里有新研报，帮我归档”**）。Claude 会逐份读取，写英文标题和摘要，做隐私检查：卖方 PDF 一律私有；Claude 写的 HTML 通过检查后公开，含个人信息的留在私有区，并告诉你是哪几份。
  - 文件先进私有仓库，所以 Claude 检查完之前什么都不会公开。
- 研报按月份 / 公司 / 行业分组，每组默认显示最近 5 篇，其余折叠。
- 双语报告可以在阅读页右上角切换 English / 中文。

### 示例内容

- 网站默认显示示例：标着 **Example** 的观点、笔记和周报，帮访客看懂网站怎么用。它们不是你的观点。
- 想关掉：登录后点右上角 **Owner** 进入 Settings → **Example content** 选 **Hidden**。约两分钟后网站重新生成，所有人（包括你自己）都看不到示例。想恢复就选 **Shown**。

### Inbox（待办）

顶部导航的 **Inbox**（登录后出现）：待确认的价格判定、到期该复查的观点、待翻译的中文内容、未读的私有研报。

### 观点提醒（邮件）

- 每天两次（纽约时间早上约 7:45 和晚上约 7:55），私有仓库会自动检查你的观点，有以下情况就在私有仓库开一个标签为 **view-alerts** 的 issue，GitHub 会发邮件给你：
  - 收盘价触及目标价或止损，或到期（仍需你在网站上确认）。目标价和止损价都由你在观点里自己填写（编辑器里的 Target 和 Stop），系统不会替你设定；没填止损的观点就不会有止损提醒
  - 距离目标价或止损不到 3%
  - 到了你设定的复查日期
  - 观点里的公司三天内要发财报，或刚发完财报（附 EPS / 营收和预期的对比、股价反应）
  - 观点里的催化剂到期
  - 登录用的 token 两周内到期
- 内容只在私有仓库里，别人看不到。没有新情况时不会重复发邮件；全部处理完后 issue 会自动关闭。

### 卖方观点追踪（只有你能看）

- 登录后，右上角 **More** → **Sell-side calls**：私有仓库里每一份卖方研报的评级和目标价，和之后的股价对比：报告以来涨跌、离目标价还差多少、12 个月内有没有达到目标价。
- 下面还有按券商汇总的命中率。
- 卖方研报的 meta 里要有 broker、rating、targetPrice、priceAtReport 才会出现在这里（Claude 归档时会填）。

### 每周数据底稿

- 每周六早上，自动任务会在私有仓库生成一份周报底稿（Journal 里标着 **Fact pack · draft**）：五层本周涨跌和涨跌最多的公司、你每个观点本周和自开仓以来的表现、本周财报结果和下周财报、行业指标、本周重要新闻、下周日程。
- 底稿只有事实和数字，最后的 **My read**（本周变化、瓶颈在哪里、观点被验证或挑战、下周关注）留给你自己写。写完后在编辑器里删掉 draft 标签即可。

### Token 到期提醒

- 登录后在 Settings → Owner sign-in 里填一下 token 的到期日（创建 token 时 GitHub 显示的日期）。到期前两周，网站顶部会出现提醒，私有仓库也会发提醒邮件。GitHub 自己也会在到期前一周发邮件。

---

## 四、翻译：你写中文，访客看英文

- 你可以全部用中文写。公开页面会显示英文翻译，访客可以点 “中文原文” 看原文。
- 翻译由 Claude 完成：每天早上的自动任务会翻译前一天新写的内容。想马上翻译，就对 Claude 说 **“把待翻译的笔记翻译成英文”**。
- 翻译完成前，公开页面显示中文原文，并标注 “EN pending”。
- 之后改了原文，网站会自动识别翻译“过期”，下次一起重新翻译。

### 每天早上的自动任务

- 每天早上约 6:50（纽约时间），Claude 会自动运行一次：收集五层的最新新闻放上网站，翻译待翻译的中文内容，并把你放进私有仓库 `inbox` 的研报归档（规则见“研报库 → 批量上传”，归档结果会写在当天的总结里）。周六还会生成每周数据底稿。
- 跑完后，它会把当天总结的第一行推送到你的手机（需要手机上的 Claude App 允许通知）。完整总结在 claude.ai 里名为 “AI Industry Map morning routine” 的会话中，每天接着往下写。这个会话用久了会变长变贵，每隔一两个月可以对 Claude 说 **“把早上的自动任务换到一个新会话”**。
- 新闻的线索来自 GitHub 每两小时抓取一次的几十个信息源（公司官网新闻稿、监管机构、SEC 公告、行业媒体），Claude 逐条核对原文后才收录。公司发完财报后，还会写一条“关键数字对比市场预期”的新闻。
- 它只改新闻和翻译，不会写或改你的观点，也不会动公司库和代码。每条新闻都要有来源，数字核对不上的会跳过。
- 另有一个工作日下午的自动任务 “AI Industry Map US close refresh”：美股收盘后约 40 分钟（纽约时间下午 4:38）启动一次价格更新。它只做这一件事，不发通知。
- 想暂停或修改：在 claude.ai 的 Routines 页面找到 “AI Industry Map morning update” 或 “AI Industry Map US close refresh”，或者直接告诉 Claude。

---

## 五、隐私

- 观点、笔记、周报 **默认私有**。
- 公开的观点默认 **隐藏** 目标价、止损、情景、交易计划、仓位；可以在编辑器 **Visibility** 里逐条勾选公开。
- 卖方研报受版权保护，永远不会进入公开仓库。
- 你的 token 只保存在你自己的浏览器里，只发给 GitHub。
- 实验版期间网站对搜索引擎设置了不收录（noindex）。
- 含个人信息的报告只放在私有区，不会公开。如果想公开其中某一份，可以让 Claude 先做一个去掉个人信息的版本。

---

## 六、直接交给 Claude 的事（中文说就行）

- “把这个 HTML 报告归档到研究库”（附上文件）
- “把这份卖方 PDF 放进私有库，公司是 SK 海力士”
- “在存储行业加一家公司：Kioxia”
- “这周的新闻帮我更新一下，每一层都要有”
- “把待翻译的笔记翻译成英文”
- “首页的某某改成某某” / “加一个主题：液冷”
- “这个观点改成公开，但不公开目标价”
- “合并到 main 并上线”

---

## 七、常见问题

**保存后公开网站多久更新？** 约 2–3 分钟（GitHub 自动重新构建网站）。私有内容保存后立即生效，只有你能看到。

**价格什么时候更新？** 每天两次：美股收盘后约 40 分钟（纽约时间下午 4:40 左右，由自动任务启动），以及每天早上自动任务提交新闻之后（纽约时间早上 7 点左右，亚洲当天的收盘价在这一次更新）。GitHub 自己的定时任务经常晚几个小时才启动，所以只留作备份（美股收盘后三次）。周末、节假日没有新价格。

**网站坏了我怎么知道？** 每次价格更新完（早上那次和美股收盘后那次），GitHub 会自动检查一遍：价格和新闻是否按时更新、核心公司的价格有没有掉队、新闻源和行业指标是否正常、美股收盘后的价格更新有没有按时启动、自动任务有没有失败。发现问题会在公开仓库开一个标签为 **site-health** 的 issue，GitHub 会发邮件通知你；问题解决后 issue 会自动关闭。收到邮件后，把链接发给 Claude，说“帮我看看网站健康检查的问题”即可。

**登录提示 token 不能用？** 可能已过期或权限不够。按第二部分第 4 步重新生成，然后重新登录。

**换了手机 / 电脑？** 在新设备上打开 Settings 重新登录一次即可。

**不小心删了东西？** GitHub 会保留所有历史版本，告诉 Claude，它可以恢复。

**价格看起来不对？** 拆股会自动处理；如果某只股票的价格明显异常，告诉 Claude 检查 ticker。
