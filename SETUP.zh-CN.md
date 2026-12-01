# Daily Job Match Alert 使用与来源说明

一句话：这是一个跑在你 Mac 上的夜间求职匹配 agent。它每晚采集公开的实习与应届岗位，用你已有的 Claude 或 ChatGPT 订阅按简历轨道逐一评分，并在本地中枢里生成一页纸的 cover letter。没有 API key，不会自动投递。

## 它每晚做什么

默认每天 **18:00 America/Chicago** 由 launchd 触发一次，无人值守：

1. **采集。** 来源包括公开 GitHub 榜单（SimplifyJobs、Jobright、vanshb03、Zapply、zshah101）、当月的 Hacker News "Who is hiring" 帖、RemoteOK feed、由此前岗位链接（以及手动种子或可选的搜索发现）找到的 Greenhouse / Lever / Ashby / Workday / SmartRecruiters 公开 job board 接口，以及放进 `intake/eml` 的 `.eml` 提醒邮件。每个 board 每晚只轮询一次，带固定 user agent，并使用 ETag / If-Modified-Since 条件请求。
2. **去重。** URL 规范化（去追踪参数、解析跳转）后与 `state/state.json` 比对，同一岗位即使三个来源都列出也只出现一次。
3. **抓 JD。** board 接口直接给出完整正文；其他链接只抓取一次，Workday 页面改走租户公开的 JSON 接口。链接重定向到 Greenhouse、SmartRecruiters、Lever、Ashby 或 Workday 时，也会对最终 URL 走该 ATS 的公开接口（Lever、Ashby 的岗位页同样走接口）。其他页面的 Job Description 按顺序取第一个“完整”的来源：JSON-LD `JobPosting` 的 description、页面正文（iCIMS、Taleo、SuccessFactors、Oracle HCM、Jobvite、BambooHR、Workable、Paylocity、ADP、UKG 的正文容器，以及 `itemprop=description`、job-description 类名或 id、`main`、`article`；都没有时，去掉导航、页眉、页脚、表单后取文字最多且链接占比低的块）、页面内嵌 JSON（`__NEXT_DATA__`、`window.__INITIAL_STATE__`）、榜单自带的文本；`<meta name="description">` 摘要只在以上全空时才用。“完整”指至少 `minimumDescriptionCharacters`（200）个字符且不是 meta 标签；JSON-LD 或榜单文本短于 1500 字符且以省略号结尾才算截断，ATS 接口、页面正文、内嵌 JSON 的文本只看长度。都不完整时取 JSON-LD、榜单、页面正文中最长的一段（只有全都没有文字时才落到 meta）；每个岗位记录 `descriptionComplete` 与 `descriptionSource`（`ats_api`、`json_ld`、`page_body`、`embedded_json`、`list`、`meta`）。重定向落到不完整页面时，会再按最终地址直接抓一次。仍不完整的岗位照常评分，卡片只显示一行 “Full Description On The Posting Page” 加原帖链接，不显示半截文字；warnings 里有一条 info 汇总（数量与前 8 个域名，Run Details 也有一行）。抓不到的岗位后续夜晚重试，被拒绝或已下线的直接关闭。抓取后若拿到精确到分钟的发布时间（board 接口、带时分秒的 JSON-LD `datePosted`），会重新严格套用回看窗口，超出者不评分、不写 seen；天级来源（榜单的 "3d"、Workday 的 "Posted 3 Days Ago"）换算成发布日期，并按该日当地时间 23:59 参与所有窗口判断：昨天发布的整天都算新鲜，"3 天前" 连积压队列也进不了。来源完全不给日期的岗位（如 Oracle Cloud 招聘页）才以首次发现时间为准，报告与 xlsx 的 Posted At 显示 "Unknown (found Sep 26)"，评审排在所有有日期岗位之后，连续两晚仍无日期则不再顺延。Run Details 按来源统计精确 / 天级 / 无日期的条数。每晚轮询的 board（Greenhouse、Lever、Ashby、Workday、SmartRecruiters，quiet 的除外）改用快照判断：上一次成功轮询（不超过 30 小时前）时不在 board 上、今晚首次出现的岗位记为 new since last poll，无论来源日期写什么都算窗口内；上一次轮询时已存在的岗位即使显示 "Posted Yesterday" 也排除（被评分配额顺延的除外）。新 board、上次轮询失败或快照过旧时回退到天级日期规则。快照存于 `state/ats-snapshots.json`。发布时间晚于本轮运行的视为时区解析错误，降为运行当天的天级日期：jobright.ai 页面的时间不带时区、实为 UTC，按 UTC 解析；其他不带时区的时间只保留日期。Run Details 记录修正条数。Workday 的实体名（如 `100000 Motorola Solutions, Inc.`）优先换成榜单或注册表里的公司标签，没有时做清洗；旧报告在渲染时同样清洗。报告卡片与 xlsx 的 Posted At 只在来源给出时间时显示时间，天级来源显示为 "Oct 8 (date only)"，快照判定的新岗位显示 "first seen Oct 9, 8:04 PM"。xlsx 有 Freshness 列（new since last poll / posted today / carried over / date only / undated）。因评分配额从前一晚顺延的岗位在报告中单独列在 "From Yesterday" 分组，卡片注明首次发现时间，主列表只含本轮窗口内的岗位。
4. **硬过滤。** 两条规则由代码强制执行，与模型无关：地点必须在美国（地点字段与 JD 都没有美国州名或城市、"United States"、"US-based" 或美国工作资格的说明时，卡片标记 `US Location Not Stated`，投递前确认是否可在美国工作），岗位要求的毕业窗口必须与 `preferences.graduationDate` 相符。
5. **订阅引擎评分。** 剩余岗位由 Claude Code CLI 或 Codex CLI（以 claude.ai 或 ChatGPT 订阅登录）逐轨评分，每条简历轨道得到 0–100 分、理由与 gaps，并推荐最合适的轨道。
6. **写两个文件到桌面。** `~/Desktop/Daily Job Match Alert/<运行日期>/` 下生成一份自包含的 HTML 清单（可排序、搜索、深色模式、每张卡片折叠完整 JD）和一份 XLSX（每条轨道一列分数）。卡片在圆环旁每条轨道一行分数（最高分突出，并列都突出），下面是 Gaps / Verify（全部展开）；评分产生的 "why it matches" 依据只保留在 payload 中供信件生成使用，卡片与 xlsx 不再显示。折叠的 Job Description 保留原网页的段落、标题、列表、加粗与链接：采集时在评分用的纯文本之外另存清洗后的 `descriptionHtml`（Greenhouse content、Lever description 与 lists、Ashby descriptionHtml、Workday jobDescription、SmartRecruiters 各段、JSON-LD description），白名单只保留 p、br、ul、ol、li、strong、b、em、i、h1–h4 与 a（仅 http、https、mailto，新标签页打开并加 `rel="noopener noreferrer"`），去掉 script、style、iframe、内联样式与事件属性。只有纯文本的来源与旧报告按原有换行分段显示。hub 只内嵌长 JD 的前 300 字符、展开时加载全文；桌面文件始终内嵌完整 JD（评分用的纯文本上限 50000 字符，正文在卡片内滚动、不裁剪）。JD 没抓全的岗位，卡片只显示 “Full Description On The Posting Page” 与原帖链接。只有当本次运行有降级时才会多出 `warnings.txt`。

每次运行都写入运行当天（本地日期）的文件夹，报告标题也是这一天：18:00 的定时运行、Run Now 与补跑都写当天（芝加哥 18:00 在 UTC 已是次日，以本地日期为准）。同一天再次运行会合并进当日报告，只增不减。2026-11-08 之前晚间运行写的是第二天的文件夹，这些历史文件夹不改名；切换后的第一次 18:00 运行会合并进前一晚为当天建好的文件夹，hub 的月历中每个日期只出现一次。运行时间以 `scripts/install-launchd.sh [hour] [minute]` 安装的计划为准（默认 18 0），hub 的 Next Run、overdue、自动补跑截止时间与休眠 board 的探测时间都从已安装的 LaunchAgent 读取。

## 本地中枢（hub）

`npm run hub` 在 `http://127.0.0.1:4747/` 提供只绑定本机、自身不发外部请求的中枢：

