// The decision stack on the web (docs/cards.md "Decision stack"): the card that waits now, with its prepared plain
// words and risks, its media (before and after), the person's questions and the agent's answers (CardQA.tsx), the keys
// (1–9 pick, ⌥1–9 or "?" a question on an option, Q a question on the card, W plain words, S or → skip, ← back,
// B overview, Z undo), and the overview of
// every card with its state. The rules (which card, which order) are web/stack.ts; the server checks every pick.
import { Fragment, useEffect, useRef, useState } from "react";
import { api, type StackCard, type Task } from "./api.ts";
import { Badge, Button, Kbd, Shimmer } from "./ui.tsx";
import { Md } from "./md.tsx";
import { Checkbox } from "./components/ui/checkbox.tsx";
import { Textarea } from "./components/ui/textarea.tsx";
import { ExplainBtn, LinkChips, MediaList, useExplainKey } from "./Chat.tsx";
import { AskField, QuestionThread } from "./CardQA.tsx";
import { useT } from "./i18n.ts";
import { safeHref } from "./links.ts";
import { record } from "./undo.ts";
import { isTyping } from "./typing.ts";
import { flashNote } from "./shot.ts";
import { ariaKeys } from "./keys.ts";
import { askingCard, countsOf, currentOf, nextAfter, positionOf, previousOf, shownCards, stackLine, STATE_WORD, undoKind, waitingCard, waitsFor, type StackEv } from "./stack.ts";

/** A number key (1–9) for the open card (App.tsx sends it; Dock.tsx exports the same name). */
const DOCK_KEY = "taskdesk:dock-key";

const STATE_TONE: Record<StackCard["state"], "neutral" | "outline" | "ok" | "bad" | "warn" | "now"> = {
  open: "outline",
  back: "warn",
  decided: "neutral",
  running: "now",
  done: "ok",
  failed: "bad",
  withdrawn: "outline",
};

export function StateBadge({ c }: { c: StackCard }) {
  const tr = useT();
  return (
    <Badge tone={STATE_TONE[c.state]} size="sm" className={`stack-state ${c.state}`}>
      {tr(STATE_WORD[c.state])}
    </Badge>
  );
}

