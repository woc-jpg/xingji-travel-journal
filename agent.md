# AGENT.md — 行迹 · 旅行足迹手账

> 给下一个接手的 AI（也包括未来的我）：**先读完本文件**，再按「快速上手」启动项目，改代码前用「代码地图」定位。
> 这份文件描述的是项目当前的真实状态，不是最初的版本。

---

## 0. 一句话说明

一个**纯前端、无构建**的旅行足迹手账：在地图上点亮去过的省份与城市，按省份 / 年份翻看足迹，管理照片墙与数据看板，新增 / 编辑 / 删除记录。

- 项目根目录：`D:/w文件/2026-12-08-11-14-50`
- 入口：`index.html`
- 默认路由：`#/map`
- **下载即可用**：双击 `index.html` 就能跑（记录存本机浏览器）。没有在线地图服务时自动切到随包携带的内置中国轮廓图，不会出现"一片黑底加几个点"。

---

## 1. 当前状态（2026-12-08）

- 视觉已从早期「浅色纸张手账」整体改版为**深色深空风格**（深蓝黑底 + 青蓝发光 + 玻璃面板 + HUD 数字排版），`styles.css` 顶部注释为「深空足迹 / Deep-Space Travel Atlas」。
- **初始数据为空**：没有任何示例记录，首次打开统计为 `0 座城市 / 0 个省份 / 0 天在路上`，所有页面显示空状态。
- 新增记录支持：城市搜索组合框、出发 / 返程日期、照片多选压缩上传、随笔、标签。
- **照片或文字至少有一项即可提交**（城市、出发日期、返程日期必填）；提交成功后跳到 `#/timeline`。
- **地图双模式**：有地图代理（WorkBuddy 预览）时走腾讯地图 GL；拿不到代理（下载后双击打开）时自动切到 `china-map.js` 内置轮廓图，两种模式共用同一套点位 / 飞线 / 悬浮 / 点击逻辑。
- **云同步默认关闭**：原来的云实例已下线（接口返回 404「链接已失效」），现在 `CLOUD_CONFIG` 为空就不连云端，记录只存在本机；需要跨设备同步时按 5.3 节填入自己的云服务。
- 已知限制见第 10 节。

---

## 2. 技术栈与运行方式

| 项 | 说明 |
|---|---|
| 框架 | 无。原生 HTML + CSS + JavaScript（IIFE，无模块、无打包） |
| 构建 | 无 `package.json`，无 npm 依赖（`build-counties.js` / `build-china-map.js` 是一次性数据脚本，运行时不需要） |
| 样式 | `styles.css` 为主；`index.html` 引入 Tailwind CDN，仅少量工具类 |
| 地图（在线） | 腾讯地图 GL JS `https://map.qq.com/api/gljs?v=1.exp&libraries=service`，官方深色样式 `mapStyleId: 'DARK'` |
| 地图（兜底） | `china-map.js` 内置轮廓 + `app.js` 里的 `SMAP` 模块（自实现投影 / 拖拽 / 缩放 / 点位 / 飞线） |
| 云（可选） | `@tencent-ai/workbuddy-cloud-sdk`（jsdelivr），暴露 `window.WorkBuddyCloud`；未配置 endpoint 时不启用 |
| 字体 | Google Fonts：Noto Sans SC / Noto Serif SC |
| 数据 | 浏览器 localStorage（默认）；配置云服务后额外同步到云数据库 |

**运行：**

1. **下载后直接双击 `index.html`**：可用。地图走内置轮廓图，记录存本机浏览器，刷新不丢。
2. **WorkBuddy 内置预览**：预览环境会把 `index.html` 里的 `__WB_HTTP_PORT__`、`__WB_TMAP_SECRET__` 占位符替换成真实地图代理地址，此时走腾讯地图（真底图 + 在线 POI 联想）。
3. 本地静态服务器（如 `python -m http.server`）：与第 1 条相同，走内置轮廓图；省 / 市 / 县本地搜索可用，在线联想不可用。

