// Unified clipboard helper.
//
// navigator.clipboard only exists in secure contexts (HTTPS / localhost).
// The Agora web UI is often opened over plain HTTP on an intranet IP
// (e.g. http://11.161.48.120:8787), where navigator.clipboard is undefined.
// Fall back to a hidden textarea + document.execCommand('copy') there so
// the copy buttons still work.

export async function copyText(text) {
  const value = String(text ?? '')
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // Permission denied or transient failure: fall through to the
      // legacy path instead of giving up immediately.
    }
  }
  return legacyCopy(value)
}

function legacyCopy(value) {
  try {
    const area = document.createElement('textarea')
    area.value = value
    // Keep the helper invisible and out of layout/scroll flow.
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '0'
    area.style.left = '0'
    area.style.width = '1px'
    area.style.height = '1px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    const selection = document.getSelection()
    const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
    area.focus()
    area.select()
    area.setSelectionRange(0, value.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    // Restore whatever the user had selected before the copy.
    if (selection && previousRange) {
      selection.removeAllRanges()
      selection.addRange(previousRange)
    }
    return ok
  } catch {
    return false
  }
}