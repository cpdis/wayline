/** "Tap" on touch screens, "Click" with a mouse or trackpad: for hints that tell people to press the map. */
export function pointVerb(): 'Tap' | 'Click' {
  if (typeof window === 'undefined' || !window.matchMedia) return 'Click';
  return window.matchMedia('(pointer: coarse)').matches ? 'Tap' : 'Click';
}