> ⚠️ 不要在前端写死腾讯地图 key，也不要删掉 `window._TMapSecurityConfig` 那段代理配置——`mapProxyUsable()` 靠它判断该走哪种地图。

---

## 3. 文件清单

| 文件 | 约行数 | 作用 |
|---|---|---|
| `index.html` | 398 | 应用外壳：左侧导航、7 个视图（map / timeline / gallery / stats / province / city / new）、地点快捷菜单、灯箱 |
| `app.js` | 3035 | 全部交互逻辑：存储、云同步（可选）、路由、两种地图、时间线、照片墙、看板、表单、编辑、灯箱、事件 |
| `styles.css` | 2251 | 深空主题设计系统与全部组件样式、响应式、动效 |
| `data.js` | 166 | `window.CITIES`：约 150 个城市 `[城市名, 省份, 纬度, 经度]`（GCJ-02） |
| `counties.js` | 3（超长单行） | `window.COUNTIES`：全国县级区划 `[名称, 省份, 地级市, 纬度, 经度, 级别]`，约 196KB |
| `china-map.js` | 8（超长单行，176KB / gzip 58KB） | `window.CHINA_MAP`：34 个省级区划轮廓 + 南海九段线，兜底地图用 |
| `build-counties.js` | 126 | 一次性脚本：从阿里 DataV 抓取省→市→县中心点，生成 `counties.js` |
| `build-china-map.js` | 129 | 一次性脚本：从阿里 DataV 抓省级边界并抽稀，生成 `china-map.js`（`node build-china-map.js`） |
| `agent.md` | — | 本文件 |

**脚本加载顺序不能改**（`index.html` 末尾）：

```html
<script src="data.js"></script>
<script src="counties.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@tencent-ai/workbuddy-cloud-sdk@dev/lib/index.global.js"></script>
<script src="app.js"></script>
```

`app.js` 启动时立即读取 `window.CITIES`，依赖顺序错误会直接白屏。`china-map.js` **不在 HTML 里静态引入**，而是按需加载：`initMap()` 走兜底分支或腾讯地图初始化抛异常时，由 `ensureChinaMapData()`（单例 Promise，`app.js` ~L668）动态注入 `<script src="china-map.js">`，加载完成后再 `initStaticMap()`；文件缺失时兜底地图显示"内置地图数据没加载出来"。在线地图正常时永远不会拉这个文件（省 58KB gzip）。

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

### 5.3 云端同步（默认关闭，可选）

- **现状**：原云实例 `xingji-travel-42295.app.workbuddy.host` 已下线（REST 接口返回 404「链接已失效」），`CLOUD_CONFIG` 因此默认为 `null`，`cloud` 也是 `null`，所有同步函数直接 return，不会白等请求、不会弹同步失败提示。
- **要启用**（两种方式任选）：
  1. 改 `app.js` 里 `CLOUD_CONFIG` 工厂里的 `fallback` 常量，填 `{ endpoint, oauthRelayBaseUrl, publishableKey }`；
  2. 不动代码，浏览器控制台执行：
     `localStorage.setItem('xingji.cloud.v1', JSON.stringify({ endpoint: 'https://你的实例.app.workbuddy.host', oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth', publishableKey: 'wbpk_xxx' }))`
- 表：`journal_records`，字段 `client_id`（= 记录 id）、`payload`（整条记录 JSON）。
- 写入：`writeStore()` → `trackChanges()` 记 dirty / tombstone → `scheduleSync()` 1.2 秒后 `syncNow()` upsert / delete。
- 读取：启动时 `pullAndMerge()` 拉取最多 2000 行，按 `recordStamp = max(updatedAt, createdAt)` 合并；云端没有的本地记录标脏补推。
- 失败：提示「已暂存在本地，恢复网络后自动同步」，30 秒后重试一次。
- 清空全部记录时，有云配置会连云端一起删（通过 tombstone）；没配置只删本机。
- ⚠️ `publishableKey` 会暴露给前端访问者。仓库是公开的，**不要把别人的或私密的 key 写进来**；别人的数据会不会被读到取决于该云实例的 RLS 策略。

