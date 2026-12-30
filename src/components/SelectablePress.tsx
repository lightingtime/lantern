import type { ReactNode } from "react";

/**
 * A row that can be pressed and whose words can also be selected. A `<button>`
 * cannot be both: WebKit selects nothing inside one, and `index.css` turns
 * selection off in controls under a finger. A press that selected words does
 * not also open the row.
 */
export default function SelectablePress({ onPress, hint, busy, disabled, className = "", children }: {
  onPress: () => void;
  /** What a press does, shown under a resting pointer. */
  hint?: string;
  busy?: boolean;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      title={hint}
      aria-busy={busy}
      aria-disabled={disabled}
      onClick={(event) => {
        if (disabled) return;
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        onPress();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!disabled) onPress();
      }}
      className={`selectable-press ${disabled ? "cursor-wait opacity-60" : "cursor-pointer"} ${className}`}
    >
      {children}
    </div>
  );
}
