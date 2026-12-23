import { useEffectEvent, useId, useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";

interface DialogProps {
  title: string;
  wide?: boolean;
  onClose: () => void;
  fallbackFocus?: () => HTMLElement | null;
  children: ReactNode;
}

const modalStack = new Set<HTMLDialogElement>();

function keepTabInDialog(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.defaultPrevented || event.key !== "Tab") return;
  const dialog = event.currentTarget;
  const tabStops = Array.from(
    dialog.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], summary, [contenteditable], [tabindex]",
    ),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      !element.closest("[inert]") &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible",
  );
  const first = tabStops[0];
  const last = tabStops.at(-1);
  const focused = document.activeElement;
  if (
    !(focused instanceof HTMLElement) ||
    !tabStops.includes(focused) ||
    focused === (event.shiftKey ? first : last)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

export function Dialog({ title, wide, onClose, fallbackFocus, children }: DialogProps) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const restoreFallback = useEffectEvent(() => fallbackFocus?.()?.focus());

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    modalStack.add(dialog);
    dialog.querySelector<HTMLElement>("[data-dialog-autofocus]")?.focus();
    return () => {
      modalStack.delete(dialog);
      dialog.close();
      // Wait for React to remove any opener that disappeared in this commit.
      queueMicrotask(() => {
        const top = Array.from(modalStack).at(-1);
        const focused = document.activeElement;
        if (top ? focused !== top && top.contains(focused) : focused !== document.body) return;

        if (opener instanceof HTMLElement && opener.isConnected && (!top || top.contains(opener))) {
          opener.focus();
        }
        if (top) {
          if (document.activeElement === top || !top.contains(document.activeElement)) {
            top.querySelector<HTMLElement>("[data-dialog-autofocus]")?.focus();
            if (document.activeElement === top || !top.contains(document.activeElement)) {
              top.querySelector<HTMLButtonElement>(".dialog-title button")?.focus();
            }
          }
        } else if (document.activeElement === document.body) {
          restoreFallback();
        }
      });
    };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className={wide ? "workbench-dialog wide" : "workbench-dialog"}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.key === "Escape") {
          event.preventDefault();
          if (!event.repeat) onClose();
          return;
        }
        keepTabInDialog(event);
      }}
    >
      <div className="dialog-title">
        <h2 id={titleId}>{title}</h2>
        <button className="icon-button" type="button" aria-label="Закрыть" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>,
    document.body,
  );
}
