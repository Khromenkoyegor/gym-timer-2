'use strict';
/* Секундомір для залу.
   Усі відліки рахуються від збережених міток часу, а не від таймера, тому згорнута чи закрита
   програма нічого не втрачає. Дані лежать лише в телефоні: стан у localStorage, аудіо в IndexedDB. */

const S = 1000;
const KEEP = 10;                 // скільки минулих тренувань зберігати
const MIN_CLIP = 700;            // коротші записи вважаємо випадковим дотиком
const MAX_REQUEST = 13e6;        // байтів аудіо в одному запиті: base64 додає третину, межа Gemini 20 МБ
const API = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODELS = ['gemini-flash-latest', 'gemini-3.8-flash'];

const $ = s => document.querySelector(s);
const app = $('#app');
const now = () => Date.now();
const uid = () => now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const clock = s => (s / 60 | 0) + ':' + String(s % 60).padStart(2, '0');
const dur = ms => clock(Math.max(0, Math.round(ms / S)));       // тривалість у підсумку
const run = ms => clock(Math.max(0, Math.floor(ms / S)));       // цифри, що біжать
const hm = t => new Date(t).toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' });
const day = t => { const s = new Date(t).toLocaleDateString('uk', { weekday: 'short', day: 'numeric', month: 'long' }); return s[0].toUpperCase() + s.slice(1); };
const plural = (n, one, few, many) => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 > 1 && n % 10 < 5 && (n % 100 < 10 || n % 100 > 20) ? few : many);
const nSets = n => plural(n, 'підхід', 'підходи', 'підходів');
const nNotes = n => plural(n, 'нотатка', 'нотатки', 'нотаток');

/* ---------- збереження ---------- */

const load = (k, d) => { try { return JSON.parse(localStorage.getItem('zal.' + k)) ?? d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem('zal.' + k, JSON.stringify(v)); } catch { toast('Не вдалося зберегти: пам’ять браузера недоступна'); } };

