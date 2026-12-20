# Einkaufsplaner (Zero-Build PWA + Gemini Bidirektional-Sync)

Mobile-first Einkaufs- und Vorrats-App für GitHub Pages (`https://pavelbal.github.io/einkaufsplaner/`), synchronisiert über ein Google Sheet (`Einkaufsplaner DB`) mit dem Gemini-Skill `einkaufsplaner`.

## Architektur

```text
[Gemini App / Skill] ──(liest & schreibt nativ)──► [Google Sheet: Einkaufsplaner DB]
                                                             ▲
                                                             │ JSON API (Apps Script, POST text/plain)
                                                             ▼
[GitHub Pages PWA] ◄──(Offline-First Delta-Sync)──► [localStorage]
```

* **Zero-Build:** Reines HTML/CSS/Vanilla JS ohne Bundler — direkt auf GitHub Pages deploybar und ideal zur Weiterentwicklung mit Claude Code.
* **Offline-First:** Änderungen im Supermarkt werden lokal gepuffert (`dirtyItemIds` / `deletedItemIds`) und per Delta-Sync (`upserts` + `deletions`) gemergt, ohne Gemini-Einträge im Sheet zu überschreiben.
* **2 Modi:**
  1. **Vorrats-Check:** Master-Checkliste nach 6 Bereichen. **Angekreuzt = brauche ich** (`status: needed`).
  2. **Einkaufen:** Sortiert nach den 5 Supermarkt-Gängen, Wochenplan-Karte oben, Kanal-Filter (`Alle` / `Supermarkt` / `Online`), Quick-Add mit Duplikat-Schutz und „Einkauf abschließen“.

## Einrichtung (ca. 3 Minuten)

### 1. Google Apps Script aktivieren
1. Öffne dein Google Sheet **`Einkaufsplaner DB`**.
2. Wähle **Erweiterungen → Apps Script**.
3. Ersetze den Inhalt von `Code.gs` durch `apps-script/Code.gs` aus diesem Repo.
4. Setze ein eigenes Passwort (entweder unter **Projekteinstellungen → Skripteigenschaften** als `API_TOKEN` oder direkt in `FALLBACK_TOKEN`).
5. Klicke oben rechts auf **Bereitstellen → Neue Bereitstellung**:
   - Typ: **Web-App**
   - Ausführen als: **Ich**
   - Zugriff: **Jeder**
6. Kopiere die erzeugte `/exec`-URL.

### 2. GitHub Pages aktivieren
1. Neues GitHub-Repository `einkaufsplaner` erstellen und alle Dateien pushen.
2. Im Repo: **Settings → Pages → Source: Deploy from a branch (`main` / `/ (root)`)**.
3. URL am Smartphone öffnen (`https://pavelbal.github.io/einkaufsplaner/`) und über das Browser-Menü **„Zum Startbildschirm hinzufügen“** als PWA installieren.
4. In der App auf **⚙ (Einstellungen)** tippen, Web-App-URL & API-Token eintragen und **„Speichern & Verbindung testen“** drücken.

## Datenmodell (`Einkaufsplaner DB`)

### Tab `Items`
`id | name | master_group | aisle | channel | status | qty | unit | note | is_master | updated_at`

- `status`: `stock` | `needed` | `bought`
- `channel`: `supermarkt` | `online`
- `is_master`: `TRUE` (bleibt nach Einkauf als `stock` erhalten) | `FALSE` (Einmal-/Rezept-Artikel, wird beim Abschließen gelöscht)

### Tab `Wochenplan`
`slot | dish | portions | notes | updated_at`

## Hinweis für Claude Code
- Keine Build-Tools oder `npm`-Abhängigkeiten erforderlich; lokale Vorschau z. B. via `python -m http.server 8080`.
- **Bei jedem Deploy `CACHE_VERSION` in `sw.js` hochzählen** (z. B. `v2` → `v3`). Nur eine geänderte `sw.js` löst auf installierten PWAs ein sauberes Update aus; die App lädt die neue Version automatisch, sobald kein Dialog offen ist und kein Sync läuft. Ohne Bump kommen Änderungen nur verzögert (Stale-while-revalidate, frühestens beim übernächsten Start) an.
- Der Apps-Script-Endpunkt nutzt bewusst `Content-Type: text/plain;charset=utf-8`, um CORS-Preflights (`OPTIONS`) zu umgehen, da Google Apps Script keine Preflights beantwortet.
