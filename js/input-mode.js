// 操作方式：觸控（手機、平板）或滑鼠（電腦），記在這台裝置，不跟著筆記本走。
// 沒選過就看主要的輸入裝置：能懸停的精準指標（滑鼠、觸控板）＝滑鼠，其他＝觸控。
// 手機版面（視窗窄）一律用觸控，不管選了什麼：那裡的操作都是照手指設計的，也沒有切換的地方。
const load = () => { try { return localStorage.getItem('inputMode'); } catch { return null; } };
const save = value => { try { localStorage.setItem('inputMode', value); } catch { /* ignore */ } };
const detect = () => (matchMedia('(hover: hover) and (pointer: fine)').matches ? 'mouse' : 'touch');
const PHONE = matchMedia('(max-width: 767px)');
const valid = m => (m === 'mouse' || m === 'touch' ? m : null);

export function setupInputMode({ board, panel, onChange }) {
  const buttons = [...panel.querySelectorAll('[data-input-mode]')];
  let mode = valid(load()) ?? detect();

  function apply() {
    const now = PHONE.matches ? 'touch' : mode;
    board.setInputMode(now);
    document.documentElement.dataset.input = now;
    for (const b of buttons) {
      const on = b.dataset.inputMode === mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    onChange?.(now);
  }

  panel.addEventListener('click', e => {
    const b = e.target.closest('[data-input-mode]');
    if (!b) return;
    mode = b.dataset.inputMode;
    save(mode);
    apply();
  });
  // 其他分頁改了也跟著換
  window.addEventListener('storage', e => {
    if (e.key !== 'inputMode') return;
    mode = valid(e.newValue) ?? detect();
    apply();
  });

  PHONE.addEventListener('change', apply);
  apply();
}
