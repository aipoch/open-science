# AIPOCH Open-Science v1.4.8

## ✨ Höhepunkte

- **KI-Antworten werden vorgelesen.** Drücken Sie **Vorlesen** bei einer abgeschlossenen KI-Antwort, um sie über Ihren konfigurierten Sprachdienst anzuhören — lokales Kokoro oder ein externer Anbieter — mit einer eigenen Stimme für AI-Antworten, die unabhängig von der Stimme für Forschungsfilme ist, Steuerungen zum Stoppen und Wiederholen und Wiedergabestatus auf der Schaltfläche. (#5192)
- **Antwortsprache, die sofort beginnt.** Bailian- und Volcengine-Antwortaudio streamt PCM-Chunks und beginnt mit der Wiedergabe, sobald der erste Chunk eintrifft; ein kleiner In-Memory-Cache (bis zu drei Antworten, 16 MiB, zehn Minuten) spielt kürzliche Antworten erneut ab, ohne eine neue Syntheseanfrage. (#5250, #5233)
- **Paketanhang vor dem Export ansehen.** Der Anhangsentwurf öffnet gespeicherte und neu hochgeladene Anhänge — einschließlich Dateien in verschachtelten Ordnern und Ressourcen in ZIP-Archiven — in einem schreibgeschützten Vorschaudialog, ohne den Entwurf zu schließen oder Dateisystempfade preiszugeben. (#5202)
- **Einführungen, die ihre eigenen Ressourcen mitführen.** Eine exportierte Paketeinführung kann im v1-Anhangsindex ihren eigenen Ressourcenordner behalten; veraltete Pakete mit duplizierten Einführungen werden beim erneuten Export normalisiert, und Einführungsbilder werden bei Bedarf geladen, sobald sie in den sichtbaren Bereich gelangen — die alten Obergrenzen von 32 Bildern und 64 MiB entfallen. (#5157, #5175)
- **Suchtreffer werden in Literaturvorschauen hervorgehoben.** Übereinstimmende Begriffe heben sich in Titel, Abstract und Notizen von Literaturergebnissen ab, sodass Sie auf einen Blick erkennen, warum ein Paper gematcht hat — ganz ohne zusätzliche PDF-Analyse oder Netzwerkanfragen. (#5257)
- **Fokussiertes PDF-Lesen.** Bei fokussiertem PDF-Inhalt zoomen `Cmd` + `+` / `Cmd` + `-` unter macOS oder `Ctrl` + `+` / `Ctrl` + `-` unter Windows und Linux nun nur die aktive PDF-Vorschau, während Dokumentliste und Symbolleiste in ihrer Skalierung bleiben. LaTeX übersteht auch Vorschauen von Agenten-Markdown, einschließlich der Klammerbegrenzer `\( … \)` und `\[ … \]`. (#5220, #5214, #5244)

## ⚠️ Umfang und Sicherheit

- **Das Vorlesen einer Antwort sendet diese Antwort an Ihren Sprachdienst.** Der konfigurierte Dienst — lokal oder extern — erhält den Antworttext nach derselben Richtlinie wie die Narration von Forschungsfilmen: nur HTTPS (Loopback-HTTP erlaubt), Weiterleitungen abgelehnt, es können Anbieterkosten entstehen. Synthetisiertes Audio liegt nur wenige Minuten im Arbeitsspeicher der Desktop-App und wird niemals auf die Festplatte geschrieben. Siehe [bekannte Einschränkungen](https://github.com/aipoch/open-science/blob/v1.4.8/docs/known-limitations.md#research-films-present-a-recorded-session) und [Empfänger von Daten](https://github.com/aipoch/open-science/blob/v1.4.8/docs/security.md#data-recipients). (#5192, #5250)
- **Vorschauen von Exportanhängen sind schreibgeschützt und sandboxed.** Die Vorschau eines Anhangs prüft dessen Prüfsumme und öffnet ihn im gemeinsamen Vorschaudialog ohne Hinzufügen-zum-Chat oder Dateisystemzugriff; das Verwerfen oder Abbrechen einer gestaffelten Übertragung entzieht den Zugriff und räumt entpackte Elemente auf. (#5202)
- **Codex-Startdiagnosen bleiben begrenzt.** Wenn ein Codex-Start fehlschlägt, zeichnet die Desktop-App Proxy-Anwesenheit, Loopback-Bypass-Flags, authentifizierte Initialize-Ergebnisse und begrenzte Netzwerkcodes auf — rohe Transportnachrichten, URLs, Header und Anfrageinhalte werden niemals protokolliert. (#5258)

## 🚀 Neue Funktionen

- **Vorlesen für abgeschlossene KI-Antworten** in den Nachrichtenaktionen des Arbeitsbereichs: Markdown und Code werden bereinigt, segmentiert, über die aufgelöste Stimme für AI-Antworten synthetisiert und der Reihe nach abgespielt, mit Live-Status auf der Schaltfläche. (#5192)
- Die Spracheinstellungen zeigen nun drei unabhängige Stimmen — **Standardstimme**, **Stimme für AI-Antworten** und **Stimme für Forschungsfilme** — sodass die Antwortnarration ihre eigene konfigurierte Stimme nutzen kann, ohne die Filmnarration zu berühren. (#5192)
- **Gestreamtes Antwortaudio für Bailian und Volcengine**: PCM-Chunks (24 kHz, 16-Bit-Mono) werden validiert und schrittweise abgespielt und verkürzen die Wartezeit, bevor eine Antwort zu sprechen beginnt; die von der Forschungsfilm-Narration genutzte Complete-Audio-API bleibt unverändert. (#5250)
- Ein **In-Memory-Cache für Antwortsprache** vermeidet wiederholte Synthese für kürzliche Antworten und fügt leichtgewichtige Metriken zu Latenz und Fehlern hinzu; nichts wird auf die Festplatte geschrieben. (#5233)
- **Anhangsvorschau im Anhangsentwurf** nutzt die Renderer-Registry des Arbeitsbereichs, um zu entscheiden, was angezeigt werden kann, prüft sichtbare ZIP-Zeilen einzeln im Arbeitsspeicher, validiert ein Archiv vor dem Entpacken erneut und stellt ausstehende Uploads nach einem Renderer-Neuladen wieder her. (#5202)
- **Einführungsordner im v1-Anhangsindex**: Eine Verzeichniseinführung wird einmal unter `attachment/introduction/` mit ihren relativen Ressourcen gespeichert, veraltete Exporte mit beiden Kopien werden verifiziert und normalisiert, und der Editor listet Einführungsressourcen getrennt von Fachanhängen auf. (#5157)
- **Einführungsbilder bei Bedarf**: Markdown-Bilder werden über anzeigenbereichsbewusste Leases geladen, und HTML-Bilder treffen über verifizierte sandboxed-Nachrichten ein; doppelte Zugriffe werden über den gemeinsamen Bildpool des Renderers geteilt. (#5175)
- **Hervorhebung von Suchtreffern** in der Literaturliste, der Posteingangsliste, Inline-Editoren und der Ergebnistabelle deckt sichtbaren Titel-, Abstract- und Notiztext ab, der explizit von der aktuellen Suche gematcht wird. (#5257)
- **Fokussierter PDF-Tastaturzoom** leitet das Plattform-Zoomkürzel über die bestehenden Fenster- und Renderer-Verträge an die aktive PDF-Vorschau weiter und erhält die Kürzel zur Oberflächenskalierung überall sonst. (#5220)
- `.science`-Paketverweise im Arbeitsbereich tragen nun ein eigenes Science-Symbol, sodass Paketdateien in Dateiansichten erkennbar sind. (#5176)

## 🔧 Verbesserungen

- LaTeX in Vorschauen von Agenten-Markdown wird wie verfasst gerendert, statt entfernt zu werden, und die Klammerbegrenzer `\( … \)` / `\[ … \]` werden neben Dollarbegrenzern unterstützt. (#5214, #5244)
- Codex-Starts führen nach Anbieter-Overrides beide Schreibweisen der Plattform-Loopback-Bypass-Liste zusammen, sodass lokale MCP-Dienste bei aktivem Windows-Proxy erreichbar bleiben; explizite Direktstarts entfernen veraltete Proxys weiterhin. (#5258)
- Schwebende Split-Button-Flächen und Aktivzustände sind vereinheitlicht, kompakte Hinweissteuerungen richten sich an ihrer ersten Zeile aus, und zentrierte Symbolschaltflächen springen bei der Aktivierung nicht mehr. (#5247, #5246, #5263)

## 🐛 Fehlerbehebungen

- **Optionale Werkzeugargumente überstehen den Strict-Modus von Responses.** Funktionswerkzeuge, deren Schema optionale Top-Level-Eigenschaften deklariert, werden mit `strict: false` gesendet, sodass ein planartiges Werkzeug, das entweder Inhalt oder eine Entscheidung akzeptiert, nicht mehr mitten in der Sitzung an der Schema-Normalisierung scheitert. (#5224)
- **Mehrteilige Responses-Sitzungen scheitern nicht mehr mit HTTP 400.** Assistant-Text wird nun als ordnungsgemäße `output_text`-Blöcke statt als `input_text` wiedergegeben, sodass rollenvalidierende Endpunkte Folgeanfragen akzeptieren, die eine vorherige Antwort enthalten. (#5225)
- **Das Fortsetzen eines unterbrochenen Zugs übersteht langsame Schreibvorgänge.** Die Prompt-Vorbereitung und die abschließende Wiederherstellung erhalten auf langen Sitzungen jeweils bis zu 90 Sekunden — die bisherige 15-Sekunden-Frist trat ein, bevor der Anbieter überhaupt etwas erhielt — während frühere Speicherungen und das Rollback ihre ursprüngliche Zeitsteuerung behalten. (#5231)
- **Windows-Journal-Ersetzungen wiederholen vorübergehende Sperren.** Eine Umbenennung, die von einem Leser ohne Löschfreigabe blockiert wird (`EPERM`, `EACCES`, `EBUSY`), wird mit begrenztem Backoff unter der ursprünglichen Schreibsperre wiederholt; das Anhängen selbst wird niemals wiederholt. (#5223)
- **Veraltete Windows-Kernel-Einträge blockieren Paketinstallationen nicht mehr.** Ein übrig gebliebener Prozesseintrag für eine geteilte Umgebung — einschließlich eines, der einen Neustart überdauert, wenn die Boot-Kennung wiederholt wird — wird erneut geprüft und erst nach verifiziertem Beenden gelöscht; aktive, unlesbare oder unklare Nachweise halten Schreibvorgänge mit einem konkreten Grund blockiert, statt still zu wiederholen. (#5256)
- **BibTeX-Artikelnummern behalten ihren exakten Wert.** Führende Nullen (`01234`) und alphabetische Präfixe (`e077310`, `S01234`) bleiben beim Import erhalten, werden auf das Seitenfeld der Referenz abgebildet und überstehen Vancouver-Zitate sowie BibTeX- und RIS-Exporte. (#5274)

## 🙏 Danksagungen

Danke an alle, die zu v1.4.8 beigetragen haben — durch das Melden von Problemen, das Öffnen von Pull Requests und die Mithilfe bei der Triage von Veröffentlichungen.

- @Windy9796 für das Vorlesen von KI-Antworten (#5192), den Cache und die Metriken der Antwortsprache (#5233) sowie gestreamtes Bailian- und Volcengine-Antwortaudio (#5250).
- @roxi3906 für Anhangsvorschauen im Export (#5202), Einführungsordner im v1-Anhangsindex (#5157), Einführungsbilder bei Bedarf (#5175) und das Science-Symbol für Paketverweise (#5176).
- @nasus2002 für die Hervorhebung von Suchtreffern in der Literatur (#5257), den fokussierten PDF-Tastaturzoom (#5220) und die Bewahrung von BibTeX-Artikelnummern (#5274).
- @robinbg für die Bewahrung optionaler Werkzeugargumente in Responses-Anfragen (#5224), das Wiedergeben von Assistant-Text als Output-Blöcke (#5225), längere Schreibfenster für unterbrochene Züge (#5231) und Wiederholungsversuche bei Windows-Journal-Ersetzungen (#5223).
- @guch96 für die Wiederherstellung veralteter Windows-Kernel-Einträge vor Paketschreibvorgängen (#5256).
- @cyj1116 für LaTeX in Vorschauen von Agenten-Markdown (#5214) und die Unterstützung von Klammerbegrenzern (#5244).
- Danke an alle, die Probleme mit Sprachausgabe, Paketen, Literatur, PDFs und Sitzungen in [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) und [Discussions](https://github.com/aipoch/open-science/discussions) melden.
