'use strict';

/* ======================================================================
   Almacenamiento: usa Electron (window.api) si existe; si no, IndexedDB del
   navegador (mucho más espacio que localStorage, necesario por las imágenes).
   ====================================================================== */
const LS_KEY = 'mis-figuras-v1';
const idb = {
  db: null,
  open() {
    if (this.db) return this.db;
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open('mis-figuras', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  },
  get: (k) => idb.run('readonly', (s) => s.get(k)),
  set: (k, v) => idb.run('readwrite', (s) => s.put(v, k)),
  del: (k) => idb.run('readwrite', (s) => s.delete(k)),
};

/* ======================================================================
   Carpeta (Google Drive para escritorio u otra): los datos y las imágenes
   viven en una carpeta elegida por ti. En el navegador solo se recuerda
   CUÁL es la carpeta, nunca las imágenes.
     <carpeta>/mis-figuras.json
     <carpeta>/imagenes/<archivo>.jpg
   En el JSON, una imagen guardada en la carpeta se escribe como "img:<archivo>".
   ====================================================================== */
const DATA_FILE = 'mis-figuras.json';
const IMG_DIR = 'imagenes';
const folder = {
  handle: null,          // FileSystemDirectoryHandle
  imgDir: null,
  cache: new Map(),      // nombre de archivo -> blob: URL (solo en memoria)
  lastSeen: 0,           // lastModified del JSON que conocemos
  queue: Promise.resolve(),
  failed: false,
  supported: () => !window.api && 'showDirectoryPicker' in window,
  async permission(h, request) {
    const o = { mode: 'readwrite' };
    if ((await h.queryPermission(o)) === 'granted') return true;
    if (!request) return false;
    return (await h.requestPermission(o)) === 'granted';
  },
  // Lanza error si la carpeta no está disponible (p. ej. Google Drive cerrado)
  async open(h) {
    this.imgDir = await h.getDirectoryHandle(IMG_DIR, { create: true });
    this.handle = h;
  },
  async readData() {
    try {
      const file = await (await this.handle.getFileHandle(DATA_FILE)).getFile();
      this.lastSeen = file.lastModified;
      return JSON.parse(await file.text());
    } catch (e) {
      if (e.name === 'NotFoundError') return null;
      throw e;
    }
  },
  async write(dir, name, data) {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
    return fh;
  },
  async loadImages(data, onProgress) {
    const names = [...new Set(data.figures.flatMap((f) => (f.images || [f.image]).filter((x) => x && x.startsWith('img:')).map((x) => x.slice(4))))];
    let done = 0;
    const next = async () => {
      while (names.length) {
        const name = names.shift();
        if (!this.cache.has(name)) {
          try { this.cache.set(name, URL.createObjectURL(await (await this.imgDir.getFileHandle(name)).getFile())); }
          catch { this.cache.set(name, ''); }
        }
        onProgress && onProgress(++done);
      }
    };
    const total = names.length;
    await Promise.all([1, 2, 3, 4, 5, 6].map(next));
    return total;
  },
  // Pasa las imágenes nuevas (data:) a archivos y escribe el JSON
  async save(st) {
    for (const f of st.figures) {
      for (let i = 0; i < f.images.length; i++) {
        const src = f.images[i];
        if (!src.startsWith('data:')) continue;
        const blob = dataURLtoBlob(src);
        const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
        const name = `${f.id}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${ext}`;
        await this.write(this.imgDir, name, blob);
        this.cache.set(name, URL.createObjectURL(blob));
        f.images[i] = 'img:' + name;
      }
      f.image = f.images[0] || '';
    }
    const fh = await this.write(this.handle, DATA_FILE, JSON.stringify(st, null, 1));
    this.lastSeen = (await fh.getFile()).lastModified;
  },
  // Borra imágenes que ya no usa ninguna figura (solo si tienen más de 1 día,
  // por si otra PC acaba de añadirlas)
  async cleanup(st) {
    const used = new Set(st.figures.flatMap((f) => f.images).filter((x) => x.startsWith('img:')).map((x) => x.slice(4)));
    const dayAgo = Date.now() - 86400000;
    for await (const [name, h] of this.imgDir.entries()) {
      if (h.kind !== 'file' || used.has(name)) continue;
      try { if ((await h.getFile()).lastModified < dayAgo) await this.imgDir.removeEntry(name); } catch {}
    }
  },
  forgetImages() {
    this.cache.forEach((u) => u && URL.revokeObjectURL(u));
    this.cache.clear();
  },
};

function dataURLtoBlob(d) {
  const [head, body] = d.split(',');
  const mime = (head.match(/data:([^;,]+)/) || [])[1] || 'image/jpeg';
  if (!/;base64/.test(head)) return new Blob([decodeURIComponent(body)], { type: mime });
  const bin = atob(body);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
function blobToDataURL(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
}
// URL mostrable de una imagen (las de la carpeta se resuelven a blob: en memoria)
const U = (src) => (src && src.startsWith('img:') ? folder.cache.get(src.slice(4)) || '' : src || '');

const store = {
  async load() {
    if (window.api) return window.api.load();
    try {
      const data = await idb.get('state');
      if (data) return data;
    } catch (e) { console.warn('IndexedDB no disponible', e); }
    // Migración desde la versión anterior (localStorage)
    try { return JSON.parse(localStorage.getItem(LS_KEY)); } catch { return null; }
  },
  async save(data) {
    if (window.api) return window.api.save(data);
    if (folder.handle) {
      // Guardados en fila para no escribir dos veces a la vez
      folder.queue = folder.queue.then(() => folder.save(data)).then(() => {
        if (folder.failed) { folder.failed = false; toast('✓ Guardado en la carpeta de nuevo'); }
      }).catch((e) => {
        folder.failed = true;
        console.error(e);
        toast('⚠ No se pudo guardar en la carpeta. ¿Está abierto Google Drive?');
      });
      return folder.queue;
    }
    try { await idb.set('state', JSON.parse(JSON.stringify(data))); }
    catch (e) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(data)); }
      catch { toast('⚠ No se pudo guardar: ' + (e && e.message)); }
    }
  },
};

let state = { figures: [], settings: { currency: 'MXN' } };

// Cada figura guarda varias imágenes en `images`; `image` es siempre la principal (la primera)
function normalize(f) {
  if (!Array.isArray(f.images)) f.images = f.image ? [f.image] : [];
  f.images = f.images.filter(Boolean);
  f.image = f.images[0] || '';
  // Con desglose de costo, el precio es siempre el costo final probable
  const r = f.status !== 'owned' && f.cost && costRange(f.cost);
  if (r) f.price = r.prob;
  return f;
}
function loadState(data) {
  state = { figures: data.figures.map(normalize), settings: { currency: 'MXN', ...data.settings } };
}
let tab = 'owned';
let editingId = null;
let draftImages = [];

