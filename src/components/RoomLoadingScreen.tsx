import { useEffect, useState } from 'react';

/**
 * Shown while a room connects. No room id (it means nothing to people); after a few seconds it
 * says the wait is long and offers a retry or a fresh route.
 */
export function RoomLoadingScreen({ title = 'Opening the room…' }: { title?: string }) {
  // After a few seconds, say so and offer a way out instead of an endless spinner.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <div className="loading-screen">
      {/* Faint outline of the planner, so the wait reads as "the map is coming". */}
      <div className="loading-skeleton" aria-hidden="true">
        <div className="sk sk-top-left" />
        <div className="sk sk-top-right" />
        <div className="sk sk-bottom" />
      </div>
      <div className="loading-card" style={slow ? { flexDirection: 'column', alignItems: 'flex-start', maxWidth: 360 } : undefined}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="spinner" />
          <div>
            <div className="loading-title">{title}</div>
            <div className="loading-sub">{slow ? 'This is taking longer than usual.' : 'Loading your route…'}</div>
          </div>
        </div>
        {slow && (
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="hud-btn primary" onClick={() => window.location.reload()}>
              Try again
            </button>
            <a href="/" className="hud-btn" style={{ textDecoration: 'none' }}>
              Start a new route
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
