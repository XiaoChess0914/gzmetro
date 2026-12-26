# 广州地铁 · 运行推演

一个静态前端 + 可选后端的广州地铁运行图可视化项目：按公开时刻表推算列车位置，并给出站点未来三班的到站倒计时。

**在线体验**

- Cloudflare Pages（含共享校正和官方公告）：https://gzmetro-live-0914.pages.dev/
- GitHub Pages（纯静态备用，可能滞后）：https://XiaoChess0914.github.io/gzmetro/

> 这不是实时车辆定位。广州地铁没有公开的车辆位置 / GTFS-RT 接口，官方“列车到站查询”只在微信小程序里试点过计划到站，接口也已封禁。项目按公开运行图推演，适合做可视化演示和粗略参考，不用于出行决策。

## 这是什么

广州地铁的线路查询、票价、报站模拟类开源项目不少，但公开的车辆位置和实时到站数据几乎没有。这个项目把公开的时刻表、线路几何、车站信息和官方公告拼在一起，做一个“能看见列车在线上跑”的单页工具：

- 输入是公开运行图，不是实时 GPS；
- 列车位置由“站间距离 + 计划运行时分 + 停站时间”推算；
- 到站倒计时同样来自运行图，支持人工校正和可选共享校正；
- 站级公告只用于标记关站、飞站、全线中断；线路级延误只在顶部横幅提示，不会凭空生成班次；
- 站级公告先走规则解析，规则覆盖不了时才可选调用 DeepSeek 兜底；AI 不参与位置、速度、班次和到站时间计算。

## 功能

### 线路与地图

- 28 条线：地铁、有轨电车、广佛线、佛山线路；
- 桌面左侧竖排线路栏，手机用页面上方的“线路”下拉框；
- 官方纯色线路、换乘站、站名避让、滚轮/双指缩放、拖动；
- 地图左上角显示对应线路的官方样式徽标（色块 + 线路名 + 英文，支线沿用所属线路徽标）；
- “线网”打开广州地铁官网线网示意图，支持拖动、双指缩放、滚轮、双击复位；
- 跟随 / 浅色 / 深色三态颜色模式，选择存本机；深色模式跟随系统时自动切换。

### 列车与到站

- 列车位置按站间几何距离和计划运行时分生成速度曲线：出站加速、区间中段最快、进站减速；
- 白色圆点带脉冲，标记前小三角指向行车方向；tooltip 显示区间推算 km/h（18、22 号线标称最高 160 km/h，页面值是区间反推峰值，不是车辆最高速度）；
- 快车用橙色方块“快”标记，只在停靠站进入倒计时；
- 停站：有逐班图的线路使用抓取到的实际停站秒数；没有逐班图的线路中间站约 20–25 秒、起点站待发约 1 分 36 秒；
- 到站预报按上下行分成两个板块，每个方向显示未来 3 班，含快车标记、倒计时、到站/始发钟点和“还有几站”；
- 同一站前后不到 1 分钟到站的快车和普通车各自保留一行，行首标“快车/普通车”，到站钟点显示到秒；
- 首末班前后：站台首班是列车到达本站的时间，地图同时显示已从终点站发出的车；末班后本站无车，但线上可能还有车在跑完区间。

### 时间、快车与校正

- 倍速：1× / 60× / 300× / 600×，也可填 0.5–3600 的任意倍数；
- 时刻：跳到今天任意时间，早于现在是回放，晚于现在是预测，可一键回到现在；
- 快车：有逐班图的线路直接使用抓取到的 K 车次，停站、班次、短交路按实际运行图；公开快车表只作备用；
- 实际校正（需登录）：从“接下来 3 班”里选具体一班，按它还有几分钟修正当前线路、当前方向、今天的全部班次；0 表示已到站；有 0/1/2/3/5/10 快捷分钟；
- 本机校正只存 localStorage，只影响当前线路、当前方向、当天，换线或第二天失效；
- 配置共享服务后，校正会在 45 分钟内按中位数同步给其他访客；共享服务连不上时回退本机校正；
- 删班（需登录）：预报行右侧的“删”会先弹出确认框，确认后才把这一班从地图和到站预报里去掉，并写入公开日志；删班记录可跨天在“日志”里恢复，恢复只对原服务日生效，任何登录用户都能恢复别人删掉的车次；
- 公开操作日志：顶部工具栏“日志”/手机“日志”按钮打开，记录实际校正、删班、恢复；显示头像、昵称、打码邮箱、时间、线路、方向、站点/车次和操作内容；公开只读，恢复需登录并通过 Turnstile；
- 个人资料：登录后可在“登录”弹窗里修改昵称和头像（PNG/JPEG/WebP，压缩到 128×128 以内，≤50KB），头像和昵称会显示在日志里；完整邮箱只在本人的账号资料里可见；
- 登录：页面顶部“登录”支持 Google、X OAuth；若站点开启邮箱登录，也可用邮箱 6 位验证码（10 分钟有效）。登录发码、校正、删班、恢复和改资料都要通过 Cloudflare Turnstile 人机验证；登录态保存在 HttpOnly Cookie 里 30 天。取消 QQ 登录。
- 权限：浏览地图、列车推演、到站预报和公开日志无需登录；只有登录用户才能提交校正、删班、恢复或修改资料。GitHub Pages 备用站只读，写操作去 Cloudflare Pages 主站。

