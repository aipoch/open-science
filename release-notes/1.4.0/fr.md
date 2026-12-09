## ✨ Highlights

- **Un assistant de premier démarrage repensé.** Les nouvelles installations s'ouvrent sur une animation de bienvenue, puis vous guident pour connecter un fournisseur, un paramétrage avancé optionnel et une confirmation finale prête à l'exploration. (#4354)
- **Retrouvez vos sessions plus vite dans les longs projets.** La barre latérale des sessions gagne des commandes réduire/développer tout, un tri par dernière mise à jour ou par titre numérique, et une recherche par titre qui distingue les sources importées de leurs prolongations. (#4787)
- **Un lecteur PDF plus rapide et plus complet.** Recherchez le texte que vous avez sélectionné avec Cmd/Ctrl+F — y compris les expressions réparties sur plusieurs lignes — avec un rendu plus rapide des pages denses, et profitez des figures et de la gestion des modèles via l'accès web à distance. (#4738, #4751, #4740, #4769)
- **Les destinations de modèles enregistrées peuvent être partagées avec les Notebooks.** Enregistrer un fournisseur personnalisé validé avec une URL de base HTTP distante donne à la fois à l'agent et au code du Notebook l'accès à cette destination, avec un avertissement sur le texte en clair et une révocation explicite. (#4473)

## ⚠️ Portée et sécurité

- **Les fournisseurs personnalisés avec des URL de base HTTP distantes peuvent désormais s'étendre au code du Notebook.** Enregistrer un fournisseur personnalisé validé dont l'URL de base est en HTTP distant donne au transport de modèle de l'agent et au code du Notebook l'accès à ce protocole, hôte et port — et le formulaire de connexion avertit que les identifiants et le trafic des modèles circulent en clair. Tester un candidat n'accorde l'accès que pour cette sonde ; supprimer un fournisseur ou changer son URL conserve l'ancienne destination comme entrée ordinaire que vous pouvez retirer explicitement sous **Agent & Notebook network**. Préférez les points de terminaison HTTPS et vérifiez les destinations enregistrées avant d'y acheminer du travail sensible. Voir [les destinataires de données](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients). (#4473)

## 🚀 New Features

- L'accueil de premier démarrage est reconstruit autour d'une animation de bienvenue, d'une connexion de fournisseur avec des chemins d'authentification viables, d'un paramétrage avancé optionnel pour l'emplacement des données, l'agent et le Notebook, et d'une confirmation finale unique — avec un comportement de saut sécurisé et des textes localisés pour toutes les langues prises en charge. (#4354)
- La barre latérale des sessions ajoute **réduire/développer tout**, des **options d'affichage** avec tri par dernière mise à jour (plus récentes d'abord) ou par ordre numérique des titres tenant compte de la locale, et une **recherche par titre** ; les sources importées précèdent leurs prolongations, et les groupes visibles déterminent les neuf premiers raccourcis de session. (#4787)
- La recherche du lecteur PDF peut partir de votre **sélection en cours** : sélectionnez un mot ou une expression d'une seule ligne et appuyez sur Cmd/Ctrl+F pour la rechercher dans le PDF d'origine, le PDF traduit ou la barre latérale de traduction, en réutilisant le surlignage des correspondances existant et le comportement Entrée-pour-avancer. (#4738)
- La recherche PDF **trouve désormais les expressions réparties sur plusieurs lignes**, de sorte que les termes coupés par des fins de ligne dans la source correspondent quand même. (#4751)
- Les sessions web à distance gagnent l'**extraction de figures et de tableaux ainsi que la gestion des modèles** du lecteur PDF — extraction, annulation, sélection de la langue OCR et vidage du cache — via les mêmes commandes que sur le bureau, l'annulation étant limitée à la session demandeuse. (#4769)
- L'enregistrement d'un fournisseur personnalisé avec une URL de base HTTP distante peut **partager cette destination avec le code du Notebook** en modes réseau strict et relâché, en plus du transport de modèle de l'agent. (#4473)

## 🔧 Improvements

- Les pages PDF denses s'affichent plus vite, améliorant le défilement et le zoom sur les articles riches en figures. (#4740)
- Les paquets de session se transfèrent avec moins d'E/S, et les imports sur le bureau sont simplifiés. (#4773)
- Les écritures du journal de session ajoutent les identifiants d'entités de façon incrémentale, réduisant le coût d'écriture dans les longues sessions. (#4630)
- Les grandes images statiques sont redimensionnées avant l'envoi, gardant les pièces jointes dans les limites des modèles sans préparation manuelle. (#4747)

## 🐛 Bug Fixes

- Les modèles Anthropic découverts indiquent à nouveau leurs fenêtres de contexte. (#4763)
- Fiabilité du Notebook : les noyaux récupèrent alors que le nettoyage précédent est encore en attente, et les exécutions de révision conservent leur contexte d'exécution avec les refus de trace consignés. (#4734, #4746)
- Les plans de session privilégient les décisions explicites sur l'état d'approbation hérité, de sorte que les plans repris reflètent vos choix réels. (#4782)
- Codex libère les fils inactifs avant la passation du rédacteur ACP, évitant les transitions de rédacteur bloquées. (#4730)
- Les téléversements du navigateur distant utilisent des fragments plus petits, rendant les transferts sur des connexions limitées plus fiables. (#4776)
- Linux : les échecs de sonde Secret Service sont diagnostiqués avec des détails exploitables, et la politique mémoire du Notebook préserve les chemins d'appartenance cgroup littéraux. (#4728, #4788)
- Windows : les notifications de mise à jour ne se cachent plus sous la barre de titre. (#4723)
- Les requêtes d'artefacts du CLI respectent les dérogations de délai configurées. (#4722)
- Les paramètres restaurent le bouton de mise à jour animé, et la narration des films de recherche ne fait plus apparaître une console de travailleur. (#4732, #4742)

## 🙏 Remerciements

- Merci à tous ceux qui signalent des problèmes d'accueil, de lecteur PDF et de Notebook sur [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) et [Discussions](https://github.com/aipoch/open-science/discussions).
- Merci à [@roxi3906](https://github.com/roxi3906) pour l'assistant de premier démarrage repensé et le partage des destinations de modèles avec le Notebook ([#4354](https://github.com/aipoch/open-science/pull/4354), [#4473](https://github.com/aipoch/open-science/pull/4473)).
- Merci à [@nasus2002](https://github.com/nasus2002) pour la recherche PDF à partir de la sélection et la correspondance d'expressions sur plusieurs lignes ([#4738](https://github.com/aipoch/open-science/pull/4738), [#4751](https://github.com/aipoch/open-science/pull/4751)).
- Merci à [@Windy9796](https://github.com/Windy9796) pour le rendu plus rapide des PDF denses ([#4740](https://github.com/aipoch/open-science/pull/4740)).
- Merci à [@fengdwx](https://github.com/fengdwx) pour les écritures incrémentales du journal de session ([#4630](https://github.com/aipoch/open-science/pull/4630)).
- Merci à [@cyj1116](https://github.com/cyj1116) pour le correctif des notifications de mise à jour Windows et les dérogations de délai du CLI ([#4723](https://github.com/aipoch/open-science/pull/4723), [#4722](https://github.com/aipoch/open-science/pull/4722)).
- Merci à [@wen2zhou](https://github.com/wen2zhou) pour la récupération des noyaux du Notebook pendant un nettoyage en attente ([#4734](https://github.com/aipoch/open-science/pull/4734)).
- Merci à [@daanveer-tech](https://github.com/daanveer-tech) pour la documentation des benchmarks du README ([#4753](https://github.com/aipoch/open-science/pull/4753)).
