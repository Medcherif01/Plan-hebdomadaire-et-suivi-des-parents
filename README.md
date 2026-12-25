# Plan Hebdomadaire 2026 - Application Web

Application de gestion des plans hebdomadaires avec génération automatique de plans de leçon par IA.

## 🚀 Déploiement

### Déploiement Cloudflare Workers (production)

Ce dépôt contient déjà `wrangler.jsonc` et le point d'entrée `worker.mjs`.
Le Worker configuré se nomme `plan-hebdomadaire2026-2027-et-suivi-des-parents`.

**Si l'ajout de MONGO_URL dans le tableau de bord Cloudflare affiche « Try again »**, utiliser Wrangler depuis le dossier du projet (Node.js 22+ et npm) :

```bash
npm ci
npx wrangler login
npx wrangler whoami
npm run cloudflare:secret:mongo
```

Vérifier que `whoami` affiche le compte Cloudflare auquel appartient le Worker. À l'invite de Wrangler, coller l'URI MongoDB Atlas complète **et renouvelée**, sans guillemets. L'entrée du secret ne doit pas être publiée dans Git ou les journaux. Cette commande crée une version du Worker avec le secret et la déploie immédiatement.

Vérifier ensuite la présence du secret et la connexion (lecture seule) :

```bash
npm run cloudflare:secrets:list
npm run cloudflare:check-db
```

Le diagnostic distingue une variable absente/invalide d'un problème d'authentification, de DNS, de TLS ou de réseau MongoDB. On peut aussi consulter `/api/health?checkDb=1` sur le Worker : `mongoConfigured: true` et `mongoConnected: true` doivent tous deux apparaître. Le code ne doit pas être considéré comme connecté si le diagnostic signale le mode mémoire.

Les autres secrets d'API se configurent de la même manière, par exemple `npx wrangler secret put GEMINI_API_KEY --config wrangler.jsonc`. Les valeurs réelles ne doivent **jamais** être mises dans `wrangler.jsonc`, `.dev.vars.example`, le fichier README ou un commit Git. Le dépôt étant public, renouveler immédiatement tout secret déjà publié.

Pour un test local, copier `.dev.vars.example` vers `.dev.vars` et remplacer les valeurs fictives. Ce fichier n'est pas destiné à la production.
Avant de déployer le code, lancer `npm run test:cloudflare`.

Documentation officielle : https://developers.cloudflare.com/workers/configuration/secrets/

### Variables d'environnement Vercel

Pour activer la génération de plans de leçon par IA, configurez les variables d'environnement suivantes sur Vercel :

#### Option 1 : GROQ API (Recommandé - Quota plus généreux)
```
GROQ_API_KEY=gsk_votre_cle_groq_ici
```

**Obtenir une clé GROQ :**
1. Créer un compte sur https://console.groq.com/
2. Aller dans "API Keys"
3. Créer une nouvelle clé API
4. Copier la clé (format : `gsk_...`)
5. L'ajouter dans Vercel → Settings → Environment Variables

**Avantages GROQ :**
- Quota gratuit plus élevé que Gemini
- Modèle rapide : llama-3.3-70b-versatile
- Pas de limite stricte de 20 requêtes/jour

#### Option 2 : Google Gemini API (Fallback)
```
GEMINI_API_KEY=votre_cle_gemini_ici
```

**Note :** Si `GROQ_API_KEY` est définie, elle sera utilisée en priorité. Gemini sera utilisé uniquement comme fallback si GROQ n'est pas disponible.

#### Autres variables requises
```
MONGO_URL=mongodb+srv://...
WORD_TEMPLATE_URL=https://...
LESSON_TEMPLATE_URL=https://...
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
```

## 📝 Fonctionnalités

### Génération de Plans de Leçon IA
- **Bouton disquette** : Génère un plan de leçon pour une seule ligne
- **Bouton global violet** : "Générer Plans de Leçon (Affichés)" - génère tous les plans affichés dans le tableau et les télécharge en ZIP

### Endpoints API
- `/api/generate-ai-lesson-plan` : Génération simple d'un plan
- `/api/generate-multiple-ai-lesson-plans` : Génération multiple en ZIP

## 🔧 Technologies
- **Backend** : Node.js, Express, MongoDB
- **IA** : GROQ API (llama-3.3-70b) ou Google Gemini
- **Templates** : Docxtemplater pour la génération Word
- **Déploiement** : Vercel

## 📚 Documentation
Les plans de leçon générés incluent :
- Titre d'unité
- Méthodes d'enseignement
- Outils pédagogiques
- Objectifs d'apprentissage
- Étapes chronométrées (45 min)
- Ressources et devoirs
- Différenciation pédagogique

---

**Dernière mise à jour:** 2026-01-21
# Build: 20260121-072644

# Deploy: 2026-01-21 11:24:15
# Deploy: 2026-01-23 11:48:03 UTC
# Deploy: 2026-01-23 12:17:09 UTC - Correction critique USE_GROQ
# Force deploy: 2026-01-23 19:18:37 UTC - Bouton disquette

🔄 Redéploiement: 2026-01-23 21:55:53 - Test bouton disquette BLEU→VERT

🔄 FORCE REDEPLOY: 2026-01-23 22:22:05 - Corrections colonnes + noms enseignants
