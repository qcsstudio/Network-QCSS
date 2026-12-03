import { mountVixanEditorial } from './editorial.js';
import { mountVixanFrame, unmountVixanFrame } from './frame.js';
import { mountVixanExactFooter } from './footer.js';
import { mountVixanMotion } from './motion.js';
import { mountVixanUtility } from './utility.js';

const root = document.documentElement;
const publicSites = /^\/(?:about|blog|contact|courses|diagnose|institute|intelligence|network-tools|portfolio|resources|security-advisories|services|solutions|tools)(?:\/|$)/;
let current;
let cleanup;
let frame = 0;

function publicPath() {
  const path = location.pathname.replace(/\/$/, '') || '/';
  const query = new URLSearchParams(location.search);
  if (['draft', 'preview', '_rsc', 'token', 'signature'].some(key => query.has(key))) return null;
  return path === '/' || path === '/privacy' || path === '/portal/access'
    || path === '/capabilities' || publicSites.test(path) ? path : null;
}

function updateTheme() {
  const path = publicPath();
  const main = path && document.querySelector('main');
  if (main && current?.path === path && current.main === main) return;

  cleanup?.();
  cleanup = undefined;
  current = undefined;
  if (!main || document.querySelector('header.qcs-vixan-header')) return;

  root.setAttribute('data-qcs-vixan-exact', '');
  root.setAttribute('data-qcs-vixan-content', '');
  const revert = [() => {
    root.removeAttribute('data-qcs-vixan-content');
    root.removeAttribute('data-qcs-vixan-exact');
  }];
  cleanup = () => {
    while (revert.length) revert.pop()?.();
  };
  try {
    mountVixanFrame();
    revert.push(unmountVixanFrame);
    revert.push(mountVixanExactFooter(document.querySelector('[data-qcs-vixan-frame="footer"] footer')));
    revert.push(mountVixanEditorial(main, path) ?? mountVixanUtility(main, path));
    revert.push(mountVixanMotion(main));
    current = { main, path };
  } catch (error) {
    cleanup();
    cleanup = undefined;
    console.warn('Unable to prepare this Vixan layout', error);
  }
}

function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(updateTheme);
  });
}

window.addEventListener('qcs-vixan-route-ready', schedule);
window.addEventListener('pageshow', schedule);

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
