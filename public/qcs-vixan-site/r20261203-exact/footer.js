const mountedFooters = new WeakMap();
const noop = () => {};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function copyAnchor(source, className) {
  const anchor = element('a', className, source.textContent.trim() || source.getAttribute('aria-label'));
  for (const key of ['href', 'target', 'rel', 'aria-label', 'aria-current', 'download']) {
    if (source.hasAttribute(key)) anchor.setAttribute(key, source.getAttribute(key));
  }
  return anchor;
}

function contactRow(symbol, content) {
  const row = element('li');
  const marker = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  marker.setAttribute('viewBox', '0 0 24 24');
  marker.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(marker.namespaceURI, 'path');
  path.setAttribute('d', symbol);
  marker.append(path);
  const icon = element('i');
  icon.append(marker);
  row.append(icon, content);
  return row;
}

function copyDirectory(source) {
  if (!source) return null;
  const directory = element('nav', 'qcs-vixan-exact-directory');
  directory.setAttribute('aria-label', source.getAttribute('aria-label') || 'Footer directory');
  for (const group of source.children) {
    const heading = group.querySelector('h2, h3');
    const links = group.querySelectorAll('a[href]');
    if (!heading || !links.length) continue;
    const section = element('section');
    const list = element('ul');
    for (const link of links) {
      const item = element('li');
      item.append(copyAnchor(link));
      list.append(item);
    }
    section.append(element('h2', 'cs_primary_font', heading.textContent.trim()), list);
    directory.append(section);
  }
  return directory.childElementCount ? directory : null;
}

export function mountVixanExactFooter(footer) {
  if (!footer?.matches('footer') || footer.hidden || !footer.parentNode || mountedFooters.has(footer)) return noop;
  const sourceBrand = footer.querySelector('.qcs-home-brand, .qcs-footer-logo-link, .brochure-footer a:has(img)');
  const sourceCta = footer.querySelector('a.qcs-home-footer-cta, a.qcs-footer-cta');
  if (!sourceBrand || !sourceCta || !sourceBrand.querySelector('img')) return noop;

  const replacement = element('footer', 'cs_footer cs_primary_bg');
  replacement.dataset.qcsVixanExactFooter = '';
  replacement.setAttribute('aria-label', footer.getAttribute('aria-label') || 'Site footer');
  const container = element('div', 'container');
  const row = element('div', 'row');
  const left = element('div', 'col-lg-5');
  const right = element('div', 'col-lg-6 offset-lg-1');
  const info = element('div', 'cs_footer_info');
  const brand = copyAnchor(sourceBrand, 'qcs-vixan-exact-footer-brand');
  const logo = sourceBrand.querySelector('img').cloneNode(true);
  logo.removeAttribute('id');
  brand.replaceChildren(logo);
  info.append(brand);
  const description = footer.querySelector('.cs_footer_info > p, .qcs-footer-brand > p');
  if (description) info.append(element('p', '', description.textContent.trim()));
  const cta = copyAnchor(sourceCta, 'cs_primary_font anim_text_upanddowns');
  cta.replaceChildren(element('span', '', cta.textContent));
  info.append(cta);
  left.append(info);

  const social = element('div', 'cs_footer_social');
  for (const link of footer.querySelectorAll('.qcs-social-rail--footer a[href], .qcs-footer-social a[href]')) {
    social.append(copyAnchor(link, 'cs_center'));
  }
  if (social.childElementCount) right.append(social, element('div', 'cs_height_60 cs_height_lg_30'));
  const contact = element('ul', 'cs_footer_contact_list cs_mp0');
  const area = footer.querySelector('.qcs-footer-reach')?.textContent.trim() || 'India and international clients';
  contact.append(contactRow('M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Zm-8 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', area));
  const inquiry = footer.querySelector('.qcs-iron-footer-urgent a[href]');
  if (inquiry) contact.append(contactRow('M12 3a9 9 0 0 0-9 9v3a3 3 0 0 0 3 3h2v-6H5a7 7 0 1 1 14 0h-3v6h2a3 3 0 0 0 3-3v-3a9 9 0 0 0-9-9Z', copyAnchor(inquiry)));
  right.append(contact);
  row.append(left, right);
  container.append(row, element('div', 'cs_height_90 cs_height_lg_60'));

  const directory = copyDirectory(footer.querySelector('.qcs-iron-footer-directory, .qcs-footer-links'));
  if (directory) container.append(directory);
  const directoryPaths = new Set(Array.from(directory?.querySelectorAll('a[href]') || [], link => link.pathname));
  for (const link of footer.querySelectorAll('.qcs-home-footer-links a[href]')) {
    if (!directoryPaths.has(link.pathname)) {
      const item = element('li');
      item.append(copyAnchor(link));
      contact.append(item);
    }
  }
  const originalNav = footer.querySelector('.cs_footer_nav');
  if (originalNav) {
    const nav = element('nav');
    nav.setAttribute('aria-label', 'Footer navigation');
    const links = element('ul', 'cs_footer_nav');
    for (const link of originalNav.querySelectorAll('a[href]')) {
      const item = element('li');
      item.append(copyAnchor(link));
      links.append(item);
    }
    nav.append(links);
    container.append(nav);
  }

  const legal = element('div', 'cs_copyright text-center');
  const legalContent = element('div', 'container qcs-vixan-exact-legal');
  const sourceLegal = footer.querySelector('.qcs-home-footer-legal, .qcs-footer-bottom');
  const copyright = sourceLegal?.querySelector('small, p');
  if (copyright) legalContent.append(element('span', '', copyright.textContent.trim()));
  for (const control of sourceLegal?.querySelectorAll('a[href], button') || []) {
    if (control.matches('a')) legalContent.append(copyAnchor(control));
    else {
      const button = element('button', '', control.textContent.trim());
      button.type = 'button';
      button.addEventListener('click', () => control.click());
      legalContent.append(button);
    }
  }
  legal.append(legalContent);
  replacement.append(element('div', 'cs_height_150 cs_height_lg_60'), container, legal);

  const previous = { hidden: footer.hidden, inert: footer.inert, id: footer.id };
  if (previous.id) {
    footer.removeAttribute('id');
    replacement.id = previous.id;
  }
  footer.after(replacement);
  footer.hidden = true;
  footer.inert = true;
  footer.dataset.qcsVixanExactFooterPrevious = '';
  function cleanup() {
    replacement.remove();
    footer.hidden = previous.hidden;
    footer.inert = previous.inert;
    if (previous.id) footer.id = previous.id;
    delete footer.dataset.qcsVixanExactFooterPrevious;
    mountedFooters.delete(footer);
  }
  mountedFooters.set(footer, cleanup);
  return cleanup;
}
