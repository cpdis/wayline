/** The title every new route is stored with. Kept as it is in saved data; people see UNTITLED_LABEL. */
export const UNTITLED_STORED = 'Untitled Course';
export const UNTITLED_LABEL = 'Untitled route';

/** A route title as shown on screen. */
export function displayTitle(title: string): string {
  const trimmed = title.trim();
  return !trimmed || trimmed === UNTITLED_STORED ? UNTITLED_LABEL : title;
}

/** What the name field holds, turned back into the title to store. */
export function storedTitle(input: string): string {
  const trimmed = input.trim();
  return !trimmed || trimmed === UNTITLED_LABEL ? UNTITLED_STORED : trimmed;
}
