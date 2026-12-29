/**
 * Copies the text of a field. `navigator.clipboard` only exists on HTTPS and localhost, and the app
 * is often served over plain HTTP on a local network: there the field is selected and copied the
 * old way. False = nothing was copied; the field stays selected so it can be copied by hand.
 */
export async function copyFromField(field: HTMLInputElement) {
  try {
    await navigator.clipboard.writeText(field.value);
    return true;
  } catch {
    field.focus();
    field.select();
    return document.execCommand("copy");
  }
}
