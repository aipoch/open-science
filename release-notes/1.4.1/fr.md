## ✨ Points forts

- **Des films de recherche à regarder en 3D.** Une branche de conversation terminée peut désormais devenir une vidéo de scène 3D narrée, et une nouvelle compétence de création prépare les ressources de l'exposition afin que les résultats produits par une session puissent être placés dans la scène. (#4790, #4802)
- **Des films de recherche depuis le navigateur.** L'application web locale peut générer et exporter des films de session, et un navigateur appairé les lit dans une visionneuse isolée qui sépare le contenu du film de votre session active. (#4799, #4800, #4680)
- **Un atelier pour tout ce qu'une session a produit.** Un nouvel onglet de l'espace de travail de session recense les artefacts de cette session — fichiers, figures, tableaux et exports — regroupés par le tour qui les a produits, avec une disposition en grille ou en liste et une action de téléchargement groupé. (#4801)
- **Des tâches rapides que vous voyez avant de les lancer.** Les tâches rapides de recherche disposent désormais d'invites modèles : survolez pour voir l'aperçu de l'invite complète, remplissez les champs et ajustez la formulation avant l'envoi. (#4824)
- **Voyez ce que font vos Notebooks — et arrêtez-les.** Les ressources Notebook locales sont regroupées par projet et par session, proposent des commandes d'ouverture de session et d'arrêt, et une session qui a été fermée peut être reprise en un clic. (#4752, #4808)
- **Plus de place pour exécuter en parallèle.** L'Agent intégré demande désormais environ la moitié de la mémoire pour le même travail — deux sessions ouvertes passent d'environ 212 MiB à 112 MiB sous Windows — et chaque exécution déléguée supplémentaire passe d'environ 600 MiB à environ 72 MiB. (#4838)
- **Des aperçus de littérature que vous pouvez explorer.** Un aperçu est désormais accompagné d'une carte mentale à côté du texte : les propres sujets de l'article sont regroupés en cinq catégories de recherche, chacune portant la citation à l'appui et l'endroit d'où elle provient dans l'article, et l'ensemble de la carte s'exporte en SVG autonome. (#4840)

## ⚠️ Portée et sécurité

- **Exporter un film de recherche depuis le navigateur récupère un composant de rendu dès la première utilisation.** Générer un film dans l'application web locale demande un composant de navigateur sans interface d'environ 100 Mo, téléchargé depuis Internet lors de la première exportation puis mis en cache sur votre machine. Le téléchargement ne transporte pas votre session, mais il exige une connexion fonctionnelle la première fois ; prévoyez-le avant d'exporter sur un réseau restreint. (#4799)
- **La lecture dans un navigateur appairé s'exécute dans un document isolé.** Un film ouvert dans un navigateur appairé est confié à une page en bac à sable qui ne peut ouvrir aucune connexion réseau, aucun autre cadre, aucun formulaire, ni s'intégrer dans une autre page. La lecture reste donc hors ligne, et les octets du film sont transférés dans ce document au lieu d'être chargés depuis un hôte tiers. (#4800)
- **Arrêter les ressources Notebook interrompt les travaux encore en cours.** La commande d'arrêt termine les ressources visibles de la session sélectionnée : elle demande d'abord aux ressources de se libérer, réessaie une fois si le résultat est partiel, puis ferme de force les arbres de processus d'origine qui subsistent et vérifie leur disparition. Les éléments qui n'ont pas pu être arrêtés sont signalés avec leur motif plutôt que d'être écartés en silence. (#4752)
- **Les mises à jour dans l'application sur macOS préparent une copie vérifiée avant de l'installer.** La mise à jour est reconstruite et vérifiée dans un cache propre à l'installation avant de remplacer l'application installée ; une préparation qui échoue laisse donc l'application installée intacte. Elle demande un espace disque libre supplémentaire pendant son exécution, et la copie préparée reste en cache jusqu'à ce qu'une mise à jour ultérieure la remplace. (#4793)
- **Les sessions CodeBuddy s'exécutent désormais séparément les unes des autres.** Pour qu'une approbation d'outil atteigne toujours la session qui l'a demandée, chaque session CodeBuddy dispose de son propre environnement d'exécution au lieu d'en partager un. Le coût est la mémoire résidente : deux sessions CodeBuddy ouvertes en occupent environ 790 MiB sous Windows. (#4837)

## 🚀 Nouvelles fonctionnalités

- Une branche de conversation terminée peut être rendue sous forme de **vidéo de scène 3D** : l'agent planifie les scènes, l'exposition est assemblée, et le résultat est narré et lisible, avec des boutons de navigation entre les scènes pendant le rejeu d'une opération. (#4790, #4765)
- Une **nouvelle compétence de création** prépare les ressources d'exposition 3D, afin que les figures et les modèles déjà produits par une session puissent être placés dans une scène. (#4802)
- Les films 3D exigent d'abord une **scène prête à filmer**, si bien que l'application attend que la scène puisse réellement être rendue au lieu de produire un film vide. (#4815)
- L'**application web locale** peut désormais générer et exporter des films de recherche, y compris un lecteur autonome partageable en l'état. (#4799)
- La génération et la lecture des films de recherche sont proposées sur les **surfaces web**, et un navigateur appairé peut générer et lire un film sans prendre le contrôle de la vue de session de l'application de bureau. (#4680, #4800)
- L'espace de travail de session gagne un **onglet Artefacts** : tout ce qu'une session a produit, regroupé par tour, affiché en grille ou en liste, avec une seule action pour télécharger l'ensemble. (#4801)
- Les tâches rapides de recherche utilisent désormais des **invites modèles** — survolez pour voir l'aperçu de l'invite, remplissez les champs et ajustez la formulation avant l'envoi. (#4824)
- Les **ressources Notebook locales** sont regroupées par projet et par session dans la vue de l'ordinateur local, conservent les détails de leur noyau et les totaux de session, et proposent des commandes d'ouverture de session et d'arrêt, avec une unique action d'arrêt confirmée qui couvre les ressources visibles d'une session. (#4752)
- Une **session Notebook fermée** peut être reprise en un seul clic, et un refus de mémoire est désormais renvoyé à l'appel Notebook d'origine, de sorte que vous et l'agent lisez le même historique d'exécution. (#4808, #4752)
- Avec une organisation Lab connectée, la **facturation en points** est affichée — l'échelle des points, le portefeuille de l'organisation, le quota individuel restant et le solde effectif — ainsi que le multiplicateur de prix de chaque modèle, et les modèles que votre Agent actuel ne peut pas piloter restent visibles avec la raison indiquée. (#4750)
- Les capacités des modèles **Magpie** sont désormais lues dans le catalogue au lieu d'être supposées, si bien que la fenêtre contextuelle, la taille maximale de sortie, l'effort de raisonnement et la prise en charge de la saisie d'images correspondent à ce que le modèle propose réellement. (#4805)
- Le catalogue des modèles d'image inclut **MiniMax H3 Image Highspeed** dans les catalogues régionaux. (#4820)
- L'aperçu de littérature gagne une **carte mentale** à côté de son texte : les sujets propres à l'article sont regroupés en cinq catégories de recherche, en sélectionner un affiche le détail du sujet avec sa citation mot pour mot et l'emplacement de sa source, et la carte peut être zoomée et exportée en SVG autonome contenant l'ensemble de l'aperçu. Basculer entre le texte et la carte réutilise le même aperçu et ne demande rien de plus au modèle. (#4840)

## 🔧 Améliorations

- Les historiques de Notebook longs se chargent à la demande et l'analyse des dépendances est plus rapide : une session chargée s'ouvre ainsi sans attendre le rendu de chaque exécution. (#4749)
- Les préfixes d'invite répétés sont mis en cache sur les routes Claude qui le permettent, ce qui réduit le coût d'entrée de la poursuite d'une longue conversation. (#4810, #4817)
- L'Agent intégré utilise nettement moins de mémoire pour chaque session en cours, ce qui permet de garder davantage de sessions ouvertes en même temps. (#4816)
- Les mises à jour dans l'application sur macOS reconstruisent et vérifient la nouvelle application avant de l'installer, si bien qu'une préparation échouée laisse l'application installée intacte. (#4793)
- Le processus de mise à jour attend la fin de la préparation au démarrage à froid de Windows avant d'annoncer que la mise à jour est prête. (#4809)
- Les sessions d'un projet chargé démarrent plus vite et récupèrent d'elles-mêmes après des échecs de métadonnées temporaires. (#4798)
- L'invite de planification par tour ne répète plus les consignes que l'agent possède déjà, ce qui raccourcit chaque exécution planifiée. (#4804)
- Les exécutions déléguées qui aboutissent à la même configuration **partagent désormais un seul environnement d'exécution**, si bien que chaque exécution supplémentaire coûte environ 72 MiB au lieu d'environ 600 MiB. Les exécutions qui utilisent un autre spécialiste conservent leur propre environnement d'exécution, et un environnement partagé est de nouveau fermé après quelques minutes d'inactivité. (#4838)

## 🐛 Corrections de bugs

- La traduction PDF réécrit désormais le document dans l'ordre de lecture, en conservant les tableaux, les figures et les blocs de code à leur place, et une passe échouée peut être réessayée sans appeler à nouveau le modèle. (#4836)
- La surcouche de recherche est libérée à la fermeture de sa fenêtre, et sur Windows elle se place désormais sous la barre de titre avec le champ de recherche aligné. (#4835, #4806)
- Les mises à jour dans l'application sur Windows confient le verrouillage des fichiers à l'installeur : une mise à jour n'échoue donc plus pendant que l'application tient encore un fichier ouvert. (#4741)
- Une icône de provenance explique désormais son sens au survol lorsque les preuves d'exécution qui la sous-tendent sont incomplètes. (#4803)
- L'aperçu de la source et la couverture de régression Windows sont restaurés après la réorganisation du lecteur PDF. (#4796)
- Deux sessions CodeBuddy ouvertes dans le même dossier pouvaient se bloquer : un appel d'outil dans la plus ancienne attendait une approbation qui n'arrivait jamais, et il retenait la session suivante. Chaque session CodeBuddy s'exécute désormais de façon autonome, si bien qu'une approbation atteint toujours la session qui l'a demandée pendant que l'autre session continue de travailler. (#4837)
- Les exécutions déléguées configurées via une installation locale d'OpenCode pouvaient échouer avant même que l'invite n'atteigne le modèle, car l'exécution déléguée cherchait un enregistrement de session qu'elle n'avait jamais eu. Les exécutions déléguées ne lisent plus les enregistrements de la session parente, si bien que l'invite est transmise et que l'exécution répond. (#4843)

## 🙏 Remerciements

- Merci à tous ceux qui signalent des problèmes de films de recherche, de Notebook et de traduction PDF sur [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai) et [Discussions](https://github.com/aipoch/open-science/discussions).
- Merci à [@BobbyLin7](https://github.com/BobbyLin7) pour l'atelier Artefacts par session ([#4801](https://github.com/aipoch/open-science/pull/4801)).
- Merci à [@roxi3906](https://github.com/roxi3906) pour l'historique d'exécutions du Notebook virtualisé et l'analyse des dépendances accélérée ([#4749](https://github.com/aipoch/open-science/pull/4749)).
- Merci à [@cyj1116](https://github.com/cyj1116) pour les invites modèles des tâches rapides, l'infobulle de provenance au survol et la surcouche de recherche Windows ([#4824](https://github.com/aipoch/open-science/pull/4824), [#4803](https://github.com/aipoch/open-science/pull/4803), [#4806](https://github.com/aipoch/open-science/pull/4806)).
- Merci à [@wen2zhou](https://github.com/wen2zhou) pour le regroupement des ressources Notebook et les commandes d'arrêt, ainsi que pour l'invite de planification par tour allégée ([#4752](https://github.com/aipoch/open-science/pull/4752), [#4804](https://github.com/aipoch/open-science/pull/4804)).
- Merci à [@liguohhh](https://github.com/liguohhh) pour la synchronisation des capacités des modèles Magpie et les recherches de métadonnées OpenCode ([#4805](https://github.com/aipoch/open-science/pull/4805), [#4798](https://github.com/aipoch/open-science/pull/4798)).
- Merci à [@ShuangChenyue](https://github.com/ShuangChenyue) pour l'affichage de la facturation en points du Lab et le routage des modèles conscient de l'agent ([#4750](https://github.com/aipoch/open-science/pull/4750)).
- Merci à [@guch96](https://github.com/guch96) pour la reprise en un clic d'une session Notebook ([#4808](https://github.com/aipoch/open-science/pull/4808)).
- Merci à [@justemu](https://github.com/justemu) pour la génération et la lecture des films de recherche sur les surfaces web ([#4680](https://github.com/aipoch/open-science/pull/4680)).
- Merci à [@kvlshah](https://github.com/kvlshah) pour la mise en cache des invites sur les cibles Anthropic Messages ([#4810](https://github.com/aipoch/open-science/pull/4810)).
- Merci à [@octo-patch](https://github.com/octo-patch) pour l'ajout de MiniMax H3 Image Highspeed aux catalogues régionaux de modèles d'image ([#4820](https://github.com/aipoch/open-science/pull/4820)).
- Merci à [@aloneangel45](https://github.com/aloneangel45) pour la navigation entre les scènes dans le lecteur de rejeu des opérations ([#4765](https://github.com/aipoch/open-science/pull/4765)).
- Merci à [@Windy9796](https://github.com/Windy9796) pour la réécriture de la traduction PDF qui préserve l'ordre de lecture ([#4836](https://github.com/aipoch/open-science/pull/4836)).
- Merci à [@daanveer-tech](https://github.com/daanveer-tech) pour la documentation de première installation remise à jour ([#4797](https://github.com/aipoch/open-science/pull/4797)).
- Merci à [@nasus2002](https://github.com/nasus2002) pour la carte mentale d'aperçu de littérature fondée sur les sources ([#4840](https://github.com/aipoch/open-science/pull/4840)).
