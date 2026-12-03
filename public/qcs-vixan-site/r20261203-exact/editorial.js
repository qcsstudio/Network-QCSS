const caseStudies = [
  'fortigate-advpn-bgp-loopback-sdwan-health-check-failover',
  'fortimanager-install-ok-verify-fail-udp-not-quic',
  'fortigate-reboots-every-two-hours-automation-stitch',
  'fortigate-ping-dns-work-websites-fail-overlapping-subnet',
  'fortigate-high-cpu-fortiswitch-fortiap-offline-layer2-loop',
  'fortigate-ztna-connected-ems-application-access-troubleshooting',
];

function caseNavigation(index) {
  const nav = document.createElement('nav');
  nav.className = 'cs_section_next_prv anim_div_ShowZoom';
  nav.setAttribute('aria-label', 'Case study navigation');

  const links = [
    ['Previous', 'cs_prv_btn', '/resources/' + caseStudies[(index + caseStudies.length - 1) % caseStudies.length]],
    ['All case studies', '', '/portfolio'],
    ['Next case study', 'cs_next', '/resources/' + caseStudies[(index + 1) % caseStudies.length]],
  ];
  for (const [text, className, href] of links) {
    const item = document.createElement('div');
    item.className = className;
    const link = document.createElement('a');
    link.href = href;
    link.textContent = text;
    item.append(link);
    nav.append(item);
  }
  const wrapper = document.createElement('div');
  wrapper.className = 'cs_portfolio_details qcs-editorial-navigation';
  wrapper.append(nav);
  return wrapper;
}

