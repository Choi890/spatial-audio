// Keys for the players work wherever the focus is on the page, except where
// the viewer is typing (a text field): there the keys are the text's.

/** True while the key goes into text: a text field, a text area, editable content. */
export function typing(t) {
  if (t instanceof HTMLTextAreaElement) return true;
  if (t instanceof HTMLInputElement) return !['range', 'checkbox', 'radio', 'button', 'submit', 'file'].includes(t.type);
  return t instanceof HTMLElement && t.isContentEditable;
}
