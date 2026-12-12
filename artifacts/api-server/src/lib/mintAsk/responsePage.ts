import { BRAND } from "./brand";
import {
  COLOR_OPTIONS, FIELD, NAMES_OPTIONS, QUESTION_KEYS, QUESTION_TITLE, answerLabel, dateBounds, escapeHtml as e, formatDate,
  parseAnswer, type ChoiceOption, type QuestionKey, type SampleOrder,
} from "./questions";

/**
 * Server-rendered customer pages. One-tap model: every answer button is a
 * POST that saves immediately. GET requests never write (safe for link
 * previews and mail scanners); the email's one-tap links land on a tiny
 * page that submits the POST automatically in a real, visible browser tab.
 */

type Current = Partial<Record<QuestionKey, { value: string; confirmedAt: Date }>>;

const B = BRAND;
const CSS = `
*{box-sizing:border-box}
body{margin:0;background:${B.paper};color:${B.black};font:16px/1.5 ${B.font};-webkit-text-size-adjust:100%}
.wrap{max-width:640px;margin:0 auto;padding:0 0 0;background:#fff;min-height:100vh;display:flex;flex-direction:column}
.test{background:${B.lavender};color:${B.black};font-size:13px;padding:8px 18px}
.top{background:#fff;padding:16px 18px 12px;display:flex;justify-content:space-between;align-items:center;gap:12px}
.top img{display:block;width:190px;height:auto}
.ref{font-size:12px;color:${B.muted};text-align:right;line-height:1.3}.ref b{display:block;color:${B.black};font-size:14px}
.stitch{margin:0 18px;border-top:2px dashed ${B.purple}}
main{padding:22px 18px 8px;flex:1}
h1{font-size:26px;line-height:1.2;margin:0 0 8px;font-weight:800}
.lead{color:${B.body};margin:0 0 18px}
.order{background:${B.greenTint};border-left:5px solid ${B.green};border-radius:14px;padding:12px 16px;font-size:14px;color:${B.body};margin-bottom:18px}
.order b{color:${B.black}}
.progress{margin:0 0 18px}.progress .lbl{display:flex;justify-content:space-between;font-size:13px;font-weight:600;color:${B.muted};margin-bottom:6px}
.track{height:10px;background:${B.line};border-radius:5px;overflow:hidden}.fill{height:100%;background:${B.green};border-radius:5px}
.got{background:${B.green};color:${B.black};border-radius:18px;padding:22px 20px;margin-bottom:18px;text-align:center}
.got .tick{width:54px;height:54px;border-radius:50%;background:#fff;color:${B.black};font-size:30px;line-height:54px;margin:0 auto 10px;font-weight:800;border:2px dashed ${B.purple}}
.got h2{margin:0;font-size:24px;font-weight:800}.got p{margin:6px 0 0;color:${B.black};font-size:15px}
.card{background:#fff;border:1px solid ${B.line};border-radius:16px;padding:16px;margin-bottom:14px;scroll-margin-top:12px}
.card.done{border-color:${B.green};box-shadow:inset 4px 0 0 ${B.green}}
.q{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${B.purple}}
.qt{font-size:19px;font-weight:800;margin:2px 0 4px}
.help{font-size:14px;color:${B.muted};margin:0 0 12px}
.chip{display:inline-block;font-size:12px;font-weight:700;border-radius:999px;padding:2px 9px;margin-left:6px;vertical-align:2px}
.chip.ok{background:${B.green};color:${B.black}}.chip.none{background:${B.lavenderTint};color:${B.muted}}
.opts{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
@media (max-width:480px){.opts{grid-template-columns:1fr}}
.opt{display:flex;align-items:center;gap:9px;width:100%;min-height:54px;border:2px solid ${B.black};border-radius:12px;padding:10px 12px;font:inherit;font-weight:700;background:#fff;color:${B.black};text-align:left;cursor:pointer}
.opt:hover{background:${B.greenTint}}
.opt:focus-visible{outline:3px solid ${B.purple};outline-offset:2px}
.opt small{display:block;font-weight:400;color:${B.muted};font-size:12px}
.opt.sel{border-color:${B.black};background:${B.green}}
.opt.sel small{color:${B.black}}
.opt .ck{margin-left:auto;color:${B.black};font-weight:800}
.sw{width:18px;height:18px;border-radius:50%;flex:none;border:1px solid}
.daterow{display:flex;gap:10px}@media (max-width:480px){.daterow{flex-direction:column}}
input[type=date]{flex:1;width:100%;font:inherit;font-size:17px;padding:12px;border:2px solid ${B.black};border-radius:12px;background:#fff;color:${B.black};min-height:54px}
.err{color:#b42318;font-size:14px;margin:8px 0 0}
.btn{display:block;width:100%;text-align:center;font:inherit;font-weight:800;font-size:16px;border-radius:12px;padding:15px;border:2px solid ${B.black};cursor:pointer;text-decoration:none}
.daterow .btn{width:auto;padding:0 22px;min-height:54px}
.primary{background:${B.green};color:${B.black}}.primary:hover{background:#6db33f}
.note{font-size:13px;color:${B.muted};text-align:center;margin:12px 0 0}
.rev{list-style:none;margin:0 0 16px;padding:0}
.rev li{background:#fff;border:1px solid ${B.green};border-radius:12px;padding:12px 16px;margin-bottom:10px}
.rev .k{font-size:13px;color:${B.muted}}.rev .v{font-weight:700;font-size:17px}
details{margin-top:6px}summary{cursor:pointer;font-weight:700;color:${B.black};padding:8px 0}
footer{background:${B.black};color:#e9e6ec;font-size:13px;padding:22px 18px;margin-top:24px}
footer .tag{color:${B.green};font-weight:800;font-size:18px;margin-bottom:6px}
footer a{color:#fff;text-decoration:underline}
footer .fine{color:#b9b4bf;font-size:12px;margin-top:8px}
.saving{text-align:center;padding:30px 0}
.spin{width:38px;height:38px;border:4px solid ${B.line};border-top-color:${B.green};border-radius:50%;margin:0 auto 14px;animation:s 0.8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}
`;

