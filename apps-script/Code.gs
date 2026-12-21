/**
 * Einkaufsplaner DB — Bidirektionale JSON-API (Google Apps Script)
 *
 * SETUP (ca. 2 Minuten):
 * 1. Öffne das Google Sheet "Einkaufsplaner DB".
 * 2. Menü: Erweiterungen -> Apps Script.
 * 3. Diesen gesamten Code in Code.gs einfügen.
 * 4. Unten bei FALLBACK_TOKEN ein eigenes geheimes Passwort eintragen
 *    (oder sauberer: Projekteinstellungen -> Skripteigenschaften -> API_TOKEN setzen).
 * 5. Oben rechts: Bereitstellen -> Neue Bereitstellung -> Typ: Web-App
 *    - Ausführen als: Ich
 *    - Zugriff: Jeder (geschützt durch dein API_TOKEN)
 * 6. Web-App-URL + Token in der Einkaufsplaner-App unter ⚙ (Einstellungen) eintragen.
 *
 * UPDATE: Bereitstellen -> Bereitstellungen verwalten -> (Stift) -> Version: "Neue Version".
 *         So bleibt die /exec-URL gleich.
 *
 * SYNC-PROTOKOLL (seit API v2):
 * - Das Sheet wird nie komplett neu geschrieben. Es werden nur betroffene Zellen gepatcht,
 *   neue Zeilen angehängt und gelöschte Zeilen einzeln entfernt. Parallele Änderungen durch
 *   Gemini in anderen Zeilen/Spalten bleiben dadurch erhalten.
 * - Upserts tragen optional `_changed` (geänderte Felder) und `_new` (lokal neu angelegt).
 *   Nur die Felder aus `_changed` werden geschrieben. Ohne `_changed` (alte App-Version)
 *   werden alle Felder geschrieben.
 * - Existiert die ID nicht mehr und ist der Artikel nicht neu, wurde er im Sheet gelöscht:
 *   Die Löschung gewinnt, der Artikel landet in `skipped`.
 * - Neue Artikel mit gleichem (normalisiertem) Namen wie eine bestehende Zeile werden
 *   in diese Zeile gemergt (Status + nicht-leere Menge/Einheit/Notiz). Die Zuordnung
 *   alte -> neue ID steht in `idMap`.
 * - Zeilen ohne `id` (z. B. von Gemini angelegt) bekommen automatisch eine ID.
 */

const FALLBACK_TOKEN = 'HIER-DEIN-GEHEIMES-TOKEN-EINTRAGEN';

const ITEMS_SHEET_NAME = 'Items';
const PLAN_SHEET_NAME = 'Wochenplan';

const ITEM_HEADERS = [
  'id', 'name', 'master_group', 'aisle', 'channel',
  'status', 'qty', 'unit', 'note', 'is_master', 'updated_at'
];
const PLAN_HEADERS = ['slot', 'dish', 'portions', 'notes', 'updated_at'];

const ITEM_EDITABLE = ['name', 'master_group', 'aisle', 'channel', 'status', 'qty', 'unit', 'note', 'is_master'];
const PLAN_EDITABLE = ['dish', 'portions', 'notes'];

const STATUS_VALUES = ['stock', 'needed', 'bought'];
const CHANNEL_VALUES = ['supermarkt', 'online'];

const ITEM_DEFAULTS = {
  master_group: 'Rezept / Einmalig',
  aisle: '3. Trockensortiment & Backwaren',
  channel: 'supermarkt',
  status: 'needed',
  qty: '',
  unit: '',
  note: '',
  is_master: false
};

