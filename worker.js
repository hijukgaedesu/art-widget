// 작품 수집 노션 위젯 (Cloudflare Workers, 파일 하나)
// 필요한 Secret: NOTION_TOKEN, NOTION_DATABASE_ID, APP_KEY
const VERSION = '2026-03-11';
// 위젯 항목 이름: [노션 속성 이름, 유형]
const FIELDS = { rating: ['별점', 'multi_select'], status: ['시청 여부', 'status'], select: ['선택', 'select'], keywords: ['키워드', 'multi_select'], date: ['시청일', 'date'], memo: ['메모', 'rich_text'] };
let cache; // 데이터 소스 정보

const json = (d, status = 200) => Response.json(d, { status });
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };

async function notion(env, path, method = 'GET', body, retry = 2) {
  const r = await fetch('https://api.notion.com/v1/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.NOTION_TOKEN.trim(), 'Notion-Version': VERSION, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (r.status === 429 && retry) {
    await new Promise(ok => setTimeout(ok, 1000 * (+r.headers.get('Retry-After') || 1)));
    return notion(env, path, method, body, retry - 1);
  }
  const d = await r.json();
  if (!r.ok) fail('Notion: ' + d.message, r.status);
  return d;
}

// DB ID -> data source ID, 속성 확인 (DB 구조는 바꾸지 않음)
async function source(env) {
  if (cache) return cache;
  const found = env.NOTION_DATABASE_ID.replace(/-/g, '').match(/[0-9a-f]{32}/i);
  if (!found) fail('NOTION_DATABASE_ID 값을 확인해 주세요', 500);
  const db = await notion(env, 'databases/' + found[0]);
  const id = db.data_sources[0].id;
  const props = (await notion(env, 'data_sources/' + id)).properties;
  if (props.URL?.type !== 'url') fail('DB에 URL 속성(URL 유형)이 필요해요', 500);
  const title = Object.keys(props).find(k => props[k].type === 'title');
  return (cache = { id, title, props });
}
const has = (s, key) => s.props[FIELDS[key][0]]?.type === FIELDS[key][1];

async function options(env) {
  cache = undefined;
  const s = await source(env), out = {};
  for (const [key, [name, type]] of Object.entries(FIELDS))
    if (has(s, key)) out[key] = (s.props[name][type]?.options || []).map(o => o.name);
  return out;
}

// 위젯 입력값 -> 노션 속성
function toProps(s, v) {
  const text = t => [{ text: { content: String(t).slice(0, 2000) } }];
  const out = { [s.title]: { title: text(v.title || '제목 없음') } };
  const make = {
    rating: x => ({ multi_select: x ? [{ name: x }] : [] }),
    status: x => (x ? { status: { name: x } } : undefined),
    select: x => ({ select: x ? { name: x } : null }),
    keywords: x => ({ multi_select: (x || []).map(name => ({ name })) }),
    date: x => ({ date: x ? { start: x } : null }),
    memo: x => ({ rich_text: x ? text(x) : [] }),
  };
  for (const key in FIELDS) if (has(s, key) && v[key] !== undefined) {
    const value = make[key](v[key]);
    if (value) out[FIELDS[key][0]] = value;
  }
  return out;
}

const decode = s => (s || '')
  .replace(/&#(x?)([0-9a-f]+);/gi, (m, x, n) => { try { return String.fromCodePoint(parseInt(n, x ? 16 : 10)); } catch { return m; } })
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// 원본 사이트 주소(Referer)를 붙여 사진을 받아옴
async function fetchImage(src, ref) {
  let url = new URL(src);
  if (!/^https?:$/.test(url.protocol)) fail('사진 주소가 올바르지 않아요');
  if (url.hostname.endsWith('hdslb.com')) url = new URL(url.href.split('@')[0]);
  for (const referer of [new URL(ref || src).origin + '/', null]) {
    const headers = { 'User-Agent': UA, Accept: 'image/webp,image/png,image/jpeg,image/gif' };
    if (referer) headers.Referer = referer;
    const r = await fetch(url, { headers });
    const type = (r.headers.get('content-type') || '').split(';')[0];
    if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) continue;
    const blob = new Blob([await r.arrayBuffer()], { type });
    if (blob.size > 5 * 1024 * 1024) fail('사진이 5MB보다 커요');
    return blob;
  }
  fail('사이트가 사진 접근을 막았어요');
}

