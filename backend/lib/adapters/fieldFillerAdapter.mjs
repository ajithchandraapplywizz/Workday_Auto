/**
 * Isolated Workday Field Filler Strategy Adapter (Additive Module)
 * Provides a strategy registry and DOM verification contract inspired by
 * modular fieldFillers without altering existing Workday DOM fillers.
 */

const RACE_ASIAN_ONLY_REGEX = /^asian$/i;

export function escapeSelectorId(id = '') {
  if (!id || typeof id !== 'string') return '';
  return id.replace(/([[\]#.:(),"'\\/])/g, '\\$1');
}

export function normalizeFieldStrategyType(rawType = '') {
  const t = String(rawType || 'text').toLowerCase().trim();
  if (['select', 'dropdown', 'combobox', 'listbox'].includes(t)) return 'dropdown';
  if (['radio', 'boolean', 'yesno'].includes(t)) return 'radio';
  if (['checkbox', 'multiselect'].includes(t)) return 'checkbox';
  if (['date', 'spinbutton'].includes(t)) return 'date';
  if (['file', 'resume'].includes(t)) return 'file';
  return 'text';
}

/**
 * Enforces Workday's strict race/ethnicity multi-checkbox rule ("Asian" only).
 * @param {string[]} options
 * @returns {{ selected: string[], unselected: string[] }}
 */
export function enforceAsianOnlyRacePolicy(options = []) {
  const selected = [];
  const unselected = [];
  for (const opt of options) {
    const label = String(opt || '').trim();
    if (!label) continue;
    if (RACE_ASIAN_ONLY_REGEX.test(label)) {
      selected.push(label);
    } else {
      unselected.push(label);
    }
  }
  return { selected, unselected };
}

/**
 * Creates a strategy registry for Workday field types with mandatory post-fill verification.
 */
export function createWorkdayFieldFillerRegistry(customHandlers = {}) {
  const defaultHandlers = {
    text: ({ value }) => ({ action: 'type_and_commit_tab', value: String(value ?? ''), verify: 'inputValue' }),
    dropdown: ({ value }) => ({ action: 'open_and_select_option', value: String(value ?? ''), verify: 'buttonText' }),
    radio: ({ value }) => ({ action: 'click_radio_label', value: String(value ?? ''), verify: 'ariaChecked' }),
    checkbox: ({ value, options }) => {
      if (Array.isArray(options) && options.some((o) => RACE_ASIAN_ONLY_REGEX.test(String(o).trim()))) {
        return { action: 'enforce_race_checkbox', ...enforceAsianOnlyRacePolicy(options), verify: 'checkedState' };
      }
      return { action: 'toggle_checkbox', value: Boolean(value), verify: 'checkedState' };
    },
    date: ({ value }) => ({ action: 'fill_spinbuttons_and_tab', value: String(value ?? ''), verify: 'spinbuttonValues' }),
    file: ({ value }) => ({ action: 'upload_resume_file', value: String(value ?? ''), verify: 'uploadedFilename' }),
  };

  const handlers = { ...defaultHandlers, ...customHandlers };

  return {
    planFill(field = {}) {
      const strategy = normalizeFieldStrategyType(field.type);
      const handler = handlers[strategy] || handlers.text;
      return {
        strategy,
        label: String(field.label || ''),
        ...handler(field),
      };
    },
  };
}
