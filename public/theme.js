// Display theme: "auto" (follow the system), "light" or "dark".
// Saved in this browser's localStorage, so this device keeps its choice after logout or restart.
// Loaded as a classic script in <head> so the saved theme applies before the first paint.
(() => {
  const KEY = 'theme';
  const valid = (t) => t === 'light' || t === 'dark' || t === 'auto';
  const read = () => {
    try { const t = localStorage.getItem(KEY); return valid(t) ? t : 'auto'; } catch { return 'auto'; }
  };
  const apply = (t) => {
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
  };
  apply(read());

  document.addEventListener('DOMContentLoaded', () => {
    const pickers = document.querySelectorAll('select[data-theme-picker]');
    const sync = (t) => pickers.forEach((s) => { s.value = t; });
    sync(read());
    pickers.forEach((s) => s.addEventListener('change', () => {
      const t = valid(s.value) ? s.value : 'auto';
      try { localStorage.setItem(KEY, t); } catch { /* storage blocked: applies until reload */ }
      apply(t);
      sync(t);
    }));
  });
  // Another tab on this device changed the theme.
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    const t = read();
    apply(t);
    document.querySelectorAll('select[data-theme-picker]').forEach((s) => { s.value = t; });
  });
})();
