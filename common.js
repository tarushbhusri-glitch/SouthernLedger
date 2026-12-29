/* ===== shared client helpers ============================================ */
const $  = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => [...r.querySelectorAll(s)];
const el = (t, cls, txt) => { const e=document.createElement(t); if(cls)e.className=cls; if(txt!=null)e.textContent=txt; return e; };

/* The page's session token travels in the Authorization header, never in the URL. */
let AUTH_TOKEN = null;
function setAuthToken(t) { AUTH_TOKEN = t || null; }
function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  if (AUTH_TOKEN) h['Authorization'] = 'Bearer ' + AUTH_TOKEN;
  return h;
}

async function api(path, opts={}) {
  const r = await fetch(path, Object.assign({}, opts, { headers: authHeaders({'Content-Type':'application/json'}) }));
  const ct = r.headers.get('content-type')||'';
  const body = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error((body && body.error) || ('HTTP '+r.status));
  return body;
}
const post = (p, data) => api(p, { method:'POST', body: JSON.stringify(data) });

/* Download a file from an authenticated endpoint without putting the token in a link. */
async function download(path, filename) {
  const r = await fetch(path, { headers: authHeaders() });
  if (!r.ok) throw new Error(r.status === 429 ? 'Too many downloads — wait a minute.' : 'HTTP ' + r.status);
  const blob = await r.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}

/* Escape text before it goes into innerHTML. */
const escHTML = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

let toastTimer;
function toast(msg, isErr) {
  let t = $('#toast');
  if (!t) { t = el('div','toast'); t.id='toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(()=>t.className='toast', 2600);
}

const fmt = {
  n: (v, d=1) => (v==null||isNaN(v)) ? '—' : Number(v).toFixed(d),
  gold: (v) => (v==null) ? '—' : Number(v).toFixed(0)+'M',
  pct: (v, d=1) => (v==null) ? '—' : Number(v).toFixed(d)+'%',
  signed: (v, d=1) => (v==null) ? '—' : (v>0?'+':'')+Number(v).toFixed(d),
  clock: (ms) => {
    if (ms==null) return '—:—';
    const s = Math.max(0, Math.floor(ms/1000));
    return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');
  },
  ago: (t) => {
    const s = Math.floor((Date.now()-t)/1000);
    if (s<60) return s+'s ago';
    if (s<3600) return Math.floor(s/60)+'m ago';
    return Math.floor(s/3600)+'h ago';
  },
};

const deltaClass = (d, invert) => {
  if (Math.abs(d) < 0.05) return 'flat';
  return (invert ? d < 0 : d > 0) ? 'up' : 'down';
};

const PHASE_LABEL = {
  lobby:    'Awaiting the Council',
  decision: 'Decision Window Open',
  locked:   'Sliders Locked — Engine Running',
  results:  'Results Published',
  finished: 'Final Reckoning',
};

const SIGIL = `<svg class="sigil" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
  <circle cx="24" cy="24" r="12" stroke="#e8a13c" stroke-width="2.2"/>
  <path d="M24 4v8M24 36v8M4 24h8M36 24h8M10 10l5.7 5.7M32.3 32.3L38 38M38 10l-5.7 5.7M15.7 32.3L10 38"
        stroke="#e8a13c" stroke-width="2.2" stroke-linecap="round"/>
  <path d="M8 30c6 3 10 4 16 4s10-1 16-4" stroke="#b8402e" stroke-width="2.2" stroke-linecap="round"/>
</svg>`;

function masthead(title, sub, rightHTML) {
  return `<div class="masthead">
    <div class="brand">${SIGIL}<div><h1>${escHTML(title)}</h1><div class="sub">${escHTML(sub)}</div></div></div>
    <div class="row wrap-r" id="mast-right">${rightHTML||''}</div>
  </div>`;
}

/* poll(fn, ms) with graceful backoff on failure */
function poll(fn, ms=1500) {
  let fails = 0;
  const tick = async () => {
    try { await fn(); fails = 0; }
    catch (e) { fails++; if (fails===3) toast('Connection lost — retrying…', true); }
    setTimeout(tick, fails>3 ? Math.min(8000, ms*fails) : ms);
  };
  tick();
}
