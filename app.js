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

  const DEFAULT_STATE = {
    items: [],
    wochenplan: [
      { slot: 'Donnerstag (Schnellgericht)', dish: '', portions: '2', notes: 'Optional 15-Min-Gericht nach dem Einkauf', updated_at: '' },
      { slot: 'Wochenende 1', dish: '', portions: '2', notes: '', updated_at: '' },
      { slot: 'Wochenende 2', dish: '', portions: '2', notes: '', updated_at: '' }
    ],
    dirtyItemIds: [],
    deletedItemIds: [],
    dirtyPlanSlots: [],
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
      wochenplanCollapsed: false
    }
  };

  let state = loadState();
  const AUTO_SYNC_DELAY_MS = 1800;
  const FOLLOW_UP_SYNC_DELAY_MS = 500;

  let syncTimer = null;
  let isSyncing = false;
  let resyncRequested = false;   // Sync-Trigger, der während eines laufenden Requests einging
  let forcePullRequested = false;
  let lastSyncError = null;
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

  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_STATE);
      const parsed = JSON.parse(raw);
      return {
        ...structuredClone(DEFAULT_STATE),
        ...parsed,
        settings: { ...DEFAULT_STATE.settings, ...(parsed.settings || {}) },
        ui: { ...DEFAULT_STATE.ui, ...(parsed.ui || {}) }
      };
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

  function markItemDirty(id) {
    if (!state.dirtyItemIds.includes(id)) state.dirtyItemIds.push(id);
    state.deletedItemIds = state.deletedItemIds.filter((d) => d !== id);
  }

  function markItemDeleted(id) {
    if (!state.deletedItemIds.includes(id)) state.deletedItemIds.push(id);
    state.dirtyItemIds = state.dirtyItemIds.filter((d) => d !== id);
  }

  function markPlanDirty(slot) {
    if (!state.dirtyPlanSlots.includes(slot)) state.dirtyPlanSlots.push(slot);
  }

  function pendingCount() {
    return state.dirtyItemIds.length + state.deletedItemIds.length + state.dirtyPlanSlots.length;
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

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, token })
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Unbekannter API-Fehler');
    return data;
  }

  // Merged die Server-Antwort mit lokalen Änderungen, die während des Requests entstanden sind.
  // `sent` enthält den Snapshot (ID -> updated_at) dessen, was mit dem Request übertragen
  // (bzw. bei forcePull bewusst verworfen) wurde.
  function applyServerResponse(data, sent) {
    // 1. Welche lokalen Änderungen sind noch NICHT beim Server angekommen?
    const localById = new Map(state.items.map((i) => [i.id, i]));
    const stillDirtyItems = state.dirtyItemIds.filter((id) => {
      if (!sent.items.has(id)) return true; // erst während des Requests dirty geworden
      const item = localById.get(id);
      return Boolean(item) && item.updated_at !== sent.items.get(id); // nach dem Senden erneut geändert
    });
    const stillDeleted = state.deletedItemIds.filter((id) => !sent.deletions.has(id));

    const localPlanBySlot = new Map(state.wochenplan.map((w) => [w.slot, w]));
    const stillDirtyPlan = state.dirtyPlanSlots.filter((slot) => {
      if (!sent.plan.has(slot)) return true;
      const entry = localPlanBySlot.get(slot);
      return Boolean(entry) && entry.updated_at !== sent.plan.get(slot);
    });

    // 2. Items: Server-Stand als Basis, ungesyncte lokale Änderungen darüberlegen.
    if (Array.isArray(data.items)) {
      const dirtySet = new Set(stillDirtyItems);
      const deletedSet = new Set(stillDeleted);
      const merged = data.items
        .filter((i) => !deletedSet.has(i.id))
        .map((i) => (dirtySet.has(i.id) && localById.has(i.id) ? localById.get(i.id) : i));
      const mergedIds = new Set(merged.map((i) => i.id));
      for (const id of stillDirtyItems) {
        if (!mergedIds.has(id) && localById.has(id)) merged.push(localById.get(id));
      }
      state.items = merged;
    }

    // 3. Wochenplan analog
    if (Array.isArray(data.wochenplan) && data.wochenplan.length) {
      const dirtySlots = new Set(stillDirtyPlan);
      const merged = data.wochenplan.map((w) =>
        dirtySlots.has(w.slot) && localPlanBySlot.has(w.slot) ? localPlanBySlot.get(w.slot) : w
      );
      const mergedSlots = new Set(merged.map((w) => w.slot));
      for (const slot of stillDirtyPlan) {
        if (!mergedSlots.has(slot) && localPlanBySlot.has(slot)) merged.push(localPlanBySlot.get(slot));
      }
      state.wochenplan = merged;
    }

    // 4. Nur noch tatsächlich ungesyncte Änderungen behalten
    state.dirtyItemIds = stillDirtyItems.filter((id) => state.items.some((i) => i.id === id));
    state.deletedItemIds = stillDeleted;
    state.dirtyPlanSlots = stillDirtyPlan;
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
    renderSyncStatus();
    $('btnSync').classList.add('spinning');

    // Snapshot VOR dem Request: exakt diese Versionen gelten nach Erfolg als synchronisiert.
    const sent = {
      items: new Map(),
      deletions: new Set(state.deletedItemIds),
      plan: new Map()
    };
    const upserts = [];
    for (const id of state.dirtyItemIds) {
      const item = state.items.find((i) => i.id === id);
      sent.items.set(id, item ? item.updated_at : null);
      if (item) upserts.push({ ...item });
    }
    const wochenplanUpserts = [];
    for (const slot of state.dirtyPlanSlots) {
      const entry = state.wochenplan.find((w) => w.slot === slot);
      sent.plan.set(slot, entry ? entry.updated_at : null);
      if (entry) wochenplanUpserts.push({ ...entry });
    }

    let succeeded = false;
    try {
      const data = forcePull
        ? await apiCall({ action: 'pull' }) // bewusst: Snapshot-Änderungen werden verworfen
        : await apiCall({
            action: 'sync',
            upserts,
            deletions: [...sent.deletions],
            wochenplanUpserts
          });

      applyServerResponse(data, sent);
      state.lastSyncAt = data.serverTime || nowIso();
      lastSyncError = null;
      succeeded = true;
      saveState();
      render();

      if (!silent) showToast('Mit Einkaufsplaner DB synchronisiert.');
    } catch (err) {
      console.error('Sync fehlgeschlagen:', err);
      lastSyncError = err;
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
      } else if (succeeded ? pendingCount() > 0 : followUp) {
        // Nach Erfolg: Edits aus der Flugphase sofort nachschieben.
        // Nach Fehler: nur einmal erneut versuchen, wenn zwischendurch ein Trigger kam (kein Retry-Loop).
        scheduleAutoSync(FOLLOW_UP_SYNC_DELAY_MS);
      }
    }
  }

  // --- Smart Deduplication ---
  function findExistingByName(rawName) {
    const target = normalizeName(rawName);
    if (!target) return null;
    return state.items.find((item) => normalizeName(item.name) === target) || null;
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

  function parseQuickInput(raw) {
    const text = raw.trim();
    const match = text.match(/^(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l|stk|st|bund|packung|pack|dose|dosen|el|tl|zehen)?\s+(.+)$/i);
    if (match) {
      return { qty: match[1], unit: match[2] || '', name: match[3].trim() };
    }
    return { qty: '', unit: '', name: text };
  }

  // --- Item Mutations ---
  function toggleCheckItem(id) {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    item.status = (item.status === 'needed' || item.status === 'bought') ? 'stock' : 'needed';
    item.updated_at = nowIso();
    markItemDirty(item.id);
    saveState();
    render();
    scheduleAutoSync();
  }

  function toggleShopItem(id) {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    item.status = item.status === 'bought' ? 'needed' : 'bought';
    item.updated_at = nowIso();
    markItemDirty(item.id);
    saveState();
    render();
    scheduleAutoSync();
  }

  function toggleChannel(id) {
    const item = state.items.find((i) => i.id === id);
    if (!item) return;
    item.channel = item.channel === 'online' ? 'supermarkt' : 'online';
    item.updated_at = nowIso();
    markItemDirty(item.id);
    saveState();
    render();
    scheduleAutoSync();
  }

  function finishShopping() {
    const activeChannel = state.ui.channelFilter;
    const bought = state.items.filter(
      (i) => i.status === 'bought' && (activeChannel === 'all' || i.channel === activeChannel)
    );
    if (!bought.length) return;

    const scopeLabel = activeChannel === 'all'
      ? 'alle abgehakten Artikel'
      : `alle abgehakten ${activeChannel === 'online' ? 'Online' : 'Supermarkt'}-Artikel`;

    if (!confirm(`${bought.length} Artikel abschließen (${scopeLabel})? Nicht abgehakte Artikel bleiben offen.`)) {
      return;
    }

    const ts = nowIso();
    const toRemoveIds = new Set();

    for (const item of bought) {
      if (item.is_master) {
        item.status = 'stock';
        item.qty = '';
        item.unit = '';
        item.updated_at = ts;
        markItemDirty(item.id);
      } else {
        toRemoveIds.add(item.id);
        markItemDeleted(item.id);
      }
    }

    if (toRemoveIds.size > 0) {
      state.items = state.items.filter((i) => !toRemoveIds.has(i.id));
    }

    saveState();
    render();
    showToast(`${bought.length} Artikel abgeschlossen.`);
    scheduleAutoSync();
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
                      </div>
                      ${noteParts.length ? `<div class="item-note">${escapeHtml(noteParts.join(' · '))}</div>` : ''}
                    </div>
                  </div>
                  <div class="item-actions">
                    <button class="channel-pill ${item.channel === 'online' ? 'online' : ''}" data-toggle-channel="${escapeHtml(item.id)}" type="button" title="Kanal wechseln">
                      ${item.channel === 'online' ? 'Online' : 'Markt'}
                    </button>
                    <button class="mini-btn" data-edit-item="${escapeHtml(item.id)}" type="button" aria-label="Bearbeiten" title="Bearbeiten">✎</button>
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
      const a = AISLES.includes(item.aisle) ? item.aisle : '3. Trockensortiment & Backwaren';
      aisleMap.get(a).push(item);
    }

    let html = '';
    for (const [aisleName, items] of aisleMap.entries()) {
      if (!items.length) continue;
      // Open items first, bought items below
      items.sort((a, b) => (a.status === 'bought') - (b.status === 'bought'));
      const openCount = items.filter((i) => i.status === 'needed').length;

      html += `
        <div class="group-card">
          <div class="group-header" style="cursor: default;">
            <span class="group-title">${escapeHtml(aisleName)}</span>
            <span class="group-badge ${openCount ? 'has-needed' : ''}">${openCount} offen</span>
          </div>
          <div class="group-items">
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
                      </div>
                      ${item.note ? `<div class="item-note">${escapeHtml(item.note)}</div>` : ''}
                    </div>
                  </div>
                  <div class="item-actions">
                    <button class="channel-pill ${item.channel === 'online' ? 'online' : ''}" data-toggle-channel="${escapeHtml(item.id)}" type="button" title="Kanal wechseln">
                      ${item.channel === 'online' ? 'Online' : 'Markt'}
                    </button>
                    <button class="mini-btn" data-edit-item="${escapeHtml(item.id)}" type="button" aria-label="Bearbeiten" title="Bearbeiten">✎</button>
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
      const chBtn = e.target.closest('[data-toggle-channel]');
      if (chBtn) return toggleChannel(chBtn.dataset.toggleChannel);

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

      const parsed = parseQuickInput(raw);
      const existing = findExistingByName(parsed.name);

      if (existing) {
        const wasNeeded = existing.status === 'needed';
        existing.status = 'needed';
        if (parsed.qty) existing.qty = parsed.qty;
        if (parsed.unit) existing.unit = parsed.unit;
        existing.updated_at = nowIso();
        markItemDirty(existing.id);
        showToast(wasNeeded
          ? `„${existing.name}“ steht bereits auf der Liste (aktualisiert).`
          : `„${existing.name}“ aus Vorräten auf die Liste gesetzt.`
        );
      } else {
        const aisle = guessAisle(parsed.name);
        const defaultChannel = state.ui.channelFilter === 'online'
          ? 'online'
          : (aisle === '4. Drogerie, Waschmittel & Haushalt' ? 'online' : 'supermarkt');
        const newItem = {
          id: makeSlugId('r', parsed.name),
          name: parsed.name,
          master_group: 'Rezept / Einmalig',
          aisle,
          channel: defaultChannel,
          status: 'needed',
          qty: parsed.qty,
          unit: parsed.unit,
          note: '',
          is_master: false,
          updated_at: nowIso()
        };
        state.items.push(newItem);
        markItemDirty(newItem.id);
        showToast(`„${newItem.name}“ hinzugefügt.`);
      }

      input.value = '';
      saveState();
      render();
      scheduleAutoSync();
    });

    $('shopList').addEventListener('click', (e) => {
      const chBtn = e.target.closest('[data-toggle-channel]');
      if (chBtn) return toggleChannel(chBtn.dataset.toggleChannel);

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
        const item = state.items.find((i) => i.id === id);
        if (item) {
          item.name = name;
          item.qty = $('fQty').value.trim();
          item.unit = $('fUnit').value.trim();
          item.note = $('fNote').value.trim();
          item.aisle = $('fAisle').value;
          item.channel = $('fChannel').value;
          item.master_group = $('fGroup').value;
          item.is_master = $('fIsMaster').checked;
          item.updated_at = nowIso();
          markItemDirty(item.id);
        }
      } else {
        const dup = findExistingByName(name);
        if (dup) {
          dup.status = 'needed';
          if ($('fQty').value.trim()) dup.qty = $('fQty').value.trim();
          if ($('fUnit').value.trim()) dup.unit = $('fUnit').value.trim();
          if ($('fNote').value.trim()) dup.note = $('fNote').value.trim();
          dup.updated_at = nowIso();
          markItemDirty(dup.id);
          showToast(`„${dup.name}“ existierte bereits — aktualisiert & auf die Liste gesetzt.`);
        } else {
          const isMaster = $('fIsMaster').checked;
          const newItem = {
            id: makeSlugId(isMaster ? 'm' : 'r', name),
            name,
            master_group: $('fGroup').value,
            aisle: $('fAisle').value,
            channel: $('fChannel').value,
            status: 'needed',
            qty: $('fQty').value.trim(),
            unit: $('fUnit').value.trim(),
            note: $('fNote').value.trim(),
            is_master: isMaster,
            updated_at: nowIso()
          };
          state.items.push(newItem);
          markItemDirty(newItem.id);
        }
      }

      saveState();
      closeModal('itemModal');
      render();
      scheduleAutoSync();
    });

    $('btnDeleteItem').addEventListener('click', () => {
      const id = $('fId').value.trim();
      const item = state.items.find((i) => i.id === id);
      if (!item) return;
      if (!confirm(`„${item.name}“ wirklich löschen?`)) return;

      state.items = state.items.filter((i) => i.id !== id);
      markItemDeleted(id);
      saveState();
      closeModal('itemModal');
      render();
      showToast(`„${item.name}“ gelöscht.`);
      scheduleAutoSync();
    });

    // Plan form submit
    $('planForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const slot = $('pSlot').value;
      const entry = state.wochenplan.find((w) => w.slot === slot);
      if (entry) {
        entry.dish = $('pDish').value.trim();
        entry.portions = $('pPortions').value.trim() || '2';
        entry.notes = $('pNotes').value.trim();
        entry.updated_at = nowIso();
        markPlanDirty(slot);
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
        state.dirtyItemIds = state.items.map((i) => i.id);
        state.dirtyPlanSlots = state.wochenplan.map((w) => w.slot);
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
    window.addEventListener('online', () => syncWithServer({ silent: true }));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && hasSyncConfig() && navigator.onLine) {
        syncWithServer({ silent: true });
      }
    });
  }

  // --- App-Updates (Service Worker) ---
  let appUpdatePending = false;
  let swRegistration = null;

  // Neue Version erst laden, wenn der Nutzer gerade nichts tut (kein Modal, keine Eingabe, kein Sync).
  // Alle Daten liegen bereits in localStorage, ein Reload verliert also nichts.
  function maybeApplyAppUpdate() {
    if (!appUpdatePending) return;
    const modalOpen = document.querySelector('.modal-backdrop:not(.hidden)');
    const el = document.activeElement;
    const typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.value;
    if (isSyncing || modalOpen || typing) return;
    appUpdatePending = false;
    window.location.reload();
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return; // Erstinstallation, kein Update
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
      if (swRegistration && navigator.onLine) swRegistration.update().catch(() => {});
      maybeApplyAppUpdate();
    });
  }

  // --- Boot ---
  async function init() {
    registerServiceWorker();
    await ensureSeedData();
    bindEvents();
    render();
    if (hasSyncConfig() && navigator.onLine) {
      syncWithServer({ silent: true });
    }
  }

  init();
})();
