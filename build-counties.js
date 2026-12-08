/* 一次性构建脚本：从阿里 DataV 地理接口抓取全国省→市→县三级行政区划
   中心坐标，生成精简的 counties.js（只留名字和坐标，丢弃边界几何）。
   用法：node build-counties.js  （联网状态下运行一次即可） */
const fs = require('fs');

const BASE = 'https://geo.datav.aliyun.com/areas_v3/bound/';

async function fetchJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise(r => setTimeout(r, 600 * (i + 1)));
    }
  }
}

const shortName = n => String(n || '').replace(/(省|市|自治区|特别行政区|壮族|回族|维吾尔)$/g, '')
  .replace(/(壮族|回族|维吾尔)/g, '') || n;

async function pooled(tasks, limit = 8) {
  const out = [];
  let idx = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (idx < tasks.length) {
      const i = idx++;
      out[i] = await tasks[i]();
    }
  }));
  return out;
}

(async () => {
  // 1) 省
  const country = await fetchJson(BASE + '100000_full.json');
  const provinces = country.features.map(f => ({
    adcode: f.properties.adcode,
    name: f.properties.name,
    childrenNum: f.properties.childrenNum || 0
  }));
  console.log('provinces:', provinces.length);

  // 2) 每个省下级（直辖市直接是区，省是地级市/州）
  const entries = [];
  const seen = new Set(); // name+province 去重

  const addEntry = (name, prov, city, lat, lng, level) => {
    if (!name || !isFinite(lat) || !isFinite(lng)) return;
    const p = shortName(prov);
    const key = name + '|' + p;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push([name, p, city ? shortName(city) : '', +lat.toFixed(4), +lng.toFixed(4), level]);
  };

  const cityTasks = [];
  for (const prov of provinces) {
    cityTasks.push(async () => {
      let pf;
      try {
        pf = await fetchJson(BASE + prov.adcode + '_full.json');
      } catch (e) {
        console.log('skip province (no subdata):', prov.name, e.message);
        return;
      }
      const children = (pf.features || []).map(f => f.properties);
      // 直辖市：下级直接是区县
      const isDirectDistrict = children.length && children.every(c => c.level === 'district');
      if (isDirectDistrict) {
        children.forEach(c => {
          const pt = c.center || c.centroid || [];
          addEntry(c.name, prov.name, prov.name, pt[1], pt[0], 'district');
        });
        return;
      }
      const subTasks = children
        .filter(c => c.childrenNum > 0)
        .map(c => async () => {
          let cf;
          try {
            cf = await fetchJson(BASE + c.adcode + '_full.json');
          } catch (e) {
            console.log('skip city (no subdata):', c.name, e.message);
            return;
          }
          (cf.features || []).forEach(f => {
            const pt = f.properties.center || f.properties.centroid || [];
            addEntry(f.properties.name, prov.name, c.name, pt[1], pt[0], 'district');
          });
        });
      await pooled(subTasks, 8);
      // 地级市本身也可作为搜索目标（补充 CITIES 里没有的州/盟等）
      children.forEach(c => {
        if (c.level !== 'city') return;
        const pt = c.center || c.centroid || [];
        addEntry(c.name, prov.name, prov.name, pt[1], pt[0], 'city');
      });
    });
  }
  await pooled(cityTasks, 6);
  console.log('entries:', entries.length);

  // 与 CITIES 重名的地级市条目（如「杭州市」vs 城市表里的「杭州」）剔除；
  // 县级条目全部保留（婺源县、婺源同时可搜是合理的）
  let cities = [];
  try {
    global.window = {};
    delete require.cache[require.resolve('./data.js')];
    require('./data.js');
    cities = new Set(window.CITIES.map(c => c[0] + '|' + c[1]));
  } catch (e) { /* data.js 不可用就不去重 */ }
  const strip = n => n.replace(/(市|地区|自治州|盟)$/g, '');
  const finalEntries = entries.filter(e =>
    e[5] !== 'city' || !cities.has(strip(e[0]) + '|' + e[1])
  );
  console.log('after dedupe:', finalEntries.length);

  const js = '/* 行迹 · 全国县级行政区划离线数据（生成自阿里 DataV 地理接口，GCJ-02）\n'
    + '   结构：[名称, 省份, 地级市, 纬度, 经度, 级别] */\n'
    + 'window.COUNTIES = ' + JSON.stringify(finalEntries) + ';\n';
  fs.writeFileSync('counties.js', js);
  console.log('counties.js written,', (fs.statSync('counties.js').size / 1024).toFixed(0) + 'KB');
})().catch(e => { console.error('BUILD FAILED:', e); process.exit(1); });
