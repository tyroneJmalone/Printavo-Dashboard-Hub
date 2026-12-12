import {
  COLOR_OPTIONS, FIELD, NAMES_OPTIONS, QUESTION_KEYS, QUESTION_TITLE, answerLabel, dateBounds, dateProblem, escapeHtml as e, formatDate,
  parseAnswer, type QuestionKey, type SampleOrder,
} from "./questions";

/**
 * Server-rendered customer response page. Works without JavaScript:
 * selections travel in GET query strings (no side effects), and the only
 * write is an explicit POST from the "Confirm" button on the review step.
 */

type Current = Partial<Record<QuestionKey, { value: string; confirmedAt: Date }>>;
type Selection = Partial<Record<QuestionKey, string>>;

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#f3f6f4;color:#0f1f1a;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:640px;margin:0 auto;padding:0 0 40px}
.test{background:#fff7d6;color:#6b5300;font-size:13px;padding:9px 18px;border-bottom:1px solid #f0e2a8}
.top{background:#0f1f1a;color:#fff;padding:18px 20px;display:flex;justify-content:space-between;align-items:center}
.brand{font-weight:800;font-size:19px;letter-spacing:.02em}.brand span{color:#5fe0ad}
.ref{font-size:12px;color:#a8c2b8}
.bar{height:4px;background:#0e9f6e}
main{padding:22px 18px 0}
h1{font-size:24px;line-height:1.25;margin:0 0 6px}
.lead{color:#33443d;margin:0 0 18px}
.order{background:#fff;border:1px solid #dfe6e2;border-radius:12px;padding:12px 16px;font-size:14px;color:#33443d;margin-bottom:18px}
.order b{color:#0f1f1a}
.progress{margin:0 0 18px}.progress .lbl{display:flex;justify-content:space-between;font-size:13px;color:#5b6b64;margin-bottom:6px}
.track{height:8px;background:#dfe6e2;border-radius:4px;overflow:hidden}.fill{height:100%;background:#0e9f6e;border-radius:4px}
.card{background:#fff;border:1px solid #dfe6e2;border-radius:14px;padding:16px;margin-bottom:14px;scroll-margin-top:12px}
.card.focus{border-color:#0e9f6e;box-shadow:0 0 0 3px rgba(14,159,110,.15)}
.q{font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#0b7a55}
.qt{font-size:18px;font-weight:700;margin:2px 0 4px}
.help{font-size:14px;color:#5b6b64;margin:0 0 12px}
.chip{display:inline-block;font-size:12px;font-weight:600;border-radius:999px;padding:2px 9px;margin-left:6px;vertical-align:2px}
.chip.ok{background:#e3f6ee;color:#0b7a55}.chip.new{background:#fff1d6;color:#8a5a00}.chip.none{background:#eef1ef;color:#5b6b64}
.opts{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
@media (max-width:480px){.opts{grid-template-columns:1fr}}
.opt{position:relative;display:block;cursor:pointer}
.opt input{position:absolute;opacity:0;width:1px;height:1px}
.opt span{display:flex;align-items:center;gap:9px;min-height:52px;border:1.5px solid #c9d4ce;border-radius:10px;padding:10px 12px;font-weight:600;background:#fff}
.opt small{display:block;font-weight:400;color:#5b6b64;font-size:12px}
.opt input:checked+span{border-color:#0e9f6e;background:#effaf5;box-shadow:inset 0 0 0 1px #0e9f6e}
.opt input:focus-visible+span{outline:3px solid rgba(14,159,110,.35);outline-offset:2px}
.sw{width:18px;height:18px;border-radius:50%;flex:none;border:1px solid}
input[type=date]{width:100%;font:inherit;font-size:17px;padding:12px;border:1.5px solid #c9d4ce;border-radius:10px;background:#fff;color:#0f1f1a;min-height:52px}
.err{color:#b42318;font-size:14px;margin:8px 0 0}
.btn{display:block;width:100%;text-align:center;font:inherit;font-weight:700;font-size:16px;border-radius:12px;padding:15px;border:0;cursor:pointer;text-decoration:none}
.primary{background:#0e9f6e;color:#fff}.primary:hover{background:#0b7a55}
.ghost{background:#fff;color:#0f1f1a;border:1.5px solid #c9d4ce;margin-top:10px}
.note{font-size:13px;color:#5b6b64;text-align:center;margin:12px 0 0}
.banner{border-radius:12px;padding:14px 16px;margin-bottom:16px;font-size:15px}
.banner.ok{background:#e3f6ee;color:#0b5a40;border:1px solid #b5e6d1}
.banner.warn{background:#fff1d6;color:#6b4700;border:1px solid #f3d899}
.rev{list-style:none;margin:0 0 16px;padding:0}
.rev li{background:#fff;border:1px solid #dfe6e2;border-radius:12px;padding:12px 16px;margin-bottom:10px}
.rev .k{font-size:13px;color:#5b6b64}.rev .v{font-weight:700;font-size:17px}
.rev .was{font-size:13px;color:#8a5a00}
details{margin-top:6px}summary{cursor:pointer;font-weight:600;color:#0b7a55;padding:8px 0}
footer{color:#5b6b64;font-size:12px;text-align:center;padding:24px 18px 0}
`;

function shell(title: string, reference: string | null, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${e(title)}</title><style>${CSS}</style></head><body><div class="wrap">
<div class="test"><b>INTERNAL TEST</b> · Mint Ask pilot · synthetic sample data only</div>
<div class="top"><div class="brand">Mint<span> Printworks</span></div>${reference ? `<div class="ref">Order ${e(reference)}</div>` : ""}</div><div class="bar"></div>
<main>${body}</main>
<footer>Mint Printworks · Custom apparel &amp; decoration<br>This page is personal to you. Please don't share the link.</footer>
</div></body></html>`;
}

export function messagePage(title: string, text: string): string {
  return shell(title, null, `<h1>${e(title)}</h1><p class="lead">${e(text)}</p>`);
}

function progress(current: Current): string {
  const n = QUESTION_KEYS.filter((k) => current[k]).length;
  return `<div class="progress"><div class="lbl"><span>${n === 3 ? "All questions answered" : `${n} of 3 answered`}</span><span>${Math.round((n / 3) * 100)}%</span></div>
<div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${n}"><div class="fill" style="width:${(n / 3) * 100}%"></div></div></div>`;
}

function orderBox(s: SampleOrder): string {
  return `<div class="order"><b>${e(s.organization)}</b><br>${e(s.orderTitle)} · ${s.quantity} × ${e(s.garment)}<br>${e(s.decoration)}</div>`;
}

function statusChip(key: QuestionKey, current: Current, selected: string | undefined): string {
  const c = current[key];
  if (selected && c && selected !== c.value) return `<span class="chip new">Changed, not confirmed</span>`;
  if (c) return `<span class="chip ok">✓ Confirmed</span>`;
  if (selected) return `<span class="chip new">Not confirmed yet</span>`;
  return `<span class="chip none">Not answered</span>`;
}

function radios(name: string, options: typeof COLOR_OPTIONS, selected: string | undefined): string {
  return `<div class="opts" role="radiogroup">${options.map((o) => `<label class="opt"><input type="radio" name="${name}" value="${e(o.value)}"${selected === o.value ? " checked" : ""}>
<span>${o.swatch ? `<i class="sw" style="background:${o.swatch};border-color:${o.swatchBorder ?? o.swatch}"></i>` : ""}<span style="display:block;border:0;padding:0;min-height:0;background:none;box-shadow:none">${e(o.label)}${o.hint ? `<small>${e(o.hint)}</small>` : ""}</span></span></label>`).join("")}</div>`;
}

export function formPage(p: { action: string; reference: string; sample: SampleOrder; current: Current; selection: Selection; rawDate?: string; focus?: string | null; saved?: QuestionKey[]; now?: Date }): string {
  const { current, selection: sel, sample } = p;
  const { min, max } = dateBounds(p.now);
  const answered = QUESTION_KEYS.filter((k) => current[k]).length;
  const hasPending = QUESTION_KEYS.some((k) => sel[k] && sel[k] !== current[k]?.value);
  const pick = (k: QuestionKey) => sel[k] ?? current[k]?.value;
  const dateErr = dateProblem(p.rawDate, p.now);
  const focus = p.focus ?? (sel.garment_color ? "color" : sel.individual_names ? "names" : null);

  let banner = "";
  if (p.saved) {
    banner = p.saved.length
      ? `<div class="banner ok" role="status"><b>Thank you, your ${p.saved.length === 1 ? "answer is" : `${p.saved.length} answers are`} confirmed.</b> ${answered === 3 ? "That's everything we needed." : `${3 - answered} question${3 - answered === 1 ? "" : "s"} left. Answer now or come back to this link later.`}</div>`
      : `<div class="banner ok" role="status">Your answers were already up to date; nothing changed.</div>`;
  } else if (answered > 0 && !hasPending) {
    banner = `<div class="banner ok">Welcome back. ${answered === 3 ? "All three answers are confirmed. You can still change one below." : `You've confirmed ${answered} of 3. Pick up where you left off.`}</div>`;
  }

  const allDone = answered === 3 && !hasPending;
  const summary = allDone ? `<ul class="rev">${QUESTION_KEYS.map((k) => `<li><div class="k">${e(QUESTION_TITLE[k])}</div><div class="v">${e(answerLabel(k, current[k]!.value))}</div></li>`).join("")}</ul>` : "";

  const form = `<form method="get" action="${e(p.action)}" novalidate>
<input type="hidden" name="step" value="review">
<section class="card${focus === "color" ? " focus" : ""}" id="color"><div class="q">Question 1 of 3</div>
<div class="qt">Garment color ${statusChip("garment_color", current, sel.garment_color)}</div>
<p class="help">One color for all ${sample.quantity} shirts.</p>${radios(FIELD.garment_color, COLOR_OPTIONS, pick("garment_color"))}</section>
<section class="card${focus === "names" ? " focus" : ""}" id="names"><div class="q">Question 2 of 3</div>
<div class="qt">Individual names on the back? ${statusChip("individual_names", current, sel.individual_names)}</div>
<p class="help">Personalized names are printed below the back design.</p>${radios(FIELD.individual_names, NAMES_OPTIONS, pick("individual_names"))}</section>
<section class="card${focus === "date" ? " focus" : ""}" id="date"><div class="q">Question 3 of 3</div>
<div class="qt">Required in-hand date ${statusChip("in_hand_date", current, sel.in_hand_date)}</div>
<p class="help">The earliest date we can promise is <b>${e(formatDate(min))}</b>.</p>
<label for="date-input" style="position:absolute;left:-9999px">In-hand date</label>
<input id="date-input" type="date" name="${FIELD.in_hand_date}" min="${min}" max="${max}" value="${e(dateErr ? p.rawDate ?? "" : pick("in_hand_date") ?? "")}">
${dateErr ? `<p class="err">${e(dateErr)}</p>` : ""}</section>
<button class="btn primary" type="submit">Review my answers</button>
<p class="note">Nothing is saved until you review and press <b>Confirm</b>. You can answer just one question now.</p>
</form>`;

  return shell("Your order decisions · Mint Printworks", p.reference, `<h1>${allDone ? "You're all set" : "Three quick decisions"}</h1>
<p class="lead">${allDone ? "Thanks! We have everything we need for your order." : "Choose your answers, review them, then confirm. You can change anything before confirming."}</p>
${banner}${progress(current)}${orderBox(sample)}${summary}
${allDone ? `<details><summary>Change an answer</summary>${form}</details>` : form}`);
}

export function reviewPage(p: { action: string; confirmAction: string; reference: string; sample: SampleOrder; current: Current; selection: Selection; rawDate?: string; now?: Date }): string {
  const { current, selection: sel } = p;
  const dateErr = dateProblem(p.rawDate, p.now);
  const changes = QUESTION_KEYS.filter((k) => sel[k] && sel[k] !== current[k]?.value);
  const back = new URLSearchParams();
  for (const k of QUESTION_KEYS) if (sel[k]) back.set(FIELD[k], sel[k]!);
  if (dateErr && p.rawDate) back.set(FIELD.in_hand_date, p.rawDate);
  const backHref = `${p.action}${back.size ? `?${back}` : ""}`;

  const items = QUESTION_KEYS.map((k) => {
    const c = current[k];
    const s = sel[k];
    let v: string; let note = "";
    if (s && s !== c?.value) { v = answerLabel(k, s); if (c) note = `<div class="was">Changes your confirmed answer: ${e(answerLabel(k, c.value))}</div>`; }
    else if (c) { v = answerLabel(k, c.value); note = `<div class="k">Already confirmed, no change</div>`; }
    else { v = "Not answered yet"; note = k === "in_hand_date" && dateErr ? `<div class="was">${e(dateErr)}</div>` : `<div class="k">You can answer this later</div>`; }
    return `<li><div class="k">${e(QUESTION_TITLE[k])}</div><div class="v"${!s && !c ? ' style="color:#5b6b64;font-weight:600"' : ""}>${e(v)}</div>${note}</li>`;
  }).join("");

  const hidden = changes.map((k) => `<input type="hidden" name="${FIELD[k]}" value="${e(sel[k]!)}">`).join("");
  const action = changes.length
    ? `<form method="post" action="${e(p.confirmAction)}">${hidden}<input type="hidden" name="confirm" value="yes">
<button class="btn primary" type="submit">Confirm ${changes.length === 1 ? "this answer" : `these ${changes.length} answers`}</button></form>
<a class="btn ghost" href="${e(backHref)}">Change answers</a>
<p class="note">Pressing Confirm sends your ${changes.length === 1 ? "answer" : "answers"} to Mint Printworks.</p>`
    : `<div class="banner warn">There's nothing new to confirm yet. Go back and choose at least one answer.</div><a class="btn primary" href="${e(backHref)}">Back to the questions</a>`;

  return shell("Review your answers · Mint Printworks", p.reference, `<h1>Review your answers</h1>
<p class="lead">Check everything below, then confirm.</p>${progress(current)}<ul class="rev">${items}</ul>${action}`);
}

/** Read the three possible answers from a query string or form body. */
export function readSelection(src: Record<string, unknown>, now?: Date): { selection: Selection; rawDate?: string } {
  const selection: Selection = {};
  for (const k of QUESTION_KEYS) {
    const v = parseAnswer(k, src[FIELD[k]], now);
    if (v) selection[k] = v;
  }
  const raw = src[FIELD.in_hand_date];
  return { selection, rawDate: typeof raw === "string" ? raw : undefined };
}
