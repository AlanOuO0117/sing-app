import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { HELP, type Help } from "./help";

/** Whether hover cards are switched on (the "?" button). */
export const TipsOn = createContext(true);

/** Set while a knob is being dragged so cards don't pop up over it. */
export const tipLock = { dragging: false };

const DELAY = 500;

function Card({ help, rect }: { help: Help; rect: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(8, Math.min(vw - w - 8, left));
    let top = rect.bottom + 8;
    if (top + h > vh - 8) top = Math.max(8, rect.top - h - 8);
    setPos({ left, top });
  }, [rect]);
  return createPortal(
    <div ref={ref} className="fx-tip" style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}>
      <div className="fx-tip-title">{help.title}</div>
      <div className="fx-tip-row">
        <b>What it does</b>
        <span>{help.what}</span>
      </div>
      {help.sounds && (
        <div className="fx-tip-row">
          <b>Sounds like</b>
          <span>{help.sounds}</span>
        </div>
      )}
      <div className="fx-tip-row">
        <b>Use it when</b>
        <span>{help.when}</span>
      </div>
      {help.start && <div className="fx-tip-start">Good start: {help.start}</div>}
    </div>,
    document.body,
  );
}

/** Wraps a control: hovering it for half a second shows its explanation card. */
export function Tip({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  const on = useContext(TipsOn);
  const help = HELP[id];
  const [rect, setRect] = useState<DOMRect | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!on) setRect(null);
  }, [on]);
  if (!help) return <>{children}</>;
  return (
    <span
      ref={host}
      className={`fx-tip-host ${className ?? ""}`}
      onMouseEnter={() => {
        if (!on) return;
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          if (!tipLock.dragging && host.current) setRect(host.current.getBoundingClientRect());
        }, DELAY);
      }}
      onMouseLeave={() => {
        window.clearTimeout(timer.current);
        setRect(null);
      }}
      onPointerDown={() => {
        window.clearTimeout(timer.current);
        setRect(null);
      }}
    >
      {children}
      {rect && on && <Card help={help} rect={rect} />}
    </span>
  );
}
