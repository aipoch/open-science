<h1 align="center">AIPOCH Open-Science</h1>

<p align="center">
  AIPOCH Open-Science est un environnement de recherche assistée par IA, open source, local-first et compatible avec différents modèles pour une science reproductible. Partagez un paquet <code>.science</code> portable pour permettre à d’autres personnes d’examiner les éléments qui étayent un résultat, ou exportez un film de recherche pour montrer comment vous l’avez obtenu.
</p>

<p align="center">
  <a href="https://www.youtube.com/watch?v=to_BhE5DDMw">
    <img width="720" alt="Démonstration AIPOCH Open-Science de création d’un paquet .science" src="../images/readme/demo-full.webp" />
  </a>
</p>

<p align="center">Voir sur YouTube: <a href="https://www.youtube.com/watch?v=to_BhE5DDMw">AIPOCH Open-Science: Generating .science Research Packages (Demo)</a></p>

<p align="center">
  <a href="https://aipoch.com/open-science/download">
    <img alt="Télécharger AIPOCH Open-Science" src="https://img.shields.io/badge/Download-Latest%20Release-2f9e44?style=flat">
  </a>
  <a href="https://github.com/aipoch/open-science/releases/latest">
    <img alt="Dernière version d’AIPOCH Open-Science" src="https://img.shields.io/github/v/release/aipoch/open-science?label=Version&style=flat&color=4dabf7">
  </a>
  <a href="https://doi.org/10.5281/zenodo.22252246">
    <img alt="DOI Zenodo d’AIPOCH Open-Science" src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.22252246-0b7285?style=flat">
  </a>
  <a href="https://arxiv.org/abs/2610.17110">
    <img alt="Prépublication AIPOCH Open-Science sur arXiv : 2610.17110" src="../images/readme/arxiv-preprint.svg">
  </a>
  <a href="#performances-aux-benchmarks">
    <img alt="AIPOCH Open-Science — Résultats des benchmarks" src="../images/readme/benchmark-comparisons.svg">
  </a>
  <a href="https://github.com/aipoch/open-science/releases/latest">
    <img alt="Plateformes macOS Windows Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-4263eb?style=flat">
  </a>
  <a href="../../LICENSE">
    <img alt="Licence Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-7950f2?style=flat">
  </a>
  <a href="https://aipoch.com/open-science">
    <img alt="Site web aipoch.com" src="https://img.shields.io/badge/website-aipoch.com-e8590c?style=flat">
  </a>
</p>

<p align="center">
  <a href="../../README.md"><img alt="English README" src="https://img.shields.io/badge/English-d9d9d9"></a>
  <a href="../zh-Hans/README.md"><img alt="简体中文 README" src="https://img.shields.io/badge/简体中文-d9d9d9"></a>
  <a href="../zh-Hant/README.md"><img alt="繁體中文 README" src="https://img.shields.io/badge/繁體中文-d9d9d9"></a>
  <a href="../ja/README.md"><img alt="日本語 README" src="https://img.shields.io/badge/日本語-d9d9d9"></a>
  <a href="../ko/README.md"><img alt="한국어 README" src="https://img.shields.io/badge/한국어-d9d9d9"></a>
  <a href="../fr/README.md"><img alt="Français README" src="https://img.shields.io/badge/Français-d9d9d9"></a>
  <a href="../ru/README.md"><img alt="README en russe" src="https://img.shields.io/badge/Русский-d9d9d9"></a>
  <a href="../de/README.md"><img alt="README en allemand" src="https://img.shields.io/badge/Deutsch-d9d9d9"></a>
  <a href="../es/README.md"><img alt="Español README" src="https://img.shields.io/badge/Español-d9d9d9"></a>
</p>

> Ce document est une traduction de `README.md` en anglais. En cas de divergence, la [version anglaise](../../README.md) fait foi.

### 💡 AIPOCH Open-Science v1.4.6 — Nouveautés

_20 décembre 2026_

