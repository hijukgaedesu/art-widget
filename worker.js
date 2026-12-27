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

async function scrape(target) {
  let url;
  try { url = new URL(target); } catch { fail('올바른 링크가 아니에요'); }
  if (!/^https?:$/.test(url.protocol)) fail('http(s) 링크만 가능해요');
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ArtClipper/1.0)', Accept: 'text/html' } });
  if (!res.ok) fail('사이트가 접근을 거절했어요 (' + res.status + ')');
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
    .on('meta', { element(e) { const k = e.getAttribute('property'); if (k) meta[k] = decode(e.getAttribute('content')); } })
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
  if (!items.length && meta['og:image']) items = [{ image: abs(meta['og:image']), link: base, title: meta['og:title'] }];
  return items.filter(i => i.image && !seen.has(i.image) && seen.add(i.image))
    .slice(0, 60).map(i => ({ ...i, title: (i.title || decode(meta.title) || '제목 없음').slice(0, 200) }));
}

async function save(env, v) {
  const { link, image } = v;
  if (!/^https?:/.test(link) || !/^https?:/.test(image)) fail('저장할 수 없는 항목이에요');
  const s = await source(env);
  const dup = await notion(env, 'data_sources/' + s.id + '/query', 'POST', { page_size: 100, filter: { property: 'URL', url: { equals: link } } });
  if (dup.results.some(p => p.cover?.external?.url === image)) return { skipped: true };
  const pic = { type: 'external', external: { url: image } };
  await notion(env, 'pages', 'POST', {
    parent: { type: 'data_source_id', data_source_id: s.id },
    cover: pic,
    properties: { ...toProps(s, v), URL: { url: link } },
    children: [{ object: 'block', type: 'image', image: pic }],
  });
  return { saved: true };
}