function getApiToken_() {
  const prop = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  return (prop || FALLBACK_TOKEN || '').trim();
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function normalizeName_(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function toBool_(val) {
  if (typeof val === 'boolean') return val;
  return String(val || '').trim().toUpperCase() === 'TRUE';
}

function cellToString_(raw) {
  if (raw === null || raw === undefined) return '';
  if (raw instanceof Date) return raw.toISOString();
  return String(raw).trim();
}

// Wert für ein Feld bereinigen. Gibt `undefined` zurück, wenn der Wert ungültig ist
// (dann wird das Feld nicht geschrieben).
function cleanValue_(field, value) {
  if (field === 'is_master') return toBool_(value);
  const str = String(value === null || value === undefined ? '' : value).trim();
  if (field === 'status') {
    const s = str.toLowerCase();
    return STATUS_VALUES.indexOf(s) >= 0 ? s : undefined;
  }
  if (field === 'channel') {
    const c = str.toLowerCase();
    return CHANNEL_VALUES.indexOf(c) >= 0 ? c : undefined;
  }
  if (field === 'name' && !str) return undefined;
  return str;
}

function makeId_(name) {
  const slug = normalizeName_(name).replace(/\s+/g, '-').slice(0, 36) || 'item';
  return 'g-' + slug + '-' + Math.random().toString(36).slice(2, 6);
}

/**
 * Liest ein Tab als Tabelle mit Zeilennummern. Die Spaltenreihenfolge im Sheet ist egal,
 * Zuordnung erfolgt über die Kopfzeile. Das Schema wird NICHT verändert.
 */
function readTable_(sheet, expectedHeaders, keyField) {
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();

  if (lastRow < 1 || lastCol < 1) {
    // Komplett leeres Tab: Kopfzeile anlegen
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    return readTable_(sheet, expectedHeaders, keyField);
  }

  const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = values[0].map((h) => String(h || '').trim().toLowerCase());
  const col = {};
  expectedHeaders.forEach((h) => { col[h] = headers.indexOf(h); });
  if (col[keyField] < 0) {
    throw new Error('Spalte "' + keyField + '" fehlt im Tab "' + sheet.getName() + '".');
  }

  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const raw = values[r];
    if (raw.every((c) => String(c === null || c === undefined ? '' : c).trim() === '')) continue;
    const obj = {};
    expectedHeaders.forEach((h) => {
      const idx = col[h];
      const v = idx >= 0 ? raw[idx] : '';
      obj[h] = h === 'is_master' ? toBool_(v) : cellToString_(v);
    });
    rows.push({ rowNum: r + 1, obj: obj, deleted: false });
  }
  return { sheet: sheet, headers: headers, col: col, rows: rows, keyField: keyField };
}

function findRow_(table, key) {
  if (!key) return null;
  for (let i = 0; i < table.rows.length; i++) {
    const row = table.rows[i];
    if (!row.deleted && row.obj[table.keyField] === key) return row;
  }
  return null;
}

// Schreibt nur die angegebenen Felder in die Zellen einer bestehenden Zeile.
function patchRow_(table, row, values) {
  Object.keys(values).forEach((field) => {
    const idx = table.col[field];
    if (idx === undefined || idx < 0) return; // Spalte existiert im Sheet nicht -> ignorieren
    table.sheet.getRange(row.rowNum, idx + 1).setValue(values[field]);
    row.obj[field] = values[field];
  });
}

// Hängt eine neue Zeile an (appendRow überschreibt keine parallel angelegten Zeilen).
function appendRow_(table, obj) {
  const rowValues = table.headers.map((h) => {
    if (!(h in obj)) return '';
    return obj[h] === undefined || obj[h] === null ? '' : obj[h];
  });
  table.sheet.appendRow(rowValues);
  const row = { rowNum: table.sheet.getLastRow(), obj: obj, deleted: false };
  table.rows.push(row);
  return row;
}

// Löscht markierte Zeilen von unten nach oben und prüft vorher, ob die ID noch passt.
function flushDeletions_(table) {
  const idCol = table.col[table.keyField] + 1;
  table.rows
    .filter((row) => row.deleted && row.rowNum)
    .sort((a, b) => b.rowNum - a.rowNum)
    .forEach((row) => {
      const current = cellToString_(table.sheet.getRange(row.rowNum, idCol).getValue());
      if (current === row.obj[table.keyField]) table.sheet.deleteRow(row.rowNum);
    });
}

// Vergibt IDs für Zeilen, die ohne ID im Sheet stehen (z. B. von Gemini angelegt).
function ensureItemIds_(table) {
  const used = {};
  table.rows.forEach((row) => { if (row.obj.id) used[row.obj.id] = true; });
  table.rows.forEach((row) => {
    if (row.obj.id || !row.obj.name) return;
    let id = makeId_(row.obj.name);
    while (used[id]) id = makeId_(row.obj.name);
    used[id] = true;
    patchRow_(table, row, { id: id });
  });
}

function aliveObjects_(table) {
  return table.rows
    .filter((row) => !row.deleted && row.obj[table.keyField])
    .map((row) => row.obj);
}

function applyItemUpserts_(table, upserts, result) {
  upserts.forEach((incoming) => {
    if (!incoming || (!incoming.id && !incoming.name)) return;
    const incId = String(incoming.id || '').trim();
    const isNew = incoming._new === undefined ? true : Boolean(incoming._new);
    const changed = Array.isArray(incoming._changed)
      ? incoming._changed.filter((f) => ITEM_EDITABLE.indexOf(f) >= 0)
      : ITEM_EDITABLE.slice();

    const clean = {};
    changed.forEach((f) => {
      const v = cleanValue_(f, incoming[f]);
      if (v !== undefined) clean[f] = v;
    });
    const updatedAt = cleanValue_('updated_at', incoming.updated_at) || new Date().toISOString();

    let row = findRow_(table, incId);
    let matchedByName = false;
    if (!row) {
      const normName = normalizeName_(incoming.name);
      if (normName) {
        row = table.rows.find((r) => !r.deleted && r.obj.id && normalizeName_(r.obj.name) === normName) || null;
        matchedByName = Boolean(row);
      }
    }

    if (row) {
      let patch = clean;
      if (matchedByName) {
        // Merge statt Überschreiben: Stammdaten (Gang, Kanal, Gruppe, Master) aus dem Sheet behalten,
        // nur Status und nicht-leere Menge/Einheit/Notiz übernehmen.
        patch = {};
        if ('status' in clean) patch.status = clean.status;
        ['qty', 'unit', 'note'].forEach((f) => {
          if (clean[f]) patch[f] = clean[f];
        });
        if (incId && incId !== row.obj.id) result.idMap[incId] = row.obj.id;
      }
      if (Object.keys(patch).length) {
        patch.updated_at = updatedAt;
        patchRow_(table, row, patch);
      }
    } else if (isNew) {
      if (!clean.name) return;
      const obj = {};
      ITEM_HEADERS.forEach((h) => {
        obj[h] = h in clean ? clean[h] : (h in ITEM_DEFAULTS ? ITEM_DEFAULTS[h] : '');
      });
      obj.id = incId || makeId_(clean.name);
      obj.updated_at = updatedAt;
      appendRow_(table, obj);
    } else {
      // Im Sheet gelöscht, während die App eine Änderung offen hatte -> Löschung gewinnt.
      result.skipped.push({ id: incId, name: String(incoming.name || incId) });
    }
  });
}

function applyPlanUpserts_(table, upserts) {
  upserts.forEach((incoming) => {
    if (!incoming || !incoming.slot) return;
    const slot = String(incoming.slot).trim();
    const changed = Array.isArray(incoming._changed)
      ? incoming._changed.filter((f) => PLAN_EDITABLE.indexOf(f) >= 0)
      : PLAN_EDITABLE.slice();
    const patch = {};
    changed.forEach((f) => { patch[f] = cleanValue_(f, incoming[f]); });
    patch.updated_at = cleanValue_('updated_at', incoming.updated_at) || new Date().toISOString();

    const row = findRow_(table, slot);
    if (row) {
      patchRow_(table, row, patch);
    } else {
      const obj = { slot: slot, dish: '', portions: '2', notes: '', updated_at: '' };
      Object.keys(patch).forEach((k) => { obj[k] = patch[k]; });
      appendRow_(table, obj);
    }
  });
}

function doGet() {
  return jsonOut_({
    ok: true,
    message: 'Einkaufsplaner API aktiv. Nutze POST (text/plain) mit JSON-Body & Token.'
  });
}

function doPost(e) {
  let payload;
  try {
    payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonOut_({ ok: false, error: 'Ungültiges JSON im Request-Body.' });
  }

  const expectedToken = getApiToken_();
  if (!expectedToken || expectedToken === 'HIER-DEIN-GEHEIMES-TOKEN-EINTRAGEN') {
    return jsonOut_({ ok: false, error: 'API_TOKEN wurde in Apps Script noch nicht gesetzt.' });
  }
  if (String(payload.token || '').trim() !== expectedToken) {
    return jsonOut_({ ok: false, error: 'Ungültiges API-Token.' });
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (err) {
    return jsonOut_({ ok: false, retryable: true, error: 'Sheet ist kurzzeitig gesperrt. Bitte erneut versuchen.' });
  }

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const itemsSheet = ss.getSheetByName(ITEMS_SHEET_NAME);
    const planSheet = ss.getSheetByName(PLAN_SHEET_NAME);

    if (!itemsSheet || !planSheet) {
      return jsonOut_({ ok: false, error: 'Tabs "Items" oder "Wochenplan" nicht gefunden.' });
    }

    const action = String(payload.action || 'pull').toLowerCase();
    const items = readTable_(itemsSheet, ITEM_HEADERS, 'id');

    if (action === 'ping') {
      return jsonOut_({
        ok: true,
        apiVersion: 2,
        serverTime: new Date().toISOString(),
        sheetName: ss.getName(),
        itemCount: items.rows.length
      });
    }

    ensureItemIds_(items);
    const plan = readTable_(planSheet, PLAN_HEADERS, 'slot');
    const result = { idMap: {}, skipped: [] };

    if (action === 'sync') {
      const deletions = Array.isArray(payload.deletions) ? payload.deletions.map(String) : [];
      const upserts = Array.isArray(payload.upserts) ? payload.upserts : [];
      const planUpserts = Array.isArray(payload.wochenplanUpserts) ? payload.wochenplanUpserts : [];

      // 1. Löschungen logisch zuerst (damit Löschen + Wiederherstellen im selben Request funktioniert),
      //    physisch erst am Ende, damit die Zeilennummern für Patches gültig bleiben.
      deletions.forEach((id) => {
        const row = findRow_(items, id);
        if (row) row.deleted = true;
      });

      // 2. Feldweise Upserts
      applyItemUpserts_(items, upserts, result);
      applyPlanUpserts_(plan, planUpserts);

      // 3. Zeilen physisch löschen
      flushDeletions_(items);
    }

    return jsonOut_({
      ok: true,
      apiVersion: 2,
      serverTime: new Date().toISOString(),
      items: aliveObjects_(items),
      wochenplan: aliveObjects_(plan),
      idMap: result.idMap,
      skipped: result.skipped
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}
