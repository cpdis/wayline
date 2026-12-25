import { memo, useMemo } from 'react';
import { Bike, Footprints } from 'lucide-react';
import type { Sport } from '../types/route';
import { shapeToSvgPath } from '../lib/routeShape';

const SIZE = 44;

/** The route's shape on a small map-coloured tile; the sport icon when there is no line yet. */
export const RouteThumb = memo(function RouteThumb({ shape, sport }: { shape?: string | null; sport: Sport }) {
  const d = useMemo(() => shapeToSvgPath(shape, SIZE, 6), [shape]);
  if (!d) {
    return (
      <div className="saved-route-icon">{sport === 'bike' ? <Bike size={15} /> : <Footprints size={15} />}</div>
    );
  }
  return (
    <div className="route-thumb" aria-hidden="true">
      <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
        <path d={d} className="route-thumb-line" />
      </svg>
      <span className="route-thumb-sport">{sport === 'bike' ? <Bike size={10} /> : <Footprints size={10} />}</span>
    </div>
  );
});