- **Reports**：用与桌面 HTML 相同的组件渲染每一天的报告，内容区占满左侧导航以外的全部宽度，可打开桌面副本与工作簿；日期在顶部一行切换（见下）。日期控件与侧栏只读 `state/reports-index.json`（每天的匹配数、顺延数、carried-over 数、信件数，由运行结束与每次信件保存维护；缺失时从现有 payload 生成一次），不再读取各日期的 payload；单日报告渲染后缓存在内存中，payload、信件或配置变化时失效；较长的 Job Description 只内嵌前 300 字符，展开时再加载全文；页面启用 gzip 与 ETag（未变化返回 304），CSS/JS 拆为长期缓存的静态文件。每次报告请求的分阶段耗时（索引、payload、资格复核、信件扫描、渲染、侧栏、大小）写入 hub 日志与 Status 页的 Hub 卡。
- **Resumes**：每条简历轨道一张卡，可上传替换 PDF（当晚生效），旧版本保留可回退。
- **Letters**：已生成 cover letter 的列表（含生成时间与 Editor notes 数量），每行有 Open CoverLetter 与 Download CoverLetter。岗位卡上的 Generate CoverLetter 是一键式：以推荐轨道与清洗后的公司名在后台生成（含 Editor pass）、渲染并由浏览器自动下载，全程不离开 Reports 页；按钮随后原地变为 Download CoverLetter 与 Open CoverLetter。同一时间只生成一封，其他卡片的按钮等待；失败时原因显示在卡片内。Download CoverLetter 是直接指向 PDF 的 `<a download>`（服务端以 attachment 返回，文件名沿用短名规则；不开新标签、不经中间页）。Open CoverLetter 在新标签页打开信件，原报告页不动，便于对照 JD。信件页只做一件事：显示整封信，版式接近 PDF，内容与 PDF 逐字一致（取自 PDF 渲染所用的 letter.md：抬头、日期、称呼、正文、"Sincerely," 与落款）；右上角只有两个按钮，没有导航、备注列表、引擎或版本信息。**Copy** 把整封信复制为纯文本（段落之间空一行），按钮显示 "Copied" 1.5 秒。**Regenerate** 显示 "Regenerating…" 并禁用，为同一岗位、同一轨道与短名重新生成、保存并渲染，完成后原地换成新信；失败时按钮下方出现一行人话错误，旧信（页面与 PDF）保留。需要核对的 Editor notes 在对应句子下加浅色下划线，悬停显示备注原文；定位不到句子的备注集中在信上方一行小字，超出部分以 "+N More" 悬停展开；说明生成过程的 info 备注不显示；Copy 出来的文本不带任何标记。原来的编辑页（轨道、短名、Rename Company & Re-render、Save & Render）保留在 `/letters/<日期>/<目录>/edit`，唯一入口是 Letters 列表每封信最右侧的 **Edit Letter**（岗位卡上不放）。
- **顶部一行**就是整个页头：左边 "‹ November 14, 2026 › · 42 Jobs"（完整日期，按 `timeZone` 生成；只有 1 个时写 "1 Job"），右边搜索、排序、Track、Role Type；Freshness（Posted Today、New Since Last Poll、Carried Over、Undated）、分数区间、Hide Contacted（hub）与 Clear Filters 收在 Filters 弹出层里，hub 的 Open Desktop Copy、Download XLSX、Generate Missing Letters、Update Salutations 收在 "⋯" 菜单里。向下滚动时这一行固定在内容区顶部，窗口宽度 ≥ 1100px 时不换行：放不下时先把 Role Type、再把 Track 收进 Filters，日期不截断。‹ 与 ›（以及键盘 ← →，焦点在输入框里时不生效）跳到上一个 / 下一个有报告且匹配数大于 0 的日期，跳过 0 匹配和没有报告的日子，到头时按钮禁用。点日期文字弹出月历（宽度 ≤ 760px 时为底部抽屉；点外面或按 Esc 关闭）：7 列、周日开头，每格上面是日期、下面是匹配数；没有报告的日期变灰且不可点，匹配数为 0 的显示浅灰的 0、可以点；今天加一圈描边，当前查看的日期实心高亮；顶部 ‹ 月份 › 只在有报告的月份之间翻，底部 Today 打开今天的报告（没有时打开最新一份）。打开时默认显示当前查看日期所在的月份；数据沿用 reports-index，不增加请求。URL 仍是 `/reports/<日期>`，浏览器前进后退照常，切换日期时 URL 里的筛选参数保留（目标日期没有的 Role Type 或 Track 仍保持选中，列表显示无匹配）。桌面版 HTML 只有一天，顶部只显示 "November 14, 2026 · 42 Jobs"，没有 ‹ › 和月历；两处的浏览器标签页标题都是这行文字。hub 左侧导航同时固定（一屏高，宽度 ≥ 761px 时为侧栏），左下角始终显示 Last Run、Next Run、Plan 与 Models：Review、Prescreen、CoverLetter 各一行，显示该任务此刻实际会用的模型（取自 Settings → Subscriptions & Models 的任务分配；因周额度、套餐不含、Claude 登出或 Codex 未连接而回退时显示回退后的模型，悬停可见原因）。筛选状态写入页面 URL，刷新或分享链接时保留。卡片第一行为 公司 · 职位，右侧是各轨道分数与圆环；第二行为地点、岗位类型与发布时间（"Posted Nov 14, 3:12 PM" 或 "Posted Nov 14"，不再有 Freshness 标签），信件编辑备注需要确认时行尾显示 "Check N Details"（点击打开信件页）；然后是 Gaps / Verify、折叠的 Job Description（标题旁有复制图标：整段 JD 同时以带格式文本与纯文本复制，列表项前加 "• "，成功后图标变对勾 1.5 秒）、按钮行 Open Posting、Download CoverLetter、Open CoverLetter、Message to Recruiters（信未生成时为 Generate CoverLetter），最后是来源。仅有日期或无日期的岗位与其它岗位一起排在主列表里；上次运行顺延的岗位归在 "From Yesterday" 分组。
- **圆角**：所有带边框或底色的框（卡片、面板、弹出层、月历、Message to Recruiters 抽屉、设置分组、Job Description 框、日志、按钮、输入框、徽章）的圆角都取自 `src/report-theme.mjs` 的五档 token：6px（徽章、小图标按钮）、10px（按钮、输入框、下拉）、14px（JD 框、消息文本块、列表行高亮）、20px（卡片、面板、弹出层、设置分组）、28px（抽屉、信件页的信纸）；胶囊形（Settings 里的标签）用 999px。嵌套的框与外框同心：内层半径 = 外层半径 − 两者间距，最小 6px，用 token 的 `calc()` 写出。文字不进入圆角：框的内边距不小于 max(12px, 半径 × 0.6)，按钮与标签左右不小于半径 × 0.8；会滚动的框由外层框负责圆角与裁剪、内层负责滚动，文字和滚动条都碰不到圆角。浏览器支持 `corner-shape` 时（Chrome、Edge 139 及以上；Safari 27.2 与 Firefox 尚不支持）圆角画成连续曲率的 squircle，半径乘以 1.6（此时 squircle 切掉的角面积与普通圆角相当）；不支持时为普通圆角。分数圆环与胶囊保持正圆。焦点环用 outline，随圆角形状。
- **信件规则**（Settings → Cover Letters → Letter Rules）：`coverLetter.rulesVersion` 选择信件规则。v1（默认）保持 2026-11-08 之前的规则；v2 增加可用时间（`coverLetter.availability`：未允许春季学期时不写早于全职日期的任何学期，硕士计划只在开启的岗位类型中提及）、开头风格（`openingStyle`）、针对至多三项核心缺口的 candid 段、按所选简历核对数字与场景、避开近期过度使用的开头与结尾、业务类岗位使用 DA 简历，以及去掉 B5 兜底的一页流程（第二次压缩到 450 词）。校验未通过显示为 "Check N Details"（打开过一次信件页前为橙色，之后变灰），点 Mark Details Checked 后消失；Regenerate 会连同备注一起替换旧信，徽章随之消失（除非新信又有需要核对的备注）；学期早于可用时间的岗位显示 Term Conflict，不自动写信。v2 下 12 小时内写的信互相避开开头句式与结尾，结尾段开头的致谢句在六种句式中轮换，任何一种在最近 7 天占比不超过 30%。
- **信件存储**：每封信存于 `private/cover-letters/<日期>/<岗位 ID>/`（2026-11-09 之前按公司命名的文件夹在该信再次保存时移入岗位 ID 文件夹）。PDF 文件名仍为 `<前缀>_Cover_Letter_<公司>.pdf`，同一天同一公司的两个岗位各有自己的信。`npm run letters:audit`（只读）列出被旧公司文件夹覆盖掉信的岗位。
- **Message to Recruiters**（2026-11-15 之前叫 Reach Out；2026-11-16 起改为人员列表）：每张岗位卡上的按钮，在右侧打开面板，不离开报告页。hub 绝不请求、抓取或登录 linkedin.com 的任何页面，也不自动发送任何消息；只列出人和给每个人的文字，由你自己在浏览器中操作。面板只有三样东西：顶部一行 "Company — Title" 和关闭按钮；最多 5 个人，每人一行：粗体姓名、灰色单行 headline、类别标签（In Posting / Recruiter / Team / Alumni）、↗（在新标签页打开此人的资料页）和复制图标（复制给此人的消息；复制后该行变淡并出现对勾，卡片显示 "Contacted Nov 8"）。In Posting 是 JD 里写明的招聘联系人，永远排最前；其余来自 `private/search.json` 里配置的搜索 API（与 Search Discovery 共用 Brave 或 Tavily 的 key），只读取它返回的标题、摘要和链接：招聘人员一次（实习和 new grad 搜 university / campus / early career recruiter，其他岗位搜 technical recruiter）、团队负责人一次（按岗位职能词或 JD 里写明的团队名，加城市）、校友一次（学校全称、去掉 "at" 的写法与简称用 OR 连接；学校从简历 digest 或 `outreach.profile.schools` 读取，代码里不写死）。标题或摘要里写着 former / ex- / previously / retired 的人会被丢弃；默认最多 2 个 Recruiter、2 个 Team、1 个 Alumni，某类不够时由其它类补足。只在你点开面板时搜索（搜索中显示 "Finding People…"），夜间流程不搜；一个新公司最多 3 次调用，结果在 `private/outreach/people-cache.json` 缓存 30 天（不含 key），同公司的其它岗位不再消耗调用。调用计入单独的月度额度（Settings → Cover Letters 的 People Search Monthly Cap，默认 300，用量也显示在那里），与 Search Discovery 分开。没有 key、额度用完、搜索失败或超时、或一个人都没搜到时，人员位置显示三个按钮 Find Recruiters / Find Team / Find Alumni，在新标签页打开同样查询的 Google 搜索。最下面是消息：LinkedIn 邀请附言，称呼跟随选中的那一行（"Hi Jane,"；没有名字时 "Hi there,"；Alumni 行在称呼后加 "Fellow <学校简称> here."，超出字数上限就不加），右上角复制图标，下方右对齐 "187 / 200"（上限在 Settings 设置，默认 200、最多 300），以及小链接 Follow-Up，点了切换成对方接受后的跟进私信，再点切回。点某一行即选中它。两段文字在生成 cover letter 的同一次调用中返回，面板只替换称呼，不触发引擎调用；没有信件的岗位可在面板中点 Generate Messages 单独生成。文字遵守申请材料规则：像真人书写、专业、不用破折号、不用口语化表达，只使用简历与评分证据中的事实。面板状态保存在 `private/outreach/state.json`。
  公司名走同一条候选链（榜单给出的名 → board 注册表标签 → 评分时模型读出的 employerName → 清洗后的 ATS 实体名 → URL 推导），每个候选都要通过校验：榜单或 feed 给出的名字视为可信，只有为空、全是法人词或不足 2 个字符才判无效（`3M`、`7-Eleven`、`Q2`、`S&P Global` 都能通过）；ATS 实体名与 URL 推导的候选还要过严格规则，因此 `US101` 这类租户代码或通用词不会自行进入称呼。没有可用名字的岗位显示 "Company name uncertain" 徽标，其一键按钮改为打开面板先确认公司名，Save & Render 拒绝无效名字；Editor pass 会标出 "salutation says X, body says Y"。文件名固定为 `Prefix_Cover_Letter_Company.pdf`，前缀在 Settings 设置（默认由签名推导："Mary (Molly) Doe" → `MollyDoe`）；"Rename Company & Re-render" 只替换称呼与文件名并重新渲染，不调用模型。
