// Forms an agent asks the user to fill in: ACP form elicitations (elicitation/create with
// mode "form"). Claude Code's AskUserQuestion arrives as one: each question a choice field
// (`question_<n>`, single or multiple choice) followed by an optional free-text field for
// answering in your own words (`question_<n>_custom`). MCP servers' elicitations come the
// same way, with plain text, number and yes/no fields too.
//
// This is the model: parse the requested schema into steps, move through them, and build
// the response. agent.js draws it above the agent's prompt, where the prompt's text is the
// current step's free-text answer.

/**
 * A field's options, [{ value, label, description }], from a JSON schema: oneOf/anyOf of
 * { const, title, description }, or enum (+ enumNames). null if it has none.
 */
function optionsOf(schema) {
  if (!schema || typeof schema !== 'object') return null;
  const list = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(list) && list.length && list.every((o) => o && 'const' in o)) {
    return list.map((o) => ({ value: o.const, label: String(o.title ?? o.const), description: o.description ?? '' }));
  }
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const names = schema.enumNames ?? [];
    return schema.enum.map((v, i) => ({ value: v, label: String(names[i] ?? v), description: '' }));
  }
  return null;
}

const isFreeText = (s) => s && (s.type === 'string' || s.type === undefined) && !optionsOf(s);

/**
 * The steps of a form: one per question.
 *   { key, title, prompt, kind: 'single' | 'multi' | 'text' | 'number' | 'boolean',
 *     options, otherKey, required, default }
 * A free-text field `<key>_custom` right after a choice field `<key>` is that question's
 * "Other" answer (otherKey) rather than a step of its own.
 */
export function formSteps(params) {
  const schema = params?.requestedSchema ?? {};
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const keys = Object.keys(props);
  // One question (not counting "Other" companions): the message is its text.
  // (Matches the test below: free text after a field that has options.)
  const hasOptions = (s) => !!s && (s.type === 'array' || s.type === 'boolean' || !!optionsOf(s));
  const isCompanion = (k) => {
    if (!k.endsWith('_custom') || !isFreeText(props[k] ?? {})) return false;
    const base = k.slice(0, -7);
    return keys.indexOf(base) !== -1 && keys.indexOf(base) < keys.indexOf(k) && hasOptions(props[base]);
  };
  const single = keys.filter((k) => !isCompanion(k)).length === 1;
  const steps = [];
  for (const key of keys) {
    const s = props[key] ?? {};
    const owner = key.endsWith('_custom') ? steps.find((st) => st.key === key.slice(0, -7) && st.options) : null;
    if (owner && isFreeText(s)) {
      owner.otherKey = key;
      owner.otherHint = s.description ?? '';
      continue;
    }
    const step = {
      key,
      title: s.title ?? '',
      // A form with one question carries it in the message, else each field describes itself.
      prompt: s.description || (single ? params.message : '') || s.title || key,
      required: required.has(key),
      default: s.default,
      options: null,
      otherKey: null,
      otherHint: '',
    };
    if (s.type === 'array') {
      step.kind = 'multi';
      step.options = optionsOf(s.items) ?? [];
      step.minItems = s.minItems ?? 0;
      step.maxItems = s.maxItems ?? null;
    } else if (s.type === 'boolean') {
      step.kind = 'boolean';
      step.options = [{ value: true, label: 'Yes', description: '' }, { value: false, label: 'No', description: '' }];
    } else if (optionsOf(s)) {
      step.kind = 'single';
      step.options = optionsOf(s);
    } else {
      step.kind = s.type === 'number' || s.type === 'integer' ? 'number' : 'text';
      step.integer = s.type === 'integer';
    }
    steps.push(step);
  }
  return steps;
}

/** A new form for an elicitation request: { params, steps, index, answers }. */
export function createForm(params) {
  const steps = formSteps(params);
  return {
    params,
    message: params?.message ?? '',
    steps,
    index: 0,
    // Per step: { highlight (row; options.length is "Other"), picked: Set (multi), text }
    answers: steps.map((st) => {
      const def = st.default;
      let highlight = 0;
      if (st.options && def !== undefined && !Array.isArray(def)) {
        const i = st.options.findIndex((o) => o.value === def);
        if (i >= 0) highlight = i;
      }
      const picked = new Set(st.kind === 'multi' && Array.isArray(def) ? def : []);
      const text = !st.options && def !== undefined && def !== null ? String(def) : '';
      return { highlight, picked, text };
    }),
  };
}

