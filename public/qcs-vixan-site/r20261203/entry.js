import { mountVixanContent } from './content.js';
import { mountVixanFrame, unmountVixanFrame } from './frame.js';

const root = document.documentElement;
const publicSites = /^\/(?:about|blog|contact|courses|diagnose|institute|intelligence|network-tools|portfolio|resources|security-advisories|services|solutions|tools)(?:\/|$)/;
let mounted = false;
let cleanup;
let frame = 0;
let current;

function publicPath() {
  const path = location.pathname.replace(/\/$/, '') || '/';
  const query = new URLSearchParams(location.search);
  if (['draft', 'preview', '_rsc'].some(key => query.has(key))) return null;
  return path === '/' || path === '/privacy' || path === '/portal/access'
    || path === '/capabilities' || publicSites.test(path) ? path : null;
}

function updateTheme() {
  const path = publicPath();
  if (!path) {
    cleanup?.();
    cleanup = undefined;
    if (mounted) unmountVixanFrame();
    mounted = false;
    current = undefined;
    root.removeAttribute('data-qcs-vixan-content');
    return;
  }
  if (path === current) return;
  if (!mounted && document.querySelector('.qcs-vixan-header')) return;

  cleanup?.();
  root.setAttribute('data-qcs-vixan-content', '');
  mountVixanFrame();
  mounted = true;
  current = path;
  cleanup = mountVixanContent();
}

function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(updateTheme);
  });
}

window.addEventListener('qcs-vixan-route-ready', schedule);
window.addEventListener('pageshow', () => { if (mounted) schedule(); });

if (root.hasAttribute('data-qcs-vixan-app') || !document.querySelector('.site-header')
  || document.getElementById('consent-mode-default')) {
  schedule();
} else {
  const observer = new MutationObserver(() => {
    if (!document.getElementById('consent-mode-default')) return;
    observer.disconnect();
    clearTimeout(expiry);
    schedule();
  });
  observer.observe(document.head, { childList: true, subtree: true });
  observer.observe(document.body, { childList: true, subtree: true });
  const expiry = setTimeout(() => observer.disconnect(), 20000);
}
