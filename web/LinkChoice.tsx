// Server mode: where a link opens (the server browser, the browser on this device or, in the desktop app, the preview
// next to the chat) and how long to remember it.
// Used by the link chips on cards (Chat.tsx) and the link picker (L).
import { ariaKeys } from "./keys.ts";
import { useEffect, useRef, useState } from "react";
import type { Link } from "./api.ts";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { appLinksHere, openLinkAs, rememberLinkChoice, type LinkHow, type LinkRemember } from "./links.ts";
import { Segmented, Kbd } from "./ui.tsx";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover.tsx";

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

/** Where to open a link: the choices (1 / 2, and 3 in the desktop app) and how long to remember it. */
/** onClose: the popup goes away (Esc, a click outside); onDone: also after the link opened (the link picker closes too). */
export function LinkChoicePopup({ link, rect, onClose, onDone }: { link: Link; rect: DOMRect; onClose: () => void; onDone?: () => void }) {
  const tr = useT();
  const [remember, setRemember] = useState<LinkRemember>("once");
  // In the app: only the desktop app's preview shows any site (links.ts `appLinksHere`).
  const inApp = appLinksHere();
  const go = (how: LinkHow) => {
    rememberLinkChoice(how, remember);
    openLinkAs(link.url, how);
    onClose();
    onDone?.();
  };
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") onClose();
      else if (e.key === "1" || e.key === "b") goRef.current("server");
      else if (e.key === "2" || e.key === "c") goRef.current("here");
      else if (e.key === "3" && inApp) goRef.current("app");
      else if (e.key === "r") setRemember((r) => (r === "once" ? "session" : r === "session" ? "forever" : "once"));
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, inApp]);
  // shadcn's Popover at the link (a virtual anchor on its box): Radix keeps it on screen and closes it on a click
  // outside; the keys above (Esc too) are its own.
  const anchor = useRef({ getBoundingClientRect: () => rect });
  anchor.current.getBoundingClientRect = () => rect;
  return (
    <Popover open onOpenChange={(o) => !o && onClose()}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent className="link-choice" side="bottom" align="start" sideOffset={6} aria-label={tr("Open link")} onEscapeKeyDown={(e) => e.preventDefault()}>
      <div className="lch-head">
        <span className="lch-title">{link.label}</span>
        <span className="lch-host">{hostOf(link.url)}</span>
      </div>
      <button type="button" className="lch-opt" onClick={() => go("server")} autoFocus aria-keyshortcuts={ariaKeys("1")}>
        <I.server />
        <span className="lch-text">
          <b>{tr("Server browser")}</b>
          <small>{tr("The server’s sign-ins, what the agent sees")}</small>
        </span>
        <Kbd hint>1</Kbd>
      </button>
      <button type="button" className="lch-opt" onClick={() => go("here")} aria-keyshortcuts={ariaKeys("2")}>
        <I.laptop />
        <span className="lch-text">
          <b>{tr("Your browser on this device")}</b>
          <small>{tr("A new tab with your own sign-ins")}</small>
        </span>
        <Kbd hint>2</Kbd>
      </button>
      {inApp && ( // design-lint: allow a third option row like the two above (an icon, two lines of text and a key hint)
        <button type="button" className="lch-opt" onClick={() => go("app")} aria-keyshortcuts={ariaKeys("3")}>
          <I.panel />
          <span className="lch-text">
            <b>{tr("In the app")}</b>
            <small>{tr("The preview next to the chat")}</small>
          </span>
          <Kbd hint>3</Kbd>
        </button>
      )}
      <div className="lch-remember" data-tip={tr("R switches")}>
        <span aria-hidden="true">{tr("Remember")}</span>
        <Segmented<LinkRemember> value={remember} onChange={setRemember} label={tr("Remember")} options={(["once", "session", "forever"] as const).map((r) => ({ value: r, label: r === "once" ? tr("Only now") : r === "session" ? tr("This session") : tr("Always") }))} />
      </div>
      </PopoverContent>
    </Popover>
  );
}
