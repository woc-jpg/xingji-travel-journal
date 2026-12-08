# AGENT.md — 行迹 · 旅行足迹手账

> 给下一个接手的 AI（也包括未来的我）：**先读完本文件**，再按「快速上手」启动项目，改代码前用「代码地图」定位。
> 这份文件描述的是项目当前的真实状态，不是最初的版本。

---

## 0. 一句话说明

一个**纯前端、无构建**的旅行足迹手账：在世界地图上点亮去过的省份与城市，按省份 / 年份翻看足迹，管理照片墙与数据看板，新增 / 编辑 / 删除记录，并通过 WorkBuddy 云数据库做跨设备同步。

- 项目根目录：`D:/w文件/2026-12-08-11-14-50`
- 入口：`index.html`
- 默认路由：`#/map`

---

## 1. 当前状态（2026-12-08）

- 视觉已从早期「浅色纸张手账」整体改版为**深色深空风格**（深蓝黑底 + 青蓝发光 + 玻璃面板 + HUD 数字排版），`styles.css` 顶部注释为「深空足迹 / Deep-Space Travel Atlas」。
- **初始数据为空**：没有任何示例记录，首次打开统计为 `0 座城市 / 0 个省份 / 0 天在路上`，所有页面显示空状态。
- 新增记录支持：城市搜索组合框、出发 / 返程日期、照片多选压缩上传、随笔、标签。
- **照片或文字至少有一项即可提交**（城市、出发日期、返程日期必填）；提交成功后跳到 `#/timeline`。
- 已接入 WorkBuddy 云数据库表 `journal_records`：localStorage 作为缓存 + 离线暂存，联网自动推送 / 拉取。
- 已知限制见第 10 节（地图代理、在线 POI 搜索依赖 WorkBuddy 预览环境）。

---

## 2. 技术栈与运行方式

| 项 | 说明 |
|---|---|
| 框架 | 无。原生 HTML + CSS + JavaScript（IIFE，无模块、无打包） |
| 构建 | 无 `package.json`，无 npm 依赖（`build-counties.js` 是一次性数据脚本，运行时不需要） |
| 样式 | `styles.css` 为主；`index.html` 引入 Tailwind CDN，仅少量工具类 |
| 地图 | 腾讯地图 GL JS `https://map.qq.com/api/gljs?v=1.exp&libraries=service`，使用官方深色样式 `mapStyleId: 'DARK'` |
| 云 | `@tencent-ai/workbuddy-cloud-sdk`（jsdelivr），暴露 `window.WorkBuddyCloud` |
| 字体 | Google Fonts：Noto Sans SC / Noto Serif SC |
| 数据 | 浏览器 localStorage + WorkBuddy 云数据库 |

**运行：**

1. **推荐**：用 WorkBuddy 内置预览打开 `index.html`。预览环境会把 `index.html` 里的 `__WB_HTTP_PORT__`、`__WB_TMAP_SECRET__` 占位符替换成真实地图代理地址，地图和在线搜索才可用。
2. 本地静态服务器（如 `python -m http.server`）：其余功能正常，但地图 SDK 与在线 POI 联想不可用；省 / 市 / 县的**本地搜索仍可用**。

> ⚠️ 不要在前端写死腾讯地图 key，也不要删掉 `window._TMapSecurityConfig` 那段代理配置。

---

## 3. 文件清单

| 文件 | 约行数 | 作用 |
|---|---|---|
| `index.html` | 396 | 应用外壳：左侧导航、7 个视图（map / timeline / gallery / stats / province / city / new）、地点快捷菜单、灯箱 |
| `app.js` | 2581 | 全部交互逻辑：存储、云同步、路由、地图、时间线、照片墙、看板、表单、编辑、灯箱、事件 |
| `styles.css` | 2171 | 深空主题设计系统与全部组件样式、响应式、动效 |
| `data.js` | 166 | `window.CITIES`：约 150 个城市 `[城市名, 省份, 纬度, 经度]`（GCJ-02） |
| `counties.js` | 3（超长单行） | `window.COUNTIES`：全国县级区划 `[名称, 省份, 地级市, 纬度, 经度, 级别]`，约 196KB |
| `build-counties.js` | 126 | 一次性脚本：从阿里 DataV 抓取省→市→县中心点，生成 `counties.js`（联网运行 `node build-counties.js`） |
| `agent.md` | — | 本文件 |

**脚本加载顺序不能改**（`index.html` 末尾）：