- **Status**：只读 `state/reports-index.json` 与 `state/status-summary.json`（最新一次运行的字段，运行结束与信件保存后更新），不再读取 payload。显示上次/下次运行、锁状态、Hub 卡（最近 Reports 与 Status 页请求的耗时与渲染缓存）、Sources 表（每个榜单与 board 的启用状态、上次成功、本轮新增数，dormant 的 board 可点 Resume Polling 恢复，并显示下次 30 天探测时间）、最近 7 天 warnings，以及 Run Now。
- **Settings**：匹配阈值、接受的匹配等级、引擎与模型、XLSX 是否必需、中枢端口、CLI 连接状态，以及私有的 cover letter 素材。

Cover letter 由同一个订阅引擎根据你的 playbook、最多三封样稿、所选简历与岗位生成，再由引擎以编辑身份复核一次，然后渲染成一页 PDF（本机 Chrome，退化为 pdfkit），存在 `private/cover-letters/`。姓名、联系方式、playbook 与样稿只存在 `private/cover-letter/`；仓库、文档与测试里只有 Jane Doe 之类的占位数据。

## 引擎与计费

唯一的模型访问途径是两个本机订阅 CLI，由 `semanticMatching.engine` 选择：

| 引擎 | CLI | 接受的登录方式 |
|---|---|---|
| `claude`（默认） | Claude Code 2.1.250+ | `claude auth login --claudeai`；`claude auth status --json` 必须显示 claude.ai 订阅（`pro` / `max` / `team` / `enterprise`） |
| `codex` | OpenAI Codex CLI | `codex login` 选 ChatGPT；`codex login status` 必须显示 "Logged in using ChatGPT" |

订阅额度耗尽时按类别降级而不是失败：五小时滚动限额会等待重试（每 10 分钟一次、最长 90 分钟，超时后其余岗位顺延到下一轮）；单模型周限额沿配置的阶梯降级（若 CLI 提示未点名模型，例如 "You're out of usage credits. Switch to another model"，先用下一档模型重试当前批次：成功即判定为原模型自己的周限额，记录到 CLI 给出的恢复时间；CLI 未给出时，记录到所有者在 Settings 的 Claude 卡中填写的 "Weekly reset"，未填写则只记 24 小时，之后下一轮先用首选模型试一次（任何地方都不显示推算出的恢复日期）；下一档也被拒绝才判定为账户限额）（`quotaPolicy.modelLadder`，默认 Fable → Opus），只写一条 info（如 "scored by opus: fable weekly limit"）而不是 mismatch 警告；全部岗位仍被评审时不显示横幅，只在 Run Details 记一行；账户总周限额把剩余岗位全部顺延，并在报告顶部横幅说明额度耗尽（CLI 给出恢复时间时才显示），`quotaPolicy.fallbackEngine` 设为 `codex` 且 Codex 已登录时自动切换到 Codex。Cover letter 走同一阶梯并提供 "Generate with Codex"；Status 页有 Quota 卡。Claude 登出单独处理，统一归类为 `auth_expired`：运行开始时的登录预检（`claude auth status` 报告 `loggedIn: false`、`authMethod: none`，或预检命令本身报错）与调用中途的会话过期（"Failed to authenticate" / "OAuth session expired" / "not logged in"）同样对待。Scoring 的回退链以 ChatGPT 模型结尾（`quotaPolicy.fallbackEngine` 为 `codex`）且 Codex 已登录时，本轮剩余评审整体交给 Codex；否则尚未评审的岗位全部顺延到下一轮（不标 unreviewed）。两种情况都在报告页眉显示 "Claude signed out"，在 `warnings.txt` 与 Run Details 注明原因，并发 macOS 通知 "Claude is signed out. Run claude auth login --claudeai"。登录恢复后，顺延的岗位在每轮新岗位之后补评（见下文补评）。中枢每 10 分钟检查一次登录状态，发现登出时 Status 横幅、侧栏与 Connections 卡显示 "Claude signed out"，并发同一条通知（每天最多一次）。中枢的卡片与面板只显示一句 "Claude is signed out. Run `claude auth login --claudeai` in Terminal, then try again."（Codex 已登录时提供 Generate with Codex）。其他引擎错误统一显示 "Generation failed (原因); details in the hub log"，原始 CLI 输出只进中枢日志。CLI 本身没有查询用量的命令，因此三类限额靠可配置的正则表从其错误文本识别，正则从已安装的二进制中录制。每次限额事件的 CLI 原始提示（去除路径与账户信息，截断 300 字符）记入 `state/quota-notices.json`，并显示在 Quota 卡上，便于校准分类表。