- **Les actualités de l’équipe dans votre centre de messages** : lisez les annonces de l’équipe, recevez des notifications sur les nouvelles compétences d’équipe et les cas d’équipe partagés, et suivez les mises à jour ou les retraits de vos compétences d’équipe installées avec une synchronisation en temps réel.
- **Des scènes 3D autonomes hors ligne** : utilisez les outils JavaScript de la compétence intégrée 3D Assets pour créer des scènes HTML modifiables et autonomes à partir des figures, des données et des résultats de Notebook de votre session.
- **Préréglages de narration MiniMax** : configurez les voix Speech 2.8 HD ou Turbo pour les régions Chine ou Mondial afin de narrer des films de recherche dans huit langues.
- **Aperçu des pièces jointes depuis la liste de littérature** : ouvrez les PDF directement et parcourez les pièces jointes non PDF regroupées par tableaux, images et autres fichiers.
- **Des paquets et des autorisations de dossiers plus fluides** : importez les introductions depuis des dossiers de pièces jointes et déposez des paquets `.science` dans tout l’espace de travail. La révocation ou la restriction de l’accès à un dossier s’applique immédiatement aux nouvelles tâches. Les Notebooks en cours continuent de fonctionner et peuvent conserver leurs droits jusqu’à leur fermeture ou leur redémarrage une fois inactifs.

