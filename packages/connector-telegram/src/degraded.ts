import { MAX_DIALOGS } from "./cursor";
import type { DialogListing } from "./walk";

/** One-line health caveat when the dialog listing hit `MAX_DIALOGS`, or `null`. */
export function degradedDetail(listing: DialogListing | null): string | null {
  return listing?.limitReached ? `dialog limit reached (${MAX_DIALOGS}); newest dialogs only` : null;
}
