/**
 * Whether only the start of a WebSocket message was kept: cut at 64 KB here, or so marked in the
 * HAR file it was imported from. `keptBytes` must be the stored bytes, not a masked copy's: the
 * store sets `cut` on every message it keeps only in part, and the length check serves only
 * messages made without it (in tests).
 */
export function messageCut(message: { cut?: boolean; size: number }, keptBytes: number): boolean {
  return message.cut === true || keptBytes < message.size;
}