[Notes complètes v1.4.6](https://github.com/aipoch/open-science/releases/tag/v1.4.6)

<a id="share-your-research"></a>

## Un dossier de recherche à partager, un film à découvrir

Transmettez un [paquet `.science`](https://aipoch.com/docs/guides/research-packages/) avec les branches de conversation, les versions de fichiers, les traces du Notebook et les vérifications de votre choix. Vous pouvez y joindre des fichiers complémentaires. Les destinataires peuvent importer le paquet dans leur projet et consulter le dossier en lecture seule pour remonter d’une figure ou d’un tableau aux données utilisées. Les vérifications sont celles de l’expéditeur. Dans l’application de bureau, créez une bifurcation pour obtenir une copie modifiable.

Présentez ce travail dans un [film de recherche](https://aipoch.com/docs/guides/research-films/). Dans l’application de bureau, générez le film à partir d’une branche de conversation terminée. Le modèle configuré prépare la présentation à partir de la session enregistrée, avec une narration locale en anglais par défaut ou d’autres langues via un service vocal configuré. Visionnez le film puis téléchargez le lecteur HTML ou exportez un MP4. Le paquet `.science` peut aussi contenir le lecteur d’un film déjà généré pour une branche incluse.

## 🚀 Démarrage rapide

### 1. Télécharger l'application

Ouvrez la [page officielle de téléchargement](https://aipoch.com/open-science/download) et choisissez l'installateur adapté à votre ordinateur :

| Votre ordinateur                              | Choisissez                               |
| --------------------------------------------- | ---------------------------------------- |
| macOS 12+ — Apple Silicon (M1 ou plus récent) | Le DMG macOS pour Apple Silicon / ARM64  |
| macOS 12+ — Intel                             | Le DMG macOS pour Intel / x64            |
| Windows 10/11 x64                             | L'installateur Windows x64 (signé)       |
| Linux x64                                     | L'AppImage Linux x64 ou le paquet Debian |
| Linux ARM64                                   | AppImage ou paquet Debian Linux ARM64    |

Consultez la [vérification du téléchargement](../../SECURITY.md#verifying-your-download) pour les contrôles avant installation.

Sous Windows 10/11 x64, vous pouvez installer l’application de bureau depuis le [Microsoft Store](https://apps.microsoft.com/detail/XP99DM5G64X10X) ou utiliser WinGet dans PowerShell.

```powershell
winget install --id AIPOCH.Open-Science --exact --source winget
```

La version disponible peut varier selon le canal de distribution. Consultez le [guide d’installation et de mise à jour](https://aipoch.com/docs/guides/installation/) pour en savoir plus.

Les archives de la CLI autonome pour macOS, Linux et Windows incluent Node.js et s’utilisent sans Homebrew ni npm.

Sur macOS, vous pouvez aussi installer l’application avec [Homebrew](https://brew.sh) :

```bash
brew install --cask open-science
```

Pour le CLI autonome sur macOS ou Linux, utilisez le [tap AIPOCH](https://github.com/aipoch/homebrew-tap) séparé :

```bash
brew install aipoch/tap/open-science
```

Cette formule inclut Node et fonctionne sans l’application de bureau ; sa version peut différer du Cask de bureau. Voir les prérequis et mises à niveau dans le [guide du runtime autonome](../standalone-runtime.md).

Pour le CLI autonome et l’interface Web, installez le [paquet npm publié](https://www.npmjs.com/package/@aipoch/open-science) avec **Node.js 22.13.0 ou ultérieur** :

```bash
npm install --global @aipoch/open-science
open-science start --no-open
open-science url
```

Ouvrez l’URL affichée pour terminer la configuration, ou suivez le [guide de configuration du terminal](../../packages/open-science/CLI.md#first-run-setup-codex). npm prend en charge macOS ARM64/x64, Linux ARM64/x64 avec glibc et Windows x64 ; l’application de bureau n’est pas nécessaire. Conservez les dépendances facultatives npm et consultez les [prérequis Linux et les instructions de mise à jour](../standalone-runtime.md#install-from-npm). L’URL contient un jeton d’authentification ; gardez-la privée.

Sous Windows, une réinstallation conserve les données de recherche. Pour tout effacer, consultez l’[outil de réinitialisation](../../scripts/windows-reset/README.md), qui supprime définitivement les données locales après confirmation.

### 2. Terminer la configuration initiale

Au premier lancement, suivez l’assistant pour connecter votre fournisseur de modèles. Les réglages avancés facultatifs permettent de choisir l’emplacement des données ou de configurer l’agent ou le Notebook. Confirmez la configuration pour commencer à utiliser l’application.

Les réglages d’apparence et de notifications se trouvent dans les paramètres système. La rubrique **Général** donne accès au guide d’installation et de mise à jour manuelles.

L’ancien onglet Modèle devient **Capacités locales** et regroupe l’extraction PDF, les packs de langue OCR et la narration de recherche. La narration locale nécessite un modèle vocal installé localement.

### 3. Démarrer un projet de recherche

1. Cliquez sur **New project**, ouvrez une session et décrivez l’objectif de recherche, les entrées et les sorties attendues.
2. Joignez les fichiers, choisissez un modèle et un mode d’approbation, puis envoyez la tâche. Utilisez `@` pour référencer un fichier du projet ou `/` pour choisir une compétence.
3. Examinez l’activité des outils et les demandes d’approbation, prévisualisez les résultats et consultez les preuves disponibles dans **Provenance**.

> Les captures d'écran de ce README illustrent le flux de travail. Les libellés, catalogues et autres détails d'interface peuvent différer de la version que vous installez.

<a id="capacités-principales"></a>

## Que pouvez-vous faire avec AIPOCH Open-Science ?

| Tâche                             | Marche à suivre                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Examiner la littérature           | Importez depuis Zotero ou recherchez et importez des articles depuis PubMed. Sélectionnez-les selon vos critères et vérifiez les résultats dans les PDF originaux.            |
| Analyser des données              | Exécutez Python ou R dans un Notebook et examinez les tableaux et figures à côté des fichiers sources.                                                                        |
| Retrouver l’origine d’un résultat | Consultez les entrées, le code et l’historique d’une version dans la vue de provenance. Relancez le calcul si la procédure, les entrées et l’environnement sont disponibles.  |
| Transmettre un résultat           | Partagez un [paquet `.science`](#share-your-research) pour permettre l’examen des étapes et des versions de fichiers utilisées.                                               |
| Enrichir un processus             | Activez des connecteurs de données scientifiques, choisissez des compétences intégrées ou installez des compétences et des spécialistes depuis les catalogues.                |
| Choisir un modèle                 | Connectez un fournisseur compatible, une passerelle personnalisée ou un abonnement Claude ou Codex pris en charge. Les protocoles disponibles dépendent du moteur de l’agent. |

<a id="performances-aux-benchmarks"></a>

## Résultats des benchmarks

AIPOCH a évalué AIPOCH Open-Science sur des tâches allant de la recherche d’un article aux réponses sur son contenu et à l’exécution d’un plan de recherche. Les résultats ci-dessous proviennent des propres essais d’AIPOCH. Chaque score correspond à une tâche et à une configuration d’évaluation précises. Les évaluations couvrent aussi la reproduction de résultats de calcul et la formulation d’hypothèses à partir de données.

| Tâche                                       | Benchmark                                  | Résultat d’AIPOCH Open-Science                                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trouver l’article cible                     | LitQA2-FullText-Search                     | Pour **68 des 75 questions de test**, l’article cible figurait parmi les 30 premiers résultats sur LitQA2-FullText-Search (**Recall@30 de 90.67%**, gpt-6-astra).                                           |
| Répondre à partir de la littérature         | LitQA2-FullText                            | Lors d’un essai distinct sur LitQA2-FullText, Open-Science a répondu correctement à **70 questions sur 75** (**93.33% d’exactitude**, deepseek-flash avec raisonnement Max).                                |
| Produire une synthèse avec citations        | ScholarQA-CS2                              | Sur 100 questions de validation de ScholarQA-CS2, Open-Science a obtenu un **score composite de qualité de 0.9289/1** avec deepseek-v4-flash. Les références du test officiel utilisent d’autres questions. |
| Exécuter des workflows de recherche         | ASI-Bench                                  | Lors d’essais locaux ASI-Bench avec le même modèle, Open-Science a obtenu **59.46** en B4 et Codex **55.45**. Les scores B2 étaient presque identiques (**56.11** et **56.09**).                            |
| Reproduire des expériences ML/NLP           | AstaBench SUPER-Expert                     | **46.30%** sur output_match/mean lors d’un essai local de 45 tâches avec DeepSeek Flash/Max.                                                                                                                |
| Corriger des logiciels scientifiques        | SWE-bench Science, 119 tâches              | **62 tâches réussies sur 119** (**52.10%**) lors d’un essai local avec GPT-6 Astra.                                                                                                                         |
| Exécuter des tâches scientifiques           | TB-Science 0.1                             | Sur 70 tâches, **145/210** essais locaux réussis (**69.05%**) avec GPT-6 Astra/max. Ni rang officiel ni relevés individuels publics.                                                                        |
| Analyser des données biomédicales           | BiomniBench-DA                             | Sur BiomniBench-DA Public 50, deux modèles juges ont attribué **81.04** et **77.06** aux résultats. Leur moyenne à poids égaux était de **79.05**.                                                          |
| Reproduire des résultats publiés            | CORE-Bench-Hard                            | CORE-Bench-Hard — 36 tâches de test sur 37 réussies en local (97,30 %), nouveaux essais compris.                                                                                                            |
| Formuler des hypothèses à partir de données | DiscoveryBench                             | DiscoveryBench — Sur 25 tâches du jeu de validation, la note moyenne attribuée par le modèle juge en local est de 0,7467/1.                                                                                 |
| Comparer des publications                   | ArxivDIGESTables-Clean, 100 tâches de test | **49.03%** (`score_tables/mean`). Évaluation locale avec un autre modèle évaluateur.                                                                                                                        |
| Science des matériaux numérique             | CompMat-Bench Tasks (SF)                   | Avec GPT-6.2 Astra, 93 des 94 tâches en une étape avec guidage complet ont été réussies en local (**98.9%**).                                                                                               |

<details>
<summary>Périmètre et rapports d’évaluation</summary>

**Périmètre de l’évaluation :** ces rapports couvrent des essais locaux ou internes d’août à décembre 2026, avec les modèles et partitions indiqués ; ils n’ont pas été réexécutés pour la version actuelle. Les références sont des instantanés historiques, pas des classements en direct. Les scores de familles de benchmarks différentes ne sont pas directement comparables, et les écarts numériques ne prouvent pas une significativité statistique.

Consultez le [rapport AstaBench et ASI-Bench](https://aipoch.com/benchmark/open-science) et le [rapport BiomniBench-DA](https://aipoch.com/blog/open-science-biomnibench-da) pour les détails. Voir aussi le [résultat local TB-Science 0.1](https://aipoch.com/blog/aipoch-open-science-terminal-bench-science-local-result). Voir aussi le [résultat local SUPER-Expert](https://aipoch.com/blog/aipoch-open-science-astabench-super-expert-local-result). Voir aussi le [résultat local SWE-bench Science](https://aipoch.com/blog/aipoch-open-science-swe-bench-science-local-result).

[CORE-Bench-Hard · Rapport de reproductibilité](https://aipoch.com/blog/aipoch-open-science-core-bench-hard)

[ArxivDIGESTables-Clean · Rapport](https://aipoch.com/blog/aipoch-open-science-arxivdigestables-clean)

[CompMat-Bench · Rapport](https://aipoch.com/blog/aipoch-open-science-compmat-bench)

</details>

## Données, autorisations et confiance

AIPOCH Open-Science stocke les données de projet, les paramètres, les versions d'artefacts et les preuves de provenance sur l'ordinateur local. Les clés API sont conservées localement et utilisent le stockage sécurisé d'identifiants du système d'exploitation lorsqu'il est disponible. Les journaux sont locaux et ne sont pas téléversés automatiquement.

Un flux de données externe reste possible et doit être examiné :

- Les requêtes de modèle envoient l'invite et le contexte nécessaire au fournisseur de modèle sélectionné.
- Les recherches web et les connecteurs distants envoient leurs paramètres affichés à des services externes.
- Les connecteurs locaux peuvent exécuter des commandes de confiance sur l'ordinateur.
- L’application peut aussi contacter les serveurs de mise à jour, les catalogues du marché et les services de téléchargement d’environnements ou de modèles.
- Les pièces jointes, les références `@`, les journaux et les rapports générés peuvent contenir des données de recherche sensibles.

Choisissez le profil d'autorisation le plus étroit qui convienne à la tâche :

| Mode                 | Comportement                                                                                                                                                      | Usage recommandé                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `Ask for approval`   | Demande une autorisation pour les actions non couvertes par les autorisations limitées existantes ou les règles des outils de confiance de l’application          | Nouveaux flux, données sensibles, scripts peu familiers                   |
| `Auto-approve edits` | Utilise l’examen automatique natif du backend s’il existe ; sinon, n’autorise automatiquement que les opérations clairement peu risquées dans l’espace de travail | Travail d'édition de fichiers de confiance avec un accès externe contrôlé |
| `Full access`        | Autorise automatiquement les modifications, commandes, réseau et connecteurs                                                                                      | Travail clairement délimité, pleinement de confiance, sans surveillance   |

Le profil effectif dépend du backend et des autorisations existantes. Les règles des connecteurs, des outils et du réseau de calcul restent applicables ; vérifiez le mode effectif affiché par l’application.

Examinez les paramètres des connecteurs et l'activité des outils avant de les approuver. N'incluez jamais de clés API, de jetons d'accès, d'identifiants patients, de données non publiées ou de chemins locaux sensibles dans des captures d'écran ou des journaux d'issues publiques.

## Guides de développement

- **Développement** · [Compiler et empaqueter le code source](../development-quick-reference.md) · [Contribuer](../../CONTRIBUTING.md)
- **Exécuter Open-Science** · [Environnement autonome](../standalone-runtime.md) · [Cycle de vie du service](../../packages/open-science/CLI.md#service-lifecycle) · [Associer un appareil mobile](https://aipoch.com/docs/guides/remote-access/#mobile-pairing)
- **Automatisation** · [CLI](../../packages/open-science/CLI.md) · [Node.js SDK](../../packages/open-science/README.md) · [Connecter un client MCP](../../packages/open-science/CLI.md#external-agents-through-mcp)

## Questions fréquentes

<a id="pourquoi-le-test-de-connexion-au-modèle-échoue-t-il-"></a>

<details>
<summary>Pourquoi le test de connexion au modèle échoue-t-il ?</summary>

R : Vérifiez la clé API pour des caractères manquants ou des espaces, confirmez l'URL de base et la région, utilisez l'identifiant de modèle exact du fournisseur, et confirmez l'accès réseau et le solde du compte. Pour un abonnement Claude, réessayez la connexion navigateur partagée ou actualisez l'identifiant isolé `claude setup-token`, selon le mode sélectionné.

</details>

<a id="pourquoi-continue-est-il-désactivé-pendant-la-configuration-"></a>

<details>
<summary>Pourquoi <code>Continue</code> est-il désactivé pendant la configuration ?</summary>

R : L'étape courante n'a pas satisfait sa condition requise. Corrigez toute ligne d'environnement marquée `Action needed`, installez ou réparez l'environnement d'exécution de l'agent sélectionné, ou validez le fournisseur de modèle, selon l'étape active. La configuration Notebook est optionnelle et n'affecte que l'exécution Notebook.

</details>

<a id="comment-exécuter-des-travaux-sur-un-cluster-hpc-distant-"></a>

<details>
<summary>Comment exécuter des travaux sur un cluster HPC distant ?</summary>

R : **Remote Compute (SSH)** est toujours activé et ne doit pas être activé dans les paramètres. Enregistrez un hôte de calcul SSH sous **Paramètres → Connexions → Calcul**, rendez-le disponible pour la session courante, puis utilisez le langage naturel ou `/remote-compute-ssh`. Il faut un hôte SSH accessible, une authentification valide, les droits sur les répertoires nécessaires, ainsi que les logiciels, dépendances et ressources de calcul requis. Direct SSH ne nécessite pas d’ordonnanceur ; le mode Slurm exige un environnement Slurm opérationnel et le droit de soumettre des tâches. « Toujours activé » concerne la compétence, pas la disponibilité permanente de chaque hôte enregistré.

Kubernetes, Hugging Face Jobs, Modal et Ray sont également disponibles sur les cibles que vous connectez. Avant chaque soumission externe, approuvez la cible, la commande, les ressources et les sorties. Les relevés de récupération reprennent la collecte après un redémarrage ; les résultats publiés s’ouvrent dans Compute Preview. Vous devez fournir les comptes, logiciels, ressources et permissions ; les tâches cloud peuvent entraîner des frais.

</details>

<a id="y-a-t-il-une-interface-en-ligne-de-commande-"></a>

<details>
<summary>Y a-t-il une interface en ligne de commande ?</summary>

R : Oui. Installez la CLI autonome ou utilisez **Settings → General → Command line tool → Install command** pour contrôler une instance de bureau déjà en cours d’exécution. L’installation via npm nécessite Node.js ; Homebrew et les paquets autonomes avec environnement d’exécution intégré l’incluent. Initialisez le profil local, puis contrôlez le service et soumettez des tâches de recherche sans ouvrir de navigateur :

```bash
# Démarrer le service en arrière-plan
open-science init
open-science start --no-open

# Créer un projet et exécuter une tâche par son nom exact
open-science project create "Systematic review"
open-science run --project "Systematic review" \
  --prompt-file ./task.md \
  --approval-profile auto \
  --skill literature-review \
  --wait --json

# Télécharger un artefact généré
open-science artifacts list <session-id> --json
open-science artifacts download <artifact-id> --output ./report.md
```

Voir le [guide CLI](../../packages/open-science/CLI.md) pour la référence complète des commandes, les formats de sortie JSON/JSONL, les codes de sortie, et les options de service headless.

</details>

<a id="comment-inspecter-lorigine-dun-résultat-généré-"></a>

<details>
<summary>Comment inspecter l'origine d'un résultat généré ?</summary>

R : Ouvrez l'artefact généré et choisissez **Provenance**. Sélectionnez une version pour inspecter l'identité du contenu et, lorsqu'ils sont disponibles, le code producteur, l'historique d'exécution, les entrées, l'inventaire d'environnement, le contexte de conversation productrice, et les preuves du relecteur. Les preuves qu'AIPOCH Open-Science n'a pas pu vérifier sont marquées indisponibles.

</details>

<a id="puis-je-réviser-une-demande-antérieure-sans-perdre-la-conversation-qui-a-suivi-"></a>

<details>
<summary>Puis-je réviser une demande antérieure sans perdre la conversation qui a suivi ?</summary>

R : Oui. Modifiez un message utilisateur terminé et renvoyez-le pour créer une nouvelle branche à partir de ce point. Les tours ultérieurs d'origine restent disponibles, et les flèches de révision à côté du message basculent entre les chemins alternatifs.

</details>

## Contributeurs

Merci à toutes les personnes qui contribuent à AIPOCH Open-Science par leur code, leur documentation, leurs traductions, leurs signalements de bugs et leur aide à la communauté.

[Voir les contributeurs sur GitHub](https://github.com/aipoch/open-science/graphs/contributors)

[![Contributeurs à AIPOCH Open-Science](https://contrib.rocks/image?repo=aipoch/open-science)](https://github.com/aipoch/open-science/graphs/contributors)

## Participer

Aidez à améliorer AIPOCH Open-Science : signalez un bug, suggérez une fonctionnalité, posez une question ou contribuez. Choisissez un canal ci-dessous pour commencer.

| Canal                                                                    | Utilisez-le pour                                                                                   |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [GitHub Issues](https://github.com/aipoch/open-science/issues)           | Bogues, échecs reproductibles et propositions de fonctionnalités concrètes                         |
| [GitHub Discussions](https://github.com/aipoch/open-science/discussions) | Questions de conception, propositions de feuille de route et conversations techniques plus longues |
| [Discord](https://discord.gg/zxQAYjReRv)                                 | Aide communautaire, coordination des contributeurs et discussion informelle                        |
| [X / @aipoch_ai](https://x.com/aipoch_ai)                                | Annonces de version et mises à jour de construction en public                                      |
| [Site officiel d'AIPOCH Open-Science](https://aipoch.com/open-science)   | Présentation officielle du produit et téléchargements                                              |

Avant d'ouvrir une issue publique, retirez des journaux et captures d'écran les clés API, jetons, chemins de fichiers privés, données non publiées, identifiants patients et autres éléments sensibles. Voir [CONTRIBUTING.md](../../CONTRIBUTING.md) pour le flux de développement.

> Si AIPOCH Open-Science vous est utile, ajoutez une étoile au dépôt sur GitHub.

Les capacités livrées, partielles et prévues figurent dans la [carte des capacités](../ROADMAP.md#capability-map).

<a id="aipoch-open-science--article-et-citation"></a>

## Citation

Si vous utilisez AIPOCH Open-Science dans vos recherches, veuillez citer la [prépublication AIPOCH Open-Science](https://arxiv.org/abs/2610.17110).

<details>
<summary>Citation BibTeX</summary>

```bibtex
@misc{ouyang2026aipochopenscienceopensourceai,
      title={AIPOCH Open-Science: An Open-Source AI Research Workbench with Reproducible .science Packages},
      author={Wen Ouyang and Bocheng Huang and Qianyu Yao and Fei Sun and Minying Deng and Haoyue Cheng and Wenwen Zhou and Lei Mou and Yusi Wei and Jiang Li and Kun Zhu and Lei Wang and Yi Feng and Jiaheng Dai and Ke Qian and Dan Wang and Yahui Wang and Chenyi Wang and Mingsheng Lyu and Yaqiang Zhang and Ping Zheng and Chunhua Tang and Xinge Ma and Xu Zhang and Youjia Fan and Can Lu and Zhijun Dai and Man Hu and Qiqi Xie and Beinan Liu and Yuanning Guo and Yunze Liu and Jinhong Jiang and Xianjun Fu and Mingwei Zhang and Yuanji Xu and Shilin Xia and Bowen Yang and Mingjun Yu and Jingdun Xie and Xuwei Chen and Xia Zou and Yuzhou Xue and Jianguo Zhou and Chunhao Cao and Donghao Tian and Lei Huang and Jinxiao Li and Shengrong Long and Zefeng Song and Honglin Li and Jiang Luo and Wenying Jiang and Shanshan Li and Lei Dai and Ning Jiang and Ying Cai and Chaohui Li and Chunyan Peng and Hetong Zhao and Angqing Li and Chunyan Yang and Chongyang Sun and Yong Li and Xinyu Shi and Wei Dai and Ming Peng and Chen Sang and Yuanyuan Han and Desong Qiu and Haixin Miao and Jian Xu and Yi Chen and Xiaoliang Shi and Tian Shen and Teng Hu and Shuhao Wang and Yingyong Hou and Huimei Wang},
      year={2026},
      eprint={2610.17110},
      archivePrefix={arXiv},
      primaryClass={cs.SE},
      url={https://arxiv.org/abs/2610.17110},
}
```

</details>

## Licence

Licence Apache 2.0 — voir [LICENSE](../../LICENSE).
