import type { AccountSummary } from "./accountSummary";

// Without commas accept only one clear street ending and a US city/state/ZIP.
// Do not turn a suite, alternative destination or second street into a city.
export function normalizeMailLine(line: string): string {
  const suffix =
    /\b(?:road|rd|street|st|drive|dr|avenue|ave|lane|ln|way|boulevard|blvd|court|ct|circle|terrace|parkway|pkwy|highway|hwy|place|pl|trail)\b\.?/gi;
  const end = /,?\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\.?$/i.exec(line);
  if (!end) return line;
  const body = line.slice(0, end.index);
  const start = body.search(
    /\b(?:P\.?\s*O\.?\s*Box\s+\d+|\d{1,7}\s+[A-Za-z])/i,
  );
  if (start < 0) return line;
  const streetCity = body.slice(start);
  const box = /^P\.?\s*O\.?\s*Box\s+\d+\.?/i.exec(streetCity);
  const endings = box ? [box] : [...streetCity.matchAll(suffix)];
  if (endings.length !== 1) return line;
  const split = endings[0].index! + endings[0][0].length;
  const town = streetCity.slice(split).replace(/^,?\s+/, "");
  if (
    !/^[a-z][a-z.'’-]*(?: [a-z][a-z.'’-]*){0,3}$/i.test(town) ||
    /\b(?:unit|suite|apt|or|instead|attn|care|building)\b/i.test(town)
  )
    return line;
  return `${body.slice(0, start + split).replace(/\.$/, "")}, ${town}, ${end[1]} ${end[2]}`;
}

