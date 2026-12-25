import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startHudDebug } from './lib/hudDebug';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import './index.css';
import App from './App';
import { attemptChunkReload } from './lib/lazyWithReload';

window.addEventListener('vite:preloadError', (event) => {
  if (attemptChunkReload()) {
    event.preventDefault();
  }
});

maplibregl.setWorkerUrl(maplibreWorkerUrl);

// Safety net for page zoom on phones: if the page is ever left zoomed in after a text field loses
// focus (older iOS, or a pinch on the top bar), rewrite the viewport tag so the browser snaps back
// to 1x. The map takes pinch gestures, so people could not zoom the page back out themselves.
document.addEventListener('focusout', (event) => {
  const target = event.target as HTMLElement | null;
  if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
  window.setTimeout(() => {
    const vv = window.visualViewport;
    if (!vv || vv.scale <= 1.01) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const content = meta.content;
    meta.content = `${content}, minimum-scale=1`;
    window.requestAnimationFrame(() => {
      meta.content = content;
    });
  }, 300);
});

startHudDebug();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
