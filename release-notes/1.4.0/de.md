## ✨ Highlights

- **Eine erneuerte Ersteinrichtung.** Neue Installationen öffnen sich mit einer fokussierten Willkommensanimation und führen Sie dann durch das Verbinden eines Anbieters, eine optionale erweiterte Einrichtung und eine einzige startklare Bestätigung. (#4354)
- **Sitzungen in langen Projekten schneller finden.** Die Sitzungsseitenleiste erhält Alle ein-/ausklappen, Sortierung nach letzter Aktualisierung oder numerischem Titel sowie eine Titelsuche, die importierte Quellen und Fortsetzungen unabhängig voneinander durchsucht. (#4787)
- **Ein schnellerer, leistungsfähigerer PDF-Reader.** Durchsuchen Sie den markierten Text mit Cmd/Ctrl+F — auch Phrasen, die über Zeilen umbrechen — mit schnellerem Rendern dichter Seiten; Abbildungen und Modellverwaltung sind nun auch über den Remote-Webzugriff verfügbar. (#4738, #4751, #4740, #4769)
- **Gespeicherte Modellziele können mit Notebooks geteilt werden.** Das Speichern eines geprüften benutzerdefinierten Anbieters mit einer Remote-HTTP-Basis-URL gewährt sowohl dem Agenten als auch dem Notebook-Code Zugriff auf dieses Ziel — mit einem Klartext-Warnhinweis und ausdrücklichem Widerruf. (#4473)

## ⚠️ Scope & Safety

- **Benutzerdefinierte Anbieter mit Remote-HTTP-Basis-URLs können nun auf Notebook-Code ausgedehnt werden.** Das Speichern eines geprüften benutzerdefinierten Anbieters, dessen Basis-URL Remote-HTTP ist, gewährt dem Modelltransport des Agenten und dem Notebook-Code Zugriff auf dieses Protokoll, diesen Host und diesen Port — und das Verbindungsformular warnt, dass Anmeldedaten und Modellverkehr im Klartext übertragen werden. Das Testen eines Kandidaten gewährt den Zugriff nur für diese eine Prüfung; das Löschen eines Anbieters oder das Ändern seiner URL lässt das alte Ziel als gewöhnlichen Eintrag bestehen, den Sie unter **Agent & Notebook network** ausdrücklich entfernen können. Bevorzugen Sie HTTPS-Endpunkte und prüfen Sie gespeicherte Ziele, bevor Sie sensible Arbeit über sie leiten. Siehe [Empfänger von Daten](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients). (#4473)

## 🚀 New Features

- Die Ersteinrichtung beim ersten Start ist rund um eine Willkommensanimation neu aufgebaut: das Verbinden eines Anbieters mit tragfähigen Authentifizierungswegen, eine optionale erweiterte Einrichtung für Datenort, Agent und Notebook sowie eine einzige startklare Bestätigung — mit abgesichertem Überspringverhalten und lokalisierten Texten für alle unterstützten Sprachen. (#4354)
- Die Sitzungsseitenleiste erhält **Alle ein-/ausklappen**, **Ansichtsoptionen** mit Sortierung nach letzter Aktualisierung (neueste zuerst) oder sprachabhängiger numerischer Titelreihenfolge sowie eine **Titelsuche**; importierte Quellen stehen vor ihren Fortsetzungen, und die sichtbaren Gruppen bestimmen die ersten neun Sitzungs-Kurzbefehle. (#4787)
- Die Suche des PDF-Readers kann von Ihrer **aktuellen Auswahl** ausgehen: Markieren Sie ein Wort oder eine einzeilige Phrase und drücken Sie Cmd/Ctrl+F, um sie im Original-PDF, im übersetzten PDF oder in der Übersetzungsseitenleiste zu suchen — unter Wiederverwendung der vorhandenen Trefferhervorhebung und des Enter-weiter-Verhaltens. (#4738)
- Die PDF-Suche **findet nun Phrasen, die über Zeilen umbrechen**, sodass Begriffe, die im Quelltext durch Zeilenenden getrennt sind, weiterhin übereinstimmen. (#4751)
- Remote-Websitzungen erhalten die **Abbildungs- und Tabellenextraktion sowie Modellverwaltung** des PDF-Readers — Extraktion, Abbruch, OCR-Sprachauswahl und Cache-Leerung — über dieselben Desktop-Steuerelemente, wobei der Abbruch auf die anfragende Sitzung begrenzt ist. (#4769)
- Das Speichern eines benutzerdefinierten Anbieters mit einer Remote-HTTP-Basis-URL kann **dieses Ziel mit Notebook-Code teilen** — im strengen wie im gelockerten Netzwerkmodus, neben dem Modelltransport des Agenten. (#4473)

## 🔧 Improvements

- Dichte PDF-Seiten werden schneller gerendert, was Scrollen und Zoomen in abbildungsreichen Papers verbessert. (#4740)
- Sitzungspakete werden mit weniger E/A übertragen, und Desktop-Importe sind einfacher. (#4773)
- Schreibvorgänge ins Sitzungsprotokoll hängen Entitäts-IDs inkrementell an und senken so die Schreibkosten in langen Sitzungen. (#4630)
- Große statische Bilder werden vor dem Senden verkleinert, sodass Anhänge ohne manuelle Vorbereitung innerhalb der Modellgrenzen bleiben. (#4747)

## 🐛 Bug Fixes

- Erkannte Anthropic-Modelle melden wieder ihre Kontextfenster. (#4763)
- Notebook-Zuverlässigkeit: Kernel erholt sich, während eine frühere Bereinigung noch aussteht, und Prüfläufe behalten ihren Ausführungskontext, wobei Trace-Verweigerungen aufgezeichnet werden. (#4734, #4746)
- Sitzungspläne bevorzugen ausdrückliche Entscheidungen gegenüber dem alten Freigabestatus, sodass fortgesetzte Pläne Ihre tatsächlichen Auswahlen widerspiegeln. (#4782)
- Codex gibt inaktive Threads vor der ACP-Writer-Übergabe frei und vermeidet so festhängende Writer-Übergänge. (#4730)
- Remote-Browser-Uploads verwenden kleinere Blöcke und machen Übertragungen über eingeschränkte Verbindungen zuverlässiger. (#4776)
- Linux: Fehler bei der Secret-Service-Prüfung werden mit umsetzbaren Details diagnostiziert, und die Notebook-Speicherrichtlinie bewahrt wörtliche cgroup-Zugehörigkeitspfade. (#4728, #4788)
- Windows: Update-Hinweise verbergen sich nicht mehr hinter der Titelleiste. (#4723)
- CLI-Artefaktanfragen berücksichtigen konfigurierte Timeout-Überschreibungen. (#4722)
- Die Einstellungen stellen die animierte Update-Schaltfläche wieder her, und die Narration von Forschungsfilmen lässt keine Worker-Konsole mehr aufblitzen. (#4732, #4742)

## 🙏 Danksagungen

- Danke an alle, die Probleme mit der Ersteinrichtung, dem PDF-Reader und Notebooks in [Discord](https://discord.gg/zxQAYjReRv), auf [X](https://x.com/aipoch_ai) und in den [Discussions](https://github.com/aipoch/open-science/discussions) gemeldet haben.
- Danke an [@roxi3906](https://github.com/roxi3906) für die erneuerte Ersteinrichtung und das Teilen von Modellzielen mit Notebooks ([#4354](https://github.com/aipoch/open-science/pull/4354), [#4473](https://github.com/aipoch/open-science/pull/4473)).
- Danke an [@nasus2002](https://github.com/nasus2002) für die auswahlbasierte PDF-Suche und die Phrasen-Suche über Zeilen hinweg ([#4738](https://github.com/aipoch/open-science/pull/4738), [#4751](https://github.com/aipoch/open-science/pull/4751)).
- Danke an [@Windy9796](https://github.com/Windy9796) für das schnellere Rendern dichter PDF-Seiten ([#4740](https://github.com/aipoch/open-science/pull/4740)).
- Danke an [@fengdwx](https://github.com/fengdwx) für inkrementelle Schreibvorgänge ins Sitzungsprotokoll ([#4630](https://github.com/aipoch/open-science/pull/4630)).
- Danke an [@cyj1116](https://github.com/cyj1116) für die Windows-Korrektur der Update-Hinweise und die CLI-Timeout-Überschreibungen ([#4723](https://github.com/aipoch/open-science/pull/4723), [#4722](https://github.com/aipoch/open-science/pull/4722)).
- Danke an [@wen2zhou](https://github.com/wen2zhou) für die Kernel-Wiederherstellung von Notebooks während ausstehender Bereinigung ([#4734](https://github.com/aipoch/open-science/pull/4734)).
- Danke an [@daanveer-tech](https://github.com/daanveer-tech) für die Benchmark-Dokumentation in der README ([#4753](https://github.com/aipoch/open-science/pull/4753)).
