// New mail (C) in the Inbox, like Superhuman's compose (docs/inbox.md "New mail"): a panel rises from the bottom with
// From (when there are several Gmail channels), To, Cc and Bcc with names from the synced mail, Subject and the text.
// ⌘↵ sends it in code (POST /api/inbox/compose, the person's own click only), Esc closes and keeps the draft on this
// device (`inbox:compose`). The rules are in mailcompose.ts; App.tsx mounts it while the Inbox shows.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { Button, CloseX, IconButton, Select } from "./ui.tsx";
import { I } from "./icons.tsx";
import { useT } from "./i18n.ts";
import { INBOX_COMPOSE } from "./inboxcommands.ts";
import { emailsIn, emptyDraft, isBlank, lastPart, mailSources, matchContacts, pickInto, recipientsProblem, sendingSource, type Contact, type MailDraft } from "./mailcompose.ts";
import { channelName, type InboxSource } from "./inbox-rules.ts";
import { RemindControl, sendTimed, TimePicker } from "./SendTiming.tsx";
import type { Remind } from "./sendlater.ts";
import { whenAt } from "./i18n.ts";

const KEY = "inbox:compose";
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, "");
const readDraft = (): MailDraft | null => {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? ({ ...emptyDraft(), ...JSON.parse(raw) } as MailDraft) : null;
  } catch {
    return null;
  }
};
const keepDraft = (d: MailDraft | null) => {
  try {
    if (!d || isBlank(d)) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(d));
  } catch {}
};
/** The people of the synced mail, read once per page load (the list changes slowly). */
let contactsCache: Promise<Contact[]> | null = null;
const loadContacts = () =>
  (contactsCache ??= api.inboxContacts().then(
    (r) => r.contacts,
    () => ((contactsCache = null), []),
  ));

type Field = "to" | "cc" | "bcc";

