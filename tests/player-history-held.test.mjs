// content/player.js: where Dropout's player puts a video before it plays here
// is not the viewer's place in it, so the watch history never hears of it.
import { T } from '../../firefox-tools/harness/lib.mjs';
import { boot, HOLDING } from './player-support.mjs';

const LEFT_AT = { entries: { ep1: { url: 'https://watch.dropout.tv/videos/ep1', duration: 1500, local: { position: 724, at: Date.now() - 1000 } } } };

T.runAsync('watch history: behind the details page, Dropout\'s player moving to its own start point and being held writes nothing; after Watch, the viewer\'s place does', async () => {
  const { video, st, win, bg, cmd } = await boot({ duration: 1500, pageInfo: HOLDING, progress: LEFT_AT });
  const reports = () => bg.filter((m) => m.type === 'history:progress');
  await T.sleep(30);
  // Dropout's player goes to where it thinks the video was left, then its
  // autoplay is taken back by the hold.
  st.currentTime = 200;
  video.dispatchEvent(new win.Event('seeked'));
  video.play();
  T.eq(st.paused, true, 'held');
  win.dispatchEvent(new win.Event('blur'));
  T.eq(reports().length, 0, 'nothing reported while the video has not played here');
  // Watch: it picks up at Leanback's point, and pausing reports that.
  await cmd({ type: 'player:hold', on: false, play: true });
  T.eq(st.currentTime, 724, 'resumed at the history\'s point, not Dropout\'s');
  st.currentTime = 800;
  await cmd({ type: 'player:command', cmd: 'toggle' });
  T.eq(reports().at(-1).position, 800);
  // Back to the details page: where the viewer stopped is kept.
  await cmd({ type: 'player:command', cmd: 'toggle' });
  st.currentTime = 830;
  await cmd({ type: 'player:hold', on: true });
  T.eq(reports().at(-1).position, 830);
});

await T.exit();