/** Rows a step's cursor moves over: its options, and "Other" when it has a free-text answer. */
export function rowCount(step) {
  if (!step.options) return 0;
  return step.options.length + (step.otherKey ? 1 : 0);
}

export const isOtherRow = (step, row) => !!step.otherKey && row === step.options.length;

/** Move the highlighted row by `delta` (wrapping). */
export function moveHighlight(form, delta) {
  const step = form.steps[form.index];
  const n = rowCount(step);
  if (!n) return;
  const ans = form.answers[form.index];
  ans.highlight = (((ans.highlight + delta) % n) + n) % n;
}

/**
 * Act on the highlighted row (TAB / SPC / a click): a multiple-choice option is checked or
 * unchecked; for one choice, it becomes the choice (it already is, being highlighted).
 * `row` picks another row first.
 */
export function toggleRow(form, row) {
  const step = form.steps[form.index];
  const ans = form.answers[form.index];
  if (row !== undefined) {
    if (row < 0 || row >= rowCount(step)) return false;
    ans.highlight = row;
  }
  if (step.kind !== 'multi' || isOtherRow(step, ans.highlight)) return true;
  const value = step.options[ans.highlight]?.value;
  if (ans.picked.has(value)) ans.picked.delete(value);
  else if (step.maxItems === null || ans.picked.size < step.maxItems) ans.picked.add(value);
  return true;
}

/** The value a step would submit (undefined: no answer), and its free text. */
export function stepValue(form, i) {
  const step = form.steps[i];
  const ans = form.answers[i];
  const text = ans.text.trim();
  switch (step.kind) {
    case 'multi':
      return { value: step.options.filter((o) => ans.picked.has(o.value)).map((o) => o.value), text };
    case 'single':
    case 'boolean':
      // Highlighting "Other" means the typed text is the answer instead of an option.
      return { value: isOtherRow(step, ans.highlight) ? undefined : step.options[ans.highlight]?.value, text };
    case 'number': {
      if (!text) return { value: undefined, text };
      const n = Number(text);
      return { value: Number.isFinite(n) && (!step.integer || Number.isInteger(n)) ? n : NaN, text };
    }
    default:
      return { value: text || undefined, text };
  }
}

/** Why step `i` can't be submitted as it is, or null. */
export function stepProblem(form, i) {
  const step = form.steps[i];
  const { value, text } = stepValue(form, i);
  if (step.kind === 'number' && Number.isNaN(value)) return `${step.title || 'This'} needs ${step.integer ? 'a whole number' : 'a number'}`;
  const answered = step.kind === 'multi' ? value.length > 0 || (step.otherKey && text) : value !== undefined || (step.otherKey && text);
  if (step.required && !answered) return `${step.title || 'This question'} needs an answer`;
  if (step.kind === 'multi' && step.minItems && value.length < step.minItems && !text) return `Pick at least ${step.minItems}`;
  return null;
}

/** The elicitation's `content`: each step's value, and its free text under its otherKey. */
export function formContent(form) {
  const content = {};
  form.steps.forEach((step, i) => {
    const { value, text } = stepValue(form, i);
    if (step.kind === 'multi') {
      if (value.length) content[step.key] = value;
    } else if (value !== undefined && !Number.isNaN(value)) {
      content[step.key] = value;
    }
    if (step.otherKey && text) content[step.otherKey] = text;
  });
  return content;
}

/** One line per question for the transcript: "Database: PostgreSQL (note: ...)". */
export function formSummary(form) {
  return form.steps.map((step, i) => {
    const { value, text } = stepValue(form, i);
    const label = (v) => step.options?.find((o) => o.value === v)?.label ?? String(v);
    let answer;
    if (step.kind === 'multi') answer = [...value.map(label), ...(text ? [text] : [])].join(', ');
    else if (value !== undefined && !Number.isNaN(value)) answer = label(value) + (step.otherKey && text ? ` (${text})` : '');
    else answer = step.otherKey ? text : '';
    return `${step.title || step.prompt}: ${answer || '(no answer)'}`;
  });
}
