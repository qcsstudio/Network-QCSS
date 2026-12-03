import { frameTemplate } from './frame-template.js';
import { mountFooter } from './frame-directory.js';

let mounted;

function frameSlot(name, markup) {
  const element = document.createElement('div');
  element.dataset.qcsVixanFrame = name;
  element.innerHTML = markup;
  return element;
}

function preserveBrochureDownload(previousHeader) {
  const download = previousHeader?.querySelector('a.brochure-download[download]');
  const sections = document.querySelector('main.brochure-shell .brochure-overview > nav');
  if (!download || !sections) return null;
  const control = download.cloneNode(true);
  sections.before(control);
  return control;
}

function hidePrevious(element) {
  if (!element) return () => {};
  const previous = { hidden: element.hidden, inert: element.inert };
  element.dataset.qcsVixanPrevious = '';
  element.hidden = true;
  element.inert = true;
  return () => {
    delete element.dataset.qcsVixanPrevious;
    element.hidden = previous.hidden;
    element.inert = previous.inert;
  };
}

function preserveFooterControls(slot, previousFooter) {
  const legal = slot.querySelector('.qcs-home-footer-legal');
  const settings = previousFooter?.querySelector('.qcs-cookie-settings');
  if (settings) {
    const control = document.createElement('button');
    control.className = 'qcs-frame-cookie-settings';
    control.type = 'button';
    control.textContent = 'Cookie settings';
    control.addEventListener('click', () => window.dispatchEvent(new Event('qcs-open-consent')));
    legal.append(control);
  }
  const admin = [...(previousFooter?.querySelectorAll('a[href]') ?? [])]
    .find(link => link.origin === location.origin && /^\/admin(?:\/|$)/.test(link.pathname));
  if (admin) legal.append(admin.cloneNode(true));
}

function connectMenu(headerSlot, panelSlot, signal) {
  const header = headerSlot.querySelector('header');
  const panel = panelSlot.querySelector('.qcs-vixan-panel');
  const desktop = matchMedia('(min-width: 1024px)');
  const mobileToggle = header.querySelector('.cs_munu_toggle');
  const desktopToggle = header.querySelector('.cs_icon_btn');
  const close = panel.querySelector('.cs_close');
  const menuList = header.querySelector('.cs_nav_list');
  const dropdowns = [...headerSlot.querySelectorAll('.cs_munu_dropdown_toggle'), ...panelSlot.querySelectorAll('.cs_munu_dropdown_toggle_1')];
  let opener;
  let active = false;

  function setDropdown(button, open) {
    const list = document.getElementById(button.getAttribute('aria-controls'));
    if (!list) return;
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', button.getAttribute('aria-label').replace(/^(?:Expand|Collapse)/, open ? 'Collapse' : 'Expand'));
    button.classList.toggle('active', open);
    button.parentElement.classList.toggle('active', open);
    list.style.display = open ? 'block' : 'none';
  }

  function setMenu(open, restoreFocus = false) {
    active = open;
    header.dataset.menuOpen = String(open);
    mobileToggle.classList.toggle('cs_toggle_active', open && !desktop.matches);
    mobileToggle.setAttribute('aria-expanded', String(open && !desktop.matches));
    mobileToggle.setAttribute('aria-label', open && !desktop.matches ? 'Close menu' : 'Open menu');
    mobileToggle.querySelector('strong').textContent = open && !desktop.matches ? 'Close' : 'Menu';
    desktopToggle.setAttribute('aria-expanded', String(open && desktop.matches));
    menuList.style.display = desktop.matches ? 'flex' : open ? 'block' : 'none';
    menuList.inert = !desktop.matches && !open;
    panel.classList.toggle('active', open && desktop.matches);
    panel.inert = !open || !desktop.matches;
    panel.setAttribute('aria-hidden', String(panel.inert));
    if (panel.inert) panel.removeAttribute('aria-modal');
    else panel.setAttribute('aria-modal', 'true');
    if (open && desktop.matches) close.focus({ preventScroll: true });
    if (!open) dropdowns.forEach(button => setDropdown(button, false));
    if (restoreFocus) opener?.focus({ preventScroll: true });
  }

  for (const button of [mobileToggle, desktopToggle]) {
    button.addEventListener('click', () => {
      if (!active) opener = button;
      setMenu(!active, active);
    }, { signal });
  }
  for (const button of dropdowns) button.addEventListener('click', () => {
    const next = button.getAttribute('aria-expanded') !== 'true';
    dropdowns.forEach(other => { if (other !== button) setDropdown(other, false); });
    setDropdown(button, next);
  }, { signal });
  close.addEventListener('click', () => setMenu(false, true), { signal });
  panel.querySelector('.cs_side_header_overlay')?.addEventListener('click', () => setMenu(false, true), { signal });
  for (const slot of [headerSlot, panelSlot]) slot.addEventListener('click', event => {
    if (active && event.target.closest('a[href]')) setMenu(false);
  }, { signal });
  desktop.addEventListener('change', () => setMenu(false), { signal });
  document.addEventListener('keydown', event => {
    if (!active) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setMenu(false, true);
    }
    if (event.key !== 'Tab' || !desktop.matches) return;
    const focusable = [...panel.querySelectorAll('a[href],button:not([disabled])')].filter(item => item.getClientRects().length);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first && last && (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }, { signal });
  document.addEventListener('click', event => {
    if (active && !desktop.matches && !headerSlot.contains(event.target)) setMenu(false);
  }, { signal });

  let previousScroll = window.scrollY;
  function scroll() {
    const current = Math.max(window.scrollY, 0);
    const sticky = current >= header.offsetHeight + 30;
    header.classList.toggle('cs_gescout_sticky', sticky);
    if (!sticky || current !== previousScroll) headerSlot.classList.toggle('qcs-frame-scroll-hide', sticky && current > previousScroll);
    previousScroll = current;
  }
  scroll();
  window.addEventListener('scroll', scroll, { passive: true, signal });
  setMenu(false);
}

export function mountVixanFrame() {
  if (mounted || !document.querySelector('main') || document.querySelector('header.qcs-vixan-header')) return false;
  const previousHeader = document.querySelector('header.site-header, header.enterprise-header, header.brochure-header, body > header');
  const previousFooter = document.querySelector('footer.site-footer, footer.brochure-footer, body > footer');
  const header = frameSlot('header', frameTemplate.header);
  const panel = frameSlot('panel', frameTemplate.panel);
  const social = frameSlot('social', frameTemplate.social);
  const footer = frameSlot('footer', frameTemplate.footer);
  const events = new AbortController();
  const download = preserveBrochureDownload(previousHeader);
  preserveFooterControls(footer, previousFooter);
  const skip = document.querySelector('body > :is(.skip-link, .brochure-skip)');
  if (skip) skip.after(header, panel, social);
  else document.body.prepend(header, panel, social);
  if (previousFooter) previousFooter.before(footer);
  else document.body.append(footer);
  connectMenu(header, panel, events.signal);
  mountFooter();
  const restoreHeader = hidePrevious(previousHeader);
  const restoreFooter = hidePrevious(previousFooter);
  document.documentElement.dataset.qcsVixanFrameActive = '';
  mounted = { events, nodes: [header, panel, social, footer, download].filter(Boolean), restoreHeader, restoreFooter };
  return true;
}

export function unmountVixanFrame() {
  if (!mounted) return;
  mounted.events.abort();
  mounted.nodes.forEach(node => node.remove());
  mounted.restoreHeader();
  mounted.restoreFooter();
  delete document.documentElement.dataset.qcsVixanFrameActive;
  mounted = undefined;
}
