const motionPreference = '(prefers-reduced-motion: no-preference) and screen';
let vendor;

function loadVendor() {
  if (vendor) return vendor;
  vendor = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL('./vixan-vendor.js', import.meta.url).href;
    script.onload = resolve;
    script.onerror = () => {
      vendor = undefined;
      script.remove();
      reject(new Error('Vixan animation library failed to load'));
    };
    document.head.append(script);
  });
  return vendor;
}

function trigger(element, start = 'top 90%') {
  return { trigger: element, start, end: 'bottom 60%', toggleActions: 'play none none none' };
}

// Timings and transforms are from the supplied Vixan animationTitle.js.
function animateTitles(main, gsap, SplitText, splits) {
  const markup = '.anim_heading_title, .anim_text, .anim_word_writting, .anim_text_writting, .anim_text_upanddowns';
  for (const title of main.querySelectorAll(markup)) {
    if (!title.textContent.trim()) continue;
    const paragraph = title.classList.contains('anim_text');
    const lines = paragraph || title.classList.contains('anim_heading_title');
    const bounce = title.classList.contains('anim_text_upanddowns');
    const letters = bounce || title.classList.contains('anim_text_writting');
    const timeline = gsap.timeline({ scrollTrigger: trigger(title) });
    let parts = title;
    if (!title.childElementCount) {
      const split = new SplitText(title, { type: lines ? 'lines' : letters ? 'chars,words' : 'words' });
      splits.add(split);
      parts = lines ? split.lines : letters ? split.chars : split.words;
      timeline.eventCallback('onComplete', () => {
        split.revert();
        splits.delete(split);
      });
    }
    if (lines) {
      gsap.set(title, { perspective: 400 });
      timeline.from(parts, {
        duration: 1, delay: paragraph ? 0.5 : 0.3, opacity: 0, rotationX: -80, force3D: true,
        transformOrigin: 'top center -50', stagger: 0.1,
      });
    } else if (bounce) {
      timeline.from(parts, {
        duration: 2, delay: 0.5, opacity: 0, scale: 1.2, y: 50, rotationX: 100,
        transformOrigin: '0% 30% -30', ease: 'elastic', stagger: 0.05,
      });
    } else {
      timeline.from(parts, letters
        ? { duration: 0.5, x: 100, autoAlpha: 0, stagger: 0.1 }
        : { duration: 0.7, x: 100, delay: 0.5, autoAlpha: 0, stagger: 0.2 }, 0);
    }
  }
}

const entrances = [
  ['.anim_div_ShowZoom', { scale: 0 }, { scale: 1, delay: 0.5, duration: 1, ease: 'power3.out' }],
  ['.anim_div_ShowLeftSide', { x: -100 }, { x: 0 }],
  ['.anim_div_ShowRightSide', { x: 100 }, { x: 0 }],
  ['.anim_div_ShowDowns', { y: 100 }, { y: 0 }],
  ['.anim_div_ShowUps', { y: -100 }, { y: 0 }],
  ['.anim_blog', { x: -100, y: -100 }, { x: 0, y: 0 }, 'top center+=200'],
];

function animateSections(main, gsap) {
  for (const [selector, from, to, start] of entrances) {
    for (const element of main.querySelectorAll(selector)) {
      if (element.querySelector('input, textarea, select, [contenteditable]')) continue;
      gsap.fromTo(element, { ...from, opacity: 0 }, {
        opacity: 1, duration: 2, ease: 'power2.out', ...to, scrollTrigger: trigger(element, start),
      });
    }
  }
  for (const wrapper of main.querySelectorAll('.reveal')) {
    const picture = wrapper.querySelector('img') ?? (wrapper.matches('img') ? wrapper : null);
    if (!picture) continue;
    const reveal = gsap.timeline({ scrollTrigger: trigger(wrapper) });
    reveal.fromTo(wrapper, { clipPath: 'inset(0 100% 0 0)' },
      { clipPath: 'inset(0 0% 0 0)', duration: 1.2, ease: 'power2.out' });
    reveal.from(picture, { scale: 1.15, duration: 1.2, ease: 'power2.out' }, 0);
  }
}

function mountCursor(gsap) {
  if (!matchMedia('(hover: hover) and (pointer: fine) and (min-width: 1201px)').matches
    || document.querySelector('.cs_cursor_1')) return () => {};
  const cursors = [1, 2].map(index => {
    const cursor = document.createElement('div');
    cursor.className = 'cs_cursor_' + index;
    cursor.setAttribute('aria-hidden', 'true');
    cursor.hidden = true;
    document.body.append(cursor);
    return cursor;
  });
  const move = event => {
    for (const cursor of cursors) cursor.hidden = false;
    gsap.timeline({ defaults: { x: event.clientX, y: event.clientY, xPercent: -50, yPercent: -50, overwrite: 'auto' } })
      .to(cursors[0], { ease: 'power2.out' }).to(cursors[1], { ease: 'power2.out' }, '-=0.4');
  };
  document.addEventListener('pointermove', move, { passive: true });
  return () => {
    document.removeEventListener('pointermove', move);
    gsap.killTweensOf(cursors);
    for (const cursor of cursors) cursor.remove();
  };
}

export function mountVixanMotion(main) {
  let cancelled = false;
  let cleanup;
  const preference = matchMedia(motionPreference);
  if (!preference.matches) return () => {};
  void loadVendor().then(() => {
    if (cancelled || !preference.matches || !main.isConnected) return;
    const { gsap, ScrollTrigger, SplitText } = window;
    if (!gsap || !ScrollTrigger || !SplitText) return;
    gsap.registerPlugin(ScrollTrigger, SplitText);
    const splits = new Set();
    const context = gsap.context(() => {}, main);
    const cleanCursor = mountCursor(gsap);
    cleanup = () => {
      cleanCursor();
      context.revert();
      for (const split of splits) split.revert();
      delete main.dataset.qcsVixanGsap;
    };
    try {
      context.add(() => {
        animateTitles(main, gsap, SplitText, splits);
        animateSections(main, gsap);
      });
      main.dataset.qcsVixanGsap = '';
      ScrollTrigger.refresh();
    } catch {
      cleanup();
    }
  }).catch(() => {});
  const stop = () => {
    cancelled = true;
    cleanup?.();
    cleanup = undefined;
    preference.removeEventListener('change', stop);
  };
  preference.addEventListener('change', stop);
  return stop;
}
