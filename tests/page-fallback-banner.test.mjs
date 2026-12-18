// content/page.js on Dropout's own Home, when Leanback cannot draw its own:
// the banner's buttons (sites/dropout.json pages.browse.focusable) are
// reached from the first row, as on Leanback's own Home.
import { T } from '../../firefox-tools/harness/lib.mjs';
import { URLS, boot, unreadHome, layOutUnreadHome, shelf } from './page-support.mjs';

const home = () => boot({ html: unreadHome(), url: URLS.browse, before: (win) => layOutUnreadHome(win) });
const buttons = (doc) => [...doc.querySelectorAll('.carousel .featured-carousel-slide:not(.hidden) .slide-buttons a[href], .carousel .featured-carousel-slide:not(.hidden) .slide-buttons button')];

T.runAsync('Dropout\'s own Home: ▲ from the first row is the banner\'s Watch now; ◀ ▶ go along its buttons, My list included; ▼ is the row again', async () => {
  const p = await home();
  const [watch, trailer, myList] = buttons(p.doc);
  T.eq(p.doc.activeElement, shelf(p.doc, 0)[0]);
  p.key('ArrowUp');
  T.eq(p.doc.activeElement, watch, 'Watch now, above the first card');
  p.key('ArrowRight');
  T.eq(p.doc.activeElement, trailer);
  p.key('ArrowRight');
  T.eq(p.doc.activeElement, myList, 'Dropout\'s My list button too');
  p.key('ArrowLeft');
  p.key('ArrowLeft');
  T.eq(p.doc.activeElement, watch);
  p.key('ArrowDown');
  T.eq(p.doc.activeElement, shelf(p.doc, 0)[0], 'back down to the first row');
});

await T.exit();