### 官方信息

- 顶部横幅显示广州地铁官方发布的线路级运营事件（APM 停运、延误、中断等），在线版由 Pages 的 /api/status 每分钟拉取；
- 站级公告由在线版 Pages 的 /api/notices 读取后台缓存；D1 为空时用内置的官方公告缓存兜底，访客不会直接请求官网；
- 缓存默认由独立的 Cron Worker 每 5 分钟调用 /api/notices/refresh 刷新，识别“停止对外服务 / 飞站 / 不停站通过”等公告；
- 没有国内常开机器时，也可以让 GitHub Actions 定时抓取并 POST 到 /api/notices/import 写 D1，配置见 GITHUB-ACTIONS-SETUP.md；
- Cloudflare 直连官网超时时，可选国内中转：国内机器运行 relay-server.mjs 解析，Pages 通过 NOTICE_RELAY_URL 拉取，配置见 RELAY-SETUP.md；访客仍然只读 D1 缓存；
- 规则能直接识别的公告直接生效；规则没有命中、且官方状态里确实有活动事件时，才可选调用 DeepSeek 兜底；
- 命中后地图加虚线标记，受影响站不显示到站预报、列车不停站；全线中断时暂时隐藏列车；
- 公告过期或恢复后自动撤销；抓取失败保留上次内容，并标出更新失败。

## 运行与技术结构

项目不需要构建，用任意静态服务器托管仓库根目录即可；data.json 和 timetable.json 需要通过 HTTP 读取，不要直接用 file:// 打开 index.html。

页面本身是静态 HTML / CSS / JavaScript；在线版另接一个可选的 Pages Functions（_worker.js）后端，负责共享校正、官方状态代理和站级公告读取。站级公告的定时刷新可以放在一个很小的独立 Worker 里，也可以由 GitHub Actions 定时抓取；两者都写入 D1，再由 Pages 读取。如果 Cloudflare 出口抓不到官网，可把抓取解析放到国内机器（relay-server.mjs），Pages 只负责拉取结果，部署见 RELAY-SETUP.md。只用静态托管时，页面仍按运行图推演，但共享校正、登录写操作和官方公告不会工作。

## 登录与校正权限

- 公开读取：地图、线路数据、到站预报、共享校正读取（GET /api/reports）、公开日志（GET /api/events）都不需要登录。
- 登录方式：Google OAuth、X OAuth；若配置了邮箱服务，也可用邮箱 6 位验证码（由后端调用 Resend API 发送，D1 只保存哈希，10 分钟有效，同一邮箱/同一 IP 限流）。当前主站关闭邮箱通道，只保留 Google/X。
- 人机验证：登录发码、写入操作（POST /api/reports）、恢复删班（POST /api/events/restore）、修改资料（POST /api/auth/profile）需要 Cloudflare Turnstile token，由服务端调用 siteverify 校验。
- 会话：登录成功后写入 HttpOnly、SameSite=Lax 的 gzmetro_session Cookie，30 天有效；账号、会话、OAuth state、邮箱验证码分别存在 D1 的 users / sessions / oauth_states / email_codes 表；资料扩展在 user_profiles，操作日志在 trip_events。
- 写权限：POST /api/reports（校正、删班）、POST /api/events/restore、POST /api/auth/profile 必须先登录并带有效 Turnstile token，否则返回 401 AUTH_REQUIRED 或 403；未登录时前端禁用校正和删班。写接口校验 Origin，只允许主站或 ALLOW_ORIGIN 配置的来源。
- 隐私：公开日志只显示打码邮箱（前 2 位***@域名），只返回头像、昵称、打码邮箱和操作快照，不返回完整邮箱、IP、clientId 或 OAuth token；头像仅允许上传压缩后的 PNG/JPEG/WebP data URL，拒绝 SVG/HTML/外链。
- 备用站：GitHub Pages 与主站跨域，备用页只读；需要校正、删班、恢复或改资料请打开 https://gzmetro-live-0914.pages.dev/ 。
- 配置：OAuth、Resend、Turnstile 的密钥都只放 Cloudflare Pages 环境变量（Google/X Client ID 和 Secret、RESEND_API_KEY、EMAIL_FROM、TURNSTILE_SITE_KEY、TURNSTILE_SECRET）；不要写进前端文件。