async function list(env, cursor) {
  const s = await source(env);
  const d = await notion(env, 'data_sources/' + s.id + '/query', 'POST', {
    page_size: 30, start_cursor: cursor || undefined,
    sorts: [{ timestamp: 'created_time', direction: 'descending' }],
  });
  const read = p => {
    const item = { id: p.id, title: p.properties[s.title].title.map(t => t.plain_text).join(''), link: p.properties.URL.url, image: p.cover?.external?.url || p.cover?.file?.url };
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
  await notion(env, 'pages/' + v.id, 'PATCH', { properties: toProps(s, v) });
  return { saved: true };
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    try {
      if (!env.APP_KEY || !env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) fail('Secret 3개를 모두 등록해 주세요', 500);
      if (req.headers.get('x-key') !== encodeURIComponent(env.APP_KEY)) fail('비밀번호가 달라요. 주소 끝 #비밀번호 를 확인해 주세요', 401);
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

const PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>작품 수집함</title>
<style>
:root{color-scheme:light dark;--bg:#eef0f3;--card:#fff;--ink:#1d2433;--line:#c9ced8;--accent:#2f4bb5}
@media(prefers-color-scheme:dark){:root{--bg:#191c22;--card:#242933;--ink:#e8eaf0;--line:#3b4250;--accent:#93a8ff}}
body{margin:0;padding:14px;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,sans-serif}
input,textarea,select,button{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:7px;box-sizing:border-box}
button{cursor:pointer;border-color:var(--accent);color:var(--accent)}
.bar{display:flex;gap:6px;margin-bottom:8px}.bar input{flex:1;min-width:0}
#grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px;margin:12px 0}
figure input:not([type=checkbox]),figure select,figure textarea{width:100%}label{display:inline-block;margin-right:6px}
figure{margin:0;background:var(--card);padding:8px;border:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
img{width:100%;aspect-ratio:1;object-fit:contain}a{color:inherit;overflow-wrap:anywhere}
</style></head><body>
<div class="bar"><input id="url" type="url" placeholder="작품이 있는 페이지 링크 붙여넣기"><button id="load">불러오기</button></div>
<div class="bar"><button id="mine">저장한 작품</button><button id="bm">작품 담기 버튼 만들기</button><button id="all" hidden>선택한 작품 노션에 저장</button></div>
<textarea id="code" rows="3" style="width:100%" readonly hidden></textarea><div id="msg" role="status"></div><div id="grid"></div><button id="more" hidden>더 보기</button>
<script>
const $=id=>document.getElementById(id);
let found=[],next=null,opts=null;
const say=t=>$('msg').textContent=t;
async function api(path,body){
  const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'x-key':encodeURIComponent(decodeURIComponent(location.hash.slice(1))),'content-type':'application/json'},body:body&&JSON.stringify(body)});
  const d=await r.json();if(!r.ok)throw new Error(d.error);return d;
}
const el=(tag,props)=>Object.assign(document.createElement(tag),props);
function card(it){
  const f=el('figure'),a=el('a',{href:it.link,target:'_blank',rel:'noopener',textContent:it.title});
  f.append(el('img',{src:it.image||'',alt:it.title,referrerPolicy:'no-referrer',loading:'lazy'}),a);
  $('grid').append(f);return f;
}
async function run(btn,fn){btn.disabled=true;try{await fn()}catch(e){say(e.message)}btn.disabled=false}
$('load').onclick=()=>run($('load'),async()=>{
  say('불러오는 중…');$('grid').textContent='';$('more').hidden=true;$('all').hidden=true;
  found=(await api('scrape?url='+encodeURIComponent($('url').value.trim()))).items;
  await show();
});
function form(v){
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
  return {box:box,read:()=>Object.fromEntries(Object.keys(get).map(k=>[k,get[k]()]))};
}
async function show(){
  opts=await api('options');
  found.forEach(it=>{
    const f=card(it),label=el('label',{textContent:' 저장'});
    it.box=el('input',{type:'checkbox',checked:true});label.prepend(it.box);
    it.form=form(it);f.append(it.form.box,label);
  });
  $('all').hidden=!found.length;
  say(found.length?found.length+'개를 찾았어요. 내용을 확인하고 저장하세요':'작품을 찾지 못했어요. 담기 버튼을 사용해 보세요');
}
function grab(base,hash){
  const meta=p=>{const m=document.querySelector('meta[property="'+p+'"]');return m?m.content:''};
  const h=document.querySelector('h1'),v=document.querySelector('video[poster]');
  const big=Array.from(document.images).sort((a,b)=>b.naturalWidth*b.naturalHeight-a.naturalWidth*a.naturalHeight)[0];
  const title=meta('og:title')||(h&&h.textContent.trim())||document.title;
  const src=meta('og:image')||(v&&v.poster)||(big&&(big.currentSrc||big.src))||'';
  const image=src?new URL(src,location.href).href:'';
  location.href=base+'/?'+new URLSearchParams({title:title,link:location.href,image:image})+hash;
}
$('bm').onclick=async()=>{
  const c=$('code');
  c.value='javascript:'+encodeURIComponent('('+grab+')('+JSON.stringify(location.origin)+','+JSON.stringify(location.hash)+')');
  c.hidden=false;c.select();
  try{await navigator.clipboard.writeText(c.value);say('코드를 복사했어요. 즐겨찾기의 주소 칸에 붙여넣으세요')}
  catch(e){say('위 코드를 직접 복사해 즐겨찾기의 주소 칸에 붙여넣으세요')}
};
const q=new URLSearchParams(location.search);
if(q.has('link')){
  found=[{title:q.get('title'),link:q.get('link'),image:q.get('image')}];
  if(found[0].image)show().catch(e=>say(e.message))
  else say('이 페이지에서 작품 사진을 찾지 못했어요');
}
$('all').onclick=()=>run($('all'),async()=>{
  const picks=found.filter(i=>i.box.checked);let ok=0,skip=0;
  for(const i of picks){
    say('저장 중 '+(ok+skip+1)+'/'+picks.length);
    const r=await api('save',Object.assign({link:i.link,image:i.image},i.form.read()));
    r.skipped?skip++:ok++;i.box.checked=false;
  }
  say(ok+'개 저장, 중복 '+skip+'개 건너뜀');
});
async function mine(reset){
  if(reset){$('grid').textContent='';next=null;$('all').hidden=true}
  say('불러오는 중…');
  opts=await api('options');
  const d=await api('items'+(next?'?cursor='+next:''));
  d.items.forEach(it=>{
    const f=card(it),fm=form(it),b=el('button',{textContent:'수정 저장'});
    b.onclick=()=>run(b,async()=>{await api('review',Object.assign({id:it.id},fm.read()));say('저장했어요')});
    f.append(fm.box,b);
  });
  next=d.next;$('more').hidden=!next;say(d.items.length?'':'저장한 작품이 아직 없어요');
}
$('mine').onclick=()=>run($('mine'),()=>mine(true));
$('more').onclick=()=>run($('more'),()=>mine(false));
</script></body></html>`;
