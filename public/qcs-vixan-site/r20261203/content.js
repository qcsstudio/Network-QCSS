export function mountVixanContent() {
  const main = document.querySelector('main');
  if (!main || !document.documentElement.hasAttribute('data-qcs-vixan-content')
    || typeof IntersectionObserver === 'undefined' || typeof main.animate !== 'function') return;

  const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (preference.matches) return;
  const headings = main.querySelectorAll('.section-heading h2, .brochure-services > h2, .brochure-evidence > section > h2');
  const animations = new Set();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      if (preference.matches || target.contains(document.activeElement)) continue;
      const animation = target.animate([
        { opacity: .38, transform: 'perspective(400px) rotateX(-48deg)', transformOrigin: 'top center' },
        { opacity: 1, transform: 'perspective(400px) rotateX(0deg)', transformOrigin: 'top center' },
      ], { duration: 850, easing: 'cubic-bezier(.2,.7,.2,1)' });
      animations.add(animation);
      const settled = () => animations.delete(animation);
      void animation.finished.then(settled, settled);
    }
  }, { rootMargin: '0px 0px -10% 0px' });
  for (const heading of headings) observer.observe(heading);
  return () => {
    observer.disconnect();
    for (const animation of animations) animation.cancel();
  };
}