### 5.4 只读工具函数

`getRecords()` 只返回 `status !== 'draft'` 的记录，按日期倒序、同日期按创建时间倒序。所有统计 / 地图 / 列表都走它。

---

## 6. 代码地图（`app.js`，行号会漂移，优先搜分区注释）

| 行号（约） | 分区 | 关键函数 |
|---|---|---|
| 16 | 帧调度 | `nextFrame`（rAF + 40ms 定时器兜底） |
| 50 | 存储 | `readStore` `writeStore` `saveStore` `initStore` `isSubmitted` |
| 92 | 云端同步（可选） | `CLOUD_CONFIG` `trackChanges` `scheduleSync` `syncNow` `pullAndMerge` `rerenderAll` |
| 273 | 置顶 | `readPins` `togglePin` |
| 343 | 统计 | `renderStats` `renderTravelerCard` |
| 373 | 照片墙 | `renderGalleryFilters` `renderGallery` |
| 434 | 数据看板 | `renderDashboard` |
| 486 | 路由 | `parseHash` `navigate` |
| 543 | 地图（腾讯 SDK 路径） | `mapProxyUsable` `initMap` `handleMapPointClick` `refreshMarkers` `markerPointList` `journeyArcs` `arcPoints` `bindMarkerHover` |
| 1001 | **内置轮廓地图** | `initStaticMap` `smapProject` `smapMeasure` `smapApplyView` `smapDrawDynamic` `smapBindGestures` `smapAnimateTo` `smapPulse` |
| 1365 | 地图选点与缩放 | `flyTo` `flyToCity` `provinceCenter` `pulseAt` `zoomBy` `resetChinaView` `bindZoomControls` `bindMapSearch` `bindTwoFingerPan` `blockPagePinch` |
| 1704 | 卡片 | `cardHtml` |
| 1735 | 记录编辑 | `openEditor` `renderEditCard` `saveEditor` |
| 1798 | 时间线 | `renderFilters` `groupByProvince` `coverCard` `renderTimeline` `renderYearTimeline` |
| 1857 | 地点快捷菜单 | `openPlaceMenu` `runMenuAction` `focusOnMap` `showToast` |
| 2220 | 省份详情 | `renderProvince` |
| 2250 | 城市详情 | `renderCity` |
| 2290 | 表单 | `buildCityOptions` `bindFormCityPicker` `bindComboFilter` `compressImage` `handleSubmit` |
| 2548 | 导入导出 | `exportRecords` `importRecords` |
| 2587 | 灯箱 | `openLightbox` `stepLightbox` `bindLightboxTouch` 双指缩放 |
| 2717 | 事件绑定 | `bindEvents` |
| 3009 | 启动 | `initStore` → `buildCityOptions` → `bindEvents` → 初始化日期 → `renderStats` → `navigate` → `pullAndMerge` |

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
7. **悬停提示**不用 SDK 的 `mouseover`（命中区太小），改为鼠标移动时在屏幕空间找 14px 内最近标记点；坐标换算统一走 `projectLatLng()`，两种地图都支持。
8. **双指手势**：`bindTwoFingerPan` 手动实现双指平移（SDK 默认只把双指当捏合）；`blockPagePinch` 在 document 捕获阶段阻止页面整体缩放。
9. **地图搜索**：本地匹配省 / 市 / 县（`counties.js`），再 JSONP 调腾讯「输入提示」在线联想；`code=14003` 表示当日配额用完，会给出明确文案。代理地址含 `__WB_` 时直接拒绝在线请求。
10. **灯箱**：按记录 id 分组翻页，支持左右键、滑动、双指缩放、焦点循环。
11. **日期**：`dateRange()` 兼容没有 `dateEnd` 的旧记录；`tripDays()` 含首尾两天。
12. **地图模式选择**：`mapProxyUsable()` 检查 `_TMapSecurityConfig.serviceHost` 是否还含 `__WB_` 占位符。含 → 直接 `initStaticMap()`，**不要**先 `new TMap.Map()` 再等瓦片失败（会留下一个黑画布）；腾讯 SDK 抛异常时也会 fallback 到 `initStaticMap()`。
13. **内置轮廓图的两层结构**：省界 / 九段线画一次，之后只改 `<g>` 的 `transform`（拖拽缩放不重排 DOM，所以路径上必须加 `vector-effect="non-scaling-stroke"`，否则线宽会跟着放大）；点位、飞线、城市名在 `smapDrawDynamic()` 里每次重算屏幕坐标。
14. **兜底图的取景**必须含南海诸岛：`smapMeasure()` 按经度 62°、纬度 51°（3–54°N）算基准比例，取景中心 `28.5, 104`。改成 18–54°N 会把九段线裁到视口外（地图合规要求国土要素完整）。
15. **rAF 可能不回调**：后台标签页、无头浏览器里 `requestAnimationFrame` 会停，所以统一用 `nextFrame()`（rAF + 40ms 定时器兜底）。写新动画不要直接用 `requestAnimationFrame`，否则在这些环境会"点了没反应"。
16. **兜底图点击判定**：拖拽结束会触发一次 click，用 `SMAP.moved` 拦掉；省份面点的是 `<path data-prov>`，点位点的是 `[data-point]`，两条都要处理。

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