// `doc` cambia cuando la app se mueve a la ventana flotante (Picture-in-Picture)
let doc = document;
const $ = (s) => doc.querySelector(s);
const $$ = (s) => [...doc.querySelectorAll(s)];
function ask(msg, okText = 'Aceptar') {
  const dlg = $('#confirm');
  $('#confirm-msg').textContent = msg;
  $('#confirm-ok').textContent = okText;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function money(n) {
  const cur = state.settings.currency || 'MXN';
  try {
    const locale = { MXN: 'es-MX', USD: 'es-US', EUR: 'es-ES', JPY: 'ja-JP', COP: 'es-CO', ARS: 'es-AR', CLP: 'es-CL', PEN: 'es-PE', GBP: 'en-GB' }[cur] || 'es';
    const whole = ['JPY', 'CLP', 'COP'].includes(cur) || Number.isInteger(n || 0);
    return new Intl.NumberFormat(locale, { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }).format(n || 0);
  } catch { return '$' + (n || 0).toFixed(2); }
}
const remaining = (f) => Math.max(0, num(f.price) - num(f.paid));
const round2 = (n) => Math.round(n * 100) / 100;

// Costo estimado: precio base + envío (rango) + impuestos (% sobre base+envío, o monto fijo)
function costRange(c) {
  if (!c || !(num(c.base) > 0)) return null;
  const base = num(c.base);
  let a = num(c.shipMin), b = c.shipMax === '' || c.shipMax == null ? a : num(c.shipMax);
  if (b < a) [a, b] = [b, a];
  const tax = (ship) => (c.taxMode === 'amt' ? num(c.tax) : (base + ship) * num(c.tax) / 100);
  const min = round2(base + a + tax(a));
  const max = round2(base + b + tax(b));
  return { min, max, prob: round2((min + max) / 2) };
}
// Rango del costo total de una figura (si no hay desglose, min = max = precio)
function figRange(f) {
  const r = f.status !== 'owned' && costRange(f.cost);
  if (r) return r;
  const p = num(f.price);
  return { min: p, max: p, prob: p };
}
const moneyRange = (r) => (Math.abs(r.max - r.min) < 0.5 ? money(r.prob) : `${money(r.min)} – ${money(r.max)}`);

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
function fmtMonth(ym) {
  if (!ym) return '';
  const [y, m] = ym.split('-');
  return `${MONTHS[+m - 1] || ''} ${y}`;
}
function fmtDate(d) {
  if (!d) return '';
  const [y, m, dd] = d.split('-');
  return `${+dd} ${MONTHS[+m - 1]} ${y}`;
}
function daysUntil(d) {
  if (!d) return null;
  const t = new Date(d + 'T00:00:00');
  const now = new Date(); now.setHours(0, 0, 0, 0);
  return Math.round((t - now) / 86400000);
}
function dueLabel(f) {
  const n = daysUntil(f.dueDate);
  if (n === null) return { txt: '', cls: '' };
  if (n < 0) return { txt: `Vencido hace ${-n} d`, cls: 'late' };
  if (n === 0) return { txt: 'Vence hoy', cls: 'late' };
  if (n <= 7) return { txt: `Vence en ${n} d`, cls: 'soon' };
  return { txt: `Vence ${fmtDate(f.dueDate)}`, cls: '' };
}

function persist() {
  store.save(state);
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 2200);
}

/* ======================================================================
   Render
   ====================================================================== */
function render() {
  const counts = { owned: 0, preorder: 0, wish: 0 };
  state.figures.forEach((f) => counts[f.status]++);
  $('#c-owned').textContent = counts.owned;
  $('#c-preorder').textContent = counts.preorder;
  $('#c-wish').textContent = counts.wish;
  $('#c-money').textContent = state.figures.filter((f) => f.status !== 'wish' && remaining(f) > 0).length;

  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('#toolbar').hidden = tab === 'money' || tab === 'agenda';
  $('#fab').hidden = false;

  if (tab === 'money') return renderMoney();
  if (tab === 'agenda') return renderAgenda();
  renderGrid();
}

function filtered() {
  const q = $('#search').value.trim().toLowerCase();
  let list = state.figures.filter((f) => f.status === tab);
  if (q) list = list.filter((f) => [f.name, f.series, f.maker, f.store, f.notes].join(' ').toLowerCase().includes(q));
  const s = $('#sort').value;
  const by = {
    recent: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    name: (a, b) => a.name.localeCompare(b.name, 'es'),
    price: (a, b) => num(b.price) - num(a.price),
    date: (a, b) => (a.releaseDate || '9999').localeCompare(b.releaseDate || '9999'),
  }[s];
  return list.sort(by);
}

function thumbHTML(f) {
  return f.image
    ? `<img src="${esc(U(f.image))}" alt="">`
    : '<span>◆</span>';
}

function renderGrid() {
  const list = filtered();
  const view = $('#view');
  if (!list.length) {
    const msg = {
      owned: ['🏆', 'Aún no hay figuras compradas.'],
      preorder: ['⏳', 'No tienes pre-órdenes.'],
      wish: ['✨', 'Tu lista de deseos está vacía.'],
    }[tab];
    view.innerHTML = `<div class="empty"><span class="big">${msg[0]}</span>${$('#search').value ? 'Sin resultados.' : msg[1]}<br><span class="small">Pulsa ＋ para añadir una.</span></div>`;
    return;
  }

  const total = list.reduce((s, f) => s + num(f.price), 0);
  const totalLabel = { owned: 'Valor de la colección', preorder: 'Total en pre-órdenes', wish: 'Costaría todo' }[tab];

  view.innerHTML = `
    <div class="section-total"><span>${list.length} figura${list.length === 1 ? '' : 's'}</span><span>${totalLabel}: <b>${money(total)}</b></span></div>
    <div class="grid">${list.map(cardHTML).join('')}</div>`;
}

function cardHTML(f) {
  let badge = '';
  if (f.status === 'preorder') {
    const d = dueLabel(f);
    if (d.cls && remaining(f) > 0) badge = `<span class="badge ${d.cls === 'late' ? 'late' : 'due'}">${d.txt}</span>`;
    else if (f.releaseDate) badge = `<span class="badge pre">${fmtMonth(f.releaseDate)}</span>`;
  }
  const rest = f.status !== 'wish' && remaining(f) > 0 ? ` <span class="rest">· faltan ${money(remaining(f))}</span>` : '';
  const quick = {
    owned: '',
    preorder: `<div class="quick"><button data-act="arrived">✓ Llegó</button></div>`,
    wish: `<div class="quick"><button data-act="topre">Pre-ordenar</button><button data-act="tobuy">Comprada</button></div>`,
  }[f.status];

  return `
    <article class="card" data-id="${f.id}">
      <div class="thumb">${thumbHTML(f)}
        ${f.image ? '<button class="zoom" data-act="zoom" title="Ver imagen">⤢</button><button class="zoom z2" data-act="carousel" title="Carrusel de esta figura">🎠</button>' : ''}
        ${f.images.length > 1 ? `<span class="badge imgs" title="${f.images.length} imágenes">📷 ${f.images.length}</span>` : ''}
        ${f.exhibit === false ? '<span class="badge noshow" title="No se exhibe en la vitrina">oculta</span>' : ''}
        ${badge}
      </div>
      <div class="info">
        <div class="name">${esc(f.name)}</div>
        <div class="sub">${esc([f.series, f.maker].filter(Boolean).join(' · ') || f.store || '—')}</div>
        ${num(f.price) ? priceHTML(f, rest) : ''}
      </div>
      ${quick}
    </article>`;
}

function priceHTML(f, rest) {
  const r = figRange(f);
  const ranged = r.max - r.min >= 0.5;
  return `<div class="price">${ranged ? '≈ ' : ''}${money(f.price)}${rest}</div>${ranged ? `<div class="range">${money(r.min)} – ${money(r.max)}</div>` : ''}`;
}

