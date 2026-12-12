/**
 * Mint Printworks brand tokens for Mint Ask (emails + answer pages), from the
 * Mint Brand Book (April 2026).
 *
 * - Primary colors: Mint green (Pantone 7488 C) #7CC24D, Black #000000,
 *   Purple (Pantone Purple C) #9E4A95. Secondary: Teal #2BAEAE,
 *   Navy #546290, Lavender #D5C3DF, Coral #EC6B4D.
 * - Fonts: KG Happy is for large graphic headlines only (not available in
 *   email, so not used). Mollen is the body/subheading face; email clients
 *   rarely load web fonts, so it falls back to similar geometric sans fonts.
 * - Logo: 15th-anniversary lockup, to be used April 2026 through April 2027.
 *   It's hosted on mintprintworks.com (the same image as the staff email
 *   signature). After April 2027, switch to the primary logo.
 * - Contact details and the tagline come from the brand book.
 *
 * Mint green is light, so text on it is black (white on green fails contrast).
 */
export const BRAND = {
  green: "#7CC24D",
  greenTint: "#EEF7E6",
  greenDeep: "#3F7A1C", // darkened Mint green for small text on white
  black: "#000000",
  ink: "#1E1E1E",
  purple: "#9E4A95",
  lavender: "#D5C3DF",
  lavenderTint: "#F5EFF8",
  navy: "#546290",
  coral: "#EC6B4D",
  paper: "#F6F5F2",
  line: "#E3E0E6",
  muted: "#5E5A63",
  body: "#2E2B31",
  font: "Mollen,'Avenir Next',Avenir,'Century Gothic','Segoe UI',Helvetica,Arial,sans-serif",
  logoUrl: "https://mintprintworks.com/wp-content/uploads/2026/05/Mint-15yr.png",
  logoAspect: 834 / 2000,
  tagline: "Look fresh. Be happy.",
  phone: "(603) 718-1100",
  phoneHref: "tel:+16037181100",
  site: "mintprintworks.com",
  siteUrl: "https://mintprintworks.com",
  email: "info@mintprintworks.com",
  address: "125 Northeast Boulevard, Suite 3, Nashua, NH 03062",
} as const;