1. **语法**：`node --check app.js 1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js`1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js` node --check data.js 1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js`1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js` node --check counties.js 1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js`1. **语法**：`node --check app.js && node --check data.js && node --check counties.js && node --check china-map.js` node --check china-map.js`
2. **ID 引用完整性**：用脚本提取 `app.js` 里所有 `$('#id')`，确认 `index.html` 都有对应 `id`。
3. **无头浏览器链路测试**（用过，有效）：
   - 起本地静态服务器（`python -m http.server 8899`），写一个临时 `__verify.html`，用同源 `<iframe>` 打开应用。
   - 检查 `#headerStats` 是否为 0；
   - 切到 `#/new`，用 `DataTransfer` 造一个 canvas 图片塞进 `#formPhotos`，触发 `change`；
   - 填 `#formCity`（hidden）与 `#formNote`，`dispatchEvent(new Event('submit'))`；
   - 断言 hash 变为 `#/timeline`、`#filterCount` 为「1 段足迹」、`#timelineGrid` 含新卡片。
   - 用 Chrome `--headless=new --dump-dom --virtual-time-budget=12000` 读取结果；测完删临时文件。
   - ⚠️ 临时 HTML 一定要写 `<meta charset="utf-8">`，否则中文记录会变成「澶х悊」这类乱码，看起来像应用 bug。
4. **调试钩子**：`window.__xingjiMap`（腾讯地图实例）、`window.__xingjiMarkers`、`window.__xingjiMarkerPoints`、`window.__xingjiStaticMap`（兜底图状态对象）。
5. **兜底地图专项**（下载场景回归，本轮已验证）：
   - `file://` 打开：`__xingjiStaticMap.active === true`、`.smap-prov` 34 个、`.smap-dash` 10 个、`#mapModeNote` 可见；
   - `#zoomIn` / `#zoomOut` / `#zoomReset` 改变 `k`；
   - 点省份面或省级点 → 视图飞到该省并有 toast；
   - 地图内搜索「青岛」→ 点结果 → 中心变为 `36.1,120.4`；
   - 拖拽 → `lng` 变化；滚轮 → `k` 变化；
   - 新增记录后 `.smap-city` / `.smap-dot-lit` / `.smap-arc` 数量正确，悬浮出现 tooltip。
6. **回归清单**：
   - 空状态 → 0 / 空列表 / 地图全灰点；
   - 只传照片不写字 → 可提交；
   - 只有文字没照片 → 可提交；
   - 城市未选 / 返程早于出发 → 红字提示且聚焦；
   - 提交后全部足迹出现、统计 +1、地图点亮；
   - 编辑照片 / 文字、删除记录、置顶、双击菜单；
   - 刷新页面记录仍在（有云配置走云，否则走本地缓存）。

---

## 10. 已知限制 / 下一步可做

