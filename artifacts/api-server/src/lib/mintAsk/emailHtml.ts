import { COLOR_OPTIONS, NAMES_OPTIONS, addDays, dateBounds, escapeHtml as e, formatDate, type SampleOrder } from "./questions";

/**
 * Email-safe HTML for the Mint Ask test email: table layout, inline styles,
 * bulletproof (table-cell) buttons with real https links, a single <style>
 * block only for progressive mobile stacking. No Markdown, no mailto links,
 * no images (so nothing breaks when images are blocked).
 */

export const INK = "#0f1f1a";
export const MINT = "#0e9f6e";
export const MINT_DARK = "#0b7a55";
export const PAPER = "#f3f6f4";
export const LINE = "#dfe6e2";
export const MUTED = "#5b6b64";
export const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export function button(href: string, inner: string, opts: { primary?: boolean } = {}): string {
  const bg = opts.primary ? MINT : "#ffffff";
  const border = opts.primary ? MINT : "#c9d4ce";
  const color = opts.primary ? "#ffffff" : INK;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:separate;">
<tr><td align="center" bgcolor="${bg}" style="background:${bg};border:1px solid ${border};border-radius:10px;mso-padding-alt:14px 12px;">
<a href="${e(href)}" target="_blank" style="display:block;padding:14px 12px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:${color};text-decoration:none;border-radius:10px;">${inner}</a>
</td></tr></table>`;
}

function swatch(color: string, border?: string): string {
  return `<span style="display:inline-block;width:14px;height:14px;border-radius:7px;background:${color};border:1px solid ${border ?? color};vertical-align:-2px;margin-right:8px;">&nbsp;</span>`;
}

function optionRow(cells: string[]): string {
  const w = Math.floor(100 / cells.length);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
${cells.map((c, i) => `<td class="stack" width="${w}%" valign="top" style="padding:${i === 0 ? "0 6px 0 0" : i === cells.length - 1 ? "0 0 0 6px" : "0 6px"};">${c}</td>`).join("\n")}
</tr></table>`;
}

export function questionCard(num: number, title: string, help: string, body: string): string {
  return `<tr><td style="padding:0 28px 18px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ${LINE};border-radius:12px;background:#ffffff;">
<tr><td style="padding:18px 18px 6px 18px;font-family:${FONT};">
<div style="font-size:12px;line-height:16px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${MINT_DARK};">Question ${num} of 3</div>
<div style="font-size:18px;line-height:24px;font-weight:700;color:${INK};margin-top:4px;">${title}</div>
<div style="font-size:14px;line-height:20px;color:${MUTED};margin-top:4px;">${help}</div>
</td></tr>
<tr><td style="padding:12px 18px 18px 18px;">${body}</td></tr>
</table></td></tr>`;
}

