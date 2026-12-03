const footerGroups = [
  {
    title: 'Engineering services',
    links: [
      ['Network Engineering', '/services/managed-network-services'],
      ['Network Security', '/services/network-security-services'],
      ['Cloud Security & DevSecOps', '/services/cloud-network-services'],
      ['All services', '/services'],
      ['Network and security solutions', '/solutions'],
    ],
  },
  {
    title: 'Specialist support',
    links: [
      ['Emergency Network Troubleshooting', '/services/network-troubleshooting'],
      ['NOC as a Service', '/services/noc-as-a-service'],
      ['Managed Wi-Fi and LAN', '/services/managed-wifi-lan'],
      ['Firewall Management', '/services/firewall-management'],
      ['Penetration Testing and Retesting', '/services/penetration-testing'],
    ],
  },
  {
    title: 'Explore QCS',
    links: [
      ['Selected Work', '/portfolio'],
      ['Our Approach', '/about'],
      ['Engineering Library', '/resources'],
      ['Guided assessments', '/diagnose'],
      ['Network Tools', '/network-tools'],
      ['Security Advisory Desk', '/security-advisories'],
      ['Training institute', '/institute'],
      ['Client sign in', '/portal/access'],
    ],
  },
];

const outageInquiryPath = '/contact/network-troubleshooting';
const directoryPaths = new Set(footerGroups.flatMap(({ links }) => links.map(([, href]) => href)));
const canonicalOrigin = 'https://www.qcsstudio.com';

function link(label, href, className) {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.textContent = label;
  if (className) anchor.className = className;
  return anchor;
}

function createDirectory() {
  const directory = document.createElement('nav');
  directory.className = 'qcs-iron-footer-directory';
  directory.setAttribute('aria-label', 'Footer directory');

  for (const { title, links } of footerGroups) {
    const group = document.createElement('section');
    group.className = 'qcs-iron-footer-group';

    const heading = document.createElement('h2');
    heading.className = 'cs_primary_font qcs-iron-footer-group-title';
    heading.textContent = title;

    const list = document.createElement('ul');
    list.className = 'qcs-iron-footer-group-links';
    for (const [label, href] of links) {
      const item = document.createElement('li');
      item.append(link(label, href));
      list.append(item);
    }

    group.append(heading, list);
    directory.append(group);
  }

  return directory;
}

function createUrgentLink() {
  const container = document.createElement('div');
  container.className = 'qcs-iron-footer-urgent';

  const description = document.createElement('p');
  description.className = 'qcs-iron-footer-urgent-copy';
  description.textContent = 'Dealing with a network outage?';

  container.append(
    description,
    link('Request outage help', outageInquiryPath, 'cs_primary_font qcs-iron-footer-urgent-link'),
  );
  return container;
}

function matchesDirectory(anchor) {
  return (anchor.origin === location.origin || anchor.origin === canonicalOrigin)
    && directoryPaths.has(anchor.pathname);
}

function hideRepeatedLinks(group) {
  const anchors = Array.from(group.querySelectorAll('a'));
  if (anchors.length && anchors.every(matchesDirectory)) {
    group.classList.add('qcs-iron-footer-redundant');
    group.hidden = true;
    return;
  }
  for (const anchor of anchors.filter(matchesDirectory)) {
    const row = anchor.closest('li') ?? anchor;
    row.classList.add('qcs-iron-footer-redundant');
    row.hidden = true;
  }
}

function mountVixanFooter(footer) {
  const originalNav = footer.querySelector('nav[aria-label="Footer navigation"]');
  const originalShortcuts = footer.querySelector('.qcs-home-footer-links');
  const legal = footer.querySelector('.qcs-home-footer-legal');
  if (!originalNav || !originalShortcuts || !legal) return false;

  originalNav.after(createDirectory());
  if (footer.querySelector('.qcs-home-footer-cta')?.pathname !== outageInquiryPath) {
    originalShortcuts.after(createUrgentLink());
  }
  legal.append(link('Sitemap', '/sitemap.xml', 'qcs-iron-footer-sitemap'));
  hideRepeatedLinks(originalNav);
  hideRepeatedLinks(originalShortcuts);
  return true;
}

function mountSpecialistFooter(footer) {
  const grid = footer.querySelector('.footer-grid');
  const legal = footer.querySelector('.footer-end');
  const [, explore, connect] = grid?.children ?? [];
  if (!legal || !explore || !connect) return false;

  const contactLinks = Array.from(connect.querySelectorAll('a'));
  hideRepeatedLinks(explore);
  if (!contactLinks.some((anchor) => anchor.pathname === outageInquiryPath)) {
    connect.append(createUrgentLink());
  }
  hideRepeatedLinks(connect);

  const directory = createDirectory();
  directory.classList.add('container');
  grid.after(directory);
  legal.append(link('Sitemap', '/sitemap.xml', 'qcs-iron-footer-sitemap'));
  return true;
}

export function mountFooter() {
  const footer = document.querySelector('footer.qcs-home-footer, footer.site-footer');
  if (!footer || footer.classList.contains('qcs-iron-footer-active')) return;

  const mounted = footer.classList.contains('qcs-home-footer')
    ? mountVixanFooter(footer)
    : mountSpecialistFooter(footer);
  if (mounted) footer.classList.add('qcs-iron-footer-active');
}