1. **兜底地图只有轮廓，没有底图细节**：内置轮廓图没有道路、地名、水系，只有省界 + 九段线 + 自己的点位；想在城市级别看清街道，必须用 WorkBuddy 预览（腾讯地图代理）或自己的地图 key。
2. **在线 POI 联想不可用**（下载场景）：`bindMapSearch` 的在线提示依赖代理地址，含 `__WB_` 时直接跳过，只剩省 / 市 / 县的本地匹配。
3. **云同步默认关闭**：原云实例已失效。想跨设备同步必须自己部署云服务并按 5.3 节配置，否则换浏览器 / 换设备看不到历史记录。
4. **图片存 data URL**：记录多、照片大时 localStorage 容易满（约 5MB）。后续可改为对象存储 / IndexedDB，记录里只存 URL。
5. **草稿状态未落地**：`status: 'draft'` 已有过滤逻辑，但没有草稿 UI 和自动保存。
6. **同步无细粒度冲突 UI**：仅按 `updatedAt/createdAt` 取新，冲突时静默覆盖较旧版本。
7. **`counties.js` 196KB 同步加载**：`china-map.js` 已改为按需加载（只在兜底模式下注入，在线地图不拉）；`counties.js` 仍同步加载，可考虑再优化。
8. **无自动化测试**：目前靠上面的无头浏览器脚本手动回归。
9. **无 PWA / 离线壳**：断网时页面资源（Tailwind / 字体 / 云 SDK）加载失败，兜底地图和本地数据仍可用，但样式会降级。

---

## 11. 变更记录

- **2026-12-08（第一轮需求）**：
  - 取消示例数据，初始统计为 0；
  - 修复「收进手账 / 提交」点击无效：允许只传图片、错误提示更明确并聚焦；
  - 新增「上传照片」按钮与已选数量；
  - 提交成功后跳转「全部足迹」并清空筛选，保证新记录可见。
- **之后**：整体改版为深空主题；新增侧边导航、照片墙、数据看板、省份 / 城市详情、记录编辑、地点快捷菜单、地图搜索与飞线、全国县级数据。第一轮的行为均保留。
- **2026-12-08（第二轮：让下载版可直接使用）**：
  - 新增 `china-map.js`（34 省轮廓 + 南海九段线，来源阿里 DataV，含台湾、港澳）+ `build-china-map.js` 生成脚本；
  - `app.js` 新增内置轮廓地图模块 `SMAP`：自实现投影、拖拽、滚轮 / 双指缩放、飞线、脉冲、悬浮、点击，与腾讯地图共用 `handleMapPointClick` / `markerPointList` / `journeyArcs`；
  - `mapProxyUsable()` 检测代理占位符，拿不到就**不进**腾讯地图，直接上兜底图，避免黑画布；
  - 新增 `#mapModeNote` 提示「内置轮廓图 · 未连接在线地图」，地图失败文案改成普通用户能看懂的说法；
  - 云同步改为可选：`CLOUD_CONFIG` 为空即不连，去掉失效 endpoint，页脚文案随之区分「同步到云端 / 保存在本机浏览器」；
  - 新增 `nextFrame()` 帧调度兜底（rAF 不回调时用定时器），动画和悬浮在后台标签页不会卡死。

---

## 12. 下次接手的最短路径

1. 读本文件第 1、5、7 节。
2. 打开 `index.html` 看视图结构，确认脚本顺序（`data.js` → `counties.js` → `china-map.js` → 云 SDK → `app.js`）。
3. 在 `app.js` 搜分区注释定位，不要从头读 3000 行。
4. 改样式先看 `styles.css :root` 的变量，避免硬编码颜色。
5. 想验证下载场景：直接 `file://` 打开 `index.html`，确认走的是内置轮廓图且地图可见；想验证在线地图：起 WorkBuddy 预览。
6. 按第 9 节回归清单走一遍。
7. 不要重新引入示例数据，不要把城市值从 `#formCity` 改到可见输入框，不要在前端写死地图密钥，不要在兜底图里用 18–54°N 的取景（会裁掉南海诸岛）。
