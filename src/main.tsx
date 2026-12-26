import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initialLocale, loadZhMessages } from './i18n';
import './styles.css';

// After an update, an already-open tab still references the previous
// build's lazy chunks (Services, Wizard, Office3D...). Those files are
// gone, so the dynamic import fails and React has nothing to render —
// a blank page with no explanation. Vite reports this as
// `vite:preloadError`: reload once to pick up the new build, and if it
// still fails (offline, half-written dist), say so plainly instead of
// looping or white-screening.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  const KEY = 'aq-preload-reload-at';
  const last = Number(sessionStorage.getItem(KEY) ?? 0);
  if (Date.now() - last > 30_000) {
    sessionStorage.setItem(KEY, String(Date.now()));
    window.location.reload();
    return;
  }
  if (document.getElementById('aq-reload-banner')) return;
  const zh = localStorage.getItem('aq-locale') === 'zh-TW';
  const banner = document.createElement('div');
  banner.id = 'aq-reload-banner';
  banner.setAttribute('role', 'alert');
  banner.style.cssText =
    'position:fixed;inset:auto 16px 16px 16px;z-index:9999;padding:14px 16px;border-radius:14px;' +
    'background:#fff8e6;color:#4a3a00;border:1px solid #e3c878;font:15px/1.5 system-ui,sans-serif;' +
    'display:flex;gap:12px;align-items:center;justify-content:space-between;box-shadow:0 8px 30px rgba(0,0,0,.18)';
  const text = document.createElement('span');
  text.textContent = zh
    ? 'Agent Quarter 剛更新過，這個分頁載入不到新版檔案。重新整理一次就好。'
    : 'Agent Quarter was just updated and this tab could not load the new files. Reload once to continue.';
  const button = document.createElement('button');
  button.textContent = zh ? '重新整理' : 'Reload';
  button.style.cssText =
    'flex:none;padding:8px 16px;border-radius:999px;border:0;background:#4c7a34;color:#fff;font:inherit;cursor:pointer';
  button.addEventListener('click', () => window.location.reload());
  banner.append(text, button);
  document.body.appendChild(banner);
});

// zh-TW is a separate chunk; when it is the saved language, load it
// before first render so the office never flashes English first. If
// the chunk fails (half-written update), render anyway — App falls
// back to English and the preload-error banner above explains.
async function start() {
  if (initialLocale() === 'zh-TW') {
    try {
      await loadZhMessages();
    } catch {
      /* English fallback; see banner handler */
    }
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