/** The stack's card that waits now, the last thing in the chat's stream (Dock.tsx OpenCards). */
export function StackDock({ task, stack }: { task: Task; stack: StackEv }) {
  const tr = useT();
  const [skipped, setSkipped] = useState<string[]>([]);
  const [at, setAt] = useState<string | null>(null);
  const [plain, setPlain] = useState(false);
  const [overview, setOverview] = useState(false);
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [leftOut, setLeftOut] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The cards whose pick is on its way: only the same card waits for its answer, the next one can be picked at once.
  const sending = useRef(new Set<string>());
  // The last waiting card was picked: the card shows that its answers go out (and then went out) instead of staying
  // as it was until the server's update takes the stack away, so a click on the last card never looks lost.
  const [finishing, setFinishing] = useState<"sending" | "sent" | null>(null);
  // The stack as it was when the last answer went out: a newer stack that still has a waiting card (the agent brought
  // one back, or the pick was undone) shows the cards again.
  const sentStack = useRef<StackEv | null>(null);
  useEffect(() => {
    if (finishing === "sent" && sentStack.current && stack !== sentStack.current && stack.cards.some(waitingCard)) setFinishing(null);
  }, [stack, finishing]);
  // The card on screen stays there while the stack changes under it (an answer brings another card back to its place).
  const [pin, setPin] = useState<string | null>(null);
  // The question field: an option's index, "card" for the whole card, null closed.
  const [asking, setAsking] = useState<number | "card" | null>(null);
  const [info, setInfo] = useState<{ card: string; text: string } | null>(null);
  // Who may decide is the server's rule (stack-pick checks it, like a card's options); a refusal shows as the error.
  const can = true;
  const pinned = pin && stack.cards.some((c) => c.id === pin && waitingCard(c)) ? pin : null;
  const card = currentOf(stack, skipped, at ?? pinned);
  useEffect(() => {
    if (card && waitingCard(card) && card.id !== pin) setPin(card.id);
  }, [card, pin]);
  const counts = countsOf(stack);
  const pos = card ? positionOf(stack, card.id) : null;
  const blocked = card ? waitsFor(stack, card) : [];
  const decidedView = !!card && !waitingCard(card);
  // A new card on screen starts clean: no note, every item ticked, the plain words folded.
  const shownId = card?.id ?? null;
  const lastShown = useRef<string | null>(null);
  if (lastShown.current !== shownId) {
    lastShown.current = shownId;
    if (note) setNote("");
    if (noteOpen) setNoteOpen(false);
    if (leftOut.length) setLeftOut([]);
    if (plain) setPlain(false);
    if (asking !== null) setAsking(null);
  }

  const go = (id: string | null) => {
    setError(null);
    setAt(id);
    if (id === null) setPin(null);
  };
  /** A question on the card or one of its options: it goes to the agent, and the person goes on with the next card;
   *  this one comes back with the answer (web/stack.ts queueOf). */
  const ask = async (text: string, index?: number) => {
    if (!card) return;
    setError(null);
    try {
      await api.stackAsk(task.id, stack.id, card.id, text, index);
      const next = waitingCard(card) ? nextAfter(stack, skipped, card.id) : null;
      if (next && next !== card.id) {
        setInfo({ card: card.id, text: tr("Asked about {card}. It comes back with the answer.", { card: card.id }) });
        go(next);
      } else setInfo(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const skip = () => {
    if (!card) return;
    const next = nextAfter(stack, [...skipped.filter((x) => x !== card.id), card.id], card.id);
    if (waitingCard(card)) setSkipped((s) => [...s.filter((x) => x !== card.id), card.id]);
    go(next);
  };
  const back = () => go(previousOf(stack, card?.id ?? null) ?? card?.id ?? null);

  const pick = async (k: number) => {
    if (!card || !waitingCard(card) || !can || sending.current.has(card.id) || finishing) return;
    const o = card.options[k];
    if (!o) return;
    sending.current.add(card.id);
    // The next card shows at once; a refused pick brings this one back with the reason. After the last one the card
    // says the answers go to the agent.
    const next = nextAfter(stack, skipped, card.id);
    const last = !next || next === card.id;
    if (last) setFinishing("sending");
    go(last ? null : next);
    setSkipped((s) => s.filter((x) => x !== card.id));
    try {
      await api.stackPick(task.id, stack.id, card.id, k, card.rev, { ...(note.trim() ? { note: note.trim() } : {}), ...(leftOut.length ? { skip: leftOut } : {}) });
      record(tr("Decided {card}: {label}", { card: card.id, label: o.label }), () => api.stackUndo(task.id, stack.id, card.id));
      if (last) {
        sentStack.current = stack;
        setFinishing("sent");
        // The stack leaves the chat with the server's update; the toast says where the answers went.
        flashNote(tr("All decided. Your answers go to the agent."));
      }
    } catch (e) {
      if (last) setFinishing(null);
      setAt(card.id);
      setError((e as Error).message);
    } finally {
      sending.current.delete(card.id);
    }
  };
  const undo = async () => {
    if (!card) return;
    try {
      await api.stackUndo(task.id, stack.id, card.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // The number keys come from App.tsx; the stack's own letters are caught here first (capture), while nothing is typed.
  const askCard = () => setAsking((a) => (a === "card" ? null : "card"));
  const keys = useRef({ pick, skip, back, askCard, plain: () => setPlain((v) => !v), overview: () => setOverview((v) => !v) });
  keys.current = { pick, skip, back, askCard, plain: () => setPlain((v) => !v), overview: () => setOverview((v) => !v) };
  useExplainKey(!overview && !!card, (k) => card && k < card.options.length && setAsking(k));
  useEffect(() => {
    const num = (e: Event) => {
      if (!overview) void keys.current.pick((e as CustomEvent<number>).detail - 1);
    };
    const letters = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTyping(e) || document.querySelector("[role=dialog]")) return;
      const k = e.key.toLowerCase();
      const f = k === "w" ? keys.current.plain : k === "q" ? keys.current.askCard : k === "s" || e.key === "ArrowRight" ? keys.current.skip : e.key === "ArrowLeft" ? keys.current.back : k === "b" ? keys.current.overview : null;
      if (!f) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      f();
    };
    window.addEventListener(DOCK_KEY, num);
    window.addEventListener("keydown", letters, true);
    return () => {
      window.removeEventListener(DOCK_KEY, num);
      window.removeEventListener("keydown", letters, true);
    };
  }, [overview]);

  return (
    <div className="dock-card stack-card" aria-label={tr("Decision stack")}>
      <div className="stack-head">
        <span className="stack-title">{stack.title}</span>
        <span className="stack-meta">
          {pos ? tr("{n} of {of}", { n: pos.n, of: pos.of }) : ""} · {tr("{n} wait", { n: counts.waiting })}
          {counts.running ? ` · ${tr("{n} running", { n: counts.running })}` : ""}
        </span>
        <Button size="sm" variant="ghost" onClick={() => setOverview((v) => !v)} kbd="B" tip={tr("Every card with its state")}>
          {overview ? tr("Back to the card") : tr("Overview")}
        </Button>
      </div>
      <Dots stack={stack} current={card?.id ?? null} onGo={(id) => (setOverview(false), go(id))} />
      {overview ? (
        <Overview stack={stack} onGo={(id) => (setOverview(false), go(id))} />
      ) : finishing ? (
        <div className="stack-empty stack-finishing" role="status" aria-live="polite">
          {finishing === "sending" ? (
            <Shimmer>{tr("All decided. Sending your answers to the agent…")}</Shimmer>
          ) : (
            <>
              <span className="stack-finished-mark" aria-hidden="true">✓</span>
              {tr("All decided. Your answers go to the agent.")}
            </>
          )}
        </div>
      ) : !card ? (
        <div className="stack-empty">{tr("Every card is decided. The agent works on them; their state shows in the overview.")}</div>
      ) : (
        <div className="dock-body">
          <div className="stack-kicker">
            <span className="stack-id">{card.id}</span>
            {decidedView && <StateBadge c={card} />}
          </div>
          {card.state === "back" && card.note && <div className="stack-banner back">↩ {tr("Came back")}: {card.note}</div>}
          {card.changed && waitingCard(card) && <div className="stack-banner changed">↻ {tr("Changed by the agent")}{card.changed.why ? `: ${card.changed.why}` : ""}</div>}
          {blocked.length > 0 && <div className="stack-banner wait">⏸ {tr("Waits for {ids}. You can still decide it now.", { ids: blocked.join(", ") })}</div>}
          {askingCard(card) && <div className="stack-banner asking">? {tr("Your question is with the agent. The answer shows here; decide the other cards meanwhile.")}</div>}
          {info && card.id !== info.card && <div className="stack-banner info">{info.text}</div>}
          {error && <div className="stack-banner error">{error}</div>}
          <Md text={card.question} className="dock-q" card />
          {card.context && (
            <div className="dock-text dock-ctx">
              <Md text={card.context} />
            </div>
          )}
          {!!card.media?.length && <MediaList paths={card.media} captions={card.captions} />}
          <LinkChips links={card.links} />
          <QuestionThread qa={card.qa} option={null} />
          {asking === "card" && <AskField emptyOk={false} placeholder={tr("Your question on this card. ↵ sends")} onSend={(text) => void ask(text)} onClose={() => setAsking(null)} />}
          {!!card.items?.length && (
            <div className="stack-items">
              {card.items.map((it, i) => {
                const href = safeHref(it.url);
                return (
                <label key={it.label + i} className="stack-item">
                  <Checkbox checked={!leftOut.includes(i)} disabled={!waitingCard(card)} onCheckedChange={(on) => setLeftOut((l) => (on === true ? l.filter((x) => x !== i) : [...l, i]))} />
                  {href ? (
                    <a href={href} target="_blank" rel="noreferrer">
                      {it.label}
                    </a>
                  ) : (
                    it.label
                  )}
                </label>
                );
              })}
            </div>
          )}
          {plain && (
            <div className="stack-plain">
              {card.explain ? (
                <>
                  <div className="stack-plain-h">{tr("In plain words")}</div>
                  <Md text={card.explain} />
                </>
              ) : (
                <div className="stack-plain-h">{tr("The agent wrote no plain words for this card.")}</div>
              )}
              {!!card.risks?.length && (
                <>
                  <div className="stack-plain-h">{tr("Risks")}</div>
                  <ul>
                    {card.risks.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
          {decidedView ? (
            <div className="stack-decided">
              <div>
                {card.decision ? tr("Your answer: {label}", { label: card.decision.label }) : tr(STATE_WORD[card.state])}
                {card.decision?.note ? ` · ${card.decision.note}` : ""}
              </div>
              {card.note && <div className="stack-note">{card.note}</div>}
              {card.link && <LinkChips links={[card.link]} />}
              {undoKind(card) && (
                <Button size="sm" variant="outline" disabled={!can} onClick={() => void undo()} tip={undoKind(card) === "undo" ? tr("The card waits for you again") : tr("Asks the agent to take it back")}>
                  {undoKind(card) === "undo" ? tr("Change answer") : tr("Ask to undo")}
                </Button>
              )}
            </div>
          ) : (
            <div className="dock-opts">
              {card.options.map((o, k) => (
                <Fragment key={o.label + k}>
                <div className="dock-opt-wrap">
                  {/* design-lint: allow the same option button as the question card's (Dock.tsx), shared look in dock-opt */}
                  <button
                    type="button"
                    className={`dock-opt${k === 0 ? " first" : ""}`}
                    disabled={!can}
                    onClick={() => void pick(k)}
                    aria-keyshortcuts={ariaKeys(k < 9 && k + 1)}
                  >
                    {k < 9 && <Kbd hint>{k + 1}</Kbd>}
                    <span className="opt-text">
                      <span className="opt-label">{note.trim() ? tr("{label} + note", { label: o.label }) : o.label}</span>
                      {o.description && <span className="opt-desc">{o.description}</span>}
                    </span>
                    {k === 0 && !/recommend/i.test(o.label) && <span className="dock-rec">{tr("Recommended")}</span>}
                  </button>
                  <ExplainBtn n={k + 1} keys what="option" asked={!!card.qa?.some((q) => q.option === k)} onExplain={() => setAsking((a) => (a === k ? null : k))} />
                </div>
                {asking === k && <AskField onSend={(text) => void ask(text, k)} onClose={() => setAsking(null)} />}
                <QuestionThread qa={card.qa} option={k} />
                </Fragment>
              ))}
            </div>
          )}
          {!decidedView && noteOpen && (
            <Textarea className="stack-note-field" rows={2} value={note} autoFocus placeholder={tr("A note with your pick (optional)")} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.currentTarget.blur(), e.stopPropagation())} />
          )}
        </div>
      )}
      {!overview && card && !finishing && (
        <div className="stack-foot">
          <Button size="sm" variant="ghost" onClick={() => setPlain((v) => !v)} kbd="W" tip={tr("What it means, in plain words, and the risks")}>
            {plain ? tr("Hide plain words") : tr("Plain words")}
          </Button>
          <Button size="sm" variant="ghost" onClick={askCard} kbd="Q" tip={tr("Ask the agent about this card; the answer shows in it, and you go on with the next card")}>
            {tr("Ask")}
          </Button>
          <Button size="sm" variant="ghost" onClick={skip} kbd="S" tip={tr("Decide it later; it comes again at the end")}>
            {tr("Skip")}
          </Button>
          <Button size="sm" variant="ghost" onClick={back} kbd="←" tip={tr("The card before (also decided ones, to change them)")}>
            {tr("Back")}
          </Button>
          {!decidedView && !noteOpen && (
            <Button size="sm" variant="ghost" onClick={() => setNoteOpen(true)} tip={tr("Add a note to your pick")}>
              {tr("Note")}
            </Button>
          )}
          <span className="stack-foot-hint">{tr("Z undoes your last pick")}</span>
        </div>
      )}
    </div>
  );
}

/** One small square per card, in the stack's order: its state, the card on screen ringed. A click shows that card. */
function Dots({ stack, current, onGo }: { stack: StackEv; current: string | null; onGo: (id: string) => void }) {
  const tr = useT();
  return (
    <div className="stack-dots" role="list" aria-label={tr("Cards")}>
      {shownCards(stack).map((c) => (
        // design-lint: allow a tiny square per card, a whole-row button would not fit 50 of them
        <button key={c.id} type="button" role="listitem" className={`stack-dot ${c.state}${askingCard(c) ? " asking" : ""}${c.id === current ? " cur" : ""}`} onClick={() => onGo(c.id)} data-tip={`${c.id} · ${tr(STATE_WORD[c.state])}`} aria-label={`${c.id}: ${tr(STATE_WORD[c.state])}`} />
      ))}
    </div>
  );
}

/** Every card with its state and answer: the overview (B) and, folded in the chat, the summary at the end. */
export function Overview({ stack, onGo }: { stack: StackEv; onGo?: (id: string) => void }) {
  const tr = useT();
  return (
    <div className="stack-overview">
      <table>
        <thead>
          <tr>
            <th>{tr("State")}</th>
            <th>{tr("Card")}</th>
            <th>{tr("Answer")}</th>
          </tr>
        </thead>
        <tbody>
          {stack.cards.map((c) => (
            <tr key={c.id} onClick={onGo && c.state !== "withdrawn" ? () => onGo(c.id) : undefined} className={onGo && c.state !== "withdrawn" ? "go" : undefined}>
              <td>
                <StateBadge c={c} />
              </td>
              <td className="q">
                <span className="stack-id">{c.id}</span> {c.question}
                {c.note && <div className="stack-note">{c.note}</div>}
              </td>
              <td>{c.decision?.label ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The stack where it was put up in the chat: one line with the counts; a click shows every card. The card that waits
 *  is at the end of the chat (StackDock). */
export function StackRow({ stack }: { stack: StackEv }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="stack-row">
      {/* design-lint: allow a whole line that opens, like the folded past cards */}
      <button type="button" className="stack-row-line" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="stack-row-title">
          {tr("Decisions")} · {stack.title}
        </span>
        <span className="stack-row-counts">{stack.closed ? `${stackLine(stack)} · ${stack.closed}` : stackLine(stack)}</span>
      </button>
      {open && <Overview stack={stack} />}
    </div>
  );
}
