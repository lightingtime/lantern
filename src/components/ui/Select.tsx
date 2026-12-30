import { useCallback, useEffect, useRef, useState } from "react";
import { Presence } from "../presence";
import { Check, ChevronDown } from "../icons.ts";
import OptionMenu, { type OptionMenuItem } from "./OptionMenu";
import BottomSheet from "./BottomSheet";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import {
  buildSelectMenuNodes,
  isSimpleNativeSelect,
  measureElementRect,
  presentNativeContextMenu,
  shouldUseNativeMenus,
} from "../../services/native-ios-chrome/menus";

interface SelectProps {
  label?: string;
  /** Keep the label for accessibility and native sheets while hiding its inline duplicate. */
  hideLabel?: boolean;
  /** Screen-reader prefix for the selected value, independent of the touch sheet title. */
  triggerLabel?: string;
  value: string;
  onChange: (value: string) => void;
  options: OptionMenuItem[];
  className?: string;
  placeholder?: string;
  /** `toolbar`: the trigger is a glass capsule for a page's top row (`PageHeader`). */
  variant?: "field" | "toolbar";
  /**
   * Lets the dropdown grow past the trigger, e.g. to 300 so each option's
   * one-line description fits; the closed field still shows the label alone.
   */
  menuMinWidth?: number;
  /** Keeps a long list, e.g. a book's whole cast, from running down the window. */
  menuMaxHeight?: number;
}

export default function Select({
  label, hideLabel = false, triggerLabel = hideLabel ? label : undefined,
  value, onChange, options, className = "", placeholder = "", variant = "field", menuMinWidth, menuMaxHeight,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const close = useCallback(() => setOpen(false), []);
  // Presentation follows the input device, not the window width — a mouse-driven
  // window narrowed to phone width keeps the dropdown, and a large iPad under a
  // finger gets the sheet. See docs/impls/archive/mobile-settings-mockup.html "sheet".
  const isTouch = useCoarsePointer();
  const useNativeMenu = shouldUseNativeMenus() && isSimpleNativeSelect(options);

  const selected = options.find((o) => o.value === value);
  const select = useCallback(
    (next: string) => {
      onChange(next);
      close();
    },
    [onChange, close],
  );

  const handleTriggerClick = useCallback(() => {
    if (useNativeMenu) {
      if (nativeOpen) return;
      const { nodes, valueById } = buildSelectMenuNodes(options, value);
      if (nodes.length === 0) return;
      const anchorRect = measureElementRect(buttonRef.current);
      setNativeOpen(true);
      void presentNativeContextMenu({ anchorRect, nodes }).then((result) => {
        if (!mountedRef.current) return;
        setNativeOpen(false);
        if (result.actionId !== null && valueById.has(result.actionId)) {
          onChange(valueById.get(result.actionId)!);
        }
      });
      return;
    }
    setOpen((v) => !v);
  }, [nativeOpen, onChange, options, useNativeMenu, value]);

  return (
    <div className={`relative ${className}`}>
      {label && !hideLabel && (
        <label className="block text-callout font-semibold text-text-primary mb-1.5">
          {label}
        </label>
      )}
      <button
        ref={buttonRef}
        type="button"
        onClick={handleTriggerClick}
        className={
          variant === "toolbar"
            ? "toolbar-search w-full justify-between text-body font-medium text-text-primary cursor-pointer"
            : "w-full h-9 bg-bg-input rounded-full px-3.5 text-body font-medium text-text-primary flex items-center justify-between cursor-pointer border border-transparent hover:border-border transition-colors duration-[var(--motion-instant)] motion-reduce:transition-none"
        }
      >
        {triggerLabel && <span className="sr-only">{triggerLabel}</span>}
        <span className="min-w-0 truncate text-left" title={selected?.label}>{selected?.label ?? placeholder}</span>
        <ChevronDown size={16} className={`shrink-0 text-text-muted transition-transform duration-[var(--motion-instant)] motion-reduce:transition-none ${open || nativeOpen ? "rotate-180" : ""}`} />
      </button>

      {useNativeMenu ? null : isTouch ? (
        <BottomSheet open={open} onClose={close} title={label || placeholder || undefined}>
          {options.map((item, index) => {
            const isActive = item.value === value;
            const showGroup = item.group && item.group !== options[index - 1]?.group;
            return (
              <div key={`${item.group ?? ""}:${item.value}`}>
                {showGroup && (
                  <div className="px-[18px] pb-1 pt-3 text-caption font-medium text-text-muted">{item.group}</div>
                )}
                <button
                  type="button"
                  onClick={() => select(item.value)}
                  className={`flex min-h-14 w-full items-center gap-3 border-t border-border-light px-[18px] py-2.5 text-left text-subhead ${
                    isActive ? "text-accent-text font-semibold" : "text-text-primary"
                  }`}
                >
                  <Check size={20} className={`shrink-0 ${isActive ? "text-accent-text" : "opacity-0"}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block wrap-anywhere">{item.label}</span>
                    {item.description && (
                      <span className="mt-0.5 block text-caption font-normal leading-[1.45] text-text-muted">
                        {item.description}
                      </span>
                    )}
                  </span>
                </button>
              </div>
            );
          })}
        </BottomSheet>
      ) : (
        <Presence>
          {open && (
            <OptionMenu
              anchorRef={buttonRef}
              items={options}
              value={value}
              onSelect={onChange}
              onClose={close}
              minWidth={menuMinWidth}
              maxHeight={menuMaxHeight}
            />
          )}
        </Presence>
      )}
    </div>
  );
}
