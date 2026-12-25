# 对标并超越 DeepSnooker：引擎重构 + 四块体验 + 最小联网

## Context

**背景。** 现有 `snooker.html` 是单文件无构建版本：物理与裁判内核扎实（75 条用例全绿），
但决定"权威感"和"可玩性上限"的部分明显落后于 DeepSnooker（direct.deepsnookerstudio.com）：

- **视觉与镜头**：只有一片纯绿台呢 + 黑背景 + 两盏灯；没有球房环境、木框细节、绕台观察；UI 挤在左下角与顶栏，
  信息层级弱；没有 3D 球房/2D 全台图的切换。
- **训练与教学**：只有 5 个固定球型、无教学、无手动摆球、无 2D 俯视图、无出杆评分；走位预览要算 6.6ms 且只能看两条带子。
- **AI 与规则**：没有 AI 对手；规则有 3 处刻意简化（自由球不申报、贴球不区分、清彩简化），
  没有推杆/连击判定，Miss 只能机械判。
- **触控与移动端**：只做桌面鼠标键盘，无触屏、无响应式、无全屏。
- **联网**：完全没有。

**一句话验收标准。** 一个 Vite + TypeScript 工程构建出可部署站点与单文件离线 HTML，
以同一套引擎驱动：四档 AI、补齐的 WPBSA 裁判、训练/教学/摆球/2D 图/评分、球房级 3D 画面与绕台镜头、
触屏可玩，以及 Node 服务端的好友房 + 观战；全部自动化测试通过，关键路径人工验收通过。

**受影响范围。** 基本是新建工程：现有 `snooker.html` 迁入 `legacy/snooker.html` 作行为对照基准；
`src/core`（物理/规则/裁判/集合论/AI 核心）为纯 TS 模块，浏览器与服务端共用；
`src/view` 重写视图；`src/ui` 重写交互层；`server/` 新建 Node 服务；`tests/` 迁移并扩充旧 75 条用例。

**Unknown（G1 时仍待定，G2 前必须定）。**
- 职业档 AI "稳定 50+" 的量化门槛（建议：15 红标准摆位 10 局中位数 ≥ 50，取多次模拟均值）。
- 公网部署目标（本轮只交付可自部署的 Node 服务，不承诺公网地址）。
- 单文件离线 HTML 的体积上限（建议 ≤ 6MB，需在 T10 前确认）。

## Decisions

> 已锁定的取舍，每条带理由。实现中不得擅自更改；变更必须回写本节。

### D1 工程形态：Vite + TypeScript，模块化重写
- 理由：无构建的单文件无法承载四块体验 + 服务端；TS 提供可测的纯内核；Vite 同时产出站点与单文件 HTML。
- 旧 `snooker.html` 迁到 `legacy/snooker.html`，只读对照，不参与构建。

### D2 同一内核双端驱动：`src/core` 零 DOM / 零 WebGL / 零 Node API
- 物理、规则、裁判、AI 决策、房间状态归约（reducer）都放进 `src/core`；
  浏览器与 Node 服务端只做 I/O 与渲染，房间状态在两端跑同一个 reducer。
- 理由：好友房同步的是"出杆输入 + 状态转移"，不是球轨迹帧；两端同构才能测试与防漂移。

### D3 行为基准：以物理/规则正确为准
- 旧 75 条用例逐条迁移；旧行为本身是错的，改测试并在本文件记录；不为了过测试保留错行为。

### D4 联网范围：最小好友房 + 观战，本轮不做账号/云存档/匹配
- 房间码（6 位）+ 邀请链接；双方 ready 后开局；实时同步出杆结果、比分、球位、罚分；
  断线后可在原浏览器重连恢复；观战链接只读，可看全部台面与出杆；房间数据存内存，重启即清。

### D5 AI 四档
- 入门 / 业余 / 进阶 / 职业；职业档必须能稳定打出 50+ 单杆；AI 只做决策（返回出杆参数），
  不碰渲染与 DOM，可离线批量模拟验证。

