// A file dropped or pasted anywhere in the interface goes to the upload page (see Layout).

/** What arrived: the file, or, when the browser handed over none, what it did hand over. */
export type Dropped = { file: File } | { nothing: string };

/** Fires when something was dropped or pasted; `takeDropped` has it. */
export const DROPPED = 'recorder:dropped';

let pending: Dropped | null = null;

export function offerDropped(dropped: Dropped): void {
  pending = dropped;
  window.dispatchEvent(new Event(DROPPED));
}

/** What was dropped last and not taken yet. */
export function takeDropped(): Dropped | null {
  const taken = pending;
  pending = null;
  return taken;
}

/** The file of a drop or a paste, or a description of what came instead. */
export function droppedFrom(data: DataTransfer | null): Dropped | null {
  if (!data) return null;
  const file = data.files[0] ?? [...data.items].find((item) => item.kind === 'file')?.getAsFile();
  if (file) return { file };
  // Text dragged around inside the page, a pasted sentence: not meant as an upload.
  const types = [...data.types];
  if (types.length > 0 && !types.includes('Files')) return null;
  return { nothing: types.join(', ') };
}