## AI 只做公告兜底

站级公告解析采用“规则优先、模型兜底”：

1. 先用线路 / 车站字典和关键词匹配公告正文；
2. 规则没有命中、且官方状态里确实有活动事件时，才把公告正文交给 DeepSeek deepseek-flash；
3. 模型必须返回公告原文中的引句，程序校验引句能在正文里找到、站点能在线路字典里匹配，才采用；
4. 置信度不够时只保留顶部横幅，不修改地图和到站预报。

AI 只决定“某站是否关站、飞站或整线中断”，不计算列车位置、速度、班次或到站时间，也不会重排时刻表；模型输出还要通过公告引句和站点字典校验才会采用。没有配置模型密钥时，规则解析照常工作，页面不会调用模型。

## 数据与来源

- **picc-lu/GuangZhouMetroTimetable** — 首末班、发车间隔、区间运行时分、线路几何、站序与换乘；
- **JamesZBL/subway-finder** — 列车位置与到站预测的交互结构；
- **7gugu/mini-mtr-3d** — 沿线路动画与“几分钟到站”的呈现；
- **ZZHTool/gz-metro-simulator** — 广州线网站序与报站资料；
- **qgmzmy 博客与公开抓取** — 2025-10-29 全网逐班运行图（含快车、短交路）；
- **yqyoyo21/metro** — 单文件时刻表推演思路；
- **广州地铁官方快车时刻表** — 逐班运行图缺失时的备用数据；
- **广州地铁官网线网示意图** — “线网”里预览的官方图，原图 5800×5800：https://cs.gzmtr.com/ckfw/xlu_2020/202607/W020260730790807544115.png ；
- **广州地铁官方运营状态接口** — https://apppax.gzmtr.cn/app/message/getPrmMessageList ，经在线版 Pages 的 /api/status 代理展示；
- **广州地铁官网新闻** — https://www.gzmtr.com/gywm/xwzx/gsxw.htm ，由后台 Cron Worker 或 GitHub Actions 定时抓取正文并解析站级公告，写入 D1；如果配置了国内中转，则由 relay-server.mjs 抓取解析、Pages 拉取。页面只读 /api/notices 缓存。只读公开页面，不绕验证码。

data.json 是已经生成好的线路数据，普通使用不需要重建。timetable.json 是 2025-10-29 工作日逐班运行图，含每班车停靠站、到发时刻、停站秒数、短交路和 K 快车；express.json 是逐班图缺失时的备用快车数据。

## 部署

### GitHub / Pages 运行文件

仓库根目录需要这些运行文件：index.html、style.css、app.js、data.json、express.json、timetable.json、logo.png、logo-dark.png、network-map.webp、logo-full.png、sync-config.js、sync.js、_worker.js、schema.sql。

Pages 高级模式设置：连接 GitHub 仓库 XiaoChess0914/gzmetro，生产分支 main，框架预设“无”，构建命令 exit 0，输出目录 /。修改 _worker.js、sync.js、schema.sql 或环境变量后需要重新部署。

### D1 与环境变量（Cloudflare Pages 项目 gzmetro-live-0914）

