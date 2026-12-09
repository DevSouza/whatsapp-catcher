import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SAVE_EVENTS = ['message', 'message.updated', 'delivery', 'delivery.updated', 'config', 'reset', 'phone.renamed'];

/**
 * Persists the store to a JSON file.
 * - Loads the file on start (the saved state wins over env/options defaults).
 * - Saves on every change, debounced, with an atomic write (tmp file + rename).
 * - A corrupt file is moved aside (<file>.corrupt-<timestamp>) and the simulator starts clean.
 */
export function attachPersistence(store, file, { debounceMs = 200, log = console } = {}) {
  const path = resolve(file);
  const info = { file: path, loaded: false, loaded_at: null, load_error: null, last_saved_at: null, last_error: null, warnings: [] };
  let timer = null;
  let dirty = false;

  if (existsSync(path)) {
    try {
      info.warnings = store.loadSnapshot(JSON.parse(readFileSync(path, 'utf8')));
      info.loaded = true;
      info.loaded_at = new Date().toISOString();
      for (const w of info.warnings) log.warn(`[wacatch] ${w}`);
    } catch (err) {
      const backup = `${path}.corrupt-${Date.now()}`;
      renameSync(path, backup);
      info.load_error = `Could not read ${path} (${err.message}); moved to ${backup}`;
      log.warn(`[wacatch] ${info.load_error}`);
    }
  }

  function save() {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    dirty = false;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(store.snapshot()));
      renameSync(tmp, path);
      info.last_saved_at = new Date().toISOString();
      info.last_error = null;
    } catch (err) {
      info.last_error = `Could not save ${path}: ${err.message}`;
      log.error(`[wacatch] ${info.last_error}`);
    }
  }

  const onChange = () => {
    dirty = true;
    if (!timer) {
      timer = setTimeout(save, debounceMs);
      timer.unref?.();
    }
  };
  for (const name of SAVE_EVENTS) store.on(name, onChange);

  // Writes the current state right away (also creates the file on first start).
  dirty = true;
  save();

  return {
    info,
    /** Saves pending changes synchronously (used on shutdown). */
    flush() {
      if (timer) save();
    },
    close() {
      this.flush();
      for (const name of SAVE_EVENTS) store.off(name, onChange);
    },
  };
}