async function upload(env, blob, mark) {
  const name = 'art-' + mark + '.' + blob.type.split('/')[1];
  const f = await notion(env, 'file_uploads', 'POST', { filename: name, content_type: blob.type });
  const form = new FormData();
  form.append('file', blob, name);
  const r = await fetch('https://api.notion.com/v1/file_uploads/' + f.id + '/send', {
    method: 'POST', body: form,
    headers: { Authorization: 'Bearer ' + env.NOTION_TOKEN.trim(), 'Notion-Version': VERSION },
  });
  if (!r.ok) fail('Notion 사진 업로드 실패: ' + (await r.json()).message, r.status);
  return { type: 'file_upload', file_upload: { id: f.id } };
}
const hash = t => { let h = 5381; for (const c of t) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };

// 유튜브, 빌리빌리: 영상 ID로 썸네일과 제목을 가져옴
async function video(link) {
  try {
    let u = new URL(link);
    if (u.hostname === 'b23.tv') u = new URL((await fetch(u, { headers: { 'User-Agent': UA } })).url);
    const host = u.hostname.replace(/^(www|m|music)\./, ''), part = u.pathname.split('/');
    if (host === 'youtu.be' || host === 'youtube.com') {
      const id = host === 'youtu.be' ? part[1] : u.searchParams.get('v') || (['shorts', 'live', 'embed'].includes(part[1]) && part[2]);
      if (!/^[\w-]{11}$/.test(id || '')) return null;
      const base = 'https://i.ytimg.com/vi/' + id + '/';
      const big = await fetch(base + 'maxresdefault.jpg', { method: 'HEAD' });
      const info = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://youtu.be/' + id));
      return { link, image: base + (big.ok ? 'maxresdefault.jpg' : 'hqdefault.jpg'), title: info.ok ? (await info.json()).title : '' };
    }
    const bv = u.hostname.endsWith('bilibili.com') && u.pathname.match(/BV[0-9A-Za-z]{10}/);
    if (bv) {
      const d = (await (await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + bv[0], { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' } })).json()).data;
      return { link, image: d.pic.replace(/^http:/, 'https:'), title: d.title };
    }
  } catch {}
  return null;
}

async function scrape(target) {
  const clip = await video(target);
  if (clip) return [clip];
  let url;
  try { url = new URL(target); } catch { fail('올바른 링크가 아니에요'); }
  if (!/^https?:$/.test(url.protocol)) fail('http(s) 링크만 가능해요');
  const blank = title => [{ link: url.href, image: '', title: title || '' }];
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' } }).catch(() => null);
  if (!res?.ok) return blank();
  const base = res.url || url.href;
  const buf = await res.arrayBuffer();
  const head = new TextDecoder().decode(buf.slice(0, 4096));
  const charset = ((res.headers.get('content-type') || '') + head).match(/charset=["']?([\w-]+)/i);
  let html;
  try { html = new TextDecoder(charset ? charset[1] : 'utf-8').decode(buf); }
  catch { html = new TextDecoder().decode(buf); }

  const abs = u => { try { const a = new URL(decode(u), base); return /^https?:$/.test(a.protocol) && a.href.length <= 2000 ? a.href : ''; } catch { return ''; } };
  const meta = {}, links = [], loose = [];
  let cur = null;
  await new HTMLRewriter()
    .on('meta', { element(e) { const k = e.getAttribute('property') || e.getAttribute('name'); if (k) meta[k] = decode(e.getAttribute('content')); } })
    .on('title', { text(t) { meta.title = (meta.title || '') + t.text; } })
    .on('a', {
      element(e) {
        const a = { link: abs(e.getAttribute('href') || ''), title: decode(e.getAttribute('title')), text: '', image: '' };
        cur = a; links.push(a);
        e.onEndTag(() => { cur = null; });
      },
      text(t) { if (cur) cur.text += t.text; },
    })
    .on('img', { element(e) {
      const set = (e.getAttribute('data-srcset') || e.getAttribute('srcset') || '').trim().split(/\s*,\s+/).pop().split(/\s+/)[0];
      const src = e.getAttribute('data-src') || e.getAttribute('data-original') || e.getAttribute('data-lazy-src') || set || e.getAttribute('src');
      const image = src && !src.startsWith('data:') ? abs(src) : '';
      const w = +e.getAttribute('width');
      if (!image || (w && w < 80) || /logo|icon|sprite|blank|spacer|\.svg/i.test(image)) return;
      const alt = decode(e.getAttribute('alt'));
      if (cur) { cur.image = cur.image || image; cur.alt = cur.alt || alt; }
      else loose.push({ image, title: alt, link: base });
    } })
    .transform(new Response(html)).text();

  const seen = new Set();
  let items = links.filter(a => a.image && a.link).map(a => ({
    image: a.image, link: a.link,
    title: a.alt || a.title || decode(a.text).replace(/\s+/g, ' '),
  }));
  if (!items.length) items = loose;
  const main = meta['og:image'] || meta['twitter:image'];
  if (!items.length && main) items = [{ image: abs(main), link: base, title: meta['og:title'] }];
  const result = items.filter(i => i.image && !seen.has(i.image) && seen.add(i.image))
    .slice(0, 60).map(i => ({ ...i, title: (i.title || decode(meta.title) || '제목 없음').slice(0, 200) }));
  return result.length ? result : blank(decode(meta['og:title'] || meta.title));
}

async function save(env, v) {
  const { link, image, file } = v;
  if (!/^https?:/.test(link) || !(file || /^https?:/.test(image))) fail('사진이 없어요. 사진을 직접 선택해 주세요');
  const s = await source(env);
  const mark = hash(file || image);
  const dup = await notion(env, 'data_sources/' + s.id + '/query', 'POST', { page_size: 100, filter: { property: 'URL', url: { equals: link } } });
  if (dup.results.some(p => p.cover?.external?.url === image || p.cover?.file?.url.includes('art-' + mark))) return { skipped: true };
  let pic, warn = false;
  try {
    pic = await upload(env, file ? await (await fetch(file)).blob() : await fetchImage(image, link), mark);
  } catch (e) {
    if (file) throw e;
    pic = { type: 'external', external: { url: image } };
    warn = true;
  }
  await notion(env, 'pages', 'POST', {
    parent: { type: 'data_source_id', data_source_id: s.id },
    cover: pic,
    properties: { ...toProps(s, v), URL: { url: link } },
    children: [{ object: 'block', type: 'image', image: pic }],
  });
  return { saved: true, warn };
}

async function list(env, cursor) {
  const s = await source(env);
  const d = await notion(env, 'data_sources/' + s.id + '/query', 'POST', {
    page_size: 30, start_cursor: cursor || undefined,
    sorts: [{ timestamp: 'created_time', direction: 'descending' }],
  });
  const read = p => {
    const item = { at: p.created_time, id: p.id, title: p.properties[s.title].title.map(t => t.plain_text).join(''), link: p.properties.URL.url, image: p.cover?.external?.url || p.cover?.file?.url };
    for (const [key, [name]] of Object.entries(FIELDS)) if (has(s, key)) {
      const x = p.properties[name];
      item[key] = key === 'rating' ? x.multi_select[0]?.name : key === 'keywords' ? x.multi_select.map(o => o.name)
        : key === 'memo' ? x.rich_text.map(t => t.plain_text).join('') : key === 'date' ? x.date?.start?.slice(0, 10) : x[x.type]?.name;
    }
    return item;
  };
  return { next: d.next_cursor, items: d.results.map(read) };
}

async function review(env, v) {
  const s = await source(env);
  if (!/^[0-9a-f-]{32,36}$/i.test(v.id)) fail('잘못된 항목이에요');
  const pic = v.file && await upload(env, await (await fetch(v.file)).blob(), hash(v.file));
  await notion(env, 'pages/' + v.id, 'PATCH', { properties: toProps(s, v), cover: pic || undefined });
  if (pic) await notion(env, 'blocks/' + v.id + '/children', 'PATCH', { children: [{ object: 'block', type: 'image', image: pic }] });
  return { saved: true };
}

const ICONS = { 192: 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAACcklEQVR42u3duQ1CQRBEwck/ETIgMDwMBDkgju2ekl4EPWX+Y26Xq/R2YwIBJIAEkACSABJAAkgASQAJIAEkgCSABJAAEkASQAJIAAkgASQBJIAEkACSABJAAkgASQAJIAEkgCSABJAAEkACSAJIAAkgAbSw5+P+XqYbaD4VQNDABNC/6WxjNNyQBNC5dOoZDToYARSjp8/QoIMRQHl6agwNOhjtBVSgJ93Q0MPQRkBlenINDToYLQJUryfO0NDDEEAAAURPpqGhh6FyQGv1RBgaehgCCCCA6Mk0NPQwBBBAANGTaWjoYQgggACiJ9MQQAAVAYIjzhBAAAEEEED0hBoCCKAKQECEGgIIIIAAAogGgOjZaAgggAACCCABRM9GQwABBBBAAAkggAACCCCAAAJIAAEEEEAAAQQQQAIIIIAAAggggAASQAABBBBAAAHkmWh6PFQPEEAAAQQQQN6NpwcgAQQQQAAB5BuJ9AAkgBjq1QMQQAABBBBDoXoAAqgOEENBegACqBEQQyl6bv4bTw9AAAHEUKae0wExdLgegABqB8TQ4dcJALTZ0PmnyQC001DEXWIAbTOUchSAAFoDaI+hoIuEAdpgKOsceYCKGSUeIhVQn6HQKwQDajKUe4JsQB2GovePBxTNqGD5EkCJhjpm7wEUxKhp8DZA5xsqW7sQ0LGMKneuBXQUo+KFywH9V9KGYbcA+jGjPZPuAvRVTDtn3AvoI5hMB5AAEkACSABJAAkgASSAJIAEkAASQBJAAkgACSAJIAEkgASQAJIAEkACSABJAAkgASSAJIAEkAASQBJAAkgACSABJAEkgASQtvUCbfOH3OOeBVAAAAAASUVORK5CYII=', 512: 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAIlElEQVR42u3VMQ0AIAxFwfo3ggOEsTEQaqAbG73kFDTpf7HGBKChcAIAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAAAXAFAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAFwBQABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQACgds9+4YAIAPy88tqAAIC5lwQEACy+HiAAYPH1AAEAu68ECAAYfTFAAMDuKwECAHZfCRAAMP0ygABg91ECBADTjwwgANh9lAABwPQjAwgAph8ZQAAw/cgAAoDpRwYQAEw/MoAAYPqRAQQA648GIACYfmQAAcD0IwMIANZfA0AAMP0yAAKA9dcABABMvwwgAFh/NAABwPQjAwgA1h8NQACw/mgAAoDpRwYQAKw/GoAAYP3RAAQA648GIACYfmQAAcD6owEIANYfDUAAsP5oAAKA9UcDEACsPxqAAGD90QAEAOuPBiAAWH80AAHAPKEBCID1Bw1AAKw/aAACYP1BAxAA6w8aIACuYP1BAwQA6w8aIABYf9AAAUAAQAAEAOsPGiAAWH/QAAHA+oMGCADWH7yqACAACAACgPVHAxAArD8agABg/dEABAABQAAQAKw/GoAAYP3RAARAAEAAEADrDxqAAFh/0AAEQABAABAA6w8agABYf9AABEAAQAAQAOsPGoAACAAIgABg/UEDBADrDxogAAgACIAAYP1BAwQAAQABEACsP2iAACAAIAACgPUHDRAABAAEQACw/qABAoAAgAAIgPUHNEAABAAEAAGw/qABCIAAgAAgAAIAAoAAWH/QAARAAEAAEADrDxqAAAgACAACIAAgAAiA9QcNQAAEAARAAFzB+oMGCAACAAIgAAgACIAAYP1BAwQAAQABEAAEAARAALD+oAECgACAAAgAAgACIAAC4JlBAATA+gMaIAACAAiAAAgAIAACYP0BDRAAAQDMiAAIAAgAAiAAIAAIgACAACAA1h80AAEQABAABEAAQAAQAAEAAUAABAAEAAGw/qABAoAAgAAIAAIAAiAACAAIgAAgACAAAoAAgAAIANYfNEAAEAAQAAEQAO8KAiAAAgAIgAAIACAAAiAAgAAIgAAAAiAAAgAIgAAIACAAAmD9AQ0QAAEAAUAABAAEAAEQABAABEAAQAAQAAEAAUAABAAEAAEQABAABEAAQAAEAAEAARAABAAEQAAQABAAAUAAQAAEAAEAARAABAAEQAAQABAAAUAAQAAEQAAAARAAAQAEQAAEABAAARAAQAAEQAMA6y8AAgAIgAAIACAAAiAAIAAIgACAACAAAgACgAAIAAgAAiAAIAAIgACAACAAGgDWHwEQABAABEAAQAAEAAEAARAABAAEQAAQABAAAUADwPoLAAIAAiAACAAIgAAgACAAAoAAgAAIgAYA1l8ABAAQAAEQAEAABEAAAAEQAAEABEAANACw/gIgACAACIAAgAAgABoA1h8BEAAQAARAAEAAEAABAAFAADQArD8CIAAgAAiAAIAACAAaANZfABAAEAABQABAAAQADQDrLwAIAAiAAKABYP0FAAEAARAABAAEQADQALD+AoAAgAAIABoA1l8ABAAQAAEQABAABEADwPojAAIAAoAAaABYfwRAAEAAEAANAOuPAAgACAACoAFg/REAAQABQAA0AKw/AiAAIAAIgAaA9RcABAAEQADQALD+AoAGgPUXAAQABEAA0ACw/gKAAIAACAAaANZfANAAsP4CgACAAAgAGoD1RwDQAKw/AoAAIAAIABqA9UcA0ACsPwIgAKYEAUAANACsPwKgAWD9EQANAOuPAAgACAACoAFg/READQDrjwBoAFh/BEADwPoLAAIAAiAAaABYfwFAA8D6CwAaANZfANAAsP4CgAZg/REANADrjwCgAVh/BAANwPojAGgA1h8BQAOw/ggAGoD1RwDQAKw/AoAGYP0RADQA648AoAFYfwQADcD6IwDIAKYfAUADsP4IABqA9UcA0ACsPwKADGD6EQA0AOsvAE6AEbT+CAAygOlHANAArD8CgAxg+hEANADrjwAgA5h+BAANwPojAMgAph8BQAYw/QgAGoD1RwCQAUw/AoAMYPoRAGQA048AIAOYfgQAGcD0IwDIAKYfAUAJ7D4IADJg+kEAUAK7DwKADJh+EACUwO6DAKAEdh8EADEw+iAAKIHdRwBADyw+AgB6YPERAJAEc48AQM82OCACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACACAADgBgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAgAC4AoAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAABQSF0ZG+crtYnVAAAAAElFTkSuQmCC' };
const MANIFEST = {
  name: '작품 수집함', short_name: '작품 수집함', start_url: '/', display: 'standalone', background_color: '#f7d6dc', theme_color: '#f7d6dc',
  icons: [192, 512].map(n => ({ src: '/icon-' + n + '.png', sizes: n + 'x' + n, type: 'image/png' })),
  share_target: { action: '/', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } },
};

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/manifest.json') return new Response(JSON.stringify(MANIFEST), { headers: { 'content-type': 'application/manifest+json' } });
    const icon = u.pathname.match(/^\/icon-(192|512)\.png$/);
    if (icon) return new Response(Uint8Array.from(atob(ICONS[icon[1]]), c => c.charCodeAt(0)), { headers: { 'content-type': 'image/png' } });
    if (!u.pathname.startsWith('/api/')) return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    try {
      if (!env.APP_KEY || !env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) fail('Secret 3개를 모두 등록해 주세요', 500);
      if (req.headers.get('x-key') !== encodeURIComponent(env.APP_KEY)) fail('비밀번호가 달라요. 주소 끝 #비밀번호 를 확인해 주세요', 401);
      if (u.pathname === '/api/video') return json({ item: await video(u.searchParams.get('url')) });
      if (u.pathname === '/api/image') {
        const blob = await fetchImage(u.searchParams.get('url'), u.searchParams.get('ref'));
        return new Response(blob, { headers: { 'content-type': blob.type } });
      }
      if (u.pathname === '/api/settings') {
        if (req.method === 'POST') {
          if (!env.SETTINGS) fail('설정 저장소가 없어요. wrangler.jsonc를 새 파일로 바꿔 배포해 주세요', 500);
          const words = (await req.json()).words.map(w => String(w).trim()).filter(Boolean).slice(0, 50);
          await env.SETTINGS.put('words', JSON.stringify(words));
          return json({ words });
        }
        return json({ words: (await env.SETTINGS?.get('words', 'json')) || [] });
      }
      if (u.pathname === '/api/options') return json(await options(env));
      if (u.pathname === '/api/scrape') return json({ items: await scrape(u.searchParams.get('url')) });
      if (u.pathname === '/api/items') return json(await list(env, u.searchParams.get('cursor')));
      if (u.pathname === '/api/save' && req.method === 'POST') return json(await save(env, await req.json()));
      if (u.pathname === '/api/review' && req.method === 'POST') return json(await review(env, await req.json()));
      return json({ error: '없는 주소예요' }, 404);
    } catch (e) {
      cache = undefined;
      return json({ error: e.message }, e.status || 500);
    }
  },
};

const PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="manifest" href="/manifest.json"><meta name="theme-color" content="#f7d6dc"><title>작품 수집함</title>
<style>
:root{color-scheme:light;--ink:#2f2a33;--bg:#f7d6dc;--ac:#f2a7b6;--l:#fbe8ec;--w:#fffdf9;--ln:#2f2a3328}
body{margin:0;padding:12px;background:var(--bg);color:var(--ink);font:15px/1.5 Pretendard,system-ui,sans-serif}
main{max-width:720px;margin:auto;background:var(--w);border:1px solid var(--ln);border-radius:18px;overflow:clip}
.tabs{display:flex;position:sticky;top:0;background:var(--w);border-bottom:1px solid var(--ln);z-index:2}
.tabs button{flex:1;border:0;border-bottom:3px solid transparent;border-radius:0;background:none;padding:12px;font-weight:600;color:#7b747f}
.tabs button.on{color:var(--ink);border-color:var(--ac)}
section,#msg{padding:14px}#msg{padding-block:4px}[hidden]{display:none!important}
input,textarea,select,button{font:inherit;color:inherit;background:var(--w);border:1px solid var(--ln);border-radius:12px;padding:9px 12px;box-sizing:border-box;max-width:100%}
button{cursor:pointer;background:var(--l);border-color:var(--ac);font-weight:600}
.bar{display:flex;gap:6px;margin-bottom:8px}.bar input{flex:1;min-width:0}
#grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:16px;padding:0 14px 14px}
figure{margin:0;background:var(--l);border-radius:18px;padding:12px;display:flex;flex-direction:column;gap:8px}
figure img{width:100%;aspect-ratio:4/5;object-fit:contain;background:var(--w);border-radius:12px}
figure input:not([type=checkbox]),figure select,figure textarea,.tw input:not([type=checkbox]),.tw select,.tw textarea{width:100%}
label{display:inline-block;margin-right:6px}a{color:inherit;overflow-wrap:anywhere;font-weight:700;text-decoration:none}
.tw{display:flex;gap:10px;padding:14px;border-bottom:1px solid var(--ln)}
.av{flex:none;width:40px;height:40px;border-radius:50%;background:var(--bg);display:grid;place-items:center}
.tb{flex:1;min-width:0}.tb p{white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 8px}
.tb img{display:block;max-width:100%;max-height:380px;border-radius:16px;border:1px solid var(--ln)}
.dim{color:#7b747f;font-size:13px}summary{cursor:pointer;color:#7b747f;margin-top:6px}
</style></head><body>
<main>
<nav class="tabs"><button id="t1" class="on">담기</button><button id="mine">타임라인</button><button id="set">설정</button></nav>
<div id="msg" role="status"></div>
<div id="vadd"><section><div class="bar"><input id="url" type="text" inputmode="url" placeholder="작품 링크 붙여넣기"><button id="load">불러오기</button></div><button id="all" hidden>선택한 작품 노션에 저장</button></section><div id="grid"></div></div>
<div id="vfeed" hidden><div id="feed"></div><section><button id="more" hidden>더 보기</button></section></div>
<section id="panel" hidden><div>제목에서 지울 텍스트 (한 줄에 하나)</div><textarea id="words" rows="4" style="width:100%"></textarea><button id="keep">설정 저장</button>
<p><button id="bm">작품 담기 버튼 만들기</button></p><textarea id="code" rows="4" style="width:100%" readonly hidden></textarea></section>
</main>
<script>
const $=id=>document.getElementById(id);
let found=[],next=null,opts=null,words=[];
let HASH=location.hash;
try{if(HASH)localStorage.setItem('art-key',HASH);else HASH=localStorage.getItem('art-key')||''}catch(e){}
const pick=t=>{const i=(t||'').indexOf('http');return i<0?'':t.slice(i).split(String.fromCharCode(10))[0].split(' ')[0]};
const keyHeader=()=>({'x-key':encodeURIComponent(decodeURIComponent(HASH.slice(1)))});
function clean(t){
  let s=t||'';
  words.forEach(w=>{let i;while((i=s.toLowerCase().indexOf(w.toLowerCase()))>=0)s=s.slice(0,i)+s.slice(i+w.length)});
  s=s.trim();while(s&&'-|·:–—'.includes(s.slice(-1)))s=s.slice(0,-1).trim();
  return s||t;
}
async function shrink(file){
  const b=await createImageBitmap(file),k=Math.min(1,1600/Math.max(b.width,b.height));
  const c=el('canvas',{width:Math.round(b.width*k),height:Math.round(b.height*k)});
  c.getContext('2d').drawImage(b,0,0,c.width,c.height);return c.toDataURL('image/jpeg',0.85);
}
const say=t=>$('msg').textContent=t;
async function api(path,body){
  const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'x-key':encodeURIComponent(decodeURIComponent(HASH.slice(1))),'content-type':'application/json'},body:body&&JSON.stringify(body)});
  const d=await r.json();if(!r.ok)throw new Error(d.error);return d;
}
const el=(tag,props)=>Object.assign(document.createElement(tag),props);
function card(it){
  const f=el('figure'),a=el('a',{href:it.link,target:'_blank',rel:'noopener',textContent:it.title});
  const img=el('img',{alt:it.title,referrerPolicy:'no-referrer'});
  img.onerror=async()=>{
    img.onerror=null;
    for(const u of [it.image,it.alt])if(u){
      const r=await fetch('/api/image?'+new URLSearchParams({url:u,ref:it.link}),{headers:keyHeader()});
      if(r.ok){img.src=URL.createObjectURL(await r.blob());it.image=u;return}
    }
    img.alt='사진을 불러오지 못했어요. 사진을 직접 선택해 주세요';
  };
  img.src=it.image||'';f.append(img,a);
  $('grid').append(f);return f;
}
async function run(btn,fn){btn.disabled=true;try{await fn()}catch(e){say(e.message)}btn.disabled=false}
$('load').onclick=()=>run($('load'),async()=>{
  say('불러오는 중…');$('grid').textContent='';$('more').hidden=true;$('all').hidden=true;
  found=(await api('scrape?url='+encodeURIComponent(pick($('url').value)||$('url').value.trim()))).items;
  await show();
});
function form(v,card){
  const box=el('div'),get={};
  const add=(name,node)=>{const w=el('div',{textContent:name});w.append(node);box.append(w);return node};
  const title=add('제목',el('input',{value:v.title||''}));get.title=()=>title.value;
  const names={rating:'별점',status:'시청 여부',select:'선택'};
  for(const k in names)if(opts[k]){
    const s=add(names[k],el('select'));s.add(new Option('없음',''));
    opts[k].forEach(n=>s.add(new Option(n,n)));s.value=v[k]||'';get[k]=()=>s.value;
  }
  if(opts.keywords){
    const d=el('details');d.append(el('summary',{textContent:'키워드'}));
    const checks=opts.keywords.map(n=>{const c=el('input',{type:'checkbox',value:n,checked:(v.keywords||[]).includes(n)}),l=el('label');l.append(c,n);d.append(l);return c});
    box.append(d);get.keywords=()=>checks.filter(c=>c.checked).map(c=>c.value);
  }
  if(opts.date){const i=add('시청일',el('input',{type:'date',value:v.date||''}));get.date=()=>i.value}
  if(opts.memo){const t=add('메모',el('textarea',{rows:3,maxLength:2000,value:v.memo||''}));get.memo=()=>t.value}
  const pick=add('사진 바꾸기',el('input',{type:'file',accept:'image/*'}));
  let data;
  pick.onchange=async()=>{if(pick.files[0]){data=await shrink(pick.files[0]);const img=card.querySelector('img');img.onerror=null;img.src=data}};
  get.file=()=>data;
  return {box:box,read:()=>Object.fromEntries(Object.keys(get).map(k=>[k,get[k]()]))};
}
async function show(){
  opts=await api('options');
  words=(await api('settings')).words;
  found.forEach(it=>{
    it.title=clean(it.title);
    const f=card(it),label=el('label',{textContent:' 저장'});
    it.box=el('input',{type:'checkbox',checked:true});label.prepend(it.box);
    it.form=form(it,f);f.append(it.form.box,label);
  });
  $('all').hidden=!found.length;
  say(found.some(i=>i.image)?found.length+'개를 찾았어요. 내용을 확인하고 저장하세요':'사진을 못 가져왔어요. 제목을 확인하고 「사진 바꾸기」로 사진이나 스크린샷을 골라 저장하세요');
}
function grab(base,hash){
  const meta=p=>{const m=document.querySelector('meta[property="'+p+'"]');return m?m.content:''};
  const h=document.querySelector('h1'),v=document.querySelector('video[poster]');
  const big=Array.from(document.images).sort((a,b)=>b.naturalWidth*b.naturalHeight-a.naturalWidth*a.naturalHeight)[0];
  const title=meta('og:title')||(h&&h.textContent.trim())||document.title;
  const src=meta('og:image')||(v&&v.poster)||(big&&(big.currentSrc||big.src))||'';
  const image=src?new URL(src,location.href).href:'';
  const other=(v&&v.poster)||(big&&(big.currentSrc||big.src))||'';
  location.href=base+'/?'+new URLSearchParams({title:title,link:location.href,image:image,alt:other})+hash;
}
$('bm').onclick=async()=>{
  const c=$('code');
  c.value='javascript:'+encodeURIComponent('('+grab+')('+JSON.stringify(location.origin)+','+JSON.stringify(HASH)+')');
  c.hidden=false;c.select();
  try{await navigator.clipboard.writeText(c.value);say('코드를 복사했어요. 즐겨찾기의 주소 칸에 붙여넣으세요')}
  catch(e){say('위 코드를 직접 복사해 즐겨찾기의 주소 칸에 붙여넣으세요')}
};
const q=new URLSearchParams(location.search);
if(q.has('link')){
  found=[{title:q.get('title'),link:q.get('link'),image:q.get('image'),alt:q.get('alt')}];
  api('video?url='+encodeURIComponent(found[0].link)).then(d=>{
    if(d.item){found[0].image=d.item.image;found[0].title=d.item.title||found[0].title}
    return show();
  }).catch(e=>say(e.message));
}
$('all').onclick=()=>run($('all'),async()=>{
  const picks=found.filter(i=>i.box.checked);let ok=0,skip=0,warn=0;
  for(const i of picks){
    say('저장 중 '+(ok+skip+1)+'/'+picks.length);
    const r=await api('save',Object.assign({link:i.link,image:i.image},i.form.read()));
    r.skipped?skip++:ok++;if(r.warn)warn++;i.box.checked=false;
  }
  say(ok+'개 저장, 중복 '+skip+'개 건너뜀'+(warn?'. 사진 '+warn+'개는 업로드가 안 됐어요. 저장한 작품에서 사진을 바꿔 주세요':''));
});
function tab(id){
  ['t1','mine','set'].forEach(t=>$(t).classList.toggle('on',t===id));
  $('vadd').hidden=id!=='t1';$('vfeed').hidden=id!=='mine';$('panel').hidden=id!=='set';say('');
}
function post(it){
  const art=el('article',{className:'tw'}),body=el('div',{className:'tb'});
  art.append(el('div',{className:'av',textContent:'🎀'}),body);
  const title=el('a',{target:'_blank',rel:'noopener'}),date=el('span',{className:'dim'}),memo=el('p'),tags=el('div',{className:'dim'});
  const img=el('img',{referrerPolicy:'no-referrer',loading:'lazy',hidden:!it.image});if(it.image)img.src=it.image;
  if(it.link)title.href=it.link;
  date.textContent=' · '+new Date(it.at).toLocaleDateString('ko-KR');
  const paint=v=>{title.textContent=v.title||'제목 없음';memo.textContent=v.memo||'';tags.textContent=[v.rating,v.status,v.select].concat(v.keywords||[]).filter(Boolean).join(' · ')};
  paint(it);
  const d=el('details'),fm=form(it,art),b=el('button',{textContent:'수정 저장'});
  d.append(el('summary',{textContent:'✎ 메모 · 별점 수정'}),fm.box,b);
  b.onclick=()=>run(b,async()=>{const v=fm.read();await api('review',Object.assign({id:it.id},v));paint(v);if(v.file)img.hidden=false;say('저장했어요')});
  body.append(title,date,memo,img,tags,d);$('feed').append(art);
}
async function mine(reset){
  if(reset){$('feed').textContent='';next=null;$('more').hidden=true}
  say('불러오는 중…');
  opts=await api('options');
  const d=await api('items'+(next?'?cursor='+next:''));
  d.items.forEach(post);
  next=d.next;$('more').hidden=!next;say(d.items.length?'':'저장한 작품이 아직 없어요');
}
$('t1').onclick=()=>tab('t1');
const sharedLink=pick(q.get('url'))||pick(q.get('text'));
if(!q.has('link')&&sharedLink){$('url').value=sharedLink;$('load').click()}
$('mine').onclick=()=>{tab('mine');run($('mine'),()=>mine(true))};
$('more').onclick=()=>run($('more'),()=>mine(false));
$('set').onclick=()=>{tab('set');run($('set'),async()=>{$('words').value=(await api('settings')).words.join(String.fromCharCode(10))})};
$('keep').onclick=()=>run($('keep'),async()=>{
  words=(await api('settings',{words:$('words').value.split(String.fromCharCode(10))})).words;
  say('설정을 저장했어요. 다음에 불러올 때부터 적용돼요');
});
</script></body></html>`;
