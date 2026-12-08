/*
 * build-china-map.js —— 一次性脚本：生成内置中国轮廓数据 china-map.js
 *
 * 用途：当页面拿不到腾讯地图代理（例如从 GitHub 下载后直接双击打开）时，
 * 地图视图用这份本地矢量轮廓做底图，避免只有一堆孤立的点。
 *
 * 数据来源：阿里 DataV.GeoAtlas 全国省级边界
 *   https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json
 *   该数据包含 34 个省级区划（含台湾省、香港、澳门）以及 100000_JD 南海九段线，
 *   领土要素齐全，符合国标要求。
 *
 * 运行：node build-china-map.js
 * 产物：china-map.js（约 200KB 以内，压缩掉多余精度）
 */
const fs = require('fs');
const path = require('path');

const SRC = 'https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json';
// 地方名 → 应用内的短名（与 data.js 的 window.CITIES 省份字段保持一致）
const SHORT = {
  北京市: '北京', 天津市: '天津', 河北省: '河北', 山西省: '山西', 内蒙古自治区: '内蒙古',
  辽宁省: '辽宁', 吉林省: '吉林', 黑龙江省: '黑龙江', 上海市: '上海', 江苏省: '江苏',
  浙江省: '浙江', 安徽省: '安徽', 福建省: '福建', 江西省: '江西', 山东省: '山东',
  河南省: '河南', 湖北省: '湖北', 湖南省: '湖南', 广东省: '广东', 广西壮族自治区: '广西',
  海南省: '海南', 重庆市: '重庆', 四川省: '四川', 贵州省: '贵州', 云南省: '云南',
  西藏自治区: '西藏', 陕西省: '陕西', 甘肃省: '甘肃', 青海省: '青海', 宁夏回族自治区: '宁夏',
  新疆维吾尔自治区: '新疆', 台湾省: '中国台湾', 香港特别行政区: '中国香港', 澳门特别行政区: '中国澳门'
};

/* Douglas–Peucker 抽稀：tolerance 单位为度 */
function simplify(points, tolerance) {
  if (points.length < 4) return points;
  const sqTol = tolerance * tolerance;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let maxSq = 0, idx = -1;
    const [x1, y1] = points[first], [x2, y2] = points[last];
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = points[i];
      let sq;
      if (lenSq === 0) {
        sq = (px - x1) ** 2 + (py - y1) ** 2;
      } else {
        let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        sq = (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2;
      }
      if (sq > maxSq) { maxSq = sq; idx = i; }
    }
    if (maxSq > sqTol && idx > 0) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function ringsOf(geometry, tolerance) {
  const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const out = [];
  polys.forEach(poly => {
    poly.forEach(ring => {
      // 环形首尾重合，去掉最后一点
      const pts = ring.slice(0, ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? -1 : undefined);
      if (pts.length < 3) return;
      // 太小的碎块（面积可忽略）直接丢掉，保留九段线时除外
      const simple = simplify(pts, tolerance);
      if (simple.length < 3) return;
      out.push(simple.map(p => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]));
    });
  });
  return out;
}

(async () => {
  const res = await fetch(SRC);
  if (!res.ok) throw new Error('下载失败：' + res.status);
  const geo = await res.json();

  const provinces = [];
  const nineDash = [];
  let points = 0;

  geo.features.forEach(f => {
    const name = f.properties.name || '';
    const adcode = String(f.properties.adcode || '');
    if (adcode === '100000_JD' || name === '') {
      // 南海九段线：线状要素，抽稀要更细，否则虚线段会被抹掉
      ringsOf(f.geometry, 0.01).forEach(r => nineDash.push(r));
      return;
    }
    const short = SHORT[name];
    if (!short) return;
    const rings = ringsOf(f.geometry, 0.02);
    if (!rings.length) return;
    rings.forEach(r => { points += r.length; });
    provinces.push({ name: short, rings: rings.map(r => r.flat()) });
  });

  const payload = {
    source: 'DataV.GeoAtlas 100000_full（含台湾、港澳、南海九段线）',
    updated: new Date().toISOString().slice(0, 10),
    bounds: [73, 18, 135, 54],
    provinces,
    nineDash: nineDash.map(r => r.flat())
  };

  const header = `/* 内置中国轮廓（离线兜底底图）
 * 由 build-china-map.js 生成，请勿手改。
 * 数据来源：${payload.source}
 * 生成日期：${payload.updated}
 * 结构：provinces[i] = { name: '云南', rings: [[lng,lat,lng,lat,...], ...] }
 *       nineDash[j]  = [lng,lat,lng,lat,...]
 */
`;
  const body = 'window.CHINA_MAP = ' + JSON.stringify(payload) + ';\n';
  const out = path.join(__dirname, 'china-map.js');
  fs.writeFileSync(out, header + body, 'utf8');

  console.log('省级区划：', provinces.length);
  console.log('九段线段数：', nineDash.length);
  console.log('坐标点总数：', points);
  console.log('输出：', out, (fs.statSync(out).size / 1024).toFixed(1) + ' KB');
})();