### D6 裁判补齐（四类）
- 自由球申报菜单（可指定任意球为 ball on，含"仅红球阶段可指定彩球"的完整规则）；
- 贴球判定区分"贴的是目标球 / 不是目标球"（贴非目标球时打走它 = 碰到，但推动它 = 犯规）；
- 推杆/连击检测（出杆后杆头二次触球；物理层需产出事件，裁判消费）；
- 清彩完整规则（红球清空后按黄→绿→棕→蓝→粉→黑，黑球落袋结束；犯规后彩球回点）。
- Miss：维持机械判定，并允许对手/裁判手动判 Miss（不改变三连 Miss 判负）。

### D7 视觉与镜头
- 3D 球房场景：木框、袋口网兜、台呢纹理、台灯、环境贴图、软阴影，全部代码生成或本地构建；
  性能目标 1440p 60fps，集成自适应分辨率兜底。
- 镜头：杆后跟随 / 全台俯视 / 绕台轨道 / 预设机位（沿用并打磨现有 1–5）；支持自由环绕。
- UI 重排：顶栏比分与回合、左下杆法与力度、底部微调条、右侧力度刻度、左下角色块（按 DeepSnooker 的信息架构取舍）。

### D8 训练与教学
- 练习球形库 ≥ 6 个 + 自由练习；新手教程（分步引导：选球→瞄准→塞→力度→出杆）；
  手动摆球编辑器（选中、拖动、添加、删除、应用/取消）；
  2D 全台俯视图；实时走位预览（复用物理，防抖）；出杆评分（角度误差、力度误差、目标球落点偏差）。

### D9 触控与移动端
- 指针事件统一鼠标/触摸；单指横拖瞄准、竖拖改眼高/力度、双指捏合改距离；
  响应式布局宽高比适配；全屏按钮；HUD 不遮挡台面。

### D10 交付节奏
- 按 spec 的 ticket 顺序，每批测试全绿后提交；最后统一人工 CR 与开 PR。
- 旧 `?test` 页面内套件退役，由 `npm test`（Vitest）替代；构建产物仍可带 `?test` 只读结果页（可选）。

### D11 不做的
- 账号、云存档、公开匹配、排位、多局制（best of N）、跳球/架杆器械、观战席 8 人上限以内的房间管理、公网部署。

## Open questions

- ~~**职业档 AI "稳定 50+" 的量化门槛**~~ — **已定**：15 红标准摆位，完整裁判规则，职业档打 10 局，单杆中位数 ≥ 50。
- **单文件离线 HTML 体积上限** — 谁定：需求方；何时：T12 前（建议 ≤ 6MB）。
- ~~**旋转加塞**~~ — **已定**：不做，只保留平移加塞。
- ~~**背景音乐**~~ — **已定**：不做。

## Tickets

> 切片原则：每个 ticket 端到端可验收、带验收命令、各自独立 worktree、同时在跑 ≤3。
> 纯迁移票（T1/T2）的 diff 会超过 150 行，因为要把已验证的 1000+ 行内核逐行移植并补测试；
> 其余票目标 diff ≤150 行，超过就合并或再切。每票回执只报四项：改动文件、diff 摘要、测试一行、未验证项。

- [x] **T1 工程脚手架 + 台面/物理内核迁移** — 验收：`npm test -- tests/physics.test.ts tests/table.test.ts` 全绿；`npm run build` 成功
      依赖：无
      触及：`package.json`、`vite.config.ts`、`tsconfig.json`、`src/core/table.ts`、`src/core/physics.ts`、`tests/table.test.ts`、`tests/physics.test.ts`、`legacy/snooker.html`
- [x] **T2 裁判内核迁移** — 验收：`npm test -- tests/rules.test.ts` 全绿（旧裁判用例 + 回点/清彩/自由球/贴球/Miss）
      依赖：T1
      触及：`src/core/rules.ts`、`src/core/rules-geom.ts`、`tests/rules.test.ts`
- [x] **T3 最小可玩闭环 + 构建产出** — 验收：`npm test` 全绿；`npm run build` 同时产出站点与单文件 HTML；`npm run preview` 手动打一杆（瞄准→力度→出杆→结算→撤销/重开）
      依赖：T1、T2
      触及：`src/view/basic.ts`、`src/ui/input.ts`、`src/ui/hud.ts`、`src/main.ts`、`vite.config.ts`、`scripts/build-single.mjs`
