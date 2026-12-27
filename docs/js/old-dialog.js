// old-dialog.js - lets the pop-ups open on phones without built-in ones (iPhones before iOS 15.4, March 2022).
// Newer phones are left alone.

/** Give a <dialog> its open and close buttons' behavior if this phone doesn't know what a dialog is. */
export function supportDialog(dialog) {
  if (typeof dialog.showModal === "function") return;
  dialog.open = false;
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.classList.add("old-dialog");
  dialog.showModal = () => {
    dialog.open = true;
    dialog.setAttribute("open", "");
  };
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.open = false;
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new Event("close"));
  };
}