const db = new Promise((ok, no) => {
  const r = indexedDB.open('zal', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('clips');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
db.catch(() => {});
const clips = async (mode, fn) => {
  const tx = (await db).transaction('clips', mode);
  const req = fn(tx.objectStore('clips'));
  return new Promise((ok, no) => { tx.oncomplete = () => ok(req.result); tx.onerror = tx.onabort = () => no(tx.error); });
};
const putClip = (id, v) => clips('readwrite', s => s.put(v, id));
const getClip = id => clips('readonly', s => s.get(id));
const delClip = id => clips('readwrite', s => s.delete(id)).catch(() => {});

const cfg = { pre: 5, cut: 5, goal: 90, snd: true, key: '', ...load('cfg', {}) };
const blank = () => ({ id: uid(), p: 'idle', ex: 1, t: 0, w0: 0, sets: [], notes: [] });
let st = load('state', null) || blank();   // поточне тренування
let undo = load('undo', []);               // знімки для «Назад»
let past = load('past', []);               // завершені тренування, найновіше перше
const ui = { sheet: '', view: '' };        // відкрита панель і відкритий підсумок
let rec = null;                            // активний запис
const busy = new Set();                    // тренування, які зараз розшифровуються

const persist = () => { store('state', st); store('undo', undo); store('past', past); };
const find = id => id === st.id ? st : past.find(w => w.id === id);
const pending = w => w.notes.filter(n => n.text == null);
const setsOf = (w, e) => w.sets.filter(s => s.ex === e);
const cur = () => setsOf(st, st.ex);

/* ---------- етапи тренування ---------- */

const snapshot = () => { undo.push(JSON.stringify(st)); undo = undo.slice(-20); };
const restore = () => {
  if (!undo.length) return;
  const notes = st.notes;                  // нотатки «Назад» не скасовує
  st = JSON.parse(undo.pop());
  st.notes = notes;
};
const closeSet = () => {
  const end = Math.max(st.t + S, now() - cfg.cut * S);
  st.sets.push({ ex: st.ex, a: st.t, b: end });
  st.p = 'rest';
  st.t = end;                              // відняті секунди переходять у відпочинок
};

const act = {
  begin() {
    st = blank();
    st.p = 'warm';
    st.t = st.w0 = now();
    undo = [];
    primeMic();
  },
  main() {
    snapshot();
    if (st.p === 'set') return closeSet();
    st.from = st.p;
    st.p = 'count';
    st.go = now() + cfg.pre * S;
  },
  undo: restore,
  next() { snapshot(); st.ex++; },
  finish() {
    ui.sheet = '';
    if (st.p === 'set') closeSet();
    st.end = now();
    st.p = 'done';
    if (st.sets.length || st.notes.length) {
      past.unshift(st);
      past.splice(KEEP).forEach(w => pending(w).forEach(n => delClip(n.id)));
      ui.view = st.id;
      transcribe(st.id);
    }
    st = blank();
    undo = [];
  },
  view(id) { ui.view = id; },
  home() { ui.view = ''; },
  open(name) { ui.sheet = name; },
  close() { if (ui.sheet === 'cfg') checkKey(); ui.sheet = ''; },
  send() { ui.sheet = ''; transcribe(st.id, true); },
  retry(id) { transcribe(id, true); },
  pause() { stopRec(); },
  step(k, d) {
    const [lo, hi] = k === 'goal' ? [30, 300] : [0, 15];
    cfg[k] = Math.min(hi, Math.max(lo, cfg[k] + Number(d)));
    store('cfg', cfg);
  },
  snd() { cfg.snd = !cfg.snd; store('cfg', cfg); if (cfg.snd) beep(880, .12); },
  async copy(id) {
    try { await navigator.clipboard.writeText(report(find(id))); toast('Скопійовано, встав у чат'); }
    catch { toast('Не вдалося скопіювати, спробуй ще раз'); }
  },
};

/* ---------- текст для чату ---------- */

const place = n => `вправа ${n.ex}` + (n.s ? `, після підходу ${n.s}` : '');
const totals = w => {
  const nums = [...new Set(w.sets.map(s => s.ex))];
  const rows = nums.map(e => { const a = setsOf(w, e); return { e, a, len: a.at(-1).b - a[0].a }; });
  const work = w.sets.reduce((t, s) => t + s.b - s.a, 0);
  return { rows, work, rest: rows.reduce((t, r) => t + r.len, 0) - work };
};
const report = w => {
  const { rows, work, rest } = totals(w);
  const out = [`ТРЕНУВАННЯ ${new Date(w.w0).toLocaleDateString('uk')}, ${hm(w.w0)}–${hm(w.end)}`,
    `Усього ${dur(w.end - w.w0)}, у підходах ${dur(work)}, відпочинок між підходами ${dur(rest)}`];
  if (w.sets.length) out.push(`Розминка ${dur(w.sets[0].a - w.w0)}`);
  rows.forEach((r, i) => {
    out.push('', `Вправа ${r.e} (початок ${hm(r.a[0].a)})`);
    r.a.forEach((s, k) => out.push(`  підхід ${k + 1}: ${dur(s.b - s.a)}` + (r.a[k + 1] ? `, відпочинок ${dur(r.a[k + 1].a - s.b)}` : '')));
    if (rows[i + 1]) out.push(`  перехід до вправи ${rows[i + 1].e}: ${dur(rows[i + 1].a[0].a - r.a.at(-1).b)}`);
  });
  if (w.notes.length) {
    out.push('', 'НОТАТКИ');
    w.notes.forEach(n => out.push(`[${hm(n.at)}, ${place(n)}] ${n.text ?? '(ще не розшифровано)'}`));
  }
  return out.join('\n');
};

/* ---------- звук і екран ---------- */

let actx;
const session = type => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* старий Safari */ } };
const wakeAudio = () => {
  try {
    if (!actx) { session('ambient'); actx = new (window.AudioContext || window.webkitAudioContext)(); }
    if (actx.state !== 'running') actx.resume().catch(() => {});
  } catch { /* без звуку теж працюємо */ }
};
const beep = (freq, len, wait = 0) => {
  if (!cfg.snd || !actx || rec) return;
  const t = actx.currentTime + wait, o = actx.createOscillator(), g = actx.createGain();
  o.frequency.value = freq;
  g.gain.setValueAtTime(.0001, t);
  g.gain.exponentialRampToValueAtTime(.6, t + .01);
  g.gain.exponentialRampToValueAtTime(.0001, t + len);
  o.connect(g).connect(actx.destination);
  o.start(t);
  o.stop(t + len + .02);
};

let lock = null;
const active = () => !['idle', 'done'].includes(st.p);
const keepAwake = async () => {
  if (!navigator.wakeLock) return;
  if (active() && !lock && document.visibilityState === 'visible') {
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch { lock = null; }
  } else if (!active() && lock) lock.release();
};

/* ---------- диктофон ---------- */

const MIME = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
const openMic = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });

