// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Marker-free owned-region merge for markdown. The install-state record holds the
// exact last-written text of our region; we find-and-replace it. Divergence (the
// recorded text is no longer present verbatim) means the user edited our region,
// which is a conflict the caller must resolve. No in-file comment sentinels are
// used, so this does not depend on any harness's comment-stripping behavior.

export type RegionStatus =
  | "inserted"
  | "replaced"
  | "removed"
  | "unchanged"
  | "conflict";

export interface RegionResult {
  merged: string;
  status: RegionStatus;
  // Set on "inserted" only: the line breaks put between the user's text and our
  // region. The record keeps it so removal can take out exactly what was added.
  separator?: string;
}

// The number of line breaks (\n or \r\n) a text ends with.
function trailingBreaks(text: string): number {
  let n = 0;
  let end = text.length;
  for (;;) {
    if (end >= 2 && text[end - 2] === "\r" && text[end - 1] === "\n") end -= 2;
    else if (end >= 1 && text[end - 1] === "\n") end -= 1;
    else return n;
    n++;
  }
}

// The text with up to n line breaks (either style) taken off its end.
function dropTrailingBreaks(text: string, n: number): string {
  let end = text.length;
  for (let i = 0; i < n; i++) {
    if (end >= 2 && text[end - 2] === "\r" && text[end - 1] === "\n") end -= 2;
    else if (end >= 1 && text[end - 1] === "\n") end -= 1;
    else break;
  }
  return text.slice(0, end);
}

// The text with every line break (either style) at its start taken off.
function dropLeadingBreaks(text: string): string {
  return text.replace(/^(?:\r?\n)+/, "");
}

// The style of a text's last line break anywhere in it; LF when it has none.
function lastBreakStyle(text: string): "\n" | "\r\n" {
  const i = text.lastIndexOf("\n");
  return i > 0 && text[i - 1] === "\r" ? "\r\n" : "\n";
}

// Insert (fresh) or update (recordedText present) our region.
export function upsertMarkdownRegion(
  existing: string,
  recordedText: string,
  newText: string,
): RegionResult {
  const block = newText.trimEnd();
  if (recordedText === "") {
    if (existing.includes(block)) return { merged: existing, status: "unchanged" };
    // Nothing of the user's is stripped. The separator makes one blank line
    // between their text and ours, in the style of their last line break.
    const br = lastBreakStyle(existing);
    const ends = trailingBreaks(existing);
    const separator = existing === "" || ends >= 2 ? "" : ends === 1 ? br : br + br;
    return {
      merged: existing + separator + block + "\n",
      status: "inserted",
      separator,
    };
  }
  const idx = existing.indexOf(recordedText);
  if (idx === -1) return { merged: existing, status: "conflict" };
  // The record holds the region trimmed, so compare and replace with the
  // trimmed block. Comparing against the untrimmed text never matched, and
  // every update added one line break to the file.
  if (recordedText === block) return { merged: existing, status: "unchanged" };
  return {
    merged: existing.slice(0, idx) + block + existing.slice(idx + recordedText.length),
    status: "replaced",
  };
}

// Remove our region. With a recorded separator this is the exact inverse of
// the insert: the region, the one line break after it, and the separator's
// line breaks before it. It counts line breaks in either style, so a file
// converted to CRLF after the install leaves no lone carriage return, and it
// touches nothing else in the file.
//
// A record with no separator (an install from before separators were
// recorded, or a run resumed after an interrupted insert) cannot know what the
// old insert stripped. Its join takes off the line breaks on both sides of the
// region and puts back one line break in the style of the text before it:
// nothing before gives the text after; nothing after gives the text before
// plus one break; otherwise before, two breaks, after.
// `from`: the occurrence at or after this index (default the first), for a
// caller that must skip a copy of the text lying inside another region.
export function removeMarkdownRegion(
  existing: string,
  recordedText: string,
  separator?: string,
  from = 0,
): RegionResult {
  // An entry that never recorded a region (a first-install conflict) owns no
  // text in the file, so the file stays exactly as it is.
  if (recordedText === "") return { merged: existing, status: "removed" };
  const idx = existing.indexOf(recordedText, from);
  if (idx === -1) return { merged: existing, status: "conflict" };
  let before = existing.slice(0, idx);
  let after = existing.slice(idx + recordedText.length);
  if (separator === undefined) {
    before = dropTrailingBreaks(before, Infinity);
    after = dropLeadingBreaks(after);
    const br = lastBreakStyle(before);
    if (before === "") return { merged: after, status: "removed" };
    if (after === "") return { merged: before + br, status: "removed" };
    return { merged: before + br + br + after, status: "removed" };
  }
  // The one line break the insert wrote after the region, in either style.
  if (after.startsWith("\r\n")) after = after.slice(2);
  else if (after.startsWith("\n")) after = after.slice(1);
  // The separator's line breaks, while the blank line it made is still there.
  // A user who deleted that blank line keeps their own newline.
  if (trailingBreaks(before) >= 2) before = dropTrailingBreaks(before, trailingBreaks(separator));
  // With nothing left before the region, no line break may lead the file.
  if (before === "") after = dropLeadingBreaks(after);
  return { merged: before + after, status: "removed" };
}