export function mountVixanEditorial(main, path) {
  if (!main) return;

  const changes = [];
  function decorate(element, role, ...classes) {
    if (!element) return;
    const added = classes.filter(className => !element.classList.contains(className));
    const previous = element.getAttribute('data-qcs-editorial');
    if (role) element.setAttribute('data-qcs-editorial', role);
    element.classList.add(...added);
    changes.push(() => {
      if (role) {
        if (previous === null) element.removeAttribute('data-qcs-editorial');
        else element.setAttribute('data-qcs-editorial', previous);
      }
      element.classList.remove(...added);
    });
  }

  const restoreLayout = () => {
    for (const restore of changes.reverse()) restore();
  };

  if (path === '/security-advisories') {
    const hero = main.querySelector(':scope > .advisory-desk-hero');
    const title = hero?.querySelector('h1');
    if (!title) return;
    decorate(main, 'archive');
    decorate(hero, 'archive-hero', 'cs_section_heading', 'cs_style_1', 'cs_type_1');
    decorate(title.parentElement, null, 'cs_section_heading_text');
    decorate(title, null, 'cs_section_title', 'anim_heading_title');
    decorate(hero.querySelector('aside'), null, 'cs_section_heading_right');
    for (const heading of main.querySelectorAll(':scope > .section > .section-heading')) {
      decorate(heading, null, 'cs_section_heading', 'cs_style_1');
      decorate(heading.querySelector('h2'), null, 'anim_heading_title');
    }
    for (const card of main.querySelectorAll('.advisory-command-card')) {
      decorate(card, null, 'cs_blog', 'cs_style_1', 'anim_div_ShowDowns');
      decorate(card.querySelector('.advisory-command-body'), null, 'cs_blog_info');
      decorate(card.querySelector('h2'), null, 'cs_blog_title');
      decorate(card.querySelector('.advisory-command-kicker ~ p:not(.eyebrow)'), null, 'cs_blog_subtitle');
    }
    return restoreLayout;
  }

  const route = /^\/(?:resources|security-advisories|blog)\/([a-z0-9][a-z0-9-]*)\/?$/.exec(path);
  if (!route) return;
  const article = main.querySelector(':scope > article');
  const hero = article?.querySelector(':scope > .blog-hero, :scope > .advisory-article-hero, :scope > header');
  const title = hero?.querySelector('h1');
  if (!article || !hero || !title) return;

  const caseIndex = caseStudies.indexOf(route[1]);
  const portfolio = caseIndex >= 0;
  const custom = hero.tagName === 'HEADER';
  const copy = custom ? hero : title.parentElement;
  const media = hero.querySelector(':scope > .blog-hero-media, :scope > .advisory-article-media');
  const action = portfolio ? hero.querySelector(':scope > p > a.text-link')?.parentElement : null;

  decorate(article, portfolio ? 'portfolio' : 'blog');
  decorate(hero, 'hero');
  decorate(copy, custom ? 'hero' : 'intro', 'cs_section_heading', 'cs_style_1');
  decorate(title, 'title', 'cs_section_title', portfolio ? 'anim_text_writting' : 'anim_word_writting');
  decorate(media, 'banner', 'reveal');
  decorate(action, 'action', 'cs_section_heading_right', 'cs_btn_anim');
  decorate(action?.firstElementChild, null, 'cs_btn', 'cs_style_2', 'anim_div_ShowZoom');

  const metadata = copy.querySelector(':scope > .blog-meta');
  decorate(metadata, 'metadata', 'cs_portfolio_details', portfolio ? 'anim_blog' : 'anim_div_ShowZoom');
  for (const item of metadata?.children ?? []) decorate(item, null, 'cs_title_text');
  const byline = copy.querySelector(':scope > .article-review-line');
  decorate(byline, 'byline', 'cs_text_style_1', 'cs_headed_text');
  if (custom) {
    for (const item of Array.from(copy.querySelectorAll(':scope > h1 ~ p')).slice(1)) {
      decorate(item, 'byline', 'cs_text_style_1', 'cs_headed_text', 'anim_div_ShowZoom');
    }
  }

  const customOutline = custom ? article.querySelector(':scope > div > nav[aria-label]') : null;
  const layout = customOutline?.parentElement ?? article.querySelector(':scope > .blog-layout, :scope > .advisory-article-layout');
  const body = layout?.querySelector(':scope > div');
  const outline = customOutline ?? layout?.querySelector(':scope > aside');
  decorate(layout, 'layout', 'cs_portfolio_details');
  decorate(body, 'body');
  decorate(outline, 'outline');

  for (const section of body?.querySelectorAll(':scope > section') ?? []) {
    decorate(section, 'chapter', 'cs_img_show_text', 'cs_text_style_1');
    decorate(section.querySelector(':scope > h2'), null, 'cs_heading_text', 'anim_heading_title');
    for (const prose of section.querySelectorAll(':scope > p, :scope > .article-prose > p')) {
      decorate(prose, null, 'cs_text_style_body');
    }
    for (const list of section.querySelectorAll(':scope > ul')) decorate(list, 'list', 'cs_ul_ml');
  }
  for (const figure of body?.querySelectorAll('figure') ?? []) {
    if (figure.querySelector('img')) decorate(figure, 'figure', 'reveal');
  }
  for (const quote of body?.querySelectorAll('blockquote') ?? []) {
    decorate(quote, 'quote', 'cs_andrew_jackson', 'anim_div_ShowDowns');
  }

  const related = article.querySelector(':scope > .article-related-reading');
  decorate(related, 'related', 'cs_blog');
  decorate(related?.querySelector('.section-heading'), null, 'cs_section_heading', 'cs_style_1');
  decorate(related?.querySelector('.section-heading > h2'), null, 'cs_section_title', 'anim_heading_title');
  for (const card of related?.querySelectorAll('.article-related-grid > article') ?? []) {
    decorate(card, 'related-card', 'anim_div_ShowDowns');
    decorate(card.querySelector('.article-related-media'), null, 'reveal');
  }

  if (portfolio) {
    const navigation = caseNavigation(caseIndex);
    article.append(navigation);
    changes.push(() => navigation.remove());
  }

  return restoreLayout;
}
