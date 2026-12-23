// jsdom exposes the element and its open attribute, but lacks the modal API.
// The desktop tests exercise the real top layer, focus and keyboard behavior.
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: {
    value(this: HTMLDialogElement) {
      this.open = true;
    },
    configurable: true,
  },
  close: {
    value(this: HTMLDialogElement) {
      this.open = false;
    },
    configurable: true,
  },
});