模型统一来自注册表（`models.catalog`，默认值按本机已安装 CLI 核实：Claude 为 claude-fable-5-1、claude-opus-5-5、claude-sonnet-5-5、claude-haiku-5-5；Codex 为 gpt-5.6-sol、gpt-5.6-terra、gpt-5.6-luna、gpt-5.5、gpt-6-astra，effort 以 `codex debug models` 为准）。Claude 调用传注册表中的 alias（`--model fable`），由 CLI 选用该系列的当前版本；Codex 模型没有 alias，照旧传完整 ID；Haiku 5.5 也传完整 ID（条目标记为 pinned：Claude Code 2.1.292 的 `--model haiku` 仍解析为 claude-haiku-4-5，而 `--model claude-haiku-5-5` 在 2026-11-15 实测以 claude-haiku-5-5 应答）。CLI 实际使用的完整 ID 从用量报告中记录，与注册表 id 不同时模型表显示 "New version: <ID>"。Settings 顶部是两张并排的套餐卡（连接状态、大号套餐名及识别来源 auto/manual、计划中的变更如 "Max · switches to Pro on Oct 26, 2026"、CLI 路径与版本、最近 7 天用量），各自下方是模型表：完整 ID、彩色状态（Available、Not verified、Weekly limit until 重置时间、Not on plan、Unknown model）、最近使用时间、被哪些阶段使用，以及确认后发送一句极短提示的 Test 按钮（夜间运行或 cover letter 进行中时拒绝）。Model assignments 表按阶段（Scoring、Supplemental、Cover letter draft 与 editor，以及 Prescreen）列出 engine、模型、Codex effort 与回退链，当前不可用的一环置灰并注明原因。Model Ladder 改为可拖动排序的 Claude 模型列表。ChatGPT 套餐先读 `codex login status`，打印不出时在本地解码 `~/.codex/auth.json` 中的套餐声明；任何 token 都不会写入日志、state 或页面。

中枢还能感知订阅 plan：连接探测读取 CLI 报告的 plan（Claude 的 subscriptionType；Codex 的状态输出带账户类型时也读），侧栏、Status 页 Quota 卡、Settings 的引擎单选旁都显示。夜间运行记住上次看到的 plan，变化时发 macOS 通知 "Claude plan changed: max → pro. Review the model ladder in Settings."，Status 页顶部出现带 Review Settings 链接的横幅（若登录同时像是过期了，横幅会提示先运行 `claude auth login --claudeai`，因为过期会话可能被误认为 plan 变化）。哪些模型可用不靠写死的表：CLI 拒绝某个模型时（"not available on your plan"、"requires a Max subscription"、"model not found"），当次调用立即沿阶梯降一档完成，并把该模型连同 plan 与时间写入 `state/model-availability.json`；之后夜间评分与 cover letter 都跳过它，直到 plan 再次变化或 7 天后自动重试一次。Settings 中这类模型显示为 "(unavailable on Pro)" 且不可选，阶梯旁列出标记，Re-check Models 按钮清除标记。

**Pro 套餐下不用 Fable。** Anthropic 规定 Pro 套餐调用 Fable 不计入套餐额度，而是从第一次调用起扣额外付费的 usage credits；本项目只用订阅额度。因此只要当前生效的 Claude 套餐是 Pro（Settings 手动设定的套餐、到期生效的计划变更，否则取 CLI 报告的套餐，包括运行开始时 CLI 才报告 Pro 的情况），所有任务在调用前都跳过 Fable：Review 从 Opus 5.5 开始，周额度阶梯从 Opus 开始，信件与预筛的回退链去掉 Fable（阶段本身的模型是 Fable 时由第一个回退模型顶上，没有则用 Opus）。`config.json` 不会被改写：配置里仍写着 Fable 的任务，在 Settings → Subscriptions & Models → Task Assignments 对应行旁显示 "Fable Uses Paid Credits On Pro"（在那里改模型或回退链即可），侧栏 Models 显示 "Review · Opus 5.5" 并在悬停时说明原因，Run Details 记一条 info，Test 按钮拒绝测试 Fable。切回 Max 后一切恢复原样。

两者都以子进程运行，启动前删除全部 `ANTHROPIC_*`、`AWS_*`、`OPENAI_*` 环境变量以及 Bedrock / Vertex / Google 凭据开关，因此不可能走 API key 或网关；项目里没有任何 API 客户端。Console 计费、API key 登录、版本过低或 batch 失败都降级为本地关键词分数（标记 `unreviewed`）并写 warning，绝不回退到 API。没有经过模型评审的岗位一律不算匹配：不进匹配列表、匹配数与 xlsx 的 Matches 表，也不自动写求职信，改放在报告底部默认折叠的 "Not Reviewed (Engine Unavailable)" 分组（xlsx 另有 "Not Reviewed" 表），页眉醒目写明有多少岗位未经模型评审。此前把这类岗位混进匹配列表的旧报告，在中枢里也按同样方式显示。订阅用量计入各自计划额度。每个 batch 实际使用的模型会从 CLI 输出中读出并记录为 `scoringModel`，与配置不符时给出 warning。

## 隐私模型

所有个人数据都留在 Mac 上、在 Git 之外：

- `config.json`、`resumes/*.md`、`resumes/*.pdf`、`intake/eml/*.eml`、`state/`、`private/`、日志与生成的报告全部 gitignore；仓库只有 `config.example.json` 与代码。
- 简历 PDF 按哈希变化重新用 `pdftotext` 抽取；被 iCloud 云端化的文件会先用 `brctl download` 取回。
- 中枢只写 `config.json`（在运行锁保护下做最小修改）、你点击恢复 board 时的 `state/ats-boards.json`，以及自己的 `private/` 目录。
- 岗位文本一律视为不可信输入（包括在模型 prompt 内）；引擎只拿到临时只读工作区，不给任何工具。
- 不向任何地方提交：不投递、不答筛选题、不改邮箱。

## 来源清单