- [x] **T4 视图重写：3D 球房、材质、灯光与镜头系统** — 验收：`npm run build && npm run preview` 手动检查杆后 / 全台俯视 / 绕台 / 预设机位；`npm test` 全绿；帧率基线记录
      依赖：T3
      触及：`src/view/*`、`src/styles/*`、`src/view/camera.ts`
- [x] **T5 触控与移动端 + UI 重排** — 验收：`npm test` 全绿；`npm run preview` 在 390×844 视口完成一次瞄准与出杆；桌面键鼠回归不破
      依赖：T4
      触及：`src/ui/input.ts`、`src/ui/hud.ts`、`src/styles/*`
- [x] **T6 辅助线、走位预览、2D 全台图与出杆评分** — 验收：`npm test -- tests/preview.test.ts tests/score.test.ts` 全绿；手动检查 2D/3D 切换、预览与评分面板
      依赖：T3
      触及：`src/core/preview.ts`、`src/core/score.ts`、`src/view/*`、`src/ui/*`、`tests/preview.test.ts`、`tests/score.test.ts`
- [x] **T7 裁判补齐四类规则 + 手动 Miss** — 验收：`npm test -- tests/rules-ext.test.ts` 全绿（自由球申报、贴球、推杆/连击、清彩完整、手动 Miss 各 ≥3 条）
      依赖：T2
      触及：`src/core/rules.ts`、`src/core/physics.ts`、`tests/rules-ext.test.ts`
- [x] **T8 训练球形库 + 新手教程 + 手动摆球** — 验收：`npm test -- tests/drills.test.ts` 全绿；`npm run preview` 手动走完教程与摆球（选中、拖动、添加、删除、应用/取消）
      依赖：T6、T7
      触及：`src/core/drills.ts`、`src/ui/*`、`src/view/*`、`tests/drills.test.ts`
- [x] **T9 AI 四档** — 验收：`npm test -- tests/ai.test.ts` 全绿；职业档 10 局中位数 ≥ 50（在 `npm run bench:ai` 输出中）
      依赖：T7
      触及：`src/core/ai.ts`、`scripts/bench-ai.ts`、`tests/ai.test.ts`
- [x] **T10 房间状态归约与同步协议** — 验收：`npm test -- tests/room.test.ts` 全绿（开局、出杆同步、罚分、重连、观战只读、断线恢复）
      依赖：T7、T9
      触及：`src/core/room.ts`、`src/core/protocol.ts`、`tests/room.test.ts`
- [x] **T11 Node 好友房 + 观战服务 + 客户端接入** — 验收：`npm test` 全绿；`npm run server` 后两个浏览器在同一房间打完一局并同步比分/球位；观战链接只读可看
      依赖：T10
      触及：`server/*`、`src/net/*`、`src/ui/*`、`tests/server.test.ts`
- [x] **T12 打磨、性能、文档与单文件交付** — 验收：`npm test` 全绿；`npm run build` 产出单文件 HTML ≤ 6MB；`README.md` 更新安装/操作/联网说明
      依赖：T4、T5、T8、T11
      触及：`vite.config.ts`、`scripts/*`、`README.md`、`src/*`
- [x] **T13 AI 接入界面 + 裁判补齐项接入界面 + 集成收尾** — 验收：`npm test` 全绿；浏览器里可选「人机对战」四档对手并打完一局；自由球申报菜单 / 手动 Miss / 推杆连击提示在界面可用；`npm run build` 仍产出单文件 HTML
      依赖：T5、T7、T9、T11、T12
      触及：`src/ui/*`、`src/main.ts`、`index.html`、`src/styles/*`、`tests/ui-*.test.ts`
      说明：T7 的 freeBallNominee/贴球/推杆连击/手动 Miss 与 T9 的 AI 四档目前只在 `src/core` 有纯函数与测试，
      尚未接入任何界面/房间流程；T12/T13 一起把这两块接上 UI，才算「四块体验都可玩」。

**推荐顺序**：T1 → T2 → T3 →（T4 ∥ T6 ∥ T7）→（T5 ∥ T8 ∥ T9）→ T10 → T11 →（T12 → T13）。
并发时每票独立 worktree，合回主干后由主 agent 跑全量 `npm test` + 集成验证，再放下一批。
