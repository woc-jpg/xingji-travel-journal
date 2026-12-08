/* 行迹 · 交互逻辑（原生 JavaScript）
   数据保存在 WorkBuddy 云数据库（journal_records 表），本地 localStorage 作为缓存与离线暂存；
   断网时可继续记录，恢复后自动同步 */

(function () {
  'use strict';

  const STORE_KEY = 'xingji.records.v1';

  const CITY_MAP = new Map(window.CITIES.map(c => [c[0], { name: c[0], province: c[1], lat: c[2], lng: c[3] }]));
  const $ = sel => document.querySelector(sel);
  const $$ = sel => Array.from(document.querySelectorAll(sel));

  // 统一的一帧调度：优先 rAF；后台标签页、无头浏览器里 rAF 可能不回调，
  // 40ms 后用定时器兜底，动画和悬浮检测不会就此卡死。
  function nextFrame(cb) {
    let done = false;
    const run = () => { if (done) return; done = true; cb(); };
    const id = requestAnimationFrame(run);
    setTimeout(() => {
      if (done) return;
      try { cancelAnimationFrame(id); } catch (e) { /* 忽略 */ }
      run();
    }, 40);
  }

  let memoryStore = null;
  let storageWarning = false;
  let pendingPhotos = [];
  let map = null;
  let markers = null;
  let labels = null;
  let polylines = null;
  let mapReady = false;
  let markerPoints = []; // 悬浮邻近判定用的标记坐标表 [{name, lat, lng}]
  let chinaBounds = null;
  let pulseMarkers = null;
  let pulseTimer = null;
  let flyRaf = 0;
  let activeView = '';
  let lightboxTrigger = null;
  let lightboxPhotos = [];
  let lightboxIndex = 0;
  let imageScale = 1;
  const touchPointers = new Map();
  let touchStart = null;
  let pinchStart = null;
  let editing = null;

  /* ---------- 存储 ---------- */
  // 以内存副本为准，避免 localStorage 写入失败时读到旧数据、看起来像“提交没反应”
  function readStore() {
    if (memoryStore) return memoryStore.slice();
    try {
      const raw = localStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  }

  function writeStore(records) {
    const prev = readStore();
    saveStore(records);
    // 记录变化进同步队列：新增/修改的推上云，删掉的记墓碑等云端清除
    trackChanges(prev, records);
    scheduleSync();
  }

  function saveStore(records) {
    memoryStore = records;
    storageWarning = false;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(records));
    } catch (e) {
      storageWarning = true; // 容量不足：当前页面可用，刷新后可能丢失
    }
  }

  // 首次打开初始化为空；并清掉旧版本遗留的示例记录（seed-*），它们不是用户提交的
  function initStore() {
    const records = readStore();
    const cleaned = records.filter(r => !String((r && r.id) || '').startsWith('seed-'));
    if (cleaned.length !== records.length || records.length === 0) writeStore(cleaned);
  }

  // 只有「已提交」的记录才会进入足迹、地图、统计；旧记录没有 status 字段，按已提交处理
  function isSubmitted(r) {
    return !!r && r.status !== 'draft';
  }

  /* ---------- 云端同步（记忆功能） ----------
     关掉页面再进来，记录从云数据库找回来；本地缓存负责离线可用。
     队列：dirty=待推送的记录 id；tombstones=本地已删、等云端清除的 id。 */
  const CLOUD_TABLE = 'journal_records';
  const DIRTY_KEY = 'xingji.dirty.v1';
  const TOMB_KEY = 'xingji.tombstones.v1';
  /* 云同步是可选的：没有配置就不连，记录只保存在本机浏览器里。
     原项目的那个云实例已经下线（接口返回 404「链接已失效」），
     所以默认留空——否则每次打开都会白等一次请求，再弹一句「已暂存在本地」。
     想要跨设备同步时，把自己的云服务填进来。两种方式任选：
       1) 直接改下面的 endpoint / publishableKey；
       2) 不改代码，在浏览器控制台执行：
          localStorage.setItem('xingji.cloud.v1', JSON.stringify({
            endpoint: 'https://你的实例.app.workbuddy.host',
            oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
            publishableKey: 'wbpk_xxx'
          }))
     注意 publishableKey 会暴露给前端访问者，只能放公开可用的 key。 */
  const CLOUD_CONFIG = (function () {
    const fallback = null; // 想写死就在这里填 { endpoint, oauthRelayBaseUrl, publishableKey }
    let custom = null;
    try { custom = JSON.parse(localStorage.getItem('xingji.cloud.v1') || 'null'); } catch (e) { custom = null; }
    const cfg = (custom && custom.endpoint) ? custom : fallback;
    return cfg && cfg.endpoint ? cfg : null;
  })();

  let cloud = null;
  if (CLOUD_CONFIG) {
    try {
      if (window.WorkBuddyCloud && window.WorkBuddyCloud.createWorkBuddyCloud) {
        cloud = window.WorkBuddyCloud.createWorkBuddyCloud(CLOUD_CONFIG);
      }
    } catch (e) { cloud = null; }
  }

  let syncTimer = 0;
  let syncing = false;
  let lastSyncToast = 0;

  function readJsonKey(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function writeJsonKey(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 暂存失败不影响主流程 */ }
  }
  function readDirty() { return new Set(readJsonKey(DIRTY_KEY, [])); }
  function writeDirty(set) { writeJsonKey(DIRTY_KEY, Array.from(set)); }
  function readTombstones() { return readJsonKey(TOMB_KEY, {}); }
  function writeTombstones(map) { writeJsonKey(TOMB_KEY, map); }

  // 合并冲突的裁决时间：编辑时间优先，其次创建时间
  function recordStamp(r) { return Math.max(r.updatedAt || 0, r.createdAt || 0); }

  function trackChanges(prev, next) {
    if (!cloud) return;
    const prevMap = new Map(prev.map(r => [r.id, r]));
    const nextIds = new Set(next.map(r => r.id));
    const dirty = readDirty();
    const tombs = readTombstones();
    let changed = false;
    next.forEach(r => {
      const old = prevMap.get(r.id);
      if (!old || JSON.stringify(old) !== JSON.stringify(r)) { dirty.add(r.id); changed = true; }
    });
    prev.forEach(r => {
      if (!nextIds.has(r.id)) { tombs[r.id] = Date.now(); changed = true; }
    });
    if (changed) { writeDirty(dirty); writeTombstones(tombs); }
  }

  function scheduleSync(delay) {
    if (!cloud) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, typeof delay === 'number' ? delay : 1200);
  }

  function notifySyncFail(scope) {
    const now = Date.now();
    if (now - lastSyncToast < 30000) return;
    lastSyncToast = now;
    showToast(scope + '：已暂存在本地，恢复网络后自动同步');
    // 稍后自动重试一次
    setTimeout(() => { if (readDirty().size || Object.keys(readTombstones()).length) scheduleSync(0); }, 30000);
  }

  // 推送：把本地改动上云（新增/修改 upsert，删除按墓碑清除）
  async function syncNow() {
    if (!cloud || syncing) return;
    syncing = true;
    try {
      const dirty = readDirty();
      if (dirty.size) {
        const rows = readStore().filter(r => dirty.has(r.id)).map(r => ({ client_id: r.id, payload: r }));
        if (rows.length) {
          const { error } = await cloud.database.from(CLOUD_TABLE).upsert(rows, { onConflict: 'client_id' });
          if (error) throw error;
        }
      }
      const tombs = readTombstones();
      for (const id of Object.keys(tombs)) {
        const { error } = await cloud.database.from(CLOUD_TABLE).delete().eq('client_id', id);
        if (error) throw error;
        delete tombs[id];
      }
      writeTombstones(tombs);
      writeDirty(new Set());
    } catch (e) {
      notifySyncFail('云端同步');
    } finally {
      syncing = false;
    }
  }

  // 拉取：把云端的记录并回本地（找回历史记录 / 其他设备同步的更新），再补推本地缺的
  async function pullAndMerge() {
    if (!cloud) return;
    try {
      const { data, error } = await cloud.database.from(CLOUD_TABLE)
        .select('client_id, payload')
        .order('id', { ascending: true })
        .limit(2000);
      if (error) throw error;
      const rows = Array.isArray(data) ? data : [];
      const tombs = readTombstones();
      const local = readStore();
      const localMap = new Map(local.map(r => [r.id, r]));
      const remoteIds = new Set();
      const dirty = readDirty();
      let merged = local.slice();
      let remoteNew = 0, remoteUpdated = 0;

      rows.forEach(row => {
        const r = row && row.payload;
        if (!r || !r.id) return;
        remoteIds.add(r.id);
        if (tombs[r.id]) return; // 本地已删除，等 syncNow 清掉云端这行
        const cur = localMap.get(r.id);
        if (!cur) { merged.push(r); remoteNew++; }
        else if (recordStamp(r) > recordStamp(cur)) {
          merged = merged.map(x => (x.id === r.id ? r : x));
          remoteUpdated++;
        }
      });

      // 云端没有的本地记录（历史数据首次迁移 / 离线新增）→ 标脏推送；
      // 本地比云端新的（刚编辑过）也要推
      merged.forEach(r => {
        if (!remoteIds.has(r.id)) { dirty.add(r.id); return; }
        const localCopy = localMap.get(r.id);
        if (localCopy && recordStamp(localCopy) > recordStamp(r)) dirty.add(r.id);
      });
      writeDirty(dirty);

      if (remoteNew || remoteUpdated) {
        saveStore(merged);
        showToast(remoteNew
          ? '已从云端找回 ' + remoteNew + ' 条旅行记录'
          : '已同步云端的最新记录');
        rerenderAll();
      }
      scheduleSync(300);
    } catch (e) {
      notifySyncFail('云端连接');
    }
  }

  // 数据变化后刷新所有在用的视图
  function rerenderAll() {
    renderStats();
    renderRecent();
    if (activeView === 'timeline') renderTimeline();
    if (activeView === 'city') renderCity(parseHash().arg);
    if (activeView === 'province') renderProvince(parseHash().arg);
    if (activeView === 'gallery') renderGallery();
    if (activeView === 'stats') renderDashboard();
    if (mapReady) refreshMarkers();
  }

  /* ---------- 置顶（收藏） ---------- */
  const PIN_KEY = 'xingji.pins.v1';
  function readPins() {
    try {
      const raw = localStorage.getItem(PIN_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.map(String) : [];
    } catch (e) { return []; }
  }
  function writePins(list) {
    try { localStorage.setItem(PIN_KEY, JSON.stringify(list)); } catch (e) { /* 存不下就只在本次生效 */ }
  }
  function togglePin(key) {
    const pins = readPins();
    const i = pins.indexOf(key);
    if (i >= 0) { pins.splice(i, 1); writePins(pins); return false; }
    pins.push(key);
    writePins(pins);
    return true;
  }

  function getRecords() {
    return readStore().filter(isSubmitted).sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
  }

  function uniqueCities(records) {
    const set = new Set(records.map(r => r.city));
    return Array.from(set);
  }

  function firstVisit(city) {
    const list = getRecords().filter(r => r.city === city).map(r => r.date).sort();
    return list[0] || '';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function formatDate(s) {
    if (!s) return '';
    const p = s.split('-');
    return p.length === 3 ? `${p[0]}.${p[1]}.${p[2]}` : s;
  }

  // 出发—返程区间；旧记录没有 dateEnd，按当天往返处理
  function dateRange(r) {
    const start = r.date || '';
    const end = r.dateEnd || start;
    return end && end !== start ? `${formatDate(start)} — ${formatDate(end)}` : formatDate(start);
  }

  function tripDays(r) {
    if (!r.date) return 0;
    const start = new Date(r.date + 'T00:00:00');
    const end = new Date((r.dateEnd || r.date) + 'T00:00:00');
    const diff = Math.round((end - start) / 86400000);
    return Number.isFinite(diff) && diff >= 0 ? diff + 1 : 1;
  }

  function provinceOf(city) {
    const c = CITY_MAP.get(city);
    return c ? c.province : '未分类';
  }

  /* ---------- 统计 ---------- */
  function renderStats() {
    const records = getRecords();
    const cities = uniqueCities(records).length;
    const provinces = new Set(uniqueCities(records).map(provinceOf)).size;
    const days = records.reduce((sum, r) => sum + tripDays(r), 0);
    $('#headerStats').innerHTML = `
      <div class="stat"><b>${cities}</b><span>座城市</span></div>
      <div class="stat"><b>${provinces}</b><span>个省份</span></div>
      <div class="stat"><b>${days}</b><span>天在路上</span></div>`;

    $('#seedNotice').innerHTML = storageWarning
      ? '<span class="seed-badge">浏览器存储已满，本次记录仅在当前页面有效</span>'
      : (records.length ? '' : '<a href="#/new" class="mini-link">还没有记录，去写第一段 →</a>');

    // 左侧旅行者名片：跟随记录数实时更新
    renderTravelerCard(records, cities);
  }

  function renderTravelerCard(records, cities) {
    const el = $('#travelerMeta');
    if (!el) return;
    const recs = records || getRecords();
    const n = recs.length;
    const c = typeof cities === 'number' ? cities : uniqueCities(recs).length;
    el.textContent = n
      ? `已点亮 ${c} 座城市 · ${n} 段回忆`
      : '还没出发，写下第一段旅程吧';
  }

  /* ---------- 照片墙 ---------- */
  function renderGalleryFilters() {
    const records = getRecords();
    const cities = uniqueCities(records);
    const provinces = Array.from(new Set(cities.map(provinceOf))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const pSel = $('#galleryProvince');
    const cSel = $('#galleryCity');
    const keepP = pSel.value, keepC = cSel.value;
    pSel.innerHTML = '<option value="">全部省份</option>' + provinces.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    cSel.innerHTML = '<option value="">全部城市</option>' + cities.slice().sort((a, b) => a.localeCompare(b, 'zh-CN')).map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    pSel.value = provinces.includes(keepP) ? keepP : '';
    cSel.value = cities.includes(keepC) ? keepC : '';
  }

  function renderGallery() {
    const province = $('#galleryProvince').value;
    const cityFilter = $('#galleryCity').value;
    const records = getRecords().filter(r =>
      (!province || provinceOf(r.city) === province) &&
      (!cityFilter || r.city === cityFilter)
    );

    // 按城市聚合照片
    const byCity = new Map();
    records.forEach(r => {
      const photos = (r.photos || []).filter(p => typeof p === 'string' && p);
      if (!photos.length) return;
      if (!byCity.has(r.city)) byCity.set(r.city, []);
      photos.forEach(p => byCity.get(r.city).push({ src: p, id: r.id }));
    });

    const entries = Array.from(byCity.entries()).sort((a, b) => b[1].length - a[1].length);
    const totalPhotos = entries.reduce((sum, [, list]) => sum + list.length, 0);
    $('#galleryCount').innerHTML = `<b>${entries.length}</b> 座城市 · <b>${totalPhotos}</b> 张照片`;

    $('#galleryGrid').innerHTML = entries.length
      ? entries.map(([city, list]) => {
          const dates = records.filter(r => r.city === city).map(r => r.date).filter(Boolean).sort();
          const dateText = dates.length ? `${formatDate(dates[0])} 起` : '';
          const cover = list[0].src;
          const thumbs = list.slice(1, 5).map((p, i) => `
            <button type="button" class="gallery-thumb" data-photo="${escapeHtml(p.src)}" data-photo-group="${escapeHtml(p.id)}" data-photo-index="${i + 1}" aria-label="查看${escapeHtml(city)}的照片 ${i + 2}">
              <img src="${p.src}" alt="${escapeHtml(city)}的旅行照片 ${i + 2}" loading="lazy">
            </button>`).join('');
          return `
            <article class="gallery-card" data-gallery-city="${escapeHtml(city)}">
              <button type="button" class="gallery-cover" data-photo="${escapeHtml(cover)}" data-photo-group="${escapeHtml(list[0].id)}" data-photo-index="0" aria-label="查看${escapeHtml(city)}的旅行照片">
                <img src="${cover}" alt="${escapeHtml(city)}的旅行照片" loading="lazy">
                <span class="gallery-badge">${list.length} 张</span>
              </button>
              <div class="gallery-meta">
                <button type="button" class="gallery-city" data-city="${escapeHtml(city)}">${escapeHtml(city)}</button>
                <span class="gallery-province">${escapeHtml(provinceOf(city))}</span>
                <span class="gallery-date">${dateText}</span>
              </div>
              ${thumbs ? `<div class="gallery-thumbs">${thumbs}</div>` : ''}
            </article>`;
        }).join('')
      : '<div class="empty-state">这个筛选下还没有照片。<br>去 <a href="#/new">新增记录</a> 上传几张吧。</div>';
  }

  /* ---------- 数据看板 ---------- */
  function renderDashboard() {
    const records = getRecords();
    const cities = uniqueCities(records);
    const provinces = new Set(cities.map(provinceOf)).size;
    const days = records.reduce((sum, r) => sum + tripDays(r), 0);
    const photos = records.reduce((sum, r) => sum + (r.photos || []).length, 0);
    const years = new Set(records.map(r => (r.date || '').slice(0, 4)).filter(Boolean)).size;

    $('#dashNums').innerHTML = [
      [cities.length, '座城市'],
      [provinces, '个省份'],
      [records.length, '段足迹'],
      [days, '天在路上'],
      [photos, '张照片'],
      [years, '个年头']
    ].map(([n, label]) => `<div class="dash-num"><b>${n}</b><span>${label}</span></div>`).join('');

    // 年度足迹柱状图
    const byYear = new Map();
    records.forEach(r => {
      const y = (r.date || '').slice(0, 4);
      if (y) byYear.set(y, (byYear.get(y) || 0) + 1);
    });
    const yearData = Array.from(byYear.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const maxYear = Math.max(1, ...yearData.map(d => d[1]));
    $('#chartYears').innerHTML = yearData.length
      ? yearData.map(([year, count]) => `
          <div class="bar-col">
            <span class="bar-val">${count}</span>
            <span class="bar-track"><i class="bar-fill" style="height:${Math.max(8, count / maxYear * 100)}%"></i></span>
            <span class="bar-label">${year}</span>
          </div>`).join('')
      : '<div class="dash-empty">还没有数据，<a href="#/new">去写第一段旅程</a>。</div>';

    // 城市排行
    const byCity = new Map();
    records.forEach(r => byCity.set(r.city, (byCity.get(r.city) || 0) + 1));
    const cityData = Array.from(byCity.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN')).slice(0, 8);
    const maxCity = Math.max(1, ...cityData.map(d => d[1]));
    $('#rankCities').innerHTML = cityData.length
      ? cityData.map(([city, count], i) => `
          <div class="rank-row">
            <span class="rank-no">${String(i + 1).padStart(2, '0')}</span>
            <div class="rank-main">
              <div class="rank-name"><b>${escapeHtml(city)}</b><span>${count} 次</span></div>
              <div class="rank-bar"><i class="${i === 0 ? 'gold' : ''}" style="width:${count / maxCity * 100}%"></i></div>
            </div>
          </div>`).join('')
      : '<div class="dash-empty">还没有城市数据。</div>';
  }

  /* ---------- 路由 ---------- */
  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const [path, query] = raw.split('?');
    const parts = path.split('/');
    const params = new URLSearchParams(query || '');
    return { name: parts[0] || 'map', arg: parts[1] ? decodeURIComponent(parts[1]) : '', params };
  }

  function navigate() {
    const route = parseHash();
    const name = ['map', 'timeline', 'gallery', 'stats', 'new', 'city', 'province'].includes(route.name) ? route.name : 'map';
    activeView = name;

    $$('.view').forEach(v => v.classList.add('hidden'));
    $('#view-' + name).classList.remove('hidden');
    $$('.nav a').forEach(a => a.classList.toggle('active', a.dataset.nav === name));

    window.scrollTo({ top: 0, behavior: 'auto' });

    if (name === 'map') {
      renderStats();
      renderRecent();
      initMap();
      // 内置轮廓图在视图隐藏时量不到尺寸，切回来时重新量一次
      if (SMAP.active) smapMeasure();
      if (mapReady) refreshMarkers();
    } else if (name === 'timeline') {
      renderStats();
      renderFilters();
      renderTimeline();
    } else if (name === 'gallery') {
      renderStats();
      renderGalleryFilters();
      renderGallery();
    } else if (name === 'stats') {
      renderStats();
      renderDashboard();
    } else if (name === 'city') {
      const jump = $('#cityJump');
      if (jump) jump.value = CITY_MAP.has(route.arg) ? route.arg : '';
      renderCity(route.arg);
    } else if (name === 'province') {
      renderStats();
      renderProvince(route.arg);
    } else if (name === 'new') {
      renderStats();
      const preset = route.params.get('city');
      if (preset && CITY_MAP.has(preset)) {
        $('#formCity').value = preset;
        // 组合框里下拉只负责存值，城市名要同步显示到左边的输入区
        const inp = $('#formCitySearch');
        if (inp) inp.value = preset;
      }
    }
  }

  /* ---------- 地图 ---------- */
  function markerIcon(kind) {
    const size = kind === 'visited' ? 34 : 12;
    const c = size / 2;
    // 参考图样式：已点亮为青蓝色霓虹雷达点（中心亮青实心 + 深色间隙 + 青色外环 + 外发光）；
    // 未点亮为白色小圆点。
    const inner = kind === 'visited'
      ? `<defs><radialGradient id="g"><stop offset="0%" stop-color="#5fe4ff" stop-opacity=".5"/><stop offset="100%" stop-color="#5fe4ff" stop-opacity="0"/></radialGradient></defs>
         <circle cx="${c}" cy="${c}" r="16" fill="url(#g)"/>
         <circle cx="${c}" cy="${c}" r="10" fill="none" stroke="#36c0dc" stroke-width="1.6" opacity=".9"/>
         <circle cx="${c}" cy="${c}" r="7" fill="#071323"/>
         <circle cx="${c}" cy="${c}" r="5.6" fill="#6fe7ff"/>
         <circle cx="${c - 1.7}" cy="${c - 1.7}" r="1.8" fill="#ffffff" opacity=".85"/>`
      : `<circle cx="${c}" cy="${c}" r="3" fill="#cad6e7" opacity=".85"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${inner}</svg>`;
    return new TMap.MarkerStyle({
      width: size, height: size,
      src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
      anchor: { x: c, y: c }
    });
  }

  // 双指按住时，另一根手指移动也要能拖动地图。
  // 腾讯地图 GL 把双指手势只当作“捏合缩放”，两根手指一起平移时地图不跟手；
  // 这里按两指中心点的位移实时改写地图中心，捏合缩放仍交给 SDK，两种操作可以同时进行。
  function bindTwoFingerPan() {
    const host = $('#mapCanvas');
    if (!host || host.dataset.twoFingerPan === '1') return;
    host.dataset.twoFingerPan = '1';

    const pointers = new Map();
    let lastCenter = null;

    const toLocal = e => {
      const rect = host.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const centerOf = () => {
      const pts = Array.from(pointers.values());
      if (pts.length < 2) return null;
      return { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    };

    const pixel = p => ({
      x: p && typeof p.x === 'number' ? p.x : (p && p.getX ? p.getX() : 0),
      y: p && typeof p.y === 'number' ? p.y : (p && p.getY ? p.getY() : 0)
    });

    // 让地图内容跟着手指移动 (dx, dy) 像素：中心点改取“原来在中心左侧 dx、上方 dy”处的地理点
    const panBy = (dx, dy) => {
      if (!map || (!dx && !dy)) return;
      try {
        const c = pixel(map.projectToContainer(map.getCenter()));
        const from = { x: c.x - dx, y: c.y - dy };
        const target = window.TMap && TMap.Point ? new TMap.Point(from.x, from.y) : from;
        map.setCenter(map.unprojectFromContainer(target));
      } catch (err) { /* 坐标互转不可用时保持 SDK 默认手势 */ }
    };

    host.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'touch') return;
      pointers.set(e.pointerId, toLocal(e));
      lastCenter = centerOf();
    }, true);

    host.addEventListener('pointermove', e => {
      if (e.pointerType !== 'touch' || !pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, toLocal(e));
      const now = centerOf();
      if (!now || !lastCenter) return;
      const dx = now.x - lastCenter.x;
      const dy = now.y - lastCenter.y;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      panBy(dx, dy);
      lastCenter = now;
    }, true);

    const release = e => {
      pointers.delete(e.pointerId);
      lastCenter = centerOf();
    };
    host.addEventListener('pointerup', release, true);
    host.addEventListener('pointercancel', release, true);
  }

  // 在地图框内双指捏合时，浏览器会把「整个页面」一起放大；这里把页面的捏合缩放拦掉，
  // 手势只留给地图自己（地图内部照样可以双指缩放、双指平移）。
  // 监听挂在 document 捕获阶段：捕获先于地图 SDK 的处理，即使 SDK 内部
  // stopPropagation 或浏览器把事件吞掉，这里也能抢先 preventDefault。
  function blockPagePinch() {
    const frame = $('#mapFrame');
    if (!frame || frame.dataset.pinchBlocked === '1') return;
    frame.dataset.pinchBlocked = '1';

    const insideFrame = e => {
      try { return frame.contains(e.target); } catch (err) { return false; }
    };

    // iOS Safari：gesture* 事件专门负责页面捏合缩放，必须 preventDefault 才能彻底取消
    ['gesturestart', 'gesturechange', 'gestureend'].forEach(type => {
      document.addEventListener(type, e => {
        if (insideFrame(e)) e.preventDefault();
      }, { passive: false, capture: true });
    });

    // 其他触屏浏览器：两指及以上时阻止默认行为（页面缩放 / 页面滚动）
    document.addEventListener('touchmove', e => {
      if (e.touches && e.touches.length > 1 && insideFrame(e)) e.preventDefault();
    }, { passive: false, capture: true });

    // 桌面触控板双指捏合（浏览器里等价于 ctrl + 滚轮）同样会缩放整个页面
    document.addEventListener('wheel', e => {
      if (e.ctrlKey && insideFrame(e)) e.preventDefault();
    }, { passive: false, capture: true });
  }

  // 地图代理是否可用：WorkBuddy 预览会把 __WB_ 占位符换成真实地址；
  // 下载到本地后这两个占位符原封不动，请求必然打空，瓦片一片黑。
  function mapProxyUsable() {
    const host = (window._TMapSecurityConfig && window._TMapSecurityConfig.serviceHost) || '';
    return !!host && !/__WB_/.test(host);
  }

  // 内置轮廓数据 china-map.js 按需加载：只有走兜底分支才注入 script（单例 Promise，重复调用不重复注入）
  let chinaMapDataPromise = null;
  function ensureChinaMapData() {
    if (window.CHINA_MAP && window.CHINA_MAP.provinces && window.CHINA_MAP.provinces.length) {
      return Promise.resolve(true);
    }
    if (!chinaMapDataPromise) {
      chinaMapDataPromise = new Promise(resolve => {
        const s = document.createElement('script');
        s.src = 'china-map.js';
        s.async = true;
        s.onload = () => resolve(!!(window.CHINA_MAP && window.CHINA_MAP.provinces && window.CHINA_MAP.provinces.length));
        s.onerror = () => { chinaMapDataPromise = null; resolve(false); };
        document.head.appendChild(s);
      });
    }
    return chinaMapDataPromise;
  }

  function initMap() {
    if (mapReady || map) return;
    // 没有可用的地图代理（常见于直接双击 index.html）→ 直接上内置轮廓图，
    // 不再硬着头皮初始化一个拿不到底图的腾讯地图。
    if (!window.TMap || !mapProxyUsable()) {
      const host = $('#mapCanvas');
      if (host && !host.firstChild) host.innerHTML = '<div class="map-fallback">正在加载内置地图…</div>';
      ensureChinaMapData().then(ok => initStaticMap(ok ? 'no-proxy' : 'data-missing'));
      return;
    }
    try {
      map = new TMap.Map('mapCanvas', {
        center: new TMap.LatLng(35.5, 104),
        zoom: 4,
        pitch: 0,
        rotation: 0,
        // 官方内置深色主题：底图自带深蓝黑，标记点/飞线保持本色不再被滤镜染灰
        mapStyleId: 'DARK'
      });
      window.__xingjiMap = map; // 调试/无头测试用：暴露地图实例
      // 显式开启地图交互：双指捏合缩放、拖拽平移、双击放大、滚轮缩放
      try {
        if (map.setTouchZoomable) map.setTouchZoomable(true);
        if (map.setDraggable) map.setDraggable(true);
        if (map.setDoubleClickZoom) map.setDoubleClickZoom(true);
        if (map.setScrollable) map.setScrollable(true);
      } catch (e) { /* 旧版 SDK 无这些方法时保持默认交互 */ }
      bindTwoFingerPan();
      chinaBounds = new TMap.LatLngBounds(new TMap.LatLng(18, 73), new TMap.LatLng(54, 135));
      try {
        map.fitBounds(chinaBounds, { padding: 34 });
      } catch (e) { /* 保持默认视野 */ }

      // 隐藏地图自带的版权链接，只保留自己的图例
      try {
        const canvasHost = $('#mapCanvas');
        const logo = canvasHost.querySelector('canvas + div:last-child');
        if (logo) logo.style.display = 'none';
      } catch (e) { /* 不影响地图 */ }

      // 比例尺默认在左下角，会与「未曾抵达」图例交叉，挪到右下角
      try {
        const scaleControl = map.getControl(TMap.constants.DEFAULT_CONTROL_ID.SCALE);
        if (scaleControl && scaleControl.setPosition) {
          scaleControl.setPosition(TMap.constants.CONTROL_POSITION.BOTTOM_RIGHT);
        }
      } catch (e) { /* 控件不可用时保持默认 */ }

      markers = new TMap.MultiMarker({
        id: 'footprint-markers',
        map: map,
        styles: { visited: markerIcon('visited'), unvisited: markerIcon('unvisited') },
        geometries: []
      });

      // 已提交的城市直接标出名字，点亮走过的地点
      try {
        labels = new TMap.MultiLabel({
          id: 'visited-labels',
          map: map,
          styles: {
            visited: new TMap.LabelStyle({
              color: '#cef2f9',
              size: 12,
              offset: { x: 0, y: -21 },
              angle: 0,
              alignment: 'center',
              verticalAlignment: 'center',
              strokeColor: '#08101a',
              strokeWidth: 3.5
            })
          },
          geometries: []
        });
      } catch (e) { labels = null; }

      // 发光飞线：从首站连向各到访城市，营造旅行轨迹
      try {
        polylines = new TMap.MultiPolyline({
          id: 'journey-lines',
          map: map,
          styles: {
            glow: new TMap.PolylineStyle({
              color: 'rgba(79, 220, 248, .55)',
              width: 2,
              borderWidth: 0,
              lineCap: 'round',
              showArrow: true,
              arrowOptions: { space: 60 }
            })
          },
          geometries: []
        });
      } catch (e) { polylines = null; }

      // 悬浮提示：不用 SDK 的 mouseover——它只对标记图标自身像素做命中测试，
      // 小圆点命中区只有几个像素，鼠标稍偏就落空。改为鼠标移动时在屏幕空间
      // 里找最近的标记点，进入阈值范围即显示，保证每个点都能悬出提示。
      bindMarkerHover();

      markers.on('click', function (evt) {
        handleMapPointClick(evt && evt.geometry && evt.geometry.id);
      });

      mapReady = true;
      refreshMarkers();
    } catch (e) {
      // 腾讯地图初始化失败（鉴权、几何数据异常等）→ 退回内置轮廓图，至少地图还能用
      try { console.warn('[行迹] 腾讯地图初始化失败，改用内置轮廓图：', e); } catch (_) { /* 忽略 */ }
      map = null;
      const host = $('#mapCanvas');
      if (host && !host.querySelector('.smap')) host.innerHTML = '<div class="map-fallback">正在加载内置地图…</div>';
      ensureChinaMapData().then(ok => initStaticMap(ok ? 'sdk-error' : 'data-missing'));
    }
  }

  // 地图上任意点位（省 / 市）被点击后的统一处理：SDK 与内置轮廓图共用
  function handleMapPointClick(id) {
    if (!id) return;
    // 省级点：飞到该省中心，露出省内已点亮的城市点
    if (id.indexOf('p:') === 0) {
      const pname = id.slice(2);
      const pc = provinceCenter(pname);
      const count = uniqueCities(getRecords()).filter(c => provinceOf(c) === pname).length;
      if (pc) {
        flyTo(pc[0], pc[1], 5.5);
        pulseAt(pc[0], pc[1]);
      }
      showToast(count
        ? `${pname} 已点亮 ${count} 座城市`
        : `还没点亮「${pname}」，去记录第一站吧`);
      return;
    }
    if (uniqueCities(getRecords()).includes(id)) {
      location.hash = '#/city/' + encodeURIComponent(id);
    } else {
      // 还没去过的城市：一键跳到新增记录并预填城市，让地图直接成为录入入口
      location.hash = '#/new?city=' + encodeURIComponent(id);
      showToast(`还没去过「${id}」？写下第一段回忆吧`);
    }
  }

  function refreshMarkers() {
    if (!mapReady) return;
    const visited = new Set(uniqueCities(getRecords()));
    // 点亮省份集合：只要该省有任一已点亮城市即算点亮
    const litProvinces = new Set(uniqueCities(getRecords()).map(provinceOf));

    // 内置轮廓图有自己的绘制逻辑，不走腾讯地图的图层对象
    if (SMAP.active) {
      markerPoints = markerPointList(visited);
      window.__xingjiMarkerPoints = markerPoints; // 调试/无头测试用
      smapDrawDynamic(visited, litProvinces);
      return;
    }
    if (!markers) return;

    // 省级点：34 个省级区划常驻显示（该省有点亮城市则用霓虹样式，否则灰点）。
    // 城市点：只画已点亮（有记录）的城市，未点亮的城市不再铺满地图。
    const geometries = markerPointList(visited).map(p => ({
      id: p.type === 'province' ? 'p:' + p.name : p.name,
      styleId: p.type === 'province' && !litProvinces.has(p.name) ? 'unvisited' : 'visited',
      position: new TMap.LatLng(p.lat, p.lng)
    }));
    markers.setGeometries(geometries);
    window.__xingjiMarkers = markers; // 调试/无头测试用

    // 悬浮邻近判定点表：常驻省级点 + 已点亮城市点
    markerPoints = markerPointList(visited);
    window.__xingjiMarkerPoints = markerPoints; // 调试/无头测试用

    if (labels) {
      try {
        labels.setGeometries(window.CITIES
          .filter(c => visited.has(c[0]))
          .map(c => ({
            id: 'label-' + c[0],
            styleId: 'visited',
            position: new TMap.LatLng(c[2], c[3]),
            content: c[0]
          })));
      } catch (e) { /* 标签层失败不影响标记点 */ }
    }

    // 飞线：以最早到访的城市为中心，向其余城市画弧线
    if (polylines) {
      try {
        const visitedCities = window.CITIES.filter(c => visited.has(c[0]));
        polylines.setGeometries(journeyArcs(visitedCities).map(g => ({
          id: g.id,
          styleId: 'glow',
          path: g.path.map(p => new TMap.LatLng(p.lat, p.lng))
        })));
      } catch (e) { /* 飞线失败不影响点亮 */ }
    }
  }

  // 需要在地图上出现的点：34 个省会点常驻 + 已点亮城市
  function markerPointList(visited) {
    const list = [];
    const provinces = [];
    (window.CITIES || []).forEach(c => {
      if (c[1] && !provinces.includes(c[1])) provinces.push(c[1]);
    });
    provinces.forEach(p => {
      const pc = provinceCenter(p);
      if (pc) list.push({ name: p, lat: pc[0], lng: pc[1], type: 'province' });
    });
    (window.CITIES || []).filter(c => visited.has(c[0])).forEach(c => {
      list.push({ name: c[0], lat: c[2], lng: c[3], type: 'city' });
    });
    return list;
  }

  // 旅行飞线：以最早到访的城市为起点，连向其余已点亮城市
  function journeyArcs(visitedCities) {
    const list = visitedCities || window.CITIES.filter(c => uniqueCities(getRecords()).includes(c[0]));
    if (list.length < 2) return [];
    const ordered = getRecords().slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const homeName = ordered.length ? ordered[0].city : list[0][0];
    const home = list.find(c => c[0] === homeName) || list[0];
    return list.filter(c => c[0] !== home[0]).map(c => ({
      id: 'line-' + c[0],
      path: arcPoints(home[2], home[3], c[2], c[3], 24)
    }));
  }

  // 两点之间的抛物线弧（lat/lng 线性插值 + 垂直抬升）
  function arcPoints(lat1, lng1, lat2, lng2, steps) {
    const pts = [];
    const midLat = (lat1 + lat2) / 2;
    const midLng = (lng1 + lng2) / 2;
    const dist = Math.hypot(lat2 - lat1, (lng2 - lng1) * 0.8);
    const lift = Math.min(10, dist * 0.22);
    const ctrlLat = midLat + lift;
    const ctrlLng = midLng;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const lat = u * u * lat1 + 2 * u * t * ctrlLat + t * t * lat2;
      const lng = u * u * lng1 + 2 * u * t * ctrlLng + t * t * lng2;
      pts.push({ lat: lat, lng: lng });
    }
    return pts;
  }

  function showTooltip(point, x, y) {
    if (x == null || y == null) return;
    const name = point && point.name;
    if (!name) return;
    const tip = $('#mapTooltip');

    // 省级点：显示点亮进度；城市点：带 1~3 张旅行照片和一段文字摘录
    if (point.type === 'province') {
      const count = uniqueCities(getRecords()).filter(c => provinceOf(c) === name).length;
      tip.innerHTML =
        `<strong>${escapeHtml(name)}</strong>` +
        `<span>${count ? `已点亮 ${count} 座城市 · 点击飞入查看` : '尚未点亮 · 点击飞入探索'}</span>`;
      tip.classList.remove('has-photos');
      tip.style.left = x + 'px';
      tip.style.top = y + 'px';
      tip.classList.add('show');
      tip.setAttribute('aria-hidden', 'false');
      return;
    }

    const date = firstVisit(name);
    // 有记录的城市：悬浮卡里带上 1~3 张旅行照片和一段文字摘录
    const records = getRecords().filter(r => r.city === name);
    const photos = [];
    records.forEach(r => (r.photos || []).forEach(p => {
      if (typeof p === 'string' && p && photos.length < 3 && !photos.includes(p)) photos.push(p);
    }));
    const noteRec = records.find(r => (r.note || '').trim());
    const note = noteRec ? noteRec.note.trim().replace(/\s+/g, ' ') : '';
    // 文字只取开头一小段，超出补省略号
    const excerpt = note ? (note.length > 18 ? note.slice(0, 18) + '…' : note) : '';

    tip.innerHTML =
      (photos.length
        ? `<span class="tip-photos">${photos.map(p => `<img src="${p}" alt="${escapeHtml(name)}的照片">`).join('')}</span>`
        : '') +
      `<strong>${escapeHtml(name)}</strong>` +
      (excerpt ? `<span class="tip-note">${escapeHtml(excerpt)}</span>` : '') +
      (date
        ? `<span>${provinceOf(name)} · 首次到访 ${formatDate(date)}</span>`
        : '<span>尚未到访 · 点一点，记一笔</span>');
    tip.classList.toggle('has-photos', photos.length > 0);
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
    tip.classList.add('show');
    tip.setAttribute('aria-hidden', 'false');
  }

  function hideTooltip() {
    $('#mapTooltip').classList.remove('show');
    $('#mapTooltip').setAttribute('aria-hidden', 'true');
  }

  // 鼠标移动时在屏幕空间里找最近的标记点，进入阈值范围即显示悬浮卡
  function bindMarkerHover() {
    const host = $('#mapCanvas');
    if (!host || host.dataset.hoverBound === '1') return;
    host.dataset.hoverBound = '1';
    const HOVER_R = 14; // 命中半径（像素），比圆点本体大很多，悬停更容易
    let raf = 0, lastX = 0, lastY = 0;

    const probe = () => {
      raf = 0;
      if (!markerPoints.length || !mapReady) { hideTooltip(); return; }
      const rect = host.getBoundingClientRect();
      const px = lastX - rect.left, py = lastY - rect.top;
      let best = null, bestD = Infinity;
      for (const p of markerPoints) {
        let s;
        try { s = projectLatLng(p.lat, p.lng); }
        catch (err) { continue; }
        const d = Math.hypot(s.x - px, s.y - py);
        if (d < bestD) { bestD = d; best = { p, s }; }
      }
      if (best && bestD <= HOVER_R) {
        showTooltip(best.p, rect.left + best.s.x, rect.top + best.s.y);
      } else {
        hideTooltip();
      }
    };

    host.addEventListener('mousemove', e => {
      lastX = e.clientX; lastY = e.clientY;
      if (!raf) {
        raf = 1;
        nextFrame(() => { raf = 0; probe(); });
      }
    });
    host.addEventListener('mouseleave', hideTooltip);
  }


  /* ---------- 内置轮廓地图（拿不到地图服务时的兜底底图） ----------
     从 GitHub 下载后双击 index.html：没有 WorkBuddy 预览注入的地图代理，
     腾讯地图拿得到点位却拿不到瓦片，页面上就是一片黑底加几个孤立的小点。
     这里用随包携带的 china-map.js（含台湾、港澳、南海九段线）自己画一张图：
     省界、点位、飞线、拖拽、滚轮缩放、双指捏合、悬浮提示全部在本地完成，
     不依赖任何外部服务。有真地图代理时（WorkBuddy 预览）仍然走腾讯地图，
     这段代码不会被执行。 */
  const SMAP_KX = Math.cos(35 * Math.PI / 180);   // 经度方向的压缩，避免中国区域被横向拉宽
  const SMAP_NS = 'http://www.w3.org/2000/svg';
  const SMAP = {
    active: false, host: null, geo: null, dyn: null, pulse: null,
    w: 0, h: 0, k: 0, baseK: 0, lat: 28.5, lng: 104,
    pointers: new Map(), pinch: null, pinchBase: null, moved: false,
    viewPending: false, flyToken: 0
  };

  function smapProject(lat, lng) {
    return {
      x: SMAP.w / 2 + (lng - SMAP.lng) * SMAP.k * SMAP_KX,
      y: SMAP.h / 2 - (lat - SMAP.lat) * SMAP.k
    };
  }

  function smapUnproject(x, y) {
    return {
      lng: SMAP.lng + (x - SMAP.w / 2) / (SMAP.k * SMAP_KX),
      lat: SMAP.lat - (y - SMAP.h / 2) / SMAP.k
    };
  }

  // 经纬度 → 屏幕坐标。两种地图共用，悬浮提示、脉冲光圈都走这里
  function projectLatLng(lat, lng) {
    if (SMAP.active) return smapProject(lat, lng);
    return map.projectToContainer(new TMap.LatLng(lat, lng));
  }

  function smapClampK(k) {
    return Math.max(SMAP.baseK * 0.95, Math.min(SMAP.baseK * 120, k));
  }

  // 世界坐标取 (经度, -纬度)：这样 SVG 的 scale 可以直接是正数，纬度越大越靠上
  function smapRingD(flat) {
    if (!flat || flat.length < 6) return '';
    let d = 'M' + flat[0] + ' ' + (-flat[1]);
    for (let i = 2; i < flat.length; i += 2) d += 'L' + flat[i] + ' ' + (-flat[i + 1]);
    return d + 'Z';
  }

  function smapLineD(flat) {
    if (!flat || flat.length < 4) return '';
    let d = 'M' + flat[0] + ' ' + (-flat[1]);
    for (let i = 2; i < flat.length; i += 2) d += 'L' + flat[i] + ' ' + (-flat[i + 1]);
    return d;
  }

  function initStaticMap(reason) {
    const host = $('#mapCanvas');
    if (!host || SMAP.active || mapReady) return;
    const geo = window.CHINA_MAP;
    if (!geo || !geo.provinces || !geo.provinces.length) {
      host.innerHTML = '<div class="map-fallback">内置地图数据没加载出来。<br>请确认 china-map.js 与本页面在同一目录下，然后刷新。</div>';
      return;
    }

    SMAP.host = host;
    SMAP.active = true;
    host.innerHTML = '';

    const svg = document.createElementNS(SMAP_NS, 'svg');
    svg.setAttribute('class', 'smap');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '足迹地图（内置轮廓图）');

    const geoLayer = document.createElementNS(SMAP_NS, 'g');
    geolayerSetup(geoLayer, geo);
    const dynLayer = document.createElementNS(SMAP_NS, 'g');
    dynLayer.setAttribute('class', 'smap-dyn');
    const pulseLayer = document.createElementNS(SMAP_NS, 'g');
    pulseLayer.setAttribute('class', 'smap-pulse');

    svg.appendChild(geoLayer);
    svg.appendChild(dynLayer);
    svg.appendChild(pulseLayer);
    SMAP.geo = geoLayer;
    SMAP.dyn = dynLayer;
    SMAP.pulse = pulseLayer;
    host.appendChild(svg);

    smapBindGestures();
    bindMarkerHover();
    smapMeasure();
    mapReady = true;

    // 明说当前是内置轮廓图，别让人以为地图坏了
    const note = $('#mapModeNote');
    if (note) {
      note.hidden = false;
      note.textContent = '内置轮廓图 · 未连接在线地图';
    }
    window.__xingjiStaticMap = SMAP; // 调试用
    if (reason) {
      try { console.warn('[行迹] 已切换到内置轮廓图：', reason); } catch (e) { /* 忽略 */ }
    }
    refreshMarkers();
  }

  // 省界与九段线只画一次，之后靠一层 transform 完成平移缩放
  function geolayerSetup(g, geo) {
    g.setAttribute('class', 'smap-geo');
    geo.provinces.forEach(p => {
      const path = document.createElementNS(SMAP_NS, 'path');
      path.setAttribute('d', p.rings.map(smapRingD).join(''));
      path.setAttribute('class', 'smap-prov');
      path.setAttribute('data-prov', p.name);
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      g.appendChild(path);
    });
    (geo.nineDash || []).forEach(flat => {
      const path = document.createElementNS(SMAP_NS, 'path');
      path.setAttribute('d', smapLineD(flat));
      path.setAttribute('class', 'smap-dash');
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      g.appendChild(path);
    });
  }

  function smapMeasure() {
    if (!SMAP.active || !SMAP.host) return;
    const r = SMAP.host.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return; // 视图切走时尺寸为 0，等回来再算
    SMAP.w = r.width;
    SMAP.h = r.height;
    // 经度 73–135E、纬度 3–54N：包含南海诸岛，正好铺满并留一点边距
    const base = Math.min(SMAP.w / (62 * SMAP_KX), SMAP.h / 51) * 0.92;
    if (!SMAP.baseK) {
      SMAP.baseK = base;
      SMAP.k = base;
    } else if (Math.abs(base - SMAP.baseK) > 0.001) {
      // 窗口尺寸变了：按比例缩放，保持当前看到的位置
      SMAP.k = SMAP.k * (base / SMAP.baseK);
      SMAP.baseK = base;
    }
    SMAP.k = smapClampK(SMAP.k);
    smapApplyView();
  }

  function smapApplyView() {
    if (!SMAP.active || !SMAP.geo) return;
    const sx = SMAP.k * SMAP_KX;
    const sy = SMAP.k;
    const tx = SMAP.w / 2 - sx * SMAP.lng;
    const ty = SMAP.h / 2 + sy * SMAP.lat;
    SMAP.geo.setAttribute('transform',
      'translate(' + tx.toFixed(2) + ' ' + ty.toFixed(2) + ') scale(' + sx.toFixed(4) + ' ' + sy.toFixed(4) + ')');
    smapDrawDynamic();
  }

  function smapRequestView() {
    if (SMAP.viewPending) return;
    SMAP.viewPending = true;
    nextFrame(() => {
      SMAP.viewPending = false;
      smapApplyView();
    });
  }

  // 点位层：飞线、省份点、城市点与名称，每次视图变化重算屏幕坐标
  function smapDrawDynamic(visited, litProvinces) {
    if (!SMAP.active || !SMAP.dyn) return;
    visited = visited || new Set(uniqueCities(getRecords()));
    litProvinces = litProvinces || new Set(uniqueCities(getRecords()).map(provinceOf));
    const parts = [];

    journeyArcs(window.CITIES.filter(c => visited.has(c[0]))).forEach(g => {
      const d = g.path.map((p, i) => {
        const s = smapProject(p.lat, p.lng);
        return (i ? 'L' : 'M') + s.x.toFixed(1) + ' ' + s.y.toFixed(1);
      }).join('');
      parts.push('<path class="smap-arc" d="' + d + '"/>');
    });

    const provinces = [];
    (window.CITIES || []).forEach(c => {
      if (c[1] && !provinces.includes(c[1])) provinces.push(c[1]);
    });
    provinces.forEach(p => {
      const pc = provinceCenter(p);
      if (!pc) return;
      const s = smapProject(pc[0], pc[1]);
      const x = s.x.toFixed(1), y = s.y.toFixed(1);
      if (litProvinces.has(p)) {
        parts.push('<g class="smap-hit" data-point="p:' + escapeHtml(p) + '">' +
          '<circle class="smap-dot-halo" cx="' + x + '" cy="' + y + '" r="9"/>' +
          '<circle class="smap-dot-lit" cx="' + x + '" cy="' + y + '" r="4.2"/>' +
          '</g>');
      } else {
        parts.push('<circle class="smap-dot" data-point="p:' + escapeHtml(p) + '" cx="' + x + '" cy="' + y + '" r="2.4"/>');
      }
    });

    window.CITIES.filter(c => visited.has(c[0])).forEach(c => {
      const s = smapProject(c[2], c[3]);
      const x = s.x.toFixed(1), y = s.y.toFixed(1);
      parts.push('<g class="smap-city" data-point="' + escapeHtml(c[0]) + '">' +
        '<circle class="smap-city-halo" cx="' + x + '" cy="' + y + '" r="10"/>' +
        '<circle class="smap-city-dot" cx="' + x + '" cy="' + y + '" r="4.8"/>' +
        '<text class="smap-city-label" x="' + x + '" y="' + (s.y - 13).toFixed(1) + '">' + escapeHtml(c[0]) + '</text>' +
        '</g>');
    });

    SMAP.dyn.innerHTML = parts.join('');
  }

  // 拖拽 / 滚轮 / 双指捏合 / 点击
  function smapBindGestures() {
    const host = SMAP.host;
    if (!host || host.dataset.smapBound === '1') return;
    host.dataset.smapBound = '1';

    const localOf = e => {
      const r = host.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    // 以某个屏幕点为锚缩放：缩放前后该点下方的地理位置保持不动
    const zoomAt = (px, py, factor) => {
      const anchor = smapUnproject(px, py);
      SMAP.k = smapClampK(SMAP.k * factor);
      const after = smapProject(anchor.lat, anchor.lng);
      SMAP.lng += (px - after.x) / (SMAP.k * SMAP_KX);
      SMAP.lat -= (py - after.y) / SMAP.k;
    };

    const pinchState = () => {
      const pts = Array.from(SMAP.pointers.values());
      if (pts.length < 2) return null;
      return {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
        mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }
      };
    };

    host.addEventListener('pointerdown', e => {
      if (e.button != null && e.button > 0) return;
      try { host.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      SMAP.pointers.set(e.pointerId, localOf(e));
      SMAP.moved = false;
      SMAP.pinchBase = SMAP.pointers.size >= 2 ? pinchState() : null;
    });

    host.addEventListener('pointermove', e => {
      if (!SMAP.pointers.has(e.pointerId)) return;
      const prev = SMAP.pointers.get(e.pointerId);
      const cur = localOf(e);
      SMAP.pointers.set(e.pointerId, cur);

      if (SMAP.pointers.size >= 2) {
        const now = pinchState();
        if (!now) return;
        if (!SMAP.pinchBase) { SMAP.pinchBase = now; return; }
        const base = SMAP.pinchBase;
        const factor = now.dist / base.dist;
        const anchor = smapUnproject(base.mid.x, base.mid.y);
        SMAP.k = smapClampK(SMAP.k * factor);
        const after = smapProject(anchor.lat, anchor.lng);
        SMAP.lng += (now.mid.x - after.x) / (SMAP.k * SMAP_KX);
        SMAP.lat -= (now.mid.y - after.y) / (SMAP.k);
        SMAP.pinchBase = now;
        SMAP.moved = true;
        smapRequestView();
        return;
      }

      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      if (Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y) > 1) SMAP.moved = true;
      if (!dx && !dy) return;
      SMAP.lng -= dx / (SMAP.k * SMAP_KX);
      SMAP.lat += dy / SMAP.k;
      smapRequestView();
    });

    const release = e => {
      SMAP.pointers.delete(e.pointerId);
      if (SMAP.pointers.size < 2) SMAP.pinchBase = null;
    };
    host.addEventListener('pointerup', release);
    host.addEventListener('pointercancel', release);
    host.addEventListener('pointerleave', release);

    host.addEventListener('wheel', e => {
      if (!SMAP.active) return;
      e.preventDefault();
      const p = localOf(e);
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
      zoomAt(p.x, p.y, factor);
      smapRequestView();
    }, { passive: false });

    host.addEventListener('click', e => {
      if (SMAP.moved) return; // 拖拽结束的那一下不算点击
      const t = e.target;
      if (!t || !t.closest) return;
      const point = t.closest('[data-point]');
      if (point) { handleMapPointClick(point.getAttribute('data-point')); return; }
      // 点省份面同样飞入该省（面比小圆点更好点）
      const prov = t.closest('[data-prov]');
      if (prov) handleMapPointClick('p:' + prov.getAttribute('data-prov'));
    });

    window.addEventListener('resize', () => { if (SMAP.active) smapMeasure(); });
  }

  // 省 / 市 / 区域定位：动画飞到目标并把缩放拉到合适级别
  function smapFlyTo(lat, lng, zoom) {
    const curLevel = Math.log(SMAP.k / SMAP.baseK) / Math.log(1.9) + 4;
    const targetLevel = Math.max(curLevel, zoom || 8);
    smapAnimateTo(lat, lng, SMAP.baseK * Math.pow(1.9, targetLevel - 4));
  }

  function smapAnimateTo(lat, lng, targetK) {
    const token = ++SMAP.flyToken;
    const from = { lat: SMAP.lat, lng: SMAP.lng, k: SMAP.k };
    const to = { lat: lat, lng: lng, k: smapClampK(targetK) };
    const t0 = performance.now();
    const dur = 900;
    const step = () => {
      if (token !== SMAP.flyToken) return; // 被新的动画接管了
      const t = Math.min(1, (performance.now() - t0) / dur);
      const e = t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      SMAP.lat = from.lat + (to.lat - from.lat) * e;
      SMAP.lng = from.lng + (to.lng - from.lng) * e;
      // 缩放按对数插值，观感才线性
      SMAP.k = Math.exp(Math.log(from.k) + (Math.log(to.k) - Math.log(from.k)) * e);
      smapApplyView();
      if (t < 1) nextFrame(step);
    };
    nextFrame(step);
  }

  function smapResetView() {
    smapAnimateTo(28.5, 104, SMAP.baseK);
  }

  function smapZoomBy(delta) {
    smapAnimateTo(SMAP.lat, SMAP.lng, SMAP.k * Math.pow(1.9, delta));
  }

  function smapPulse(lat, lng) {
    if (!SMAP.pulse) return;
    const s = smapProject(lat, lng);
    const c = document.createElementNS(SMAP_NS, 'circle');
    c.setAttribute('class', 'smap-pulse-ring');
    c.setAttribute('cx', s.x.toFixed(1));
    c.setAttribute('cy', s.y.toFixed(1));
    c.setAttribute('r', 8);
    SMAP.pulse.appendChild(c);
    setTimeout(() => { if (c.parentNode) c.parentNode.removeChild(c); }, 2400);
  }



  /* ---------- 地图选点与缩放增强 ---------- */

  // 平滑飞到任意坐标（城市中心 / 省份中心 / 在线搜到的县区景点都能用）
  function flyTo(lat, lng, zoom) {
    if (SMAP.active) { smapFlyTo(lat, lng, zoom); return; }
    if (!mapReady || !map || !window.TMap) return;
    try {
      const from = map.getCenter();
      const fromLat = from.getLat(), fromLng = from.getLng();
      const z0 = map.getZoom();
      const z1 = Math.max(z0, zoom || 10);
      const t0 = performance.now(), dur = 950;
      cancelAnimationFrame(flyRaf);
      const step = now => {
        const t = Math.min(1, (now - t0) / dur);
        // easeInOutCubic：起步柔和，结束缓停
        const e = t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        try {
          map.setCenter(new TMap.LatLng(
            fromLat + (lat - fromLat) * e,
            fromLng + (lng - fromLng) * e
          ));
          map.setZoom(z0 + (z1 - z0) * e);
        } catch (err) { /* 单帧失败忽略，下一帧继续 */ }
        if (t < 1) flyRaf = requestAnimationFrame(step);
      };
      flyRaf = requestAnimationFrame(step);
    } catch (e) {
      // 兜底：动画不可用就直接定位
      try { map.setCenter(new TMap.LatLng(lat, lng)); map.setZoom(zoom || 10); } catch (_) { /* 保持现状 */ }
    }
  }

  function flyToCity(name) {
    const c = (window.CITIES || []).find(x => x[0] === name);
    if (!c) return;
    flyTo(c[2], c[3], 10);
    pulseAt(c[2], c[3], 'pulse-' + c[0]);
  }

  // 省份中心：取该省所有城市坐标的平均值（data.js 覆盖全部 34 个省级区划）
  function provinceCenter(name) {
    const cs = (window.CITIES || []).filter(c => c[1] === name);
    if (!cs.length) return null;
    return [
      cs.reduce((s, c) => s + c[2], 0) / cs.length,
      cs.reduce((s, c) => s + c[3], 0) / cs.length
    ];
  }

  // 在任意坐标上叠一个短促的脉冲光圈标记，几秒后自动移除
  function pulseAt(lat, lng, id) {
    if (SMAP.active) { smapPulse(lat, lng); return; }
    try {
      if (!pulseMarkers) {
        pulseMarkers = new TMap.MultiMarker({
          id: 'pulse-ring',
          map: map,
          styles: { pulse: { src: pulseIcon(), anchor: { x: 30, y: 30 } } },
          geometries: []
        });
      }
      pulseMarkers.setGeometries([{
        id: id || ('pulse-' + lat.toFixed(3) + ',' + lng.toFixed(3)),
        styleId: 'pulse',
        position: new TMap.LatLng(lat, lng)
      }]);
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(() => pulseMarkers.setGeometries([]), 2600);
    } catch (e) { /* 光圈只是点缀，失败不影响 */ }
  }

  function pulseIcon() {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">' +
      '<circle cx="30" cy="30" r="10" fill="none" stroke="#5fe4ff" stroke-width="2">' +
      '<animate attributeName="r" values="8;26" dur="1.2s" repeatCount="indefinite"/>' +
      '<animate attributeName="stroke-opacity" values="1;0" dur="1.2s" repeatCount="indefinite"/>' +
      '</circle>' +
      '<circle cx="30" cy="30" r="5" fill="#5fe4ff"/></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function resetChinaView() {
    if (SMAP.active) { smapResetView(); return; }
    if (!map || !window.TMap) return;
    try {
      map.fitBounds(chinaBounds || new TMap.LatLngBounds(new TMap.LatLng(18, 73), new TMap.LatLng(54, 135)), { padding: 34 });
    } catch (e) { /* 控件不可用时保持现状 */ }
  }

  // 缩放一级（+1 放大 / -1 缩小）：两种地图共用
  function zoomBy(delta) {
    if (SMAP.active) { smapZoomBy(delta); return; }
    if (!map) return;
    try {
      map.setZoom(Math.min(Math.max((map.getZoom() || 4) + delta, 3), 16));
    } catch (e) { /* 忽略 */ }
  }

  // 地图右缘的 +/−/复位 按钮：手机上不用捏合也能缩放
  function bindZoomControls() {
    const zoomIn = $('#zoomIn');
    if (!zoomIn || zoomIn.dataset.bound === '1') return;
    zoomIn.dataset.bound = '1';
    zoomIn.addEventListener('click', () => zoomBy(1));
    $('#zoomOut').addEventListener('click', () => zoomBy(-1));
    $('#zoomReset').addEventListener('click', resetChinaView);
  }

  // 地图内搜索：下拉里是全部省份和城市；输入时除本地匹配外，还会通过腾讯地图
  // 「输入提示」服务在线联想，县、村、公路、景点等不在下拉里的地方也能搜到。
  function bindMapSearch() {
    const box = $('#mapSearch');
    const input = $('#mapSearchInput');
    const list = $('#mapSearchList');
    if (!box || !input || !list || input.dataset.bound === '1') return;
    input.dataset.bound = '1';

    const close = () => list.classList.add('hidden');
    let reqId = 0;           // 请求序号，过期响应直接丢弃
    let debounceTimer = null;
    let flushOnline = null;  // 当前待触发的在线搜索（按回车可立即执行）

    const provinces = () => {
      const seen = new Map();
      (window.CITIES || []).forEach(c => {
        if (!seen.has(c[1])) seen.set(c[1], []);
        seen.get(c[1]).push(c);
      });
      return Array.from(seen.keys());
    };

    const cityGroupByProvince = () => {
      const groups = new Map();
      (window.CITIES || []).forEach(c => {
        if (!groups.has(c[1])) groups.set(c[1], []);
        groups.get(c[1]).push(c[0]);
      });
      return groups;
    };

    // 在线联想：直接以 JSONP 调用地图 WebService（与 SDK 同一代理端点，但能读到
    // 原始错误码，例如当日配额用完 code=14003，给出明确提示而不是笼统的失败）
    const jsonpSuggest = kw => new Promise((resolve, reject) => {
      const host = (window._TMapSecurityConfig && window._TMapSecurityConfig.serviceHost) || '';
      if (!host || /__WB_/.test(host)) { reject(new Error('无服务地址')); return; }
      const cb = '__sug_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const script = document.createElement('script');
      let done = false;
      const cleanup = () => {
        try { delete window[cb]; } catch (e) { window[cb] = undefined; }
        script.remove();
      };
      window[cb] = data => { done = true; cleanup(); resolve(data); };
      script.onerror = () => { if (!done) { done = true; cleanup(); reject(new Error('网络请求失败')); } };
      script.src = host.replace(/\/+$/, '') +
        '/service/place/v1/suggestion?region_fix=0&policy=0&region=%E5%85%A8%E5%9B%BD&page_size=10' +
        '&output=jsonp&pf=jsapi&ref=jsapi&keyword=' + encodeURIComponent(kw) + '&cb=' + cb;
      document.head.appendChild(script);
      setTimeout(() => { if (!done) { done = true; cleanup(); reject(new Error('请求超时')); } }, 6000);
    });

    const suggestCache = new Map();

    // 返回 {list, err}：err 为 null 正常；'quota' 今日额度用完；'error' 其他故障
    const onlineSuggest = async kw => {
      if (suggestCache.has(kw)) return suggestCache.get(kw);
      const res = { list: [], err: null };
      try {
        const data = await jsonpSuggest(kw);
        if (data && data.status === 0) {
          res.list = (data.data || []).map(it => ({
            title: it.title || '',
            address: [it.province, it.city, it.district].filter(Boolean).join(' · '),
            lat: it.location && it.location.lat,
            lng: it.location && it.location.lng
          })).filter(it => it.title && it.lat != null && it.lng != null);
        } else if (data && data.code === 14003) {
          res.err = 'quota';
        } else {
          res.err = 'error';
        }
      } catch (e) {
        res.err = 'error';
      }
      suggestCache.set(kw, res);
      return res;
    };

    const btn = (type, name, extra, label, sub) =>
      `<button type="button" class="map-search-item" data-type="${type}" data-name="${escapeHtml(name)}"${extra}>` +
      `<strong>${escapeHtml(label)}</strong><span>${escapeHtml(sub || '')}</span></button>`;

    // 空输入 / 刚聚焦：完整列出「省份」和「城市」两组
    const renderFull = () => {
      const provHtml = provinces().map(p =>
        btn('province', p, '', p, '省份')
      ).join('');
      const cityHtml = Array.from(cityGroupByProvince().entries()).map(([prov, cities]) =>
        cities.map(city => btn('city', city, '', city, prov)).join('')
      ).join('');
      list.innerHTML =
        '<p class="map-search-group">省份</p>' + provHtml +
        '<p class="map-search-group">城市</p>' + cityHtml;
      list.classList.remove('hidden');
    };

    // 关键字模式：先渲染本地省/市/县匹配，再异步补充在线地点（景点、公路、村镇…）
    const renderKeyword = kw => {
      const id = ++reqId;
      clearTimeout(debounceTimer);
      flushOnline = null;
      const provHits = provinces().filter(p => p.includes(kw));
      const cityHits = (window.CITIES || []).filter(c => c[0].includes(kw) || c[1].includes(kw)).slice(0, 8);
      const countyHits = (window.COUNTIES || []).filter(c => c[0].includes(kw)).slice(0, 10);
      const local =
        provHits.map(p => btn('province', p, '', p, '省份')).join('') +
        cityHits.map(c => btn('city', c[0], '', c[0], c[1])).join('') +
        countyHits.map(c =>
          btn('county', c[0],
            ` data-lat="${c[3]}" data-lng="${c[4]}"`,
            c[0], c[1] + (c[2] ? ' · ' + c[2] : ''))
        ).join('');
      list.innerHTML =
        (local ? '<p class="map-search-group">省 · 市 · 县</p>' + local : '') +
        '<p class="map-search-group">在线地点（景点、公路、村镇…）</p>' +
        '<p class="map-search-loading">正在搜索…</p>';
      list.classList.remove('hidden');

      const launch = async () => {
        const res = await onlineSuggest(kw);
        if (id !== reqId) return; // 输入已经变了，丢弃过期响应
        flushOnline = null;
        const matchedCity = new Set(cityHits.map(c => c[0]));
        const poiHtml = res.list
          .filter(p => !matchedCity.has(p.title))
          .slice(0, 8)
          .map(p => btn('poi', p.title,
            ` data-lat="${p.lat}" data-lng="${p.lng}"`,
            p.title, p.address || '地点'))
          .join('');
        // 原地替换掉 loading 那一行
        const loading = list.querySelector('.map-search-loading');
        if (loading) {
          if (poiHtml) loading.outerHTML = poiHtml;
          else if (res.err === 'quota') loading.textContent = '今日在线搜索额度已用完，明天自动恢复（省、市、县仍可搜索）';
          else if (res.err === 'error') loading.textContent = '在线搜索暂不可用，稍后再试（省、市、县仍可搜索）';
          else loading.textContent = '没有找到相关地点';
        }
      };
      flushOnline = launch;
      debounceTimer = setTimeout(launch, 300);
    };

    // 统一处理选中：省飞省中心、市飞城市、县区和在线地点飞具体坐标
    const pick = item => {
      const type = item.dataset.type;
      if (type === 'poi' || type === 'county') {
        const lat = parseFloat(item.dataset.lat), lng = parseFloat(item.dataset.lng);
        if (!isNaN(lat) && !isNaN(lng)) {
          flyTo(lat, lng, type === 'county' ? 11 : 13);
          pulseAt(lat, lng, 'pulse-' + type);
        }
      } else if (type === 'province') {
        const pc = provinceCenter(item.dataset.name);
        if (pc) {
          flyTo(pc[0], pc[1], 7);
          pulseAt(pc[0], pc[1], 'pulse-prov');
        }
      } else {
        flyToCity(item.dataset.name);
      }
    };

    const chooseFirst = () => {
      const first = list.querySelector('.map-search-item');
      if (!first) return;
      input.value = first.dataset.name;
      close();
      input.blur();
      pick(first);
    };

    input.addEventListener('input', () => {
      const kw = input.value.trim();
      if (!kw) { flushOnline = null; renderFull(); }
      else renderKeyword(kw);
    });
    input.addEventListener('focus', () => {
      if (!input.value.trim()) renderFull();
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = list.querySelector('.map-search-item');
        if (first) {
          chooseFirst();
        } else if (flushOnline) {
          // 结果还没回来时按回车：立即执行在线搜索，不再等防抖
          clearTimeout(debounceTimer);
          const f = flushOnline;
          flushOnline = null;
          f();
        }
      } else if (e.key === 'Escape') {
        close();
        input.blur();
      }
    });
    list.addEventListener('click', e => {
      const item = e.target.closest('.map-search-item');
      if (!item) return;
      input.value = item.dataset.name;
      close();
      input.blur();
      pick(item);
    });
    document.addEventListener('click', e => {
      if (!box.contains(e.target)) close();
    });
  }

  function renderRecent() {
    const records = getRecords().slice(0, 6);
    $('#recentList').innerHTML = records.length
      ? records.map(r => {
          const thumb = (r.photos || []).find(p => typeof p === 'string' && p);
          return `
          <a class="recent-item" href="#/city/${encodeURIComponent(r.city)}">
            ${thumb ? `<span class="r-thumb"><img src="${thumb}" alt="${escapeHtml(r.city)}的旅行照片" loading="lazy"></span>` : '<span class="r-thumb r-thumb-empty">行</span>'}
            <span class="r-body">
              <span class="r-line"><span class="r-city">${escapeHtml(r.city)}</span><span class="r-date">${dateRange(r)}</span></span>
              <span class="r-note">${escapeHtml(r.note) || '一段还没有文字的旅程'}</span>
            </span>
          </a>`;
        }).join('')
      : '<p class="recent-empty">还没有记录。从地图上选一座城，写下第一段文字吧。</p>';
  }

  /* ---------- 卡片 ---------- */
  function cardHtml(r, showAllPhotos) {
    const photos = r.photos || [];
    const photoHtml = (src, i) => `<button type="button" class="photo-btn" data-photo="${escapeHtml(src)}" data-photo-group="${escapeHtml(r.id)}" data-photo-index="${i}" aria-label="放大查看${escapeHtml(r.city)}的第 ${i + 1} 张照片"><img class="polaroid-img" src="${src}" alt="${escapeHtml(r.city)}的旅行照片 ${i + 1}"></button>`;
    // 每条记录的所有照片都展示，从左到右成行排列，点击任意一张都可以翻看整组
    const shown = showAllPhotos || photos.length === 1 ? photos : (photos.length ? [photos[0]] : []);
    const gallery = shown.length
      ? `<div class="polaroid-gallery${shown.length > 1 ? ' multi' : ''}">${shown.map(photoHtml).join('')}</div>`
      : '';
    const tags = (r.tags || []).map(t => `<span class="tag">${escapeHtml(t)}</span>`).join('');
    return `
      <article class="polaroid" data-id="${escapeHtml(r.id)}">
        ${gallery}
        <div class="polaroid-body">
          <div class="polaroid-top">
            <span class="polaroid-city">${escapeHtml(r.city)}</span>
            <span class="polaroid-date">${dateRange(r)}</span>
          </div>
          <p class="polaroid-note">${escapeHtml(r.note)}</p>
          ${tags ? `<div class="tag-row">${tags}</div>` : ''}
          <div class="polaroid-foot">
            <a class="card-action card-action--primary" href="#/city/${encodeURIComponent(r.city)}">看这座城</a>
            <span class="foot-actions">
              <button type="button" class="card-action" data-edit="${escapeHtml(r.id)}">编辑照片/文字</button>
              <button type="button" class="card-action card-action--danger" data-delete="${escapeHtml(r.id)}">删除</button>
            </span>
          </div>
        </div>
      </article>`;
  }

  /* ---------- 记录编辑 ---------- */
  function findCard(id) {
    return Array.from(document.querySelectorAll('.polaroid')).find(el => el.dataset.id === id) || null;
  }

  function refreshAfterEdit() {
    if (activeView === 'city') renderCity(parseHash().arg);
    else if (activeView === 'province') renderProvince(parseHash().arg);
    else if (activeView === 'gallery') renderGallery();
    else renderTimeline();
    renderStats();
    renderRecent();
    if (mapReady) refreshMarkers();
  }

  function renderEditCard(r) {
    const card = findCard(editing.id);
    if (!card) return;
    card.classList.add('is-editing');
    card.innerHTML = `
      <div class="record-editor">
        <p class="editor-title">编辑这段足迹 · ${escapeHtml(r.city)} ${dateRange(r)}</p>
        <div class="editor-photos">
          ${editing.photos.map((src, i) => `
            <span class="photo-thumb"><img src="${src}" alt="照片 ${i + 1}"><button type="button" data-editor-remove="${i}" aria-label="删除第 ${i + 1} 张照片">×</button></span>`).join('')}
          <label class="editor-add" title="添加照片">＋<input type="file" id="editorPhotos" accept="image/*" multiple hidden></label>
        </div>
        <label class="field editor-note">
          <span class="field-label">你写下的话</span>
          <textarea id="editorNote" rows="4" placeholder="这一趟，记住了什么">${escapeHtml(editing.note)}</textarea>
        </label>
        <div class="editor-actions">
          <button type="button" class="primary-btn small" data-editor-save>保存修改</button>
          <button type="button" class="mini-link" data-editor-clear-note>删除文字</button>
          <button type="button" class="mini-link" data-editor-cancel>取消</button>
        </div>
      </div>`;
  }

  function openEditor(id) {
    const r = readStore().find(x => x.id === id);
    if (!r) return;
    editing = { id, photos: (r.photos || []).slice(), note: r.note || '' };
    renderEditCard(r);
  }

  function saveEditor() {
    if (!editing) return;
    const noteEl = $('#editorNote');
    const note = noteEl ? noteEl.value.trim() : editing.note;
    const records = readStore().map(r => r.id === editing.id
      ? { ...r, photos: editing.photos.slice(), note, updatedAt: Date.now() }
      : r);
    writeStore(records);
    editing = null;
    refreshAfterEdit();
  }

  function cancelEditor() {
    editing = null;
    refreshAfterEdit();
  }

  /* ---------- 时间线 ---------- */
  function renderFilters() {
    const records = getRecords();
    const provinces = Array.from(new Set(uniqueCities(records).map(provinceOf))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const years = Array.from(new Set(records.map(r => (r.date || '').slice(0, 4)))).filter(Boolean).sort().reverse();

    const pSel = $('#filterProvince');
    const ySel = $('#filterYear');
    const keepP = pSel.value, keepY = ySel.value;
    pSel.innerHTML = '<option value="">全部省份</option>' + provinces.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    ySel.innerHTML = '<option value="">全部年份</option>' + years.map(y => `<option value="${y}">${y} 年</option>`).join('');
    pSel.value = provinces.includes(keepP) ? keepP : '';
    ySel.value = years.includes(keepY) ? keepY : '';
  }

  function groupByProvince(records) {
    const groups = new Map();
    records.forEach(r => {
      const p = provinceOf(r.city);
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(r);
    });
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
  }

  function pickCover(records) {
    const withPhotos = records.filter(r => (r.photos || []).length);
    if (!withPhotos.length) return '';
    const r = withPhotos[Math.floor(Math.random() * withPhotos.length)];
    return r.photos[Math.floor(Math.random() * r.photos.length)];
  }

  function excerpt(text, max) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function coverCard(opts) {
    const cover = opts.cover
      ? `<span class="place-cover" data-title="${escapeHtml(opts.name)}"><img src="${opts.cover}" alt="${escapeHtml(opts.name)}的旅行照片" loading="lazy"></span>`
      : `<span class="place-cover place-cover-empty" data-title="${escapeHtml(opts.name)}">这一段还没有照片</span>`;
    const target = opts.province
      ? `data-province="${escapeHtml(opts.province)}"`
      : `data-city="${escapeHtml(opts.name)}"`;
    return `
      <button type="button" class="place-card${opts.big ? ' place-card-big' : ''}${opts.pinned ? ' is-pinned' : ''}" ${target} aria-label="查看${escapeHtml(opts.name)}的足迹">
        ${cover}
        ${opts.pinned ? '<span class="place-pin">置顶</span>' : ''}
        <span class="place-intro">
          <span class="place-name">${escapeHtml(opts.name)}</span>
          <span class="place-meta">${escapeHtml(opts.meta)}</span>
          <span class="place-desc">${escapeHtml(opts.desc)}</span>
          <span class="place-more">进入足迹 · 双击更多操作 <i aria-hidden="true">→</i></span>
        </span>
      </button>`;
  }

  let timelineMode = 'province';

  /* ---------- 地点卡片快捷菜单（双击打开） ---------- */
  let menuTarget = null;   // { type: 'city' | 'province', name }
  let menuTrigger = null;
  let clickTimer = null;

  function openPlaceMenu(type, name, anchorEl) {
    const menu = $('#placeMenu');
    if (!menu) return;
    menuTarget = { type, name };
    menuTrigger = anchorEl || document.activeElement;
    const isProvince = type === 'province';
    $('#placeMenuTitle').innerHTML = isProvince
      ? `省份 · <b>${escapeHtml(name)}</b>`
      : `城市 · <b>${escapeHtml(name)}</b>`;
    // 省份没有「在照片墙查看 / 在这里新增一段」的单城入口，隐藏避免误用
    const photosBtn = menu.querySelector('[data-menu-act="photos"]');
    if (photosBtn) photosBtn.hidden = isProvince;
    const newBtn = menu.querySelector('[data-menu-act="new"]');
    if (newBtn) newBtn.hidden = isProvince;
    // 置顶按钮文案随状态变化
    const pinBtn = menu.querySelector('[data-menu-act="pin"]');
    if (pinBtn) {
      pinBtn.textContent = readPins().includes(type + ':' + name) ? '取消置顶' : '置顶这个地点';
    }
    resetDeleteConfirm();

    menu.classList.remove('hidden');
    // 定位在卡片旁，贴边时自动翻到另一侧
    const rect = anchorEl.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const gap = 10;
    let x = rect.right + gap;
    if (x + mw > window.innerWidth - 12) x = rect.left - mw - gap;
    if (x < 12) x = Math.max(12, Math.min(rect.left, window.innerWidth - mw - 12));
    let y = rect.top;
    if (y + mh > window.innerHeight - 12) y = Math.max(12, window.innerHeight - mh - 12);
    menu.style.left = Math.round(x) + 'px';
    menu.style.top = Math.round(y) + 'px';

    const first = menu.querySelector('.place-menu-item:not([hidden])');
    if (first) first.focus();
  }

  function closePlaceMenu(restoreFocus) {
    const menu = $('#placeMenu');
    if (!menu || menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    resetDeleteConfirm();
    if (restoreFocus && menuTrigger && document.contains(menuTrigger)) menuTrigger.focus();
    menuTarget = null;
    menuTrigger = null;
  }

  // 删除改成「点两次」确认：第一次只把按钮变成红色确认态，第二次才真正删除
  let deleteArmedKey = '';
  let deleteTimer = null;
  function deleteBtnEl() {
    const menu = $('#placeMenu');
    return menu ? menu.querySelector('[data-menu-act="delete"]') : null;
  }
  function resetDeleteConfirm() {
    if (deleteTimer) { clearTimeout(deleteTimer); deleteTimer = null; }
    deleteArmedKey = '';
    const btn = deleteBtnEl();
    if (btn) {
      btn.classList.remove('confirming');
      btn.textContent = '删除这个地点的足迹';
    }
  }

  function recordsOfPlace(type, name) {
    return readStore().filter(r =>
      type === 'province' ? provinceOf(r.city) === name : r.city === name);
  }

  function focusOnMap(type, name) {
    location.hash = '#/map';
    setTimeout(() => {
      if (!mapReady) return;
      const pts = type === 'province'
        ? window.CITIES.filter(c => c[1] === name)
        : window.CITIES.filter(c => c[0] === name);
      if (!pts.length) return;

      const lats = pts.map(p => p[2]), lngs = pts.map(p => p[3]);
      const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const lng = (Math.min(...lngs) + Math.max(...lngs)) / 2;

      // 内置轮廓图：自己算缩放级别，让目标范围大约占视口的 60%
      if (SMAP.active) {
        const spanLat = Math.max(1.2, Math.max(...lats) - Math.min(...lats));
        const spanLng = Math.max(1.2, Math.max(...lngs) - Math.min(...lngs));
        const k = Math.min(SMAP.w * 0.6 / (spanLng * SMAP_KX), SMAP.h * 0.6 / spanLat);
        smapAnimateTo(lat, lng, Math.min(k, SMAP.baseK * 60));
        smapPulse(lat, lng);
        return;
      }

      if (!map) return;
      try {
        if (pts.length === 1) {
          map.setCenter(new TMap.LatLng(pts[0][2], pts[0][3]));
          map.setZoom(9);
        } else {
          const bounds = new TMap.LatLngBounds(
            new TMap.LatLng(Math.min(...lats), Math.min(...lngs)),
            new TMap.LatLng(Math.max(...lats), Math.max(...lngs)));
          map.fitBounds(bounds, { padding: 60 });
        }
      } catch (e) { /* 定位失败不影响页面 */ }
    }, 120);
  }

  function shareTextOf(type, name) {
    const list = recordsOfPlace(type, name);
    if (!list.length) return '';
    const dates = list.map(r => r.date).filter(Boolean).sort();
    const ends = list.map(r => r.dateEnd || r.date).filter(Boolean).sort();
    const note = (list.find(r => (r.note || '').trim()) || {}).note || '';
    const range = dates.length
      ? (dates[0] === ends[ends.length - 1] ? formatDate(dates[0])
        : `${formatDate(dates[0])} — ${formatDate(ends[ends.length - 1])}`)
      : '';
    const photos = list.reduce((n, r) => n + ((r.photos || []).length), 0);
    const lines = [
      `我在「${name}」留下了 ${list.length} 段足迹`,
      range ? `时间：${range}` : '',
      photos ? `照片：${photos} 张` : '',
      note ? `随笔：${excerpt(note, 60)}` : ''
    ].filter(Boolean);
    return lines.join('\n');
  }

  function exportPlace(type, name) {
    const list = recordsOfPlace(type, name);
    if (!list.length) { showToast('这里还没有足迹。'); return; }
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `行迹-${name}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已导出「${name}」的 ${list.length} 段足迹`);
  }

  function runMenuAction(act) {
    if (!menuTarget) return;
    const { type, name } = menuTarget;
    const key = type + ':' + name;

    // 删除需要点两次确认，第一次只进入确认态，菜单保持打开
    if (act === 'delete') {
      const list = recordsOfPlace(type, name);
      if (!list.length) { showToast('这里还没有足迹。'); closePlaceMenu(false); return; }
      const btn = deleteBtnEl();
      if (deleteArmedKey !== key) {
        deleteArmedKey = key;
        if (btn) {
          btn.classList.add('confirming');
          btn.textContent = `再点一次确认删除（${list.length} 段）`;
        }
        if (deleteTimer) clearTimeout(deleteTimer);
        deleteTimer = setTimeout(resetDeleteConfirm, 4000);
        return;
      }
      resetDeleteConfirm();
      closePlaceMenu(false);
      writeStore(readStore().filter(r =>
        !(type === 'province' ? provinceOf(r.city) === name : r.city === name)));
      // 删完顺手清掉这个地点的置顶
      const pins = readPins().filter(p => p !== key);
      writePins(pins);
      if (mapReady) refreshMarkers();
      renderTimeline();
      if (typeof renderFilters === 'function') renderFilters();
      renderStats();
      renderRecent();
      showToast(`已删除「${name}」的 ${list.length} 段足迹。`);
      return;
    }

    closePlaceMenu(false);
    if (act === 'open') {
      location.hash = type === 'province'
        ? '#/province/' + encodeURIComponent(name)
        : '#/city/' + encodeURIComponent(name);
    } else if (act === 'photos') {
      // 照片墙按城市筛选，需等路由切过去再设置下拉
      location.hash = '#/gallery';
      setTimeout(() => {
        const prov = $('#galleryProvince');
        const city = $('#galleryCity');
        if (prov) prov.value = provinceOf(name);
        if (city) city.value = name;
        renderGallery();
      }, 0);
    } else if (act === 'new') {
      location.hash = '#/new?city=' + encodeURIComponent(name);
    } else if (act === 'locate') {
      focusOnMap(type, name);
    } else if (act === 'pin') {
      const on = togglePin(key);
      renderTimeline();
      showToast(on ? `已置顶「${name}」` : `已取消置顶「${name}」`);
    } else if (act === 'share') {
      const text = shareTextOf(type, name);
      if (!text) { showToast('这里还没有足迹。'); return; }
      const done = () => showToast('已复制分享文案，可以直接粘贴发送');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
      } else {
        fallbackCopy(text, done);
      }
    } else if (act === 'export') {
      exportPlace(type, name);
    } else if (act === 'copy') {
      const text = name;
      const done = () => showToast('已复制「' + text + '」');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
      } else {
        fallbackCopy(text, done);
      }
    }
  }

  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (e) { showToast('复制失败，请手动选择。'); }
  }

  let toastTimer = null;
  function showToast(text) {
    let el = $('#toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function renderTimeline() {
    const province = $('#filterProvince').value;
    const year = $('#filterYear').value;
    const records = getRecords().filter(r =>
      (!province || provinceOf(r.city) === province) &&
      (!year || (r.date || '').startsWith(year))
    );

    $$('.toggle-btn[data-tl-mode]').forEach(btn => {
      const on = btn.dataset.tlMode === timelineMode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    $('#timelineGrid').classList.toggle('hidden', timelineMode !== 'province');
    $('#yearTimeline').classList.toggle('hidden', timelineMode !== 'year');

    if (timelineMode === 'year') { renderYearTimeline(records); return; }

    const groups = groupByProvince(records);

    $('#filterCount').textContent = `${records.length} 段足迹 · ${groups.length} 个省份`;
    const pinned = readPins();
    // 置顶的省份排最前
    const ordered = groups.slice().sort((a, b) => {
      const pa = pinned.includes('province:' + a[0]) ? 0 : 1;
      const pb = pinned.includes('province:' + b[0]) ? 0 : 1;
      return pa - pb;
    });
    $('#timelineGrid').innerHTML = ordered.length
      ? ordered.map(([name, list]) => {
          const cities = uniqueCities(list);
          const starts = list.map(r => r.date).filter(Boolean).sort();
          const ends = list.map(r => r.dateEnd || r.date).filter(Boolean).sort();
          const withNote = list.find(r => (r.note || '').trim()) || list[0];
          // 只有一座城市、或省份名与城市名相同（如北京/上海）时，不再重复出省份卡
          const showProvinceCard = cities.length > 1 && !cities.includes(name);
          const provinceCard = showProvinceCard ? coverCard({
            name, province: name, cover: pickCover(list),
            meta: `${list.length} 段足迹 · ${cities.length} 座城市 · ${formatDate(starts[0])} — ${formatDate(ends[ends.length - 1])}`,
            desc: excerpt(withNote && withNote.note ? `${withNote.city}：${withNote.note}` : '这一趟，还没有写下文字。', 72),
            pinned: pinned.includes('province:' + name)
          }) : '';
          const cityCards = cities
            .slice()
            .sort((a, b) => (pinned.includes('city:' + a) ? 0 : 1) - (pinned.includes('city:' + b) ? 0 : 1))
            .map(city => {
              const cr = list.filter(r => r.city === city);
              const cs = cr.map(r => r.date).filter(Boolean).sort();
              const ce = cr.map(r => r.dateEnd || r.date).filter(Boolean).sort();
              const cn = cr.find(r => (r.note || '').trim()) || cr[0];
              return coverCard({
                name: city, cover: pickCover(cr),
                meta: `到访 ${cr.length} 次 · ${formatDate(cs[0])} — ${formatDate(ce[ce.length - 1])} · ${provinceOf(city)}`,
                desc: excerpt(cn && cn.note ? cn.note : '这一趟，还没有写下文字。', 64),
                pinned: pinned.includes('city:' + city)
              });
            }).join('');
          return `
            <section class="province-group">
              <p class="province-label">${escapeHtml(name)} <span>${cities.length} 座城市</span></p>
              <div class="place-grid">${provinceCard}${cityCards}</div>
            </section>`;
        }).join('')
      : '<div class="empty-state">这个筛选下还没有足迹。<br>换一个条件，或者 <a href="#/new">去记下一段新的旅程</a>。</div>';
  }

  // 按年份的时间轴：年份大标题 + 竖线上的记录节点（照片缩略图 + 城市 + 文字）
  function renderYearTimeline(records) {
    const host = $('#yearTimeline');
    const byYear = new Map();
    records.forEach(r => {
      const y = (r.date || '').slice(0, 4) || '未标年份';
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y).push(r);
    });
    const years = Array.from(byYear.entries()).sort((a, b) => b[0].localeCompare(a[0]));
    $('#filterCount').textContent = `${records.length} 段足迹 · ${years.length} 个年份`;

    host.innerHTML = years.length
      ? years.map(([year, list]) => {
          const sorted = list.slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
          const nodes = sorted.map(r => {
            const thumb = (r.photos || []).find(p => typeof p === 'string' && p);
            return `
              <li class="year-node">
                <span class="year-dot" aria-hidden="true"></span>
                <a class="year-node-card" href="#/city/${encodeURIComponent(r.city)}">
                  ${thumb ? `<span class="year-thumb"><img src="${thumb}" alt="${escapeHtml(r.city)}的旅行照片" loading="lazy"></span>` : '<span class="year-thumb year-thumb-empty">行</span>'}
                  <span class="year-node-body">
                    <span class="year-node-top"><b>${escapeHtml(r.city)}</b><span>${dateRange(r)}</span></span>
                    <span class="year-node-note">${escapeHtml(excerpt(r.note || '这一段还没有写下文字。', 60))}</span>
                  </span>
                </a>
              </li>`;
          }).join('');
          return `
            <section class="year-group">
              <div class="year-head"><span class="year-num">${escapeHtml(year)}</span><span class="year-sub">${list.length} 段旅程</span></div>
              <ol class="year-nodes">${nodes}</ol>
            </section>`;
        }).join('')
      : '<div class="empty-state">这个筛选下还没有足迹。<br>换一个条件，或者 <a href="#/new">去记下一段新的旅程</a>。</div>';
  }

  /* ---------- 省份详情 ---------- */
  function renderProvince(name) {
    const grid = $('#provinceGrid');
    if (!grid) { location.hash = '#/timeline'; return; }
    const coverEl = $('#provinceHeroCover');
    const statsEl = $('#provinceStats');
    if (coverEl) coverEl.style.backgroundImage = '';
    if (statsEl) statsEl.innerHTML = '';
    const records = getRecords().filter(r => provinceOf(r.city) === name);
    if (!name || !records.length) {
      $('#provinceTitle').textContent = name || '未找到省份';
      $('#provinceMeta').textContent = '这里还没有你提交的足迹。';
      grid.innerHTML = '<div class="empty-state"><a href="#/timeline">返回全部足迹</a>，换一个省份看看。</div>';
      return;
    }
    const cities = uniqueCities(records);
    const photos = records.reduce((sum, r) => sum + (r.photos || []).length, 0);
    const days = records.reduce((sum, r) => sum + tripDays(r), 0);
    $('#provinceTitle').textContent = name;
    $('#provinceMeta').textContent = '在这里看到你提交的照片、日期和随笔';
    if (statsEl) statsEl.innerHTML = `
      <div class="hs"><b>${cities.length}</b><span>座城市</span></div>
      <div class="hs"><b>${records.length}</b><span>段足迹</span></div>
      <div class="hs"><b>${days}</b><span>天在路上</span></div>
      <div class="hs"><b>${photos}</b><span>张照片</span></div>`;
    const cover = pickCover(records);
    if (coverEl && cover) coverEl.style.backgroundImage = `url("${cover}")`;
    grid.innerHTML = records.map(r => cardHtml(r, true)).join('');
  }

  /* ---------- 城市详情 ---------- */
  function renderCity(name) {
    const grid = $('#cityGrid');
    if (!grid) { location.hash = '#/map'; return; }
    $('#cityToolTip').textContent = '';
    $('#noteComposer').classList.add('hidden');
    const coverEl = $('#cityHeroCover');
    const statsEl = $('#cityStats');
    if (coverEl) coverEl.style.backgroundImage = '';
    if (statsEl) statsEl.innerHTML = '';

    if (!name || !CITY_MAP.has(name)) {
      $('#cityProvince').textContent = 'CITY · 未找到';
      $('#cityTitle').textContent = '没有这座城市';
      $('#cityMeta').textContent = '换个城市，或者回到地图上重新选择。';
      grid.innerHTML = '<div class="empty-state"><a href="#/map">回到足迹地图</a></div>';
      return;
    }

    const records = getRecords().filter(r => r.city === name);
    const city = CITY_MAP.get(name);
    const photos = records.reduce((sum, r) => sum + (r.photos || []).length, 0);
    const days = records.reduce((sum, r) => sum + tripDays(r), 0);
    $('#cityProvince').textContent = 'CITY · ' + city.province;
    $('#cityTitle').textContent = name;
    $('#cityMeta').textContent = records.length
      ? `首次到访 ${formatDate(firstVisit(name))} · 每一张照片，都是这里的记忆`
      : '还没有在这里留下碎片';
    if (statsEl) statsEl.innerHTML = `
      <div class="hs"><b>${records.length}</b><span>段足迹</span></div>
      <div class="hs"><b>${photos}</b><span>张照片</span></div>
      <div class="hs"><b>${days}</b><span>天停留</span></div>`;
    const cover = pickCover(records);
    if (coverEl && cover) coverEl.style.backgroundImage = `url("${cover}")`;

    grid.innerHTML = records.length
      ? records.map(r => cardHtml(r, true)).join('')
      : `<div class="empty-state">这座城还是空白的一页。<br><a href="#/new?city=${encodeURIComponent(name)}">写下第一段随笔</a></div>`;
  }

  /* ---------- 表单 ---------- */
  // 新增记录页的城市下拉：自绘面板，按省份分组展示每个省的全部城市
  // （替代原生 select 弹层——原生弹层的分组标题样式在不同浏览器里不可控）
  function buildCityOptions() {
    const drop = $('#formCityDrop');
    if (!drop) return;
    const groups = new Map();
    window.CITIES.forEach(c => {
      if (!groups.has(c[1])) groups.set(c[1], []);
      groups.get(c[1]).push(c[0]);
    });
    drop.innerHTML = Array.from(groups.entries()).map(([province, cities]) =>
      `<div class="combo-drop-group" data-province="${escapeHtml(province)}">` +
      `<p class="combo-drop-head">${escapeHtml(province)}</p>` +
      cities.map(c => `<button type="button" class="combo-drop-item" data-city="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('') +
      `</div>`
    ).join('') + '<p class="combo-drop-empty hidden">没有匹配的城市</p>';
  }

  // 新增记录页：城市组合框——左侧输入框按「城市名或省份名」实时过滤，
  // 点右侧箭头（或聚焦输入框）展开自绘下拉面板，面板按省份分组列出每个省的全部城市，
  // 点城市即选中并回填输入框；回车选中当前可见的第一项。
  function bindFormCityPicker() {
    const input = $('#formCitySearch');
    const hidden = $('#formCity');
    const arrow = $('#formCityArrow');
    const drop = $('#formCityDrop');
    if (!input || !hidden || !arrow || !drop || input.dataset.cityBound === '1') return;
    input.dataset.cityBound = '1';

    const close = () => { drop.classList.add('hidden'); arrow.setAttribute('aria-expanded', 'false'); };

    const filter = kw => {
      let anyCity = false;
      drop.querySelectorAll('.combo-drop-group').forEach(group => {
        let groupHas = false;
        group.querySelectorAll('.combo-drop-item').forEach(item => {
          const hit = !kw || item.dataset.city.includes(kw) || (group.dataset.province || '').includes(kw);
          item.classList.toggle('hidden', !hit);
          if (hit) groupHas = true;
        });
        group.classList.toggle('hidden', !groupHas);
        if (groupHas) anyCity = true;
      });
      const empty = drop.querySelector('.combo-drop-empty');
      if (empty) empty.classList.toggle('hidden', anyCity);
    };

    const choose = city => {
      hidden.value = city;
      input.value = city;
      close();
      input.blur();
    };

    const open = () => {
      drop.classList.remove('hidden');
      arrow.setAttribute('aria-expanded', 'true');
      filter(input.value.trim());
    };

    arrow.addEventListener('click', e => {
      e.preventDefault();
      if (drop.classList.contains('hidden')) open();
      else close();
    });

    input.addEventListener('input', () => {
      open(); // 输入时面板随关键字过滤展开
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault(); // 不要因此提交表单
        const first = drop.querySelector('.combo-drop-item:not(.hidden)');
        if (first) choose(first.dataset.city);
      } else if (e.key === 'Escape') {
        close();
      }
    });
    input.addEventListener('blur', () => setTimeout(() => {
      // 焦点仍在组合框内（输入框/箭头/面板项）时不关闭
      const active = document.activeElement;
      if (active && (active === input || active === arrow || drop.contains(active))) return;
      close();
    }, 160)); // 延时给面板点击留时间

    // 用 mousedown：抢在 input blur 关闭面板之前完成选中
    drop.addEventListener('mousedown', e => {
      const item = e.target.closest('.combo-drop-item');
      if (!item) return;
      e.preventDefault();
      choose(item.dataset.city);
    });

    document.addEventListener('click', e => {
      if (!drop.classList.contains('hidden') && !e.target.closest('.city-combo')) close();
    });
  }

  // 筛选类组合框（全部足迹、照片墙）：下拉选项由页面动态重建，这里只按关键字
  // 隐藏不匹配的选项，不改选项本身；回车选中第一项，点右侧箭头照常从下拉里选，
  // 选中的内容会回填到左边的输入框。
  function bindComboFilter(inputSel, selectSel) {
    const input = $(inputSel);
    const select = $(selectSel);
    if (!input || !select) return;

    const apply = () => {
      const kw = input.value.trim();
      let first = '';
      Array.from(select.options).forEach(opt => {
        if (!opt.value) { opt.hidden = false; opt.disabled = false; return; } // 保留“全部…”占位项
        const group = opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' ? opt.parentElement.label : '';
        const hit = !kw || opt.textContent.includes(kw) || (group && group.includes(kw));
        opt.hidden = !hit;
        opt.disabled = !hit;
        if (hit && !first) first = opt.value;
      });
      Array.from(select.querySelectorAll('optgroup')).forEach(g => {
        g.hidden = !Array.from(g.children).some(o => !o.hidden);
      });
      return first;
    };

    const mirror = () => {
      const opt = select.options[select.selectedIndex];
      input.value = select.value && opt ? opt.textContent.trim() : '';
    };

    input.addEventListener('input', apply);
    input.addEventListener('search', apply);
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = apply();
      if (!first) return;
      select.value = first;
      mirror();
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    select.addEventListener('change', mirror);

    // 页面重建下拉选项后，重新套用关键字并回填当前选中项
    if (window.MutationObserver) {
      new MutationObserver(() => {
        apply();
        if (!input.value) mirror();
      }).observe(select, { childList: true, subtree: true });
    }
  }

  // 清空组合框的输入并让全部选项重新显示
  function resetCombo(inputSel) {
    const input = $(inputSel);
    if (!input) return;
    input.value = '';
    input.dispatchEvent(new Event('input'));
  }

  function renderPhotoPreview() {
    $('#photoPreview').innerHTML = pendingPhotos.map((src, i) => `
      <div class="photo-thumb"><img src="${src}" alt="待上传照片 ${i + 1}"><button type="button" data-remove-photo="${i}" aria-label="移除照片">×</button></div>
    `).join('');
    $('#photoCount').textContent = `已选 ${pendingPhotos.length} 张照片`;
  }

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const img = new Image();
        img.onerror = reject;
        img.onload = () => {
          const max = 1200;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.78));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function clearFormError() {
    const tip = $('#formTip');
    tip.textContent = '';
    tip.classList.remove('is-error');
    $('#recordForm').classList.remove('has-error');
  }

  function showFormError(message, focusSelector) {
    const tip = $('#formTip');
    tip.textContent = message;
    tip.classList.add('is-error');
    $('#recordForm').classList.add('has-error');
    if (focusSelector) {
      const el = $(focusSelector);
      if (el) el.focus();
    }
    tip.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function resetForm() {
    $('#recordForm').reset();
    // 表单重置后把城市搜索框和下拉恢复成完整列表
    const search = $('#formCitySearch');
    if (search) search.value = '';
    buildCityOptions();
    pendingPhotos = [];
    renderPhotoPreview();
    const today = new Date().toISOString().slice(0, 10);
    $('#formDateStart').value = today;
    $('#formDateEnd').value = today;
    $('#formDateEnd').min = today;
    clearFormError();
  }

  function handleSubmit(e) {
    e.preventDefault();
    clearFormError();

    const city = $('#formCity').value;
    const date = $('#formDateStart').value;
    const dateEnd = $('#formDateEnd').value || date;
    const note = $('#formNote').value.trim();
    const tags = $('#formTags').value.trim().split(/[\s,，]+/).filter(Boolean).slice(0, 6);
    const hasPhoto = pendingPhotos.length > 0;

    if (!city) { showFormError('请先选择城市，再提交记录。', '#formCitySearch'); return; }
    if (!date) { showFormError('请选择出发日期。', '#formDateStart'); return; }
    if (!dateEnd) { showFormError('请选择返程日期；当天往返可以选同一天。', '#formDateEnd'); return; }
    if (dateEnd < date) { showFormError('返程日期不能早于出发日期。', '#formDateEnd'); return; }
    if (!note && !hasPhoto) { showFormError('上传至少一张照片，或者写几句话，再提交。', '#formNote'); return; }

    const record = {
      id: 'r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      city, date, dateEnd, note, tags,
      photos: pendingPhotos.slice(),
      status: 'submitted',
      createdAt: Date.now()
    };
    const records = readStore();
    records.push(record);
    writeStore(records);

    if (mapReady) refreshMarkers();
    resetForm();
    // 清掉筛选，确保新记录一定能在「全部足迹」里看到
    $('#filterProvince').value = '';
    $('#filterYear').value = '';
    location.hash = '#/timeline';
  }

  /* ---------- 导入导出 ---------- */
  function exportRecords() {
    const blob = new Blob([JSON.stringify(readStore(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '行迹-旅行记录.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function importRecords(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!Array.isArray(parsed)) throw new Error('not array');
        const clean = parsed.filter(r => r && CITY_MAP.has(r.city) && r.date &&
          (r.note || (Array.isArray(r.photos) && r.photos.length))).map((r, i) => ({
          id: r.id || 'import-' + Date.now() + '-' + i,
          city: r.city, date: r.date, dateEnd: r.dateEnd || r.date, note: String(r.note || ''),
          tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
          photos: Array.isArray(r.photos) ? r.photos.filter(p => typeof p === 'string') : [],
          status: r.status === 'draft' ? 'draft' : 'submitted',
          createdAt: r.createdAt || Date.now() + i
        }));
        if (!clean.length) throw new Error('empty');
        writeStore(clean.concat(readStore()));
        if (mapReady) refreshMarkers();
        renderStats();
        renderRecent();
        $('#formTip').textContent = `已导入 ${clean.length} 条记录。`;
      } catch (e) {
        $('#formTip').textContent = '文件格式不正确，导入失败。';
      }
    };
    reader.readAsText(file);
  }

  /* ---------- 灯箱 ---------- */
  function setImageScale(scale) {
    imageScale = Math.max(1, Math.min(4, scale));
    $('#lightboxImg').style.transform = `scale(${imageScale})`;
  }

  function resetTouchState() {
    touchPointers.clear();
    touchStart = null;
    pinchStart = null;
  }

  function pointerDistance() {
    const pts = Array.from(touchPointers.values());
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  function updateLightbox() {
    const total = lightboxPhotos.length;
    if (!total) return;
    lightboxIndex = (lightboxIndex + total) % total;
    $('#lightboxImg').src = lightboxPhotos[lightboxIndex];
    // 堆叠画廊：左右各露出相邻一张
    const prevCard = $('#lightboxPrevCard');
    const nextCard = $('#lightboxNextCard');
    if (prevCard && nextCard) {
      prevCard.src = total > 1 ? lightboxPhotos[(lightboxIndex - 1 + total) % total] : '';
      nextCard.src = total > 2 ? lightboxPhotos[(lightboxIndex + 1) % total] : '';
      prevCard.style.display = total > 1 ? '' : 'none';
      nextCard.style.display = total > 2 ? '' : 'none';
    }
    $('#lightboxCounter').textContent = total > 1 ? `${lightboxIndex + 1} / ${total}` : '';
    $('#lightboxPrev').hidden = total < 2;
    $('#lightboxNext').hidden = total < 2;
    setImageScale(1);
    resetTouchState();
  }

  function openLightbox(photos, index, trigger) {
    lightboxTrigger = trigger || document.activeElement;
    lightboxPhotos = photos && photos.length ? photos.slice() : [];
    lightboxIndex = index || 0;
    updateLightbox();
    $('#lightbox').classList.remove('hidden');
    $('#lightboxClose').focus();
  }

  function stepLightbox(delta) {
    if (lightboxPhotos.length < 2) return;
    lightboxIndex += delta;
    updateLightbox();
  }

  function closeLightbox() {
    if ($('#lightbox').classList.contains('hidden')) return;
    $('#lightbox').classList.add('hidden');
    $('#lightboxImg').src = '';
    if ($('#lightboxPrevCard')) $('#lightboxPrevCard').src = '';
    if ($('#lightboxNextCard')) $('#lightboxNextCard').src = '';
    $('#lightboxCounter').textContent = '';
    lightboxPhotos = [];
    lightboxIndex = 0;
    setImageScale(1);
    resetTouchState();
    if (lightboxTrigger && document.contains(lightboxTrigger)) lightboxTrigger.focus();
    lightboxTrigger = null;
  }

  // 触摸：轻点切换、左右滑翻页、双指缩放图片（不触发网页缩放）
  function bindLightboxTouch() {
    const img = $('#lightboxImg');

    img.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'touch') return;
      img.setPointerCapture(e.pointerId);
      touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touchPointers.size === 1) {
        touchStart = { x: e.clientX, y: e.clientY, moved: false };
      } else if (touchPointers.size === 2) {
        pinchStart = { distance: pointerDistance(), scale: imageScale };
        if (touchStart) touchStart.moved = true;
      }
    });

    img.addEventListener('pointermove', e => {
      if (!touchPointers.has(e.pointerId)) return;
      touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touchPointers.size === 2 && pinchStart && pinchStart.distance > 0) {
        setImageScale(pinchStart.scale * pointerDistance() / pinchStart.distance);
      } else if (touchPointers.size === 1 && touchStart) {
        if (Math.abs(e.clientX - touchStart.x) > 12 || Math.abs(e.clientY - touchStart.y) > 12) {
          touchStart.moved = true;
        }
      }
    });

    const finishPointer = e => {
      if (!touchPointers.has(e.pointerId)) return;
      const wasSingle = touchPointers.size === 1;
      const start = touchStart;
      touchPointers.delete(e.pointerId);

      if (touchPointers.size === 1) {
        const rest = Array.from(touchPointers.values())[0];
        touchStart = { x: rest.x, y: rest.y, moved: true };
        pinchStart = null;
        return;
      }
      pinchStart = null;
      touchStart = null;
      if (!wasSingle || !start) return;

      if (imageScale > 1) { setImageScale(1); return; } // 放大后轻点还原
      if (start.moved) {
        const dx = e.clientX - start.x;
        if (Math.abs(dx) > 45) stepLightbox(dx < 0 ? 1 : -1);
        return;
      }
      if (lightboxPhotos.length > 1) stepLightbox(1);
      else closeLightbox();
    };

    img.addEventListener('pointerup', finishPointer);
    img.addEventListener('pointercancel', e => {
      touchPointers.delete(e.pointerId);
      touchStart = null;
      pinchStart = null;
    });
  }

  /* ---------- 事件绑定 ---------- */
  function bindEvents() {
    window.addEventListener('hashchange', navigate);

    // 地图内搜索（飞行动画）与缩放按钮
    bindMapSearch();
    bindZoomControls();

    // 新增记录页：城市组合框（输入过滤 + 箭头展开省份分组面板）
    bindFormCityPicker();

    $('#filterProvince').addEventListener('change', renderTimeline);
    $('#filterYear').addEventListener('change', renderTimeline);
    bindComboFilter('#filterProvinceSearch', '#filterProvince');
    bindComboFilter('#filterYearSearch', '#filterYear');
    $$('.toggle-btn[data-tl-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        timelineMode = btn.dataset.tlMode;
        renderTimeline();
      });
    });
    $('#filterReset').addEventListener('click', () => {
      $('#filterProvince').value = '';
      $('#filterYear').value = '';
      resetCombo('#filterProvinceSearch');
      resetCombo('#filterYearSearch');
      renderTimeline();
    });

    bindComboFilter('#galleryProvinceSearch', '#galleryProvince');
    bindComboFilter('#galleryCitySearch', '#galleryCity');
    $('#galleryProvince').addEventListener('change', () => {
      // 省份变化时，若当前城市不属于该省则清空城市筛选
      const city = $('#galleryCity').value;
      if (city && provinceOf(city) !== $('#galleryProvince').value) {
        $('#galleryCity').value = '';
        resetCombo('#galleryCitySearch');
      }
      renderGallery();
    });
    $('#galleryCity').addEventListener('change', () => {
      const city = $('#galleryCity').value;
      if (city) {
        $('#galleryProvince').value = provinceOf(city);
        // 触发一次 change，让省份那个框的输入区同步显示
        $('#galleryProvince').dispatchEvent(new Event('change', { bubbles: true }));
      }
      renderGallery();
    });
    $('#galleryReset').addEventListener('click', () => {
      $('#galleryProvince').value = '';
      $('#galleryCity').value = '';
      resetCombo('#galleryProvinceSearch');
      resetCombo('#galleryCitySearch');
      renderGallery();
    });

    document.addEventListener('dblclick', e => {
      const card = e.target.closest('[data-city], [data-province]');
      if (!card) return;
      clearTimeout(clickTimer);
      const isProvince = card.hasAttribute('data-province');
      openPlaceMenu(
        isProvince ? 'province' : 'city',
        card.getAttribute(isProvince ? 'data-province' : 'data-city'),
        card
      );
    });

    // 菜单项点击
    $('#placeMenu').addEventListener('click', e => {
      const item = e.target.closest('[data-menu-act]');
      if (item) runMenuAction(item.getAttribute('data-menu-act'));
    });

    // 点菜单外部关闭（点卡片本身交给 dblclick 处理）
    document.addEventListener('pointerdown', e => {
      const menu = $('#placeMenu');
      if (menu.classList.contains('hidden')) return;
      if (menu.contains(e.target)) return;
      if (e.target.closest('[data-city], [data-province]')) return;
      closePlaceMenu(false);
    });

    // 键盘：Esc 关闭并归还焦点；菜单内上下键移动
    document.addEventListener('keydown', e => {
      const menu = $('#placeMenu');
      if (menu.classList.contains('hidden')) return;
      if (e.key === 'Escape') { e.preventDefault(); closePlaceMenu(true); return; }
      // Delete 键等同于点删除项（同样需要按两次确认）
      if (e.key === 'Delete') { e.preventDefault(); runMenuAction('delete'); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = Array.from(menu.querySelectorAll('.place-menu-item:not([hidden])'));
        const i = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown' ? i + 1 : i - 1;
        items[(next + items.length) % items.length].focus();
      }
    });

    // 卡片上按 Context Menu 键或 Shift+F10 也能打开菜单（键盘可达）
    document.addEventListener('keydown', e => {
      const isMenuKey = e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey);
      if (!isMenuKey) return;
      const active = document.activeElement;
      const card = active && active.closest ? active.closest('[data-city], [data-province]') : null;
      if (!card) return;
      e.preventDefault();
      const isProvince = card.hasAttribute('data-province');
      openPlaceMenu(
        isProvince ? 'province' : 'city',
        card.getAttribute(isProvince ? 'data-province' : 'data-city'),
        card
      );
    });

    // 切换视图、滚动、缩放时关掉菜单
    window.addEventListener('hashchange', () => closePlaceMenu(false));
    window.addEventListener('resize', () => closePlaceMenu(false));
    window.addEventListener('scroll', () => closePlaceMenu(false), true);

    document.addEventListener('click', e => {
      // 地点卡片：单击进入详情，双击打开操作菜单。
      // 单击先延迟 230ms 判定，期间若发生双击就取消跳转。
      const provinceHead = e.target.closest('[data-province]');
      if (provinceHead) {
        if (e.detail >= 2) return;
        clearTimeout(clickTimer);
        const name = provinceHead.getAttribute('data-province');
        clickTimer = setTimeout(() => {
          location.hash = '#/province/' + encodeURIComponent(name);
        }, 230);
        return;
      }
      const cityCard = e.target.closest('[data-city]');
      if (cityCard) {
        if (e.detail >= 2) return;
        clearTimeout(clickTimer);
        const name = cityCard.getAttribute('data-city');
        clickTimer = setTimeout(() => {
          location.hash = '#/city/' + encodeURIComponent(name);
        }, 230);
        return;
        return;
      }
      const rmPhoto = e.target.closest('[data-editor-remove]');
      if (rmPhoto && editing) {
        editing.photos.splice(Number(rmPhoto.getAttribute('data-editor-remove')), 1);
        const r = readStore().find(x => x.id === editing.id);
        if (r) renderEditCard(r);
        return;
      }
      if (e.target.closest('[data-editor-save]')) { saveEditor(); return; }
      if (e.target.closest('[data-editor-cancel]')) { cancelEditor(); return; }
      const clearNote = e.target.closest('[data-editor-clear-note]');
      if (clearNote) { const t = $('#editorNote'); if (t) t.value = ''; return; }

      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) { openEditor(editBtn.getAttribute('data-edit')); return; }

      const del = e.target.closest('[data-delete]');
      if (del) {
        const id = del.getAttribute('data-delete');
        if (!window.confirm('确定删除这条记录吗？此操作无法撤销。')) return;
        writeStore(readStore().filter(r => r.id !== id));
        if (mapReady) refreshMarkers();
        if (activeView === 'city') renderCity(parseHash().arg);
        else if (activeView === 'province') renderProvince(parseHash().arg);
        else if (activeView === 'gallery') renderGallery();
        else renderTimeline();
        renderStats();
        renderRecent();
        return;
      }
      const photo = e.target.closest('[data-photo]');
      if (photo) {
        const groupId = photo.getAttribute('data-photo-group');
        const record = groupId ? readStore().find(r => r.id === groupId) : null;
        const photos = record && isSubmitted(record) && Array.isArray(record.photos) && record.photos.length
          ? record.photos
          : [photo.getAttribute('data-photo')];
        const index = Number(photo.getAttribute('data-photo-index')) || 0;
        openLightbox(photos, index, photo);
        return;
      }
      const rm = e.target.closest('[data-remove-photo]');
      if (rm) {
        pendingPhotos.splice(Number(rm.getAttribute('data-remove-photo')), 1);
        renderPhotoPreview();
      }
    });

    bindLightboxTouch();
    $('#lightboxClose').addEventListener('click', closeLightbox);
    $('#lightboxPrev').addEventListener('click', () => stepLightbox(-1));
    $('#lightboxNext').addEventListener('click', () => stepLightbox(1));
    $('#lightbox').addEventListener('click', e => {
      if (e.target === $('#lightbox') || e.target.classList.contains('lightbox-stage')) closeLightbox();
    });
    document.addEventListener('keydown', e => {
      if ($('#lightbox').classList.contains('hidden')) return;
      if (e.key === 'Escape') { closeLightbox(); return; }
      if (e.key === 'ArrowLeft') { stepLightbox(-1); return; }
      if (e.key === 'ArrowRight') { stepLightbox(1); return; }
      // 焦点在灯箱内循环，不会跑到背后的页面
      if (e.key === 'Tab') {
        const controls = [$('#lightboxClose'), $('#lightboxPrev'), $('#lightboxNext')].filter(b => !b.hidden);
        const i = controls.indexOf(document.activeElement);
        e.preventDefault();
        controls[(i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
      }
    });

    $('#choosePhotos').addEventListener('click', () => $('#formPhotos').click());
    $('#formPhotos').addEventListener('change', async e => {
      const files = Array.from(e.target.files || []).filter(f => f.type.startsWith('image/'));
      for (const f of files) {
        try { pendingPhotos.push(await compressImage(f)); } catch (err) { /* 忽略无法读取的图片 */ }
      }
      e.target.value = '';
      renderPhotoPreview();
      if (pendingPhotos.length) clearFormError();
    });

    document.addEventListener('change', async e => {
      if (e.target.id !== 'editorPhotos' || !editing) return;
      const files = Array.from(e.target.files || []).filter(f => f.type.startsWith('image/'));
      for (const f of files) {
        try { editing.photos.push(await compressImage(f)); } catch (err) { /* 忽略无法读取的图片 */ }
      }
      e.target.value = '';
      const r = readStore().find(x => x.id === editing.id);
      if (r) renderEditCard(r);
    });

    $('#addNoteBtn').addEventListener('click', () => {
      $('#noteComposer').classList.remove('hidden');
      $('#cityToolTip').textContent = '';
      $('#newNoteText').focus();
    });
    $('#cancelNote').addEventListener('click', () => {
      $('#noteComposer').classList.add('hidden');
      $('#newNoteText').value = '';
      $('#cityToolTip').textContent = '';
    });
    $('#noteComposer').addEventListener('submit', e => {
      e.preventDefault();
      const city = parseHash().arg;
      const text = $('#newNoteText').value.trim();
      if (!text) { $('#cityToolTip').textContent = '先写几句话，再保存这段随笔。'; return; }
      const record = {
        id: 'r-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        city, date: new Date().toISOString().slice(0, 10),
        dateEnd: new Date().toISOString().slice(0, 10),
        note: text, tags: [], photos: [], status: 'submitted', createdAt: Date.now()
      };
      const records = readStore();
      records.push(record);
      writeStore(records);
      $('#newNoteText').value = '';
      $('#noteComposer').classList.add('hidden');
      renderCity(city);
      renderStats();
      renderRecent();
      if (mapReady) refreshMarkers();
      $('#cityToolTip').textContent = '已添加这段随笔。';
    });

    $('#recordForm').addEventListener('submit', handleSubmit);
    $('#exportData').addEventListener('click', exportRecords);
    $('#importData').addEventListener('click', () => $('#importFile').click());
    $('#importFile').addEventListener('change', e => {
      if (e.target.files[0]) importRecords(e.target.files[0]);
      e.target.value = '';
    });
    $('#clearData').addEventListener('click', () => {
      if (!window.confirm(cloud
        ? '确定清空全部旅行记录吗？本地与云端会一起删除，此操作无法撤销，建议先导出备份。'
        : '确定清空全部旅行记录吗？本机保存的记录会被删除，此操作无法撤销，建议先导出备份。')) return;
      writeStore([]);
      if (mapReady) refreshMarkers();
      renderStats();
      renderRecent();
      if (activeView === 'timeline') renderTimeline();
      if (activeView === 'city') renderCity(parseHash().arg);
      if (activeView === 'province') renderProvince(parseHash().arg);
      if (activeView === 'gallery') renderGallery();
      if (activeView === 'stats') renderDashboard();
      $('#formTip').textContent = '已清空全部记录。';
    });
  }

  /* ---------- 启动 ---------- */
  initStore();
  buildCityOptions();
  bindEvents();
  blockPagePinch();
  const today = new Date().toISOString().slice(0, 10);
  $('#formDateStart').value = today;
  $('#formDateEnd').value = today;
  $('#formDateEnd').min = today;
  $('#formDateStart').addEventListener('change', () => {
    const start = $('#formDateStart').value;
    $('#formDateEnd').min = start;
    if (!$('#formDateEnd').value || $('#formDateEnd').value < start) $('#formDateEnd').value = start;
  });
  renderStats();
  renderRecent();
  // 页脚如实说明数据存在哪：配了云服务才提同步，否则明说是本机保存
  const storageLine = $('#storageLine');
  if (storageLine) {
    storageLine.textContent = cloud
      ? '行迹 · 记录会同步到云端，换设备也能看到'
      : '行迹 · 记录保存在本机浏览器，关掉再来看都在';
  }
  navigate();
  // 云端记忆：拉回历史记录、合并、补推本地改动（异步，不阻塞首屏）
  pullAndMerge();
})();