```html
<script src="data.js"></script>
<script src="counties.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@tencent-ai/workbuddy-cloud-sdk@dev/lib/index.global.js"></script>
<script src="app.js"></script>
```

`app.js` 启动时立即读取 `window.CITIES`，依赖顺序错误会直接白屏。

---

## 4. 路由表

Hash 路由，`app.js` 的 `parseHash()` / `navigate()` 解析。

| 路由 | 视图 | 说明 |
|---|---|---|
| `#/map` | 足迹地图 | 默认页；省份常驻点 + 已点亮城市点 + 飞线 + 搜索 + 缩放 |
| `#/timeline` | 全部足迹 | 默认「按省份」分组，可切「按年份」时间轴 |
| `#/gallery` | 照片墙 | 按城市聚合照片，支持省份 / 城市筛选 |
| `#/stats` | 数据看板 | 总数字、年度柱状图、城市排行 |
| `#/province/<省名>` | 省份详情 | 省份统计 + 该省全部记录卡片 |
| `#/city/<城市名>` | 城市详情 | 城市统计 + 记录卡片 + 「添加一段随笔」 |
| `#/new` | 新增记录 | 支持 `?city=城市名` 预填城市 |

未知路由回退到 `#/map`。

---

## 5. 数据模型

### 5.1 一条记录

```js
{
  id: 'r-<timestamp>-<rand>',   // 唯一 id；旧示例数据为 seed-*，启动时会被清理
  city: '青岛',                  // 必须存在于 window.CITIES
  date: '2026-12-08',           // 出发日期 YYYY-MM-DD
  dateEnd: '2026-12-10',        // 返程日期；旧数据可缺省，按当天往返处理
  note: '海边风很大……',          // 可为空字符串（只要有照片）
  tags: ['海边', '清晨'],         // 最多 6 个
  photos: ['data:image/jpeg;base64,...'], // 压缩后的 data URL 数组
  status: 'submitted',           // 'draft' 预留；只有非 draft 才进入足迹/地图/统计
  createdAt: 1765000000000,
  updatedAt: 1765000000000       // 编辑后更新；同步冲突按它和 createdAt 取大
}
```

### 5.2 本地存储键

| Key | 内容 |
|---|---|
| `xingji.records.v1` | 记录数组（主数据） |
| `xingji.dirty.v1` | 待推送云端的记录 id 数组 |
| `xingji.tombstones.v1` | 本地已删、待云端删除的 `{id: 删除时间}` |
| `xingji.pins.v1` | 置顶项 `['city:青岛', 'province:云南']`（仅本地，不同步） |

### 5.3 云端同步

- 表：`journal_records`，字段 `client_id`（= 记录 id）、`payload`（整条记录 JSON）。
- 配置在 `app.js` 顶部 `CLOUD_CONFIG`（endpoint / oauthRelayBaseUrl / publishableKey）。publishable key 设计上可公开，**不要换成私钥**。
- 写入：`writeStore()` → `trackChanges()` 记 dirty / tombstone → `scheduleSync()` 1.2 秒后 `syncNow()` upsert / delete。
- 读取：启动时 `pullAndMerge()` 拉取最多 2000 行，按 `recordStamp = max(updatedAt, createdAt)` 合并；云端没有的本地记录标脏补推。
- 失败：提示「已暂存在本地，恢复网络后自动同步」，30 秒后重试一次。
- 清空全部记录会同时删本地和云端（通过 tombstone）。

### 5.4 只读工具函数

`getRecords()` 只返回 `status !== 'draft'` 的记录，按日期倒序、同日期按创建时间倒序。所有统计 / 地图 / 列表都走它。

---

## 6. 代码地图（`app.js`，行号会漂移，优先搜分区注释）