function renderMoney() {
  const pending = state.figures
    .filter((f) => f.status !== 'wish' && remaining(f) > 0)
    .sort((a, b) => (a.dueDate || a.releaseDate || '9999').localeCompare(b.dueDate || b.releaseDate || '9999'));

  const totalPending = pending.reduce((s, f) => s + remaining(f), 0);
  const deposits = state.figures.filter((f) => f.status === 'preorder').reduce((s, f) => s + num(f.paid), 0);
  const wishTotal = state.figures.filter((f) => f.status === 'wish').reduce((s, f) => s + num(f.price), 0);
  const collection = state.figures.filter((f) => f.status === 'owned').reduce((s, f) => s + num(f.price), 0);

  const next = pending.find((f) => f.dueDate) || pending[0];
  let nextTxt = 'No tienes pagos pendientes 🎉';
  if (next) {
    const when = next.dueDate ? fmtDate(next.dueDate) : next.releaseDate ? `sale ${fmtMonth(next.releaseDate)}` : 'sin fecha';
    nextTxt = `Próximo: ${esc(next.name)} — ${money(remaining(next))} (${when})`;
  }

  const rows = pending.map((f) => {
    const pct = num(f.price) ? Math.min(100, (num(f.paid) / num(f.price)) * 100) : 0;
    const d = dueLabel(f);
    const when = d.txt
      ? `<span class="${d.cls}-txt">${d.txt}</span>`
      : f.releaseDate ? `Sale ${fmtMonth(f.releaseDate)}` : '';
    return `
      <div class="pay ${d.cls}" data-id="${f.id}">
        <div class="pthumb" data-act="zoom" style="${f.image ? `background-image:url('${esc(U(f.image)).replace(/'/g, '%27')}')` : ''}">${f.image ? '' : '◆'}</div>
        <div class="pbody">
          <div class="ptop"><span class="pname" data-act="edit">${esc(f.name)}</span><span class="prest">${money(remaining(f))}</span></div>
          <div class="bar"><i style="width:${pct}%"></i></div>
          <div class="pmeta"><span>Pagado ${money(f.paid)} de ${money(f.price)}</span><span>${when}</span></div>
          <div class="pactions">
            <input type="number" min="0" step="0.01" placeholder="Monto" data-role="amt" />
            <button data-act="abonar">Abonar</button>
            <button class="go" data-act="liquidar">Liquidar</button>
          </div>
        </div>
      </div>`;
  }).join('');

  $('#view').innerHTML = `
    <div class="summary">
      <div class="label">Dinero por pagar</div>
      <div class="amount">${money(totalPending)}</div>
      <div class="next">${nextTxt}</div>
    </div>
    <div class="stats">
      <div class="stat"><div class="l">Anticipos dados</div><div class="v">${money(deposits)}</div></div>
      <div class="stat"><div class="l">Colección</div><div class="v">${money(collection)}</div></div>
      <div class="stat"><div class="l">Deseadas</div><div class="v">${money(wishTotal)}</div></div>
    </div>
    ${pending.length ? `<h3 class="list-title">Pendientes (${pending.length})</h3>${rows}` : '<div class="empty"><span class="big">💸</span>Todo pagado.</div>'}`;
}

/* ======================================================================
   Agenda: línea de tiempo de gastos por mes (pre-órdenes y deseadas)
   ====================================================================== */
const MONTHS_LONG = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const ymNow = () => new Date().toISOString().slice(0, 7);
const ymAdd = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const ymLabel = (ym) => { const [y, m] = ym.split('-'); return `${MONTHS_LONG[+m - 1]} ${y}`; };
const agendaCfg = () => (state.settings.agenda ||= { preorder: true, wish: true });

// Qué se paga, cuánto (rango) y en qué mes
function agendaItems() {
  const cfg = agendaCfg();
  const now = ymNow();
  const items = [];
  for (const f of state.figures) {
    if (f.status === 'preorder' && cfg.preorder) {
      const r = figRange(f);
      const paid = num(f.paid);
      const amt = { min: Math.max(0, r.min - paid), prob: Math.max(0, r.prob - paid), max: Math.max(0, r.max - paid) };
      if (amt.max <= 0) continue; // ya pagada
      const when = f.dueDate ? f.dueDate.slice(0, 7) : f.releaseDate || '';
      items.push({ f, amt, when, why: f.dueDate ? `vence ${fmtDate(f.dueDate)}` : f.releaseDate ? `sale ${fmtMonth(f.releaseDate)}` : 'sin fecha' });
    } else if (f.status === 'wish' && cfg.wish) {
      const amt = figRange(f);
      items.push({ f, amt, when: f.releaseDate || '', why: f.releaseDate ? `sale ${fmtMonth(f.releaseDate)}` : 'sin fecha' });
    }
  }
  // Lo vencido o ya salido cuenta en el mes actual
  for (const it of items) { it.late = it.when && it.when < now; if (it.late) it.month = now; else it.month = it.when || 'none'; }
  return items;
}

function sumAmt(list) {
  return list.reduce((a, it) => ({ min: a.min + it.amt.min, prob: a.prob + it.amt.prob, max: a.max + it.amt.max }), { min: 0, prob: 0, max: 0 });
}

function renderAgenda() {
  const cfg = agendaCfg();
  const items = agendaItems();
  const now = ymNow();
  const dated = items.filter((it) => it.month !== 'none');
  const undated = items.filter((it) => it.month === 'none');
  const pre = sumAmt(items.filter((it) => it.f.status === 'preorder'));
  const wish = sumAmt(items.filter((it) => it.f.status === 'wish'));
  const total = sumAmt(items);

  // Meses desde el actual hasta el último con algo (máx. 36)
  const last = dated.reduce((m, it) => (it.month > m ? it.month : m), now);
  const months = [];
  for (let m = now; m <= last && months.length < 36; m = ymAdd(m, 1)) months.push(m);
  const byMonth = Object.fromEntries(months.map((m) => [m, dated.filter((it) => it.month === m)]));
  const peak = Math.max(1, ...months.map((m) => sumAmt(byMonth[m]).max));

  const bars = months.map((m) => {
    const list = byMonth[m];
    const p = sumAmt(list.filter((it) => it.f.status === 'preorder')).prob;
    const w = sumAmt(list.filter((it) => it.f.status === 'wish')).prob;
    const [y, mm] = m.split('-');
    return `<button class="abar ${list.length ? '' : 'empty'}" data-month="${m}" title="${ymLabel(m)}: ${money(p + w)}">
      <span class="abar-amt">${list.length ? shortMoney(p + w) : ''}</span>
      <span class="abar-col">
        <i class="w" style="height:${(w / peak) * 100}%"></i>
        <i class="p" style="height:${(p / peak) * 100}%"></i>
      </span>
      <span class="abar-lbl">${MONTHS[+mm - 1]}${mm === '01' || m === now ? `<br><small>${y}</small>` : ''}</span>
    </button>`;
  }).join('');

  let acc = 0;
  const section = (key, title, list) => {
    if (!list.length) return '';
    const s = sumAmt(list);
    acc += s.prob;
    const rows = list
      .sort((a, b) => (a.f.dueDate || a.f.releaseDate || '').localeCompare(b.f.dueDate || b.f.releaseDate || ''))
      .map((it) => `
        <div class="arow ${it.late ? 'late' : ''}" data-id="${it.f.id}">
          <div class="pthumb" data-act="carousel" title="Ver carrusel" style="${it.f.image ? `background-image:url('${esc(U(it.f.image)).replace(/'/g, '%27')}')` : ''}">${it.f.image ? '' : '◆'}</div>
          <div class="arow-body" data-act="edit">
            <div class="arow-name">${esc(it.f.name)}</div>
            <div class="arow-meta"><span class="dot ${it.f.status}"></span>${it.f.status === 'preorder' ? 'Pre-orden' : 'Deseada'} · ${it.late ? `<span class="late-txt">${it.f.status === 'preorder' ? 'atrasado' : 'ya salió'} (${esc(it.why)})</span>` : esc(it.why)}${it.f.status === 'preorder' && num(it.f.paid) ? ` · pagado ${money(it.f.paid)}` : ''}</div>
          </div>
          <div class="arow-amt"><b>${money(it.amt.prob)}</b>${it.amt.max - it.amt.min >= 0.5 ? `<small>${money(it.amt.min)} – ${money(it.amt.max)}</small>` : ''}</div>
        </div>`).join('');
    return `
      <section class="amonth" id="am-${key}">
        <div class="amonth-head">
          <h3>${title}</h3>
          <div class="amonth-tot"><b>${money(s.prob)}</b>${s.max - s.min >= 0.5 ? ` <small>(${money(s.min)} – ${money(s.max)})</small>` : ''}${key !== 'none' ? `<br><small>acumulado ${money(acc)}</small>` : ''}</div>
        </div>
        ${rows}
      </section>`;
  };

  const sections = months.map((m) => section(m, (m === now ? 'Este mes · ' : '') + ymLabel(m), byMonth[m])).join('') + section('none', 'Sin fecha de salida', undated);

  $('#view').innerHTML = `
    <div class="agenda-filters">
      <span class="muted small">Incluir:</span>
      <button class="show-chip ${cfg.preorder ? 'on' : ''}" data-list="preorder" data-agenda="preorder">Pre-orden</button>
      <button class="show-chip ${cfg.wish ? 'on' : ''}" data-list="wish" data-agenda="wish">Deseadas</button>
    </div>
    <div class="summary agenda-sum">
      <div class="label">Gasto estimado por venir</div>
      <div class="amount">${money(total.prob)}</div>
      <div class="next">${total.max - total.min >= 0.5 ? `Entre ${money(total.min)} y ${money(total.max)} según envío` : '&nbsp;'}</div>
    </div>
    <div class="stats two">
      <div class="stat"><div class="l"><span class="dot preorder"></span>Pre-órdenes por pagar</div><div class="v">${money(pre.prob)}</div></div>
      <div class="stat"><div class="l"><span class="dot wish"></span>Si compras las deseadas</div><div class="v">${money(wish.prob)}</div></div>
    </div>
    ${items.length ? `
      <div class="achart">${bars}</div>
      ${sections}` : `<div class="empty"><span class="big">📅</span>Nada pendiente en las listas elegidas.<br><span class="small">Ponle fecha de salida a tus pre-órdenes y deseadas para verlas aquí.</span></div>`}`;
}

// $12,300 → $12.3k para la gráfica
function shortMoney(n) {
  const sym = money(0).replace(/[\d.,\s]/g, '') || '$';
  if (n >= 1e6) return sym + (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return sym + (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return sym + Math.round(n);
}

/* ======================================================================
   Acciones
   ====================================================================== */
const byId = (id) => state.figures.find((f) => f.id === id);

$('#view').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-agenda]');
  if (chip) {
    const cfg = agendaCfg();
    cfg[chip.dataset.agenda] = !cfg[chip.dataset.agenda];
    persist(); render();
    return;
  }
  const bar = e.target.closest('.abar');
  if (bar) { const el = $('#am-' + bar.dataset.month); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  const host = e.target.closest('[data-id]');
  if (!host) return;
  const f = byId(host.dataset.id);
  if (!f) return;
  const act = e.target.closest('[data-act]')?.dataset.act;

  if (act === 'zoom') { if (f.image) openViewer(f); return; }
  if (act === 'carousel') { if (f.image) openShow(f.id, { single: true }); return; }
  if (act === 'arrived') {
    f.status = 'owned';
    f.arrivedAt = Date.now();
    persist(); render();
    toast(remaining(f) > 0 ? `¡${f.name} llegó! (aún debes ${money(remaining(f))})` : `¡${f.name} añadida a tu colección!`);
    return;
  }
  if (act === 'topre') { f.status = 'preorder'; persist(); render(); openForm(f); toast('Movida a pre-orden'); return; }
  if (act === 'tobuy') { f.status = 'owned'; if (!num(f.paid)) f.paid = f.price; persist(); render(); toast('¡Añadida a compradas!'); return; }
  if (act === 'abonar') {
    const inp = host.querySelector('[data-role="amt"]');
    const amt = num(inp.value);
    if (amt <= 0) { inp.focus(); return; }
    f.paid = Math.min(num(f.price), num(f.paid) + amt);
    (f.payments ||= []).push({ amount: amt, date: new Date().toISOString().slice(0, 10) });
    persist(); render();
    toast(`Abonaste ${money(amt)} a ${f.name}`);
    return;
  }
  if (act === 'liquidar') {
    const amt = remaining(f);
    f.paid = num(f.price);
    (f.payments ||= []).push({ amount: amt, date: new Date().toISOString().slice(0, 10) });
    persist(); render();
    toast(`${f.name} liquidada ✓`);
    return;
  }
  if (act === 'edit' || host.classList.contains('card')) {
    if (e.target.closest('input')) return;
    openForm(f);
  }
});

// Imagen rota (URL caída) → icono de reemplazo
$('#view').addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG') e.target.replaceWith(Object.assign(document.createElement('span'), { textContent: '◆' }));
}, true);

$('#view').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('[data-role="amt"]')) {
    e.target.closest('.pay').querySelector('[data-act="abonar"]').click();
  }
});

$$('.tab').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; render(); }));
$('#search').addEventListener('input', render);
$('#sort').addEventListener('change', render);
$('#fab').addEventListener('click', () => openForm(null));

/* ---------- Visor ---------- */
let viewerId = null;
let viewerIdx = 0;
function viewerShow() {
  const f = byId(viewerId);
  const n = f.images.length;
  $('#viewer-img').src = U(f.images[viewerIdx % n]);
  $('#viewer-cap').textContent = f.name + (n > 1 ? `  ·  ${(viewerIdx % n) + 1}/${n}` : '');
}
function openViewer(f) {
  viewerId = f.id;
  viewerIdx = 0;
  viewerShow();
  $('#viewer').showModal();
}
$('#viewer').addEventListener('click', (e) => {
  // Clic en la imagen: siguiente imagen de la figura (si tiene varias); fuera: cerrar
  if (e.target.id === 'viewer-img' && byId(viewerId).images.length > 1) { viewerIdx++; viewerShow(); return; }
  $('#viewer').close();
});
$('#viewer-show').addEventListener('click', (e) => { e.stopPropagation(); $('#viewer').close(); openShow(viewerId); });
$('#viewer-carousel').addEventListener('click', (e) => { e.stopPropagation(); $('#viewer').close(); openShow(viewerId, { single: true }); });

/* ======================================================================
   Formulario
   ====================================================================== */
const form = $('#form');
const F = (id) => $('#f-' + id);

function renderGallery() {
  const main = draftImages[0];
  const img = $('#img-preview');
  img.hidden = !main;
  $('#dz-hint').hidden = !!main;
  if (main) img.src = U(main); else img.removeAttribute('src');
  const g = $('#gallery');
  g.hidden = !draftImages.length;
  g.innerHTML = draftImages.map((src, i) => `
    <div class="gthumb ${i === 0 ? 'main' : ''}" data-i="${i}" title="${i === 0 ? 'Imagen principal' : 'Clic para hacerla principal'}">
      <img src="${esc(U(src))}" alt="" />
      ${i === 0 ? '<span class="gstar">★</span>' : ''}
      <button type="button" class="gdel" data-del="${i}" title="Quitar">✕</button>
    </div>`).join('') + '<button type="button" class="gadd" id="gadd" title="Añadir más imágenes">＋</button>';
}
function addImage(src) {
  if (!src || draftImages.includes(src)) return;
  draftImages.push(src);
  renderGallery();
}
$('#gallery').addEventListener('click', (e) => {
  const del = e.target.closest('[data-del]');
  if (del) { draftImages.splice(+del.dataset.del, 1); renderGallery(); return; }
  if (e.target.closest('#gadd')) { $('#file').click(); return; }
  const t = e.target.closest('.gthumb');
  if (t && +t.dataset.i > 0) {
    const [x] = draftImages.splice(+t.dataset.i, 1);
    draftImages.unshift(x);
    renderGallery();
  }
});

function readCost() {
  return {
    base: F('base').value === '' ? '' : num(F('base').value),
    shipMin: F('shipmin').value === '' ? '' : num(F('shipmin').value),
    shipMax: F('shipmax').value === '' ? '' : num(F('shipmax').value),
    tax: F('tax').value === '' ? '' : num(F('tax').value),
    taxMode: F('taxmode').value,
  };
}
// Recalcula el costo final probable mientras escribes
function syncCost() {
  const s = F('status').value;
  const r = s !== 'owned' && costRange(readCost());
  const out = $('#cost-out');
  F('price').readOnly = !!r;
  F('price').classList.toggle('auto', !!r);
  $('#price-label').textContent = r ? 'Costo final probable' : 'Precio total';
  if (r) {
    F('price').value = r.prob;
    out.innerHTML = `Costo final probable: <b>${money(r.prob)}</b>` + (r.max - r.min >= 0.5 ? `<br><span class="muted">entre ${money(r.min)} y ${money(r.max)}</span>` : '');
  } else {
    out.innerHTML = '<span class="muted">Escribe el precio base para calcular el costo final.</span>';
  }
}
function syncStatusFields() {
  const s = F('status').value;
  $('#w-dates').hidden = s === 'owned';
  $('#w-due').hidden = s !== 'preorder';
  $('#w-paid').hidden = s === 'wish';
  $('#w-cost').hidden = s === 'owned';
  syncCost();
}
['base', 'shipmin', 'shipmax', 'tax'].forEach((k) => F(k).addEventListener('input', syncCost));
F('taxmode').addEventListener('change', syncCost);

function openForm(f) {
  editingId = f ? f.id : null;
  form.reset();
  $('#modal-title').textContent = f ? 'Editar figura' : 'Nueva figura';
  $('#btn-delete').hidden = !f;
  const d = f || { status: tab === 'money' || tab === 'agenda' ? 'preorder' : tab };
  F('name').value = d.name || '';
  F('series').value = d.series || '';
  F('maker').value = d.maker || '';
  F('status').value = d.status;
  F('store').value = d.store || '';
  F('price').value = d.price ?? '';
  F('paid').value = d.paid ?? '';
  F('release').value = d.releaseDate || '';
  F('due').value = d.dueDate || '';
  F('notes').value = d.notes || '';
  const c = d.cost || {};
  F('base').value = c.base ?? '';
  F('shipmin').value = c.shipMin ?? '';
  F('shipmax').value = c.shipMax ?? '';
  F('tax').value = c.tax ?? '';
  F('taxmode').value = c.taxMode || state.settings.taxMode || 'pct';
  F('imgurl').value = '';
  F('exhibit').checked = d.exhibit !== false;
  draftImages = [...(d.images || [])];
  renderGallery();
  syncStatusFields();
  $('#modal').showModal();
  setTimeout(() => F('name').focus(), 30);
}

F('status').addEventListener('change', syncStatusFields);

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = F('name').value.trim();
  if (!name) { F('name').focus(); return; }
  const status = F('status').value;
  let paid = num(F('paid').value);
  const prev = editingId ? byId(editingId) : null;
  const cost = status === 'owned' ? prev?.cost : readCost();
  const r = status !== 'owned' && costRange(cost);
  const price = r ? r.prob : num(F('price').value);
  if (status !== 'owned') state.settings.taxMode = F('taxmode').value; // recuerda % o $
  // Si es comprada y no indicaste cuánto pagaste, se asume pagada completa
  if (status === 'owned' && F('paid').value === '') paid = price;

  const data = {
    name,
    series: F('series').value.trim(),
    maker: F('maker').value.trim(),
    status,
    store: F('store').value.trim(),
    price,
    paid: status === 'wish' ? 0 : Math.min(paid, price || paid),
    releaseDate: status === 'owned' ? prev?.releaseDate || '' : F('release').value,
    dueDate: status === 'preorder' ? F('due').value : prev?.dueDate || '',
    cost: cost && costRange(cost) ? cost : undefined,
    notes: F('notes').value.trim(),
    images: [...draftImages],
    image: draftImages[0] || '',
    exhibit: F('exhibit').checked,
  };
  // Si escribiste una URL pero no pulsaste "Añadir", se añade igual
  const pendingUrl = F('imgurl').value.trim();
  if (/^https?:\/\/.+/.test(pendingUrl) && !data.images.includes(pendingUrl)) { data.images.push(pendingUrl); data.image = data.images[0]; }

  if (editingId) Object.assign(byId(editingId), data);
  else state.figures.push({ id: uid(), createdAt: Date.now(), ...data });

  persist();
  $('#modal').close();
  if (tab !== 'money' && tab !== 'agenda') tab = status;
  render();
  toast(editingId ? 'Cambios guardados' : 'Figura añadida');
});

const closeModal = () => $('#modal').close();
$('#btn-cancel').addEventListener('click', closeModal);
$('#modal-x').addEventListener('click', closeModal);
$('#btn-delete').addEventListener('click', async () => {
  const f = byId(editingId);
  if (!f || !(await ask(`¿Eliminar "${f.name}"?`, 'Eliminar'))) return;
  state.figures = state.figures.filter((x) => x.id !== editingId);
  persist(); closeModal(); render();
  toast('Figura eliminada');
});

/* ---------- Imagen: clic, arrastrar, pegar o URL ---------- */
function fileToDataURL(file, max = 700) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.86));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
async function takeFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  try { addImage(await fileToDataURL(file)); }
  catch { toast('No se pudo leer la imagen'); }
}
async function takeFiles(files) {
  for (const f of files) await takeFile(f);
}

const dz = $('#dropzone');
dz.addEventListener('click', () => $('#file').click());
dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#file').click(); } });
$('#file').addEventListener('change', async (e) => { const files = [...e.target.files]; e.target.value = ''; await takeFiles(files); });
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove('over')));
dz.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length) return takeFiles([...e.dataTransfer.files]);
  const url = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (/^https?:\/\//.test(url)) addImage(url.trim());
});
function addUrl() {
  const v = F('imgurl').value.trim();
  if (!/^https?:\/\/.+/.test(v)) { F('imgurl').focus(); return; }
  addImage(v);
  F('imgurl').value = '';
}
$('#btn-addurl').addEventListener('click', addUrl);
F('imgurl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addUrl(); } });
function wireDocument(d) {
  d.addEventListener('keydown', (e) => showKeys(e));
  d.addEventListener('paste', (e) => {
    if (!$('#modal').open) return;
    const items = [...e.clipboardData.items].filter((i) => i.type.startsWith('image/'));
    if (items.length) { e.preventDefault(); takeFiles(items.map((i) => i.getAsFile())); }
  });
  // Evita que soltar una imagen fuera de la zona abra el archivo en la ventana
  d.addEventListener('dragover', (e) => e.preventDefault());
  d.addEventListener('drop', (e) => e.preventDefault());
}
wireDocument(document);

/* ======================================================================
   Ventana: siempre encima, minimizar, cerrar, opacidad
   ====================================================================== */
async function initWindow() {
  const pin = $('#btn-pin');
  if (!window.api) {
    // En navegador: sin minimizar/cerrar/opacidad; el 📌 abre la ventana flotante
    ['#btn-min', '#btn-close', '#w-opacity'].forEach((s) => ($(s).hidden = true));
    initFloating(pin);
    return;
  }
  const setPinUI = (on) => {
    pin.classList.toggle('on', on);
    pin.title = on ? 'Siempre encima: ACTIVADO (clic para desactivar)' : 'Siempre encima: desactivado';
  };
  setPinUI(await window.api.getPin());
  pin.addEventListener('click', async () => {
    const on = await window.api.setPin(!pin.classList.contains('on'));
    setPinUI(on);
    toast(on ? '📌 Siempre encima activado' : 'Siempre encima desactivado');
  });
  $('#btn-min').addEventListener('click', () => window.api.minimize());
  $('#btn-close').addEventListener('click', async () => { await store.save(state); window.api.close(); });

  const op = Math.round((await window.api.getOpacity()) * 100);
  $('#s-opacity').value = op;
  $('#s-op-val').textContent = op + '%';
  $('#s-opacity').addEventListener('input', (e) => {
    $('#s-op-val').textContent = e.target.value + '%';
    window.api.setOpacity(e.target.value / 100);
  });
}

/* ---------- Navegador: ventana flotante siempre encima (Chrome/Edge) ---------- */
let pipWin = null;
function initFloating(pin) {
  pin.title = 'Abrir en ventana flotante (siempre encima)';
  pin.addEventListener('click', () => {
    if (pipWin) return pipWin.close();
    if (!('documentPictureInPicture' in window)) {
      toast('La ventana flotante solo funciona en Chrome o Edge');
      return;
    }
    openFloating().catch((e) => toast('No se pudo abrir: ' + e.message));
  });
  $('#btn-back').addEventListener('click', () => pipWin && pipWin.close());
}

async function openFloating() {
  const pip = await documentPictureInPicture.requestWindow({ width: 420, height: 680 });
  pipWin = pip;
  // Copiar estilos
  for (const sheet of document.styleSheets) {
    const style = pip.document.createElement('style');
    style.textContent = [...sheet.cssRules].map((r) => r.cssText).join('\n');
    pip.document.head.append(style);
  }
  pip.document.title = 'Mis Figuras';
  pip.document.documentElement.lang = 'es';
  wireDocument(pip.document);

  const app = [...document.body.children].filter((el) => el.id !== 'parked' && el.tagName !== 'SCRIPT');
  app.forEach((el) => pip.document.body.append(el));
  doc = pip.document;
  document.body.classList.add('is-parked');
  $('#btn-pin').classList.add('on');
  $('#btn-pin').title = 'Volver a la pestaña';

  pip.addEventListener('pagehide', () => {
    [...pip.document.querySelectorAll('dialog[open]')].forEach((d) => d.close());
    const parked = document.getElementById('parked');
    app.forEach((el) => document.body.insertBefore(el, parked));
    doc = document;
    pipWin = null;
    document.body.classList.remove('is-parked');
    $('#btn-pin').classList.remove('on');
    $('#btn-pin').title = 'Abrir en ventana flotante (siempre encima)';
  });
}

/* ======================================================================
   Vitrina: presentación de figuras en grande que cambia sola
   ====================================================================== */
const STATUS_TXT = { owned: 'En mi colección', preorder: 'Pre-orden', wish: 'Deseada' };
// ptr: por figura, qué imagen toca la próxima vez que aparezca
const show = { list: [], i: 0, timer: null, idleTimer: null, playing: true, front: 'a', ptr: {}, cur: null };
const ALL_LISTS = ['owned', 'preorder', 'wish'];
function showCfg() {
  const cfg = (state.settings.show ||= { speed: 8, shuffle: false, info: true, fit: 'cover' });
  if (!Array.isArray(cfg.lists)) cfg.lists = !cfg.filter || cfg.filter === 'all' ? [...ALL_LISTS] : [cfg.filter];
  delete cfg.filter;
  cfg.fit ||= 'cover';
  return cfg;
}
const exhibitable = (f) => f.image && f.exhibit !== false;
function syncShowUI() {
  const cfg = showCfg();
  $$('.show-chip').forEach((b) => b.classList.toggle('on', cfg.lists.includes(b.dataset.list)));
  $('#show-speed').value = String(cfg.speed);
  $('#show-shuffle').classList.toggle('on', !!cfg.shuffle);
  $('#show').classList.toggle('no-info', cfg.info === false);
  $('#show').classList.toggle('fit-contain', cfg.fit === 'contain');
  $('#show-fit').classList.toggle('on', cfg.fit === 'contain');
}

function showBuildList(keepId) {
  const cfg = showCfg();
  let list = state.figures.filter((f) => exhibitable(f) && cfg.lists.includes(f.status));
  if (cfg.shuffle) {
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  } else {
    const order = { owned: 0, preorder: 1, wish: 2 };
    list.sort((a, b) => order[a.status] - order[b.status] || (b.createdAt || 0) - (a.createdAt || 0));
  }
  show.list = list;
  const k = keepId ? list.findIndex((f) => f.id === keepId) : -1;
  show.i = k >= 0 ? k : 0;
}

// opts.single: carrusel solo con las imágenes de esa figura
function openShow(startId, opts = {}) {
  const cfg = showCfg();
  show.single = null;
  if (opts.single) {
    const f = byId(startId);
    if (!f || !f.image) { toast('Esa figura no tiene imágenes'); return; }
    show.single = f.id;
    show.list = [f];
    show.i = 0;
    show.ptr[f.id] = viewerId === f.id ? viewerIdx : 0;
    syncShowUI();
    $('#show').classList.add('single');
    $('#show-a').className = 'show-img';
    $('#show-b').className = 'show-img';
    $('#show').hidden = false;
    show.playing = true;
    showPoke();
    showGo(0, true);
    return;
  }
  $('#show').classList.remove('single');
  // Si pides empezar en una figura de una lista que no estás exhibiendo, se añade esa lista
  const start = startId && byId(startId);
  if (start && !cfg.lists.includes(start.status)) { cfg.lists.push(start.status); persist(); }
  showBuildList(startId);
  if (!show.list.length) {
    // Si las listas elegidas no tienen figuras exhibibles, intenta con todas
    if (state.figures.some(exhibitable)) { cfg.lists = [...ALL_LISTS]; persist(); showBuildList(startId); }
    else { toast('Añade imágenes a tus figuras para usar la vitrina'); return; }
  }
  if (start && exhibitable(start)) show.ptr[start.id] = viewerId === start.id ? viewerIdx : 0;
  syncShowUI();
  $('#show-a').className = 'show-img';
  $('#show-b').className = 'show-img';
  $('#show').hidden = false;
  show.playing = true;
  showPoke();
  showGo(show.i, true);
}

function closeShow() {
  show.single = null;
  $('#show').classList.remove('single');
  clearTimeout(show.timer);
  clearTimeout(show.idleTimer);
  $('#show').hidden = true;
  if (doc.fullscreenElement) doc.exitFullscreen().catch(() => {});
}

function showGo(i, first) {
  const n = show.list.length;
  if (!n) return closeShow();
  show.i = ((i % n) + n) % n;
  const f = show.list[show.i];
  const dur = showCfg().speed;
  // Cada vez que la figura vuelve a pasar, muestra su siguiente imagen
  const imgs = f.images;
  const k = (show.ptr[f.id] || 0) % imgs.length;
  show.ptr[f.id] = k + 1;
  const src = U(imgs[k]);
  show.cur = { id: f.id, k };

  // Crossfade entre dos <img>
  const cur = $('#show-' + show.front);
  const nextKey = first ? show.front : show.front === 'a' ? 'b' : 'a';
  const nxt = $('#show-' + nextKey);
  nxt.style.setProperty('--dur', dur + 1 + 's');
  const swap = () => {
    if (!first) cur.classList.remove('active');
    nxt.classList.remove('active');
    void nxt.offsetWidth; // reinicia la animación
    nxt.classList.add('active');
    show.front = nextKey;
  };
  if (nxt.getAttribute('src') === src && nxt.complete) swap();
  else { nxt.onload = nxt.onerror = () => { nxt.onload = nxt.onerror = null; swap(); }; nxt.src = src; }

  $('#show-bg').style.backgroundImage = `url("${src.replace(/"/g, '%22')}")`;
  $('#show-dots').innerHTML = imgs.length > 1 ? imgs.map((_, j) => `<i class="${j === k ? 'on' : ''}"></i>`).join('') : '';
  const pill = $('#show-pill');
  pill.textContent = STATUS_TXT[f.status] + (f.status === 'preorder' && f.releaseDate ? ' · ' + fmtMonth(f.releaseDate) : '');
  pill.className = 'show-pill ' + f.status;
  $('#show-name').textContent = f.name;
  $('#show-sub').textContent = [f.series, f.maker].filter(Boolean).join(' · ');
  const cap = $('#show-cap');
  cap.classList.remove('anim'); void cap.offsetWidth; cap.classList.add('anim');
  $('#show-count').textContent = show.single ? `Imagen ${k + 1} / ${imgs.length}` : `${show.i + 1} / ${n}`;

  // Precarga la siguiente
  const pre = show.list[(show.i + 1) % n];
  if (pre) new Image().src = U(pre.images[(show.ptr[pre.id] || 0) % pre.images.length]);

  showSchedule();
}

