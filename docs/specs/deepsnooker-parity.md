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

## 交叉审查记录（agent-sop-xreview，跨厂商三路）

三路独立审查（干净上下文，只看 diff + Context）：`wb/deepseek-v4-pro`、`go/glm-5.3-flash`、`go/minimax-m3`
（`go/qwen3.8-flash`、`go/kimi-k3`、`go/grok-4.7` 在工作区 403 禁用，依次替换）。

| # | 文件:行 | 问题 | 触发条件 | 命中路数 | 处理 |
|---|---|---|---|---|---|
| 1 | `src/core/room.ts` handleShot（原 895-896） | 出杆幂等用房间级 `lastShotSeq` 对比客户端每连接独立 `sendSeq`；恶意大 seq 卡死房间 | 真实两位玩家各自 create/join/ready 后第一杆 seq 都为 3 → 第二人被 `duplicate_seq`/`stale_seq` 拒；发 `seq: 999999999` 后对手全被 `stale_seq` | 2 路（deepseek、minimax） | **已修**：改为 `lastShotSeqByPlayer[2]` 按座位分别判定；resume 时清零该座位下限；回归测试 `tests/room.test.ts`、`tests/server.test.ts` |
| 2 | `src/ui/hud.ts` `renderScore` / `showScorecard` | 玩家名 / 犯规原因未转义拼进 innerHTML → 存储型 XSS | 对手名字设为 `<svg onload=alert(1)>`，对方结算/记分卡时执行脚本 | 2 路（glm、minimax；deepseek 亦报） | **已修**：新增 `esc()` 并用于两处；`miss-menu.ts` 同步转义；`tests/hud-esc.test.ts` |
| 3 | `server/rooms.ts` `handleClose` | 先 `conns.delete(conn)` 再 `leaveSpectator`/`unbindConn`（二者靠 `conns.get` 拿 ConnState）→ `entry.spectators`/`roomConns` 泄漏；`state.spectators` 只增不减 | 8 个观战者先后断开 → 观战席仍占满，第 9 个被 `room_full` 拒 | 2 路（deepseek、minimax） | **已修**：清理之后再删 conns；回归测试观战席释放 |
| 4 | `src/ui/input.ts` 好友房按键穿透 | `duelHooks.interceptKey` 从未被调用：轮到自己时 G/R/M/H/N/K/B/I/Backspace 走本地会话改写 frame/balls，与服务端分叉 | 好友房对局中按 R → 本地重开、按 M → 本地切模式、按 H → 本地挪母球 | 2 路（glm、minimax） | **已修**：`input.ts` 在 `inField` 之后调用 `duelHooks.interceptKey`；`duel.ts` 接管上述键 |
| 5 | `src/ui/session.ts` 手动 Miss layout | `manualOffer.layout` 用出杆后 `plan.balls`，而 `applyManualMiss`/`isManualMissEligible` 要出杆前摆位 | 出杆后母球恰好贴目标球 → 误判「不符合判 Miss 条件」/反向误判 | 1 路（glm） | **已修**：改用 `state.game.snapshot.balls`（出杆前快照，`BallPosition[]`） |
| 6 | `server/rooms.ts` `handleCreate` 撞码重试 | 重试改 `nextSeed` 但消息里仍带原 `msg.seed`（reducer 优先取它）→ 16 次同码 | 同一 seed 两次 create → 第二次 `room_exists 房间码生成失败` | 1 路（minimax） | **已修**：重试消息同时替换 `seed`；回归测试 |
| 7 | `server/rooms.ts` `handleResume` | 凭 token 遍历所有房间取第一个匹配 | 同 token 在两个房间时 resume 落错房间 | 1 路（minimax） | **已修**：`ResumeMessage.roomCode?`（协议/客户端发送/服务端优先按它恢复，找不到回 `no_room`）；回归测试 |
| 8 | `server/ws.ts` 心跳 | `lastSeenAt` 只写不读，ping 无超时 → 半开连接永不回收 | 客户端静默断网无 FIN → 对手一直等 | 1 路（deepseek） | **已修**：pingTimer 中超过 `2*hb+1000ms` 无入站帧则 `destroy()`；单测 |
| 9 | `src/net/client.ts` resume error 分支 | 不调用 `flushQueue` → 断线期间入队消息永久滞留 | 断线时出杆入队，重连 resume 被拒后该杆永不发出 | 1 路（glm） | **已修**：error 分支 `flushQueue()`；更新测试 |
| 10 | `src/ui/duel.ts` 重连耗尽 | 只设 barNote，无恢复入口，且 `isLocked` 未考虑连接死 | 服务端重启/断网超 12 次重连 → 界面停滞 | 1 路（glm） | **已修**：`connDead` 锁输入 + 房间条「重连」按钮（`net.connect()`） |
| 11 | `server/rooms.ts` `bindPlayer` | 同连接先观战再以玩家 token resume，`boundRoomCode === entry.code` 跳过 unbind → `spectators` Set 残留 | 同一连接先 spectate 再 resume 为该房间玩家 | 1 路（glm） | **已修**：`boundRole === 'spectator'` 时也先 `unbindConn`；回归测试 |
| 12 | `src/core/room.ts` shotResult 回显 placement | 服务端忽略 `shot.placement`（已 placeCue/非手中球）时仍原样回显，客户端按它重放 | 客户端在非手中球时随 shot 带 placement → 轨迹与权威球位不一致 | 1 路（glm） | **已修**：只在实际使用 placement 时回显（`usedPlacement`） |
| — | `server/rooms.ts` 顶替连接误启断线计时 | minimax#9 | 顶替时 `bindPlayer` 已清旧连接 `boundRoomCode`，`handleClose` 提前返回，不启动计时 | 1 路 | **驳回**（源码核实不成立：`unbindConn` 已把旧连接 `boundRoomCode = null`） |

修复后全量：`npm test` 17 文件 329 条全绿；`npm run typecheck` 通过；`npm run build` 通过（单文件 741 KB）；`npm run server` 双客户端 + 观战冒烟通过。