// Дозвіл питаємо на старті тренування, щоб вікно iOS не вискочило під час першого запису.
const primeMic = async () => {
  try {
    if ((await navigator.permissions.query({ name: 'microphone' })).state !== 'prompt') return;
    (await openMic()).getTracks().forEach(t => t.stop());
  } catch { /* спитає при першому записі */ }
};

const startRec = async () => {
  const r = rec = { id: uid(), t: 0, lock: false, stop: false, chunks: [] };
  draw();
  try {
    if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('unsupported');
    session('play-and-record');
    r.stream = await openMic();
    if (r.stop) return endRec(r);
    const type = MIME.find(m => MediaRecorder.isTypeSupported(m));
    r.mr = new MediaRecorder(r.stream, { ...(type && { mimeType: type }), audioBitsPerSecond: 48000 });
    r.mr.ondataavailable = e => { if (e.data.size) r.chunks.push(e.data); };
    r.mr.onstop = () => saveRec(r);
    r.mr.onerror = () => stopRec();
    r.stream.getTracks().forEach(t => { t.onended = () => { if (rec === r) stopRec(); }; });
    r.at = st;
    r.mr.start(1000);
    r.t = now();
    draw();
  } catch (e) {
    endRec(r);
    toast(e.name === 'NotAllowedError' ? 'Немає доступу до мікрофона. Дозволь його в налаштуваннях iPhone' : 'Мікрофон зараз недоступний');
  }
};
const stopRec = () => {
  const r = rec;
  if (!r) return;
  r.stop = true;
  if (r.mr && r.mr.state !== 'inactive') { r.len = now() - r.t; r.mr.stop(); }
  rec = null;
};
const endRec = r => {
  r.stream?.getTracks().forEach(t => t.stop());
  if (rec === r) rec = null;
  if (!rec) session('ambient');
  draw();
};
const saveRec = async r => {
  endRec(r);
  const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/mp4' });
  if (r.len < MIN_CLIP || !blob.size) return toast('Закоротко. Тримай кнопку, поки говориш');
  try {
    await putClip(r.id, { type: blob.type.split(';')[0], buf: await blob.arrayBuffer() });
  } catch { return toast('Не вдалося зберегти запис у телефоні'); }
  const w = r.at;                          // тренування могли завершити, поки зберігали файл
  w.notes.push({ id: r.id, at: r.t, d: r.len, ex: w.ex, s: setsOf(w, w.ex).length });
  persist();
  if (w.p === 'done') transcribe(w.id);
  draw();
};

/* ---------- розшифровка ---------- */

class Fail extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }

