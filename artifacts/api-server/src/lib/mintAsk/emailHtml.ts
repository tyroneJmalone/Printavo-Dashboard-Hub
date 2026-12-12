import { BRAND } from "./brand";
import { COLOR_OPTIONS, NAMES_OPTIONS, addDays, dateBounds, escapeHtml as e, formatDate, type SampleOrder } from "./questions";

/**
 * Email-safe HTML for the Mint Ask test email: table layout, inline styles,
 * bulletproof (table-cell) buttons with real https links, a single <style>
 * block only for progressive mobile stacking. No Markdown, no mailto links,
 * one hosted logo image with alt text (layout holds when images are blocked).
 */

export const INK = BRAND.black;
export const MINT = BRAND.green;
export const MINT_DARK = BRAND.greenDeep;
export const PURPLE = BRAND.purple;
export const PAPER = BRAND.paper;
export const LINE = BRAND.line;
export const MUTED = BRAND.muted;
export const BODY = BRAND.body;
export const FONT = BRAND.font;

export function button(href: string, inner: string, opts: { primary?: boolean } = {}): string {
  const bg = opts.primary ? MINT : "#ffffff";
  const border = opts.primary ? MINT : INK;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:separate;">
<tr><td align="center" bgcolor="${bg}" style="background:${bg};border:2px solid ${border};border-radius:12px;mso-padding-alt:13px 12px;">
<a href="${e(href)}" target="_blank" style="display:block;padding:13px 12px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:700;color:${INK};text-decoration:none;border-radius:12px;">${inner}</a>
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

/** Small uppercase purple label, e.g. "Question 1 of 3". */
export function eyebrow(text: string): string {
  return `<div style="font-family:${FONT};font-size:12px;line-height:16px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${PURPLE};">${text}</div>`;
}

export function questionCard(num: number, title: string, help: string, body: string): string {
  return `<tr><td style="padding:0 28px 18px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ${LINE};border-radius:14px;background:#ffffff;">
<tr><td style="padding:18px 18px 6px 18px;font-family:${FONT};">
${eyebrow(`Question ${num} of 3`)}
<div style="font-size:19px;line-height:25px;font-weight:800;color:${INK};margin-top:4px;">${title}</div>
<div style="font-size:14px;line-height:20px;color:${MUTED};margin-top:4px;">${help}</div>
</td></tr>
<tr><td style="padding:12px 18px 18px 18px;">${body}</td></tr>
</table></td></tr>`;
}

/** Dashed purple "stitch" rule, echoing the stitched outline around the Mint logo. */
export function stitch(pad = "0 28px"): string {
  return `<tr><td style="padding:${pad};" class="px"><div style="border-top:2px dashed ${PURPLE};font-size:0;line-height:0;height:0;">&nbsp;</div></td></tr>`;
}

/** Shared branded frame for every Mint Ask email (test banner, logo header, footer). */
export function emailDocument(p: { subject: string; preheader: string; reference: string; content: string; footer: string; staff?: boolean }): string {
  const logoW = 240;
  const logoH = Math.round(logoW * BRAND.logoAspect);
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
    .h1{font-size:24px !important;line-height:30px !important;}
    .logo{width:180px !important;height:auto !important;}
    .hide-sm{display:none !important;}
  }
  a{text-decoration:none;}
</style>
</head>
<body style="margin:0;padding:0;background:${PAPER};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${e(p.preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${PAPER}" style="background:${PAPER};">
<tr><td align="center" style="padding:20px 10px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid ${LINE};">

<tr><td bgcolor="${BRAND.lavender}" style="background:${BRAND.lavender};padding:9px 28px;font-family:${FONT};font-size:12px;line-height:17px;color:${INK};" class="px">
<strong>INTERNAL TEST</strong> · Mint Ask pilot · sample data only. Not a real order. No answer changes anything.
</td></tr>

<tr><td bgcolor="#ffffff" style="background:#ffffff;padding:22px 28px 16px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
<td valign="middle"><a href="${BRAND.siteUrl}" target="_blank" style="text-decoration:none;"><img class="logo" src="${BRAND.logoUrl}" width="${logoW}" height="${logoH}" alt="Mint Printworks · Celebrating 15 years" style="display:block;border:0;outline:none;width:${logoW}px;height:${logoH}px;font-family:${FONT};font-size:20px;font-weight:800;color:${INK};"></a></td>
<td valign="middle" align="right" style="font-family:${FONT};font-size:12px;line-height:16px;color:${MUTED};">Order<br><strong style="font-size:14px;color:${INK};">${e(p.reference)}</strong></td>
</tr></table>
</td></tr>
${stitch("0 28px 4px 28px")}

${p.content}
<tr><td bgcolor="${INK}" style="background:${INK};padding:22px 28px;font-family:${FONT};font-size:13px;line-height:20px;color:#ffffff;" class="px">
<div style="font-size:18px;line-height:24px;font-weight:800;color:${MINT};">${e(BRAND.tagline)}</div>
${p.staff ? "" : `<div style="margin-top:6px;color:#e9e6ec;">Questions? Just reply, call <a href="${BRAND.phoneHref}" style="color:#ffffff;text-decoration:underline;">${BRAND.phone}</a>, or email <a href="mailto:${BRAND.email}" style="color:#ffffff;text-decoration:underline;">${BRAND.email}</a>.</div>`}
<div style="margin-top:10px;font-size:12px;line-height:18px;color:#b9b4bf;">${p.footer}</div>
<div style="margin-top:10px;font-size:12px;line-height:18px;color:#b9b4bf;"><strong style="color:#ffffff;">Mint Printworks</strong> · <a href="${BRAND.siteUrl}" target="_blank" style="color:#b9b4bf;text-decoration:underline;">${BRAND.site}</a></div>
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
<div class="h1" style="font-size:24px;line-height:30px;font-weight:800;color:${INK};">Hi ${e(s.contactFirstName)}, three quick picks and we&rsquo;re ready to print</div>
<div style="font-size:15px;line-height:23px;color:${BODY};margin-top:10px;">Your <strong>${e(s.orderTitle)}</strong> are almost ready for production. We just want to get the details right. <strong>Tap an answer below and it&rsquo;s saved.</strong> You&rsquo;ll see a quick &ldquo;Got it&rdquo; page, then you can hop right back here. Changed your mind? Just tap a different answer.</div>
</td></tr>

<tr><td style="padding:14px 28px 20px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${BRAND.greenTint}" style="background:${BRAND.greenTint};border-radius:14px;border-left:5px solid ${MINT};">
<tr><td style="padding:14px 18px;font-family:${FONT};font-size:14px;line-height:21px;color:${BODY};">
<div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${MINT_DARK};">Your order</div>
<div style="margin-top:4px;"><strong style="color:${INK};">${e(s.organization)}</strong></div>
<div>${s.quantity} × ${e(s.garment)}</div>
<div>${e(s.decoration)}</div>
</td></tr></table>
</td></tr>

${questionCard(1, "Garment color", "Which color should we order for all 48 shirts?".replace("48", String(s.quantity)), colors)}
${questionCard(2, "Individual names on the back?", "Personalized names are printed below the back design.", names)}
${questionCard(3, "Required in-hand date", `When do you need the shirts in hand? The earliest date we can promise is <strong>${e(formatDate(min))}</strong>.`, date)}

<tr><td style="padding:0 28px 18px 28px;" class="px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${BRAND.lavenderTint}" style="background:${BRAND.lavenderTint};border:2px dashed ${PURPLE};border-radius:14px;">
<tr><td style="padding:16px 18px;font-family:${FONT};font-size:14px;line-height:21px;color:${BODY};">
<div style="font-size:17px;font-weight:800;color:${INK};">Rather just reply?</div>
Hit reply and tell us in your own words, for example:<br>
<span style="display:inline-block;margin-top:6px;padding:8px 12px;background:#ffffff;border:1px solid ${BRAND.lavender};border-radius:8px;color:${INK};font-style:italic;">&ldquo;Navy, yes to names, we need them by ${e(shortDate(chipDates[1]!))}.&rdquo;</span><br>
<span style="font-size:13px;color:${MUTED};">We&rsquo;ll record your answers and check with you if anything is unclear.</span>
</td></tr></table>
</td></tr>
<tr><td style="padding:0 28px 26px 28px;font-family:${FONT};font-size:13px;line-height:19px;color:${MUTED};text-align:center;" class="px">
Not sure yet? Answer one now and the rest later. <a href="${e(link)}" target="_blank" style="color:${INK};font-weight:700;text-decoration:underline;">See all your answers</a>
</td></tr>

`,
  });
  return { subject, html, preheader };
}
