/**
 * Form discovery and answering.
 *
 * Application forms differ from employer to employer, so the fields are
 * discovered generically: every visible control is described by its label
 * (explicit `<label for>`, `aria-label`, placeholder, or nearby text), whether
 * it is required, and what it offers (options for selects and radio groups).
 *
 * The label is what gets matched against the approved answers.
 */
import type { Frame, Page } from 'playwright';

export type FieldKind =
  | 'text'
  | 'email'
  | 'tel'
  | 'number'
  | 'url'
  | 'date'
  | 'search'
  | 'password'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'file'
  | 'textarea'
  | 'unknown';

export interface FormField {
  kind: FieldKind;
  /** The question as the employer wrote it. */
  label: string;
  required: boolean;
  /** The control's `name` attribute, when it has one. */
  name: string;
  id: string;
  /** Options for selects and radio groups. */
  options: string[];
  /** Current state for checkboxes. */
  checked?: boolean;
  /** Selector that addresses this control inside its frame. */
  selector: string;
  /** The frame the control lives in. */
  frame: Frame;
  /**
   * The individual controls of a radio or checkbox group. Each member keeps
   * its own selector, so the option that matches the answer is the one that
   * gets chosen — not the first one in the group.
   */
  members?: Array<{ label: string; selector: string; checked: boolean }>;
}

const FIELD_ATTRIBUTE = 'data-applier-field';

/** Discover every fillable control on the page. */
export async function collectFields(page: Page): Promise<FormField[]> {
  const fields: FormField[] = [];

  for (const frame of page.frames()) {
    const discovered = await frame
      .evaluate(
        (attribute: string) => {
          const clean = (value: string | null | undefined): string =>
            (value ?? '').replace(/\s+/g, ' ').trim();

          document.querySelectorAll(`[${attribute}]`).forEach((element) => {
            element.removeAttribute(attribute);
          });

          const labelFor = (element: Element): string => {
            const id = element.getAttribute('id');
            if (id) {
              const explicit = document.querySelector(`label[for="${CSS.escape(id)}"]`);
              if (explicit && clean(explicit.textContent)) return clean(explicit.textContent);
            }
            const aria = element.getAttribute('aria-label');
            if (aria && clean(aria)) return clean(aria);

            const labelledBy = element.getAttribute('aria-labelledby');
            if (labelledBy) {
              const text = labelledBy
                .split(/\s+/)
                .map((reference) => document.getElementById(reference)?.textContent ?? '')
                .filter(Boolean)
                .join(' ');
              if (clean(text)) return clean(text);
            }

            const closest = element.closest('label');
            if (closest && clean(closest.textContent)) return clean(closest.textContent);

            const placeholder = element.getAttribute('placeholder');
            if (placeholder && clean(placeholder)) return clean(placeholder);

            let sibling = element.previousElementSibling;
            for (let depth = 0; depth < 2 && sibling; depth += 1) {
              const text = clean(sibling.textContent);
              if (text && text.length < 140) return text;
              sibling = sibling.previousElementSibling;
            }

            const wrapper = element.parentElement;
            if (wrapper) {
              const text = clean(wrapper.textContent);
              if (text && text.length < 140) return text;
            }

            return clean(element.getAttribute('name'));
          };

          const isRequired = (element: Element, label: string): boolean => {
            const input = element as HTMLInputElement;
            if (input.required) return true;
            if (element.getAttribute('aria-required') === 'true') return true;
            return /[*]|\brequired\b/i.test(label);
          };

          const isChecked = (element: Element): boolean =>
            'checked' in element ? Boolean((element as HTMLInputElement).checked) : false;

          const isReadOnly = (element: Element): boolean =>
            'readOnly' in element ? Boolean((element as HTMLInputElement).readOnly) : false;

          const results: Array<{
            kind: string;
            label: string;
            required: boolean;
            name: string;
            id: string;
            options: string[];
            checked: boolean;
            index: number;
            selector: string;
            members?: Array<{ label: string; selector: string; checked: boolean }>;
          }> = [];

          let index = 0;

          const controls = Array.from(
            document.querySelectorAll('input, select, textarea'),
          ) as Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>;

          // Every radio and checkbox is tagged on its own, so the option that
          // matches the answer is the one that gets chosen.
          const tagOf = new Map<Element, string>();
          const tag = (element: Element): string => {
            const existing = tagOf.get(element);
            if (existing) return existing;
            const name = `f${index}`;
            index += 1;
            element.setAttribute(attribute, name);
            tagOf.set(element, name);
            return name;
          };

          controls.forEach((control) => {
            const type = (control.getAttribute('type') ?? '').toLowerCase();
            if (['hidden', 'submit', 'button', 'reset'].includes(type)) return;
            if (control.disabled || isReadOnly(control)) return;

            const style = window.getComputedStyle(control);
            if (style.display === 'none' || style.visibility === 'hidden') return;

            const label = labelFor(control);
            const required = isRequired(control, label);
            const name = control.getAttribute('name') ?? '';
            const id = control.getAttribute('id') ?? '';

            let kind = 'unknown';
            let options: string[] = [];
            let checked = false;
            let members: Array<{ label: string; selector: string; checked: boolean }> | undefined;

            if (type === 'file') {
              kind = 'file';
            } else if (type === 'radio') {
              kind = 'radio';
              checked = isChecked(control);
              const group = controls.filter(
                (other) =>
                  other.getAttribute('type') === 'radio' &&
                  other.getAttribute('name') === name &&
                  name !== '',
              );
              if (group.length > 1) {
                // Handle the group once, on its first member.
                if (group[0] !== control) return;
                members = group.map((member) => ({
                  label: labelFor(member),
                  selector: `[${attribute}="${tag(member)}"]`,
                  checked: isChecked(member),
                }));
                options = members.map((member) => member.label);
              } else {
                options = [label];
              }
            } else if (type === 'checkbox') {
              kind = 'checkbox';
              checked = isChecked(control);
              const group = controls.filter(
                (other) =>
                  other.getAttribute('type') === 'checkbox' &&
                  other.getAttribute('name') === name &&
                  name !== '',
              );
              if (group.length > 1) {
                if (group[0] !== control) return;
                members = group.map((member) => ({
                  label: labelFor(member),
                  selector: `[${attribute}="${tag(member)}"]`,
                  checked: isChecked(member),
                }));
                options = members.map((member) => member.label);
              } else {
                options = [label];
              }
            } else if (control.tagName === 'SELECT') {
              kind = 'select';
              const select = control as HTMLSelectElement;
              options = Array.from(select.options).map((option) =>
                clean(option.label || option.textContent),
              );
            } else if (control.tagName === 'TEXTAREA') {
              kind = 'textarea';
            } else {
              kind =
                type === 'email'
                  ? 'email'
                  : type === 'tel'
                    ? 'tel'
                    : type === 'number'
                      ? 'number'
                      : type === 'url'
                        ? 'url'
                        : type === 'date'
                          ? 'date'
                          : type === 'search'
                            ? 'search'
                            : type === 'password'
                              ? 'password'
                              : 'text';
            }

            const selector = `[${attribute}="${tag(control)}"]`;
            results.push({
              kind,
              label: kind === 'radio' || kind === 'checkbox' ? label || options[0] || name : label,
              required:
                kind === 'radio' || kind === 'checkbox'
                  ? members?.some((member) => isRequired(control, member.label)) ?? required
                  : required,
              name,
              id,
              options,
              checked,
              index,
              members,
              selector,
            });
          });

          return results;
        },
        FIELD_ATTRIBUTE,
      )
      .catch(() => [] as never[]);

    for (const item of discovered) {
      fields.push({
        kind: item.kind as FieldKind,
        label: item.label,
        required: item.required,
        name: item.name,
        id: item.id,
        options: item.options,
        checked: item.checked,
        selector: item.selector ?? `[${FIELD_ATTRIBUTE}="${item.index}"]`,
        members: item.members,
        frame,
      });
    }
  }

  return fields;
}

