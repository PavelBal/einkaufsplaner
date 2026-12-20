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
 */

const FALLBACK_TOKEN = 'HIER-DEIN-GEHEIMES-TOKEN-EINTRAGEN';

const ITEMS_SHEET_NAME = 'Items';
const PLAN_SHEET_NAME = 'Wochenplan';

const ITEM_HEADERS = [
  'id', 'name', 'master_group', 'aisle', 'channel',
  'status', 'qty', 'unit', 'note', 'is_master', 'updated_at'
];

const PLAN_HEADERS = ['slot', 'dish', 'portions', 'notes', 'updated_at'];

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

function readSheetObjects_(sheet, expectedHeaders) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), expectedHeaders.length);
  const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = values[0].map((h) => String(h || '').trim().toLowerCase());

  const out = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (row.every((c) => String(c || '').trim() === '')) continue;
    const obj = {};
    expectedHeaders.forEach((key) => {
      const idx = headers.indexOf(key);
      const raw = idx >= 0 ? row[idx] : '';
      if (key === 'is_master') {
        obj[key] = toBool_(raw);
      } else {
        obj[key] = raw === null || raw === undefined ? '' : String(raw).trim();
      }
    });
    if (obj.id || obj.slot) out.push(obj);
  }
  return out;
}

function writeSheetObjects_(sheet, headers, objects) {
  const numCols = headers.length;
  const rows = objects.map((obj) =>
    headers.map((h) => {
      if (h === 'is_master') return Boolean(obj[h]);
      return obj[h] === undefined || obj[h] === null ? '' : obj[h];
    })
  );

  // Header sicherstellen
  sheet.getRange(1, 1, 1, numCols).setValues([headers]);

  const existingLastRow = sheet.getLastRow();
  if (rows.length > 0) {
    sheet.getRange(2, 1, rows.length, numCols).setValues(rows);
  }
  // Überschüssige alte Zeilen sauber leeren
  const clearStart = rows.length + 2;
  if (existingLastRow >= clearStart) {
    sheet.getRange(clearStart, 1, existingLastRow - clearStart + 1, numCols).clearContent();
  }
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
    return jsonOut_({ ok: false, error: 'Sheet ist kurzzeitig gesperrt. Bitte erneut versuchen.' });
  }

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const itemsSheet = ss.getSheetByName(ITEMS_SHEET_NAME);
    const planSheet = ss.getSheetByName(PLAN_SHEET_NAME);

    if (!itemsSheet || !planSheet) {
      return jsonOut_({ ok: false, error: 'Tabs "Items" oder "Wochenplan" nicht gefunden.' });
    }

    const action = String(payload.action || 'pull').toLowerCase();
    let items = readSheetObjects_(itemsSheet, ITEM_HEADERS);
    let wochenplan = readSheetObjects_(planSheet, PLAN_HEADERS);

    if (action === 'ping') {
      return jsonOut_({
        ok: true,
        serverTime: new Date().toISOString(),
        sheetName: ss.getName(),
        itemCount: items.length
      });
    }

    if (action === 'sync') {
      const deletions = Array.isArray(payload.deletions) ? new Set(payload.deletions.map(String)) : new Set();
      const upserts = Array.isArray(payload.upserts) ? payload.upserts : [];
      const planUpserts = Array.isArray(payload.wochenplanUpserts) ? payload.wochenplanUpserts : [];

      let itemsChanged = false;
      let planChanged = false;

      // 1. Löschungen anwenden
      if (deletions.size > 0) {
        const before = items.length;
        items = items.filter((item) => !deletions.has(String(item.id)));
        if (items.length !== before) itemsChanged = true;
      }

      // 2. Upserts anwenden (Match per ID, Fallback per normalisiertem Namen gegen Duplikate)
      upserts.forEach((incoming) => {
        if (!incoming || !incoming.name) return;
        const incId = String(incoming.id || '').trim();
        const normName = normalizeName_(incoming.name);

        let idx = items.findIndex((i) => i.id === incId);
        if (idx === -1 && normName) {
          idx = items.findIndex((i) => normalizeName_(i.name) === normName);
        }

        const clean = {
          id: idx >= 0 ? items[idx].id : (incId || 'r-' + normName.replace(/\s+/g, '-')),
          name: String(incoming.name).trim(),
          master_group: String(incoming.master_group || 'Rezept / Einmalig').trim(),
          aisle: String(incoming.aisle || '3. Trockensortiment & Backwaren').trim(),
          channel: String(incoming.channel || 'supermarkt').trim().toLowerCase(),
          status: String(incoming.status || 'needed').trim().toLowerCase(),
          qty: String(incoming.qty || '').trim(),
          unit: String(incoming.unit || '').trim(),
          note: String(incoming.note || '').trim(),
          is_master: toBool_(incoming.is_master),
          updated_at: String(incoming.updated_at || new Date().toISOString()).trim()
        };

        if (idx >= 0) {
          items[idx] = clean;
        } else {
          items.push(clean);
        }
        itemsChanged = true;
      });

      // 3. Wochenplan-Updates anwenden
      planUpserts.forEach((incoming) => {
        if (!incoming || !incoming.slot) return;
        const idx = wochenplan.findIndex((w) => w.slot === incoming.slot);
        const clean = {
          slot: String(incoming.slot).trim(),
          dish: String(incoming.dish || '').trim(),
          portions: String(incoming.portions || '2').trim(),
          notes: String(incoming.notes || '').trim(),
          updated_at: String(incoming.updated_at || new Date().toISOString()).trim()
        };
        if (idx >= 0) {
          wochenplan[idx] = clean;
        } else {
          wochenplan.push(clean);
        }
        planChanged = true;
      });

      if (itemsChanged) writeSheetObjects_(itemsSheet, ITEM_HEADERS, items);
      if (planChanged) writeSheetObjects_(planSheet, PLAN_HEADERS, wochenplan);
    }

    return jsonOut_({
      ok: true,
      serverTime: new Date().toISOString(),
      items: items,
      wochenplan: wochenplan
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}
