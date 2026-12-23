// Повне тренування в Chromium з підробленим мікрофоном і підробленим Gemini.
// Запуск: node test/smoke.cjs   (потрібен playwright; шлях можна задати через PLAYWRIGHT)
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..'), shots = process.env.SHOTS;
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', woff2: 'font/woff2', webmanifest: 'application/manifest+json' };
const server = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
  fs.readFile(f, (e, d) => { r.writeHead(e ? 404 : 200, { 'content-type': types[f.split('.').pop()] || 'text/plain' }); r.end(d); });
});

(async () => {
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const url = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ viewport: { width: 430, height: 780 }, isMobile: true, hasTouch: true, locale: 'uk-UA', timezoneId: 'Europe/Kyiv', permissions: ['microphone', 'clipboard-read', 'clipboard-write'] });
  const p = await ctx.newPage(), errors = [], calls = [];
  let mode = 'ok';
  p.on('pageerror', e => errors.push(e.message));
  p.on('console', m => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await ctx.route('https://generativelanguage.googleapis.com/**', async r => {
    const q = r.request(), headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers });
    if (q.method() === 'GET') return r.fulfill({ status: 200, headers, json: { models: [] } });
    const body = q.postDataJSON(), audio = body.contents[0].parts.filter(x => x.inlineData);
    calls.push({ url: q.url(), mimes: audio.map(a => a.inlineData.mimeType), sizes: audio.map(a => a.inlineData.data.length), key: q.headers()['x-goog-api-key'] });
    if (mode === 'format' && audio[0].inlineData.mimeType !== 'audio/wav') return r.fulfill({ status: 400, headers, json: { error: { message: 'Unsupported MIME type' } } });
    if (mode === 'missing' && q.url().includes('latest')) return r.fulfill({ status: 404, headers, json: { error: { message: 'model not found' } } });
    if (mode === 'badkey') return r.fulfill({ status: 400, headers, json: { error: { message: 'API key not valid. Please pass a valid API key.' } } });
    if (mode === 'short') return r.fulfill({ status: 200, headers, json: { candidates: [{ content: { parts: [{ text: '[]' }] } }] } });
    return r.fulfill({ status: 200, headers, json: { candidates: [{ content: { parts: [{ text: JSON.stringify(audio.map((_, i) => ({ n: i + 1, text: `Текст ${i + 1} <b>12 кг</b>` }))) }] } }] } });
  });
  const T = s => p.locator(s), phase = () => T('#app').getAttribute('data-p');
  const shot = n => shots && p.screenshot({ path: `${shots}/${n}.png` });
  const clipCount = () => p.evaluate(() => clips('readonly', s => s.count()));
  const skip = ms => p.evaluate(ms => { for (const o of [st, ...st.sets]) for (const k of ['t', 'w0', 'go', 'a', 'b']) if (typeof o[k] === 'number' && o[k]) o[k] -= ms; st.notes.forEach(n => n.at -= ms); persist(); tick(); }, ms);
  const hold = async (ms, up) => {
    const b = await T('#mic').boundingBox(), x = b.x + 48, y = b.y + 48;
    await p.mouse.move(x, y); await p.mouse.down(); await p.waitForFunction(() => rec?.t);
    if (up) await p.mouse.move(x, y - 90, { steps: 4 });
    await p.waitForTimeout(ms); await shot(up ? 'locked' : 'record'); await p.mouse.up();
  };
  const doSet = async sec => { await T('[data-a=main]').click(); assert.equal(await phase(), 'count'); await skip(5000); await p.waitForFunction(() => st.p === 'set'); await skip(sec * 1000); };

  await p.goto(url); await shot('start');
  assert.match(await T('.last').textContent(), /Додай ключ Gemini/);

  // Налаштування: числа й ключ зберігаються
  await T('[data-a="open:cfg"]').first().click();
  await T('[data-a="step:goal:10"]').click(); await T('[data-a="step:goal:-10"]').click();
  await T('#key').fill('  test-key '); await shot('settings'); await T('[data-a=close]').click();
  assert.equal(await p.evaluate(() => cfg.key), 'test-key');

  // Розминка, два підходи, нотатки двома способами
  await T('[data-a=begin]').click(); assert.equal(await phase(), 'warm'); await skip(372000);
  await doSet(47); await shot('set');
  await T('[data-a=main]').click(); assert.equal(await phase(), 'rest');
  let s = await p.evaluate(() => st.sets[0]); assert.ok(Math.abs(s.b - s.a - 42000) < 900, 'від підходу віднято 5 с: ' + (s.b - s.a));
  assert.ok(await p.evaluate(() => st.t === st.sets[0].b), 'відпочинок починається з кінця підходу');
  await skip(40000); await hold(1100); await p.waitForFunction(() => st.notes.length === 1); await shot('rest');
  assert.equal(await p.evaluate(() => rec), null);
  await skip(46000); await doSet(50); await T('[data-a=main]').click();
  await hold(900, true); assert.equal(await p.evaluate(() => rec?.lock), true, 'запис закріплено');
  await p.waitForTimeout(300); await T('[data-a=pause]').click(); await p.waitForFunction(() => st.notes.length === 2);
  assert.equal(calls.length, 0, 'до завершення запитів немає'); assert.equal(await clipCount(), 2);

  // Випадковий дотик до мікрофона не стає нотаткою
  await p.evaluate(() => { stopRec(); }); const b = await T('#mic').boundingBox();
  await p.mouse.move(b.x + 40, b.y + 40); await p.mouse.down(); await p.waitForTimeout(120); await p.mouse.up(); await p.waitForTimeout(500);
  assert.equal(await p.evaluate(() => st.notes.length), 2);

  // «Назад» повертає підхід, але не чіпає нотатки
  await T('[data-a=next]').click(); assert.match(await T('h1').textContent(), /Перехід до вправи 2/);
  await T('[data-a=undo]').click(); assert.equal(await T('h1').textContent(), 'Відпочинок');
  assert.equal(await p.evaluate(() => st.notes.length), 2);

  // Закрили й відкрили програму посеред тренування
  const before = await p.evaluate(() => JSON.stringify(st)); await p.reload(); assert.equal(await p.evaluate(() => JSON.stringify(st)), before);
  await T('[data-a=next]').click(); await skip(118000); await shot('next');
  await doSet(44);

  // Завершення просто з підходу і без інтернету
  await ctx.setOffline(true);
  await T('[data-a="open:fin"]').click(); assert.match(await T('.sheet p').textContent(), /2 вправи, 3 підходи, 2 нотатки/); await T('[data-a=finish]').click();
  assert.match(await T('.txt h2').first().textContent(), /Чекає на інтернет/); await shot('offline');
  assert.equal(await T('[data-a^=copy]').textContent(), 'Скопіювати таймінги'); assert.equal(await clipCount(), 2);
  await ctx.setOffline(false); await p.waitForFunction(() => past[0].notes.every(n => n.text));
  assert.equal(calls.length, 1, 'один запит на все тренування'); assert.equal(calls[0].sizes.length, 2); assert.ok(calls[0].sizes.every(x => x > 1000)); assert.equal(calls[0].key, 'test-key');
  await p.waitForFunction(() => clips('readonly', s => s.count()).then(n => n === 0)); await shot('summary');
  assert.equal(await T('.txt p b b').count(), 0, 'текст від Gemini не стає розміткою');
  await T('[data-a^=copy]').click(); await p.waitForTimeout(150);
  const text = await p.evaluate(() => navigator.clipboard.readText()); console.log(text + '\n');
  assert.match(text, /підхід 1: 0:42, відпочинок 1:\d\d/); assert.match(text, /перехід до вправи 2/); assert.match(text, /вправа 1, після підходу 2\] Текст 2/);
  await T('[data-a=home]').click(); assert.match(await T('.last').textContent(), /хв/);

  // Помилки Gemini: інша модель, інший формат, поганий ключ, неповна відповідь
  const short = async m => {
    mode = m; calls.length = 0; await T('[data-a=begin]').click(); await hold(1000); await p.waitForFunction(() => st.notes.length === 1);
    await T('[data-a="open:fin"]').click(); await T('[data-a=finish]').click(); await p.waitForFunction(() => !busy.size && (past[0].err || past[0].notes[0].text));
  };
  await short('missing'); assert.ok(calls[1].url.includes('3.8-flash')); assert.ok(await p.evaluate(() => past[0].notes[0].text)); await T('[data-a=home]').click();
  await short('format'); assert.equal(calls.at(-1).mimes[0], 'audio/wav'); assert.ok(await p.evaluate(() => past[0].notes[0].text)); await T('[data-a=home]').click();
  await short('badkey'); assert.match(await T('.txt').textContent(), /не прийняв ключ/); assert.equal(await clipCount(), 1, 'аудіо не стерте після помилки'); await T('[data-a=home]').click();
  await short('short'); assert.equal(await clipCount(), 2); mode = 'ok';
  await T('[data-a^=retry]').click(); await p.waitForFunction(() => past[0].notes[0].text); assert.equal(await clipCount(), 1); await T('[data-a=home]').click();
  await p.evaluate(() => retryAll()); await p.waitForFunction(() => past.every(w => !pending(w).length)); await p.waitForTimeout(100); assert.equal(await clipCount(), 0);

  // Зберігаємо не більше 10 тренувань; порожнє не зберігаємо
  await p.evaluate(() => { while (past.length < 12) past.push({ ...past[0], id: uid() }); });
  const n = await p.evaluate(() => past[0].id); await T('[data-a=begin]').click(); await T('[data-a="open:fin"]').click(); await T('[data-a=finish]').click();
  assert.equal(await p.evaluate(() => past[0].id), n); assert.equal(await phase(), 'idle');
  await T('[data-a=begin]').click(); await doSet(30); await T('[data-a="open:fin"]').click(); await T('[data-a=finish]').click(); assert.equal(await p.evaluate(() => past.length), 10);

  assert.deepEqual(errors, []);
  console.log('Усе гаразд');
  await browser.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
