import { config } from "./config.js";

function normalizeName(name) {
  return String(name ?? "")
    .replace(/^(mr|mrs|ms|miss|dr)\.?\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function fromOptionList() {
  const list = config.projectLocked.from_options;
  return Array.isArray(list) ? list.map((n) => String(n).trim()).filter(Boolean) : [];
}

/** Option matching the project-locked default From (ignoring Mr./Ms.), else the first. */
export function defaultFromOption() {
  const options = fromOptionList();
  const want = normalizeName(config.projectLocked.from_name);
  return options.find((o) => normalizeName(o) === want) || options[0] || "";
}

export function fromChoices() {
  return { options: fromOptionList(), default: defaultFromOption() };
}

/**
 * Value printed in the memo's From field.
 * Blank → project default. The default option keeps the project-locked wording
 * (e.g. "Mr. Howard Chan"); other list entries print as listed.
 */
export function resolveFromName(requested) {
  const want = String(requested ?? "").trim();
  if (!want) return config.projectLocked.from_name;
  const options = fromOptionList();
  const hit = options.find((o) => o.toLowerCase() === want.toLowerCase());
  if (!hit) {
    throw new Error(`Invalid From "${want}" — choose one of: ${options.join(", ")}`);
  }
  return hit === defaultFromOption() ? config.projectLocked.from_name : hit;
}
