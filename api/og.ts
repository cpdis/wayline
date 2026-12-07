import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';
import {
  decodePolyline6,
  fetchRoutePreview,
  formatDistanceKm,
  formatDurationCompact,
  ROOM_ID_RE,
  type RoutePreviewRecord,
} from './_previewStore.js';

const WIDTH = 1200;
const HEIGHT = 630;
const MAP_BOX_LEFT = 522;
const MAP_BOX_RIGHT = 1148;
const MAP_BOX_TOP = 48;
const MAP_BOX_BOTTOM = 582;

interface LoadedFont {
  name: string;
  data: ArrayBuffer;
  weight: 500 | 700 | 800;
  style: 'normal';
}

let cachedFontsPromise: Promise<LoadedFont[]> | null = null;

async function fetchInterFontWeight(weight: 500 | 700 | 800): Promise<LoadedFont | null> {
  // Mirror 1: Google Fonts TTF (satori supports TTF and WOFF, not WOFF2)
  try {
    const cssRes = await fetch(
      `https://fonts.googleapis.com/css2?family=Inter:wght@${weight}&display=swap`,
      {
        headers: { 'User-Agent': 'Mozilla/4.0 (compatible; MSIE 6.0; Windows NT 5.1)' },
        signal: AbortSignal.timeout(2_500),
      }
    );
    if (cssRes.ok) {
      const css = await cssRes.text();
      const match = css.match(/src:\s*url\(([^)]+)\)\s*format\('truetype'\)/i);
      const fontUrl = match?.[1]?.replace(/^['"]|['"]$/g, '');
      if (fontUrl) {
        const fontRes = await fetch(fontUrl, { signal: AbortSignal.timeout(2_500) });
        if (fontRes.ok) {
          return { name: 'Inter', data: await fontRes.arrayBuffer(), weight, style: 'normal' };
        }
      }
    }
  } catch {
    // Fall through to mirror 2
  }

  // Mirror 2: jsDelivr @fontsource/inter WOFF
  try {
    const res = await fetch(
      `https://cdn.jsdelivr.net/npm/@fontsource/inter@5.1.1/files/inter-latin-${weight}-normal.woff`,
      { signal: AbortSignal.timeout(2_500) }
    );
    if (res.ok) {
      return { name: 'Inter', data: await res.arrayBuffer(), weight, style: 'normal' };
    }
  } catch {
    // Ignore
  }
  return null;
}

function loadInterFonts(): Promise<LoadedFont[]> {
  if (!cachedFontsPromise) {
    cachedFontsPromise = Promise.all([
      fetchInterFontWeight(500),
      fetchInterFontWeight(700),
      fetchInterFontWeight(800),
    ])
      .then((list) => {
        const loaded = list.filter((f): f is LoadedFont => f !== null);
        if (loaded.length === 0) cachedFontsPromise = null;
        return loaded;
      })
      .catch(() => {
        cachedFontsPromise = null;
        return [];
      });
  }
  return cachedFontsPromise;
}

function lngLatToWorld(lng: number, lat: number): [number, number] {
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const wx = (lng + 180) / 360;
  const sinLat = Math.sin((clampedLat * Math.PI) / 180);
  const wy = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  return [wx, wy];
}

function worldToLngLat(wx: number, wy: number): [number, number] {
  const lng = wx * 360 - 180;
  const n = Math.PI - 2 * Math.PI * wy;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [lng, lat];
}

interface MapViewport {
  centerLng: number;
  centerLat: number;
  zoom: number;
  project: (pt: [number, number]) => [number, number];
}

function computeMapViewport(allPoints: [number, number][]): MapViewport {
  let minWx = Infinity;
  let maxWx = -Infinity;
  let minWy = Infinity;
  let maxWy = -Infinity;

  for (const [lng, lat] of allPoints) {
    const [wx, wy] = lngLatToWorld(lng, lat);
    if (wx < minWx) minWx = wx;
    if (wx > maxWx) maxWx = wx;
    if (wy < minWy) minWy = wy;
    if (wy > maxWy) maxWy = wy;
  }

  const boxW = MAP_BOX_RIGHT - MAP_BOX_LEFT;
  const boxH = MAP_BOX_BOTTOM - MAP_BOX_TOP;
  const targetCx = (MAP_BOX_LEFT + MAP_BOX_RIGHT) / 2;
  const targetCy = (MAP_BOX_TOP + MAP_BOX_BOTTOM) / 2;

  const spanX = Math.max(1e-6, maxWx - minWx);
  const spanY = Math.max(1e-6, maxWy - minWy);

  const zoomX = Math.log2((boxW * 0.86) / (512 * spanX));
  const zoomY = Math.log2((boxH * 0.86) / (512 * spanY));
  const zoom = Math.max(5.5, Math.min(16, Math.min(zoomX, zoomY)));
  const worldPx = 512 * Math.pow(2, zoom);

  const routeCx = (minWx + maxWx) / 2;
  const routeCy = (minWy + maxWy) / 2;

  // Shift Mapbox center left so the route lands centered inside the right-hand open map box
  const mapCx = routeCx - (targetCx - WIDTH / 2) / worldPx;
  const mapCy = routeCy - (targetCy - HEIGHT / 2) / worldPx;
  const [centerLng, centerLat] = worldToLngLat(mapCx, mapCy);

  return {
    centerLng,
    centerLat,
    zoom,
    project: ([lng, lat]: [number, number]): [number, number] => {
      const [wx, wy] = lngLatToWorld(lng, lat);
      return [
        Math.round((WIDTH / 2 + (wx - mapCx) * worldPx) * 10) / 10,
        Math.round((HEIGHT / 2 + (wy - mapCy) * worldPx) * 10) / 10,
      ];
    },
  };
}

async function fetchMapboxBackgroundDataUrl(viewport: MapViewport): Promise<string | null> {
  const token = (process.env.VITE_MAPBOX_TOKEN || process.env.MAPBOX_TOKEN || '').trim();
  if (!token) return null;

  const url =
    `https://api.mapbox.com/styles/v1/mapbox/outdoors-v12/static/` +
    `${viewport.centerLng.toFixed(6)},${viewport.centerLat.toFixed(6)},${viewport.zoom.toFixed(3)},0/` +
    `${WIDTH}x${HEIGHT}?access_token=${encodeURIComponent(token)}`;

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function buildPolylinePath(pts: [number, number][]): string {
  if (pts.length < 2) return '';
  return pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p[0]} ${p[1]}`).join(' ');
}

function buildElevationSvgPaths(
  eleProfile: number[],
  width: number,
  height: number
): { line: string; area: string } | null {
  if (eleProfile.length < 2) return null;
  let minEle = Infinity;
  let maxEle = -Infinity;
  for (const e of eleProfile) {
    if (e < minEle) minEle = e;
    if (e > maxEle) maxEle = e;
  }
  const range = Math.max(12, maxEle - minEle);
  const padTop = 8;
  const padBottom = 10;
  const usableH = height - padTop - padBottom;

  const coords: [number, number][] = eleProfile.map((e, i) => {
    const x = Math.round(((i / (eleProfile.length - 1)) * width) * 10) / 10;
    const norm = (e - minEle) / range;
    const y = Math.round((height - padBottom - norm * usableH) * 10) / 10;
    return [x, y];
  });

  const line = buildPolylinePath(coords);
  const last = coords[coords.length - 1];
  const first = coords[0];
  if (!last || !first) return null;
  const area = `${line} L${last[0]} ${height} L${first[0]} ${height} Z`;
  return { line, area };
}

function titleFontSize(title: string): number {
  if (title.length <= 22) return 44;
  if (title.length <= 38) return 36;
  if (title.length <= 58) return 30;
  return 26;
}

export async function renderRouteOgImage(preview: RoutePreviewRecord): Promise<Response> {
  const mainCoords = decodePolyline6(preview.encodedPath);
  if (mainCoords.length < 2) {
    return Response.redirect('https://wayline.run/og-image.jpg', 302);
  }

  const altDecoded = preview.altPaths
    .map((alt) => ({
      color: alt.color,
      coords: decodePolyline6(alt.encodedPath),
    }))
    .filter((a) => a.coords.length >= 2);

  const allCoords: [number, number][] = [...mainCoords];
  for (const alt of altDecoded) {
    for (const pt of alt.coords) allCoords.push(pt);
  }

  const viewport = computeMapViewport(allCoords);
  const [mapBgDataUrl, fonts] = await Promise.all([
    fetchMapboxBackgroundDataUrl(viewport),
    loadInterFonts(),
  ]);

  const mainProjected = mainCoords.map(viewport.project);
  const mainPathD = buildPolylinePath(mainProjected);
  const altPathsD = altDecoded.map((a) => ({
    color: a.color,
    d: buildPolylinePath(a.coords.map(viewport.project)),
  }));

  const startPt = mainProjected[0]!;
  const endPt = mainProjected[mainProjected.length - 1]!;
  const isLoop = Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]) < 24;

  const routeColor = preview.color || '#F95516';
  const sportLabel = preview.sport === 'bike' ? 'Cycling' : 'Running';
  const distText = formatDistanceKm(preview.distanceMeters);
  const ascentText = `+${Math.round(preview.ascentMeters)} m`;
  const durationText = formatDurationCompact(preview.durationSeconds);
  const elePaths = buildElevationSvgPaths(preview.eleProfile, 344, 62);
  const displayTitle =
    preview.title.length > 68 ? `${preview.title.slice(0, 65).trimEnd()}...` : preview.title;

  const svgChildren: unknown[] = [];

  // Subtle cartographic grid fallback if Mapbox static map is unavailable
  if (!mapBgDataUrl) {
    svgChildren.push({
      type: 'rect',
      props: { x: 0, y: 0, width: WIDTH, height: HEIGHT, fill: '#edf3ec' },
    });
    for (let x = 80; x < WIDTH; x += 80) {
      svgChildren.push({
        type: 'line',
        props: { x1: x, y1: 0, x2: x, y2: HEIGHT, stroke: '#d6e3d5', strokeWidth: 1 },
      });
    }
    for (let y = 80; y < HEIGHT; y += 80) {
      svgChildren.push({
        type: 'line',
        props: { x1: 0, y1: y, x2: WIDTH, y2: y, stroke: '#d6e3d5', strokeWidth: 1 },
      });
    }
  }

  // Secondary variant branches (dashed lines with white casing)
  for (const alt of altPathsD) {
    svgChildren.push({
      type: 'path',
      props: {
        d: alt.d,
        fill: 'none',
        stroke: 'rgba(255,255,255,0.92)',
        strokeWidth: 7.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    });
    svgChildren.push({
      type: 'path',
      props: {
        d: alt.d,
        fill: 'none',
        stroke: alt.color,
        strokeWidth: 4.5,
        strokeDasharray: '10 8',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    });
  }

  // Primary route shadow + crisp white casing + vibrant Wayline stroke
  svgChildren.push(
    {
      type: 'path',
      props: {
        d: mainPathD,
        fill: 'none',
        stroke: 'rgba(15, 23, 42, 0.2)',
        strokeWidth: 12,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    },
    {
      type: 'path',
      props: {
        d: mainPathD,
        fill: 'none',
        stroke: '#ffffff',
        strokeWidth: 9.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    },
    {
      type: 'path',
      props: {
        d: mainPathD,
        fill: 'none',
        stroke: routeColor,
        strokeWidth: 5.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    }
  );

  // Finish marker (when not a closed loop)
  if (!isLoop) {
    svgChildren.push(
      {
        type: 'circle',
        props: { cx: endPt[0], cy: endPt[1], r: 10.5, fill: '#ffffff' },
      },
      {
        type: 'circle',
        props: { cx: endPt[0], cy: endPt[1], r: 6.5, fill: '#0f172a' },
      }
    );
  }

  // Start marker (emerald green with crisp white halo)
  svgChildren.push(
    {
      type: 'circle',
      props: { cx: startPt[0], cy: startPt[1], r: 12, fill: '#ffffff' },
    },
    {
      type: 'circle',
      props: { cx: startPt[0], cy: startPt[1], r: 8, fill: '#10b981' },
    }
  );

  // Construct Satori vnode tree (plain React element objects — no JSX transform required)
  const tree = {
    type: 'div',
    props: {
      style: {
        width: '1200px',
        height: '630px',
        display: 'flex',
        position: 'relative',
        overflow: 'hidden',
        backgroundColor: '#eef3ed',
        fontFamily: fonts.length > 0 ? 'Inter, sans-serif' : 'sans-serif',
      },
      children: [
        // 1. Full-bleed Mapbox outdoors-v12 cartographic background
        mapBgDataUrl
          ? {
              type: 'img',
              props: {
                src: mapBgDataUrl,
                width: WIDTH,
                height: HEIGHT,
                style: {
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '1200px',
                  height: '630px',
                },
              },
            }
          : null,

        // 2. Soft atmospheric white fade on left 48% (placed under route SVG so routes stay vivid)
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              width: '620px',
              height: '630px',
              background:
                'linear-gradient(90deg, rgba(255,255,255,0.97) 0%, rgba(255,255,255,0.93) 56%, rgba(255,255,255,0.62) 76%, rgba(255,255,255,0) 100%)',
            },
          },
        },

        // 3. Pixel-aligned route + variants SVG overlay
        {
          type: 'svg',
          props: {
            width: WIDTH,
            height: HEIGHT,
            viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              width: '1200px',
              height: '630px',
            },
            children: svgChildren,
          },
        },

        // 4. Left editorial column (Brand + Title + Pills + Stats/Elevation card)
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              top: 0,
              left: 0,
              bottom: 0,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              width: '496px',
              padding: '40px 24px 38px 48px',
            },
            children: [
              // Brand header
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '14px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          width: '52px',
                          height: '52px',
                          borderRadius: '14px',
                          backgroundColor: '#131c2e',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          boxShadow: '0 8px 20px rgba(15, 23, 42, 0.18)',
                        },
                        children: {
                          type: 'svg',
                          props: {
                            width: 34,
                            height: 34,
                            viewBox: '0 0 34 34',
                            children: [
                              {
                                type: 'path',
                                props: {
                                  d: 'M7 26 C11 24, 13 17, 18 16 C22 15, 24 11, 27 8',
                                  fill: 'none',
                                  stroke: '#F95516',
                                  strokeWidth: 4,
                                  strokeLinecap: 'round',
                                },
                              },
                              {
                                type: 'circle',
                                props: { cx: 7, cy: 26, r: 4, fill: '#10b981' },
                              },
                              {
                                type: 'circle',
                                props: { cx: 27, cy: 8, r: 4, fill: '#F95516' },
                              },
                            ],
                          },
                        },
                      },
                    },
                    {
                      type: 'div',
                      props: {
                        style: { display: 'flex', flexDirection: 'column' },
                        children: [
                          {
                            type: 'div',
                            props: {
                              style: {
                                fontSize: '30px',
                                fontWeight: 800,
                                color: '#0f172a',
                                lineHeight: 1.05,
                                letterSpacing: '-0.03em',
                              },
                              children: 'Wayline',
                            },
                          },
                          {
                            type: 'div',
                            props: {
                              style: {
                                fontSize: '15px',
                                fontWeight: 700,
                                color: '#F95516',
                                marginTop: '2px',
                              },
                              children: 'wayline.run',
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },

              // Route title + metadata pills
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '16px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          fontSize: `${titleFontSize(displayTitle)}px`,
                          fontWeight: 800,
                          color: '#0f172a',
                          lineHeight: 1.1,
                          letterSpacing: '-0.03em',
                        },
                        children: displayTitle,
                      },
                    },
                    {
                      type: 'div',
                      props: {
                        style: {
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: '8px',
                        },
                        children: [
                          {
                            type: 'div',
                            props: {
                              style: {
                                display: 'flex',
                                alignItems: 'center',
                                gap: '7px',
                                backgroundColor: 'rgba(255,255,255,0.92)',
                                border: '1px solid rgba(15,23,42,0.09)',
                                borderRadius: '999px',
                                padding: '7px 14px',
                                fontSize: '15px',
                                fontWeight: 700,
                                color: '#1e293b',
                                boxShadow: '0 2px 8px rgba(15,23,42,0.06)',
                              },
                              children: [
                                {
                                  type: 'div',
                                  props: {
                                    style: {
                                      width: '9px',
                                      height: '9px',
                                      borderRadius: '999px',
                                      backgroundColor: routeColor,
                                    },
                                  },
                                },
                                sportLabel,
                              ],
                            },
                          },
                          preview.variantCount > 1
                            ? {
                                type: 'div',
                                props: {
                                  style: {
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '7px',
                                    backgroundColor: 'rgba(255,255,255,0.92)',
                                    border: '1px solid rgba(15,23,42,0.09)',
                                    borderRadius: '999px',
                                    padding: '7px 14px',
                                    fontSize: '15px',
                                    fontWeight: 700,
                                    color: '#1e293b',
                                    boxShadow: '0 2px 8px rgba(15,23,42,0.06)',
                                  },
                                  children: [
                                    {
                                      type: 'div',
                                      props: {
                                        style: {
                                          width: '9px',
                                          height: '9px',
                                          borderRadius: '999px',
                                          backgroundColor: '#0284c7',
                                        },
                                      },
                                    },
                                    `${preview.variantCount} Variants`,
                                  ],
                                },
                              }
                            : null,
                          {
                            type: 'div',
                            props: {
                              style: {
                                display: 'flex',
                                alignItems: 'center',
                                gap: '7px',
                                backgroundColor: 'rgba(255,255,255,0.92)',
                                border: '1px solid rgba(15,23,42,0.09)',
                                borderRadius: '999px',
                                padding: '7px 14px',
                                fontSize: '15px',
                                fontWeight: 700,
                                color: '#1e293b',
                                boxShadow: '0 2px 8px rgba(15,23,42,0.06)',
                              },
                              children: [
                                {
                                  type: 'div',
                                  props: {
                                    style: {
                                      width: '9px',
                                      height: '9px',
                                      borderRadius: '999px',
                                      backgroundColor: '#10b981',
                                    },
                                  },
                                },
                                'Live Collab',
                              ],
                            },
                          },
                        ].filter(Boolean),
                      },
                    },
                  ],
                },
              },

              // Floating stats + elevation profile card
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    backgroundColor: 'rgba(255,255,255,0.96)',
                    borderRadius: '20px',
                    border: '1px solid rgba(15,23,42,0.08)',
                    padding: '18px 22px 16px 22px',
                    boxShadow: '0 14px 32px rgba(15,23,42,0.10)',
                    width: '388px',
                  },
                  children: [
                    {
                      type: 'div',
                      props: {
                        style: {
                          display: 'flex',
                          alignItems: 'baseline',
                          justifyContent: 'space-between',
                          marginBottom: elePaths ? '10px' : '0px',
                        },
                        children: [
                          {
                            type: 'div',
                            props: {
                              style: { display: 'flex', alignItems: 'baseline', gap: '16px' },
                              children: [
                                {
                                  type: 'div',
                                  props: {
                                    style: {
                                      fontSize: '26px',
                                      fontWeight: 800,
                                      color: '#0f172a',
                                      letterSpacing: '-0.02em',
                                    },
                                    children: distText,
                                  },
                                },
                                {
                                  type: 'div',
                                  props: {
                                    style: {
                                      fontSize: '20px',
                                      fontWeight: 700,
                                      color: '#475569',
                                    },
                                    children: ascentText,
                                  },
                                },
                              ],
                            },
                          },
                          {
                            type: 'div',
                            props: {
                              style: {
                                fontSize: '16px',
                                fontWeight: 700,
                                color: '#64748b',
                              },
                              children: `~${durationText}`,
                            },
                          },
                        ],
                      },
                    },
                    elePaths
                      ? {
                          type: 'svg',
                          props: {
                            width: 344,
                            height: 62,
                            viewBox: '0 0 344 62',
                            children: [
                              {
                                type: 'defs',
                                props: {
                                  children: {
                                    type: 'linearGradient',
                                    props: {
                                      id: 'eleGrad',
                                      x1: '0',
                                      y1: '0',
                                      x2: '0',
                                      y2: '1',
                                      children: [
                                        {
                                          type: 'stop',
                                          props: {
                                            offset: '0%',
                                            stopColor: routeColor,
                                            stopOpacity: 0.28,
                                          },
                                        },
                                        {
                                          type: 'stop',
                                          props: {
                                            offset: '100%',
                                            stopColor: routeColor,
                                            stopOpacity: 0.02,
                                          },
                                        },
                                      ],
                                    },
                                  },
                                },
                              },
                              {
                                type: 'path',
                                props: { d: elePaths.area, fill: 'url(#eleGrad)' },
                              },
                              {
                                type: 'path',
                                props: {
                                  d: elePaths.line,
                                  fill: 'none',
                                  stroke: routeColor,
                                  strokeWidth: 3,
                                  strokeLinecap: 'round',
                                  strokeLinejoin: 'round',
                                },
                              },
                            ],
                          },
                        }
                      : null,
                  ].filter(Boolean),
                },
              },
            ],
          },
        },
      ].filter(Boolean),
    },
  };

  if (fonts.length === 0) {
    return Response.redirect('https://wayline.run/og-image.jpg', 302);
  }

  const svg = await satori(tree as Parameters<typeof satori>[0], {
    width: WIDTH,
    height: HEIGHT,
    fonts,
  });

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: WIDTH },
  });
  const pngBuffer = resvg.render().asPng();

  return new Response(new Uint8Array(pngBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600',
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const roomId = (url.searchParams.get('room') || '').trim();
  if (!ROOM_ID_RE.test(roomId)) {
    return Response.redirect('https://wayline.run/og-image.jpg', 302);
  }

  const preview = await fetchRoutePreview(roomId);
  if (!preview || !preview.encodedPath) {
    return Response.redirect('https://wayline.run/og-image.jpg', 302);
  }

  return renderRouteOgImage(preview);
}
