const catalogPaths = new Set(['/institute', '/intelligence', '/courses/ccna']);
const contactPaths = new Set(['/diagnose', '/portal/access']);

export function mountVixanUtility(main, path) {
  if (!main) return;
  const catalog = catalogPaths.has(path) || /^\/solutions(?:\/|$)/.test(path);
  const contact = contactPaths.has(path) || /^\/tools\//.test(path);
  const reading = /^\/courses\/(?:ccna|fortigate)(?:\/|$)/.test(path) || path === '/privacy' || path === '/capabilities';
  if (!catalog && !contact && !reading) return;

  const assigned = new Map();
  function mark(element, ...classes) {
    if (!element) return;
    const added = assigned.get(element) ?? [];
    for (const name of classes) {
      if (element.classList.contains(name)) continue;
      element.classList.add(name);
      added.push(name);
    }
    if (added.length) assigned.set(element, added);
  }
  function markAll(scope, selector, ...classes) {
    for (const element of scope.querySelectorAll(selector)) mark(element, ...classes);
  }

  mark(main, 'qcs-vixan-utility');
  markAll(main, 'a.button.primary, button.button.primary, .brochure-contact > a', 'cs_btn', 'cs_style_1', 'cs_type_btn');
  for (const heading of main.querySelectorAll('.section-heading')) {
    if (heading.closest('.tool-shell, .packet-explorer, form')) continue;
    mark(heading, 'cs_section_heading', 'cs_style_1');
    mark(heading.querySelector('h2'), 'cs_section_title', 'anim_heading_title');
    mark(heading.querySelector('.eyebrow'), 'cs_section_subtitle');
  }

  const hero = main.querySelector(':scope > :is(.page-hero, .ccna-course-hero, .ccna-lesson-hero, .ccna-foundations-header, .brochure-overview, .portal-access-panel)');
  if (hero) {
    mark(hero, 'qcs-vixan-utility-hero');
    mark(hero.querySelector('h1'), 'cs_section_title', contact ? 'anim_text_writting' : reading && !catalog ? 'anim_word_writting' : 'anim_text_writting');
    mark(hero.querySelector('.eyebrow'), 'cs_section_subtitle');
  }

  if (catalog && hero) {
    mark(hero, 'qcs-vixan-service-hero', 'cs_service_details');
    const copy = hero.querySelector(':scope > :is(.page-hero-copy, .ccna-course-copy)');
    mark(copy, 'qcs-vixan-service-copy', 'cs_service_details_text');
    mark(hero.querySelector(':scope > figure.domain-hero-visual'), 'cs_service_details_img');
    if (copy) markAll(copy, ':scope > p:not(.eyebrow)', 'anim_text');
    markAll(main, '.service-grid, .pillar-grid, .ccna-method-grid', 'cs_card_work', 'cs_style_1', 'qcs-vixan-work-cards');
    markAll(main, '.qcs-vixan-work-cards > :is(article, a)', 'cs_card', 'anim_div_ShowLeftSide');
    markAll(main, '.intelligence-lane, .ccna-module > header, .institute-ccna-method', 'anim_div_ShowDowns');
  } else if (reading) {
    mark(main, 'qcs-vixan-reading');
    mark(hero, 'qcs-vixan-reading-hero');
    markAll(main, '.section.prose, .fg-content, .ccna-foundations-layout > article, .ccna-lesson-article, .brochure-services, .brochure-evidence', 'cs_portfolio_details');
    markAll(main, '.section.prose > h2, .ccna-foundation-unit > h2, .ccna-foundation-unit > header h2, .ccna-teaching-section > header h2, .brochure-services > h2, .brochure-evidence h2', 'cs_heading_text', 'anim_heading_title');
    markAll(main, '.ccna-foundation-check, .ccna-practice-section > div, .ccna-early-glossary > div', 'cs_accordeon');
    markAll(main, '.cs_accordeon details', 'cs_accordion_item', 'cs_color_1');
    markAll(main, '.cs_accordeon summary', 'cs_accordion_header');
    markAll(main, '.cs_accordeon details > :not(summary)', 'cs_accordion_body');
  }

  if (contact) {
    mark(main, 'qcs-vixan-contact');
    mark(hero, 'qcs-vixan-contact-hero', 'cs_contact');
    mark(hero?.querySelector('h1'), 'cs_contact_title');
    mark(hero?.querySelector('.eyebrow'), 'cs_contact_subtitle', 'anim_text_upanddowns');
    markAll(main, '.tool-shell, .portal-access-methods', 'cs_contact_ms');
    markAll(main, '.assessment-form, .portal-access-methods form', 'cs_from');
    markAll(main, '.assessment-form label, .portal-access-methods form label', 'qcs-vixan-field');
    markAll(main, '.assessment-form select, .portal-access-methods form :is(input[type="email"], input[type="password"])', 'qcs-vixan-input');
    markAll(main, '.assessment-result, .assessment-method', 'cs_contact_section_2');
  }

  return () => {
    for (const [element, classes] of assigned) element.classList.remove(...classes);
  };
}
