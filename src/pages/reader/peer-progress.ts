/** Another device's position for the open book, further on than this page. */
export interface PeerPosition {
  progress: number;
  cfi: string;
}

export interface ReaderPosition {
  progress: number;
  cfi: string | null;
}

/**
 * Whether the stored position, as a sync tick left it, is another device's
 * and further on than the page on screen. A position this reader opened at,
 * queued or saved is its own (the other device would have to land on the very
 * same location string to be mistaken for it, and then there is nothing to
 * jump to).
 */
export function peerPositionAhead(
  stored: { progress: number; current_cfi: string | null },
  current: ReaderPosition,
  isOwn: (cfi: string) => boolean,
): PeerPosition | null {
  const cfi = stored.current_cfi;
  if (!cfi || cfi === current.cfi || isOwn(cfi)) return null;
  if (!(stored.progress > current.progress)) return null;
  return { progress: stored.progress, cfi };
}
