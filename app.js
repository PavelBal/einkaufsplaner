(() => {
  'use strict';

  const STORAGE_KEY = 'einkaufsplaner_state_v1';

  const MASTER_GROUPS = [
    '1. Kühlschrank',
    '2. Obst & Gemüse (Basics)',
    '3. Obst & Gemüse (Frisch)',
    '4. Vorratskammer',
    '5. Wäschepflege',
    '6. Drogerie & Haushalt',
    'Rezept / Einmalig'
  ];

  const AISLES = [
    '1. Obst & Gemüse',
    '2. Kühlregal & Molkerei',
    '3. Trockensortiment & Backwaren',
    '4. Drogerie, Waschmittel & Haushalt',
    '5. Tiefkühl & Kasse'
  ];

  const ITEM_FIELDS = ['name', 'master_group', 'aisle', 'channel', 'status', 'qty', 'unit', 'note', 'is_master'];
  const PLAN_FIELDS = ['dish', 'portions', 'notes'];

  const DEFAULT_STATE = {
    items: [],
    wochenplan: [
      { slot: 'Donnerstag (Schnellgericht)', dish: '', portions: '2', notes: 'Optional 15-Min-Gericht nach dem Einkauf', updated_at: '' },
      { slot: 'Wochenende 1', dish: '', portions: '2', notes: '', updated_at: '' },
      { slot: 'Wochenende 2', dish: '', portions: '2', notes: '', updated_at: '' }
    ],
    // Ungesyncte Änderungen, feldgenau: { [id]: { fields: [...], isNew: bool } }
    itemChanges: {},
    planChanges: {},          // { [slot]: { fields: [...] } }
    deletedItemIds: [],
    // Änderungen, die gerade beim Server sind (überlebt einen App-Kill mitten im Request)
    inflight: null,
    settings: {
      apiUrl: '',
      apiToken: ''
    },
    lastSyncAt: null,
    ui: {
      mode: 'check',
      channelFilter: 'all',
      onlyNeeded: false,
      search: '',
      collapsedGroups: {},
      wochenplanCollapsed: true,
      wochenplanPrefSet: false   // true, sobald der Nutzer die Karte selbst auf-/zuklappt
    }
  };

  let state = loadState();

  const AUTO_SYNC_DELAY_MS = 1800;
  const FOLLOW_UP_SYNC_DELAY_MS = 500;
  const SYNC_TIMEOUT_MS = 15000;
  const RETRY_DELAYS_MS = [5000, 30000, 120000];
  const UNDO_TOAST_MS = 6000;
  const MIN_AUTO_PULL_INTERVAL_MS = 30000;   // automatische Syncs ohne lokale Änderungen
  const SW_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

  let syncTimer = null;
  let isSyncing = false;
  let resyncRequested = false;   // Sync-Trigger, der während eines laufenden Requests einging
  let forcePullRequested = false;
  let lastSyncError = null;
  let lastSyncDoneAt = 0; // lokale Uhr, nur im Speicher
  let retryAttempt = 0;
  let toastTimer = null;

  // --- Helpers ---
  const $ = (id) => document.getElementById(id);
  const nowIso = () => new Date().toISOString();

  function normalizeName(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function makeSlugId(prefix, name) {
    const base = normalizeName(name).replace(/\s+/g, '-').slice(0, 36) || 'item';
    return `${prefix}-${base}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let undoToastActive = false;

  function hideToast() {
    $('toast').classList.add('hidden');
    if (undoToastActive) {
      undoToastActive = false;
      maybeApplyAppUpdate(); // ein wartendes Update erst nach Ablauf der Undo-Möglichkeit laden
    }
  }

  // action: optional { label, fn } -> Button im Toast (z. B. "Rückgängig")
  function showToast(msg, duration = 2600, action = null) {
    const el = $('toast');
    el.textContent = '';
    const text = document.createElement('span');
    text.textContent = msg;
    el.appendChild(text);
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        clearTimeout(toastTimer);
        undoToastActive = false; // kein Update-Reload, bevor die Aktion gelaufen ist
        hideToast();
        action.fn();
      }, { once: true });
      el.appendChild(btn);
    }
    el.classList.toggle('has-action', Boolean(action));
    undoToastActive = Boolean(action);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, duration);
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_STATE);
      const parsed = JSON.parse(raw);
      const loaded = {
        ...structuredClone(DEFAULT_STATE),
        ...parsed,
        settings: { ...DEFAULT_STATE.settings, ...(parsed.settings || {}) },
        ui: { ...DEFAULT_STATE.ui, ...(parsed.ui || {}) }
      };
      // Migration vom alten Format (ganze Items als dirty markiert)
      if (Array.isArray(parsed.dirtyItemIds)) {
        for (const id of parsed.dirtyItemIds) {
          loaded.itemChanges[id] = { fields: [...ITEM_FIELDS], isNew: true };
        }
      }
      if (Array.isArray(parsed.dirtyPlanSlots)) {
        for (const slot of parsed.dirtyPlanSlots) loaded.planChanges[slot] = { fields: [...PLAN_FIELDS] };
      }
      // Wochenplan standardmäßig eingeklappt, solange der Nutzer nichts anderes gewählt hat
      if (!loaded.ui.wochenplanPrefSet) loaded.ui.wochenplanCollapsed = true;
      delete loaded.dirtyItemIds;
      delete loaded.dirtyPlanSlots;
      return loaded;
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function hasSyncConfig() {
    return Boolean(state.settings.apiUrl.trim() && state.settings.apiToken.trim());
  }

  // --- Change Tracking (feldgenau, damit Gemini-Änderungen an anderen Feldern erhalten bleiben) ---
  const union = (a, b) => [...new Set([...(a || []), ...(b || [])])];

  function recordItemChange(id, fields, isNew = false) {
    const prev = state.itemChanges[id];
    state.itemChanges[id] = {
      fields: union(prev && prev.fields, fields),
      isNew: Boolean((prev && prev.isNew) || isNew)
    };
    state.deletedItemIds = state.deletedItemIds.filter((d) => d !== id);
  }

  function recordPlanChange(slot, fields) {
    const prev = state.planChanges[slot];
    state.planChanges[slot] = { fields: union(prev && prev.fields, fields) };
  }

  function pendingCount() {
    return Object.keys(state.itemChanges).length
      + state.deletedItemIds.length
      + Object.keys(state.planChanges).length;
  }

  // Speichern, neu zeichnen, Sync anstoßen — nach jeder Nutzeraktion.
  function commit({ sync = true } = {}) {
    saveState();
    render();
    if (sync) scheduleAutoSync();
  }

  function findItem(id) {
    return state.items.find((i) => i.id === id) || null;
  }

  // Einziger Weg, ein bestehendes Item zu ändern: setzt updated_at und merkt sich die Felder.
  function updateItem(id, patch) {
    const item = findItem(id);
    if (!item) return null;
    const changed = Object.keys(patch).filter((k) => ITEM_FIELDS.includes(k) && item[k] !== patch[k]);
    if (!changed.length) return item;
    for (const k of changed) item[k] = patch[k];
    item.updated_at = nowIso();
    recordItemChange(id, changed);
    return item;
  }

  function addItem(fields) {
    const item = {
      id: fields.id,
      name: fields.name,
      master_group: fields.master_group || 'Rezept / Einmalig',
      aisle: fields.aisle || '3. Trockensortiment & Backwaren',
      channel: fields.channel || 'supermarkt',
      status: fields.status || 'needed',
      qty: fields.qty || '',
      unit: fields.unit || '',
      note: fields.note || '',
      is_master: Boolean(fields.is_master),
      updated_at: nowIso()
    };
    state.items.push(item);
    recordItemChange(item.id, ITEM_FIELDS, true);
    return item;
  }

  // Entfernt Items lokal und merkt die Löschung für den Server vor.
  // Gibt Undo-Records zurück (siehe restoreItems).
  function removeItems(ids) {
    const records = [];
    for (const id of ids) {
      const index = state.items.findIndex((i) => i.id === id);
      if (index < 0) continue;
      const item = state.items[index];
      const prevChange = state.itemChanges[id] ? structuredClone(state.itemChanges[id]) : null;
      const inflightChange = state.inflight && state.inflight.itemChanges[id]
        ? structuredClone(state.inflight.itemChanges[id])
        : null;
      delete state.itemChanges[id];
      // Nie gesyncte Items müssen dem Server nicht gelöscht gemeldet werden.
      const queueDeletion = !(prevChange && prevChange.isNew && !inflightChange);
      if (queueDeletion && !state.deletedItemIds.includes(id)) state.deletedItemIds.push(id);
      state.items.splice(index, 1);
      records.push({ item: structuredClone(item), index, prevChange, inflightChange, queueDeletion });
    }
    return records;
  }

  // Vom Server per Namen gemergte IDs (alt -> neu), damit offene Undo-Records gültig bleiben.
  const idAliases = new Map();
  function resolveId(id) {
    let cur = id;
    for (let i = 0; i < 10 && idAliases.has(cur); i++) cur = idAliases.get(cur);
    return cur;
  }

  function mergeChange(a, b) {
    if (!a && !b) return null;
    return {
      fields: union(a && a.fields, b && b.fields),
      isNew: Boolean((a && a.isNew) || (b && b.isNew))
    };
  }

  // Undo: stellt entfernte Items wieder her bzw. setzt geänderte Felder zurück.
  // snapshots: [{ item, fields?, index?, prevChange?, inflightChange?, queueDeletion? }]
  // `fields` begrenzt das Zurücksetzen auf die Felder, die die Aktion geändert hat
  // (sonst würden zwischenzeitliche Gemini-Änderungen an anderen Feldern überschrieben).
  function restoreItems(snapshots) {
    for (const snap of [...snapshots].reverse()) {
      const original = snap.item;
      const id = resolveId(original.id);
      const existing = findItem(id);
      if (existing) {
        const patch = {};
        for (const f of snap.fields || ITEM_FIELDS) patch[f] = original[f];
        updateItem(id, patch);
        continue;
      }
      const index = Math.min(snap.index ?? state.items.length, state.items.length);
      state.items.splice(index, 0, { ...original, id, updated_at: nowIso() });
      // Änderungen, die vor dem Löschen offen oder unterwegs waren (Request evtl. fehlgeschlagen):
      // erneut senden ist idempotent.
      const pending = mergeChange(snap.prevChange, snap.inflightChange);
      if (state.deletedItemIds.includes(id)) {
        // Löschung noch nicht gesendet -> einfach zurücknehmen
        state.deletedItemIds = state.deletedItemIds.filter((d) => d !== id);
        if (pending) state.itemChanges[id] = mergeChange(state.itemChanges[id], pending);
      } else if (snap.queueDeletion) {
        // Löschung ist schon beim Server (oder unterwegs) -> neu anlegen (gleiche ID)
        recordItemChange(id, ITEM_FIELDS, true);
      } else if (pending) {
        state.itemChanges[id] = mergeChange(state.itemChanges[id], pending);
      }
    }
  }

  function showUndoToast(msg, snapshots) {
    showToast(msg, UNDO_TOAST_MS, {
      label: 'Rückgängig',
      fn: () => {
        restoreItems(snapshots);
        commit();
        showToast('Wiederhergestellt.');
      }
    });
  }

  function scheduleAutoSync(delay = AUTO_SYNC_DELAY_MS) {
    if (!hasSyncConfig() || !navigator.onLine) {
      renderSyncStatus();
      return;
    }
    if (isSyncing) {
      // Nicht verlieren: wird im finally von syncWithServer() nachgeholt.
      resyncRequested = true;
      renderSyncStatus();
      return;
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncWithServer({ silent: true }), delay);
  }

  // --- Initial Seed ---
  async function ensureSeedData() {
    if (state.items.length > 0) return;
    try {
      const res = await fetch('./master-list.json');
      const seed = await res.json();
      state.items = seed.items || [];
      if (Array.isArray(seed.wochenplan) && seed.wochenplan.length) {
        state.wochenplan = seed.wochenplan;
      }
      saveState();
    } catch (err) {
      console.error('Seed-Fehler:', err);
      showToast('master-list.json konnte nicht geladen werden.');
    }
  }

  // --- Sync Engine (Apps Script JSON API) ---
  async function apiCall(payload) {
    const url = state.settings.apiUrl.trim();
    const token = state.settings.apiToken.trim();
    if (!url || !token) throw new Error('Sync-URL oder Token fehlt.');

    // Timeout: im Supermarkt ist navigator.onLine oft true, obwohl kaum Netz da ist.
    // Er gilt bis die Antwort komplett gelesen ist (nicht nur bis zu den Headern).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS);
    const networkError = (err) => {
      const e = new Error(err && err.name === 'AbortError' ? 'Zeitüberschreitung' : 'Netzwerkfehler');
      e.retryable = true;
      return e;
    };
    try {
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ ...payload, token }),
          signal: controller.signal
        });
      } catch (err) {
        throw networkError(err);
      }

      if (!res.ok) {
        const e = new Error(`HTTP ${res.status}`);
        e.retryable = res.status >= 500 || res.status === 429;
        throw e;
      }
      let text;
      try {
        text = await res.text();
      } catch (err) {
        throw networkError(err);
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error('Antwort ist kein JSON (Web-App-Zugriff auf „Jeder“ gestellt?)');
      }
      if (!data.ok) {
        const e = new Error(data.error || 'Unbekannter API-Fehler');
        e.retryable = Boolean(data.retryable);
        throw e;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  // Nach einem fehlgeschlagenen (oder durch App-Kill unterbrochenen) Request die
  // gesendeten Änderungen wieder in die Warteschlange legen. Erneutes Senden ist
  // idempotent (feldweise Patches, Client-IDs, Löschen per ID).
  function restoreInflight() {
    const inf = state.inflight;
    if (!inf) return;
    for (const [id, ch] of Object.entries(inf.itemChanges || {})) {
      if (!findItem(id)) continue; // inzwischen lokal gelöscht -> Löschung ist vorgemerkt
      const cur = state.itemChanges[id];
      state.itemChanges[id] = {
        fields: union(cur && cur.fields, ch.fields),
        isNew: Boolean((cur && cur.isNew) || ch.isNew)
      };
    }
    for (const id of inf.deletedItemIds || []) {
      if (findItem(id)) continue; // per Undo wiederhergestellt
      if (!state.deletedItemIds.includes(id)) state.deletedItemIds.push(id);
    }
    for (const [slot, ch] of Object.entries(inf.planChanges || {})) {
      const cur = state.planChanges[slot];
      state.planChanges[slot] = { fields: union(cur && cur.fields, ch.fields) };
    }
    state.inflight = null;
  }

  const pick = (obj, fields) => Object.fromEntries(fields.map((f) => [f, obj[f]]));

  // Server-Stand übernehmen und Änderungen darüberlegen, die während des Requests
  // lokal entstanden sind (die gesendeten stehen in state.inflight und sind jetzt erledigt).
  // Gibt die Namen von Items zurück, deren lokale Änderung verworfen wurde, weil sie im
  // Sheet gelöscht wurden.
  function applyServerResponse(data) {
    const dropped = (data.skipped || []).map((s) => s.name || s.id);

    // 1. Vom Server per Namen gemergte Items: lokale IDs umschreiben
    const idMap = data.idMap || {};
    for (const [oldId, newId] of Object.entries(idMap)) {
      idAliases.set(oldId, newId);
      const local = findItem(oldId);
      if (local) {
        state.items = state.items.filter((i) => i.id !== newId || i === local);
        local.id = newId;
      }
      if (state.itemChanges[oldId]) {
        const ch = state.itemChanges[oldId];
        delete state.itemChanges[oldId];
        const cur = state.itemChanges[newId];
        state.itemChanges[newId] = { fields: union(cur && cur.fields, ch.fields), isNew: false };
      }
      state.deletedItemIds = state.deletedItemIds.map((d) => (d === oldId ? newId : d));
    }

    // 2. Items: Server als Basis, offene lokale Feld-Änderungen darüber
    if (Array.isArray(data.items)) {
      const localById = new Map(state.items.map((i) => [i.id, i]));
      const deleted = new Set(state.deletedItemIds);
      const merged = [];
      const seen = new Set();
      for (const srv of data.items) {
        if (!srv || !srv.id || deleted.has(srv.id) || seen.has(srv.id)) continue;
        seen.add(srv.id);
        const ch = state.itemChanges[srv.id];
        const local = localById.get(srv.id);
        merged.push(ch && local
          ? { ...srv, ...pick(local, ch.fields), updated_at: local.updated_at }
          : srv);
      }
      for (const [id, ch] of Object.entries(state.itemChanges)) {
        if (seen.has(id)) continue;
        const local = localById.get(id);
        if (!local) {
          delete state.itemChanges[id];
        } else if (ch.isNew) {
          merged.push(local); // neu angelegt, noch nicht beim Server
        } else {
          // Im Sheet gelöscht, während hier eine Änderung offen war -> Löschung gewinnt
          dropped.push(local.name);
          delete state.itemChanges[id];
        }
      }
      state.items = merged;
    }

    // 3. Wochenplan analog
    if (Array.isArray(data.wochenplan) && data.wochenplan.length) {
      const localBySlot = new Map(state.wochenplan.map((w) => [w.slot, w]));
      const seen = new Set();
      const merged = data.wochenplan.map((srv) => {
        seen.add(srv.slot);
        const ch = state.planChanges[srv.slot];
        const local = localBySlot.get(srv.slot);
        return ch && local ? { ...srv, ...pick(local, ch.fields), updated_at: local.updated_at } : srv;
      });
      for (const slot of Object.keys(state.planChanges)) {
        if (!seen.has(slot) && localBySlot.has(slot)) merged.push(localBySlot.get(slot));
      }
      state.wochenplan = merged;
    }

    return dropped;
  }

  // Automatischer Sync beim Zurückkehren in die App / wenn das Netz zurück ist.
  // Ohne lokale Änderungen höchstens alle 30 s — vermeidet Sync-Stürme beim App-Wechsel.
  function autoSync() {
    const recentlySynced = Date.now() - lastSyncDoneAt < MIN_AUTO_PULL_INTERVAL_MS;
    if (!hasSyncConfig() || !navigator.onLine || (pendingCount() === 0 && recentlySynced && !lastSyncError)) {
      renderSyncStatus(); // Anzeige trotzdem aktualisieren (z. B. "Offline" -> "Synchronisiert")
      return;
    }
    syncWithServer({ silent: true });
  }

  async function syncWithServer({ silent = false, forcePull = false } = {}) {
    if (!hasSyncConfig()) {
      if (!silent) openModal('settingsModal');
      return;
    }
    if (!navigator.onLine) {
      if (!silent) showToast('Offline — Änderungen sind lokal gespeichert.');
      renderSyncStatus();
      return;
    }
    if (isSyncing) {
      // Trigger merken statt verwerfen — wird nach dem laufenden Request nachgeholt.
      resyncRequested = true;
      if (forcePull) forcePullRequested = true;
      if (!silent) showToast('Sync läuft bereits — wird direkt danach wiederholt.');
      return;
    }

    clearTimeout(syncTimer);
    isSyncing = true;
    resyncRequested = false;

    // Alles Offene wandert in "inflight". Änderungen während des Requests landen
    // in frischen Warteschlangen und werden danach über den Server-Stand gelegt.
    state.inflight = {
      itemChanges: state.itemChanges,
      planChanges: state.planChanges,
      deletedItemIds: state.deletedItemIds
    };
    state.itemChanges = {};
    state.planChanges = {};
    state.deletedItemIds = [];
    saveState();
    renderSyncStatus();
    $('btnSync').classList.add('spinning');

    const inf = state.inflight;
    const upserts = [];
    for (const [id, ch] of Object.entries(inf.itemChanges)) {
      const item = findItem(id);
      if (item) upserts.push({ ...item, _changed: ch.fields, _new: ch.isNew });
    }
    const wochenplanUpserts = [];
    for (const [slot, ch] of Object.entries(inf.planChanges)) {
      const entry = state.wochenplan.find((w) => w.slot === slot);
      if (entry) wochenplanUpserts.push({ ...entry, _changed: ch.fields });
    }

    let succeeded = false;
    let error = null;
    try {
      const data = forcePull
        ? await apiCall({ action: 'pull' }) // bewusst: die inflight-Änderungen werden verworfen
        : await apiCall({
            action: 'sync',
            upserts,
            deletions: [...inf.deletedItemIds],
            wochenplanUpserts
          });

      state.inflight = null;
      const dropped = applyServerResponse(data);
      state.lastSyncAt = data.serverTime || nowIso();
      lastSyncError = null;
      lastSyncDoneAt = Date.now();
      retryAttempt = 0;
      succeeded = true;
      saveState();
      render();

      if (dropped.length) {
        showToast(`Im Sheet gelöscht: ${dropped.join(', ')} — lokale Änderung verworfen.`, 5000);
      } else if (!silent) {
        showToast('Mit Einkaufsplaner DB synchronisiert.');
      }
    } catch (err) {
      console.error('Sync fehlgeschlagen:', err);
      error = err;
      lastSyncError = err;
      restoreInflight();
      saveState();
      if (!silent) showToast(`Sync-Fehler: ${err.message}`, 4000);
    } finally {
      isSyncing = false;
      $('btnSync').classList.remove('spinning');
      const followUp = resyncRequested;
      const followUpForce = forcePullRequested;
      resyncRequested = false;
      forcePullRequested = false;
      renderSyncStatus();
      maybeApplyAppUpdate();

      if (followUpForce) {
        syncWithServer({ silent: false, forcePull: true });
      } else if (succeeded) {
        // Edits aus der Flugphase und Trigger (manueller Sync, Resume) sofort nachholen.
        if (pendingCount() > 0 || followUp) scheduleAutoSync(FOLLOW_UP_SYNC_DELAY_MS);
      } else if (error && error.retryable && (pendingCount() > 0 || followUp)) {
        // Netz-/Timeout-/Lock-Fehler: Retry mit Backoff (5 s, 30 s, dann alle 2 min)
        const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
        retryAttempt += 1;
        scheduleAutoSync(delay);
      }
    }
  }

  // --- Smart Deduplication ---
  // Singular/Plural-Abgleich: Ein Wort gilt als Pluralform des anderen, wenn es genau
  // eine typische Plural-Endung mehr hat ("Zitrone"/"Zitronen", "Kartoffel"/"Kartoffeln",
  // "Brot"/"Brote"). Die Endung "-er" ist bewusst nicht dabei ("Butt" ≠ "Butter");
  // unregelmäßige Fälle stehen in PLURAL_EXCEPTIONS ("Ei"/"Eier", aber nicht "Eis").
  const PLURAL_SUFFIXES = ['n', 'en', 'e', 's', 'nen'];
  const PLURAL_EXCEPTIONS = { ei: 'eier' };

  function isPluralOf(base, plural) {
    if (PLURAL_EXCEPTIONS[base] === plural) return true;
    return base.length >= 3 && PLURAL_SUFFIXES.some((suffix) => base + suffix === plural);
  }

  function sameWordForm(a, b) {
    return a === b || isPluralOf(a, b) || isPluralOf(b, a);
  }

  // Vergleicht normalisierte Namen Wort für Wort (gleiche Wortanzahl).
  function namesMatch(a, b) {
    const wa = a.split(' ');
    const wb = b.split(' ');
    return wa.length === wb.length && wa.every((w, i) => sameWordForm(w, wb[i]));
  }

  // Sucht einen bestehenden Artikel: 1. exakter Name, 2. Singular/Plural-Variante,
  // 3. eine Alternative in Namen wie "Milch / Haferdrink" oder "Nudeln & Spaghetti".
  function findExistingByName(rawName) {
    const target = normalizeName(rawName);
    if (!target) return null;
    const exact = state.items.find((item) => normalizeName(item.name) === target);
    if (exact) return exact;

    const byForm = state.items.find((item) => namesMatch(normalizeName(item.name), target));
    if (byForm) return byForm;

    return state.items.find((item) =>
      /[/&]/.test(item.name) &&
      item.name.split(/[/&]/).some((part) => namesMatch(normalizeName(part), target))
    ) || null;
  }

  function guessAisle(name) {
    const n = normalizeName(name);
    if (/(apfel|banan|paprika|tomat|gurk|salat|spinat|zwiebel|knoblauch|ingwer|pilz|champignon|shiitake|pak choi|brokkoli|gruenkohl|karott|kartoffel|zitrone|limette|kraeuter|petersilie|koriander|basilikum|lauch|kuerbis|obst|gemuese)/.test(n)) {
      return '1. Obst & Gemüse';
    }
    if (/(milch|haferdrink|mandelmilch|kaese|feta|parmesan|gorgonzola|butter|joghurt|skyr|sahne|frischkaese|eier|wurst|schinken|lachs|fisch|garnele|tofu|tempeh|hummus|aufstrich|fleisch|haehnchen|hack)/.test(n)) {
      return '2. Kühlregal & Molkerei';
    }
    if (/(waschmittel|calgon|vanish|spuel|toilettenpapier|kuechenrolle|taschent|shampoo|duschgel|zahnpasta|mundspuel|rasier|seife|muellbeutel|hygienespueler|farbfang)/.test(n)) {
      return '4. Drogerie, Waschmittel & Haushalt';
    }
    if (/(tiefkuehl|tk |eis |pommes)/.test(n)) {
      return '5. Tiefkühl & Kasse';
    }
    return '3. Trockensortiment & Backwaren';
  }

  const QTY_RE = '(\\d+(?:[.,]\\d+)?(?:\\/\\d+)?|[½¼¾⅓⅔])';
  const UNIT_RE = '(kg|gramm|gr|g|mg|ml|cl|liter|ltr|l|stück|stck|stk|st|bund|packung(?:en)?|pack|pckg|pck|pkg|dose(?:n)?|glas|gläser|flasche(?:n)?|becher|beutel|tüte(?:n)?|netz|kiste|el|tl|zehe(?:n)?|scheibe(?:n)?|prise(?:n)?)';

  // Versteht u. a.: "250g Tofu", "Tofu 250g", "Tofu 250 g", "2 Zitronen", "2x Knoblauch",
  // "Knoblauch x2", "Knoblauch 2x", "½ Bund Petersilie", "1/2 Bund Petersilie", "Milch 2 l".
  function parseQuickInput(raw) {
    const text = raw.trim().replace(/\s+/g, ' ');
    const clean = (m) => ({
      qty: m.qty.replace(/^x/i, ''),
      unit: m.unit || '',
      name: m.name.trim()
    });

    // Menge vorne: "250g Tofu", "2x Knoblauch", "2 x Knoblauch"
    let m = text.match(new RegExp(`^${QTY_RE}\\s*(?:x\\s*)?${UNIT_RE}?\\.?\\s+(.+)$`, 'i'));
    if (m) return clean({ qty: m[1], unit: m[2], name: m[3] });

    // Menge hinten: "Tofu 250g", "Knoblauch x2", "Knoblauch 2x", "Milch 2 l"
    m = text.match(new RegExp(`^(.+?)\\s+(?:x\\s*)?${QTY_RE}\\s*(?:x)?\\s*${UNIT_RE}?\\.?$`, 'i'));
    if (m) return clean({ name: m[1], qty: m[2], unit: m[3] });

    return { qty: '', unit: '', name: text };
  }

  // --- Item Mutations ---
  function toggleCheckItem(id) {
    const item = findItem(id);
    if (!item) return;
    const next = (item.status === 'needed' || item.status === 'bought') ? 'stock' : 'needed';
    updateItem(id, { status: next });
    commit();
  }

  // Erledigte Gänge (alles im Wagen) werden eingeklappt. Nach dem letzten Haken bleibt der
  // Gang noch kurz offen, damit man sieht, was passiert ist. Per Tipp wieder aufklappbar.
  const AISLE_FOLD_DELAY_MS = 1500;
  const expandedDoneAisles = new Set();
  const aisleCompletedAt = new Map();

  function aisleOf(item) {
    return AISLES.includes(item.aisle) ? item.aisle : '3. Trockensortiment & Backwaren';
  }

  function toggleShopItem(id) {
    const item = findItem(id);
    if (!item) return;
    updateItem(id, { status: item.status === 'bought' ? 'needed' : 'bought' });
    const aisle = aisleOf(item);
    const filter = state.ui.channelFilter;
    const stillOpen = state.items.some((i) =>
      i.status === 'needed' && aisleOf(i) === aisle && (filter === 'all' || i.channel === filter));
    if (!stillOpen) {
      aisleCompletedAt.set(aisle, Date.now());
      setTimeout(renderShopMode, AISLE_FOLD_DELAY_MS + 50);
    }
    commit();
  }

  function finishShopping() {
    const activeChannel = state.ui.channelFilter;
    const bought = state.items.filter(
      (i) => i.status === 'bought' && (activeChannel === 'all' || i.channel === activeChannel)
    );
    if (!bought.length) return;

    // Statt confirm(): sofort ausführen, mit Rückgängig-Option
    const snapshots = [];
    const toRemove = [];
    for (const item of bought) {
      if (item.is_master) {
        snapshots.push({ item: structuredClone(item), fields: ['status', 'qty', 'unit'] });
        updateItem(item.id, { status: 'stock', qty: '', unit: '' });
      } else {
        toRemove.push(item.id);
      }
    }
    snapshots.push(...removeItems(toRemove));

    commit();
    showUndoToast(`${bought.length} Artikel abgeschlossen.`, snapshots);
  }

  // --- Rendering ---
  function renderSyncStatus(forcedState) {
    const dot = $('syncDot');
    const meta = $('syncMeta');
    dot.className = 'brand-dot';

    if (forcedState === 'syncing' || isSyncing) {
      dot.classList.add('syncing');
      meta.textContent = 'Synchronisiere…';
      return;
    }
    if (forcedState === 'error' || (lastSyncError && navigator.onLine && hasSyncConfig())) {
      dot.classList.add('error');
      meta.textContent = 'Sync-Fehler (lokal gespeichert)';
      return;
    }
    if (!hasSyncConfig()) {
      meta.textContent = 'Lokal-Modus (Sync in ⚙ einrichten)';
      return;
    }
    const pending = pendingCount();
    if (pending > 0 || !navigator.onLine) {
      dot.classList.add('dirty');
      meta.textContent = !navigator.onLine
        ? `Offline · ${pending} offen`
        : `${pending} ungesyncte Änderung${pending === 1 ? '' : 'en'}`;
      return;
    }
    dot.classList.add('synced');
    if (state.lastSyncAt) {
      const t = new Date(state.lastSyncAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      meta.textContent = `Synchronisiert · ${t}`;
    } else {
      meta.textContent = 'Bereit zum Sync';
    }
  }

  function renderCounts() {
    const openAll = state.items.filter((i) => i.status === 'needed');
    const activeAll = state.items.filter((i) => i.status === 'needed' || i.status === 'bought');
    const openMarket = openAll.filter((i) => i.channel !== 'online');
    const openOnline = openAll.filter((i) => i.channel === 'online');

    $('countCheck').textContent = activeAll.length;
    $('countShop').textContent = openAll.length;
    $('chAll').textContent = openAll.length;
    $('chMarket').textContent = openMarket.length;
    $('chOnline').textContent = openOnline.length;
  }

  function renderCheckMode() {
    const container = $('checkList');
    const q = normalizeName(state.ui.search);
    const onlyNeeded = state.ui.onlyNeeded;

    const groups = new Map();
    for (const g of MASTER_GROUPS) groups.set(g, []);

    for (const item of state.items) {
      const grp = item.master_group || 'Rezept / Einmalig';
      if (!groups.has(grp)) groups.set(grp, []);
      if (onlyNeeded && item.status === 'stock') continue;
      if (q) {
        const hay = normalizeName(`${item.name} ${item.note} ${item.aisle}`);
        if (!hay.includes(q)) continue;
      }
      groups.get(grp).push(item);
    }

    let html = '';
    for (const [groupName, items] of groups.entries()) {
      if (!items.length) continue;
      const neededInGroup = items.filter((i) => i.status !== 'stock').length;
      const isCollapsed = Boolean(state.ui.collapsedGroups[groupName]) && !q && !onlyNeeded;

      html += `
        <div class="group-card">
          <button class="group-header" data-toggle-group="${escapeHtml(groupName)}" type="button">
            <span class="group-title">${escapeHtml(groupName)}</span>
            <span class="group-badge ${neededInGroup ? 'has-needed' : ''}">${neededInGroup} / ${items.length}</span>
          </button>
          <div class="group-items ${isCollapsed ? 'collapsed' : ''}">
            ${items.map((item) => {
              const checked = item.status !== 'stock';
              const qtyText = [item.qty, item.unit].filter(Boolean).join(' ');
              const noteParts = [item.note, item.status === 'bought' ? 'im Wagen' : ''].filter(Boolean);
              return `
                <div class="item-row ${checked ? 'is-checked' : ''}">
                  <div class="check-wrap" data-check-item="${escapeHtml(item.id)}">
                    <span class="check-box">${checked ? '✓' : ''}</span>
                    <div class="item-main">
                      <div class="item-name-line">
                        <span class="item-name">${escapeHtml(item.name)}</span>
                        ${qtyText ? `<span class="item-qty">${escapeHtml(qtyText)}</span>` : ''}
                        ${item.channel === 'online' ? '<span class="channel-tag">Online</span>' : ''}
                      </div>
                      ${noteParts.length ? `<div class="item-note">${escapeHtml(noteParts.join(' · '))}</div>` : ''}
                    </div>
                  </div>
                  <div class="item-actions">
                    <button class="mini-btn" data-edit-item="${escapeHtml(item.id)}" type="button" aria-label="${escapeHtml(item.name)} bearbeiten" title="Bearbeiten">✎</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }

    container.innerHTML = html || '<div class="empty-state">Keine passenden Artikel gefunden.</div>';
  }

  function renderWochenplan() {
    const body = $('wochenplanBody');
    const summary = $('wochenplanSummary');
    const filled = state.wochenplan.filter((w) => w.dish && w.dish.trim());

    summary.textContent = filled.length
      ? filled.map((w) => w.dish).join(' · ')
      : 'Noch keine Gerichte eingetragen';

    body.classList.toggle('collapsed', Boolean(state.ui.wochenplanCollapsed));
    $('toggleWochenplan').setAttribute('aria-expanded', String(!state.ui.wochenplanCollapsed));

    body.innerHTML = state.wochenplan.map((w) => `
      <div class="plan-row" data-edit-plan="${escapeHtml(w.slot)}">
        <div>
          <div class="plan-slot">${escapeHtml(w.slot)}</div>
          <div class="plan-dish ${w.dish ? '' : 'empty'}">${w.dish ? escapeHtml(w.dish) : 'Tippen zum Eintragen…'}</div>
          ${w.notes ? `<div class="plan-meta">${escapeHtml(w.notes)}</div>` : ''}
        </div>
        <div class="plan-meta">${escapeHtml(w.portions || '2')} Port.</div>
      </div>
    `).join('');
  }

  function renderShopMode() {
    renderWochenplan();

    const container = $('shopList');
    const filter = state.ui.channelFilter;

    document.querySelectorAll('.channel-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.channel === filter);
    });

    const visible = state.items.filter((i) => {
      if (i.status !== 'needed' && i.status !== 'bought') return false;
      if (filter !== 'all' && i.channel !== filter) return false;
      return true;
    });

    const aisleMap = new Map();
    for (const a of AISLES) aisleMap.set(a, []);

    for (const item of visible) {
      aisleMap.get(aisleOf(item)).push(item);
    }

    let html = '';
    for (const [aisleName, items] of aisleMap.entries()) {
      if (!items.length) continue;
      // Open items first, bought items below
      items.sort((a, b) => (a.status === 'bought') - (b.status === 'bought'));
      const openCount = items.filter((i) => i.status === 'needed').length;
      const done = openCount === 0;
      if (!done) {
        // Gang wieder offen (Haken entfernt, Quick-Add, Sync …): manuelles Aufklappen vergessen
        expandedDoneAisles.delete(aisleName);
        aisleCompletedAt.delete(aisleName);
      }
      const justCompleted = Date.now() - (aisleCompletedAt.get(aisleName) || 0) < AISLE_FOLD_DELAY_MS;
      const folded = done && !justCompleted && !expandedDoneAisles.has(aisleName);
      const header = done
        ? `<button class="group-header" type="button" data-toggle-aisle="${escapeHtml(aisleName)}" aria-expanded="${!folded}">
            <span class="group-title">${escapeHtml(aisleName)}</span>
            <span class="group-badge is-done">✓ ${items.length} im Wagen</span>
          </button>`
        : `<div class="group-header" style="cursor: default;">
            <span class="group-title">${escapeHtml(aisleName)}</span>
            <span class="group-badge has-needed">${openCount} offen</span>
          </div>`;

      html += `
        <div class="group-card ${done ? 'is-done' : ''}">
          ${header}
          <div class="group-items ${folded ? 'collapsed' : ''}">
            ${items.map((item) => {
              const bought = item.status === 'bought';
              const qtyText = [item.qty, item.unit].filter(Boolean).join(' ');
              return `
                <div class="item-row ${bought ? 'is-checked is-bought' : ''}">
                  <div class="check-wrap" data-shop-item="${escapeHtml(item.id)}">
                    <span class="check-box">${bought ? '✓' : ''}</span>
                    <div class="item-main">
                      <div class="item-name-line">
                        <span class="item-name">${escapeHtml(item.name)}</span>
                        ${qtyText ? `<span class="item-qty">${escapeHtml(qtyText)}</span>` : ''}
                        ${item.channel === 'online' ? '<span class="channel-tag">Online</span>' : ''}
                      </div>
                      ${item.note ? `<div class="item-note">${escapeHtml(item.note)}</div>` : ''}
                    </div>
                  </div>
                  <div class="item-actions">
                    <button class="mini-btn" data-edit-item="${escapeHtml(item.id)}" type="button" aria-label="${escapeHtml(item.name)} bearbeiten" title="Bearbeiten">✎</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }

    container.innerHTML = html || `
      <div class="empty-state">
        Keine offenen Artikel${filter === 'all' ? '' : ` für ${filter === 'online' ? 'Online' : 'Supermarkt'}`}.<br/>
        Hake im <strong>Vorrats-Check</strong> fehlende Basics an oder plane mit Gemini.
      </div>
    `;

    // Finish bar
    const boughtCount = visible.filter((i) => i.status === 'bought').length;
    const finishBar = $('finishBar');
    if (boughtCount > 0 && state.ui.mode === 'shop') {
      finishBar.classList.remove('hidden');
      $('finishInfo').textContent = `${boughtCount} abgehakt`;
    } else {
      finishBar.classList.add('hidden');
    }
  }

  // --- Bildschirm im Einkaufsmodus anlassen (Screen Wake Lock) ---
  let wakeLock = null;
  let wakeLockBusy = false;
  let wakeLockRefused = false; // nach einer Ablehnung erst beim nächsten Zurückkehren in die App erneut versuchen

  async function updateWakeLock() {
    if (!('wakeLock' in navigator) || wakeLockBusy) return;
    const want = state.ui.mode === 'shop' && document.visibilityState === 'visible';
    if (want === Boolean(wakeLock) || (want && wakeLockRefused)) return;
    wakeLockBusy = true;
    let failed = false;
    try {
      if (want) {
        const lock = await navigator.wakeLock.request('screen');
        wakeLock = lock;
        // Das System gibt die Sperre z. B. beim App-Wechsel frei
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      } else {
        const lock = wakeLock;
        wakeLock = null;
        await lock.release();
      }
    } catch {
      // z. B. Energiesparmodus — dann eben ohne, und nicht sofort erneut fragen
      wakeLock = null;
      failed = true;
      if (want) wakeLockRefused = true;
    } finally {
      wakeLockBusy = false;
    }
    if (failed) return;
    // Falls sich der Wunsch während der Anfrage geändert hat (schneller Moduswechsel)
    const wantNow = state.ui.mode === 'shop' && document.visibilityState === 'visible';
    if (wantNow !== Boolean(wakeLock)) updateWakeLock();
  }

  function render() {
    document.querySelectorAll('.mode-tab').forEach((tab) => {
      const active = tab.dataset.mode === state.ui.mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    $('viewCheck').classList.toggle('active', state.ui.mode === 'check');
    $('viewShop').classList.toggle('active', state.ui.mode === 'shop');
    $('btnOnlyNeeded').setAttribute('aria-pressed', String(state.ui.onlyNeeded));

    renderSyncStatus();
    renderCounts();
    renderCheckMode();
    renderShopMode();
    updateWakeLock();
  }

  // --- Modals ---
  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
    maybeApplyAppUpdate();
  }

  function openItemModal(item = null) {
    const isEdit = Boolean(item);
    $('itemModalTitle').textContent = isEdit ? 'Artikel bearbeiten' : 'Neuer Artikel';
    $('fId').value = isEdit ? item.id : '';
    $('fName').value = isEdit ? item.name : '';
    $('fQty').value = isEdit ? item.qty : '';
    $('fUnit').value = isEdit ? item.unit : '';
    $('fNote').value = isEdit ? item.note : '';
    $('fAisle').value = isEdit ? item.aisle : '1. Obst & Gemüse';
    $('fChannel').value = isEdit ? item.channel : (state.ui.channelFilter === 'online' ? 'online' : 'supermarkt');
    $('fGroup').value = isEdit ? item.master_group : 'Rezept / Einmalig';
    $('fIsMaster').checked = isEdit ? Boolean(item.is_master) : false;
    $('btnDeleteItem').classList.toggle('hidden', !isEdit);
    openModal('itemModal');
    setTimeout(() => $('fName').focus(), 50);
  }

  function openPlanModal(slot) {
    const entry = state.wochenplan.find((w) => w.slot === slot);
    if (!entry) return;
    $('planModalTitle').textContent = slot;
    $('pSlot').value = entry.slot;
    $('pDish').value = entry.dish || '';
    $('pPortions').value = entry.portions || '2';
    $('pNotes').value = entry.notes || '';
    openModal('planModal');
    setTimeout(() => $('pDish').focus(), 50);
  }

  function openSettingsModal() {
    $('sApiUrl').value = state.settings.apiUrl || '';
    $('sApiToken').value = state.settings.apiToken || '';
    openModal('settingsModal');
  }

  // --- Event Listeners ---
  function bindEvents() {
    document.querySelectorAll('.mode-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ui.mode = btn.dataset.mode;
        saveState();
        render();
      });
    });

    $('searchCheck').addEventListener('input', (e) => {
      state.ui.search = e.target.value;
      renderCheckMode();
    });

    $('btnOnlyNeeded').addEventListener('click', () => {
      state.ui.onlyNeeded = !state.ui.onlyNeeded;
      saveState();
      render();
    });

    $('btnAddItemCheck').addEventListener('click', () => openItemModal(null));

    $('checkList').addEventListener('click', (e) => {
      const grpBtn = e.target.closest('[data-toggle-group]');
      if (grpBtn) {
        const g = grpBtn.dataset.toggleGroup;
        state.ui.collapsedGroups[g] = !state.ui.collapsedGroups[g];
        saveState();
        renderCheckMode();
        return;
      }
      const editBtn = e.target.closest('[data-edit-item]');
      if (editBtn) {
        const item = state.items.find((i) => i.id === editBtn.dataset.editItem);
        if (item) openItemModal(item);
        return;
      }
      const row = e.target.closest('[data-check-item]');
      if (row) toggleCheckItem(row.dataset.checkItem);
    });

    $('toggleWochenplan').addEventListener('click', () => {
      state.ui.wochenplanCollapsed = !state.ui.wochenplanCollapsed;
      state.ui.wochenplanPrefSet = true;
      saveState();
      renderWochenplan();
    });

    $('wochenplanBody').addEventListener('click', (e) => {
      const row = e.target.closest('[data-edit-plan]');
      if (row) openPlanModal(row.dataset.editPlan);
    });

    document.querySelectorAll('.channel-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ui.channelFilter = btn.dataset.channel;
        saveState();
        renderShopMode();
      });
    });

    $('quickAddForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('quickAddInput');
      const raw = input.value.trim();
      if (!raw) return;

      // Heißt ein Artikel exakt wie die Eingabe (z. B. "Vitamin B 12"), nicht als Menge zerlegen.
      const exactItem = state.items.find((i) => normalizeName(i.name) === normalizeName(raw));
      const parsed = exactItem ? { qty: '', unit: '', name: exactItem.name } : parseQuickInput(raw);
      const existing = exactItem || findExistingByName(parsed.name);

      if (existing) {
        const wasNeeded = existing.status === 'needed';
        const patch = { status: 'needed' };
        if (parsed.qty) patch.qty = parsed.qty;
        if (parsed.unit) patch.unit = parsed.unit;
        updateItem(existing.id, patch);
        showToast(wasNeeded
          ? `„${existing.name}“ steht bereits auf der Liste (aktualisiert).`
          : `„${existing.name}“ aus Vorräten auf die Liste gesetzt.`
        );
      } else {
        const aisle = guessAisle(parsed.name);
        const defaultChannel = state.ui.channelFilter === 'online'
          ? 'online'
          : (aisle === '4. Drogerie, Waschmittel & Haushalt' ? 'online' : 'supermarkt');
        const newItem = addItem({
          id: makeSlugId('r', parsed.name),
          name: parsed.name,
          master_group: 'Rezept / Einmalig',
          aisle,
          channel: defaultChannel,
          status: 'needed',
          qty: parsed.qty,
          unit: parsed.unit,
          is_master: false
        });
        showToast(`„${newItem.name}“ hinzugefügt.`);
      }

      input.value = '';
      commit();
    });

    $('shopList').addEventListener('click', (e) => {
      const aisleBtn = e.target.closest('[data-toggle-aisle]');
      if (aisleBtn) {
        const aisle = aisleBtn.dataset.toggleAisle;
        const isOpen = aisleBtn.getAttribute('aria-expanded') === 'true';
        aisleCompletedAt.delete(aisle);
        if (isOpen) expandedDoneAisles.delete(aisle);
        else expandedDoneAisles.add(aisle);
        renderShopMode();
        return;
      }
      const editBtn = e.target.closest('[data-edit-item]');
      if (editBtn) {
        const item = state.items.find((i) => i.id === editBtn.dataset.editItem);
        if (item) openItemModal(item);
        return;
      }
      const row = e.target.closest('[data-shop-item]');
      if (row) toggleShopItem(row.dataset.shopItem);
    });

    $('btnFinishShop').addEventListener('click', finishShopping);
    $('btnSync').addEventListener('click', () => syncWithServer({ silent: false }));
    $('btnSettings').addEventListener('click', openSettingsModal);

    // Close modals
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) closeModal(bg.id);
      });
    });

    // Item form submit
    $('itemForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = $('fId').value.trim();
      const name = $('fName').value.trim();
      if (!name) return;

      if (id) {
        // Nur tatsächlich geänderte Felder werden als Änderung gemerkt (updateItem vergleicht).
        updateItem(id, {
          name,
          qty: $('fQty').value.trim(),
          unit: $('fUnit').value.trim(),
          note: $('fNote').value.trim(),
          aisle: $('fAisle').value,
          channel: $('fChannel').value,
          master_group: $('fGroup').value,
          is_master: $('fIsMaster').checked
        });
      } else {
        const dup = findExistingByName(name);
        if (dup) {
          const patch = { status: 'needed' };
          if ($('fQty').value.trim()) patch.qty = $('fQty').value.trim();
          if ($('fUnit').value.trim()) patch.unit = $('fUnit').value.trim();
          if ($('fNote').value.trim()) patch.note = $('fNote').value.trim();
          updateItem(dup.id, patch);
          showToast(`„${dup.name}“ existierte bereits — aktualisiert & auf die Liste gesetzt.`);
        } else {
          const isMaster = $('fIsMaster').checked;
          addItem({
            id: makeSlugId(isMaster ? 'm' : 'r', name),
            name,
            master_group: $('fGroup').value,
            aisle: $('fAisle').value,
            channel: $('fChannel').value,
            status: 'needed',
            qty: $('fQty').value.trim(),
            unit: $('fUnit').value.trim(),
            note: $('fNote').value.trim(),
            is_master: isMaster
          });
        }
      }

      closeModal('itemModal');
      commit();
    });

    $('btnDeleteItem').addEventListener('click', () => {
      const id = $('fId').value.trim();
      const item = findItem(id);
      if (!item) return;
      const snapshots = removeItems([id]);
      closeModal('itemModal');
      commit();
      showUndoToast(`„${item.name}“ gelöscht.`, snapshots);
    });

    // Plan form submit
    $('planForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const slot = $('pSlot').value;
      const entry = state.wochenplan.find((w) => w.slot === slot);
      if (entry) {
        const patch = {
          dish: $('pDish').value.trim(),
          portions: $('pPortions').value.trim() || '2',
          notes: $('pNotes').value.trim()
        };
        const changed = PLAN_FIELDS.filter((f) => entry[f] !== patch[f]);
        if (changed.length) {
          Object.assign(entry, patch);
          entry.updated_at = nowIso();
          recordPlanChange(slot, changed);
        }
        saveState();
        closeModal('planModal');
        renderWochenplan();
        scheduleAutoSync();
      }
    });

    // Settings actions
    $('btnToggleToken').addEventListener('click', () => {
      const input = $('sApiToken');
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      $('btnToggleToken').textContent = hidden ? 'Verbergen' : 'Zeigen';
    });

    $('btnSaveAndTest').addEventListener('click', async () => {
      state.settings.apiUrl = $('sApiUrl').value.trim();
      state.settings.apiToken = $('sApiToken').value.trim();
      saveState();
      try {
        const res = await apiCall({ action: 'ping' });
        showToast(`Verbunden mit „${res.sheetName}“ (${res.itemCount} Artikel).`);
        closeModal('settingsModal');
        await syncWithServer({ silent: true });
      } catch (err) {
        showToast(`Verbindung fehlgeschlagen: ${err.message}`, 4000);
      }
    });

    $('btnForcePull').addEventListener('click', async () => {
      if (!confirm('Lokale ungesyncte Änderungen verwerfen und Stand aus dem Google Sheet laden?')) return;
      closeModal('settingsModal');
      await syncWithServer({ silent: false, forcePull: true });
    });

    $('btnExportJson').addEventListener('click', () => {
      const payload = {
        exportedAt: nowIso(),
        items: state.items,
        wochenplan: state.wochenplan
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `einkaufsplaner-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    });

    $('fileImportJson').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data.items)) throw new Error('Ungültiges JSON-Format');
        state.items = data.items;
        if (Array.isArray(data.wochenplan)) state.wochenplan = data.wochenplan;
        state.itemChanges = Object.fromEntries(
          state.items.map((i) => [i.id, { fields: [...ITEM_FIELDS], isNew: true }])
        );
        state.planChanges = Object.fromEntries(
          state.wochenplan.map((w) => [w.slot, { fields: [...PLAN_FIELDS] }])
        );
        saveState();
        closeModal('settingsModal');
        render();
        showToast(`${state.items.length} Artikel importiert.`);
        scheduleAutoSync();
      } catch (err) {
        showToast(`Import-Fehler: ${err.message}`);
      } finally {
        e.target.value = '';
      }
    });

    $('btnResetLocal').addEventListener('click', async () => {
      if (!confirm('Lokalen Cache komplett leeren und Master-Liste neu laden?')) return;
      localStorage.removeItem(STORAGE_KEY);
      state = structuredClone(DEFAULT_STATE);
      await ensureSeedData();
      closeModal('settingsModal');
      render();
      showToast('Zurückgesetzt.');
    });

    // Online & Tab-Resume auto-sync
    window.addEventListener('online', autoSync);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wakeLockRefused = false;
      updateWakeLock();
      if (document.visibilityState === 'visible') autoSync();
    });
  }

  // --- App-Updates (Service Worker) ---
  let appUpdatePending = false;
  let swRegistration = null;
  let lastSwUpdateCheck = Date.now();

  // Neue Version erst laden, wenn der Nutzer gerade nichts tut (kein Modal, keine Eingabe, kein Sync).
  // Alle Daten liegen bereits in localStorage, ein Reload verliert also nichts.
  function maybeApplyAppUpdate() {
    if (!appUpdatePending) return;
    const modalOpen = document.querySelector('.modal-backdrop:not(.hidden)');
    const el = document.activeElement;
    const typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.value;
    const quickAddDraft = $('quickAddInput').value.trim();
    if (isSyncing || modalOpen || typing || quickAddDraft || undoToastActive) return;
    appUpdatePending = false;
    window.location.reload();
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Bei der Erstinstallation übernimmt der SW die Seite einmal (clients.claim) — das ist kein Update.
    let ignoreNextControllerChange = !navigator.serviceWorker.controller;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (ignoreNextControllerChange) {
        ignoreNextControllerChange = false;
        return;
      }
      appUpdatePending = true;
      maybeApplyAppUpdate();
    });

    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { swRegistration = reg; })
      .catch(() => {});

    // iOS/Android-PWAs werden oft nur "resumed" statt neu geladen -> dann aktiv auf Updates prüfen.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (swRegistration && navigator.onLine && Date.now() - lastSwUpdateCheck > SW_UPDATE_CHECK_INTERVAL_MS) {
        lastSwUpdateCheck = Date.now();
        swRegistration.update().catch(() => {});
      }
      maybeApplyAppUpdate();
    });
  }

  // --- Boot ---
  async function init() {
    registerServiceWorker();
    if (state.inflight) {
      // App wurde mitten im Sync beendet: Ergebnis unbekannt -> erneut senden (idempotent)
      restoreInflight();
      saveState();
    }
    await ensureSeedData();
    bindEvents();
    render();
    if (hasSyncConfig() && navigator.onLine) {
      syncWithServer({ silent: true });
    }
  }

  init();
})();
