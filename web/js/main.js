// Two players in one page: music (app.js) and video (video.js), one tab each.
// Switching pauses the other one and suspends its audio context, so only
// one spatial renderer uses the CPU at a time.
import './app.js';
import './video.js';

const TAB_KEY = 'spatial.tab';
const tabs = { music: document.getElementById('tab-music'), video: document.getElementById('tab-video') };
const panels = { music: document.getElementById('music-panel'), video: document.getElementById('video-panel') };
const foots = { music: document.getElementById('music-foot'), video: document.getElementById('video-foot') };

function show(m) {
  if (document.body.dataset.mode === m) return;
  document.body.dataset.mode = m;
  for (const k of Object.keys(tabs)) {
    const on = k === m;
    tabs[k].setAttribute('aria-selected', String(on));
    tabs[k].tabIndex = on ? 0 : -1;
    panels[k].hidden = !on;
    foots[k].hidden = !on;
  }
  localStorage.setItem(TAB_KEY, m);
  window.dispatchEvent(new CustomEvent('spatial:mode', { detail: m }));
}
// a click with the mouse leaves no focus on the tab: the arrows then move the film, not the tabs
tabs.music.addEventListener('click', (e) => { show('music'); if (e.detail) tabs.music.blur(); });
tabs.video.addEventListener('click', (e) => { show('video'); if (e.detail) tabs.video.blur(); });
// arrow keys move between the tabs (tablist pattern)
for (const t of Object.values(tabs)) {
  t.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const next = document.body.dataset.mode === 'music' ? 'video' : 'music';
    show(next);
    tabs[next].focus();
  });
}
show(localStorage.getItem(TAB_KEY) === 'video' ? 'video' : 'music');
