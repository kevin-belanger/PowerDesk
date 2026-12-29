# PowerDesk — 0.1.4

Prototype de bureau Web pour valider l'installation et le cycle de mise à jour.

## Prérequis

- Linux (Ubuntu recommandé). Docker et Docker Compose v2 sont installés automatiquement si absents lors de la commande d’installation. Des droits sudo ou root sont nécessaires pour cette étape.
- Git est installé automatiquement si absent lors du démarrage via le script curl.

## Installation

Depuis ton dossier personnel :

```sh
curl -fsSL https://raw.githubusercontent.com/kevin-belanger/PowerDesk/main/install.sh -o /tmp/powerdesk-install.sh && sh /tmp/powerdesk-install.sh
```

Le script clone le dépôt public dans `~/PowerDesk` ou met à jour le dépôt existant. Git et Docker sont installés si nécessaire.

Si le dépôt est déjà cloné, tu peux aussi lancer `sh powerdesk install` directement dans ce dossier.

Si Docker exige des droits administrateur, le script utilise sudo pour ses commandes Docker, sans modifier les groupes de ton utilisateur. L’application continue de s’exécuter avec un utilisateur non-root dans le conteneur.

PowerDesk est accessible localement sur http://127.0.0.1:8085. Pour un VPS, lancer depuis son propre poste :

```sh
ssh -N -L 8085:127.0.0.1:8085 utilisateur@IP_DU_VPS
```

Puis ouvrir http://127.0.0.1:8085 dans le navigateur.

### Accès public facultatif — test seulement

```sh
sh powerdesk public IP_OU_DOMAINE
```

Le profil public démarre Caddy sur les ports TCP 80 et 443 et configure l'adresse dans le fichier `.env`. Le mode local ne démarre pas de reverse proxy. Pour désactiver l'accès public :

```sh
sh powerdesk local
```

Accéder à `http://IP_OU_DOMAINE`. HTTPS est également configuré ; pour une IP, le certificat Caddy est normalement émis par son autorité locale et non reconnu par le navigateur. Pour un domaine public, configurer le DNS vers le serveur ; Caddy peut alors obtenir un certificat public. Les certificats et la configuration Caddy sont conservés dans deux volumes Docker.

Le mode public temporaire est **sans authentification** : toute personne ayant accès au serveur Web peut lire/modifier les notes et déclencher les mises à jour. Ne pas y mettre de secrets ni activer cette option sur un serveur de production. Il faudra activer une authentification et rediriger HTTP vers HTTPS avant utilisation réelle.

## Mise à jour

```sh
sh powerdesk update
```

Le script récupère le code avec Git et recrée les services nécessaires. Les commandes d’installation et d’activation du mode public recréent également les conteneurs, pour que le code local et le processus exécuté correspondent. Il n'exécute aucune compilation, aucun npm install et aucun docker build.

À partir de la version 0.1.1, l'application **Mises à jour** du bureau vérifie périodiquement GitHub. Une mise à jour applicative peut être déclenchée par un clic : le service updater effectue un fast-forward de Git, redémarre le processus Web et vérifie son démarrage. Si le nouveau serveur ne démarre pas, il tente de restaurer la révision précédente. L’arrêt du processus Web est borné à quatre secondes afin qu’une connexion HTTP bloquée ne puisse pas empêcher son redémarrage. Après installation, le bouton **Recharger le bureau** permet d'afficher le nouveau code sans effacer une note non enregistrée.

Les modifications de Compose, des scripts de déploiement ou du service updater exigent une mise à jour manuelle. Le service n'accepte que la branche main du dépôt HTTPS PowerDesk, sans modifications locales suivies ni historique divergent. La première activation nécessite une mise à jour manuelle. En cas d'installation initiale en root, préférer la commande curl d'installation pour récupérer le nouveau script avant de lancer Compose.

Images téléchargées une fois : Node.js 24 Alpine et alpine/git v2.52.0. Aucun socket Docker n'est monté. Les données restent dans `./data`.

Le port peut être personnalisé dans un fichier `.env` (`POWERDESK_PORT=8086`). L'adresse d'écoute par défaut est 127.0.0.1. Ne la changer que derrière une protection adaptée.

## Fonctions du prototype

- Bureau avec fenêtres déplaçables, minimisables et redimensionnables.
- Informations réelles sur le processus serveur via une API.
- Bloc-notes à persistance côté serveur.
- Écran À propos et commandes de déploiement.
- Gestionnaire des mises à jour Web avec vérification Git et restauration au besoin.

Il n'y a pas encore de terminal SSH, de gestionnaire d'agents IA, de connexion par abonnement ni de gestionnaire de clés. Aucun accès au socket Docker n'est nécessaire pour cette version.

## Développement sans Docker

```sh
node app/server.mjs
```

Ouvrir http://localhost:8080. Node.js 24 recommandé.

## Tests

```sh
node --test tests/*.test.mjs
```

Le prototype évite volontairement les dépendances npm et une chaîne de compilation afin de valider le déploiement avant de décider du framework final.
