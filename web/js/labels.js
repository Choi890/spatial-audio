// Texts shared by the music and the video panel.
export const HRTF_TEXT = { kemar: 'KEMAR', ku100: 'KU100', h003: '청취자 A', h009: '청취자 B' };
export const HRTF_TIP = {
  kemar: 'MIT KEMAR 더미헤드 (기본)', ku100: 'Neumann KU100 더미헤드 (SADIE II)',
  h003: '실제 사람 귀 측정 · SADIE II 003', h009: '실제 사람 귀 측정 · SADIE II 009',
};
export const TRACK_TEXT = {
  off: '머리 추적', loading: '준비 중…', calibrating: '정면을 바라보세요',
  tracking: '머리 추적 중', holding: '방향 유지 중', denied: '카메라를 쓸 수 없음',
};
export const HRTF_KEY = 'spatial.hrtf';
export const fmt = (s) => {
  if (!isFinite(s)) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
export const setFill = (el) => el.style.setProperty('--p', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
/** The active panel: 'music' or 'video'. */
export const mode = () => document.body.dataset.mode || 'music';