/** One recipients field with suggestions from the people the person mailed with (↑/↓, ↵ or Tab picks). */
function Recipients({ field, label, value, onChange, contacts, taken, inputRef }: { field: Field; label: string; value: string; onChange: (v: string) => void; contacts: Contact[]; taken: Set<string>; inputRef?: React.RefObject<HTMLInputElement | null> }) {
  const [focus, setFocus] = useState(false);
  const [active, setActive] = useState(0);
  const part = lastPart(value).part;
  const hits = useMemo(() => (focus ? matchContacts(contacts, part, taken) : []), [focus, contacts, part, taken]);
  useEffect(() => setActive(0), [part]);
  const pick = (c: Contact) => onChange(pickInto(value, c));
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!hits.length) return;
    const take = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === "ArrowDown") return take(), setActive((i) => Math.min(hits.length - 1, i + 1));
    if (e.key === "ArrowUp") return take(), setActive((i) => Math.max(0, i - 1));
    if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") return take(), pick(hits[active] ?? hits[0]);
    if (e.key === "Escape") return take(), setFocus(false);
  };
  const id = `mc-${field}`;
  return (
    <div className="mc-row">
      <label htmlFor={id} className="mc-label">
        {label}
      </label>
      <div className="mc-field">
        <input
          id={id}
          ref={inputRef}
          value={value}
          onChange={(e) => (onChange(e.target.value), setFocus(true))}
          onFocus={() => setFocus(true)}
          onBlur={() => window.setTimeout(() => setFocus(false), 120)}
          onKeyDown={onKey}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls={`${id}-list`}
        />
        {hits.length > 0 && (
          <div className="mc-suggest" role="listbox" id={`${id}-list`}>
            {hits.map((c, i) => (
              <div key={c.email} role="option" aria-selected={i === active} className={`mc-opt ${i === active ? "on" : ""}`} onMouseDown={(e) => (e.preventDefault(), pick(c))} onMouseMove={() => setActive(i)}>
                <span className="mc-opt-name">{c.name || c.email}</span>
                {c.name && <span className="mc-opt-mail">{c.email}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function MailCompose({ sources, filtered, flash, onSent }: { sources: InboxSource[]; filtered: string | null; flash: (m: string, o?: { undo?: boolean }) => void; onSent?: (threadId: string | null) => void }) {
  const tr = useT();
  const [draft, setDraft] = useState<MailDraft | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [posting, setPosting] = useState(false);
  // One key per send attempt: the service answers a repeat with the first answer and never sends twice. After a send
  // that may have left ("Not sure it went out") only "Send anyway" makes a new attempt.
  const attempt = useRef(newKey());
  const [unsure, setUnsure] = useState<string | null>(null);
  // Send timing (SendTiming.tsx): "Remind me if no reply" (⌘⇧H) and Send later (⌘⇧↵).
  const [remind, setRemind] = useState<Remind | null>(null);
  const [remindOpen, setRemindOpen] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const refs = { to: useRef<HTMLInputElement>(null), cc: useRef<HTMLInputElement>(null), bcc: useRef<HTMLInputElement>(null) };
  const subject = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const mail = mailSources(sources);
  // The field to focus once the panel has rendered (it opens with the first empty one).
  const focusNext = useRef<"to" | "subject" | "body" | null>(null);
  useEffect(() => {
    const f = focusNext.current;
    if (!draft || !f) return;
    focusNext.current = null;
    (f === "body" ? body : f === "subject" ? subject : refs.to).current?.focus();
  });

  const open = useCallback(() => {
    const kept = readDraft();
    // A draft that was started keeps its channel; a new one goes out from the channel the list is filtered to.
    const d = kept && !isBlank(kept) ? kept : emptyDraft();
    setDraft({ ...d, source: sendingSource(sources, kept && !isBlank(kept) ? d.source : null, filtered) });
    void loadContacts().then(setContacts);
    focusNext.current = d.to.trim() ? (d.subject.trim() ? "body" : "subject") : "to";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, filtered]);
  useEffect(() => {
    const on = () => (draft ? panel.current?.querySelector<HTMLElement>("input, textarea")?.focus() : open());
    window.addEventListener(INBOX_COMPOSE, on);
    return () => window.removeEventListener(INBOX_COMPOSE, on);
  }, [draft, open]);
  // Every change is kept on this device, so a reload or leaving the Inbox loses nothing.
  useEffect(() => {
    if (draft) keepDraft(draft);
  }, [draft]);

  const set = (f: Partial<MailDraft>) => setDraft((d) => (d ? { ...d, ...f } : d));
  const close = useCallback(() => (setDraft(null), setUnsure(null)), []);
  const discard = () => (keepDraft(null), setDraft(null), flash(tr("Draft discarded")));
  // ⌘↵ sends after the person's undo window, held on the service (Undo puts the draft back here); `at`: Send later.
  const send = (anyway = false, at?: number) => {
    if (!draft || posting) return;
    if (unsure && !anyway) return flash(tr("Check your Sent mail first: it may have gone out. Send anyway sends it again."));
    if (anyway) (attempt.current = newKey(), setUnsure(null));
    if (!draft.source) return flash(tr("Add a Gmail channel under Channels and style to send mail."));
    const bad = recipientsProblem(draft);
    if (bad) {
      if (bad.field !== "to") set({ extra: true });
      window.setTimeout(() => refs[bad.field].current?.focus(), 0);
      return flash(bad.bad ? tr("Not a mail address: {text}", { text: bad.bad }) : tr("Name who it goes to."));
    }
    if (!draft.text.trim() && !draft.subject.trim()) return flash(tr("Nothing to send: write a subject or a text.")), body.current?.focus();
    setPosting(true);
    const clean = (v: string) => v.trim().replace(/,\s*$/, "");
    const who = clean(draft.to);
    sendTimed({ kind: "compose", key: attempt.current, source: draft.source, body: { to: who, cc: clean(draft.cc), bcc: clean(draft.bcc), subject: draft.subject, text: draft.text }, sendAt: at, remind, what: tr("Sent {name}", { name: draft.subject.trim() ? `“${draft.subject.trim().slice(0, 40)}”` : who }), snapshot: { ...draft } }).then(
      (r) => {
        setPosting(false);
        attempt.current = newKey();
        keepDraft(null);
        setDraft(null);
        setRemind(null);
        if (r.item.state === "waiting" && !r.item.undo) flash(tr("Scheduled for {when}", { when: whenAt(r.item.sendAt) }), { undo: true });
        else if (r.item.state === "sent") flash(tr("Sent to {who}", { who }));
        onSent?.(r.item.thread ?? null);
      },
      (e: Error & { unsure?: boolean }) => {
        setPosting(false);
        if (e.unsure || /^Not sure it went out/.test(e.message)) return setUnsure(e.message);
        attempt.current = newKey();
        flash(tr("Not sent: {error}", { error: e.message }));
      },
    );
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (document.querySelector(".snd-menu")) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.shiftKey) return e.preventDefault(), e.stopPropagation(), !unsure && setLaterOpen(true);
    if ((e.key === "h" || e.key === "H") && (e.metaKey || e.ctrlKey) && e.shiftKey) return e.preventDefault(), e.stopPropagation(), setRemindOpen((x) => !x);
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return e.preventDefault(), e.stopPropagation(), send();
    if (e.key === "Escape") return e.preventDefault(), e.stopPropagation(), close();
  };
  // Esc and ⌘↵ also when the focus is on the panel itself (a click on its background), before the Inbox's own keys.
  useEffect(() => {
    if (!draft) return;
    const on = (e: KeyboardEvent) => {
      if (!panel.current?.contains(document.activeElement)) return;
      // Send later's picker and the Remind me menu close themselves first.
      if (document.querySelector(".snd-menu") || document.activeElement?.closest(".snd-picker")) return;
      if (e.key === "Escape" && !document.activeElement?.closest(".mc-field")) (e.preventDefault(), e.stopImmediatePropagation(), close());
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [draft, close]);

  const taken = useMemo(() => (draft ? new Set([...emailsIn(draft.to), ...emailsIn(draft.cc), ...emailsIn(draft.bcc)]) : new Set<string>()), [draft]);
  if (!draft) return null;
  const from = mail.find((s) => s.id === draft.source);
  return (
    <div ref={panel} className="mc-panel" role="region" aria-label={tr("New mail")} onKeyDown={onKey} tabIndex={-1}>
      <header className="mc-head">
        <span className="mc-title">{draft.subject.trim() || tr("New mail")}</span>
        <span className="mc-sp" />
        {!draft.extra && (
          <Button variant="ghost" size="sm" tip={tr("Add Cc and Bcc")} onClick={() => (set({ extra: true }), window.setTimeout(() => refs.cc.current?.focus(), 0))}>
            {tr("Cc Bcc")}
          </Button>
        )}
        <IconButton size="sm" label={tr("Discard the draft")} tip={tr("Discard the draft")} onClick={discard}>
          <I.trash />
        </IconButton>
        <CloseX label={tr("Close, the draft stays")} tip={tr("Close, the draft stays · Esc")} onClick={close} />
      </header>
      {mail.length > 1 && (
        <div className="mc-row">
          <span className="mc-label">{tr("From")}</span>
          <Select ariaLabel={tr("Send from")} className="mc-from" value={draft.source ?? ""} onChange={(v) => set({ source: v })} options={mail.map((s) => ({ value: s.id, label: s.label ? `${s.label} · ${s.account}` : s.account }))} />
        </div>
      )}
      {mail.length === 1 && from && (
        <div className="mc-row">
          <span className="mc-label">{tr("From")}</span>
          <span className="mc-from-one muted">
            {from.account} · {channelName(from.channel)}
          </span>
        </div>
      )}
      <Recipients field="to" label={tr("To")} value={draft.to} onChange={(v) => set({ to: v })} contacts={contacts} taken={taken} inputRef={refs.to} />
      {draft.extra && <Recipients field="cc" label={tr("Cc")} value={draft.cc} onChange={(v) => set({ cc: v })} contacts={contacts} taken={taken} inputRef={refs.cc} />}
      {draft.extra && <Recipients field="bcc" label={tr("Bcc")} value={draft.bcc} onChange={(v) => set({ bcc: v })} contacts={contacts} taken={taken} inputRef={refs.bcc} />}
      <div className="mc-row">
        <label htmlFor="mc-subject" className="mc-label">
          {tr("Subject")}
        </label>
        <input id="mc-subject" ref={subject} className="mc-subject" value={draft.subject} onChange={(e) => set({ subject: e.target.value })} spellCheck />
      </div>
      <textarea ref={body} className="mc-body" value={draft.text} onChange={(e) => set({ text: e.target.value })} aria-label={tr("Text")} placeholder={tr("Write your mail…")} />
      <footer className="mc-foot">
        {unsure ? (
          <>
            <span className="mc-unsure">{tr("Not sure it went out. Check your Sent mail before you send again.")}</span>
            <Button variant="outline" size="sm" disabled={posting} onClick={() => send(true)}>
              {tr("Send anyway")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="primary" size="sm" kbd="⌘↵" disabled={posting || !draft.source} onClick={() => send()}>
              {posting ? tr("Sending…") : tr("Send")}
            </Button>
            <IconButton size="sm" label={tr("Send later")} tip={tr("Send later · ⌘⇧↵")} disabled={posting || !draft.source} onClick={() => setLaterOpen(true)}>
              <I.clock />
            </IconButton>
            <RemindControl value={remind} onChange={setRemind} open={remindOpen} setOpen={setRemindOpen} keyHint="⌘⇧H" />
            <span className="mc-note muted">{tr("Esc closes, the draft stays.")}</span>
          </>
        )}
      </footer>
      {laterOpen && <TimePicker onPick={(r) => (setLaterOpen(false), r.at && send(false, r.at))} onClose={() => setLaterOpen(false)} />}
    </div>
  );
}