| 来源 | 接入方式 | 合规依据 | 状态 |
|---|---|---|---|
| SimplifyJobs Summer Internships 与 New Grad 榜单 | 每晚读取两个公开仓库的 README 原文一次 | 公开仓库，本就为此维护；岗位链接指向雇主站点 | 默认启用 |
| Jobright 榜单（Data Analysis 与 Software Engineer 的 Internship / New Grad） | 读取 `jobright-ai/2026-*` 仓库的 README 原文（该组织按毕业年份命名当前周期，没有 ML & AI 榜） | 公开仓库、每日更新；每行链接到带结构化 JobPosting 数据的岗位页 | 默认启用（`sources.githubLists.lists.jobright*`） |
| vanshb03 Summer 2027 Internships 与 New Grad 2027 | README 原文，`dev` 分支 | 公开仓库，截至 2026-09-18 在 30 天内有提交；行内链接直达雇主 ATS | 默认启用（`sources.githubLists.lists.vansh*`） |
| Zapply Internships 2027 / New Grad Jobs 2027 / ML Internships 2027 / New Grad Data Science 2027 | README 原文；Apply 链接是 `zapply.jobs` 跳转，抓 JD 时跟随到雇主页 | 公开仓库、每小时更新 | 默认启用（`sources.githubLists.lists.zapply*`） |
| zshah101 Tech Internships 2027（Summer 2027 与 Fall 2026 两张表） | README 原文 | 公开仓库、每日更新；行内链接直达雇主 ATS | 默认启用（`sources.githubLists.lists.zshahTechInternships`） |
| Hacker News "Ask HN: Who is hiring?" | Algolia HN Search 公开 API：取 `whoishiring` 最新一帖及其顶层评论，只保留提到 intern / new grad / entry level / junior 的帖子，卡片链接指向该评论 | Algolia 官方公开 API、无需 key；帖子本就公开且为求被找到而发 | 默认启用（`sources.hackerNewsHiring`） |
| RemoteOK | 每晚带配置的 user agent 请求一次 `remoteok.com/api`；只保留 US 可工作的远程岗且标题或 tag 属于早期职业 | RemoteOK 公开 feed 及其条款（user agent、follow 链接回岗位页、注明 RemoteOK 来源）；`robots.txt` 允许 `/`，crawl-delay 1 秒 | 默认启用（`sources.remoteOk`） |
| Greenhouse boards | `GET boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true`（完整正文、`updated_at`，支持 ETag） | Greenhouse 官方公开 Job Board API，无需认证 | 自动发现，或写在 `sources.atsBoards.boards` |
| Lever boards | `GET api.lever.co/v0/postings/{company}?mode=json`（`createdAt`，支持 ETag） | Lever 官方公开 Postings API，无需认证 | 同上 |
| Ashby boards | `GET api.ashbyhq.com/posting-api/job-board/{org}`（`publishedAt`） | Ashby 官方公开 Job Posting API，无需认证 | 同上 |
| Workday 招聘站 | `POST {tenant}.{wdN}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs`，每页 20 条，只翻到回看窗口之外为止；JD 来自单岗位 CXS 接口 | 公开招聘页自身加载的同一份无认证 JSON；只读、每晚一次短翻页、固定 user agent | 同上 |
| SmartRecruiters boards | `GET api.smartrecruiters.com/v1/companies/{company}/postings?country=us`，每页 100 条、按发布时间倒序，只翻到回看窗口之外为止；JD 来自单岗位详情接口 | SmartRecruiters 公开 Posting API，无需 key | 自动发现、种子或搜索发现 |
| 搜索发现（Brave 或 Tavily） | 每晚按轮换 query 池最多 `queriesPerRun`（12）次搜索，限美国、限过去一天 | 服务商 API，key 由你放进 `private/search.json`（gitignore）；月度硬上限保证不超出免费额度 | 默认关闭（`sources.searchDiscovery`）；没有 key 不运行 |
| `intake/eml` 的 `.eml` 文件 | 每晚本地解析 | 你自己放进去的文件 | 采集器运行中，但目前没有邮件被投递进去 |
| Himalaya 邮箱文件夹 | `himalaya` 只列 envelope 与 `--preview` 读取 | 你订阅的官方提醒邮件；不标记、不移动、不发送 | 已实现，未启用（`sources.himalaya.enabled: false`） |
| career-ops scan history | [career-ops](https://github.com/santifer/career-ops) 写出的本地 TSV | 你自己的本地文件 | 可选（`sources.careerOps`） |

每个来源在 `sources` 下都有独立的 `enabled` 开关；每个新榜单、feed 或 board 首次接入都先走基线：第一次采集只把发布时间早于回看窗口（以及没有发布时间）的岗位记为已见，窗口内的岗位立即按正常流程去重、评分；同一晚被其他来源列出的岗位绝不会被基线吞掉。因此开启一个来源既不会灌满报告，也不会漏掉真正的新岗位。榜单返回 200 但解析出 0 行会触发格式变更 warning；单个来源失败只记 warning，其余照常；Run Details 与 Status 页的 Sources 表各有一行。多榜单同一岗位只出现一次，来源字段记录全部命中的榜单。

**board 如何被发现。** 每晚管道扫描本轮采集到的所有 URL，识别 Greenhouse / Lever / Ashby / Workday 岗位，并把对应 board 记入 `state/ats-boards.json`（含首次发现日期、揭示它的来源、最近一次成功轮询与岗位数）。也可以手动追加（`{ "url": "https://job-boards.greenhouse.io/examplecorp" }`，或 `greenhouse:` / `lever:` / `ashby:` / `smartrecruiters:` / `workday:tenant/site` 形式的 key），或用 `"enabled": false` 禁用。

**种子 board。** `sources.atsBoards.seeds` 用来手动加入已知公司的 board：`{ "greenhouse": "<token>" }`、`{ "lever": "<company>" }`、`{ "ashby": "<org>" }`、`{ "smartrecruiters": "<company>" }`，或 `{ "workday": "<tenant>/<site>", "host": "<tenant>.wdN.myworkdayjobs.com" }`（Workday 必须写 host，wdN 数据中心无法推断），可附 `company` 名称。种子只注册一次（origin 为 `seed`），之后与自动发现的 board 完全一样：首次轮询做基线，30 天无新岗位转 quiet，连续 7 次失败转 dormant。与 `boards` 不同，种子不会把已停用的 board 重新打开。

**搜索发现。** `src/collectors/search-discovery.mjs`，默认关闭。打开 `sources.searchDiscovery.enabled`，选择 `provider`（`brave`，以 `X-Subscription-Token` 发送；或 `tavily`），把 key 写进 `private/search.json`：`{ "brave": "<key>" }` 或 `{ "tavily": { "apiKey": "<key>" } }`。key 只出现在一个请求头里，绝不写入代码、日志、warning、state 或报告（服务商错误文本中的 key 会被替换掉）。没有 key 时不运行，只记一条 info。每晚从 query 池按 dayOfYear 取连续 `queriesPerRun` 个（默认池：new grad data analyst 2027、entry level data scientist 2027、new graduate machine learning engineer、data analyst I hiring 2027、junior data scientist remote、new grad business analyst 2027、associate data engineer new grad、2027 graduate data science program、entry level AI engineer 2027），限美国、限过去一天。每次请求发出前先计入 `state/search-usage.json`；达到 `monthlyQueryCap`（默认 400）即停止并记 warning，避免超出免费额度被扣费。结果属于 Greenhouse / Lever / Ashby / Workday / SmartRecruiters 时，把对应 board 注册进注册表（origin 为 `search_discovery`，quiet 的 board 当晚也会被轮询），岗位经 ATS 接口获取完整数据；iCIMS 和其他雇主页面作为候选，标题与摘要先过预筛（要求岗位族词，招聘网站与列表页丢弃），再走基线、抓取与新鲜度规则。没有 `page_age` 的结果按无日期岗位处理，不会用当前时间填充。同一岗位若榜单或 board 也有，丢弃搜索版本并记入运行摘要的 `debug.searchDuplicates`。

**首次轮询只做基线。** 某 board 第一次被轮询时，早于回看窗口的岗位写入 seen，窗口内的岗位直接评分；数量以 info 级别写进 `warnings.txt` 与 Run Details。此后每晚只处理 posted / updated 落在回看窗口内的岗位。每 board 每晚最多一次，并发受 `network.concurrency` 约束，请求头沿用 `network.userAgent`；单个 board 失败只记 warning；30 天没有新岗位的 board 标为 quiet、改为每周轮询一次，出现新岗位后自动恢复每晚；连续 7 晚失败的 board 标为 dormant 并停止轮询。dormant 的 board 每 30 天（从转为 dormant 或上次探测起算）由夜间运行轻量探测一次（不带 JD 的列表或只取一条岗位）：能访问的从下一轮起自动恢复轮询，并在 `warnings.txt` 记一条 info；仍失败的继续 dormant，等下一次探测（汇总为一条 info）。本机断网时不探测。Sources 表显示每个 dormant board 的下次探测时间与上次结果；Resume Polling 仍可立即恢复。失败原因写明 error.cause（如 `fetch failed (ENOTFOUND: getaddrinfo ENOTFOUND …)`、`ECONNRESET`、`UND_ERR_CONNECT_TIMEOUT`、证书错误或 HTTP 状态），Status 列与 `warnings.txt` 都能看到。**本机断网判定。** 同一轮中超过一半已轮询的 board 因网络类错误失败（没有任何 HTTP 回应），或运行期间时钟跳变超过 5 分钟（通常是睡眠），视为本机网络故障：等待 60 秒（`sources.atsBoards.outageRetryDelaySeconds`）后对失败的 board 重试一轮；仍失败的不累加连续失败计数、不写快照、不更新 last success，下一轮照常轮询；报告页眉与 `warnings.txt` 提示 "This Mac's network dropped while the job boards were being polled, so ATS sources are missing from this run"，并发 macOS 通知。404 等 HTTP 错误始终照常计数。**断网自动补跑。** 这类运行（或所有网络来源同时失败的运行）会在 `state/state.json` 记为 incomplete。hub 每 10 分钟检查一次：Settings → Pipeline 的 "Auto catch-up after network outage" 开着（默认开）、上次检查以来没有睡眠（无时钟跳变）、对 GitHub 与 Greenhouse 的轻量探测都成功、且没有运行锁时，执行一次与 Run Now 相同的运行，并发通知 "Network back, catching up tonight's run"。同一天最多补跑 2 次；补跑成功后清除记录；到了次日晚上的运行时间仍未补成则不再补跑，由正常的夜间运行接手。Status 页显示 incomplete 状态与下一次检查时间。定时运行与 Run Now 都在 `caffeinate -i` 下运行，防止中途空闲睡眠（电池供电合盖仍会睡眠）。来自 board 的岗位在报告卡片上显示为 `Greenhouse · Example Corp` 等。

### 明确不接入的平台及原因

| 平台 | 原因 |
|---|---|
| LinkedIn、Indeed、Glassdoor、Handshake | 条款禁止自动化访问与抓取；有登录、限流与机器人检测，且没有公开的无认证 feed |
| Wellfound、Work at a Startup | 岗位在登录墙之后，读取需要账号会话，本项目从不持有 |
| Adzuna、USAJOBS | API 需要注册申请 key；除可选的搜索 key 外，本项目不使用 key |
| The Muse | 公开 API 无 key 也能访问（每小时 500 次，2026-10-09 实测），但其条款要求任何使用都先注册应用，无 key 访问只限测试；结果按相关度排序，没有按日期排序或过滤 |

若其中某个平台将来提供公开、无认证、合规的 feed，可按同样的采集器模式接入；在此之前，来自它们的提醒邮件是唯一规划中的途径，且只作为链接来源。

## 可靠性设计

- **降级不中断。** 采集源、board、页面抓取或模型调用失败都变成 `warnings.txt` 里一行 `[stage / source] message`，其余照常；报告生成前的致命错误写 `ERROR-<日期>.html` 并发 macOS 通知。
- **补跑。** 只有 HTML 与 XLSX 都落盘才记录 `state.lastSuccessfulRun`；登录或开机触发的补跑路径仅在上次成功超过 26 小时时执行。
- **锁。** `state/.lock` 保存持有者 PID；第二个实例直接退出，PID 已死的陈旧锁自动清除。
- **同日累积。** `state/report-payload-<日期>.json` 保存该投递日期的全部结果；每次运行合并进去（语义评审过的版本优先、更长的 JD 优先）并以 `Daily update #N` 重新渲染；未完成的日期在下一次运行开始时先重建。
- **状态文件安全。** `state/` 与 `private/` 下的 JSON 一律先写同目录临时文件、fsync，再改名替换旧文件；崩溃或断电时留下的要么是旧文件、要么是新文件，不会是半个文件。`state/state.json` 与 board 注册表 `state/ats-boards.json` 每次写入前保留前 3 代（`.1`、`.2`、`.3`）；解析失败时运行自动改用最近一代能解析的备份并放回原位，损坏的文件另存为 `<文件>.corrupt-<时间>`，记 warning 并发 macOS 通知 "state.json was corrupt, restored from backup (<时间>)"，运行不中断。运行与中枢启动时检查 `state/` 下各 JSON 能否解析，并把 seen 条目数与上次运行记录的数（`state/integrity.json`）对比：骤降超过一半（state 被替换或重置会把旧岗位当新岗位、重新基线）时在报告页眉与 Status 横幅提示。
- **备份。** `npm run backup` 把 `private/`、`state/`（不含每日 payload、日志、payload 备份与 `.1`–`.3` 滚动副本）与 `config.json` 打成带日期的 zip，写到 `config.backup.directory`（默认 macOS 为 `~/Library/Application Support/daily-job-match-alert/backups`，Linux 为 `$XDG_DATA_HOME` 或 `~/.local/share` 下的 `daily-job-match-alert/backups`）；定时运行（或其补跑）结束后每晚自动执行一次，保留最近 7 份（`config.backup.auto: false` 关闭自动备份）。`npm run restore -- <zip>` 在运行锁下把备份中的文件写回，写回前先把当前文件另存为 `-pre-restore` zip；恢复后请重启中枢。Status 的 Runs 卡显示最近一次备份的时间与大小。
- **payload 体积。** 只有进入最终评审的岗位（以及所有匹配结果）在 payload 中保留完整 JD；本地预筛、标题预筛与 prescreen 淘汰的岗位只保留标题、公司、地点、来源、链接、日期、分数与排除原因。30 天前的 payload 以 `.json.gz` 保存（Reports 页与索引都能直接读取）；超过保留期（Settings → Pipeline，默认 90 天）的日期只保留匹配结果与 Run Summary。`npm run payloads:compact` 按同样规则对旧 payload 一次性瘦身，先逐个备份到 `state/backups/`，并输出每个文件前后体积（`-- --dry-run` 只预览）。
- **标题预筛。** 抓取任何页面之前先按标题过滤：排除表（资格判断的词，加 `prefilterExcludeTitleTerms`：head of、vice president、VP、account manager、sales、sales associate、store associate、retail associate、retail sales、store manager、warehouse、customer success、engagement manager、technician、nurse、driver、mechanic，以及级别后缀 II、III、IV）对所有来源生效；未经人工筛选的来源（ATS board、Hacker News、RemoteOK）还必须命中 `preferences.titleFamilies` 岗位族白名单（data、analytics、analyst、scientist、machine learning、ML、AI、quant、BI、software engineer、research、decision、statistic、actuarial、consultant、consulting、strategy、strategist、business analyst、program manager、solutions engineer、associate product manager、APM、product manager，以及入门项目 rotational program、development program、leadership program、graduate program、analyst program、early career program、associate program 等；associate 不单独作为岗位族，只有与岗位族词组合（Associate Consultant、Associate, Strategy）才放行）。白名单词项允许常见词尾变化（engineer 命中 Engineering，statistic 命中 Statistician），AI 等缩写仍按整词匹配。标题含 new grad、early career、university、graduate program、2027、rotational，或为 Associate Product Manager、Associate Program Manager、APM 时（可配置 `prefilterExcludeOverrides`），只有 manager 与级别后缀两条排除不生效，最终资格检查同样如此。社区榜单与提醒邮件只走排除表。已知地点在美国以外的岗位同样跳过。Run Details 按来源统计跳过条数，并折叠列出被标题预筛排除的岗位（公司、标题、来源、命中规则）供审阅误伤。打分档位与阈值不变。全职入门级岗位（标题含级别 I、Associate Consultant、Business Analyst、Associate Product Manager、APM、Consulting Analyst、Strategy Analyst、Rotational / Development / Leadership / Graduate / Analyst / Early Career / Associate Program、Associate、Junior、Graduate、University、Early Career、Entry、Rotational，或不带高级别词的 Analyst；JD 含 0-2 years、recent graduate、Class of 2027、new grad 时提升为 new grad）在评审预算排序中与实习同权；Senior Consultant、Engagement Manager、Principal 仍排除。
- **岗位范围。** `preferences.targetRoleFamilies`（默认 data、AI/ML、software、product management、consulting/strategy）写入预筛与评审提示：产品与咨询类岗位按分析能力、项目与实习经验、沟通协作、商业理解评分，不因“非数据岗位”扣分；推荐简历轨道仍由模型按证据选择。Settings → Pipeline 以标签列表编辑该列表与 `titleFamilies`（× 删除，回车添加，下一轮生效）。Run Details 新增“Candidates by role family”一行：data、AI/ML、software、product、consulting 各有多少条进入预筛、评审与匹配。
- **信件里的公司简称。** 称呼行（"Dear PwC Recruiting Team,"）、文件名（`<Prefix>_Cover_Letter_PwC.pdf`，去掉空格与标点）以及正文中第一次之后的公司称呼都用简称。写信时模型额外返回 `shortName`，即公司在该 JD 中最常用的自称（PwC、HPE、P&G、Dow Jones、Toyota Material Handling）；只有出现在 JD 原文中、或等于清洗后的公司名，且不超过 4 个词时才采用，JD 中没有的缩写（如把 Johnson & Johnson 写成 J&J）会回退到清洗后的公司名。清洗无条件去掉括号内容与 Inc.、LLC、L.P.；Corporation、Corp.、Company、Co.、Group、Holdings 与前缀 "The" 只在去掉后的名字出现在该岗位 JD 原文中时才去掉，JD 只写全称时保留全称（JD 写 KLA 时 "KLA Corporation" 得到 KLA；"The Aerospace Corporation"、"Brain Co." 在 JD 只写全称时保持全称）。Settings → Cover Letters → Company Short Names 是别名表（每行 `全称 = 简称`），优先于模型结果；信件面板里手动输入的简称优先于两者。报告页的 "Update Salutations" 只替换该日期已有信件的称呼行与文件名并重新渲染 PDF，不调用引擎，正文不变。payload 中仍有 JD 时，它在清洗后的名字、完整名称和 JD 中出现的该公司缩写或品牌名之间选 JD 出现次数最多的一个（全大写缩写须与公司名首字母对应，如 HPE、PwC；或是 FedEx 这类词首缩合、或已知品牌）；别名表与手动 Rename 仍然优先。
- **自动生成 cover letter。** 每次运行（含 Run Now）结束后，为本轮全部新增高匹配岗位按分数降序生成信件（`coverLetter.autoGenerate.maxPerRun` 默认 0，表示不设上限；Settings 中仍可设上限），跳过已有信件与公司名不确定的岗位。报告写完、运行锁释放后才开始，使用独立的 letters 锁，按 Cover letter draft 与 editor 的阶段配置及兜底链执行；某个岗位兜底链全部失败（限额、登录、错误）即停止并记 warning，该岗位与未轮到的岗位进入 `state/letters-backlog.json`，下一次运行或 Run Now 时优先补齐（有信件或超过 14 天即移出）。报告页顶部的 **Generate Missing Letters** 按钮为该日期所有尚无信件且公司名可信的高匹配岗位在后台补齐，使用同一 letters 锁与阶段配置，适用于自动生成上线前的旧报告。生成中卡片显示 "Letter generating…"，完成后只显示 Download PDF 与 Open Letter。编辑复核的输出分为 needs-review（简历与 playbook 中找不到依据的细节、称呼与正文公司名不一致、证据中没有的数字）与 info（所用引擎、模型、effort、兜底、自动改写的破折号等）：卡片只在有 needs-review 时在第二行行尾显示一个 "Check N Details" 链接（hover 列出具体项，点击打开信件页，打开过后变灰）；info 只在信件页面页脚显示。Run Details 与 Status 显示生成数、失败数、所用引擎与用量；Settings 的 Cover Letters 标签页可关闭或修改数量。
- **Zapply 链接。** Zapply 榜单链接是跳转（先 301 再 302 到雇主岗位页）。enrichment 前先解析为雇主 URL，再走 Workday、Greenhouse 等 ATS 抓取；同一岗位的 Zapply 版与雇主版按解析后的 URL 去重。已下架的链接记 warning 并按原逻辑处理。
- **阶段独立的模型。** Scoring（Supplemental 随之）、cover letter 初稿、cover letter 编辑各自配置引擎、模型、推理强度与兜底链。信件默认 Codex gpt-5.6-sol（初稿 medium，编辑 high），兜底为 Claude Opus；Codex 未连接时自动走兜底并在 Editor notes 注明。Scoring 的兜底链即 Claude 模型阶梯，Codex 已登录时以 Codex 收尾（账户周限额或 Claude 登出时接手）。自动求职信只针对经模型评审的高匹配岗位。
- **计数分项。** Run Details 与 xlsx 的 Run Summary 按引擎与模型列出评审数，并列出顺延（评审预算 / 额度）、预筛排除、过期；出现额度事件时报告页眉写明多少条因额度未评审、由哪个引擎或模型接手。
- **订阅用量。** 每次调用的 token 用量从 CLI 的 JSON 读取：Claude 的 `modelUsage` 以实际模型 ID 为键并原样记录，Codex 的 `turn.completed` 用量连同模型 ID 与 reasoning effort。按用途（review、supplemental、editor、letter）写入 `state/usage.json`，保留 35 天。Status 的 Quota 卡显示最近 7 天按模型、按用途的合计与每晚数值；Run Details 显示本轮合计。成功的 Claude 调用若解析不出用量，会记一条 "usage parse empty" warning，不会记 0。xlsx 的 Run Summary 分为 "Reviewed jobs (this run)" 与 "Reviewed (last 90 days)" 两行（超过保留期的 day payload 只保留匹配结果与 Run Summary，评审数仍计入）。
- **预筛（两段式评分）。** 进入评分配额之前，轻量模型（Settings > Task assignments 的 Prescreen 阶段；默认 Codex + 注册表中最轻量的 ChatGPT 模型、effort low，也可改为 Claude Sonnet）每批 25 条为候选打分，输入为标题、公司、地点、roleType、JD 前 1,500 字符与每条简历轨道的摘要（约 1,200 字符，保留技能、项目名与关键数字，本地提取，缓存为 `resumes/{id}.digest.md`，简历变化时重建）。最终评审的模型、评分标准与门槛不变。前 `prescreen.shadowRuns` 晚（默认 3）为影子模式，不淘汰任何岗位，Run Details 与 Status 显示"若按阈值淘汰会丢失的最终高匹配数"（prescreen recall）。影子期结束后由所有者在 Settings（Pipeline 页）确认启用：`prescreen.threshold`（默认 55）及以上的岗位按预筛分排序进入评分配额，低于阈值的标记为 seen（`prescreened_out`），不进入顺延队列，并列在 Run Details 的折叠列表中。预筛失败（登录、限额、解析）时沿用本地排序并记 warning。Run Details 与 Status 显示漏斗（候选 → 预筛 → 通过 → 评审 → 匹配）及各阶段用量。
- **补评。** 因引擎不可用（Claude 登出、额度限制）而积压的岗位不再挤占本轮新岗位：每轮先按下文的评分配额与新鲜度优先规则评审新岗位，再在独立的补评通道里评审积压岗位，每轮最多 `semanticMatching.catchUpBudget` 条（默认 40，`0` 为不限，Settings → Pipeline 可调），排序规则相同，且只补发布日期仍在 48 小时内的岗位，超出的直接过期、不再补评。预筛启用时，补评岗位同样先过预筛。Run Details 分别列出新岗位与补评岗位的评审数。
- **seen 状态。** `state/state.json` 中每个岗位 URL（原始与最终）一条记录，以其哈希为键，只保留首次发现时间与重试、基线所需字段；岗位内容在每日 payload 里。最近一次尝试早于 90 天的记录每次运行都会清理，数量写入 Run Details。首次以新格式运行时先在备份目录做一次完整 zip 备份（`…-pre-seen-slim.zip`，不会被自动清理）再转换旧记录，`npm run restore -- <zip>` 可以还原；文件以紧凑 JSON 写入。
- **评分配额。** `semanticMatching.maxReviewedPerRun`（默认 60，`0` 为不限）限制每晚送引擎评审的本地候选数。新鲜度优先于完整性：回看窗口内的当晚岗位永远排在积压之前，本地分数与顺延加权只在同一桶内重排。超出的岗位顺延且不写 seen，但只在发布时间（天级日期按当天 23:59 当地时间计；仅无日期岗位用首次发现时间）距今不超过 `lookbackHours + deferralGraceHours`（默认 24 + 24 小时）时仍可评审，超期的从队列移除、不评分（Run Details 记 "expired N backlog postings"）。Settings → Pipeline 的 "Include carried-over postings"（`semanticMatching.includeCarriedOver`，默认开）关掉后不再顺延：超出预算的岗位当晚不评审、也不留到下一晚（配额拒绝造成的顺延照旧保留）。报告主列表包含当天全部已评审的匹配岗位（仅有日期与无日期的也在内），按所选排序排列；采集阶段的新鲜度规则（精确时间 24 小时内、仅日期按当地当日结束、看板 new since last poll）决定哪些岗位进入，渲染时不再重新判定。原 Settings → Pipeline 的 "Strict 24-Hour Window" 开关与折叠的 "Date Only" 分组已于 2026-11-15 取消（config.json 里残留的 `semanticMatching.strict24HourWindow` 会被忽略）。条数为 0 的分组整组不显示。页头只有顶部一行（"Sat, Nov 14 · 42 Jobs"）；运行时间与主列表的发布时间范围（"posted within the last 24 hours"）在 Run Details 中。额度、登出、断网、状态文件完整性等横幅照常显示。hub 与报告中的按钮、分组名、标签、表头与徽章统一为 Title Case。窗口内候选连续 3 晚超过预算时，warnings 与 Status 的 Quota 卡提示并显示近 7 晚的候选/预算数字。同一需求在多个招聘站路径出现（Workday 多站点）时合并为一张卡、只评审一次，备用链接列在卡片上。Run Details 按主列表实际最早发布时间写明 "posted within the last 24 hours / N days"。
- **chaos 套件。** `npm run chaos` 在临时目录跑十四个场景，CI 每次执行：基线、全部采集源断网、订阅 CLI 不可用、畸形 `.eml`、XLSX 失败后恢复、某 ATS 接口返回 500、候选超出评审上限、Fable 周限额（降级到 Opus）、账户总限额（全部顺延并显示横幅）、state.json 损坏（从备份恢复并记 warning）等。每个场景都必须仍留下当日文件夹与 HTML。

## 快速开始（十分钟变成你自己的 hub）

需要 macOS（Linux 可运行除 launchd 与 iCloud 取回外的一切）、Node.js 20+、`pdftotext`（`brew install poppler`），以及一个已登录的订阅 CLI（`claude auth login --claudeai`，或 `codex login` 选 ChatGPT）。

```bash
git clone https://github.com/JackyJiang08/daily-job-match-alert.git
cd daily-job-match-alert
npm ci
npm run setup                       # 交互式向导，写出 config.json 与信件材料；macOS 上可顺手安装定时任务
npm run hub                         # 打开 http://127.0.0.1:4747/
zsh scripts/install-launchd.sh 18 0 # 每晚 18:00 运行（时间换成你自己的）
```

`npm run setup` 依次询问：姓名、Email（必填，写进信头）、电话（可回车跳过）、学校、毕业时间（YYYY-MM）、所在州、时区（默认取本机时区；填的和本机不同时提示一句 "The nightly run follows this Mac's clock (…); times in the hub are shown in …"，因为 launchd 按本机时间触发，`timeZone` 只决定显示）；想找的方向（从 role families 里按编号多选，或直接输入职位关键词，逗号分隔）；岗位类型（Internship / New Grad / Both）；1 到 4 条简历 track（每条一个名字和一个 PDF 路径，可以先回车跳过，之后在 hub 的 Resumes 页上传）。

问完 track 后，向导用每条 track 的名字和简历里出现的职位名生成建议的职位关键词（例如 track "Marketing" → `marketing`；已被所选方向覆盖的词不再列出），回车接受、也可以输入自己的列表或 none。track 和职位关键词是两回事：track 是每个岗位拿来打分的简历，职位关键词决定哪些岗位会被抓进来；一份简历可以对应多个方向，多份简历也可以投同一类职位。

内置来源主要是技术、数据、产品类榜单（覆盖表见 [docs/sources.md 的 Coverage](docs/sources.md#coverage)）。所选方向不在其中时（例如 marketing、finance、sales），向导会打印一段说明：开启 Search Discovery 需要在 `private/search.json` 填 Brave 或 Tavily 的 key，再把 `sources.searchDiscovery.enabled` 设为 true；同时把这些方向排在 `sources.searchDiscovery.queries` 最前面。向导只提示、只写 queries，不替你打开开关。选了 sales 方向时，`prefilterExcludeTitleTerms` 去掉 "sales" 和 "account manager"，其它方向保持示例的列表。GitHub 榜单只启用岗位类型在 `preferences.roleTypes` 里的那些（new grad 榜单也服务 `entry_level`），`sources.githubLists.lists.<id>.enabled` 写了的以 config 为准；SimplifyJobs 两个榜单由向导按岗位类型写开关。

接着问样信所在的文件夹（回车跳过）：其中的 .pdf / .docx / .md / .txt 按文件名取前 10 个，走 hub 上传样信的同一个函数导入，track 先不标；没有就之后在 Settings → Cover Letters 上传。然后检测 claude 与 codex CLI 的登录，问每晚运行时间。

写出的内容：`config.json`（来自 `config.example.json`，带 `schedule { hour, minute }`）；`private/cover-letter/profile.json`（姓名、Email、电话）；playbook 通过 hub 替换 playbook 的同一个函数存为 `private/cover-letter/playbook.md` 并登记进 profile.json，所以 Cover Letters 页直接显示 Ready to Generate，自动写信可用。

评分模型按登录情况写：只有 Codex 登录时直接写成 Engine Mode 的 "ChatGPT Only"（之后点 Custom 可恢复示例配置）；只有 Claude 登录时 Prescreen 用注册表里最轻的 Claude 模型，写信两阶段用 `claude-opus-5-5`、不带 Codex 回退；两个都登录保持默认（Claude 评分，Codex 写信和预筛）；都没登录也照常写默认配置，结尾清单标红，提示登录哪一个、登录后重跑 `npm run doctor`。示例配置的评分模型是 `claude-opus-5-5`，模型阶梯只有 Opus（Pro 套餐下 Fable 按额外付费计费，套餐识别失败时跳过保护不生效）；Fable 仍可在 Settings 里手动选。

在 macOS 上最后问 "Install the nightly schedule now? [Y/n]"（选 Y 运行 `install-launchd.sh <hour> <minute>`）和 "Keep the hub running in the background? [Y/n]"（选 Y 运行 `install-hub-launchd.sh`）；非 macOS 只打印命令。结尾打印一份清单：信件材料（与 hub 的 readiness 同一个函数）、样信、引擎、简历、每晚运行。

向导从不覆盖文件：`config.json` 已存在时只打印 "config.json already exists, nothing changed" 后退出；`npm run setup -- --force-new --config other.json` 只在目标路径还不存在时写一份新的配置（这时不提供安装 LaunchAgent）；`private/` 下已存在的文件一律保留。答题中途输入结束（Ctrl-D）则什么都不写。

`npm run doctor` 逐行检查 Node 版本、CLI 登录、`pdftotext`、`config.json` 是否合法（时区、毕业时间、所在州的格式）、每条 track 的简历文本、playbook、launchd 是否安装（未安装时给出的命令用 `schedule` 里的时间），以及 `timeZone` 是否与本机时区一致；还有两项来源检查：已启用榜单的年份和 `graduationDate` 对不上（例如 2028 届还在用 New-Grad-2027）时给出要改的配置项，所选方向没有内置来源覆盖且 Search Discovery 没开时给出提示。每项一行 ✓ / ✗，失败时附一句怎么修；它不写任何文件。

没装 LaunchAgent、也还没跑过一次时，侧栏和 Status 的 Next Run 显示 "Not Scheduled"（悬停或在 Status 上看安装命令），不会显示 overdue。

简历 PDF 几乎没有可选文字（多半是扫描件）时，`npm run resume:sync` 只打印一句 "<文件> has almost no selectable text (it may be a scanned image). Export the resume as a text PDF and run npm run resume:sync again."，退出码 1、不打印堆栈；hub 上传同样的 PDF 也显示这句话。

hub 第一次运行（还没有任何报告）时，Reports 页显示三步：Upload Resumes → Choose Roles → Run Now，每步一个按钮直达对应位置；只要有过一份报告，这三步就不再出现。

## 改成你自己的

| 要改什么 | 在哪里改 |
|---|---|
| 简历 | hub → Resumes（每条 track 一个 PDF），或 `npm run resume:sync` |
| 方向与职位词 | hub → Settings → Pipeline → Role Scope（Title Families、Target Role Families、Excluded Title Words） |
| 运行时间 | `zsh scripts/install-launchd.sh <小时> <分钟>` |

只对某一个人成立的设定都改成了配置项，配置里没有这个键时取原来的行为：

- `preferences.homeState`：所在州（州代码）。岗位在该州时，信里加一句 in state；`""` 表示不加。缺省 `IL`。
- `preferences.degree` / `preferences.plannedProgram`：实习信时间线里正在读的学位与之后的深造计划；`plannedProgram` 为 `""` 表示没有。缺省 `bachelor's degree` / `a master's program`。
- `preferences.cohortYear`：JD 里 "Class of" 算作应届的届别。缺省 2027。
- `coverLetter.businessRoleTrack`：v2 写信规则里 business analyst、运营、产品、项目、咨询类岗位改用哪条 track（`null` 为不用这条规则）。缺省 `data`。
- `coverLetter.sampleTracks`：样信可以标记的 track。缺省 data、llm、agent。
- `resumes.tracks[].keywords`：该 track 本地预评分用的 `{ "title": [...], "skills": [...] }`；没有时 data、llm、agent、ai 用内置词表，其他 track 用全部词表的并集。

不用向导也可以：复制 `config.example.json` 为 `config.json`，把 `resumes.tracks` 指向你的 PDF，设置 `preferences.graduationDate` 与上面这些键，选择引擎。其他常用命令：

```bash
npm run resume:sync               # 抽取简历文本
npm run boards:probe -- --limit 20 # 抽查若干 board，逐个打印结果；不评分、不写 state
npm run payloads:compact          # 对已有 payload 瘦身压缩（-- --dry-run 只预览）
npm run backup                    # 备份 private/、state/ 与 config.json
npm test && npm run demo && npm run chaos
npm run run                       # 真实跑一次，检查桌面文件夹
zsh scripts/install-hub-launchd.sh # 常驻中枢
```

拉取新代码后运行 `npm run hub:restart`。完整验收清单见 [VERIFICATION.md](VERIFICATION.md)，英文详细文档在 [docs/](docs/configuration.md)。

## 当前限制

- **邮件通道尚未启用。** Himalaya 采集器已实现但关闭，也没有任何规则把提醒邮件投递到 `intake/eml`；在此之前 Handshake、Simplify、Wellfound、ZipRecruiter、Jobright 的提醒不会被采集。
- **不抓登录站点。** Handshake、LinkedIn、Jobright、Wellfound 等平台的条款禁止自动访问，且有登录、MFA 与机器人检测；本项目只读公开、无认证的接口。将来其提醒邮件接入后也只作为链接来源，雇主公开 board 上的岗位才是记录依据。
- **Workday 尽力而为。** CXS 列表接口公开但无官方文档；租户改动后该 board 会失败、警告并最终 dormant，其他一切照常。
- **新 board 延迟一晚。** 新发现的 board 从第二次轮询起才贡献评分岗位，这是有意为之。
- **本地评分只是粗筛。** 订阅 CLI 不可用时，`unreviewed` 岗位放在折叠的 Not reviewed 分组里按关键词重合度排序，只能当作粗略清单。
- **Greenhouse EU board。** `job-boards.eu.greenhouse.io` 上的 board 通过全球的 `boards-api.greenhouse.io` 读取（不存在 `boards-api.eu.greenhouse.io`）；按旧 EU 主机注册的 board 在下一次运行时改指向，因此进入的休眠一并解除。
- **以 macOS 为先。** 定时、通知、iCloud 取回与中枢的 LaunchAgent 都假定 macOS。

## 参考链接

- career-ops: https://github.com/santifer/career-ops
- SimplifyJobs internships: https://github.com/SimplifyJobs/Summer2027-Internships
- SimplifyJobs New Grad: https://github.com/SimplifyJobs/New-Grad-Positions
- Greenhouse Job Board API: https://developers.greenhouse.io/job-board.html
- Lever Postings API: https://github.com/lever/postings-api
- Ashby Job Posting API: https://developers.ashbyhq.com/reference/jobpostingapi