function shell(title: string, reference: string | null, body: string, extraHead = ""): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#ffffff">
<title>${e(title)} · Mint Printworks</title><style>${CSS}</style>${extraHead}</head><body><div class="wrap">
<div class="test"><b>INTERNAL TEST</b> · Mint Ask pilot · sample data only</div>
<div class="top"><img src="${B.logoUrl}" alt="Mint Printworks · Celebrating 15 years" width="190" height="${Math.round(190 * B.logoAspect)}">${reference ? `<div class="ref">Order<b>${e(reference)}</b></div>` : ""}</div><div class="stitch"></div>
<main>${body}</main>
<footer><div class="tag">${e(B.tagline)}</div>Prefer email? Just reply to our message with your answers. Questions? Call <a href="${B.phoneHref}">${B.phone}</a> or email <a href="mailto:${B.email}">${B.email}</a>.<div class="fine">This page is personal to you. Please don't share the link. · Mint Printworks · <a href="${B.siteUrl}" target="_blank" rel="noopener">${B.site}</a></div></footer>
</div></body></html>`;
}

export function messagePage(title: string, text: string): string {
  return shell(title, null, `<h1>${e(title)}</h1><p class="lead">${e(text)}</p>`);
}

function progress(current: Current): string {
  const n = QUESTION_KEYS.filter((k) => current[k]).length;
  return `<div class="progress"><div class="lbl"><span>${n === 3 ? "All 3 questions answered" : `${n} of 3 answered`}</span><span>${Math.round((n / 3) * 100)}%</span></div>
<div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${n}"><div class="fill" style="width:${(n / 3) * 100}%"></div></div></div>`;
}

function chip(key: QuestionKey, current: Current): string {
  return current[key] ? `<span class="chip ok">✓ Saved</span>` : `<span class="chip none">Not answered</span>`;
}

function optionButtons(action: string, key: QuestionKey, options: ChoiceOption[], current: Current): string {
  const chosen = current[key]?.value;
  return `<form method="post" action="${e(action)}"><input type="hidden" name="confirm" value="yes"><input type="hidden" name="source" value="page">
<div class="opts" role="group" aria-label="${e(QUESTION_TITLE[key])}">${options.map((o) => `<button class="opt${chosen === o.value ? " sel" : ""}" type="submit" name="${FIELD[key]}" value="${e(o.value)}"${chosen === o.value ? ' aria-pressed="true"' : ""}>
${o.swatch ? `<i class="sw" style="background:${o.swatch};border-color:${o.swatchBorder ?? o.swatch}"></i>` : ""}<span>${e(o.label)}${o.hint ? `<small>${e(o.hint)}</small>` : ""}</span>${chosen === o.value ? `<span class="ck">✓</span>` : ""}</button>`).join("")}</div></form>`;
}

export interface FormPageParams {
  action: string; answerAction: string; reference: string; sample: SampleOrder; current: Current;
  saved?: QuestionKey[]; via?: string | null; dateError?: string | null; rawDate?: string | null; now?: Date;
}