// A standalone US mailing address in Account Summary Notes is a payee
// instruction. Require an explicit boundary between street and city; never
// split free text by guessing where a street or organization name ends.
function singleLinePayee(line: string): AccountSummary["profitCheck"] | null {
  line = normalizeMailLine(line);
  const address =
    /\bP\.?\s*O\.?\s*Box\b|\b\d{1,7}\s+[^,]+,\s*[^,]+,\s*[A-Z]{2}\s+\d{5}/i;
  if (!address.test(line) && !/\b\d{1,7}\s+.+\s+[A-Z]{2}\s+\d{5}\b/i.test(line))
    return null;
  const invalid = (problem: string) => ({
    payeeName: null,
    addressLines: [],
    mailTo: null,
    problem,
  });
  const match =
    /^(.+?)\s+(P\.?\s*O\.?\s*Box\s+\d+|\d{1,7}\s+[\w .'-]+)\s*[.,]\s+([A-Za-z][A-Za-z .'’-]*),\s*([a-z]{2})\s+(\d{5}(?:-\d{4})?)\.?$/i.exec(
      line,
    );
  if (!match)
    return invalid(
      "Check the one-line payee and mailing address in the Account Summary Notes.",
    );
  const name = match[1].replace(/,$/, "").trim();
  const city = match[3].trim();
  if (
    !/^[A-Z0-9][\p{L}\d &.,'’()/-]*$/u.test(name) ||
    !/[A-Za-z]/.test(name) ||
    /\b(ship|shipping|deliver|delivery|pickup|send|mail|payable|pay|check|instead|ignore|do not|address|or)\b/i.test(
      name,
    ) ||
    address.test(name) ||
    /\bP\.?\s*O\.?\s*Box\b/i.test(city)
  ) {
    return invalid(
      "The Account Summary mailing instructions need review before choosing a payee.",
    );
  }
  const street = match[2].replace(/^P\.?\s*O\.?\s*Box\s+/i, "PO Box ");
  const addressLines = [
    street,
    `${city}, ${match[4].toUpperCase()} ${match[5]}`,
  ];
  return {
    payeeName: name,
    addressLines,
    mailTo: addressLines.join(", "),
    problem: null,
  };
}

// Only consume a bounded block. A second address or a shipping instruction
// must not provide a missing piece of the first payee's mailing address.
export function readPayeeNotes(
  lines: string[],
  standaloneOnly = false,
): AccountSummary["profitCheck"] | null {
  const candidates: AccountSummary["profitCheck"][] = [];
  const bad = (problem: string) => ({
    payeeName: null,
    addressLines: [],
    mailTo: null,
    problem,
  });
  const nameLabel =
    /^(?:(?:check\s+)?payee|(?:make\s+)?checks?\s+(?:payable|made out)\s+to)\s*[:\-]?\s+/i;
  const mailLabel = /^mail\s+(?:check\s+)?to\s*:\s*/i;
  const street = /^(?:P\.?\s*O\.?\s+Box\s+\d+|\d{1,7}\s+[A-Za-z])/i;
  const city =
    /^([A-Za-z][A-Za-z .’'-]*?),?\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\.?$/i;
  const text = lines.map((x) => x.trim().replace(/\s+/g, " "));
  let previous = "";
  for (let i = 0; i < text.length; i++) {
    const raw = text[i];
    if (!raw) continue;
    const heading = previous;
    previous = raw;
    if (standaloneOnly && /:/.test(raw)) continue;
    const labeled = nameLabel.test(raw);
    if (
      !labeled &&
      /^(?:.*:\s*|.*\b(?:shipping|ship to|deliver to|pickup|bill to))$/i.test(
        heading,
      )
    ) {
      if (street.test(text[i + 1] ?? "") || singleLinePayee(raw) ||
          (/^[A-Z]{3,10}$/.test(raw) && text.slice(i+1,i+4).some(line => street.test(line))))
        candidates.push(
          bad("Verify the address under the unrecognized Notes heading."),
        );
      continue;
    }
    const name = raw
      .replace(nameLabel, "")
      .replace(/\s+mail (?:check )?to:\s*/i, " ");
    // A school-group abbreviation can stand alone above its mailing block.
    // Require corroborating initials so an unrelated heading cannot become a payee.
    if (/^[A-Z]{3,10}$/.test(name)) {
      let j = i + 1;
      while (j < text.length && !text[j]) j++;
      const organization = text[j] ?? "";
      const group = /^([A-Z][A-Za-z.'’-]*(?: [A-Za-z.'’-]+){0,5}) (?:School )?(PT[OAG])$/i.exec(organization);
      const town = text[j + 2]?.match(city);
      if (group && street.test(text[j + 1] ?? "") && town) {
        const initials = group[1].replace(/ School$/i, "").split(" ").map(word => word[0]).join("").toUpperCase();
        const suffix = group[2].toUpperCase();
        const mailing = singleLinePayee(`${organization} ${text[j + 1]}, ${town[1]}, ${town[2]} ${town[3]}`);
        if (mailing?.payeeName === organization && mailing.mailTo &&
            [suffix + initials, "PT" + initials, initials + suffix].includes(name)) {
          const addressLines = [organization, ...mailing.addressLines];
          candidates.push({ payeeName: name, addressLines, mailTo: addressLines.join(", "), problem: null });
        } else {
          candidates.push(bad("Verify the payee abbreviation and school mailing instructions in Notes."));
        }
        i = j + 2;
        previous = text[i];
        continue;
      }
    }
    let result = singleLinePayee(name);
    if (
      !result &&
      /\s\d{1,7}\s+[a-z]/i.test(name) &&
      city.test(text[i + 1] ?? "")
    ) {
      result = singleLinePayee(`${name} ${text[i + 1]}`);
      if (result) i++;
    }
    if (
      !result?.mailTo &&
      !street.test(name) &&
      !name.includes(":") &&
      name.length <= 100
    ) {
      let j = i + 1;
      if (labeled) while (j < text.length && !text[j]) j++;
      const next = text[j] ?? "";
      const address = next.replace(mailLabel, "");
      if (street.test(address) && (!mailLabel.test(next) || labeled)) {
        let line = address;
        const cityPart = text[j + 1]?.match(city);
        if (cityPart) {
          line =
            address.replace(/[.,]$/, "") +
            `, ${cityPart[1]}, ${cityPart[2]} ${cityPart[3]}`;
          j++;
        }
        result = singleLinePayee(`${name} ${line}`);
        if (result) i = j;
      }
    }
    if (result) {
      candidates.push(result);
      previous = text[i];
    } else if (labeled || (!standaloneOnly && mailLabel.test(raw)))
      candidates.push(bad("Incomplete payee or mailing address in Notes."));
  }
  if (candidates.length > 1)
    return bad(
      "Multiple mailing instructions in Notes. Confirm the payee before proceeding.",
    );
  return candidates[0] ?? null;
}
