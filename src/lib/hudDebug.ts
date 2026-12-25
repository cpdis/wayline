/**
 * `?debug=hud` shows a small read-out of the top bar's layout, so a layout bug in a browser we
 * cannot run here (in-app or third-party iOS browsers) can be read off a screenshot.
 */
export function startHudDebug(): void {
  if (typeof window === 'undefined') return;
  if (new URLSearchParams(window.location.search).get('debug') !== 'hud') return;
  const box = document.createElement('pre');
  box.style.cssText =
    'position:fixed;left:6px;right:6px;top:45%;z-index:99999;margin:0;padding:6px;font:10px/1.3 ui-monospace,monospace;background:rgba(0,0,0,.82);color:#fff;border-radius:6px;white-space:pre-wrap;pointer-events:none';
  document.body.appendChild(box);
  const rect = (el: Element | null) => {
    if (!el) return 'none';
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return `x${Math.round(r.x)} w${Math.round(r.width)} h${Math.round(r.height)} ${cs.display} ${cs.visibility} op${cs.opacity}`;
  };
  const tick = () => {
    const right = document.querySelector('.hud-right');
    const lines = [
      `vw ${window.innerWidth} vv ${Math.round(window.visualViewport?.width ?? 0)} dpr ${window.devicePixelRatio} font ${getComputedStyle(document.documentElement).fontSize}`,
      `ua ${navigator.userAgent}`,
      `grid ${document.querySelector('.top-hud') ? getComputedStyle(document.querySelector('.top-hud')!).gridTemplateColumns : '-'}`,
      `left ${rect(document.querySelector('.hud-left'))}`,
      `right ${rect(right)}`,
      ...(right ? [...right.children].map((c) => `  ${(c.className || c.tagName).toString().slice(0, 24)}: ${rect(c)}`) : []),
      `share ${rect(document.querySelector('#collab-link-btn'))}`,
      `imgs ${[...document.querySelectorAll('.hud-right .avatar-img')].map((i) => rect(i)).join(' | ') || 'none'}`,
    ];
    box.textContent = lines.join('\n');
  };
  tick();
  window.setInterval(tick, 1000);
}