/** Remove the discovery markers from the page. */
export async function clearFieldTags(page: Page): Promise<void> {
  for (const frame of page.frames()) {
    await frame
      .evaluate((attribute: string) => {
        document.querySelectorAll(`[${attribute}]`).forEach((element) => {
          element.removeAttribute(attribute);
        });
      }, FIELD_ATTRIBUTE)
      .catch(() => undefined);
  }
}

/**
 * Match a free-text answer onto the options a control offers.
 *
 * Returns the option to select, or `null` when nothing matches closely enough.
 */
export function matchChoice(value: string, options: string[]): string | null {
  if (!options.length) return null;
  const wanted = value.trim().toLowerCase();
  if (!wanted) return null;

  const exact = options.find((option) => option.trim().toLowerCase() === wanted);
  if (exact) return exact;

  const word = (text: string): string => text.replace(/[^a-z0-9 ]/gi, ' ').replace(/\s+/g, ' ').trim();

  // Yes / No style answers, matched on whole words so "No" never matches
  // "Notification" or "None of the above" by accident.
  if (/^(yes|no|true|false)$/i.test(wanted)) {
    const positive = /^yes$|true/i.test(wanted);
    const match = options.find((option) => {
      const normalised = word(option.toLowerCase());
      if (!normalised) return false;
      if (positive) return /^(yes|true|y)$/.test(normalised) || /^(yes|i am|i do|agree|authorized|eligible)\b/.test(normalised);
      return /^(no|false|n)$/.test(normalised) || /^(no|i do not|i dont|not|no thanks)\b/.test(normalised);
    });
    if (match) return match;
  }

  const contains = options.find((option) => {
    const normalised = word(option.toLowerCase());
    return normalised && (normalised.includes(wanted) || wanted.includes(normalised));
  });
  if (contains) return contains;

  const wantedWords = new Set(word(wanted).split(' '));
  let best: { option: string; score: number } | null = null;
  for (const option of options) {
    const optionWords = word(option.toLowerCase()).split(' ').filter(Boolean);
    if (!optionWords.length) continue;
    const overlap = optionWords.filter((token) => wantedWords.has(token)).length;
    if (!overlap) continue;
    const score = overlap / Math.max(optionWords.length, wantedWords.size);
    if (!best || score > best.score) best = { option, score };
  }
  if (best && best.score >= 0.5) return best.option;

  return null;
}