function showSchedule() {
  clearTimeout(show.timer);
  const bar = $('#show-bar');
  bar.style.transition = 'none';
  bar.style.width = '0';
  $('#show-play').textContent = show.playing ? '❚❚' : '▶';
  const only = show.list.length === 1 ? show.list[0] : null;
  if (!show.playing || (only && only.images.length < 2)) return;
  const ms = showCfg().speed * 1000;
  void bar.offsetWidth;
  bar.style.transition = `width ${ms}ms linear`;
  bar.style.width = '100%';
  show.timer = setTimeout(() => showGo(show.i + 1), ms);
}

function showToggle() { show.playing = !show.playing; showSchedule(); showPoke(); }

// Oculta controles tras 2.5 s sin mover el ratón
function showPoke() {
  const el = $('#show');
  el.classList.remove('idle');
  clearTimeout(show.idleTimer);
  show.idleTimer = setTimeout(() => el.classList.add('idle'), 2500);
}

$('#btn-show').addEventListener('click', () => openShow());
$('#show-close').addEventListener('click', closeShow);
// Avanza o retrocede: en el carrusel de una figura cambia de imagen; en la vitrina, de figura
function showStep(dir) {
  if (show.single) {
    const f = show.list[0];
    if (dir < 0 && show.cur) show.ptr[f.id] = (show.cur.k - 1 + f.images.length) % f.images.length;
    return showGo(0);
  }
  showGo(show.i + dir);
}
$('#show-prev').addEventListener('click', () => { showStep(-1); showPoke(); });
$('#show-next').addEventListener('click', () => { showStep(1); showPoke(); });
$('#show-play').addEventListener('click', showToggle);
$('#show-stage').addEventListener('click', () => { if ($('#show').classList.contains('idle')) showPoke(); else showToggle(); });
$('#show').addEventListener('mousemove', showPoke);
// Al sacar el ratón de la ventana, el nombre vuelve a difuminarse
$('#show').addEventListener('mouseleave', () => { clearTimeout(show.idleTimer); $('#show').classList.add('idle'); });
$('#show-lists').addEventListener('click', (e) => {
  const b = e.target.closest('.show-chip');
  if (!b) return;
  const cfg = showCfg();
  const l = b.dataset.list;
  const next = cfg.lists.includes(l) ? cfg.lists.filter((x) => x !== l) : [...cfg.lists, l];
  if (!next.length) { toast('Elige al menos una lista'); return; }
  const prevLists = cfg.lists;
  cfg.lists = next;
  const keep = show.cur?.id;
  showBuildList(keep);
  if (!show.list.length) { cfg.lists = prevLists; showBuildList(keep); toast('Esa lista no tiene figuras con imagen'); return; }
  persist();
  syncShowUI();
  if (show.list[show.i]?.id !== keep) showGo(show.i);
  else $('#show-count').textContent = `${show.i + 1} / ${show.list.length}`;
});
$('#show-fit').addEventListener('click', () => {
  const cfg = showCfg(); cfg.fit = cfg.fit === 'contain' ? 'cover' : 'contain'; persist(); syncShowUI();
});
$('#show-speed').addEventListener('change', (e) => { showCfg().speed = +e.target.value; persist(); showSchedule(); });
$('#show-shuffle').addEventListener('click', (e) => {
  const cfg = showCfg(); cfg.shuffle = !cfg.shuffle; persist();
  e.currentTarget.classList.toggle('on', cfg.shuffle);
  showBuildList(show.list[show.i]?.id);
  $('#show-count').textContent = `${show.i + 1} / ${show.list.length}`;
});
$('#show-info').addEventListener('click', () => {
  const cfg = showCfg(); cfg.info = cfg.info === false; persist();
  $('#show').classList.toggle('no-info', !cfg.info);
});
$('#show-fs').addEventListener('click', () => {
  if (doc.fullscreenElement) doc.exitFullscreen().catch(() => {});
  else ($('#show').requestFullscreen?.() || Promise.reject()).catch(() => toast('Pantalla completa no disponible aquí'));
});
// Deslizar con el dedo (pantallas táctiles)
let touchX = null;
$('#show').addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
$('#show').addEventListener('touchend', (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  touchX = null;
  if (Math.abs(dx) > 50) showStep(dx < 0 ? 1 : -1);
});

