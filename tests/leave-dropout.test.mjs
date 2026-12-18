// Back on Home asks "Leave Dropout?" (Back On Home: Asks first): the box on
// Home (content/page-back.js), the background closing the window on Exit
// (background.js), and the setting's values (lib/settings.js).
import fs from 'node:fs';
import { T, loadScript, loadScripts, makeBrowserShim } from '../../firefox-tools/harness/lib.mjs';
import { fixture, URLS, boot as bootPage } from './page-support.mjs';

const S = loadScript(T.extFile('lib/settings.js'), {}).TenfootSettings;
const BG_FILES = JSON.parse(fs.readFileSync(T.extFile('manifest.json'), 'utf8')).background.scripts.map((f) => T.extFile(f));

function bootBackground() {
  const shim = makeBrowserShim({ tabs: [{ id: 1, url: 'https://watch.dropout.tv/browse', active: true }] });
  shim.browser.management = { getSelf: async () => ({ installType: 'normal' }) };
  const closed = [];
  shim.browser.windows = { remove: async (id) => { closed.push(id); } };
  loadScripts(BG_FILES, { browser: shim.browser, fetch: async () => ({ ok: false }) });
  const home = { tab: { id: 1, windowId: 3 }, frameId: 0, id: 'self' };
  const send = (m, sender = home) => shim.sendToBackground(m, sender);
  return { send, closed };
}

T.runAsync('background: Back on Home asks first on a signed copy; Exit, confirmed, closes the window the tab is in', async () => {
  const { send, closed } = bootBackground();
  T.eq(await send({ type: 'exit' }), { ok: true, action: 'ask' });
  T.eq(closed, [], 'nothing closes before the answer');
  T.eq(await send({ type: 'exit', confirmed: true }), { ok: true, action: 'close-window' });
  T.eq(closed, [3]);
});

T.run('settings: Back On Home is Does nothing or Asks first; "Closes the tab", picked before, is now Asks first', () => {
  const row = S.ROWS.find((r) => r.id === 'exitHook');
  T.eq(row.values.map((v) => row.names[v]), ['Does nothing', 'Asks first']);
  T.eq(S.normalize({ development: true, exitHook: 'close-tab', exitHookSet: true }).exitHook, 'ask');
});

async function onHome() {
  const p = await bootPage({ html: fixture('home.html'), url: URLS.browse });
  p.replies.exit = { ok: true, action: 'ask' };
  await T.sleep(50);
  return p;
}

const box = (p) => p.doc.querySelector('.tenfoot-ask');
const confirmedExits = (p) => p.bg.filter((m) => m.type === 'exit' && m.confirmed === true);

T.runAsync('Home: Back opens "Leave Dropout?" with Exit and Cancel, Cancel selected; Back again closes it and stays on Home', async () => {
  const p = await onHome();
  p.key('Escape');
  await T.sleep(20);
  T.notOk(box(p).hidden, 'the box is up');
  T.eq(box(p).querySelector('.tenfoot-ask-title').textContent, 'Leave Dropout?');
  T.eq([...box(p).querySelectorAll('.tenfoot-ask-button')].map((b) => b.textContent), ['Exit', 'Cancel']);
  T.eq(p.doc.activeElement.dataset.tenfootAsk, 'cancel', 'Cancel selected');
  p.key('Escape');
  await T.sleep(20);
  T.ok(box(p).hidden, 'closed');
  T.eq(confirmedExits(p), [], 'nothing closes');
  T.eq((await p.state()).kind, 'browse', 'still on Home');
});

T.runAsync('Home: in "Leave Dropout?", OK on Cancel closes the box; OK on Exit asks the background to close the window', async () => {
  const p = await onHome();
  p.key('Escape');
  await T.sleep(20);
  p.key('Enter');
  await T.sleep(20);
  T.ok(box(p).hidden);
  T.eq(confirmedExits(p), []);
  p.key('Escape');
  await T.sleep(20);
  p.key('ArrowLeft');
  T.eq(p.doc.activeElement.dataset.tenfootAsk, 'exit');
  p.key('Enter');
  await T.sleep(20);
  T.eq(confirmedExits(p).length, 1);
});

await T.exit();