export function formPage(p: FormPageParams): string {
  const { current, sample } = p;
  const { min, max } = dateBounds(p.now);
  const answered = QUESTION_KEYS.filter((k) => current[k]).length;
  const allDone = answered === 3;
  const remaining = 3 - answered;

  let got = "";
  if (p.saved?.length) {
    const what = p.saved.map((k) => current[k] ? answerLabel(k, current[k]!.value) : null).filter(Boolean).join(" · ");
    const next = allDone ? "That's everything we need. Thank you!"
      : p.via === "tap" ? `You can close this tab and keep going from the email, or answer the ${remaining === 1 ? "last question" : `other ${remaining}`} right here.`
      : `${remaining} question${remaining === 1 ? "" : "s"} left.`;
    got = `<div class="got" role="status"><div class="tick">✓</div><h2>Got it${what ? `: ${e(what)}` : ""}</h2><p>${e(next)}</p></div>`;
  }

  const summary = allDone ? `<ul class="rev">${QUESTION_KEYS.map((k) => `<li><div class="k">${e(QUESTION_TITLE[k])}</div><div class="v">✓ ${e(answerLabel(k, current[k]!.value))}</div></li>`).join("")}</ul>` : "";
  const dateValue = p.dateError ? p.rawDate ?? "" : current.in_hand_date?.value ?? "";

  const cards = `
<section class="card${current.garment_color ? " done" : ""}" id="color"><div class="q">Question 1 of 3</div>
<div class="qt">Garment color ${chip("garment_color", current)}</div>
<p class="help">One color for all ${sample.quantity} shirts. Tap to choose.</p>${optionButtons(p.answerAction, "garment_color", COLOR_OPTIONS, current)}</section>
<section class="card${current.individual_names ? " done" : ""}" id="names"><div class="q">Question 2 of 3</div>
<div class="qt">Individual names on the back? ${chip("individual_names", current)}</div>
<p class="help">Personalized names are printed below the back design.</p>${optionButtons(p.answerAction, "individual_names", NAMES_OPTIONS, current)}</section>
<section class="card${current.in_hand_date ? " done" : ""}" id="date"><div class="q">Question 3 of 3</div>
<div class="qt">Required in-hand date ${chip("in_hand_date", current)}</div>
<p class="help">${current.in_hand_date ? `Saved: <b>${e(formatDate(current.in_hand_date.value))}</b>. ` : ""}The earliest date we can promise is <b>${e(formatDate(min))}</b>.</p>
<form method="post" action="${e(p.answerAction)}"><input type="hidden" name="confirm" value="yes"><input type="hidden" name="source" value="page">
<label for="date-input" style="position:absolute;left:-9999px">In-hand date</label>
<div class="daterow"><input id="date-input" type="date" name="${FIELD.in_hand_date}" min="${min}" max="${max}" value="${e(dateValue)}" required>
<button class="btn primary" type="submit">${current.in_hand_date ? "Update date" : "Save date"}</button></div>
${p.dateError ? `<p class="err">${e(p.dateError)}</p>` : ""}</form></section>
<p class="note">Each answer saves as soon as you tap it. Tap a different option any time to change it.</p>`;

  return shell("Your order decisions · Mint Printworks", p.reference, `${got}
${p.saved?.length ? "" : `<h1>${allDone ? "You're all set" : "Three quick decisions"}</h1>
<p class="lead">${allDone ? "Thanks! We have everything we need for your order." : "Tap an answer to save it. You can answer one now and come back later."}</p>`}
${progress(current)}${orderBox(sample)}${summary}
${allDone ? `<details><summary>Change an answer</summary>${cards}</details>` : cards}`);
}

function orderBox(s: SampleOrder): string {
  return `<div class="order"><b>${e(s.organization)}</b><br>${e(s.orderTitle)} · ${s.quantity} × ${e(s.garment)}<br>${e(s.decoration)}</div>`;
}

/**
 * Landing page for one-tap email links. GET must not write, so this page
 * submits the POST itself once it is open in a visible browser tab; a plain
 * button is the fallback when scripts are off.
 */
export function tapPage(p: { answerAction: string; reference: string; key: QuestionKey; value: string }): string {
  const label = answerLabel(p.key, p.value);
  const script = `<script>(function(){function go(){if(document.visibilityState!=="visible"||navigator.webdriver)return;var f=document.getElementById("tap");if(f&&!f.dataset.sent){f.dataset.sent="1";f.submit();}}
if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",function(){setTimeout(go,350)})}else{setTimeout(go,350)}
document.addEventListener("visibilitychange",function(){setTimeout(go,350)});})();</script>`;
  return shell("Saving your answer · Mint Printworks", p.reference, `<div class="saving"><div class="spin" aria-hidden="true"></div>
<h1>Saving your answer…</h1><p class="lead">${e(QUESTION_TITLE[p.key])}: <b>${e(label)}</b></p></div>
<form id="tap" method="post" action="${e(p.answerAction)}"><input type="hidden" name="confirm" value="yes"><input type="hidden" name="source" value="tap">
<input type="hidden" name="${FIELD[p.key]}" value="${e(p.value)}">
<button class="btn primary" type="submit">Save “${e(label)}”</button></form>
<p class="note">If this page doesn't continue on its own, tap the button above.</p>${script}`);
}

/** Read the three possible answers from a query string or form body. */
export function readSelection(src: Record<string, unknown>, now?: Date): { selection: Partial<Record<QuestionKey, string>>; rawDate?: string } {
  const selection: Partial<Record<QuestionKey, string>> = {};
  for (const k of QUESTION_KEYS) {
    const v = parseAnswer(k, src[FIELD[k]], now);
    if (v) selection[k] = v;
  }
  const raw = src[FIELD.in_hand_date];
  return { selection, rawDate: typeof raw === "string" ? raw : undefined };
}
