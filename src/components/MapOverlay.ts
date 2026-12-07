import type * as maplibregl from 'maplibre-gl';

export type OverlayLineGroup = 'drag' | 'remoteDrag' | 'tethers';

export interface OverlayLine {
  coords: [number, number][];
  color: string;
  width?: number;
  dashArray?: string;
  opacity?: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function sameLines(a: OverlayLine[], b: OverlayLine[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const la = a[i];
    const lb = b[i];
    if (!la || !lb) return false;
    if (
      la.color !== lb.color ||
      la.width !== lb.width ||
      la.dashArray !== lb.dashArray ||
      la.opacity !== lb.opacity ||
      la.coords.length !== lb.coords.length
    ) {
      return false;
    }
    for (let j = 0; j < la.coords.length; j++) {
      const ca = la.coords[j];
      const cb = lb.coords[j];
      if (!ca || !cb || ca[0] !== cb[0] || ca[1] !== cb[1]) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Lightweight imperative SVG overlay mounted directly inside `map.getCanvasContainer()`
 * right after the WebGL canvas (above the map, below DOM waypoint/comment markers).
 *
 * Draws high-frequency transient overlays (drag rubber bands, remote peer drag previews,
 * Chaos Mode tethers, and the elevation scrubber hover dot) via `map.project()` with zero
 * GeoJSON worker round trips and zero React renders.
 */
export class MapOverlay {
  private readonly map: maplibregl.Map;
  private readonly svg: SVGSVGElement;
  private readonly groups: Record<OverlayLineGroup, SVGGElement>;
  private readonly dotGroup: SVGGElement;
  private readonly dotOuter: SVGCircleElement;
  private readonly dotInner: SVGCircleElement;

  private lineData: Record<OverlayLineGroup, OverlayLine[]> = {
    drag: [],
    remoteDrag: [],
    tethers: [],
  };
  private dotCoord: [number, number] | null = null;
  private dotColor = '#EA580C';
  private isDark = false;
  private rafId = 0;
  private disposed = false;

  private readonly onMapMove = () => {
    if (this.hasActiveContent()) {
      this.scheduleRender();
    }
  };

  constructor(map: maplibregl.Map) {
    this.map = map;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    svg.style.inset = '0';
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.pointerEvents = 'none';
    svg.style.overflow = 'visible';
    svg.style.zIndex = '1';

    const tethersG = document.createElementNS(SVG_NS, 'g');
    const remoteDragG = document.createElementNS(SVG_NS, 'g');
    const dragG = document.createElementNS(SVG_NS, 'g');
    const dotG = document.createElementNS(SVG_NS, 'g');
    dotG.style.display = 'none';

    const dotOuter = document.createElementNS(SVG_NS, 'circle');
    dotOuter.setAttribute('r', '8.5');
    dotOuter.setAttribute('stroke-width', '2.5');
    dotOuter.setAttribute('fill', '#ffffff');
    dotOuter.setAttribute('stroke', '#0f172a');

    const dotInner = document.createElementNS(SVG_NS, 'circle');
    dotInner.setAttribute('r', '4.2');
    dotInner.setAttribute('fill', this.dotColor);

    dotG.appendChild(dotOuter);
    dotG.appendChild(dotInner);

    svg.appendChild(tethersG);
    svg.appendChild(remoteDragG);
    svg.appendChild(dragG);
    svg.appendChild(dotG);

    const container = map.getCanvasContainer();
    const canvas = map.getCanvas();
    if (canvas && canvas.parentNode === container) {
      canvas.insertAdjacentElement('afterend', svg);
    } else {
      container.appendChild(svg);
    }

    this.svg = svg;
    this.groups = {
      tethers: tethersG,
      remoteDrag: remoteDragG,
      drag: dragG,
    };
    this.dotGroup = dotG;
    this.dotOuter = dotOuter;
    this.dotInner = dotInner;

    map.on('move', this.onMapMove);
    map.on('resize', this.onMapMove);
  }

  setDarkMode(isDark: boolean): void {
    if (this.isDark === isDark) return;
    this.isDark = isDark;
    this.dotOuter.setAttribute('fill', isDark ? '#0f172a' : '#ffffff');
    this.dotOuter.setAttribute('stroke', isDark ? '#f8fafc' : '#0f172a');
  }

  setLines(group: OverlayLineGroup, lines: OverlayLine[]): void {
    if (this.disposed) return;
    if (sameLines(this.lineData[group], lines)) return;
    this.lineData[group] = lines;
    this.scheduleRender();
  }

  setDot(lngLat: [number, number] | null, color?: string): void {
    if (this.disposed) return;
    const nextColor = color ?? this.dotColor;
    const sameCoord =
      this.dotCoord === lngLat ||
      (this.dotCoord !== null &&
        lngLat !== null &&
        this.dotCoord[0] === lngLat[0] &&
        this.dotCoord[1] === lngLat[1]);
    if (sameCoord && nextColor === this.dotColor) return;

    this.dotCoord = lngLat;
    this.dotColor = nextColor;
    this.scheduleRender();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.map.off('move', this.onMapMove);
    this.map.off('resize', this.onMapMove);
    this.svg.remove();
  }

  private hasActiveContent(): boolean {
    return (
      this.dotCoord !== null ||
      this.lineData.drag.length > 0 ||
      this.lineData.remoteDrag.length > 0 ||
      this.lineData.tethers.length > 0
    );
  }

  private scheduleRender(): void {
    if (this.rafId || this.disposed) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = 0;
      if (!this.disposed) this.renderNow();
    });
  }

  private renderLineGroup(group: OverlayLineGroup): void {
    const g = this.groups[group];
    const lines = this.lineData[group];
    const defaultDash = group === 'tethers' ? '6 5' : group === 'remoteDrag' ? '6 5' : '5 5';
    const defaultWidth = group === 'remoteDrag' ? 3 : 2.6;
    const defaultOpacity = group === 'remoteDrag' ? 0.85 : group === 'tethers' ? 0.78 : 0.75;

    // Reuse existing <polyline> nodes to avoid DOM allocation churn on 60/120fps drag frames
    while (g.childNodes.length > lines.length) {
      g.lastChild?.remove();
    }

    for (let i = 0; i < lines.length; i++) {
      let poly = g.childNodes[i] as SVGPolylineElement | undefined;
      if (!poly) {
        poly = document.createElementNS(SVG_NS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke-linecap', 'round');
        poly.setAttribute('stroke-linejoin', 'round');
        g.appendChild(poly);
      }

      const line = lines[i];
      if (!line) continue;
      let pointsStr = '';
      for (let j = 0; j < line.coords.length; j++) {
        const coord = line.coords[j];
        if (!coord) continue;
        const pt = this.map.project(coord);
        if (j > 0) pointsStr += ' ';
        pointsStr += `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
      }

      poly.setAttribute('points', pointsStr);
      poly.setAttribute('stroke', line.color);
      poly.setAttribute('stroke-width', String(line.width ?? defaultWidth));
      poly.setAttribute('stroke-dasharray', line.dashArray ?? defaultDash);
      poly.setAttribute('stroke-opacity', String(line.opacity ?? defaultOpacity));
    }
  }

  private renderNow(): void {
    this.renderLineGroup('tethers');
    this.renderLineGroup('remoteDrag');
    this.renderLineGroup('drag');

    if (!this.dotCoord) {
      this.dotGroup.style.display = 'none';
      return;
    }

    const pt = this.map.project(this.dotCoord);
    this.dotGroup.style.display = '';
    this.dotOuter.setAttribute('cx', pt.x.toFixed(1));
    this.dotOuter.setAttribute('cy', pt.y.toFixed(1));
    this.dotInner.setAttribute('cx', pt.x.toFixed(1));
    this.dotInner.setAttribute('cy', pt.y.toFixed(1));
    this.dotInner.setAttribute('fill', this.dotColor);
  }
}