/** Shared branded frame for every Mint Ask email (test banner, header, footer). */
export function emailDocument(p: { subject: string; preheader: string; reference: string; content: string; footer: string }): string {
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${e(p.subject)}</title>
<style>
  @media only screen and (max-width:520px){
    .stack{display:block !important;width:100% !important;padding:0 0 10px 0 !important;}
    .px{padding-left:16px !important;padding-right:16px !important;}
    .h1{font-size:22px !important;line-height:28px !important;}
  }
  a{text-decoration:none;}
</style>
</head>
<body style="margin:0;padding:0;background:${PAPER};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${e(p.preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${PAPER}" style="background:${PAPER};">
<tr><td align="center" style="padding:20px 10px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid ${LINE};">

<tr><td bgcolor="#fff7d6" style="background:#fff7d6;padding:10px 28px;font-family:${FONT};font-size:12px;line-height:17px;color:#6b5300;border-bottom:1px solid #f0e2a8;" class="px">
<strong>INTERNAL TEST</strong> · Mint Ask pilot · synthetic sample data only. This is not a real order and no answer changes anything.
</td></tr>

<tr><td bgcolor="${INK}" style="background:${INK};padding:22px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
<td style="font-family:${FONT};font-size:20px;line-height:24px;font-weight:800;letter-spacing:.02em;color:#ffffff;">Mint<span style="color:#5fe0ad;">&nbsp;Printworks</span></td>
<td align="right" style="font-family:${FONT};font-size:12px;line-height:16px;color:#a8c2b8;">Order ${e(p.reference)}</td>
</tr></table>
</td></tr>
<tr><td height="4" bgcolor="${MINT}" style="background:${MINT};font-size:0;line-height:0;">&nbsp;</td></tr>

${p.content}
<tr><td bgcolor="${PAPER}" style="background:${PAPER};padding:18px 28px;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};border-top:1px solid ${LINE};" class="px">
<strong style="color:${INK};">Mint Printworks</strong> · Custom apparel &amp; decoration<br>
${p.footer}
</td></tr>

</table>
</td></tr></table>
</body></html>`;
}

export function buildEmail(params: { link: string; sample: SampleOrder; reference: string; expiresAt: Date; now?: Date }): { subject: string; html: string; preheader: string } {
  const { link, sample: s, reference } = params;
  const tap = (q: string) => `${link}/tap?${q}`;
  const { min } = dateBounds(params.now);
  const chipDates = [0, 14, 28].map((d) => addDays(min, d));
  const shortDate = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
  const expires = formatDate(params.expiresAt.toLocaleDateString("en-CA", { timeZone: "America/New_York" }));
  const subject = `[INTERNAL TEST] 3 quick decisions for your ${s.orderTitle} order`;
  const preheader = "Tap an answer to save it. Or just reply to this email. About a minute.";

  const colors = optionRow(COLOR_OPTIONS.map((o) => button(tap(`color=${o.value}`), `${swatch(o.swatch!, o.swatchBorder)}${e(o.label)}`)));
  const names = optionRow(NAMES_OPTIONS.map((o) => button(tap(`names=${o.value}`), e(o.label))));
  const date = `${optionRow(chipDates.map((d) => button(tap(`date=${d}`), e(shortDate(d)))))}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td style="padding-top:10px;">${button(`${link}#date`, "Pick a different date")}</td></tr></table>`;

  const html = emailDocument({
    subject, preheader, reference,
    footer: `This link is personal to you and expires ${e(expires)}. Please don't forward it.`,
    content: `
<tr><td style="padding:28px 28px 8px 28px;font-family:${FONT};" class="px">
<div class="h1" style="font-size:24px;line-height:30px;font-weight:800;color:${INK};">Hi ${e(s.contactFirstName)}, we just need three decisions</div>
<div style="font-size:15px;line-height:23px;color:#33443d;margin-top:10px;">Your <strong>${e(s.orderTitle)}</strong> are almost ready for production. <strong>Tap an answer below and it's saved</strong>. You'll see a quick "Got it" page, then you can come right back to this email. Changed your mind? Just tap a different answer.</div>
</td></tr>

<tr><td style="padding:14px 28px 20px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${PAPER}" style="background:${PAPER};border-radius:12px;">
<tr><td style="padding:14px 18px;font-family:${FONT};font-size:14px;line-height:21px;color:#33443d;">
<div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${MUTED};">Your order</div>
<div style="margin-top:4px;"><strong style="color:${INK};">${e(s.organization)}</strong></div>
<div>${s.quantity} × ${e(s.garment)}</div>
<div>${e(s.decoration)}</div>
</td></tr></table>
</td></tr>

${questionCard(1, "Garment color", "Which color should we order for all 48 shirts?".replace("48", String(s.quantity)), colors)}
${questionCard(2, "Individual names on the back?", "Personalized names are printed below the back design.", names)}
${questionCard(3, "Required in-hand date", `When do you need the shirts in hand? The earliest date we can promise is <strong>${e(formatDate(min))}</strong>.`, date)}

<tr><td style="padding:0 28px 18px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#effaf5" style="background:#effaf5;border:1px solid #b5e6d1;border-radius:12px;">
<tr><td style="padding:16px 18px;font-family:${FONT};font-size:14px;line-height:21px;color:#33443d;">
<div style="font-size:16px;font-weight:700;color:${INK};">Rather just reply?</div>
Hit reply and tell us in your own words, for example:<br>
<span style="display:inline-block;margin-top:6px;padding:8px 12px;background:#ffffff;border:1px solid #dfe6e2;border-radius:8px;color:${INK};font-style:italic;">&ldquo;Navy, yes to names, we need them by ${e(shortDate(chipDates[1]!))}.&rdquo;</span><br>
<span style="font-size:13px;color:${MUTED};">We'll record your answers and check with you if anything is unclear.</span>
</td></tr></table>
</td></tr>
<tr><td style="padding:0 28px 26px 28px;font-family:${FONT};font-size:13px;line-height:19px;color:${MUTED};text-align:center;" class="px">
Not sure yet? Answer one now and the rest later. <a href="${e(link)}" target="_blank" style="color:${MINT_DARK};font-weight:600;text-decoration:underline;">See all your answers</a>
</td></tr>

`,
  });
  return { subject, html, preheader };
}
