import { useCallback, useState, type ReactNode } from "react";
import { useClickOutside } from "../lib/hooks";
import { Caret } from "./Icons";

export interface MenuItem {
  key: string;
  label: ReactNode;
  hint?: string;
  checked?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

interface Props {
  label: ReactNode;
  icon?: ReactNode;
  items: MenuItem[];
  align?: "left" | "right";
  title?: string;
  caret?: boolean;
  keepOpen?: boolean;
}

export function Dropdown({ label, icon, items, align = "left", title, caret = true, keepOpen = false }: Props) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  return (
    <div className="dd" ref={ref}>
      <button className={`tb-btn ${open ? "on" : ""}`} title={title} onClick={() => setOpen((o) => !o)}>
        {icon}
        {label && <span>{label}</span>}
        {caret && <Caret />}
      </button>
      {open && (
        <div className={`dd-menu ${align}`}>
          {items.map((it) =>
            it.separator ? (
              <div key={it.key} className="dd-sep" />
            ) : (
              <button
                key={it.key}
                className={`dd-item ${it.checked ? "checked" : ""}`}
                disabled={it.disabled}
                onClick={() => {
                  it.onSelect?.();
                  if (!keepOpen) setOpen(false);
                }}
              >
                <span className="dd-check">{it.checked ? "✓" : ""}</span>
                <span className="dd-label">{it.label}</span>
                {it.hint && <span className="dd-hint">{it.hint}</span>}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}