1. 在 D1 数据库 gzmetro-sync 的控制台执行最新 schema.sql：创建/更新 users、sessions、oauth_states、email_codes、user_profiles、trip_events 表，并把旧的 reports 删班记录迁移进 trip_events（已有 reports 表保留）。
2. 绑定 D1 变量 DB 到 gzmetro-sync。
3. 设置环境变量/密钥：GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、X_CLIENT_ID、X_CLIENT_SECRET、RESEND_API_KEY、EMAIL_FROM、TURNSTILE_SITE_KEY、TURNSTILE_SECRET；已有的 IP_SALT 保留，可选 EMAIL_SALT、OAUTH_BASE_URL。
4. Google OAuth 回调地址填 https://gzmetro-live-0914.pages.dev/api/auth/callback/google；X 回调地址填 https://gzmetro-live-0914.pages.dev/api/auth/callback/x。
5. Cloudflare Turnstile 域名填 gzmetro-live-0914.pages.dev，站点密钥填 TURNSTILE_SITE_KEY，服务端密钥填 TURNSTILE_SECRET。
6. Resend 需要验证发件域名后使用自己的 EMAIL_FROM；未验证域名时 onboarding@resend.dev 只能测试发送到本人邮箱。
7. 保存环境变量并重新部署，然后访问 https://gzmetro-live-0914.pages.dev/api/auth/config 确认 providers、turnstile 生效；本机可打开 /api/health 检查 D1。

### 上传顺序

1. 先执行 D1 schema.sql；
2. 上传更新后的 _worker.js、sync.js、schema.sql、app.js、index.html、style.css、README.md 到 GitHub 仓库根目录（其他数据/图片文件保持不动）；
3. 在 Cloudflare Pages 设置里配置环境变量和 D1 绑定；当前已关闭邮箱通道（删除 EMAIL_FROM 或 RESEND_API_KEY），登录使用 Google/X；
4. 重新部署后，用 Google/X 登录一次，确认校正、删班确认框、公开日志、恢复和资料编辑可用。

## 已知限制

- 工作日贴近 2025-10-29 的实际运行图，但临时增停/取消、越行待避不反映；周末没有真实周末逐班图，22 条有图线路借用工作日图，其余 5 条无图线路按工作日首末班和间隔生成；
- 18 号线周末快车按 2025-04-19 起周六日使用的公开快车表补回，普通车仍借用工作日图；现场 2026-12-12 的屏已能对上快车位置，但普通车和临时调整仍可能差 1–2 分钟；
- 22 号线没有逐班图，周末 09:00–20:00 的间隔按 2026-12-12 市广路站台屏观测改为约 9.5 分钟，往番禺广场方向相位按同日 13:27 屏校准；其他时段仍按首末班和间隔推演；
- 飞站提前量按“计划停站 + 制动/加速”估算，加减速取约 1.0 m/s²，未考虑临时限速和运行图缓冲，实际节省可能更少；
- 源数据里少数短交路车次被错误拼上终点，最后一跳速度超过 200 km/h；程序会截掉该终点，不发明到站时间，因此可能少报一班；
- 临时加开、晚点、故障不会自动反映；官方公告能覆盖的临时封站/飞站会尽量反映，但依赖公告正文、站点识别和解析成功；
- 官方线路级状态最多延迟约 60 秒，站级公告在后台定时任务正常时最多延迟约 5 分钟；GitHub Actions 的定时可能再延迟几分钟；定时任务抓不到官网时只保留上次 D1 缓存或内置缓存，并标注缓存状态；国内中转也受这台机器的网络和运行状态影响；
- 只有公告正文能解析出“线路 + 车站 + 日期/时间”时才会改地图和到站预报；解析失败或置信度低时只保留横幅；
- 速度是按站间距离和计划运行时分反推的，不是实测速度；区间内使用平滑变速曲线，不还原真实牵引/制动；
- 实际校正只做“从选中的那一班起”的时间平移，不能还原区间内的逐段晚点；
- 共享校正是 45 分钟内所有提交的中位数，可能被错误观测拉偏，页面最多延迟约 30 秒才看到别人的新提交；
- 删班只按车次号或发车时刻隐藏，不修改源数据；已登录用户删班会写入公开日志并可从日志恢复（恢复只对原服务日生效）；本机离线删班仍只在本机当天有效；
- 三号线贯通机场北、部分交路未单独建模；十一号线按实际短交路生成。

## 免责声明

本项目仅用于学习、可视化演示和运行图研究，不用于出行决策，也不用于任何商业性盈利；不得将本项目或其衍生内容用于商业售卖、付费服务或其他盈利用途。广州地铁标志、线网示意图、时刻数据和公告内容的版权归原权利人所有；本项目与广州地铁官方无关。
