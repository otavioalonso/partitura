// End-to-end check in a real browser: node tests/e2e.cjs
// Builds nothing itself: run `npm run build` first. Starts the preview server,
// stands in for a MIDI keyboard, and walks through the main flows.
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 4188;
const URL = `http://localhost:${PORT}/`;
const root = path.resolve(__dirname, '..');

function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
}

(async () => {
  const server = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--port', String(PORT), '--strictPort'], { cwd: root, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(URL)).ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const browser = await chromium.launch();
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 844, height: 390 } });
    // A stand-in keyboard the browser already has permission to use.
    await ctx.addInitScript(() => {
      const port = { name: 'Test Piano', state: 'connected', onmidimessage: null };
      const access = { inputs: new Map([['1', port]]), onstatechange: null };
      navigator.requestMIDIAccess = async () => access;
      const realQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) => (d && d.name === 'midi' ? Promise.resolve({ state: 'granted' }) : realQuery(d));
      window.__press = (pitch, vel = 80) => port.onmidimessage && port.onmidimessage({ data: new Uint8Array([vel ? 0x90 : 0x80, pitch, vel]), timeStamp: performance.now() });
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !m.text().includes('[Warning]') && errors.push(m.text()));

    await page.goto(URL);
    await page.waitForFunction(() => document.querySelectorAll('.row').length >= 4 && document.querySelectorAll('.folder').length === 2, null, { timeout: 60000 });
    check(true, 'library lists the built-in pieces and two folders');
    // Wait until every prepared piece has been downloaded and stored.
    await page.waitForFunction(async () => {
      const req = indexedDB.open('partitura');
      const db = await new Promise((r) => (req.onsuccess = () => r(req.result)));
      const count = await new Promise((r) => (db.transaction('scores').objectStore('scores').count().onsuccess = (e) => r(e.target.result)));
      db.close();
      return count >= 29;
    }, null, { timeout: 60000 });
    check(true, 'all 29 built-in pieces are installed');
    await page.waitForFunction(() => document.querySelector('.chip')?.textContent.includes('Test Piano'), null, { timeout: 5000 });
    check(true, 'keyboard connects on its own once permission is given');

    await page.goto(URL + '#/settings');
    await page.waitForSelector('[data-testid=last-note]');
    await page.evaluate(() => window.__press(60));
    await page.waitForFunction(() => document.querySelector('[data-testid=last-note]').textContent.trim() === 'C4');
    check(true, 'connection check shows the key that was pressed');
    await page.evaluate(() => window.__press(60, 0));

    await page.goto(URL + '#/play/builtin-bach-bwv846');
    await page.waitForSelector('.sheet-line', { timeout: 30000 });
    const slots = await page.evaluate(() => Number(document.querySelector('.sheet').dataset.slots));
    check(slots >= 2, `phone landscape shows ${slots} lines of music`);

    // Play the opening by hand through the stand-in keyboard: the first measure and a little more.
    const opening = [60, 64, 67, 72, 76, 67, 72, 76, 60, 64, 67, 72, 76, 67, 72, 76, 60, 62, 69, 74];
    for (const pitch of opening) {
      await page.evaluate((p) => window.__press(p), pitch);
      await page.waitForTimeout(170);
      await page.evaluate((p) => window.__press(p, 0), pitch);
    }
    const status = await page.textContent('[data-testid=status]');
    check(/^m\. 2 /.test(status), `follows real key presses (status: "${status}")`);
    check((await page.locator('rect.here').count()) === 1, 'the measure being played is tinted');

    // The rest as a simulated practice session with mistakes and restarts.
    await page.evaluate(() => window.__partitura.injectDemo('builtin-bach-bwv846', 'typical', { seed: 21, wrongRate: 0.05 }));
    const line = await page.evaluate(() => Number(document.querySelector('.sheet').dataset.line));
    check(line >= 3, `the display reached the last lines (line ${line})`);
    await page.waitForFunction(() => /wrong/.test(document.querySelector('[data-testid=status]').textContent), null, { timeout: 6000 });
    check(true, `playing stopped is summarised (status: "${await page.textContent('[data-testid=status]')}")`);
    // Page back through the piece: the wrong notes are drawn on the lines they belong to.
    let marked = 0;
    for (let i = 0; i < 9 && marked === 0; i++) {
      marked = await page.locator('.mark-wrong').count();
      await page.keyboard.press('PageUp');
      await page.waitForTimeout(80);
    }
    check(marked > 0, 'wrong notes are marked on the score after playing stops');

    await page.click('[aria-label=More]');
    await page.click('text=Finish session and see the report');
    await page.waitForSelector('.card', { timeout: 20000 });
    check((await page.textContent('.card-title')).includes('Prelude in C major'), 'the session is recognised as the Bach prelude');
    await page.click('text=Open report');
    await page.waitForSelector('.tiles');
    check((await page.locator('.strip .cell').count()) === 35, 'the report has one cell per measure');
    check((await page.locator('.viz svg polyline').count()) >= 1, 'the report draws the tempo curve');

    // A stretch with no sheet open is still recorded and recognised.
    await page.goto(URL + '#/sessions');
    await page.evaluate(() => window.__partitura.injectDemo('builtin-chopin-op28-4', 'clean', { seed: 4, maxMeasures: 10 }));
    await page.evaluate(() => window.__partitura.recorder.end());
    await page.waitForFunction(() => [...document.querySelectorAll('.row')].some((r) => r.textContent.includes('Prelude in E minor')), null, { timeout: 15000 });
    check(true, 'playing without a sheet open is recorded and the piece recognised');

    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.row').length >= 2, null, { timeout: 30000 });
    check(true, 'recordings are still there after reloading');

    // Hanon in another key: open the folder, pick D major, play exercise 1.
    await page.goto(URL + '#/');
    await page.waitForSelector('.folder');
    await page.click('text=Hanon: The Virtuoso Pianist');
    await page.selectOption('.folder select', 'D');
    await page.click('.folder >> text=Exercise 1');
    await page.waitForSelector('.sheet-line', { timeout: 30000 });
    check((await page.textContent('.bar-title')).includes('Exercise 1 in D major'), 'a Hanon exercise opens in the chosen key');
    await page.evaluate(() => window.__partitura.injectDemo('hanon-01@D', 'clean', { seed: 3 }));
    const hanonLine = await page.evaluate(() => Number(document.querySelector('.sheet').dataset.line));
    check(hanonLine >= 3, `the transposed exercise is followed (line ${hanonLine})`);
    const hsid = await page.evaluate(() => window.__partitura.recorder.end());
    await page.goto(URL + '#/session/' + hsid);
    await page.waitForSelector('.card', { timeout: 20000 });
    check((await page.textContent('.card-title')).includes('Exercise 1 in D major'), 'the session is recognised as the exercise in that key');

    // The Moonlight opens from its folder.
    await page.goto(URL + '#/');
    await page.click('text=Beethoven: Sonata No. 14');
    await page.click('.folder >> text=I. Adagio sostenuto');
    await page.waitForSelector('.sheet-line', { timeout: 30000 });
    check((await page.locator('.slot').count()) >= 1, 'the Moonlight sonata opens from its folder');

    // Tablet and e-reader sizes fit more lines; e-ink mode switches animation off.
    await page.setViewportSize({ width: 702, height: 936 });
    await page.goto(URL + '#/play/builtin-chopin-op18');
    await page.waitForSelector('.sheet-line', { timeout: 30000 });
    await page.waitForTimeout(600);
    const tall = await page.evaluate(() => Number(document.querySelector('.sheet').dataset.slots));
    check(tall >= 3, `a 10-inch portrait screen shows ${tall} lines of a dense piece`);
    await page.click('[aria-label=More]');
    await page.click('text=E-ink screen');
    check(await page.evaluate(() => document.documentElement.classList.contains('eink')), 'e-ink mode can be switched on');

    // Following by ear: the browser's microphone is fed a rendered piano recording.
    let wav = null;
    try {
      execFileSync('fluidsynth', ['--version'], { stdio: 'ignore' });
      wav = path.join(os.tmpdir(), `partitura-mic-${process.pid}.wav`);
      execFileSync(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), 'scripts/make-test-audio.ts', 'library/sources/bach-prelude-c-bwv846.musicxml', wav, '5'], { cwd: root, stdio: 'ignore' });
    } catch {
      wav = null;
      console.log('skip microphone test (needs FluidSynth and a piano soundfont)');
    }
    if (wav) {
      const micBrowser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}%noloop`] });
      try {
        const mctx = await micBrowser.newContext({ viewport: { width: 844, height: 390 }, permissions: ['microphone'] });
        const mp = await mctx.newPage();
        mp.on('pageerror', (e) => errors.push(e.message));
        await mp.goto(URL + '#/play/builtin-bach-bwv846');
        await mp.waitForSelector('.sheet-line', { timeout: 60000 });
        await mp.click('[aria-label=More]');
        await mp.click('text=Listen through the microphone');
        await mp.waitForFunction(() => document.querySelector('.menu-card input[type=checkbox]')?.checked, null, { timeout: 10000 });
        check(true, 'the microphone starts from the sheet menu');
        await mp.mouse.click(10, 300);
        // Five measures at the marked tempo take about sixteen seconds.
        await mp.waitForFunction(() => Number(document.querySelector('.sheet').dataset.measure) >= 3, null, { timeout: 30000 });
        const heardAt = await mp.evaluate(() => Number(document.querySelector('.sheet').dataset.measure) + 1);
        check(true, `the sheet follows piano audio through the microphone (reached measure ${heardAt})`);
        await mp.waitForTimeout(6000);
        const micSession = await mp.evaluate(() => window.__partitura.recorder.end());
        await mp.goto(URL + '#/session/' + micSession);
        await mp.waitForSelector('.card', { timeout: 20000 });
        check((await mp.textContent('.lede')).includes('Microphone'), 'the session is recorded as heard through the microphone');
        check((await mp.textContent('.card-title')).includes('Prelude in C major'), 'and recognised as the Bach prelude');
      } finally {
        await micBrowser.close();
        fs.rmSync(wav, { force: true });
      }
    }

    check(errors.length === 0, `no errors in the page${errors.length ? ': ' + errors.join(' | ') : ''}`);
  } catch (err) {
    check(false, `stopped early: ${err.message.split('\n')[0]}`);
    if (errors.length) console.log(errors.join('\n'));
  } finally {
    await browser.close();
    server.kill();
  }
})();