| 行号（约） | 分区 | 关键函数 |
|---|---|---|
| 37 | 存储 | `readStore` `writeStore` `saveStore` `initStore` `isSubmitted` |
| 79 | 云端同步 | `trackChanges` `scheduleSync` `syncNow` `pullAndMerge` `rerenderAll` |
| 245 | 置顶 | `readPins` `togglePin` |
| 315 | 统计 | `renderStats` `renderTravelerCard` |
| 345 | 照片墙 | `renderGalleryFilters` `renderGallery` |
| 406 | 数据看板 | `renderDashboard` |
| 458 | 路由 | `parseHash` `navigate` |
| 513 | 地图 | `initMap` `refreshMarkers` `showTooltip` `bindMarkerHover` |
| 941 | 地图选点与缩放 | `flyTo` `flyToCity` `provinceCenter` `pulseAt` `bindMapSearch` `bindZoomControls` `bindTwoFingerPan` `blockPagePinch` |
| 1274 | 卡片 | `cardHtml` |
| 1305 | 记录编辑 | `openEditor` `renderEditCard` `saveEditor` |
| 1368 | 时间线 | `renderFilters` `groupByProvince` `coverCard` `renderTimeline` `renderYearTimeline` |
| 1427 | 地点快捷菜单 | `openPlaceMenu` `runMenuAction` `showToast` |
| 1775 | 省份详情 | `renderProvince` |
| 1805 | 城市详情 | `renderCity` |
| 1845 | 表单 | `buildCityOptions` `bindFormCityPicker` `bindComboFilter` `compressImage` `handleSubmit` |
| 2103 | 导入导出 | `exportRecords` `importRecords` |
| 2142 | 灯箱 | `openLightbox` `stepLightbox` `bindLightboxTouch` 双指缩放 |
| 2272 | 事件绑定 | `bindEvents` |
| 2562 | 启动 | `initStore` → `buildCityOptions` → `bindEvents` → 初始化日期 → `renderStats` → `navigate` → `pullAndMerge` |

### 视图与元素的对应关系

- 每个视图是 `<section class="view" id="view-xxx">`，`navigate()` 给非当前视图加 `.hidden`。
- 导航用 `data-nav` 与路由名匹配高亮。
- 城市选择是「自绘组合框」：`#formCitySearch`（可见输入）+ `#formCity`（hidden，真正提交的值）+ `#formCityDrop`（按省份分组面板）。**读取城市必须读 `#formCity.value`，不是输入框。**

---

## 7. 关键交互与坑（改之前务必看）

1. **单击 / 双击地点卡片**：单击延迟 230ms 才跳转，双击在这期间打开快捷菜单。不要在卡片上同时绑 click 跳转和 dblclick，否则会冲突。
2. **地点菜单删除**要连点两次确认（第一次变红字，4 秒后复位）；卡片上的「删除」用 `window.confirm`。
3. **照片压缩**：`compressImage()` 最长边 1200px，JPEG 0.78，转 data URL 存 localStorage。图片多或大时容易撑满 5MB 配额。
4. **存储降级**：`writeStore` 先写 `memoryStore` 再写 localStorage；写失败只设 `storageWarning`，页面继续可用，页脚提示「本次记录仅在当前页面有效」。`readStore` 优先返回内存副本，避免写入失败后读到旧数据、看起来像「提交没反应」。
5. **初始为空**：`initStore()` 会清掉 `seed-*` 旧示例记录；不要再加回示例数据。
6. **地图层级**：34 个省级区划常驻（已点亮用霓虹样式），城市点只画有记录的城市；省份中心 = 该省所有 `CITIES` 坐标的平均值；飞线从最早到访城市连向其他城市。
7. **悬停提示**不用 SDK 的 `mouseover`（命中区太小），改为鼠标移动时在屏幕空间找 14px 内最近标记点。
8. **双指手势**：`bindTwoFingerPan` 手动实现双指平移（SDK 默认只把双指当捏合）；`blockPagePinch` 在 document 捕获阶段阻止页面整体缩放。
9. **地图搜索**：本地匹配省 / 市 / 县（`counties.js`），再 JSONP 调腾讯「输入提示」在线联想；`code=14003` 表示当日配额用完，会给出明确文案。代理地址含 `__WB_` 时直接拒绝在线请求。
10. **灯箱**：按记录 id 分组翻页，支持左右键、滑动、双指缩放、焦点循环。
11. **日期**：`dateRange()` 兼容没有 `dateEnd` 的旧记录；`tripDays()` 含首尾两天。

---

## 8. 设计系统（`styles.css` 顶部 `:root`）

- 底色：`--bg #070f1a`、`--bg-2 #0b1829`；表面：`--surface` 半透明玻璃、`--surface-solid #12243e`。
- 文字：`--ink #f2f8ff`、`--ink-soft #c5d6ed`、`--muted #99afce`、`--dim #7a90af`。
- 强调：`--cyan #5fe4ff`（主发光）、`--cyan-deep #36c0dc`、`--gold #ffd07a`（已点亮 / 第一名）。
- 圆角 `--radius: 4px`；阴影带内高光；`html { color-scheme: dark; }` 必须保留，否则原生下拉弹层会白底白字。
- 组件命名：`.app-shell` `.app-side` `.glass-panel` `.map-frame` `.place-card` `.polaroid` `.gallery-card` `.dash-panel` `.detail-hero` `.lightbox` 等。
- 响应式断点：1024px（侧栏折叠）、640px（单列 / 触控 44px 最小点击区）。
- 尊重 `prefers-reduced-motion`。

