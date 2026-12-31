# AIPOCH Open-Science v1.4.8

## ✨ Points forts

- **Les réponses IA se lisent à voix haute.** Appuyez sur **Lire à voix haute** sur toute réponse de l’assistant terminée pour l’écouter via votre service vocal configuré — Kokoro local ou un fournisseur externe — avec une voix des réponses IA dédiée, indépendante de la voix du film de recherche, des commandes d’arrêt et de nouvelle tentative, et l’état de lecture sur le bouton. (#5192)
- **Une parole de réponse qui démarre instantanément.** L’audio des réponses Bailian et Volcengine diffuse des segments PCM et commence à jouer dès l’arrivée du premier segment, et un petit cache en mémoire (jusqu’à trois réponses, 16 Mio, dix minutes) rejoue les réponses récentes sans nouvelle demande de synthèse. (#5250, #5233)
- **Prévisualisez les pièces jointes du paquet avant l’export.** Le brouillon d’export ouvre les pièces jointes enregistrées et nouvellement téléversées — y compris les fichiers dans des dossiers imbriqués et les ressources des archives ZIP — dans une boîte de dialogue d’aperçu en lecture seule, sans fermer le brouillon ni révéler les chemins du système de fichiers. (#5202)
- **Des introductions qui transportent leurs ressources.** Une introduction de paquet exportée peut conserver son propre dossier de ressources dans l’index v1 des pièces jointes, les paquets anciens aux introductions dupliquées sont normalisés lors de la réexportation, et les images des introductions se chargent à la demande à leur entrée dans la vue — les anciens plafonds de 32 images et 64 Mio sont supprimés. (#5157, #5175)
- **Les correspondances de recherche surlignées dans les aperçus de littérature.** Les termes correspondants ressortent dans le titre, le résumé et les notes des résultats de littérature, pour que vous voyiez d’un coup d’œil pourquoi un article correspond — sans analyse PDF supplémentaire ni requête réseau. (#5257)
- **Une lecture PDF concentrée.** Avec le corps du PDF focalisé, `Cmd` + `+` / `Cmd` + `-` sur macOS ou `Ctrl` + `+` / `Ctrl` + `-` sur Windows et Linux zoome désormais uniquement l’aperçu PDF actif, en laissant la liste des documents et la barre d’outils à leur échelle. LaTeX survit aussi aux aperçus Markdown de l’agent, y compris les délimiteurs par crochets `\( … \)` et `\[ … \]`. (#5220, #5214, #5244)

## ⚠️ Portée et sécurité

- **Lire une réponse à voix haute envoie cette réponse à votre service vocal.** Le service configuré — local ou externe — reçoit le texte de la réponse selon la même politique que la narration des films de recherche : HTTPS uniquement (HTTP de bouclage autorisé), redirections refusées, des frais peuvent s’appliquer. L’audio synthétisé ne réside que dans la mémoire du bureau pendant quelques minutes et n’est jamais écrit sur le disque. Voir [limites connues](https://github.com/aipoch/open-science/blob/v1.4.8/docs/known-limitations.md#research-films-present-a-recorded-session) et [destinataires de données](https://github.com/aipoch/open-science/blob/v1.4.8/docs/security.md#data-recipients). (#5192, #5250)
- **Les aperçus des pièces jointes d’export sont en lecture seule et isolés.** La prévisualisation d’une pièce jointe vérifie son empreinte et l’ouvre dans la boîte de dialogue d’aperçu partagée, sans ajout au chat ni accès au système de fichiers ; l’abandon ou l’annulation d’un transfert préparé révoque l’accès et nettoie les membres extraits. (#5202)
- **Le diagnostic de démarrage de Codex reste borné.** Lorsqu’un lancement de Codex échoue, le bureau enregistre la présence d’un proxy, les indicateurs de contournement de bouclage, les résultats authentifiés d’initialisation et des codes réseau bornés — les messages bruts de transport, les URL, les en-têtes et le contenu des requêtes ne sont jamais journalisés. (#5258)

## 🚀 Nouvelles fonctionnalités

- **Lire à voix haute les réponses IA terminées** dans les actions de message de l’espace de travail : le Markdown et le code sont nettoyés, segmentés, synthétisés via la voix des réponses IA résolue, puis lus dans l’ordre, avec l’état en direct sur le bouton. (#5192)
- Les paramètres vocaux exposent désormais trois voix indépendantes — **Voix par défaut**, **Voix des réponses IA** et **Voix du film de recherche** — pour que la narration des réponses utilise sa propre voix configurée sans toucher à la narration des films. (#5192)
- **Audio de réponse en streaming pour Bailian et Volcengine** : les segments PCM (24 kHz, 16 bits mono) sont validés et lus de manière incrémentale, réduisant l’attente avant qu’une réponse ne parle ; l’API audio complète utilisée par la narration des films de recherche est inchangée. (#5250)
- Un **cache en mémoire de la parole des réponses** évite toute synthèse répétée pour les réponses récentes et ajoute des métriques légères de latence et d’échec ; rien n’est persisté sur le disque. (#5233)
- **L’aperçu des pièces jointes dans le brouillon d’export** utilise le registre de moteurs de rendu de l’espace de travail pour décider de ce qui peut être prévisualisé, inspecte les lignes ZIP visibles une par une en mémoire, revalide une archive avant l’extraction et restaure les téléversements en attente après un rechargement du moteur de rendu. (#5202)
- **Dossiers d’introduction dans l’index v1 des pièces jointes** : une introduction de répertoire est stockée une seule fois sous `attachment/introduction/` avec ses ressources relatives, les exports anciens avec les deux copies sont vérifiés et normalisés, et l’éditeur liste les ressources d’introduction séparément des pièces jointes métier. (#5157)
- **Images d’introduction à la demande** : les images Markdown se chargent via des baux sensibles à la fenêtre d’affichage et les images HTML arrivent via des messages sandbox vérifiés, avec des lectures en double partagées via le pool d’images du moteur de rendu. (#5175)
- **Surlignage des correspondances de recherche** dans la liste de littérature, la liste de la boîte de réception, les éditeurs en ligne et le tableau des résultats, couvrant le titre, le résumé et le texte des notes visibles correspondant explicitement à la recherche actuelle. (#5257)
- **Zoom clavier PDF focalisé** : le raccourci de zoom de la plateforme est routé vers l’aperçu PDF actif via les contrats existants de la fenêtre et du moteur de rendu, en préservant les raccourcis d’échelle de l’interface partout ailleurs. (#5220)
- Les références de paquets `.science` dans l’espace de travail portent désormais une icône science dédiée, rendant les fichiers de paquet reconnaissables dans les surfaces de fichiers. (#5176)

## 🔧 Améliorations

- LaTeX dans les aperçus Markdown de l’agent s’affiche tel qu’écrit au lieu d’être supprimé, et les délimiteurs par crochets `\( … \)` / `\[ … \]` sont pris en charge aux côtés des délimiteurs dollar. (#5214, #5244)
- Les lancements de Codex fusionnent les deux orthographes de la liste de contournement de bouclage de la plateforme après les remplacements du fournisseur, de sorte que les services MCP locaux restent joignables lorsqu’un proxy Windows est actif ; les lancements directs explicites éliminent toujours les proxies obsolètes. (#5258)
- Les surfaces flottantes des boutons partagés et les états actifs sont unifiés, les contrôles compacts d’alerte s’alignent sur leur première ligne, et les boutons d’icône centrés ne sautent plus lorsqu’ils sont activés. (#5247, #5246, #5263)

## 🐛 Corrections de bogues

- **Les arguments d’outil facultatifs survivent au mode strict de Responses.** Les outils fonctionnels dont le schéma déclare des propriétés de premier niveau facultatives sont envoyés avec `strict: false`, de sorte qu’un outil de style plan acceptant soit un contenu, soit une décision n’échoue plus à la normalisation du schéma en pleine session. (#5224)
- **Les sessions Responses multi-tours cessent d’échouer en HTTP 400.** Le texte de l’assistant est désormais relu sous forme de blocs `output_text` corrects au lieu de `input_text`, de sorte que les points de terminaison validant les rôles acceptent les requêtes de suivi incluant une réponse antérieure. (#5225)
- **Poursuivre un tour interrompu survit aux écritures lentes.** La préparation de l’invite et la vidange finale de récupération disposent chacune de jusqu’à 90 secondes sur les longues sessions — l’ancienne échéance de 15 secondes se déclenchait avant que le fournisseur n’ait rien reçu — tandis que les enregistrements antérieurs et la récupération conservent leur temporisation d’origine. (#5231)
- **Les remplacements de journal Windows réessayent les verrouillages transitoires.** Un renommage bloqué par un lecteur sans partage de suppression (`EPERM`, `EACCES`, `EBUSY`) est réessayé avec un recul borné sous le verrou d’écriture d’origine ; l’ajout lui-même ne se répète jamais. (#5223)
- **Les enregistrements de noyau Windows obsolètes ne bloquent plus les installations de paquets.** Un enregistrement de processus résiduel pour un environnement partagé — y compris celui qui survit à un redémarrage lorsque l’identifiant de démarrage se répète — est revérifié et effacé uniquement après vérification de la sortie ; les preuves actives, illisibles ou incertaines maintiennent les écritures bloquées avec une raison précise au lieu de nouvelles tentatives silencieuses. (#5256)
- **Les numéros d’article BibTeX conservent leur valeur exacte.** Les zéros initiaux (`01234`) et les préfixes alphabétiques (`e077310`, `S01234`) sont préservés à l’import, mappés vers le champ de pages de la référence, et survivent aux citations Vancouver ainsi qu’aux exports BibTeX et RIS. (#5274)

## 🙏 Remerciements

Merci à tous ceux qui ont contribué à v1.4.8 — en signalant des problèmes, en ouvrant des demandes de fusion et en aidant au tri des versions.

- @Windy9796 pour la lecture à voix haute des réponses IA (#5192), le cache et les métriques de la parole des réponses (#5233), et la diffusion audio des réponses Bailian et Volcengine (#5250).
- @roxi3906 pour les aperçus des pièces jointes exportées (#5202), les dossiers d’introduction dans l’index v1 des pièces jointes (#5157), les images d’introduction à la demande (#5175), et l’icône science pour les références de paquets (#5176).
- @nasus2002 pour le surlignage des correspondances de recherche dans la littérature (#5257), le zoom clavier PDF focalisé (#5220), et la préservation des numéros d’article BibTeX (#5274).
- @robinbg pour la préservation des arguments d’outil facultatifs dans les requêtes Responses (#5224), la relecture du texte de l’assistant sous forme de blocs de sortie (#5225), les fenêtres d’écriture allongées pour les tours interrompus (#5231), et les nouvelles tentatives de remplacement de journal Windows (#5223).
- @guch96 pour la récupération des enregistrements de noyau Windows obsolètes avant les écritures de paquets (#5256).
- @cyj1116 pour LaTeX dans les aperçus Markdown de l’agent (#5214) et la prise en charge des délimiteurs par crochets (#5244).
- Merci à tous ceux qui signalent des problèmes de parole, de paquets, de littérature, de PDF et de sessions sur [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), et [Discussions](https://github.com/aipoch/open-science/discussions).
