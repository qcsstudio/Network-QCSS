import { mountVixanExactFooter } from './footer.js';
import { mountFooter } from './frame-directory.js';

const tool = document.querySelector('.qcs-tools-vixan');
const resourceIndex = location.pathname === '/resources';
const ready = tool ? '.qcs-tools-vixan[data-vixan-motion-ready]'
  : resourceIndex ? '.qcs-resource-filters button:enabled'
    : '.qcs-vixan-cursor, #consent-mode-default';

function install() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    mountFooter();
    mountVixanExactFooter(document.querySelector('footer.qcs-home-footer, footer.site-footer'));
  }));
}

if (document.querySelector(ready)) install();
else {
  const observer = new MutationObserver(() => {
    if (!document.querySelector(ready)) return;
    observer.disconnect();
    clearTimeout(expiry);
    install();
  });
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: Boolean(tool || resourceIndex),
    attributeFilter: tool ? ['data-vixan-motion-ready'] : resourceIndex ? ['disabled'] : undefined,
  });
  const expiry = setTimeout(() => observer.disconnect(), 20000);
}
