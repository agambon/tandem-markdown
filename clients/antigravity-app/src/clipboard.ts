// Clipboard helper for sandboxed MCP App iframes where navigator.clipboard.writeText is denied.

function execCommandCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.position = 'fixed';
  box.style.top = '-9999px';
  box.style.left = '-9999px';
  box.style.opacity = '0';
  document.body.appendChild(box);
  box.focus();
  box.select();
  box.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    box.remove();
    active?.focus();
  }
  return ok;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Blocked by iframe Permissions-Policy; fall through to execCommand.
    }
  }
  return execCommandCopy(text);
}

/**
 * Wraps navigator.clipboard.writeText when allowed so Tandem's panel copy buttons
 * (code blocks, lost-text notices) automatically degrade to execCommand('copy').
 */
export function installClipboardFallback(): void {
  if (typeof navigator === 'undefined') return;
  const clipboard = navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') return;
  const nativeWrite = clipboard.writeText.bind(clipboard);
  const wrapped = async (text: string): Promise<void> => {
    try {
      await nativeWrite(text);
    } catch (error) {
      if (!execCommandCopy(text)) throw error;
    }
  };
  try {
    Object.defineProperty(clipboard, 'writeText', {
      value: wrapped,
      configurable: true,
      writable: true,
    });
  } catch {
    // Non-configurable property in some runtimes; direct callers still use copyTextToClipboard.
  }
}