---

## 9. 验证方法（没有正式测试套件）

1. **语法**：`node --check app.js && node --check data.js && node --check counties.js`
2. **ID 引用完整性**：用脚本提取 `app.js` 里所有 `$('#id')`，确认 `index.html` 都有对应 `id`。
3. **无头浏览器链路测试**（上次用过，有效）：
   - 起本地静态服务器，写一个临时 `__verify.html`，用同源 `<iframe>` 打开应用。
   - 清 `localStorage` 后 reload；
   - 检查 `#headerStats` 是否为 0；
   - 切到 `#/new`，用 `DataTransfer` 造一个 canvas 图片塞进 `#formPhotos`，触发 `change`；
   - 填 `#formCity`（hidden）与 `#formNote`，`dispatchEvent(new Event('submit'))`；
   - 断言 hash 变为 `#/timeline`、`#filterCount` 为「共 1 条记录」、`#timelineGrid` 含新卡片。
   - 用 Chrome `--headless=new --dump-dom --virtual-time-budget=12000` 读取结果。
   - 测完删除临时文件。
4. **调试钩子**：`window.__xingjiMap`、`window.__xingjiMarkers`、`window.__xingjiMarkerPoints` 可在控制台直接检查地图状态。
5. **回归清单**：
   - 空状态 → 0 / 空列表 / 地图全灰点；
   - 只传照片不写字 → 可提交；
   - 只有文字没照片 → 可提交；
   - 城市未选 / 返程早于出发 → 红字提示且聚焦；
   - 提交后全部足迹出现、统计 +1、地图点亮；
   - 编辑照片 / 文字、删除记录、置顶、双击菜单；
   - 刷新页面记录仍在（云同步或本地缓存）。

---

## 10. 已知限制 / 下一步可做

1. **地图依赖预览注入**：`index.html` 的 `serviceHost` 含 `__WB_HTTP_PORT__` / `__WB_TMAP_SECRET__`，直接用 `file://` 或普通静态服务器打开时地图与在线搜索不可用。若要独立部署，需要换成正规的地图 key + 服务代理。
2. **图片存 data URL**：记录多、照片大时 localStorage 容易满（约 5MB）。后续可改为对象存储 / IndexedDB，记录里只存 URL。
3. **草稿状态未落地**：`status: 'draft'` 已有过滤逻辑，但没有草稿 UI 和自动保存。
4. **同步无细粒度冲突 UI**：仅按 `updatedAt/createdAt` 取新，冲突时静默覆盖较旧版本。
5. **`counties.js` 196KB 同步加载**：可考虑按需加载或压缩成更紧凑的编码。
6. **无自动化测试**：目前靠上面的无头浏览器脚本手动回归。
7. **无 PWA / 离线壳**：断网时页面本身无法加载，只有数据层做了离线队列。

---

## 11. 变更记录

- **2026-12-08（上一轮需求）**：
  - 取消示例数据，初始统计为 0；
  - 修复「收进手账 / 提交」点击无效：允许只传图片、错误提示更明确并聚焦；
  - 新增「上传照片」按钮与已选数量；
  - 提交成功后跳转「全部足迹」并清空筛选，保证新记录可见。
- **之后（当前版本）**：整体改版为深空主题；新增侧边导航、照片墙、数据看板、省份 / 城市详情、记录编辑、地点快捷菜单、地图搜索与飞线、云数据库同步、全国县级数据。上一轮的「初始为 0 / 可只传图 / 提交后进全部足迹」行为均保留。

---

## 12. 下次接手的最短路径

1. 读本文件第 1、5、7 节。
2. 打开 `index.html` 看视图结构，确认脚本顺序。
3. 在 `app.js` 搜分区注释定位，不要从头读 2500 行。
4. 改样式先看 `styles.css :root` 的变量，避免硬编码颜色。
5. 起 WorkBuddy 预览，按第 9 节回归清单走一遍。
6. 不要重新引入示例数据，不要把城市值从 `#formCity` 改到可见输入框，不要在前端写死地图密钥。