function showKeys(e) {
  if ($('#show').hidden || e.target.matches('input, select, textarea')) return;
  const k = e.key;
  if (k === 'Escape') { if (!doc.fullscreenElement) closeShow(); }
  else if (k === 'ArrowRight') showStep(1);
  else if (k === 'ArrowLeft') showStep(-1);
  else if (k === 'ArrowUp' || k === 'ArrowDown') showGo(show.i); // otra imagen de la misma figura
  else if (k === ' ') { e.preventDefault(); showToggle(); }
  else if (k === 'f' || k === 'F') $('#show-fs').click();
  else if (k === 'i' || k === 'I') $('#show-info').click();
  else return;
  showPoke();
}

/* ---------- Ajustes ---------- */
$('#btn-settings').addEventListener('click', () => {
  $('#s-currency').value = state.settings.currency;
  $('#settings').showModal();
});
$('#settings-x').addEventListener('click', () => $('#settings').close());
$('#s-currency').addEventListener('change', (e) => { state.settings.currency = e.target.value; persist(); render(); });

$('#btn-export').addEventListener('click', async () => {
  // Las imágenes de la carpeta se incluyen dentro de la copia
  const copy = JSON.parse(JSON.stringify(state));
  for (const f of copy.figures) {
    f.images = await Promise.all(f.images.map(async (src) => {
      if (!src.startsWith('img:')) return src;
      try { return await blobToDataURL(await (await fetch(U(src))).blob()); } catch { return ''; }
    }));
    f.images = f.images.filter(Boolean);
    f.image = f.images[0] || '';
  }
  const blob = new Blob([JSON.stringify(copy, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `mis-figuras-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Copia exportada');
});
$('#btn-import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.figures)) throw new Error('formato');
    if (!(await ask(`Se importarán ${data.figures.length} figuras y se reemplazarán las actuales. ¿Continuar?`, 'Importar'))) return;
    loadState(data);
    persist(); render();
    $('#settings').close();
    toast('Copia importada');
  } catch { toast('Archivo no válido'); }
});

/* ======================================================================
   Inicio
   ====================================================================== */
/* ---------- Pantalla de conexión con la carpeta ---------- */
function gate(mode, extra = '') {
  const g = $('#gate');
  if (!mode) { g.hidden = true; return; }
  g.hidden = false;
  const name = folder.handle?.name || folder.pending?.name || '';
  const views = {
    loading: ['☁', 'Cargando desde Google Drive…', extra || '', []],
    connect: ['☁', 'Conectar con tu carpeta', `Tus figuras están en la carpeta <b>${esc(name)}</b>. Pulsa el botón para abrirla.`, [['gate-connect', 'Abrir mis figuras', 'primary']]],
    offline: ['⚠', 'Google Drive no está disponible', `No encuentro la carpeta <b>${esc(name)}</b>. Abre <b>Google Drive para escritorio</b> y espera a que aparezca la unidad, luego pulsa Reintentar.<br><span class="small">Se reintenta solo cuando vuelves a esta ventana.</span>`, [['gate-retry', 'Reintentar', 'primary'], ['gate-other', 'Elegir otra carpeta', 'ghost'], ['gate-forget', 'Dejar de usar la carpeta', 'ghost']]],
  }[mode];
  g.dataset.mode = mode;
  g.innerHTML = `<div class="gate-box"><div class="big">${views[0]}</div><h2>${views[1]}</h2><p>${views[2]}</p>
    <div class="gate-actions">${views[3].map(([id, t, c]) => `<button class="btn ${c}" id="${id}">${t}</button>`).join('')}</div></div>`;
}

// Intenta abrir la carpeta recordada y cargar los datos. request=true solo tras un clic.
async function openFolder(h, request) {
  if (!(await folder.permission(h, request))) { folder.pending = h; gate('connect'); return false; }
  try {
    gate('loading');
    await folder.open(h);
    folder.pending = null;
    const data = await folder.readData();
    if (data && Array.isArray(data.figures)) {
      const total = await folder.loadImages(data, (n) => gate('loading', `Imágenes ${n} de ${totalImgs(data)}`));
      loadState(data);
      if (total) folder.cleanup(state).catch(() => {});
    } else {
      state = { figures: [], settings: { currency: 'MXN' } };
    }
    gate(null);
    render();
    return true;
  } catch (e) {
    console.warn(e);
    folder.handle = null;
    folder.pending = h;
    gate('offline');
    return false;
  }
}
const totalImgs = (d) => new Set(d.figures.flatMap((f) => f.images || [f.image]).filter((x) => x && x.startsWith('img:'))).size;

$('#gate').addEventListener('click', async (e) => {
  const id = e.target.id;
  if (id === 'gate-connect' || id === 'gate-retry') await openFolder(folder.pending, true);
  if (id === 'gate-other') await chooseFolder();
  if (id === 'gate-forget') await forgetFolder();
});

// Al volver a la ventana: reintenta si Drive no estaba, o recarga si otra PC cambió los datos
window.addEventListener('focus', async () => {
  if (window.api) return;
  if ($('#gate').dataset.mode === 'offline' && !$('#gate').hidden && folder.pending) return openFolder(folder.pending, false);
  if (!folder.handle || folder.failed || $('#modal').open) return;
  try {
    await folder.queue;
    const file = await (await folder.handle.getFileHandle(DATA_FILE)).getFile();
    if (file.lastModified !== folder.lastSeen) { await openFolder(folder.handle, false); toast('Datos actualizados desde Google Drive'); }
  } catch {}
});

// Elegir carpeta (desde Ajustes): mueve tus datos ahí o abre los que ya tenga
async function chooseFolder() {
  let h;
  try { h = await window.showDirectoryPicker({ id: 'mis-figuras', mode: 'readwrite', startIn: 'documents' }); }
  catch { return; } // cancelado
  if (!(await folder.permission(h, true))) { toast('Sin permiso para usar esa carpeta'); return; }
  try { await h.getDirectoryHandle(IMG_DIR, { create: true }); } catch { toast('No se puede escribir en esa carpeta'); return; }

  let existing = null;
  try { existing = JSON.parse(await (await (await h.getFileHandle(DATA_FILE)).getFile()).text()); } catch {}
  const wasFolder = !!folder.handle;

  if (existing && Array.isArray(existing.figures)) {
    const msg = state.figures.length && !wasFolder
      ? `Esa carpeta ya tiene ${existing.figures.length} figuras guardadas. Se abrirán esas, y las ${state.figures.length} de este navegador se borrarán de esta PC. Si quieres conservarlas, cancela y usa primero "Exportar copia". ¿Continuar?`
      : `Esa carpeta ya tiene ${existing.figures.length} figuras guardadas. ¿Abrirlas?`;
    if (!(await ask(msg, 'Abrir'))) return;
    folder.forgetImages();
    await idb.set('folder', h);
    if (await openFolder(h, false)) await clearLocalData();
    $('#settings').close();
    syncStorageUI();
    toast(`📂 Conectado a "${h.name}"`);
    return;
  }

  const n = state.figures.length;
  if (n && !(await ask(`Se moverán tus ${n} figuras con sus imágenes a la carpeta "${h.name}" y se borrarán de este navegador. ¿Continuar?`, 'Mover'))) return;
  try {
    gate('loading', 'Copiando tus figuras e imágenes…');
    // Si venimos de otra carpeta, primero hay que traer sus imágenes como datos
    if (wasFolder) {
      for (const f of state.figures) f.images = await Promise.all(f.images.map(async (src) => (src.startsWith('img:') && U(src) ? blobToDataURL(await (await fetch(U(src))).blob()) : src)));
    }
    await folder.queue.catch(() => {});
    await folder.open(h);
    await folder.save(state);
    await idb.set('folder', h);
    await clearLocalData();
    gate(null);
    render();
    $('#settings').close();
    syncStorageUI();
    toast(n ? `☁ ${n} figuras movidas a "${h.name}"` : `📂 Conectado a "${h.name}"`);
  } catch (e) {
    console.error(e);
    gate(null);
    toast('⚠ No se pudo copiar a la carpeta: ' + e.message);
  }
}

// Borra la copia local (imágenes incluidas) del navegador
async function clearLocalData() {
  try { await idb.del('state'); } catch {}
  try { localStorage.removeItem(LS_KEY); } catch {}
}

async function forgetFolder() {
  const ok = await ask('¿Dejar de usar la carpeta? Tus figuras se quedan guardadas en ella, pero esta app quedará vacía en este navegador hasta que la vuelvas a conectar.', 'Dejar de usarla');
  if (!ok) return;
  await idb.del('folder');
  folder.handle = null;
  folder.pending = null;
  folder.forgetImages();
  state = { figures: [], settings: { currency: 'MXN' } };
  gate(null);
  render();
  $('#settings').open && $('#settings').close();
  syncStorageUI();
}

function syncStorageUI() {
  if (window.api) return; // la versión de escritorio guarda en su propia carpeta
  const where = $('#s-where');
  if (!folder.supported()) {
    where.innerHTML = 'En este navegador. <span class="muted">(Para usar Google Drive abre la app en Chrome o Edge.)</span>';
    $('#btn-folder').hidden = $('#btn-forget').hidden = true;
    return;
  }
  if (folder.handle) {
    where.innerHTML = `☁ En la carpeta <b>${esc(folder.handle.name)}</b>. En esta PC no se guardan imágenes.`;
    $('#btn-folder').textContent = 'Cambiar carpeta';
    $('#btn-forget').hidden = false;
  } else {
    where.innerHTML = 'En este navegador (las imágenes quedan guardadas en esta PC).';
    $('#btn-folder').textContent = '☁ Guardar en Google Drive…';
    $('#btn-forget').hidden = true;
  }
}
$('#btn-folder').addEventListener('click', chooseFolder);
$('#btn-forget').addEventListener('click', forgetFolder);
$('#btn-settings').addEventListener('click', syncStorageUI);

/* ======================================================================
   Inicio
   ====================================================================== */
(async function init() {
  await initWindow();
  if (window.api) $('#w-storage').hidden = true;
  let saved = null;
  if (folder.supported()) { try { saved = await idb.get('folder'); } catch {} }
  if (saved) {
    await openFolder(saved, false);
  } else {
    const data = await store.load();
    if (data && Array.isArray(data.figures)) loadState(data);
    render();
  }
  syncStorageUI();
})();