const base64 = buf => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => no(r.error);
  r.readAsDataURL(new Blob([buf]));
});
// Запасний варіант: якщо Gemini не прийме формат запису, перетворюємо на WAV 16 кГц.
const toWav = async buf => {
  const src = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(buf.slice(0));
  const off = new OfflineAudioContext(1, Math.ceil(src.duration * 16000), 16000);
  const node = off.createBufferSource();
  node.buffer = src;
  node.connect(off.destination);
  node.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const word = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  word(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); word(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  word(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  pcm.forEach((x, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true));
  return v.buffer;
};

const PROMPT = `Це голосові нотатки людини під час силового тренування в залі, записані між підходами. Після кожної мітки «Фрагмент N» іде його аудіо.
Розшифруй кожен фрагмент дослівно українською, з розділовими знаками. Не скорочуй, не переказуй і нічого не додавай від себе. Числа (вагу, повтори, секунди) пиши цифрами. Прибери лише «е-е», «м-м» і випадкові повтори слів.
Можливі слова: підхід, повтори, розминка, жим гантелей, тяга верхнього блоку, випади, молотки, розгинання на блоці, канат, бруси, дельти, трицепс, біцепс, печіння, відмова, читинг, запас сил.
Музику й чужі розмови ігноруй. Якщо у фрагменті немає мови, поверни для нього порожній рядок.`;

const ask = async (parts, model) => {
  let res;
  try {
    res = await fetch(`${API}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, text: { type: 'STRING' } }, required: ['n', 'text'] } },
        },
      }),
    });
  } catch { throw new Fail('net', 'Немає зв’язку'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body.error?.message || '';
    if (/API.?key/i.test(msg) || res.status === 401 || res.status === 403) throw new Fail('key', 'Gemini не прийняв ключ. Перевір його в налаштуваннях');
    if (res.status === 429) throw new Fail('err', 'Вичерпано ліміт Gemini. Спробуй трохи пізніше');
    if (res.status === 404 || res.status >= 500) throw new Fail('model', 'Gemini зараз перевантажений. Спробуй за хвилину');
    throw new Fail('format', 'Gemini відповів помилкою: ' + msg.slice(0, 140));
  }
  const text = (body.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list)) return list;
  } catch { /* нижче */ }
  throw new Fail('err', 'Gemini повернув неповну відповідь. Спробуй ще раз');
};

const askBatch = async (batch, wav) => {
  const parts = [{ text: PROMPT }];
  for (const [i, c] of batch.entries()) {
    const type = wav ? 'audio/wav' : c.type === 'audio/mp4' ? 'audio/m4a' : c.type;
    parts.push({ text: `Фрагмент ${i + 1}` }, { inlineData: { mimeType: type, data: await base64(wav ? await toWav(c.buf) : c.buf) } });
  }
  for (const [i, model] of MODELS.entries()) {
    try { return await ask(parts, model); }
    catch (e) {
      if (e.kind === 'model' && i < MODELS.length - 1) continue;
      if (e.kind === 'format' && !wav) return askBatch(batch, true);
      throw e;
    }
  }
};

const transcribe = async (id, loud) => {
  const w = find(id);
  if (!w || busy.has(id)) return;
  const queue = pending(w);
  if (!queue.length) { w.err = ''; return; }
  const stop = (kind, msg) => { const x = find(id); if (x) { x.err = kind; x.msg = msg; } if (loud) toast(msg); };
  if (!cfg.key) return stop('key', 'Додай ключ Gemini в налаштуваннях');
  if (!navigator.onLine) return stop('net', 'Чекає на інтернет');
  busy.add(id);
  draw();
  try {
    // Усе йде одним запитом. Ділимо лише тоді, коли запис не вліз би в межу Gemini.
    const batches = [[]];
    let size = 0;
    for (const n of queue) {
      const c = await getClip(n.id);
      if (!c) { n.text = '(запис не зберігся)'; continue; }
      if (size && size + c.buf.byteLength > MAX_REQUEST) { batches.push([]); size = 0; }
      size += c.buf.byteLength;
      batches.at(-1).push({ ...c, id: n.id });
    }
    for (const batch of batches.filter(b => b.length)) {
      const list = await askBatch(batch);
      const got = batch.map((c, i) => list.find(x => Number(x.n) === i + 1));
      if (got.some(x => typeof x?.text !== 'string')) throw new Fail('err', 'Gemini розшифрував не всі фрагменти. Спробуй ще раз');
      batch.forEach((c, i) => {
        const n = find(id)?.notes.find(x => x.id === c.id);
        if (n) n.text = got[i].text.trim() || '(без слів)';
      });
      persist();
      batch.forEach(c => delClip(c.id));   // аудіо стираємо лише після збереженого тексту
    }
    const x = find(id);
    if (x) x.err = '';
    if (loud || id === st.id) toast('Розшифровку готово');
  } catch (e) {
    stop(e.kind || 'err', e instanceof Fail ? e.message : 'Не вдалося обробити запис. Спробуй ще раз');
  } finally {
    busy.delete(id);
    persist();
    draw();
  }
};
const retryAll = () => past.filter(w => pending(w).length).forEach(w => transcribe(w.id));

let checked = cfg.key;
const checkKey = async () => {
  if (cfg.key === checked) return;
  checked = cfg.key;
  if (!cfg.key) return;
  try {
    const r = await fetch(API + '?pageSize=1', { headers: { 'x-goog-api-key': cfg.key } });
    toast(r.ok ? 'Ключ працює' : 'Gemini не прийняв ключ. Перевір, чи скопійовано повністю');
    if (r.ok) retryAll(); else checked = '';
  } catch { checked = ''; toast('Ключ збережено, перевірю, коли буде інтернет'); }
};

/* ---------- вигляд ---------- */

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'on';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, 3200);
}

const icon = (d, w = 24) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  back: '<path d="M9 7 4 12l5 5M4 12h10a6 6 0 0 1 0 12" transform="translate(0 -3)"/>',
  ok: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2.5" fill="currentColor"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  up: '<path d="m6 14 6-6 6 6"/>',
  pause: '<path d="M8.5 6v12M15.5 6v12" stroke-width="4"/>',
  gear: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.3"/><circle cx="9" cy="17" r="2.3"/>',
  go: '<path d="m9 6 6 6-6 6"/>',
};
const btn = (a, body, cls = '', attrs = '') => `<button data-a="${a}" class="${cls}" ${attrs}>${body}</button>`;

const barbell = (() => {
  const plates = [[116, 46, 330, '#d3231b', '#a3150f'], [166, 42, 330, '#1557c0', '#0d3f92'], [212, 36, 290, '#ffd60a', '#dba900'], [252, 30, 236, '#22b45b', '#168343'], [286, 22, 176, '#f4f4f0', '#c9c9c2']];
  return `<svg viewBox="0 0 430 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect x="-300" y="170" width="420" height="20" fill="#8d8d88"/><rect x="-300" y="183" width="420" height="7" fill="#6a6a66"/><rect x="92" y="146" width="22" height="68" rx="5" fill="#a5a5a0"/><rect x="92" y="190" width="22" height="24" rx="5" fill="#787874"/><rect x="110" y="163" width="270" height="34" rx="5" fill="#a5a5a0"/><rect x="110" y="184" width="270" height="13" rx="5" fill="#787874"/>${plates.map(([x, w, h, c, d]) => `<rect x="${x}" y="${180 - h / 2}" width="${w}" height="${h}" rx="9" fill="${d}"/><rect x="${x}" y="${180 - h / 2}" width="${w - 9}" height="${h}" rx="9" fill="${c}"/>`).join('')}<rect x="312" y="150" width="20" height="60" rx="6" fill="#4b4b48"/><rect x="316" y="132" width="10" height="24" rx="4" fill="#6a6a66"/></svg>`;
})();

const topBar = () => `<div class="top">${undo.length ? btn('undo', icon(I.back, 22) + 'Назад') : '<i></i>'}<span id="all"></span>${btn('open:fin', 'Завершити')}</div>`;
const doneBar = () => {
  let out = '';
  for (let e = 1; e < st.ex; e++) {
    const n = setsOf(st, e).length;
    if (n) out += `<div aria-label="Вправа ${e} виконана, ${nSets(n)}">${icon(I.ok, 18)}${e}<i>${'<b></b>'.repeat(n)}</i></div>`;
  }
  return out && `<div class="done">${out}</div>`;
};
const plates = () => {
  const c = cur(), n = c.length + (st.p === 'set');
  return `<div class="bar ${n > 6 ? 'many' : ''}" role="img" aria-label="Виконано: ${nSets(c.length)}">${c.map((s, i) => `<p>${i + 1}<small>${dur(s.b - s.a)}</small></p>`).join('')}${st.p === 'set' ? `<p class="now">${n}</p>` : ''}</div>`;
};
const noteRow = () => st.notes.length
  ? btn('open:notes', `<span>${busy.has(st.id) ? 'Розшифровую…' : `${nNotes(st.notes.length)}, ${dur(st.notes.reduce((t, n) => t + n.d, 0))}`}</span>${icon(I.go, 20)}`, 'note')
  : '<div class="note">Тримай мікрофон і говори</div>';
const micRow = label => rec
  ? `<div class="row"><div class="say ${rec.t ? '' : 'off'}"><div><span id="rt">${rec.t ? '0:00' : 'Секунду…'}</span><span class="wave">${[0, .2, .45, .1, .35, .6, .25].map(d => `<i style="animation-delay:-${d}s"></i>`).join('')}</span></div><small>${rec.lock ? 'Запис закріплено' : rec.t ? 'Говори, відпустиш – пауза' : 'Вмикаю мікрофон'}</small></div><button class="mic" id="mic" ${rec.lock ? 'data-a="pause" aria-label="Пауза"' : 'aria-label="Запис"'}>${icon(rec.lock ? I.pause : I.mic, 44)}</button></div>`
  : `<div class="row">${btn('main', label, 'go')}<button class="mic" id="mic" aria-label="Тримай, щоб записати нотатку">${icon(I.mic, 44)}</button></div>`;
const lockHint = `<div class="lock">${icon(I.lock, 30)}${icon(I.up, 34)}</div>`;

const hints = () => {
  const out = [];
  if (navigator.standalone === false) out.push('<p>Спершу додай програму на екран: «Поділитися», потім «На початковий екран». Ключ вводь уже там.</p>');
  else if (!cfg.key) out.push(btn('open:cfg', `<span>Додай ключ Gemini, щоб працювала розшифровка</span>${icon(I.go, 20)}`));
  return out.join('');
};

const summary = w => {
  const { rows, work, rest } = totals(w);
  const max = Math.max(1, ...rows.map(r => r.len));
  const left = pending(w).length;
  const notes = w.notes.filter(n => n.text != null).map(n => `<p><b>${hm(n.at)}, ${place(n)}</b>${esc(n.text)}</p>`).join('');
  const status = busy.has(w.id) ? '<h2>Gemini розшифровує запис</h2><div class="prog"><i></i></div>'
    : left ? `<h2>${w.err === 'net' ? 'Чекає на інтернет' : 'Розшифровки ще немає'}</h2><p>${w.err && w.err !== 'net' ? esc(w.msg) + '. ' : ''}Запис збережено в телефоні, таймінги можна скопіювати вже зараз.</p>${w.err === 'key' ? btn('open:cfg', 'Відкрити налаштування') + '<br>' : ''}${btn('retry:' + w.id, 'Спробувати ще раз')}` : '';
  return `<div class="top"><span>${day(w.w0)}</span>${btn('home', 'Закрити')}</div>
  <div class="sum"><h1>Тренування завершено</h1>
  <div class="big"><div><b>${dur(w.end - w.w0)}</b><small>усього</small></div><div><b>${dur(work)}</b><small>у підходах</small></div><div><b>${dur(rest)}</b><small>відпочинок</small></div></div>
  ${rows.map(r => `<div class="ln"><span>${r.e}</span><div class="st" style="width:${100 * r.len / max}%">${r.a.map((s, i) => `<i class="s" style="flex:${s.b - s.a}"></i>` + (r.a[i + 1] ? `<i style="flex:${r.a[i + 1].a - s.b}"></i>` : '')).join('')}</div><span>${dur(r.len)}</span></div>`).join('')}
  <div class="txt">${status}${notes ? (status ? '<br>' : '') + '<h2>Нотатки</h2>' + notes : ''}${w.notes.length ? '' : '<p>Голосових нотаток не було.</p>'}</div></div>
  <div class="acts">${btn('copy:' + w.id, left ? 'Скопіювати таймінги' : 'Скопіювати все', 'go plain')}</div>`;
};

const screens = {
  idle: () => `<div class="top"><i></i>${btn('open:cfg', icon(I.gear, 28), '', 'aria-label="Налаштування"')}</div><div class="hero">${barbell}</div><h1 class="title">Тренування</h1>${btn('begin', 'Почати', 'go')}<div class="last">${hints()}${past.map(w => btn('view:' + w.id, `<span>${day(w.w0)}</span><span class="mute">${pending(w).length ? 'без розшифровки' : Math.max(1, Math.round((w.end - w.w0) / 60000)) + ' хв'}</span>`)).join('')}</div>`,
  warm: () => `${topBar()}<div class="stage"><h1>Розминка</h1><div class="num" id="n"></div><p class="sub">Далі вправа 1</p></div><div class="acts">${noteRow()}${micRow('Почати підхід 1')}</div>${lockHint}`,
  count: () => `<div class="top"></div><div class="stage"><h1>Вправа ${st.ex}, підхід ${cur().length + 1}</h1><div class="num one" id="n"></div><p class="sub">Клади телефон і готуйся</p></div><div class="acts">${btn('undo', 'Скасувати', 'alt')}</div>`,
  set: () => `${topBar()}${doneBar()}<div class="stage"><h1>Вправа ${st.ex}, підхід ${cur().length + 1}</h1><div class="num" id="n"></div></div>${plates()}<div class="acts">${btn('main', 'Стоп', 'go')}</div>`,
  rest: () => {
    const c = cur().length;
    return `${topBar()}${doneBar()}<div class="stage"><h1>${c ? 'Відпочинок' : 'Перехід до вправи ' + st.ex}</h1><div class="num" id="n"></div><p class="sub" id="g"></p></div>${c ? plates() : ''}<div class="acts">${noteRow()}${c ? btn('next', `Вправу ${st.ex} завершено`, 'alt hid') : ''}${micRow(c ? `Підхід ${c + 1}` : 'Почати підхід 1')}</div>${lockHint}`;
  },
};

const stepper = (k, title, hint, value) => `<div class="set"><div><b>${title}</b><small>${hint}</small></div><div class="step">${btn(`step:${k}:${k === 'goal' ? -10 : -1}`, '–', '', `aria-label="${title}: менше"`)}<span>${value}</span>${btn(`step:${k}:${k === 'goal' ? 10 : 1}`, '+', '', `aria-label="${title}: більше"`)}</div></div>`;
const sheets = {
  fin: () => {
    const sets = st.sets.length + (st.p === 'set'), ex = new Set(st.sets.map(s => s.ex)).add(st.p === 'set' ? st.ex : st.sets[0]?.ex).size;
    return `<h2>Завершити тренування?</h2><p>${sets ? `${plural(ex, 'вправа', 'вправи', 'вправ')}, ${nSets(sets)}, ${nNotes(st.notes.length)}.` : 'Підходів ще немає.'}${pending(st).length ? ' Голос піде на розшифровку одним запитом.' : ''}</p>${btn('finish', 'Завершити', 'go plain')}${btn('close', 'Ще тренуюсь', 'alt')}`;
  },
  notes: () => `<h2>Голосові нотатки</h2><div>${st.notes.map(n => `<div class="set n"><div><b>${hm(n.at)}, ${place(n)}</b>${n.text == null ? '' : `<small>${esc(n.text)}</small>`}</div><b>${dur(n.d)}</b></div>`).join('')}</div>${pending(st).length ? btn('send', 'Відправити на обробку', 'go plain') : ''}${btn('close', 'Закрити', 'alt')}`,
  cfg: () => `<h2>Налаштування</h2><div>${stepper('pre', 'Відлік перед підходом', 'Час покласти телефон', cfg.pre + ' с')}${stepper('cut', 'Віднімати після «Стоп»', 'Час узяти телефон', cfg.cut + ' с')}${stepper('goal', 'Ціль відпочинку', 'Екран заповнюється до неї', clock(cfg.goal))}<div class="set"><div><b>Звуковий сигнал</b><small>На старті та коли час вийшов</small></div>${btn('snd', '', 'sw', `role="switch" aria-checked="${cfg.snd}" aria-label="Звуковий сигнал"`)}</div><div class="set key"><label for="key"><b>Ключ Gemini</b><small>Зберігається лише на цьому телефоні</small></label><input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Встав ключ сюди" value="${esc(cfg.key)}"></div></div>${btn('close', 'Готово', 'go plain')}`,
};

function draw() {
  const w = ui.view && find(ui.view);
  const phase = w ? 'done' : st.p;
  const focus = document.activeElement?.dataset?.a;
  const scroll = $('.sum')?.scrollTop;
  app.dataset.p = phase;
  app.className = (rec ? 'rec ' : '') + (rec?.lock ? 'locked ' : '') + (phase === 'count' && st.from === 'warm' ? 'warm' : '');
  app.innerHTML = `<div id="level"></div><main>${w ? summary(w) : screens[st.p]()}</main>` + (ui.sheet ? `<div class="sheet"><section role="dialog">${sheets[ui.sheet]()}</section></div>` : '');
  if (focus) app.querySelector(`[data-a="${focus}"]`)?.focus({ preventScroll: true });
  if (scroll && $('.sum')) $('.sum').scrollTop = scroll;
  tick();
  $('meta[name=theme-color]').content = getComputedStyle(app).backgroundColor;
}

let lastSec = null, rang = 0;
function tick() {
  const t = now(), n = $('#n'), level = $('#level');
  if (ui.view || !active()) return;
  if (st.p === 'count') {
    const left = st.go - t;
    if (left <= 0) {
      st.p = 'set';
      st.t = st.go;
      if (left > -1500) beep(1320, .45);
      persist();
      return draw();
    }
    const sec = Math.ceil(left / S);
    if (sec !== lastSec && sec <= 3) beep(660, .1);
    lastSec = sec;
    n.textContent = sec;
    level.style.height = 100 * (1 - left / (cfg.pre * S || 1)) + '%';
    return;
  }
  lastSec = null;
  n.textContent = run(t - st.t);
  n.classList.toggle('five', n.textContent.length > 4);
  if (st.p === 'rest') {
    const d = (t - st.t) / S;
    level.style.height = Math.min(100, 100 * d / cfg.goal) + '%';
    $('#g').textContent = d < cfg.goal ? 'Ціль ' + clock(cfg.goal) : 'Час відпочинку вийшов';
    if (d >= cfg.goal && rang !== st.t) {
      if (d < cfg.goal + 2) { beep(880, .16); beep(880, .16, .26); }
      rang = st.t;
    }
  }
  const all = $('#all');
  if (all) all.textContent = run(t - st.w0);
  const rt = $('#rt');
  if (rt && rec?.t) rt.textContent = run(t - rec.t);
}

/* ---------- події ---------- */

app.addEventListener('click', e => {
  wakeAudio();
  const b = e.target.closest('[data-a]');
  if (!b) {
    if (e.target.className === 'sheet') { act.close(); draw(); }
    return;
  }
  const [name, ...args] = b.dataset.a.split(':');
  act[name](...args);
  if (name === 'copy') return;
  persist();
  keepAwake();
  draw();
});
app.addEventListener('input', e => {
  if (e.target.id === 'key') { cfg.key = e.target.value.trim(); store('cfg', cfg); }
});

let holdY = 0;
app.addEventListener('pointerdown', e => {
  if (!e.target.closest('#mic') || rec) return;
  e.preventDefault();
  holdY = e.clientY;
  // Екран перемальовується під пальцем, тому рух ловить незмінний контейнер.
  try { app.setPointerCapture(e.pointerId); } catch { /* синтетична подія */ }
  startRec();
});
addEventListener('pointermove', e => {
  if (rec && !rec.lock && holdY - e.clientY > 70) { rec.lock = true; draw(); }
});
for (const type of ['pointerup', 'pointercancel']) {
  addEventListener(type, () => { if (rec && !rec.lock) { stopRec(); draw(); } });
}
app.addEventListener('contextmenu', e => { if (e.target.id !== 'key') e.preventDefault(); });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') return stopRec();   // iOS глушить мікрофон у фоні, тож зберігаємо сказане
  keepAwake();
  retryAll();
  tick();
});
addEventListener('online', retryAll);

/* ---------- старт ---------- */

clips('readonly', s => s.getAllKeys()).then(keys => {
  const used = new Set([st, ...past].flatMap(w => pending(w).map(n => n.id)));
  keys.filter(k => !used.has(k)).forEach(delClip);
}).catch(() => {});
navigator.storage?.persist?.().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
draw();
keepAwake();
retryAll();
setInterval(tick, 100);
