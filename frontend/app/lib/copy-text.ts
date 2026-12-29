/** Copies `text`; when the browser refuses, leaves `node` selected to copy by hand. */
export async function copyText(text: string, node: HTMLElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // The selection fallback below works when clipboard access is blocked.
  }
  try {
    if (!selectContents(node)) return false;
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

function selectContents(node: HTMLElement | null): boolean {
  const selection = window.getSelection();
  if (!node || !selection) return false;
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}
