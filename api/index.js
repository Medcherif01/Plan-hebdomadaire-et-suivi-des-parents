// api/index.js — v1, sélection dynamique du modèle, sortie JSON via prompt (sans generationConfig)

if (typeof process !== 'undefined' && typeof process.on === 'function') {
  process.on('uncaughtException', (err) => {
    console.error('⚠️ [Process Guard] Uncaught Exception:', err && err.stack ? err.stack : err);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('⚠️ [Process Guard] Unhandled Rejection:', reason);
  });
}

const IS_CLOUDFLARE_WORKER = Boolean(
  globalThis.__IS_CLOUDFLARE_WORKER__ ||
  (typeof process !== 'undefined' && process.env && (process.env.CLOUDFLARE_WORKER || process.env.WORKERS_RUNTIME)) ||
  typeof globalThis.WebSocketPair !== 'undefined'
);

// Protection contre les chargements multiples du module (Railway/Serverless/Workers)
if (global.appInstance) {
  console.log('⚠️ Module api/index.js déjà chargé, réutilisation de l\'instance existante');
  module.exports = global.appInstance;
  return;
}

const express = require('express');
const cors = require('cors');
const fileUpload = require('express-fileupload');
const XLSX = require('xlsx');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const fetch = (typeof globalThis.fetch === 'function') ? globalThis.fetch.bind(globalThis) : null;
const { MongoClient } = require('mongodb');
const archiver = require('archiver');
const webpush = require('web-push');
const path = require('path');
const fs = require('fs');
const moment = require('moment');
const crypto = require('crypto');
const zlib = require('zlib');
let GoogleGenAI;
try {
  GoogleGenAI = require('@google/genai').GoogleGenAI;
} catch (e) {
  GoogleGenAI = null;
}
const { generateDesignPlanHtml } = require('../design_plan_generator');
const {
  getOfficialLessonHeaderDataUri,
  buildTeacherWeeklyLessonPlansHtml
} = require('../lesson_plan_html_generator');
// ========================================================================
// ====================== AIDES POUR GÉNÉRATION WORD ======================
// ========================================================================

const xmlEscape = (str) => {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
};

const containsArabic = (text) => {
  if (typeof text !== 'string') return false;
  const arabicRegex = /[\u0600-\u06FF]/;
  return arabicRegex.test(text);
};

const formatTextForWord = (text, options = {}) => {
  if (!text || typeof text !== 'string' || text.trim() === '') {
    return '<w:p/>';
  }
  
  // Nettoyer le texte : supprimer les espaces/sauts de ligne avant et après
  const cleanedText = text.trim();
  
  const { color, italic } = options;
  const runPropertiesParts = [];
  runPropertiesParts.push('<w:sz w:val="22"/><w:szCs w:val="22"/>');
  if (color) runPropertiesParts.push(`<w:color w:val="${color}"/>`);
  if (italic) runPropertiesParts.push('<w:i/><w:iCs w:val="true"/>');

  let paragraphProperties = '';
  if (containsArabic(cleanedText)) {
    // Pour le texte arabe : RTL + centré
    paragraphProperties = '<w:pPr><w:bidi/><w:jc w:val="center"/></w:pPr>';
    runPropertiesParts.push('<w:rtl/>');
  }

  const runProperties = `<w:rPr>${runPropertiesParts.join('')}</w:rPr>`;
  
  // Conserver uniquement les sauts de ligne intentionnels de l'enseignant
  const lines = cleanedText.split(/\r\n|\n|\r/);
  const content = lines
    .map(line => `<w:t xml:space="preserve">${xmlEscape(line)}</w:t>`)
    .join('<w:br/>');
  return `<w:p>${paragraphProperties}<w:r>${runProperties}${content}</w:r></w:p>`;
};

const app = express();
app.use(cors());

let cfMongoAls = null;
if (IS_CLOUDFLARE_WORKER) {
  try {
    const { AsyncLocalStorage } = require('async_hooks');
    cfMongoAls = new AsyncLocalStorage();
  } catch (e) {
    cfMongoAls = null;
  }
}

let _lastRuntimeVapidKey = '';
function getRuntimeEnvVar(name) {
  if (typeof process !== 'undefined' && process && process.env && typeof process.env[name] === 'string' && process.env[name].trim()) {
    return process.env[name].trim();
  }
  const cfEnv = globalThis.__CF_ENV__;
  if (cfEnv && typeof cfEnv[name] === 'string' && cfEnv[name].trim()) {
    return cfEnv[name].trim();
  }
  return '';
}

function getRuntimeMongoUrl() {
  return (
    getRuntimeEnvVar('MONGO_URL') ||
    getRuntimeEnvVar('MONGODB_URI') ||
    getRuntimeEnvVar('MONGO_URI') ||
    (typeof MONGO_URL === 'string' ? MONGO_URL.trim() : '')
  );
}

function isValidMongoUrl(url) {
  return Boolean(url && (url.startsWith('mongodb://') || url.startsWith('mongodb+srv://')));
}

function classifyMongoError(err) {
  const code = err && (err.code || err.codeName);
  const msg = String((err && err.message) || err || '').toLowerCase();
  if (code === 18 || code === 8000 || msg.includes('authentication failed') || msg.includes('bad auth')) return 'auth_failed';
  if (msg.includes('querysrv') || msg.includes('enotfound') || msg.includes('eai_again') || msg.includes('dns')) return 'dns_error';
  if (msg.includes('timed out') || msg.includes('timeout') || msg.includes('server selection')) return 'timeout';
  if (msg.includes('tls') || msg.includes('ssl') || msg.includes('certificate')) return 'tls_error';
  if (msg.includes('econnrefused') || msg.includes('econnreset') || msg.includes('network') || msg.includes('socket')) return 'network_error';
  return 'connect_error';
}

function ensureRuntimeVapidConfigured() {
  if (!IS_CLOUDFLARE_WORKER) return;
  const pub = getRuntimeEnvVar('VAPID_PUBLIC_KEY');
  const priv = getRuntimeEnvVar('VAPID_PRIVATE_KEY');
  if (!pub || !priv) return;
  const fp = `${pub.slice(0, 12)}:${priv.length}`;
  if (fp === _lastRuntimeVapidKey) return;
  const rawSub = getRuntimeEnvVar('VAPID_SUBJECT');
  const sub = (rawSub.startsWith('mailto:') || rawSub.startsWith('https://')) ? rawSub : DEFAULT_VAPID_SUBJECT;
  try {
    webpush.setVapidDetails(sub, pub, priv);
    _lastRuntimeVapidKey = fp;
  } catch (e) {}
}

if (IS_CLOUDFLARE_WORKER) {
  app.use((req, res, next) => {
    ensureRuntimeVapidConfigured();
    if (!cfMongoAls) return next();
    const reqId = typeof req.headers['x-cf-req-id'] === 'string' ? req.headers['x-cf-req-id'] : '';
    const ctxMap = globalThis.__CF_CTX_MAP__;
    const reqCfCtx = (reqId && ctxMap && ctxMap.get(reqId)) || globalThis.__CF_CTX__ || null;
    if (reqId && ctxMap) ctxMap.delete(reqId);
    const reqCtx = { client: null, db: null, connectPromise: null, closed: false, cfCtx: reqCfCtx };
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      reqCtx.closed = true;
      const closeClient = async () => {
        try {
          if (reqCtx.connectPromise) {
            await reqCtx.connectPromise.catch(() => {});
          }
          if (reqCtx.client && typeof reqCtx.client.close === 'function') {
            await reqCtx.client.close();
          }
        } catch (e) {}
      };
      const task = closeClient();
      const cfCtx = reqCtx.cfCtx || globalThis.__CF_CTX__;
      if (cfCtx && typeof cfCtx.waitUntil === 'function') {
        try {
          cfCtx.waitUntil(task);
        } catch (e) {}
      }
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    return cfMongoAls.run(reqCtx, () => next());
  });
}

// Compression Brotli + GZIP haute performance (cache mémoire statique + async JSON)
const staticCompressedCache = new Map();
const STATIC_STAT_TTL_MS = 30000;
const STATIC_MIME_MAP = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

app.use((req, res, next) => {
  // Sur Cloudflare Workers, le CDN Edge sert déjà les fichiers statiques avec Brotli/HTTP3
  // et compresse automatiquement les réponses API (gain CPU + latence minimale).
  if (IS_CLOUDFLARE_WORKER) return next();
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const supportsBrotli = typeof zlib.brotliCompressSync === 'function' && acceptEncoding.includes('br');
  const supportsGzip = acceptEncoding.includes('gzip');
  if (!supportsBrotli && !supportsGzip) return next();

  // Cache Brotli + GZIP en mémoire vive pour les gros fichiers statiques (script.js, style.css, index.html)
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    const cleanRel = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '');
    if (/\.(js|css|html|svg)$/i.test(cleanRel) && !cleanRel.includes('..')) {
      const publicRoot = path.resolve(__dirname, '..', 'public');
      const fullPath = path.resolve(publicRoot, cleanRel);
      if (!fullPath.startsWith(publicRoot + path.sep)) return next();
      try {
        const now = Date.now();
        let cached = staticCompressedCache.get(fullPath);
        if (!cached || (now - cached.checkedAt) > STATIC_STAT_TTL_MS) {
          if (!fs.existsSync(fullPath)) {
            staticCompressedCache.delete(fullPath);
            return next();
          }
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) return next();
          const etag = `W/"${stat.size}-${stat.mtimeMs}"`;
          if (!cached || cached.mtimeMs !== stat.mtimeMs) {
            const rawBuf = fs.readFileSync(fullPath);
            cached = {
              mtimeMs: stat.mtimeMs,
              etag,
              checkedAt: now,
              ext: path.extname(cleanRel).toLowerCase(),
              gzipped: zlib.gzipSync(rawBuf, { level: 6 }),
              brotli: typeof zlib.brotliCompressSync === 'function'
                ? zlib.brotliCompressSync(rawBuf, {
                    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
                  })
                : null
            };
            staticCompressedCache.set(fullPath, cached);
          } else {
            cached.checkedAt = now;
          }
        }
        if (req.headers['if-none-match'] === cached.etag) {
          res.statusCode = 304;
          return res.end();
        }
        const useBr = supportsBrotli && cached.brotli;
        res.setHeader('Content-Type', STATIC_MIME_MAP[cached.ext] || 'application/octet-stream');
        res.setHeader('Content-Encoding', useBr ? 'br' : 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('ETag', cached.etag);
        res.setHeader(
          'Cache-Control',
          cached.ext === '.html' ? 'no-cache' : 'public, max-age=600, stale-while-revalidate=3600'
        );
        return res.send(useBr ? cached.brotli : cached.gzipped);
      } catch (e) {}
    }
  }

  // Compression asynchrone des réponses JSON volumineuses (/api/*) sur le threadpool libuv (sans double stringify)
  if (supportsGzip) {
    const origJson = res.json.bind(res);
    res.json = function (body) {
      if (res.headersSent) return res;
      try {
        const jsonStr = JSON.stringify(body);
        if (jsonStr === undefined) return origJson(body);
        if (jsonStr.length > 1536) {
          const buf = Buffer.from(jsonStr, 'utf8');
          zlib.gzip(buf, { level: zlib.constants.Z_BEST_SPEED }, (err, compressed) => {
            if (res.headersSent) return;
            if (err || !compressed) {
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              return res.end(jsonStr);
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.end(compressed);
          });
          return res;
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(jsonStr);
      } catch (e) {}
      return origJson(body);
    };
  }
  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(fileUpload());
// --- CONFIGURATION POUR LE FRONTEND ---
// On définit le chemin vers le dossier public (qui est un dossier parent à 'api')
const SAFE_API_DIR = (typeof __dirname === 'string' && __dirname) ? __dirname : '';
const publicPath = SAFE_API_DIR ? path.join(SAFE_API_DIR, '..', 'public') : '';

// 1. Sur Node/Railway/AI Studio, Express sert les fichiers statiques (sur Cloudflare Workers, env.ASSETS s'en charge au Edge)
if (!IS_CLOUDFLARE_WORKER) {
  app.use(express.static(publicPath, { maxAge: '1h', etag: true }));

  // 2. Route pour la page d'accueil (Health Check de Railway)
  app.get('/', (req, res) => {
    res.sendFile(path.join(publicPath, 'index.html'));
  });

  // 3. Route de secours pour le diagnostic (optionnel)
  app.get('/diagnostic', (req, res) => {
    res.sendFile(path.join(publicPath, 'diagnostic.html'));
  });
}
// --------------------------------------
const MONGO_URL = process.env.MONGO_URL;
const WORD_TEMPLATE_URL = process.env.WORD_TEMPLATE_URL;
const LESSON_TEMPLATE_URL = process.env.LESSON_TEMPLATE_URL;

// ========================================================================
// GENERATEURS DE SYSTEME DE SECOURS POUR TEMPLATES WORD (DOCX)
// ========================================================================
function createDefaultLessonTemplateZip() {
  const zip = new PizZip();
  
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`);

  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`);

  zip.file('word/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rDefault>
  </w:docDefaults>
</w:styles>`);

  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="34"/><w:color w:val="1E3A8A"/></w:rPr><w:t>FICHE DE PRÉPARATION DE LEÇON</w:t></w:r></w:p>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="2563EB"/></w:rPr><w:t>{Matiere} - {Classe}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Enseignant : {NomEnseignant} | Semaine : {Semaine} | Séance : {Seance} | Date : {Jour} {Date}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="1E293B"/></w:rPr><w:t>Titre du cours / Leçon : </w:t></w:r><w:r><w:t>{Lecon}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Unité pédagogique : </w:t></w:r><w:r><w:t>{TitreUnite}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>🎯 Objectifs d'apprentissage :</w:t></w:r></w:p>
    <w:p><w:r><w:t>{Objectifs}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>🛠 Méthodes &amp; Outils :</w:t></w:r></w:p>
    <w:p><w:r><w:t>Méthodes : {Methodes}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Outils &amp; Matériel : {Outils}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>⏱ Déroulement de la séance :</w:t></w:r></w:p>
    <w:p><w:r><w:t>{Contenu}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>📚 Ressources pédagogiques :</w:t></w:r></w:p>
    <w:p><w:r><w:t>{Ressources}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>📝 Devoirs à la maison :</w:t></w:r></w:p>
    <w:p><w:r><w:t>{Devoirs}</w:t></w:r></w:p>
    <w:p><w:pPr><w:spacing w:before="140"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr><w:t>🌟 Différenciation pédagogique :</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>• Soutien &amp; Remédiation : </w:t></w:r><w:r><w:t>{DiffLents}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>• Approfondissement : </w:t></w:r><w:r><w:t>{DiffTresPerf}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>• Démarche collective : </w:t></w:r><w:r><w:t>{DiffTous}</w:t></w:r></w:p>
  </w:body>
</w:document>`);

  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Générateur pédagogique intégré de secours (Ultra-résilient)
 * Produit un plan de leçon complet et structuré si le service IA (Gemini/Groq) est indisponible ou hors quota.
 */
function generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus) {
  const lang = typeof detectLessonLanguage === 'function' 
    ? detectLessonLanguage(enseignant, matiere, lecon, travaux) 
    : (/[\u0600-\u06FF]/.test(`${enseignant || ''} ${matiere || ''} ${lecon || ''}`) ? 'ar' : 'fr');
  const isEn = lang === 'en';
  const isAr = lang === 'ar';
  const topic = lecon && String(lecon).trim().length > 1 && lecon !== '-' ? String(lecon).trim() : `${matiere || 'Séance de cours'}`;

  if (isEn) {
    return {
      TitreUnite: `Unit: ${matiere || 'Course Unit'} - ${topic}`,
      Methodes: "Active learning, guided practice, formative feedback, differentiated instruction",
      Outils: support && support !== 'Non spécifié' ? support : "Textbook, worksheets, board, multimedia projector",
      Objectifs: `- Master the fundamental principles and key concepts of: ${topic}\n- Apply core knowledge through targeted classroom exercises on "${topic}"\n- Demonstrate autonomous reasoning and analytical problem solving`,
      etapes: [
        { phase: "Introduction & Hook", duree: "5 min", activite: `Review prior concepts, present the learning intentions, and engage students with an opening hook on "${topic}".` },
        { phase: "Guided Practice & Core Activity", duree: "25 min", activite: `Interactive instruction and concept development focusing specifically on "${topic}". Classroom tasks: ${travaux && travaux !== 'Non spécifié' ? travaux : `Targeted exercises on ${topic}`}. Materials: ${support && support !== 'Non spécifié' ? support : 'Curriculum resources'}.` },
        { phase: "Synthesis & Formative Assessment", duree: "10 min", activite: `Consolidate key learnings on "${topic}", review student solutions, and clarify misconceptions.` },
        { phase: "Wrap-up & Homework", duree: "5 min", activite: `Summarize the lesson outcomes on "${topic}" and assign homework: ${devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `Consolidation exercises on ${topic}`}.` }
      ],
      Ressources: support && support !== 'Non spécifié' ? support : "Curriculum textbook, guided notes, educational handouts",
      Devoirs: devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `Consolidation exercises on ${topic}`,
      DiffLents: "Step-by-step scaffolding, visual aids, and one-on-one guided prompts",
      DiffTresPerf: "Challenging application problems and peer-tutoring leadership",
      DiffTous: "Multi-modal presentation and regular understanding checks"
    };
  } else if (isAr) {
    return {
      TitreUnite: `الوحدة: ${matiere || 'المادة الدراسية'} - ${topic}`,
      Methodes: "التعلم النشط، الممارسة الموجهة، التمايز البيداغوجي، الحوار والمناقشة",
      Outils: support && support !== 'Non spécifié' ? support : "الكتاب المدرسي، السبورة، أوراق العمل، الوسائل التعليمية",
      Objectifs: `- استيعاب وفهم المفاهيم الأساسية الخاصة بدرس: ${topic}\n- تطبيق المعارف المكتسبة عبر أنشطة صفية وتمارين موجهة في موضوع: ${topic}\n- تنمية التفكير التحليلي والقدرة على الاستنتاج الذاتي والتطبيق السليم`,
      etapes: [
        { phase: "التهيئة والتمهيد", duree: "5 دقائق", activite: `مراجعة المكتسبات السابقة، إثارة دافعية التلاميذ، وإعلان أهداف الدرس: "${topic}".` },
        { phase: "بناء التعلمات والنشاط الرئيسي", duree: "25 دقيقة", activite: `الشرح التفاعلي وبناء المفاهيم المحددة في درس "${topic}". أعمال الصف المبرمجة: ${travaux && travaux !== 'Non spécifié' ? travaux : `تمارين وتطبيقات حول ${topic}`}. الاعتماد على السند: ${support && support !== 'Non spécifié' ? support : 'المعينات التربوية المعتمدة'}.` },
        { phase: "التقويم التكويني والتركيب", duree: "10 دقائق", activite: `مناقشة الحلول المتعلقة بدرس "${topic}"، رصد الثغرات وتصحيح الأخطاء الشائعة، وتركيب خلاصة الدرس.` },
        { phase: "الخاتمة وتكليف الواجبات", duree: "5 دقائق", activite: `تأكيد المفاهيم الأساسية لدرس "${topic}" وتوجيه التلاميذ للواجبات المنزلية: ${devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `تمارين التثبيت المنزلي لدرس ${topic}`}.` }
      ],
      Ressources: support && support !== 'Non spécifié' ? support : "الكتاب المدرسي المعتمد، المذكرات البيداغوجية، بطاقات الأنشطة",
      Devoirs: devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `إنجاز تمارين تطبيقية في موضوع ${topic}`,
      DiffLents: "دعم فردي موجه، تبسيط التعليمات وتقديم أمثلة إرشادية خطوة بخطوة",
      DiffTresPerf: "تمارين إثرائية متقدمة ومسائل مفتوحة لتحفيز التفكير الإبداعي",
      DiffTous: "تنويع أساليب العرض والتفاعل ومراعاة وتيرة التعلم لجميع المتعلمين"
    };
  } else {
    return {
      TitreUnite: `Unité : ${matiere || 'Discipline'} - ${topic}`,
      Methodes: "Pédagogie active, démarche explicite, pratique guidée puis autonome, différenciation",
      Outils: support && support !== 'Non spécifié' ? support : "Manuel scolaire, tableau interactif/feutre, fiches d'exercices",
      Objectifs: `- Comprendre et assimiler les notions clés du thème spécifique : ${topic}\n- Réinvestir les savoirs et compétences acquis dans des exercices ciblés sur « ${topic} »\n- Développer l'esprit d'analyse et l'autonomie méthodologique des élèves`,
      etapes: [
        { phase: "Introduction & Accroche", duree: "5 min", activite: `Rappel des prérequis pertinents, mise en situation motivante et formulation claire des objectifs d'apprentissage sur « ${topic} ».` },
        { phase: "Activité Principale & Entraînement", duree: "25 min", activite: `Explicitation et approfondissement du thème « ${topic} ». Mise en œuvre des travaux de classe : ${travaux && travaux !== 'Non spécifié' ? travaux : `exercices et recherche sur ${topic}`}. Exploitation du support : ${support && support !== 'Non spécifié' ? support : 'documents et manuel scolaire'}.` },
        { phase: "Synthèse & Évaluation formative", duree: "10 min", activite: `Mise en commun des productions des élèves sur « ${topic} », institutionnalisation des notions clés et remédiation des erreurs récurrentes.` },
        { phase: "Clôture & Devoirs", duree: "5 min", activite: `Bilan récapitulatif de la séance consacrée à « ${topic} » et consignes de travail personnel : ${devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `exercices d'application sur ${topic}`}.` }
      ],
      Ressources: support && support !== 'Non spécifié' ? support : "Manuel officiel, fiches pédagogiques, ressources documentaires",
      Devoirs: devoirsPrevus && devoirsPrevus !== 'Non spécifié' ? devoirsPrevus : `Consolidation et exercices d'application sur ${topic}`,
      DiffLents: "Étayage progressif, consignes simplifiées, exemples repères et accompagnement ciblé",
      DiffTresPerf: "Activités d'approfondissement, défis de réflexion et rôle de tuteur d'équipe",
      DiffTous: "Modalités d'apprentissage variées (individuel, binôme) et progression par paliers"
    };
  }
}

function createDefaultWordTemplateZip() {
  const zip = new PizZip();
  
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);

  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);

  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`);

  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>PLAN HEBDOMADAIRE - CLASSE {classe}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Semaine {semaine} ({plageSemaine})</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Remarques générales / Notes :</w:t></w:r></w:p>
    <w:p><w:r><w:t>{notes}</w:t></w:r></w:p>
    {#jours}
    <w:p><w:r><w:rPr><w:b/><w:color w:val="2563EB"/></w:rPr><w:t>Jour : {jourDateComplete}</w:t></w:r></w:p>
    {#matieres}
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Matière : {matiere}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Leçon : {Lecon}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Travail de classe : {travailDeClasse}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Support : {Support}</w:t></w:r></w:p>
    <w:p><w:r><w:t>Devoirs : {devoirs}</w:t></w:r></w:p>
    {/matieres}
    {/jours}
  </w:body>
</w:document>`);

  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Cache mémoire haute performance pour les modèles Word (évite de retélécharger sur chaque requête)
const TEMPLATE_CACHE_TTL_MS = 30 * 60 * 1000;
let _lessonTemplateCache = { url: null, buf: null, isCustom: false, expiresAt: 0 };
let _lessonTemplateInFlight = null;
let _wordTemplateCache = { url: null, buf: null, expiresAt: 0 };
let _wordTemplateInFlight = null;

async function getLessonTemplateBuffer() {
  const url = (process.env.LESSON_TEMPLATE_URL || LESSON_TEMPLATE_URL || '').trim();
  const now = Date.now();
  if (_lessonTemplateCache.buf && _lessonTemplateCache.url === url && now < _lessonTemplateCache.expiresAt) {
    return _lessonTemplateCache.buf;
  }
  if (_lessonTemplateInFlight) return _lessonTemplateInFlight;

  _lessonTemplateInFlight = (async () => {
    if (url && url.startsWith('http')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        console.log(`📡 Téléchargement modèle leçon (mis en cache 30 min) depuis: ${url}`);
        const resp = await fetch(url, { redirect: 'follow', signal: controller.signal });
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf && buf.length > 100) {
            _lessonTemplateCache = { url, buf, isCustom: true, expiresAt: Date.now() + TEMPLATE_CACHE_TTL_MS };
            return buf;
          }
        }
        console.warn(`⚠️ Téléchargement modèle leçon échoué (HTTP ${resp.status}), utilisation du modèle intégré de secours.`);
      } catch (err) {
        console.warn(`⚠️ Exception téléchargement modèle leçon: ${err.message}, utilisation du modèle intégré.`);
      } finally {
        clearTimeout(timer);
      }
    }
    const fallbackBuf = createDefaultLessonTemplateZip();
    _lessonTemplateCache = { url, buf: fallbackBuf, isCustom: false, expiresAt: Date.now() + 5 * 60 * 1000 };
    return fallbackBuf;
  })();

  try {
    return await _lessonTemplateInFlight;
  } finally {
    _lessonTemplateInFlight = null;
  }
}

async function getWordTemplateBuffer() {
  const url = (process.env.WORD_TEMPLATE_URL || WORD_TEMPLATE_URL || '').trim();
  const now = Date.now();
  if (_wordTemplateCache.buf && _wordTemplateCache.url === url && now < _wordTemplateCache.expiresAt) {
    return _wordTemplateCache.buf;
  }
  if (_wordTemplateInFlight) return _wordTemplateInFlight;

  _wordTemplateInFlight = (async () => {
    if (url && url.startsWith('http')) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        console.log(`📡 Téléchargement modèle hebdo (mis en cache 30 min) depuis: ${url}`);
        const resp = await fetch(url, { redirect: 'follow', signal: controller.signal });
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf && buf.length > 100) {
            _wordTemplateCache = { url, buf, expiresAt: Date.now() + TEMPLATE_CACHE_TTL_MS };
            return buf;
          }
        }
        console.warn(`⚠️ Téléchargement modèle hebdo échoué (HTTP ${resp.status}), utilisation du modèle intégré de secours.`);
      } catch (err) {
        console.warn(`⚠️ Exception téléchargement modèle hebdo: ${err.message}, utilisation du modèle intégré.`);
      } finally {
        clearTimeout(timer);
      }
    }
    const fallbackBuf = createDefaultWordTemplateZip();
    _wordTemplateCache = { url, buf: fallbackBuf, expiresAt: Date.now() + 5 * 60 * 1000 };
    return fallbackBuf;
  })();

  try {
    return await _wordTemplateInFlight;
  } finally {
    _wordTemplateInFlight = null;
  }
}

// Configuration IA Providers (GROQ et GEMINI)
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.API_KEY || process.env.GEMINI_API_KEY_1;
const USE_GROQ = GROQ_API_KEY ? true : false;
const AI_API_KEY = USE_GROQ ? GROQ_API_KEY : GEMINI_API_KEY;

// Configuration Web Push (VAPID)
const DEFAULT_VAPID_PUBLIC_KEY = 'BDuAoL4lagqZmYl4BPdCFYBwRhoqGMrcWUFAbF1pMBWq2e0JOV6fL_WitURlXXhXTROGB2vYpnvgSDZfAoZq0Jo';
const DEFAULT_VAPID_PRIVATE_KEY = 'TVK1zF6o5s-SK3OQnGCMgu4KZCNxg3py4YA4sMqtItg';
const DEFAULT_VAPID_SUBJECT = 'mailto:admin@plan-hebdomadaire.com';

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim() || DEFAULT_VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim() || DEFAULT_VAPID_PRIVATE_KEY;
const rawVapidSubject = (process.env.VAPID_SUBJECT || '').trim();
const VAPID_SUBJECT = (rawVapidSubject.startsWith('mailto:') || rawVapidSubject.startsWith('https://'))
  ? rawVapidSubject
  : DEFAULT_VAPID_SUBJECT;

// Configuration de web-push avec les clés VAPID
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      VAPID_SUBJECT,
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
    console.log('✅ Web Push VAPID configuré');
  } catch (vapidErr) {
    console.warn('⚠️ Clés VAPID personnalisées invalides, utilisation des clés par défaut:', vapidErr.message);
    try {
      webpush.setVapidDetails(DEFAULT_VAPID_SUBJECT, DEFAULT_VAPID_PUBLIC_KEY, DEFAULT_VAPID_PRIVATE_KEY);
    } catch (e) {}
  }
} else {
  console.warn('⚠️ Clés VAPID manquantes - notifications push désactivées');
}

const arabicTeachers = ['Majed', 'Jaber', 'Imad', 'Saeed', 'Amal Arabe'];
const englishTeachers = ['Kamel', 'Kenneh'];

function isEnglishTeacher(username, userLang, subject) {
  if (userLang === 'en') return true;
  const u = String(username || '').trim().toLowerCase();
  const s = String(subject || '').trim().toLowerCase();
  if (englishTeachers.some(t => t.toLowerCase() === u || u.includes(t.toLowerCase()))) return true;
  if (u.includes('kamel') || u.includes('kenneh') || u.includes('english') || u.includes('anglais')) return true;
  if (s.includes('anglais') || s.includes('english') || s.includes('esl')) return true;
  return false;
}

function isArabicTeacher(username, userLang, subject) {
  if (userLang === 'ar') return true;
  const u = String(username || '').trim().toLowerCase();
  const s = String(subject || '').trim().toLowerCase();
  if (arabicTeachers.some(t => t.toLowerCase() === u || u.includes(t.toLowerCase()))) return true;
  if (u.includes('majed') || u.includes('jaber') || u.includes('imad') || u.includes('saeed') || u.includes('amal arabe') || u.includes('arabe') || u.includes('arab') || /[\u0600-\u06FF]/.test(u)) return true;
  if (s.includes('arabe') || s.includes('islam') || s.includes('coran') || s.includes('tarbiya') || /[\u0600-\u06FF]/.test(s)) return true;
  return false;
}

const maleTeachers = [
  'Mohamed', 'Abas', 'Jaber', 'Imad', 'Kamel', 'Kenneh', 'Majed', 'Mohamed Ali', 'Morched', 
  'Saeed', 'Sami', 'Sylvano', 'Tonga', 'Oumarou', 'Zine', 'Youssouf',
  'محمد', 'عباس', 'جابر', 'عماد', 'كامل', 'ماجد', 'محمد علي', 'مرشد', 'سعيد', 'سامي', 'زين', 'يوسف'
];

const femaleTeachers = [
  'Amina', 'Fatima', 'Khadija', 'Mariam', 'Salma', 'Zainab', 'Nour', 'Houda', 
  'Leila', 'Sarah', 'Zohra', 'Farah', 'Amal', 'Amal Arabe',
  'أمينة', 'فاطمة', 'خديجة', 'مريم', 'سلمى', 'زينب', 'نور', 'هدى', 'ليلى', 'سارة', 'زهرة', 'أمل', 'فرح'
];

const primaireTeachers = [
  'Mouna', 'Hajar', 'Meriem', 'Salma P', 'Khadija P', 'Aicha', 'Hanane', 'Amal',
  'منى', 'هاجر', 'مريم', 'عائشة', 'حنان', 'أمل'
];

const maternelleTeachers = [
  'Nadia', 'Samira', 'Imane', 'Fatima Zahra', 'Siham',
  'نادية', 'سميرة', 'إيمان', 'فاطمة الزهراء', 'سهام'
];

function isMaternelleClassServer(cls) {
  if (!cls) return false;
  const c = String(cls).trim().toUpperCase();
  const clean = c.replace(/[\s\-_]+/g, "");
  return clean === "PS" || clean === "MS" || clean === "GS" ||
         clean === "PETITESECTION" || clean === "MOYENNESECTION" || clean === "GRANDESECTION" ||
         clean.includes("MATERNELLE") || clean.includes("روضة") || clean.includes("روضه") ||
         clean === "PS1" || clean === "MS1" || clean === "GS1" ||
         clean === "PS2" || clean === "MS2" || clean === "GS2";
}

const isMusicTeacher = (name) => {
  if (!name) return false;
  const n = String(name).trim().toLowerCase();
  return n === 'farah' || n.includes('farah') || n === 'music' || n === 'musique' || n.includes('music') || n.includes('musique') || n.includes('فرح') || n.includes('موسيقى');
};

const isAmalArabeTeacher = (name) => {
  if (!name) return false;
  const n = String(name).trim().toLowerCase();
  return (n.includes('amal') || n.startsWith('amal') || n.includes('أمل')) && (n.includes('arabe') || n.includes('arab') || n.includes('عرب'));
};

const isAmalSoleTeacher = (name) => {
  if (!name) return false;
  const n = String(name).trim().toLowerCase();
  if (isAmalArabeTeacher(n)) return false;
  return n === 'amal' || n.startsWith('amal ') || n.includes('amal') || n === 'أمل';
};

function detectLessonLanguage(enseignant, matiere, lecon, travaux) {
  const text = `${enseignant || ''} ${matiere || ''} ${lecon || ''} ${travaux || ''}`;
  // 1. Détection arabe par caractères arabes ou matières d'arabe/islam/coran
  const isArabicChar = /[\u0600-\u06FF]/.test(text);
  const isArabicSubject = /arabe|islam|coran|tarbiya|tawhid|hadith|fiqh|sirah|tajweed|عربي|اسلام|قرآن|تربية|توحيد|فقه|حديث|سيرة/i.test(matiere || '');
  const isArabicTeacher = (Array.isArray(arabicTeachers) && arabicTeachers.some(t => String(enseignant || '').toLowerCase().includes(t.toLowerCase()))) || isAmalArabeTeacher(enseignant);
  if (isArabicChar || isArabicSubject || isArabicTeacher) {
    return 'ar';
  }

  // 2. Détection anglais par matière ou enseignant
  const isEnglishSubject = /anglais|english|esl/i.test(matiere || '');
  const isEnglishTeacher = Array.isArray(englishTeachers) && englishTeachers.some(t => String(enseignant || '').toLowerCase().includes(t.toLowerCase()));
  if (isEnglishSubject || isEnglishTeacher) {
    return 'en';
  }

  return 'fr';
}

// EXCEPTION UNIQUE : Seule Amal (Anglais) intervient dans deux sections (Filles et Primaire uniquement).
const isDualSectionTeacher = (name) => {
  if (!name) return false;
  return isAmalSoleTeacher(name);
};

const isDualMusicTeacher = isDualSectionTeacher;

// ========================================================================
// SÉPARATION STRICTE ET DÉFINITIVE DES SECTIONS
// ========================================================================
const _classNameCacheServer = new Map();
function cleanClassNameServer(rawClass) {
  if (typeof rawClass !== 'string') return cleanClassNameUncachedServer(rawClass);
  if (_classNameCacheServer.has(rawClass)) return _classNameCacheServer.get(rawClass);
  const result = cleanClassNameUncachedServer(rawClass);
  if (_classNameCacheServer.size >= 512) _classNameCacheServer.clear();
  _classNameCacheServer.set(rawClass, result);
  return result;
}
function cleanClassNameUncachedServer(rawClass) {
  if (!rawClass) return '';
  let str = String(rawClass).trim();
  if (!str || str === '—' || str === '-' || str === '–') return '';
  // Enlever les mentions redondantes "Garçons", "Garçon", "Garcons", "Filles", "Fille", "Section ..."
  str = str
    .replace(/\b(?:section\s*)?(?:garçons|garçon|garcons|garcon|filles|fille|boys|girls|banin|banat)\b/gi, '')
    .replace(/[\(\)\[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const canonMatch = str.match(/^(PEI\s*[1-5]|DP\s*[1-2]|PP\s*[1-5]|PS|MS|GS|KG\s*[1-3]|CP|CE\s*[1-2]|CM\s*[1-2])$/i);
  if (canonMatch) {
    return canonMatch[1].replace(/\s+/g, '').toUpperCase();
  }
  return str;
}

function isClassAllowedInSection(className, section) {
  const sec = String(section || 'garcons').toLowerCase().trim();
  const c = cleanClassNameServer(className).toUpperCase();
  if (!c) return false;
  const isMat = isMaternelleClassServer(c) || /^(PS|MS|GS|KG\s*[1-3])$/i.test(c);
  const isPrim = /^(PP\s*[1-5]|CP|CE\s*[1-2]|CM\s*[1-2])$/i.test(c);
  const isSec = /^(PEI\s*[1-5]|DP\s*[1-2])$/i.test(c);

  if (sec === 'maternelle') return isMat || (!isPrim && !isSec);
  if (sec === 'primaire') return isPrim || (!isMat && !isSec);
  if (sec === 'garcons' || sec === 'filles') return isSec || (!isMat && !isPrim);
  return true;
}

const _maleTeacherSet = new Set(maleTeachers.map(t => t.toLowerCase()));
const _femaleTeacherSet = new Set(femaleTeachers.map(t => t.toLowerCase()));
const _primaryTeacherSet = new Set(primaireTeachers.map(t => t.toLowerCase()));
const _kindergartenTeacherSet = new Set(maternelleTeachers.map(t => t.toLowerCase()));
function isTeacherAllowedInSection(teacherName, section) {
  if (!teacherName) return true;
  const t = String(teacherName).trim();
  if (!t || t === '—' || t === '-' || t === '–') return true;
  const sec = String(section || 'garcons').toLowerCase().trim();
  const tLow = t.toLowerCase();

  // Exception unique : Amal (Anglais) est autorisée UNIQUEMENT en Filles et Primaire
  if (isAmalSoleTeacher(t)) {
    return sec === 'filles' || sec === 'primaire';
  }

  const inMale = _maleTeacherSet.has(tLow);
  const inFemale = _femaleTeacherSet.has(tLow);
  const inPrimaire = _primaryTeacherSet.has(tLow);
  const inMaternelle = _kindergartenTeacherSet.has(tLow);

  if (sec === 'garcons') {
    if (inFemale || inPrimaire || inMaternelle || isAmalArabeTeacher(t)) return false;
    return true;
  }
  if (sec === 'filles') {
    if (inMale || inPrimaire || inMaternelle) return false;
    return true;
  }
  if (sec === 'primaire') {
    if (inMale || inFemale || inMaternelle || isAmalArabeTeacher(t)) return false;
    return true;
  }
  if (sec === 'maternelle') {
    if (inMale || inFemale || inPrimaire || isAmalArabeTeacher(t)) return false;
    return true;
  }
  return true;
}

function isRowAllowedForSection(row, targetSection) {
  if (!row || typeof row !== 'object') return false;
  const sec = String(targetSection || 'garcons').toLowerCase().trim();

  // Si la ligne porte explicitement une AUTRE section valide, l'exclure pour ne jamais mélanger les sections
  if (row._section || row.Section || row.section) {
    const rowSec = String(row._section || row.Section || row.section).toLowerCase().trim();
    if (['garcons', 'filles', 'primaire', 'maternelle'].includes(rowSec) && rowSec !== sec) {
      return false;
    }
  }

  const clsKey = (typeof findKey === 'function' ? findKey(row, 'Classe') : null) || (row.Classe !== undefined ? 'Classe' : (row.classe !== undefined ? 'classe' : 'Classe'));
  const rawClassStr = String(row[clsKey] || '').trim();
  if (sec === 'garcons' && /\b(filles|fille|girls|banat)\b/i.test(rawClassStr)) return false;
  if (sec === 'filles' && /\b(garçons|garçon|garcons|garcon|boys|banin)\b/i.test(rawClassStr)) return false;

  if (rawClassStr) {
    const cleaned = cleanClassNameServer(rawClassStr);
    if (cleaned) {
      if (!isClassAllowedInSection(cleaned, sec)) return false;
      row[clsKey] = cleaned;
    }
  }

  // Supprimer immédiatement tout nom d'enseignant appartenant à une autre section
  const ensKey = (typeof findKey === 'function' ? findKey(row, 'Enseignant') : null) || (row.Enseignant !== undefined ? 'Enseignant' : (row.enseignant !== undefined ? 'enseignant' : 'Enseignant'));
  const ensVal = String(row[ensKey] || '').trim();
  if (ensVal && !isTeacherAllowedInSection(ensVal, sec)) {
    row[ensKey] = '';
  }

  row._section = sec;
  return true;
}

function resolveSectionTeacher(section, classe, subject, candidateTeacher, subTeacherDocs = []) {
  const sec = String(section || 'garcons').toLowerCase().trim();
  const cleanCls = cleanClassNameServer(classe) || String(classe || '').trim();

  const cand = String(candidateTeacher || '').trim();
  // Si un enseignant valide de CETTE section est déjà fourni (ex: import Excel ou tableau de saisie), le conserver strictement
  if (cand && cand !== '—' && cand !== '-' && cand !== '–' && isTeacherAllowedInSection(cand, sec)) {
    return cand;
  }

  if (Array.isArray(subTeacherDocs) && subTeacherDocs.length > 0) {
    const exactMatch = subTeacherDocs.find(d =>
      (!d.section || d.section === sec) &&
      d.classe && isClassMatchServer(cleanClassNameServer(d.classe), cleanCls) &&
      isEquivalentSubjectServer(d.matiere, subject) &&
      d.enseignant && String(d.enseignant).trim() && String(d.enseignant).trim() !== '—' &&
      isTeacherAllowedInSection(d.enseignant, sec)
    );
    if (exactMatch && exactMatch.enseignant) return exactMatch.enseignant.trim();

    const fallbackMatch = subTeacherDocs.find(d =>
      (!d.section || d.section === sec) &&
      (d.classe === 'all' || !d.classe) &&
      isEquivalentSubjectServer(d.matiere, subject) &&
      d.enseignant && String(d.enseignant).trim() && String(d.enseignant).trim() !== '—' &&
      isTeacherAllowedInSection(d.enseignant, sec)
    );
    if (fallbackMatch && fallbackMatch.enseignant) return fallbackMatch.enseignant.trim();
  }

  return (cand && isTeacherAllowedInSection(cand, sec)) ? cand : '';
}

function filterPlanDataBySection(rows, section) {
  if (!Array.isArray(rows)) return [];
  const sec = String(section || 'garcons').toLowerCase().trim();

  let hasValidSectionTeachers = false;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const ensKey = (typeof findKey === 'function' ? findKey(r, 'Enseignant') : null) || 'Enseignant';
    const ens = String(r[ensKey] || r.Enseignant || r.enseignant || '').trim();
    if (ens && ens !== '—' && ens !== '-' && isTeacherAllowedInSection(ens, sec)) {
      hasValidSectionTeachers = true;
      break;
    }
  }

  const result = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const ensKey = (typeof findKey === 'function' ? findKey(r, 'Enseignant') : null) || 'Enseignant';
    const ens = String(r[ensKey] || r.Enseignant || r.enseignant || '').trim();
    if (hasValidSectionTeachers && ens && ens !== '—' && ens !== '-' && !isTeacherAllowedInSection(ens, sec)) {
      continue;
    }
    const copy = { ...r };
    // _originalCopy is browser edit state, not a school record.
    // Never send or persist its recursively nested copies.
    delete copy._originalCopy;
    if (isRowAllowedForSection(copy, sec)) {
      result.push(copy);
    }
  }
  return result;
}

// ========================================================================
// GARANTIE ABSOLUE DES 8 PÉRIODES (1 À 8) POUR CHAQUE JOUR ET CHAQUE CLASSE
// Sans jamais générer de doublons ni inventer des classes absentes du plan/Excel
// ========================================================================
function ensureAllPeriods1To8ForPlan(data, section, weekNumber) {
  if (!Array.isArray(data)) return [];
  const schoolDays = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi"];

  // Helper pour déterminer la richesse de contenu d'une ligne (pour choisir la meilleure en cas de doublon)
  const getRowScore = (r) => {
    if (!r || typeof r !== 'object') return -1;
    let score = 0;
    const mat = String(r['Matière'] || r.matiere || (typeof findKey === 'function' ? r[findKey(r, 'Matière')] : '') || '').trim();
    const ens = String(r['Enseignant'] || r.enseignant || (typeof findKey === 'function' ? r[findKey(r, 'Enseignant')] : '') || '').trim();
    const lec = String(r['Leçon'] || r.lecon || (typeof findKey === 'function' ? r[findKey(r, 'Leçon')] : '') || '').trim();
    const tra = String(r['Travaux de classe'] || r.travaux || (typeof findKey === 'function' ? r[findKey(r, 'Travaux de classe')] : '') || '').trim();
    const dev = String(r['Devoirs'] || r.devoirs || (typeof findKey === 'function' ? r[findKey(r, 'Devoirs')] : '') || '').trim();
    const sup = String(r['Support'] || r.support || (typeof findKey === 'function' ? r[findKey(r, 'Support')] : '') || '').trim();

    if (mat && mat !== '—' && mat !== '-') score += 10;
    if (ens && ens !== '—' && ens !== '-') score += 5;
    if (lec && lec !== '—' && lec !== '-') score += 20;
    if (tra && tra !== '—' && tra !== '-') score += 15;
    if (dev && dev !== '—' && dev !== '-') score += 20;
    if (sup && sup !== '—' && sup !== '-') score += 10;
    return score;
  };

  // Extraire strictement les classes réellement présentes dans data en normalisant le nom (sans "Garçons"/"Filles")
  const canonicalClassMap = new Map();
  data.forEach(r => {
    if (!r || typeof r !== 'object') return;
    const rawC = (r['Classe'] || r.classe || (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : ''))?.trim();
    const c = cleanClassNameServer(rawC);
    if (c && c !== '—' && c !== '-') {
      const cKey = findKey(r, 'Classe') || 'Classe';
      r[cKey] = c;
      const cLow = c.toLowerCase();
      if (!canonicalClassMap.has(cLow)) {
        canonicalClassMap.set(cLow, c);
      }
    }
  });

  // Uniquement si data ne contient absolument aucune classe, utiliser les classes par défaut propres de la section
  if (canonicalClassMap.size === 0) {
    if (section === 'garcons' || section === 'filles') {
      ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2'].forEach(c => canonicalClassMap.set(c.toLowerCase(), c));
    } else if (section === 'primaire') {
      ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'].forEach(c => canonicalClassMap.set(c.toLowerCase(), c));
    } else if (section === 'maternelle') {
      ['PS', 'MS', 'GS'].forEach(c => canonicalClassMap.set(c.toLowerCase(), c));
    }
  }

  // 2. Déterminer les libellés de jours avec date pour cette semaine
  const dayStringMap = new Map();
  const datesNode = typeof getSectionWeekDates === 'function' ? getSectionWeekDates(section, weekNumber) : null;
  let weekStartDate = null;
  if (datesNode?.start) {
    weekStartDate = new Date(datesNode.start + 'T00:00:00Z');
  }

  schoolDays.forEach(d => {
    if (weekStartDate && !isNaN(weekStartDate.getTime()) && typeof getDateForDayNameNode === 'function') {
      const dt = getDateForDayNameNode(weekStartDate, d);
      dayStringMap.set(d, dt ? formatDateFrenchNode(dt) : d);
    }
  });

  data.forEach(r => {
    if (!r) return;
    const rawJ = (r['Jour'] || r.jour || (typeof findKey === 'function' ? r[findKey(r, 'Jour')] : ''))?.trim();
    if (rawJ) {
      for (const d of schoolDays) {
        if (rawJ.toLowerCase().includes(d.toLowerCase()) && !dayStringMap.has(d)) {
          dayStringMap.set(d, rawJ);
        }
      }
    }
  });

  schoolDays.forEach(d => {
    if (!dayStringMap.has(d)) dayStringMap.set(d, d);
  });

  // 3. Indexer les séances existantes par (classe, jour, période) en fusionnant proprement tout doublon éventuel
  const existingMap = new Map();
  let maxPeriodDetected = 8;

  data.forEach(row => {
    if (!row || typeof row !== 'object') return;
    const rawC = (row['Classe'] || row.classe || (typeof findKey === 'function' ? row[findKey(row, 'Classe')] : ''))?.trim();
    const rawJ = (row['Jour'] || row.jour || (typeof findKey === 'function' ? row[findKey(row, 'Jour')] : ''))?.trim();
    const rawP = String(row['Période'] || row.periode || (typeof findKey === 'function' ? row[findKey(row, 'Période')] : '') || '').replace(/[^0-9]/g, '');
    const pVal = parseInt(rawP, 10);

    let matchedDay = typeof extractDayNameFromString === 'function' ? extractDayNameFromString(rawJ) : null;
    if (!matchedDay && rawJ) {
      for (const d of schoolDays) {
        if (rawJ.toLowerCase().includes(d.toLowerCase())) {
          matchedDay = d;
          break;
        }
      }
    }

    if (rawC && matchedDay && !isNaN(pVal) && pVal >= 1 && pVal <= 10) {
      if (pVal > maxPeriodDetected) maxPeriodDetected = pVal;
      const cleanC = cleanClassNameServer(rawC) || rawC;
      const clsCanonical = canonicalClassMap.get(cleanC.toLowerCase()) || cleanC;
      const k = `${clsCanonical.toLowerCase()}___${matchedDay.toLowerCase()}___${pVal}`;

      if (!existingMap.has(k)) {
        existingMap.set(k, { ...row });
      } else {
        // S'il y avait un doublon sur ce même créneau (Classe + Jour + Période), garder la ligne la plus complète/récente sans dupliquer la ligne !
        const prev = existingMap.get(k);
        const prevScore = getRowScore(prev);
        const newScore = getRowScore(row);
        if (newScore > prevScore) {
          const merged = { ...prev, ...row };
          ['Leçon', 'Travaux de classe', 'Support', 'Devoirs', 'Objectifs'].forEach(f => {
            const fk = findKey(merged, f) || f;
            const prevFk = findKey(prev, f) || f;
            const vNew = String(row[fk] || '').trim();
            const vOld = String(prev[prevFk] || '').trim();
            if ((!vNew || vNew === '—' || vNew === '-') && vOld && vOld !== '—' && vOld !== '-') {
              merged[fk] = prev[prevFk];
            }
          });
          existingMap.set(k, merged);
        } else {
          // Même si prev est meilleur, récupérer d'éventuels textes saisis dans row si prev a le même cours
          const matPrev = String(prev[findKey(prev, 'Matière') || 'Matière'] || '').trim();
          const matNew = String(row[findKey(row, 'Matière') || 'Matière'] || '').trim();
          if (matPrev && matNew && isEquivalentSubjectServer(matPrev, matNew)) {
            ['Leçon', 'Travaux de classe', 'Support', 'Devoirs', 'Objectifs'].forEach(f => {
              const fk = findKey(prev, f) || f;
              const newFk = findKey(row, f) || f;
              const vPrev = String(prev[fk] || '').trim();
              const vNew = String(row[newFk] || '').trim();
              if ((!vPrev || vPrev === '—' || vPrev === '-') && vNew && vNew !== '—' && vNew !== '-') {
                prev[fk] = row[newFk];
              }
            });
          }
        }
      }
    }
  });

  // 4. Construire la liste garantie avec exactement 1 ligne par créneau (1 à maxPeriodDetected) pour chaque jour et chaque classe
  const result = [];
  const sortedClasses = Array.from(new Set(canonicalClassMap.values())).sort();

  sortedClasses.forEach(cls => {
    schoolDays.forEach(day => {
      const dayLabel = dayStringMap.get(day) || day;
      for (let p = 1; p <= maxPeriodDetected; p++) {
        const k = `${cls.toLowerCase()}___${day.toLowerCase()}___${p}`;
        const deterministicId = `${section}_${weekNumber}_${cls}_${day}_P${p}`.replace(/\s+/g, '_');
        if (existingMap.has(k)) {
          const item = existingMap.get(k);
          const clsKey = findKey(item, 'Classe') || 'Classe';
          const jourKey = findKey(item, 'Jour') || 'Jour';
          const perKey = findKey(item, 'Période') || 'Période';
          item[clsKey] = cls;
          item[jourKey] = dayLabel;
          item[perKey] = String(p);
          item._section = section;
          item._id = deterministicId;
          result.push(item);
        } else {
          result.push({
            'Classe': cls,
            'Jour': dayLabel,
            'Période': String(p),
            'Enseignant': '',
            'Matière': '—',
            'Leçon': '',
            'Travaux de classe': '—',
            'Support': '',
            'Devoirs': '',
            '_section': section,
            '_id': deterministicId
          });
        }
      }
    });
  });

  return result;
}

const defaultWeeksConfig = {
  1: { title: "Semaine 1", titleAr: "الأسبوع 1", start: "2026-08-30", end: "2026-09-03" },
  2: { title: "Semaine 2", titleAr: "الأسبوع 2", start: "2026-09-06", end: "2026-09-10" },
  3: { title: "Semaine 3", titleAr: "الأسبوع 3", start: "2026-09-13", end: "2026-09-17" },
  4: { title: "Semaine 4", titleAr: "الأسبوع 4", start: "2026-09-20", end: "2026-09-24" },
  5: { title: "Semaine 5", titleAr: "الأسبوع 5", start: "2026-09-27", end: "2026-10-01" },
  6: { title: "Semaine 6", titleAr: "الأسبوع 6", start: "2026-10-04", end: "2026-10-08" },
  7: { title: "Semaine 7", titleAr: "الأسبوع 7", start: "2026-10-11", end: "2026-10-15" },
  8: { title: "Semaine 8", titleAr: "الأسبوع 8", start: "2026-10-18", end: "2026-10-22" },
  9: { title: "Semaine 9", titleAr: "الأسبوع 9", start: "2026-10-25", end: "2026-10-29" },
  10: { title: "Semaine 10", titleAr: "الأسبوع 10", start: "2026-11-01", end: "2026-11-05" },
  11: { title: "Semaine 11", titleAr: "الأسبوع 11", start: "2026-11-08", end: "2026-11-12" },
  12: { title: "Semaine 12", titleAr: "الأسبوع 12", start: "2026-11-15", end: "2026-11-19" },
  13: { title: "Semaine 13", titleAr: "الأسبوع 13", start: "2026-11-29", end: "2026-12-03" },
  14: { title: "Semaine 14", titleAr: "الأسبوع 14", start: "2026-12-06", end: "2026-12-10" },
  15: { title: "Semaine 15", titleAr: "الأسبوع 15", start: "2026-12-13", end: "2026-12-17" },
  16: { title: "Semaine 16", titleAr: "الأسبوع 16", start: "2026-12-20", end: "2026-12-24" },
  17: { title: "Semaine 17", titleAr: "الأسبوع 17", start: "2026-12-27", end: "2026-12-31" },
  18: { title: "Semaine 18", titleAr: "الأسبوع 18", start: "2027-01-03", end: "2027-01-07" },
  19: { title: "Semaine 19", titleAr: "الأسبوع 19", start: "2027-01-17", end: "2027-01-21" },
  20: { title: "Semaine 20", titleAr: "الأسبوع 20", start: "2027-01-24", end: "2027-01-28" },
  21: { title: "Semaine 21", titleAr: "الأسبوع 21", start: "2027-01-31", end: "2027-02-04" },
  22: { title: "Semaine 22", titleAr: "الأسبوع 22", start: "2027-02-07", end: "2027-02-11" },
  23: { title: "Semaine 23", titleAr: "الأسبوع 23", start: "2027-02-14", end: "2027-02-18" },
  24: { title: "Semaine 24", titleAr: "الأسبوع 24", start: "2027-02-21", end: "2027-02-25" },
  25: { title: "Semaine 25", titleAr: "الأسبوع 25", start: "2027-03-14", end: "2027-03-18" },
  26: { title: "Semaine 26", titleAr: "الأسبوع 26", start: "2027-03-21", end: "2027-03-25" },
  27: { title: "Semaine 27", titleAr: "الأسبوع 27", start: "2027-03-28", end: "2027-04-01" },
  28: { title: "Semaine 28", titleAr: "الأسبوع 28", start: "2027-04-04", end: "2027-04-08" },
  29: { title: "Semaine 29", titleAr: "الأسبوع 29", start: "2027-04-11", end: "2027-04-15" },
  30: { title: "Semaine 30", titleAr: "الأسبوع 30", start: "2027-04-18", end: "2027-04-22" },
  31: { title: "Semaine 31", titleAr: "الأسبوع 31", start: "2027-04-25", end: "2027-04-29" },
  32: { title: "Semaine 32", titleAr: "الأسبوع 32", start: "2027-05-02", end: "2027-05-06" },
  33: { title: "Semaine 33", titleAr: "الأسبوع 33", start: "2027-05-23", end: "2027-05-27" },
  34: { title: "Semaine 34", titleAr: "الأسبوع 34", start: "2027-05-30", end: "2027-06-03" },
  35: { title: "Semaine 35", titleAr: "الأسبوع 35", start: "2027-06-06", end: "2027-06-10" },
  36: { title: "Semaine 36", titleAr: "الأسبوع 36", start: "2027-06-13", end: "2027-06-17" },
  37: { title: "Semaine 37", titleAr: "الأسبوع 37", start: "2027-06-20", end: "2027-06-24" },
  38: { title: "Semaine 38", titleAr: "الأسبوع 38", start: "2027-06-27", end: "2027-06-30" }
};

const specificWeekDateRangesNode = {};
for (const [wNum, wData] of Object.entries(defaultWeeksConfig)) {
  specificWeekDateRangesNode[wNum] = { start: wData.start, end: wData.end };
}

const SCHOOL_SECTIONS = ['garcons', 'filles', 'primaire', 'maternelle'];
const sectionSpecificWeekDateRangesNode = {
  garcons: {},
  filles: {},
  primaire: {},
  maternelle: {}
};
for (const sec of SCHOOL_SECTIONS) {
  for (const [wNum, wData] of Object.entries(defaultWeeksConfig)) {
    sectionSpecificWeekDateRangesNode[sec][wNum] = { start: wData.start, end: wData.end };
  }
}

function getSectionWeekDates(section, weekNumber) {
  const normSec = String(section || '').toLowerCase().trim();
  const secDates = sectionSpecificWeekDateRangesNode[normSec];
  if (secDates && secDates[weekNumber]) {
    return secDates[weekNumber];
  }
  return specificWeekDateRangesNode[weekNumber] || { start: '', end: '', title: `Semaine ${weekNumber}`, titleAr: `الأسبوع ${weekNumber}` };
}

function getEffectiveDisplayWeekServer(section, weekNumber, explicitDisplayWeek, className) {
  if (explicitDisplayWeek !== undefined && explicitDisplayWeek !== null && String(explicitDisplayWeek).trim() !== '') {
    const parsed = Number(explicitDisplayWeek);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  const effectiveSec = (className && typeof isMaternelleClassServer === 'function' && isMaternelleClassServer(className))
    ? 'maternelle'
    : String(section || 'garcons').toLowerCase().trim();
  const datesObj = getSectionWeekDates(effectiveSec, weekNumber);
  if (datesObj && datesObj.title) {
    const m = String(datesObj.title).match(/(?:Semaine|Week|S)\s*0*(\d+)/i);
    if (m && m[1]) return parseInt(m[1], 10);
  }
  if (datesObj && datesObj.titleAr) {
    const mAr = String(datesObj.titleAr).match(/(?:الأسبوع|اسبوع)\s*0*(\d+)/);
    if (mAr && mAr[1]) return parseInt(mAr[1], 10);
  }
  return Number(weekNumber) || 1;
}

const validUsers = {
  // Garçons
  "Mohamed": "Mohamed", "Abas": "Abas", "Jaber": "Jaber", "Imad": "Imad", "Kamel": "Kamel",
  "Majed": "Majed", "Mohamed Ali": "Mohamed Ali", "Morched": "Morched",
  "Saeed": "Saeed", "Sami": "Sami", "Sylvano": "Sylvano", "Tonga": "Tonga", "Oumarou": "Oumarou", "Zine": "Zine", "Youssouf": "Youssouf",
  // Filles
  "Amina": "Amina", "Fatima": "Fatima", "Khadija": "Khadija", "Mariam": "Mariam",
  "Salma": "Salma", "Zainab": "Zainab", "Nour": "Nour", "Houda": "Houda",
  "Leila": "Leila", "Sarah": "Sarah", "Zohra": "Zohra",
  // Enseignantes multi-sections (Filles & Primaire/Maternelle)
  "Farah": "Farah", "farah": "farah", "Music": "Music", "Musique": "Musique", "music": "music", "musique": "musique",
  "Amal": "Amal", "amal": "amal", "Amal Arabe": "Amal Arabe", "amal arabe": "amal arabe",
  // Primaire & Maternelle
  "Nadia": "Nadia", "Samira": "Samira", "Imane": "Imane", "Fatima Zahra": "Fatima Zahra",
  "Mouna": "Mouna", "Siham": "Siham", "Hajar": "Hajar", "Meriem": "Meriem",
  "Salma P": "Salma P", "Khadija P": "Khadija P", "Aicha": "Aicha", "Hanane": "Hanane"
};

let cachedDb = null;

class InMemoryCollection {
  constructor(name, db = null) {
    this.name = name;
    this.db = db;
    this.items = [];
  }

  _notifyChange() {
    if (this._inBatch) return;
    if (this.db && typeof this.db.saveToDisk === 'function') {
      this.db.saveToDisk();
    }
  }

  async findOne(query) {
    if (!query) return this.items[0] || null;
    return this.items.find(item => this._matches(item, query)) || null;
  }

  find(query = {}, options = {}) {
    let result = this.items.filter(item => this._matches(item, query));
    let sortObj = null;
    let limitCount = null;
    let skipCount = 0;
    const cursor = {
      sort: (s) => {
        sortObj = s;
        return cursor;
      },
      limit: (n) => {
        limitCount = n;
        return cursor;
      },
      skip: (n) => {
        skipCount = n;
        return cursor;
      },
      project: () => cursor,
      projection: () => cursor,
      toArray: async () => {
        let res = [...result];
        if (sortObj && typeof sortObj === 'object') {
          const entries = Object.entries(sortObj);
          if (entries.length > 0) {
            res.sort((a, b) => {
              for (const [key, dir] of entries) {
                const valA = a ? a[key] : undefined;
                const valB = b ? b[key] : undefined;
                if (valA === valB) continue;
                if (valA === undefined) return 1;
                if (valB === undefined) return -1;
                const comparison = valA > valB ? 1 : -1;
                return (dir === -1 || dir === 'desc') ? -comparison : comparison;
              }
              return 0;
            });
          }
        }
        if (skipCount > 0) res = res.slice(skipCount);
        if (typeof limitCount === 'number') res = res.slice(0, limitCount);
        return res;
      },
    };
    return cursor;
  }

  async insertOne(doc) {
    const newItem = { _id: doc._id || String(Date.now()) + Math.random().toString(36).substr(2, 5), ...doc };
    this.items.push(newItem);
    this._notifyChange();
    return { acknowledged: true, insertedId: newItem._id };
  }

  async insertMany(docs) {
    const insertedIds = {};
    docs.forEach((doc, idx) => {
      const newItem = { _id: doc._id || String(Date.now()) + idx, ...doc };
      this.items.push(newItem);
      insertedIds[idx] = newItem._id;
    });
    this._notifyChange();
    return { acknowledged: true, insertedIds };
  }

  _setDeep(obj, path, value) {
    if (!path.includes('.')) {
      obj[path] = value;
      return;
    }
    const parts = path.split('.');
    let curr = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (curr[part] === undefined || curr[part] === null || typeof curr[part] !== 'object') {
        curr[part] = {};
      }
      curr = curr[part];
    }
    curr[parts[parts.length - 1]] = value;
  }

  async updateOne(filter, update, options = {}) {
    let index = this.items.findIndex(item => this._matches(item, filter));
    if (index >= 0) {
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          this._setDeep(this.items[index], k, v);
        }
      }
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          const curr = this._getValueByPath(this.items[index], k) || 0;
          this._setDeep(this.items[index], k, curr + v);
        }
      }
      this._notifyChange();
      return { modifiedCount: 1, matchedCount: 1 };
    } else if (options.upsert) {
      const newItem = { _id: filter._id || filter.endpoint || filter.week || `${Date.now()}_${Math.random().toString(36).slice(2, 10)}` };
      for (const [k, v] of Object.entries(filter)) {
        if (!k.startsWith('$') && (typeof v !== 'object' || v === null)) {
          newItem[k] = v;
        }
      }
      if (update.$setOnInsert) {
        for (const [k, v] of Object.entries(update.$setOnInsert)) {
          this._setDeep(newItem, k, v);
        }
      }
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          this._setDeep(newItem, k, v);
        }
      }
      this.items.push(newItem);
      this._notifyChange();
      return { modifiedCount: 0, matchedCount: 0, upsertedCount: 1 };
    }
    return { modifiedCount: 0, matchedCount: 0 };
  }

  async updateMany(filter, update) {
    let count = 0;
    this.items.forEach(item => {
      if (this._matches(item, filter)) {
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            this._setDeep(item, k, v);
          }
        }
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            const curr = this._getValueByPath(item, k) || 0;
            this._setDeep(item, k, curr + v);
          }
        }
        count++;
      }
    });
    if (count > 0) this._notifyChange();
    return { modifiedCount: count, matchedCount: count };
  }

  async deleteOne(filter) {
    const index = this.items.findIndex(item => this._matches(item, filter));
    if (index >= 0) {
      this.items.splice(index, 1);
      this._notifyChange();
      return { deletedCount: 1 };
    }
    return { deletedCount: 0 };
  }

  async deleteMany(filter) {
    const initialLen = this.items.length;
    this.items = this.items.filter(item => !this._matches(item, filter));
    const deletedCount = initialLen - this.items.length;
    if (deletedCount > 0) this._notifyChange();
    return { deletedCount };
  }

  async bulkWrite(operations) {
    if (!Array.isArray(operations) || operations.length === 0) return { ok: 1 };
    const prevBatch = this._inBatch;
    this._inBatch = true;
    try {
      for (const op of operations) {
        if (op.updateOne) {
          await this.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
        } else if (op.insertOne) {
          await this.insertOne(op.insertOne.document);
        } else if (op.deleteOne) {
          await this.deleteOne(op.deleteOne.filter);
        }
      }
    } finally {
      this._inBatch = prevBatch;
    }
    this._notifyChange();
    return { ok: 1 };
  }

  async countDocuments(query = {}) {
    return this.items.filter(item => this._matches(item, query)).length;
  }

  async distinct(field, query = {}) {
    const matched = this.items.filter(item => this._matches(item, query));
    const set = new Set();
    matched.forEach(item => {
      const val = this._getValueByPath(item, field);
      if (Array.isArray(val)) {
        val.forEach(v => {
          if (v !== undefined && v !== null && v !== '') set.add(v);
        });
      } else if (val !== undefined && val !== null && val !== '') {
        set.add(val);
      }
    });
    return Array.from(set);
  }

  async createIndex() { return 'ok'; }
  async dropIndex() { return 'ok'; }

  _getValueByPath(obj, keyPath) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (keyPath in obj) return obj[keyPath];
    const parts = keyPath.split('.');
    let curr = obj;
    for (let i = 0; i < parts.length; i++) {
      if (curr === null || curr === undefined) return undefined;
      const part = parts[i];
      if (Array.isArray(curr)) {
        const remaining = parts.slice(i).join('.');
        return curr.map(item => this._getValueByPath(item, remaining)).flat();
      }
      curr = curr[part];
    }
    return curr;
  }

  _matches(item, query) {
    if (!query || typeof query !== 'object' || Object.keys(query).length === 0) return true;
    for (const key of Object.keys(query)) {
      if (key === '$or') {
        if (!Array.isArray(query.$or)) return false;
        const matchedOr = query.$or.some(subQuery => this._matches(item, subQuery));
        if (!matchedOr) return false;
        continue;
      }
      if (key === '$and') {
        if (!Array.isArray(query.$and)) return false;
        const matchedAnd = query.$and.every(subQuery => this._matches(item, subQuery));
        if (!matchedAnd) return false;
        continue;
      }

      const qVal = query[key];
      const iVal = this._getValueByPath(item, key);

      if (qVal instanceof RegExp) {
        if (!qVal.test(String(iVal ?? ''))) return false;
      } else if (qVal && typeof qVal === 'object' && !Array.isArray(qVal) && !(qVal instanceof Date)) {
        if (qVal.$exists !== undefined) {
          const exists = iVal !== undefined;
          if (exists !== Boolean(qVal.$exists)) return false;
        }
        if (qVal.$regex !== undefined) {
          let reg = qVal.$regex;
          if (!(reg instanceof RegExp)) {
            const opts = qVal.$options || 'i';
            const cacheKey = `${reg}__${opts}`;
            if (!this._regexCache) this._regexCache = new Map();
            reg = this._regexCache.get(cacheKey);
            if (!reg) {
              if (this._regexCache.size > 200) this._regexCache.clear();
              try {
                reg = new RegExp(qVal.$regex, opts);
              } catch (e) {
                reg = new RegExp(String(qVal.$regex).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opts);
              }
              this._regexCache.set(cacheKey, reg);
            }
          }
          if (!reg.test(String(iVal ?? ''))) return false;
        }
        if (qVal.$in && Array.isArray(qVal.$in)) {
          const inMatches = Array.isArray(iVal)
            ? iVal.some(v => qVal.$in.some(target => String(target) === String(v)))
            : qVal.$in.some(target => String(target) === String(iVal));
          if (!inMatches) return false;
        }
        if (qVal.$nin && Array.isArray(qVal.$nin)) {
          const ninMatches = Array.isArray(iVal)
            ? iVal.every(v => !qVal.$nin.some(target => String(target) === String(v)))
            : !qVal.$nin.some(target => String(target) === String(iVal));
          if (!ninMatches) return false;
        }
        if (qVal.$ne !== undefined) {
          if (String(iVal) === String(qVal.$ne)) return false;
        }
        if (qVal.$gt !== undefined) {
          const compA = iVal instanceof Date ? iVal.getTime() : iVal;
          const compB = qVal.$gt instanceof Date ? qVal.$gt.getTime() : qVal.$gt;
          if (!(compA > compB)) return false;
        }
        if (qVal.$gte !== undefined) {
          const compA = iVal instanceof Date ? iVal.getTime() : iVal;
          const compB = qVal.$gte instanceof Date ? qVal.$gte.getTime() : qVal.$gte;
          if (!(compA >= compB)) return false;
        }
        if (qVal.$lt !== undefined) {
          const compA = iVal instanceof Date ? iVal.getTime() : iVal;
          const compB = qVal.$lt instanceof Date ? qVal.$lt.getTime() : qVal.$lt;
          if (!(compA < compB)) return false;
        }
        if (qVal.$lte !== undefined) {
          const compA = iVal instanceof Date ? iVal.getTime() : iVal;
          const compB = qVal.$lte instanceof Date ? qVal.$lte.getTime() : qVal.$lte;
          if (!(compA <= compB)) return false;
        }
      } else {
        if (Array.isArray(iVal)) {
          if (!iVal.some(val => String(val) === String(qVal))) return false;
        } else if (qVal instanceof Date && iVal instanceof Date) {
          if (qVal.getTime() !== iVal.getTime()) return false;
        } else if (key === '_id' || (qVal && typeof qVal === 'object' && typeof qVal.toString === 'function')) {
          if (String(iVal) !== String(qVal)) return false;
        } else {
          if (iVal !== qVal && String(iVal) !== String(qVal)) return false;
        }
      }
    }
    return true;
  }
}

const DB_LOCAL_FILE = SAFE_API_DIR ? path.join(SAFE_API_DIR, '../data/local_db.json') : '';

class InMemoryDb {
  constructor() {
    this.collections = new Map();
    this._saveTimer = null;
    this.loadFromDisk();
  }

  loadFromDisk() {
    if (IS_CLOUDFLARE_WORKER) return;
    try {
      if (fs.existsSync(DB_LOCAL_FILE)) {
        const raw = fs.readFileSync(DB_LOCAL_FILE, 'utf8');
        const data = JSON.parse(raw);
        for (const [colName, items] of Object.entries(data)) {
          if (Array.isArray(items)) {
            const col = new InMemoryCollection(colName, this);
            col.items = items;
            this.collections.set(colName, col);
          }
        }
      }
    } catch (e) {
      console.warn('Note: loadFromDisk local_db.json:', e.message);
    }
  }

  async flushToDisk() {
    if (IS_CLOUDFLARE_WORKER) return;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._isWriting) {
      this._pendingWrite = true;
      await new Promise(resolve => setTimeout(resolve, 60));
      if (this._isWriting) return;
    }
    this._isWriting = true;
    try {
      const dir = path.dirname(DB_LOCAL_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const obj = {};
      for (const [colName, col] of this.collections.entries()) {
        obj[colName] = col.items || [];
      }
      const payload = JSON.stringify(obj);
      const tmpFile = `${DB_LOCAL_FILE}.tmp`;
      try {
        await fs.promises.writeFile(tmpFile, payload, 'utf8');
        await fs.promises.rename(tmpFile, DB_LOCAL_FILE);
      } catch (renameErr) {
        await fs.promises.writeFile(DB_LOCAL_FILE, payload, 'utf8');
      }
    } catch (e) {
      console.warn('Note: flushToDisk local_db.json:', e.message);
    } finally {
      this._isWriting = false;
      if (this._pendingWrite) {
        this._pendingWrite = false;
        this.saveToDisk();
      }
    }
  }

  saveToDisk() {
    if (IS_CLOUDFLARE_WORKER) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this.flushToDisk();
    }, 500);
  }

  collection(name) {
    if (!this.collections.has(name)) {
      this.collections.set(name, new InMemoryCollection(name, this));
    }
    return this.collections.get(name);
  }
}

async function clearAllStoredLessonPlans(db) {
  try {
    if (!db) return;
    const r1 = await db.collection('lessonPlans').deleteMany({});
    const r2 = await db.collection('weeklyLessonPlans').deleteMany({});
    if (typeof db.saveToDisk === 'function') db.saveToDisk();
    console.log(`🧹 [Nettoyage Espace DB] Supprimé ${r1?.deletedCount || 0} plans de leçons et ${r2?.deletedCount || 0} plans hebdomadaires enregistrés pour libérer l'espace.`);
  } catch (err) {
    console.warn('⚠️ Erreur nettoyage plans de leçon:', err.message);
  }
}

let hasCleanedInitialPlans = false;

async function sanitizeDatabaseClassesAndSections(db) {
  if (!db) return;
  try {
    const sections = ['garcons', 'filles', 'primaire', 'maternelle'];

    // 1. Nettoyer tous les plans hebdomadaires : enlever "Garçons"/"Garçon"/"Filles" des noms de classes et dédupliquer
    const allPlans = await db.collection('plans').find({}).toArray();
    for (const p of allPlans) {
      const sec = String(p.section || String(p._id || '').split('_')[0] || 'garcons').toLowerCase().trim();
      const wNum = parseInt(p.week, 10) || parseInt(String(p._id || '').split('_')[1], 10) || 1;
      if (!Array.isArray(p.data)) continue;
      let changed = false;
      p.data.forEach(row => {
        if (!row || typeof row !== 'object') return;
        const cKey = (typeof findKey === 'function' ? findKey(row, 'Classe') : null) || 'Classe';
        const rawC = String(row[cKey] || row.Classe || row.classe || '').trim();
        const cleanC = cleanClassNameServer(rawC);
        if (cleanC && cleanC !== rawC) {
          row[cKey] = cleanC;
          changed = true;
        }
        if (row._section !== sec) {
          row._section = sec;
          changed = true;
        }
      });

      // Nettoyer aussi les clés de classNotes et classNotesPhotos
      if (p.classNotes && typeof p.classNotes === 'object') {
        for (const [k, v] of Object.entries({ ...p.classNotes })) {
          const ck = cleanClassNameServer(k);
          if (ck && ck !== k) {
            if (!p.classNotes[ck]) p.classNotes[ck] = v;
            delete p.classNotes[k];
            changed = true;
          }
        }
      }
      if (p.classNotesPhotos && typeof p.classNotesPhotos === 'object') {
        for (const [k, v] of Object.entries({ ...p.classNotesPhotos })) {
          const ck = cleanClassNameServer(k);
          if (ck && ck !== k) {
            if (!p.classNotesPhotos[ck]) p.classNotesPhotos[ck] = v;
            delete p.classNotesPhotos[k];
            changed = true;
          }
        }
      }

      if (changed) {
        const deduped = ensureAllPeriods1To8ForPlan(p.data, sec, wNum);
        await db.collection('plans').updateOne(
          { _id: p._id },
          { $set: { section: sec, week: wNum, data: deduped, classNotes: p.classNotes || {}, classNotesPhotos: p.classNotesPhotos || {} } }
        );
      }
    }

    // 2. Nettoyer et dédupliquer class_schedules par section
    for (const sec of sections) {
      const schedDocs = await db.collection('class_schedules').find({ section: sec }).toArray();
      const mergedByCleanClass = new Map();
      for (const doc of schedDocs) {
        const cleanC = cleanClassNameServer(doc.classe);
        if (!cleanC) continue;
        if (!mergedByCleanClass.has(cleanC)) {
          mergedByCleanClass.set(cleanC, new Map());
        }
        const slotMap = mergedByCleanClass.get(cleanC);
        if (Array.isArray(doc.slots)) {
          doc.slots.forEach(s => {
            if (!s || !s.jour || !s.periode || !s.matiere || s.matiere === '—' || s.matiere === '-') return;
            const k = `${String(s.jour).trim().toLowerCase()}_${String(s.periode).trim()}`;
            if (!slotMap.has(k) || (!slotMap.get(k).enseignant && s.enseignant)) {
              slotMap.set(k, s);
            }
          });
        }
      }
      await db.collection('class_schedules').deleteMany({ section: sec });
      for (const [cleanC, slotMap] of mergedByCleanClass.entries()) {
        await db.collection('class_schedules').insertOne({
          section: sec,
          classe: cleanC,
          slots: Array.from(slotMap.values()),
          updatedAt: new Date()
        });
      }

      // 3. Nettoyer class_subject_teachers
      const cstDocs = await db.collection('class_subject_teachers').find({ section: sec }).toArray();
      for (const doc of cstDocs) {
        if (doc.classe && doc.classe !== 'all') {
          const cleanC = cleanClassNameServer(doc.classe);
          if (cleanC && cleanC !== doc.classe) {
            await db.collection('class_subject_teachers').updateOne(
              { _id: doc._id },
              { $set: { classe: cleanC } }
            );
          }
        }
      }

      // 4. Réinitialiser hiddenClasses à [] pour qu'aucune classe ne soit cachée
      const secPlans = await db.collection('plans').find({ section: sec }).toArray();
      const classesInSecPlans = new Set();
      secPlans.forEach(p => {
        if (Array.isArray(p.data)) {
          p.data.forEach(r => {
            if (!r) return;
            const c = cleanClassNameServer(r[findKey(r, 'Classe')] || r.Classe || r.classe || '');
            if (c) classesInSecPlans.add(c);
          });
        }
      });
      const visibleList = classesInSecPlans.size > 0
        ? Array.from(classesInSecPlans).sort()
        : (sec === 'maternelle' ? ['PS', 'MS', 'GS'] : (sec === 'primaire' ? ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'] : ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2']));

      await db.collection('settings').updateOne(
        { _id: `classes_visibility_${sec}` },
        {
          $set: {
            section: sec,
            visibleClasses: visibleList,
            hiddenClasses: [],
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      // Si class_schedules de la section est vide ou incomplet mais qu'un plan existe pour cette section, synchroniser class_schedules depuis le plan le plus riche de la section
      if (secPlans.length > 0) {
        let bestPlan = secPlans[0];
        let bestCount = 0;
        for (const sp of secPlans) {
          const validCount = (sp.data || []).filter(r => {
            const m = String(r[findKey(r, 'Matière')] || r.Matière || '').trim();
            return m && m !== '—' && m !== '-';
          }).length;
          if (validCount > bestCount) {
            bestCount = validCount;
            bestPlan = sp;
          }
        }
        if (bestPlan && Array.isArray(bestPlan.data) && bestCount > 0) {
          await syncScheduleAndTeachersFromPlanRows(db, bestPlan.data, sec);
        }
      }
    }

    // 5. Nettoyer les noms de classes dans students, homework, evaluations
    for (const collName of ['students', 'homework', 'evaluations']) {
      const docs = await db.collection(collName).find({}).toArray();
      for (const d of docs) {
        const rawC = d.classe || d.class || '';
        const cleanC = cleanClassNameServer(rawC);
        if (cleanC && cleanC !== rawC) {
          const upd = {};
          if (d.classe !== undefined) upd.classe = cleanC;
          if (d.class !== undefined) upd.class = cleanC;
          await db.collection(collName).updateOne({ _id: d._id }, { $set: upd });
        }
      }
    }

    if (typeof db.saveToDisk === 'function') db.saveToDisk();
    console.log('✅ [DB Sanitize] Noms de classes normalisés (sans Garçons/Filles) et sections vérifiées.');
  } catch (err) {
    console.warn('⚠️ Note sanitizeDatabaseClassesAndSections:', err.message);
  }
}

let dbInitPromise = null;
let hasEnsuredDbIndexes = false;
let lastMongoErrorCode = null;
let lastMongoConnected = false;

async function ensureDatabaseIndexes(db) {
  if (!db || hasEnsuredDbIndexes || db instanceof InMemoryDb || IS_CLOUDFLARE_WORKER) return;
  hasEnsuredDbIndexes = true;
  const indexSpecs = [
    ['plans', { section: 1, week: 1 }],
    ['students', { section: 1, class: 1 }],
    ['deleted_students', { section: 1 }],
    ['evaluations', { section: 1, classe: 1, date: 1 }],
    ['evaluations', { studentName: 1, date: 1 }],
    ['teacher_messages', { teacherName: 1, createdAt: -1 }],
    ['teacher_messages', { parentPhone: 1, createdAt: -1 }],
    ['teacher_messages', { read: 1, teacherName: 1 }],
    ['teacher_replies', { messageId: 1, createdAt: 1 }],
    ['teacher_replies', { parentPhone: 1, readByParent: 1 }],
    ['parent_chat_replies', { messageId: 1, createdAt: 1 }],
    ['studentGrades', { section: 1, classe: 1, subject: 1, semester: 1 }],
    ['class_schedules', { section: 1, classe: 1 }],
    ['class_subject_teachers', { section: 1, classe: 1, matiere: 1 }],
    ['special_days', { section: 1, week: 1 }],
    ['published_plans', { section: 1, week: 1 }],
    ['lessonPlans', { section: 1, week: 1 }],
    ['weeklyLessonPlans', { section: 1, week: 1 }],
    ['annual_distributions', { section: 1, classe: 1, matiere: 1 }],
    ['teachers_photos', { teacherName: 1 }]
  ];
  // Exécution non-bloquante en arrière-plan pour accélérer MongoDB sans retarder le démarrage
  Promise.all(
    indexSpecs.map(([col, spec]) =>
      db.collection(col).createIndex(spec).catch(() => {})
    )
  ).catch(() => {});
}

async function connectToDatabase() {
  const mongoUrl = getRuntimeMongoUrl();
  const hasValidUrl = isValidMongoUrl(mongoUrl);

  // Sur Cloudflare Workers, chaque requête HTTP utilise son propre MongoClient (fermé en finish/close via waitUntil)
  // afin d'éviter l'erreur "Cannot perform I/O on behalf of a different request".
  if (IS_CLOUDFLARE_WORKER) {
    if (!hasValidUrl) {
      lastMongoErrorCode = 'missing_env';
      lastMongoConnected = false;
      if (!cachedDb) cachedDb = new InMemoryDb();
      return cachedDb;
    }

    const reqCtx = cfMongoAls ? cfMongoAls.getStore() : null;
    if (reqCtx && reqCtx.db) return reqCtx.db;
    if (reqCtx && reqCtx.connectPromise) return reqCtx.connectPromise;

    const connectAttempt = (async () => {
      const transientErrors = new Set(['timeout', 'network_error', 'connect_error']);
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = new MongoClient(mongoUrl, {
          connectTimeoutMS: 8000,
          serverSelectionTimeoutMS: 8000,
          socketTimeoutMS: 15000,
          maxPoolSize: 1,
          maxConnecting: 1,
          minPoolSize: 0,
          serverMonitoringMode: 'poll',
          heartbeatFrequencyMS: 60000
        });
        try {
          await client.connect();
          const db = client.db();
          lastMongoErrorCode = null;
          lastMongoConnected = true;
          if (reqCtx) {
            if (reqCtx.closed) {
              client.close().catch(() => {});
            } else {
              reqCtx.client = client;
              reqCtx.db = db;
            }
          }
          return db;
        } catch (err) {
          client.close().catch(() => {});
          lastErr = err;
          lastMongoErrorCode = classifyMongoError(err);
          lastMongoConnected = false;
          if (attempt === 0 && transientErrors.has(lastMongoErrorCode) && !(reqCtx && reqCtx.closed)) {
            await new Promise(resolve => setTimeout(resolve, 250));
            continue;
          }
          break;
        }
      }
      console.error('❌ Connexion MongoDB impossible sur Cloudflare Workers:', lastMongoErrorCode, lastErr && lastErr.message ? lastErr.message : lastErr);
      throw new Error(`Connexion MongoDB impossible (${lastMongoErrorCode}). Vérifiez MONGO_URL dans Variables and Secrets et l'accès réseau MongoDB Atlas (0.0.0.0/0).`);
    })();

    if (reqCtx) {
      reqCtx.connectPromise = connectAttempt;
      try {
        return await connectAttempt;
      } finally {
        reqCtx.connectPromise = null;
      }
    }
    return await connectAttempt;
  }

  // Mode Node.js classique (AI Studio / Railway / Vercel) : pool persistant réutilisé
  if (cachedDb && !(cachedDb instanceof InMemoryDb) && hasCleanedInitialPlans) return cachedDb;
  if (cachedDb && !hasValidUrl && hasCleanedInitialPlans) return cachedDb;
  if (dbInitPromise) return dbInitPromise;

  dbInitPromise = (async () => {
    if (!hasValidUrl) {
      lastMongoErrorCode = 'missing_env';
      lastMongoConnected = false;
      const db = cachedDb || new InMemoryDb();
      if (!hasCleanedInitialPlans) {
        hasCleanedInitialPlans = true;
        await clearAllStoredLessonPlans(db);
        await sanitizeDatabaseClassesAndSections(db);
      }
      cachedDb = db;
      return cachedDb;
    }
    try {
      const client = new MongoClient(mongoUrl, {
        connectTimeoutMS: 5000,
        serverSelectionTimeoutMS: 5000,
        maxPoolSize: 20,
        minPoolSize: 2,
        maxIdleTimeMS: 60000,
        compressors: ['zlib']
      });
      await client.connect();
      const db = client.db();
      lastMongoErrorCode = null;
      lastMongoConnected = true;
      ensureDatabaseIndexes(db);
      if (!hasCleanedInitialPlans) {
        hasCleanedInitialPlans = true;
        await clearAllStoredLessonPlans(db);
        await sanitizeDatabaseClassesAndSections(db);
      }
      cachedDb = db;
      return db;
    } catch (err) {
      lastMongoErrorCode = classifyMongoError(err);
      lastMongoConnected = false;
      console.warn('⚠️ Connexion MongoDB impossible, bascule temporaire mémoire:', err && err.message ? err.message : err);
      const db = cachedDb || new InMemoryDb();
      if (!hasCleanedInitialPlans) {
        hasCleanedInitialPlans = true;
        await clearAllStoredLessonPlans(db);
        await sanitizeDatabaseClassesAndSections(db);
      }
      cachedDb = db;
      return cachedDb;
    }
  })();

  try {
    return await dbInitPromise;
  } finally {
    dbInitPromise = null;
  }
}

function formatDateFrenchNode(date) {
  if (!date || isNaN(date.getTime())) return "Date invalide";
  const days = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"];
  const months = ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"];
  const dayName = days[date.getUTCDay()];
  const dayNum = String(date.getUTCDate()).padStart(2, '0');
  const monthName = months[date.getUTCMonth()];
  const yearNum = date.getUTCFullYear();
  return `${dayName} ${dayNum} ${monthName} ${yearNum}`;
}
const fieldKeyAliasesServer = {
  'classe': ['classe', 'class', 'الفصل', 'الصف', 'صف', 'فصل', 'classes'],
  'jour': ['jour', 'day', 'اليوم', 'يوم', 'jours'],
  'periode': ['periode', 'période', 'period', 'الحصة', 'حصة', 'seance', 'séance'],
  'matiere': ['matiere', 'matière', 'subject', 'المادة', 'مادة'],
  'enseignant': ['enseignant', 'professeur', 'teacher', 'المعلم', 'الأستاذ', 'الاستاذ', 'prof', 'professeur(e)'],
  'lecon': ['lecon', 'leçon', 'lesson', 'الدرس', 'درس', 'titre', 'titre de la leçon'],
  'travaux de classe': ['travaux de classe', 'travaux', 'classwork', 'العمل الصفي', 'أعمال الفصل', 'اعمال الفصل', 'activites', 'activités'],
  'devoirs': ['devoirs', 'devoir', 'homework', 'الواجبات', 'الواجب', 'واجب', 'واجبات', 'devoir a la maison'],
  'support': ['support', 'supports', 'ressources', 'الدعم', 'المرفقات', 'lien', 'liens']
};

const _dayNameCacheServer = new Map();
function extractDayNameFromString(dayString) {
  if (typeof dayString !== 'string') return null;
  if (_dayNameCacheServer.has(dayString)) return _dayNameCacheServer.get(dayString);
  const result = extractDayNameUncachedServer(dayString);
  if (_dayNameCacheServer.size >= 512) _dayNameCacheServer.clear();
  _dayNameCacheServer.set(dayString, result);
  return result;
}
function extractDayNameUncachedServer(dayString) {
  if (!dayString || typeof dayString !== 'string') return null;
  const trimmed = dayString.trim();
  const dayMap = {
    'dimanche': 'Dimanche', 'sun': 'Dimanche', 'sunday': 'Dimanche', 'الأحد': 'Dimanche', 'الاحد': 'Dimanche',
    'lundi': 'Lundi', 'mon': 'Lundi', 'monday': 'Lundi', 'الإثنين': 'Lundi', 'الاثنين': 'Lundi',
    'mardi': 'Mardi', 'tue': 'Mardi', 'tuesday': 'Mardi', 'الثلاثاء': 'Mardi',
    'mercredi': 'Mercredi', 'wed': 'Mercredi', 'wednesday': 'Mercredi', 'الأربعاء': 'Mercredi', 'الاربعاء': 'Mercredi',
    'jeudi': 'Jeudi', 'thu': 'Jeudi', 'thursday': 'Jeudi', 'الخميس': 'Jeudi'
  };
  const lower = trimmed.toLowerCase();
  if (dayMap[lower]) return dayMap[lower];
  for (const [k, v] of Object.entries(dayMap)) {
    if (lower.includes(k.toLowerCase())) return v;
  }
  return null;
}

function getDateForDayNameNode(weekStartDate, dayName) {
  if (!weekStartDate || isNaN(weekStartDate.getTime())) return null;
  const dayOrder = { "Dimanche": 0, "Lundi": 1, "Mardi": 2, "Mercredi": 3, "Jeudi": 4 };
  const offset = dayOrder[dayName];
  if (offset === undefined) return null;
  const specificDate = new Date(Date.UTC(
    weekStartDate.getUTCFullYear(),
    weekStartDate.getUTCMonth(),
    weekStartDate.getUTCDate()
  ));
  specificDate.setUTCDate(specificDate.getUTCDate() + offset);
  return specificDate;
}

const _normStringCacheServer = new Map();
function normalizeKeyFastServer(str) {
  let cached = _normStringCacheServer.get(str);
  if (cached !== undefined) return cached;
  cached = str.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (_normStringCacheServer.size > 1000) _normStringCacheServer.clear();
  _normStringCacheServer.set(str, cached);
  return cached;
}

const findKey = (obj, target) => {
  if (!obj || typeof obj !== 'object' || !target) return undefined;
  // Fast path O(1) : correspondance exacte directe (95% des cas)
  if (Object.prototype.hasOwnProperty.call(obj, target)) return target;

  const keys = Object.keys(obj);
  const targetLower = target.trim().toLowerCase();
  const targetNorm = normalizeKeyFastServer(target);

  // 1. Direct match insensible à la casse
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].trim().toLowerCase() === targetLower) return keys[i];
  }

  // 2. Normalized match (avec cache)
  for (let i = 0; i < keys.length; i++) {
    if (normalizeKeyFastServer(keys[i]) === targetNorm) return keys[i];
  }

  // 3. Aliases
  const aliases = fieldKeyAliasesServer[targetNorm];
  if (aliases) {
    for (let i = 0; i < keys.length; i++) {
      if (aliases.includes(normalizeKeyFastServer(keys[i]))) return keys[i];
    }
  }
  return undefined;
};

// ======================= Fonction utilitaire pour les noms de fichiers ==
const sanitizeForFilename = (str) => {
  if (str === null || str === undefined) return 'Sans_nom';
  if (typeof str !== 'string') str = String(str);
  return str
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || 'Sans_nom';
};

// ======================= Normalisation & Comparaison des Classes =========
const canonicalClassEquivalentsServer = [
  { code: 'pei1', names: ['pei1', 'pei 1', 'السادس', 'سادس', '6eme', '6', 'classe6', 'classe 6'] },
  { code: 'pei2', names: ['pei2', 'pei 2', 'الاول متوسط', 'اول متوسط', '1am', '7eme', '7', 'classe7'] },
  { code: 'pei3', names: ['pei3', 'pei 3', 'الثاني متوسط', 'ثاني متوسط', '2am', '8eme', '8', 'classe8'] },
  { code: 'pei4', names: ['pei4', 'pei 4', 'الثالث متوسط', 'ثالث متوسط', '3am', '9eme', '9', 'classe9'] },
  { code: 'pei5', names: ['pei5', 'pei 5', 'الاول ثانوي', 'اول ثانوي', '1as', '10eme', '10', 'seconde'] },
  { code: 'dp1', names: ['dp1', 'dp 1', 'الثاني ثانوي', 'ثاني ثانوي', '2as', '11eme', '11', 'premiere'] },
  { code: 'dp2', names: ['dp2', 'dp 2', 'الثالث ثانوي', 'ثالث ثانوي', '3as', '12eme', '12', 'terminale'] },
  { code: 'ps', names: ['ps', 'الروضه الصغري', 'الروضة الصغرى', 'petite section', 'maternelle 1', 'ps1'] },
  { code: 'ms', names: ['ms', 'الروضه المتوسطه', 'الروضة المتوسطة', 'moyenne section', 'maternelle 2', 'ms1'] },
  { code: 'gs', names: ['gs', 'الروضه الكبري', 'الروضة الكبرى', 'grande section', 'maternelle 3', 'gs1'] },
  { code: 'pp1', names: ['pp1', 'pp 1', 'الابتدائي الاول', 'الابتدائي 1', 'cp', 'primaire 1'] },
  { code: 'pp2', names: ['pp2', 'pp 2', 'الابتدائي الثاني', 'الابتدائي 2', 'ce1', 'primaire 2'] },
  { code: 'pp3', names: ['pp3', 'pp 3', 'الابتدائي الثالث', 'الابتدائي 3', 'ce2', 'primaire 3'] },
  { code: 'pp4', names: ['pp4', 'pp 4', 'الابتدائي الرابع', 'الابتدائي 4', 'cm1', 'primaire 4'] },
  { code: 'pp5', names: ['pp5', 'pp 5', 'الابتدائي الخامس', 'الابتدائي 5', 'cm2', 'primaire 5'] }
];

function normalizeClassStringServer(str) {
  if (!str) return '';
  return String(str)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\s\-_()[\]{}:/.,]/g, '');
}

function isClassMatchServer(classA, classB) {
  if (!classA || !classB) return false;
  const a = String(classA).trim();
  const b = String(classB).trim();
  if (a.toLowerCase() === b.toLowerCase()) return true;

  const normA = normalizeClassStringServer(a);
  const normB = normalizeClassStringServer(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  if (normA.includes(normB) || normB.includes(normA)) return true;

  for (const group of canonicalClassEquivalentsServer) {
    const matchA = (normA === group.code) || group.names.some(n => {
      const nNorm = normalizeClassStringServer(n);
      return normA === nNorm || normA.includes(nNorm) || nNorm.includes(normA);
    });
    const matchB = (normB === group.code) || group.names.some(n => {
      const nNorm = normalizeClassStringServer(n);
      return normB === nNorm || normB.includes(nNorm) || nNorm.includes(normB);
    });
    if (matchA && matchB) return true;
  }
  return false;
}

function isEquivalentSubjectServer(sub1, sub2) {
  if (!sub1 || !sub2) return false;
  const a = String(sub1).trim();
  const b = String(sub2).trim();
  if (a.toLowerCase() === b.toLowerCase()) return true;

  const normalizeSubjectStrServer = (s) => {
    if (!s) return '';
    return String(s)
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[\s\-_()[\]{}:/.,+&]/g, '');
  };

  const normA = normalizeSubjectStrServer(a);
  const normB = normalizeSubjectStrServer(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const isPhys = (str) => ['physique', 'chimie', 'physics', 'chemistry', 'فيزياء', 'فيزيائ', 'كيمياء', 'كيميائ', 'spc'].some(k => str.includes(normalizeSubjectStrServer(k)));
  const isBio = (str) => ['svt', 'biologie', 'biology', 'احياء', 'حياه', 'طبيعيه', 'طبيعه', 'ايقاظ', 'life'].some(k => str.includes(normalizeSubjectStrServer(k))) || (str === 'sciences' || str === 'science' || str === 'علوم');

  const aIsPhys = isPhys(normA);
  const bIsPhys = isPhys(normB);
  if (aIsPhys !== bIsPhys) return false;
  if (aIsPhys && bIsPhys) return true;

  const aIsBio = isBio(normA);
  const bIsBio = isBio(normB);
  if (aIsBio !== bIsBio) return false;
  if (aIsBio && bIsBio) return true;

  return (normA.length > 3 && normB.includes(normA)) || (normB.length > 3 && normA.includes(normB));
}

// ======================= Sélection dynamique du modèle ==================

/**
 * Liste les modèles disponibles via l'API v1 et retourne le premier modèle
 * correspondant à la liste de préférence ET supportant generateContent.
 *
 * On gère les changements de noms (EoL des 1.5, arrivée des 2.5, etc.).
 */
async function resolveGeminiModel(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1/models?key=${apiKey}`;
  const resp = await fetch(url);
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Impossible de lister les modèles (HTTP ${resp.status}) ${body}`);
  }
  const json = await resp.json();
  const models = Array.isArray(json.models) ? json.models : [];

  // Préférence (ordre décroissant) – ajuste si besoin selon tes coûts/perf
  const preferredNames = [
    "gemini-3.8-flash",
    "gemini-flash-latest",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gemini-2.5-flash-lite"
  ];

  const nameSet = new Map(models.map(m => [m.name, m]));
  // Cherche d'abord dans les préférés
  for (const short of preferredNames) {
    const full = `models/${short}`;
    const m = nameSet.get(full);
    if (m && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent")) {
      return short;
    }
  }
  // Sinon, prends le premier qui supporte generateContent
  const any = models.find(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"));
  if (any) return any.name.replace(/^models\//, "");

  throw new Error("Aucun modèle compatible v1 trouvé pour votre clé (generateContent). Vérifiez l'accès de la clé et l'API activée.");
}

// ------------------------- Web Push Subscriptions -------------------------

app.post('/api/subscribe', async (req, res) => {
  try {
    const subscription = req.body.subscription;
    const username = req.body.username;
    if (!subscription || !username) {
      return res.status(400).json({ message: 'Subscription et username requis.' });
    }

    const db = await connectToDatabase();
    // Utiliser l'endpoint comme _id pour garantir l'unicité de l'abonnement
    await db.collection('subscriptions').updateOne(
      { _id: subscription.endpoint },
      { $set: { subscription: subscription, username: username, createdAt: new Date() } },
      { upsert: true }
    );

    res.status(201).json({ message: 'Abonnement enregistré.' });
  } catch (error) {
    console.error('Erreur MongoDB /subscribe:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

app.post('/api/unsubscribe', async (req, res) => {
  try {
    const endpoint = req.body.endpoint;
    if (!endpoint) {
      return res.status(400).json({ message: 'Endpoint requis.' });
    }

    const db = await connectToDatabase();
    await db.collection('subscriptions').deleteOne({ _id: endpoint });

    res.status(200).json({ message: 'Abonnement supprimé.' });
  } catch (error) {
    console.error('Erreur MongoDB /unsubscribe:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ------------------------- Rappels Automatiques (Cron) -------------------------

// Fonction utilitaire pour déterminer la semaine actuelle :
// L'affichage de plan hebdo de la semaine courante commence toujours du jeudi à 15:00 (pour le dimanche prochain à jeudi prochain)
function getCurrentWeekNumber(refDate = new Date(), section = 'garcons') {
  const d = new Date(refDate);
  const day = d.getDay(); // 0: Dimanche, 1: Lundi, 2: Mardi, 3: Mercredi, 4: Jeudi, 5: Vendredi, 6: Samedi
  const hour = d.getHours();

  let daysToSunday = 0;
  if ((day === 4 && hour >= 15) || day === 5 || day === 6) {
    // À partir du jeudi 15:00, vendredi et samedi : bascule vers le dimanche prochain
    daysToSunday = (7 - day) % 7;
    if (daysToSunday === 0) daysToSunday = 7;
  } else {
    // Du dimanche au jeudi avant 15:00 : semaine active en cours (dimanche passé à jeudi)
    daysToSunday = -day;
  }

  const targetSunday = new Date(d);
  targetSunday.setDate(d.getDate() + daysToSunday);
  const y = targetSunday.getFullYear();
  const m = String(targetSunday.getMonth() + 1).padStart(2, '0');
  const dayNum = String(targetSunday.getDate()).padStart(2, '0');
  const targetSundayStr = `${y}-${m}-${dayNum}`;

  const sec = String(section || 'garcons').toLowerCase().trim();
  const config = (sectionSpecificWeekDateRangesNode && sectionSpecificWeekDateRangesNode[sec]) 
    ? sectionSpecificWeekDateRangesNode[sec] 
    : specificWeekDateRangesNode;
  const sortedWeeks = Object.keys(config)
    .map(k => parseInt(k, 10))
    .filter(n => !isNaN(n))
    .sort((a, b) => a - b);

  if (sortedWeeks.length === 0) return 1;

  // 1. Recherche par date de début exacte (dimanche)
  for (const w of sortedWeeks) {
    if (config[w]?.start === targetSundayStr) {
      return w;
    }
  }

  // 2. Recherche par inclusion dans l'intervalle de la semaine
  for (const w of sortedWeeks) {
    const start = config[w]?.start;
    const end = config[w]?.end;
    if (start && end && targetSundayStr >= start && targetSundayStr <= end) {
      return w;
    }
  }

  // 3. Recherche de la semaine la plus proche
  for (let i = 0; i < sortedWeeks.length; i++) {
    const currentWeekNum = sortedWeeks[i];
    const nextWeekNum = sortedWeeks[i + 1];
    const currentStart = config[currentWeekNum]?.start;
    const nextStart = nextWeekNum ? config[nextWeekNum]?.start : null;

    if (currentStart) {
      if (nextStart) {
        if (targetSundayStr >= currentStart && targetSundayStr < nextStart) {
          return currentWeekNum;
        }
      } else {
        if (targetSundayStr >= currentStart) {
          return currentWeekNum;
        }
      }
    }
  }

  return sortedWeeks[0] || 1;
}

// Fonction utilitaire pour déterminer la semaine prochaine pour les enseignants (bascule chaque dimanche)
function getTeacherDefaultWeekNumber() {
  const currentW = getCurrentWeekNumber();
  const maxWeek = 38;
  if (typeof currentW === 'number' && !isNaN(currentW)) {
    return Math.min(currentW + 1, maxWeek);
  }
  return 1;
}

app.get('/api/send-reminders', async (req, res) => {
  try {
    const weekNumber = getCurrentWeekNumber();
    if (!weekNumber) {
      console.log('⚠️ Semaine actuelle non définie dans la configuration.');
      return res.status(200).json({ message: 'Semaine actuelle non définie.' });
    }

    const db = await connectToDatabase();
    const planDocument = await db.collection('plans').findOne({ week: weekNumber });

    if (!planDocument || !planDocument.data || planDocument.data.length === 0) {
      console.log(`⚠️ Aucun plan trouvé pour la semaine ${weekNumber}.`);
      return res.status(200).json({ message: `Aucun plan trouvé pour la semaine ${weekNumber}.` });
    }

    // 1. Identifier les enseignants avec au moins une leçon vide
    const teachersToRemind = new Set();
    const leconKey = findKey(planDocument.data[0] || {}, 'Leçon');

    if (leconKey) {
      planDocument.data.forEach(row => {
        const enseignantKey = findKey(row, 'Enseignant');
        const enseignant = enseignantKey ? row[enseignantKey] : null;
        const lecon = row[leconKey];

        // Si l'enseignant est valide et la leçon est vide ou non définie
        if (enseignant && (!lecon || lecon.trim() === '')) {
          teachersToRemind.add(enseignant);
        }
      });
    }

    if (teachersToRemind.size === 0) {
      console.log(`✅ Tous les plans de la semaine ${weekNumber} semblent complets.`);
      return res.status(200).json({ message: 'Tous les plans sont complets. Aucun rappel envoyé.' });
    }

    console.log(`🔔 Enseignants à rappeler pour S${weekNumber}:`, Array.from(teachersToRemind));

    // 2. Récupérer les abonnements pour ces enseignants
    const subscriptions = await db.collection('subscriptions').find({
      username: { $in: Array.from(teachersToRemind) }
    }).toArray();

    if (subscriptions.length === 0) {
      console.log('⚠️ Aucun abonnement push trouvé pour les enseignants à rappeler.');
      return res.status(200).json({ message: 'Aucun abonnement push trouvé.' });
    }

    // 3. Envoyer les notifications
    const notificationPayload = JSON.stringify({
      title: 'Rappel Plan Hebdomadaire',
      body: `Veuillez compléter votre plan de leçon pour la semaine ${weekNumber}.`,
      icon: '/icons/icon-192x192.png', // Assurez-vous que cette icône existe
      data: {
        url: '/', // URL à ouvrir lors du clic sur la notification
        week: weekNumber
      }
    });

    const sendPromises = subscriptions.map(sub => {
      return webpush.sendNotification(sub.subscription, notificationPayload)
        .then(() => console.log(`Notification envoyée à ${sub.username}`))
        .catch(async (error) => {
          console.error(`Échec envoi notification à ${sub.username}:`, error);
          // Supprimer l'abonnement si l'erreur est 410 Gone (abonnement expiré)
          if (error.statusCode === 410) {
            await db.collection('subscriptions').deleteOne({ _id: sub.subscription.endpoint });
            console.log(`Abonnement expiré pour ${sub.username} supprimé.`);
          }
        });
    });

    await Promise.allSettled(sendPromises);

    res.status(200).json({ 
      message: `${sendPromises.length} rappels tentés.`,
      teachersReminded: Array.from(teachersToRemind)
    });

  } catch (error) {
    console.error('❌ Erreur serveur /send-reminders:', error);
    res.status(500).json({ message: 'Erreur interne /send-reminders.' });
  }
});

// ------------------------- Auth & CRUD simples -------------------------

// Health check endpoint
app.get('/api/health', async (req, res) => {
  const mongoUrl = getRuntimeMongoUrl();
  const mongoConfigured = isValidMongoUrl(mongoUrl);
  let mongoConnected = mongoConfigured ? lastMongoConnected : false;
  let mongoError = mongoConfigured ? lastMongoErrorCode : 'missing_env';

  if (req.query.checkDb === '1' && mongoConfigured) {
    try {
      const db = await connectToDatabase();
      mongoConnected = !(db instanceof InMemoryDb);
      if (mongoConnected) mongoError = null;
    } catch (e) {
      mongoConnected = false;
      mongoError = lastMongoErrorCode || 'connect_error';
    }
  }

  res.status(200).json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    runtime: IS_CLOUDFLARE_WORKER ? 'cloudflare-workers' : 'node',
    mongoConfigured,
    mongoConnected,
    dbMode: mongoConnected ? 'mongodb' : 'memory',
    mongoError,
    geminiConfigured: !!(getRuntimeEnvVar('GEMINI_API_KEY') || getRuntimeEnvVar('API_KEY') || getRuntimeEnvVar('GEMINI_API_KEY_1')),
    groqConfigured: !!(getRuntimeEnvVar('GROQ_API_KEY') || getRuntimeEnvVar('GROQ_API_KEY_1'))
  });
});

app.post('/api/login', async (req, res) => {
  try {
    console.log('[LOGIN] Requête reçue de:', req.headers['x-forwarded-for'] || req.connection.remoteAddress);
    const { username, password, section = 'garcons' } = req.body;
    console.log('[LOGIN] Tentative pour utilisateur:', username, 'dans la section:', section);
    
    if (!username || !password) {
      console.log('[LOGIN] Username ou password manquant');
      return res.status(400).json({ success: false, message: 'Nom d\'utilisateur et mot de passe requis' });
    }

    const trimmedUsername = username.trim();
    const db = await connectToDatabase();

    // Compte Administrateur Principal (Med01 avec mot de passe Med120786)
    if (trimmedUsername === 'Med01' && password === 'Med120786') {
      console.log('[LOGIN] Authentification Administrateur Med01 réussie');
      return res.status(200).json({ success: true, username: 'Med01', role: 'admin', section, language: 'fr' });
    }

    // Compte Administrateur / Superviseur Racha (Racha avec mot de passe Racha@90)
    if ((trimmedUsername.toLowerCase() === 'racha') && password === 'Racha@90') {
      console.log('[LOGIN] Authentification Administratrice Racha réussie');
      return res.status(200).json({ success: true, username: 'Racha', role: 'supervisor', section, language: 'fr' });
    }

    const userId = `${section}_${trimmedUsername}`;

    // 1. Vérifier si l'utilisateur a été supprimé par l'administrateur
    const isDeleted = await db.collection('deleted_users').findOne({ _id: userId });
    if (isDeleted) {
      return res.status(401).json({ success: false, message: 'Ce compte a été supprimé par l\'administrateur.' });
    }

    // 2. Contrôle de section strict (indépendance totale entre Garçons, Filles, Primaire, Maternelle ; seule Amal Anglais est autorisée en Filles et Primaire)
    if (!isTeacherAllowedInSection(trimmedUsername, section)) {
      if (isAmalSoleTeacher(trimmedUsername)) {
        return res.status(403).json({ success: false, message: `Accès refusé : L'enseignante '${trimmedUsername}' n'appartient qu'aux sections Filles et Primaire.` });
      }
      return res.status(403).json({ success: false, message: `Accès refusé : L'enseignant(e) '${trimmedUsername}' n'appartient pas à cette section.` });
    }

    // 3. Recherche de l'utilisateur dans la base de données (uniquement dans sa section, ou Filles/Primaire pour Amal)
    const isAmalDual = isAmalSoleTeacher(trimmedUsername);
    const userDoc = await db.collection('users').findOne(
      isAmalDual
        ? {
            section: { $in: ['filles', 'primaire'] },
            $or: [
              { username: trimmedUsername },
              { tableTeacherName: trimmedUsername },
              { username: { $regex: new RegExp(`^${trimmedUsername}$`, 'i') } },
              { tableTeacherName: { $regex: new RegExp(`^${trimmedUsername}$`, 'i') } }
            ]
          }
        : {
            section: section,
            $or: [
              { username: trimmedUsername },
              { tableTeacherName: trimmedUsername }
            ]
          }
    );

    if (userDoc && userDoc.password) {
      if (userDoc.password === password) {
        console.log('[LOGIN] Authentification réussie pour (DB):', trimmedUsername);
        let userLang = userDoc.language;
        if (isEnglishTeacher(userDoc.username) || isEnglishTeacher(userDoc.tableTeacherName)) {
          userLang = 'en';
        } else if (isArabicTeacher(userDoc.username) || isArabicTeacher(userDoc.tableTeacherName)) {
          userLang = 'ar';
        } else if (!userLang) {
          userLang = 'fr';
        }
        return res.status(200).json({ 
          success: true, 
          username: userDoc.username, 
          tableTeacherName: userDoc.tableTeacherName || userDoc.username,
          role: userDoc.role || 'teacher', 
          section, 
          language: userLang 
        });
      } else {
        console.log('[LOGIN] Mot de passe incorrect pour:', trimmedUsername);
        return res.status(401).json({ success: false, message: 'Mot de passe incorrect.' });
      }
    } else if (validUsers[trimmedUsername] && (password === trimmedUsername || password.toLowerCase() === trimmedUsername.toLowerCase())) {
      console.log('[LOGIN] Authentification par défaut réussie pour enseignant:', trimmedUsername);
      let userLang = isEnglishTeacher(trimmedUsername) ? 'en' : (isArabicTeacher(trimmedUsername) ? 'ar' : 'fr');
      return res.status(200).json({ 
        success: true, 
        username: trimmedUsername, 
        tableTeacherName: trimmedUsername,
        role: 'teacher', 
        section, 
        language: userLang 
      });
    }

    console.log('[LOGIN] Compte non configuré pour:', trimmedUsername);
    res.status(401).json({ success: false, message: 'Compte ou mot de passe non configuré par l\'administrateur.' });
  } catch (error) {
    console.error('[LOGIN] CRASH in /api/login:', error);
    res.status(500).json({ success: false, message: 'Erreur interne du serveur.' });
  }
});

// --- API GESTION DES ENSEIGNANTS / COMPTES (ADMIN) ---

app.get('/api/admin/users', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();
    
    const deletedUserDocs = await db.collection('deleted_users').find({ section }).toArray();
    const deletedUserIds = new Set(deletedUserDocs.map(d => d._id));

    let users = await db.collection('users').find({ section: section }).toArray();

    // Assurer que la liste par défaut des enseignants de CETTE section uniquement est visible dans le panel
    const defaultList = section === 'filles' ? femaleTeachers : (section === 'maternelle' ? maternelleTeachers : (section === 'primaire' ? primaireTeachers : maleTeachers));
    const existingUserMap = new Map();
    users.forEach(u => {
      if (isTeacherAllowedInSection(u.username, section)) {
        existingUserMap.set(u.username, u);
      }
    });

    let completeList = [];
    for (const teacherName of defaultList) {
      if (/[\u0600-\u06FF]/.test(teacherName)) continue;
      if (!isTeacherAllowedInSection(teacherName, section)) continue;
      const uId = `${section}_${teacherName}`;
      if (deletedUserIds.has(uId)) continue;
      
      if (existingUserMap.has(teacherName)) {
        completeList.push(existingUserMap.get(teacherName));
      } else {
        let defLang = 'fr';
        if (isArabicTeacher(teacherName)) defLang = 'ar';
        if (isEnglishTeacher(teacherName)) defLang = 'en';
        
        completeList.push({
          _id: uId,
          username: teacherName,
          tableTeacherName: '',
          password: '',
          section: section,
          role: 'teacher',
          language: defLang,
          isConfigured: false
        });
      }
    }

    // Ajouter les utilisateurs personnalisés ajoutés par l'admin qui appartiennent strictement à cette section
    for (const u of users) {
      if (!deletedUserIds.has(u._id) && !defaultList.includes(u.username)) {
        if (!isTeacherAllowedInSection(u.username, section)) continue;
        if (u.tableTeacherName && !isTeacherAllowedInSection(u.tableTeacherName, section)) continue;
        completeList.push(u);
      }
    }

    // Filtre de sécurité strict par section
    completeList = completeList.filter(u => isTeacherAllowedInSection(u.username, section) && (!u.tableTeacherName || isTeacherAllowedInSection(u.tableTeacherName, section)));

    res.status(200).json(completeList);
  } catch (error) {
    console.error('Erreur GET /api/admin/users:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

app.post('/api/admin/users', async (req, res) => {
  try {
    const { username, password, section = 'garcons', role = 'teacher', language = 'fr', tableTeacherName = '', photoUrl = '' } = req.body;
    if (!username || !password) {
      return res.status(400).json({ message: 'Nom d\'utilisateur et mot de passe requis.' });
    }
    const trimmedUser = username.trim();
    const trimmedTableTeacherName = (tableTeacherName || '').trim() || trimmedUser;
    const cleanPhoto = formatDriveImageUrl(photoUrl || '');
    const db = await connectToDatabase();

    const userId = `${section}_${trimmedUser}`;
    
    // Si l'utilisateur avait été précédemment supprimé, annuler sa suppression
    await db.collection('deleted_users').deleteOne({ _id: userId });

    const updateFields = { 
      username: trimmedUser, 
      tableTeacherName: trimmedTableTeacherName,
      password: password, 
      section: section, 
      role: role, 
      language: language || 'fr',
      updatedAt: new Date() 
    };
    if (cleanPhoto) {
      updateFields.photoUrl = cleanPhoto;
    }

    await db.collection('users').updateOne(
      { _id: userId },
      { $set: updateFields },
      { upsert: true }
    );

    if (cleanPhoto) {
      await db.collection('teachers_photos').updateOne(
        { teacherName: trimmedUser },
        { $set: { teacherName: trimmedUser, photoUrl: cleanPhoto, section, updatedAt: new Date() } },
        { upsert: true }
      );
    }

    res.status(200).json({ message: `Compte '${trimmedUser}' enregistré (Nom Tableau/Tri: '${trimmedTableTeacherName || trimmedUser}', Langue: ${language}) pour la section ${section}.` });
  } catch (error) {
    console.error('Erreur POST /api/admin/users:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

app.delete('/api/admin/users', async (req, res) => {
  try {
    const { username, section = 'garcons' } = req.body;
    if (!username) {
      return res.status(400).json({ message: 'Nom d\'utilisateur requis.' });
    }
    const trimmedUser = username.trim();
    const db = await connectToDatabase();

    const userId = `${section}_${trimmedUser}`;
    await db.collection('users').deleteOne({ _id: userId });
    await db.collection('deleted_users').updateOne(
      { _id: userId },
      { $set: { _id: userId, username: trimmedUser, section, deletedAt: new Date() } },
      { upsert: true }
    );

    res.status(200).json({ message: `Compte '${trimmedUser}' supprimé de la section ${section}.` });
  } catch (error) {
    console.error('Erreur DELETE /api/admin/users:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// --- API EXPORT / IMPORT ET GESTION GLOBALE DE LA BASE DE DONNÉES (ADMIN) ---

// 1. Exporter toute la base de données au format Excel (.xlsx) multi-feuilles avec sauvegarde JSON intégrée
app.get('/api/admin/export-database', async (req, res) => {
  try {
    const db = await connectToDatabase();
    const wb = XLSX.utils.book_new();
    const filterSec = req.query.section && req.query.section !== 'all' ? String(req.query.section).toLowerCase().trim() : null;
    const secQuery = filterSec ? { section: filterSec } : {};

    // 1. Plans hebdomadaires (plans)
    const rawPlans = await db.collection('plans').find(secQuery).toArray();
    const flatPlansRows = [];
    rawPlans.forEach(p => {
      const section = p.section || (p._id && String(p._id).split('_')[0]) || '';
      const week = p.week || (p._id && String(p._id).split('_')[1]) || '';
      const rows = Array.isArray(p.data) ? p.data : (Array.isArray(p.rowsData) ? p.rowsData : []);
      rows.forEach(r => {
        if (!r || typeof r !== 'object') return;
        flatPlansRows.push({
          'Section': section,
          'Semaine': week,
          'Enseignant': r['Enseignant'] || r['enseignant'] || '',
          'Classe': cleanClassNameServer(r['Classe'] || r['classe'] || '') || (r['Classe'] || r['classe'] || ''),
          'Matiere': r['Matière'] || r['matiere'] || r['Matiere'] || '',
          'Periode': r['Période'] || r['periode'] || r['Periode'] || '',
          'Jour': r['Jour'] || r['jour'] || '',
          'Lecon': r['Leçon'] || r['lecon'] || r['Lecon'] || '',
          'Travaux_de_classe': r['Travaux de classe'] || r['travaux de classe'] || r['travaux'] || '',
          'Support': r['Support'] || r['support'] || '',
          'Devoirs': r['Devoirs'] || r['devoirs'] || ''
        });
      });
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatPlansRows.length > 0 ? flatPlansRows : [{ Info: 'Aucun plan' }]), 'Plans');

    // 2. Emplois du Temps (class_schedules)
    const schedules = await db.collection('class_schedules').find(secQuery).toArray();
    const flatSchedules = [];
    schedules.forEach(sc => {
      const section = sc.section || 'garcons';
      const classe = cleanClassNameServer(sc.classe || '') || sc.classe || '';
      (sc.slots || []).forEach(sl => {
        flatSchedules.push({
          'Section': section,
          'Classe': classe,
          'Jour': sl.jour || '',
          'Periode': sl.periode || '',
          'Matiere': sl.matiere || '',
          'Enseignant': sl.enseignant || ''
        });
      });
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatSchedules.length > 0 ? flatSchedules : [{ Info: 'Aucun emploi du temps' }]), 'Emplois_du_Temps');

    // 3. Notes & Bulletins (studentGrades)
    const studentGrades = await db.collection('studentGrades').find(secQuery).toArray();
    const legacyGrades = await db.collection('student_grades').find(secQuery).toArray().catch(() => []);
    const flatGrades = studentGrades.map(g => ({
      'Section': g.section || 'garcons',
      'Semestre': g.semester || 'S1',
      'Classe': cleanClassNameServer(g.classe || '') || g.classe || '',
      'Matiere': g.subject || '',
      'Enseignant': g.teacher || '',
      'Eleve': g.studentName || '',
      'Devoirs_HW': g.hw ?? 0,
      'Travaux_CW': g.cw ?? 0,
      'Evaluation': g.evaluation ?? 0,
      'Examen': g.examen ?? 0,
      'Total': g.total ?? 0
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatGrades.length > 0 ? flatGrades : [{ Info: 'Aucune note' }]), 'Notes_Bulletins');

    // 4. Élèves (students)
    const students = await db.collection('students').find(secQuery).toArray();
    const flatStudents = students.map(s => ({
      'Section': s.section || '',
      'Classe': cleanClassNameServer(s.class || s.classe || '') || (s.class || s.classe || ''),
      'Nom': s.name || '',
      'Date_Naissance': s.birthday || '',
      'Photo': s.photo || '',
      'Parent_Phone': s.parentPhone || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatStudents.length > 0 ? flatStudents : [{ Info: 'Aucun élève' }]), 'Eleves');

    // 5. Évaluations & Suivi (evaluations)
    const evals = await db.collection('evaluations').find(secQuery).toArray();
    const flatEvals = evals.map(e => ({
      'Section': e.section || '',
      'Classe': cleanClassNameServer(e.class || e.rawClass || '') || (e.class || e.rawClass || ''),
      'Date': e.date || '',
      'Matiere': e.subject || '',
      'Eleve': e.studentName || '',
      'Statut': e.status || '',
      'Participation': e.participation ?? 10,
      'Comportement': e.behavior ?? 10,
      'Remarque': e.comment || '',
      'Evalue_Par': e.evaluatedBy || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatEvals.length > 0 ? flatEvals : [{ Info: 'Aucune évaluation' }]), 'Evaluations');

    // 6. Utilisateurs / Enseignants (users)
    const users = await db.collection('users').find(secQuery).toArray();
    const flatUsers = users.map(u => ({
      'Section': u.section || '',
      'Nom_Utilisateur': u.username || '',
      'Nom_Tableau': u.tableTeacherName || '',
      'Role': u.role || 'teacher',
      'Langue': u.language || 'fr',
      'Mot_de_passe': u.password || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatUsers.length > 0 ? flatUsers : [{ Info: 'Aucun utilisateur' }]), 'Utilisateurs');

    // 7. Notes de semaine (weekly_notes)
    const notes = await db.collection('weekly_notes').find(secQuery).toArray();
    const flatNotes = notes.map(n => ({
      'Section': n.section || '',
      'Semaine': n.week || '',
      'Classe': cleanClassNameServer(n.classe || '') || n.classe || '',
      'Notes': n.notes || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatNotes.length > 0 ? flatNotes : [{ Info: 'Aucune note' }]), 'Notes_Semaine');

    // 8. Messages Parents / Enseignants (teacher_messages)
    const messages = await db.collection('teacher_messages').find(secQuery).toArray();
    const flatMessages = messages.map(m => ({
      'Section': m.section || '',
      'Enseignant': m.teacherName || '',
      'Parent': m.parentName || '',
      'Telephone': m.parentPhone || '',
      'Eleve': m.studentName || '',
      'Classe': cleanClassNameServer(m.studentClass || '') || m.studentClass || '',
      'Message': m.message || '',
      'Date': m.date || m.createdAt || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatMessages.length > 0 ? flatMessages : [{ Info: 'Aucun message' }]), 'Messages');

    // 9. Calendrier des 38 semaines (school_weeks_config)
    const weeksCfg = await db.collection('school_weeks_config').find({}).toArray();
    const flatWeeks = [];
    weeksCfg.forEach(doc => {
      const section = doc.section || doc._id || '';
      const weeksObj = doc.weeks || {};
      for (const [wNum, wInfo] of Object.entries(weeksObj)) {
        flatWeeks.push({
          'Section': section,
          'Semaine': wNum,
          'Titre_FR': wInfo.title || '',
          'Titre_AR': wInfo.titleAr || '',
          'Date_Debut': wInfo.start || '',
          'Date_Fin': wInfo.end || ''
        });
      }
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatWeeks.length > 0 ? flatWeeks : [{ Info: 'Aucune config' }]), 'Calendrier_Semaines');

    // 10. Étoiles du Jour (daily_stars)
    const stars = await db.collection('daily_stars').find(secQuery).toArray();
    const flatStars = [];
    stars.forEach(st => {
      const section = st.section || '';
      const date = st.date || '';
      const starsMap = st.stars || {};
      for (const [cls, list] of Object.entries(starsMap)) {
        if (Array.isArray(list)) {
          list.forEach(s => {
            flatStars.push({
              'Section': section,
              'Date': date,
              'Classe': cleanClassNameServer(cls) || cls,
              'Nom': s.name || s.studentName || '',
              'Score': s.score ?? 20
            });
          });
        }
      }
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flatStars.length > 0 ? flatStars : [{ Info: 'Aucune étoile' }]), 'Etoiles_du_Jour');

    // 11. Sauvegarde JSON intégrale sans perte dans la feuille _RAW_BACKUP
    const subTeachers = await db.collection('class_subject_teachers').find(secQuery).toArray();
    const pubPlans = await db.collection('published_plans').find(secQuery).toArray();
    const teacherHomeworks = await db.collection('teacher_homeworks').find(secQuery).toArray().catch(() => []);
    const rawBackup = {
      plans: rawPlans,
      class_schedules: schedules,
      class_subject_teachers: subTeachers,
      published_plans: pubPlans,
      studentGrades,
      student_grades: legacyGrades,
      teacher_homeworks: teacherHomeworks,
      students,
      evaluations: evals,
      users,
      weekly_notes: notes,
      teacher_messages: messages,
      school_weeks_config: weeksCfg,
      daily_stars: stars,
      exportedAt: new Date().toISOString()
    };
    const jsonStr = JSON.stringify(rawBackup);
    const jsonChunks = [];
    const chunkSize = 30000;
    for (let i = 0; i < jsonStr.length; i += chunkSize) {
      jsonChunks.push({ 'DATA_CHUNK': jsonStr.substring(i, i + chunkSize) });
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(jsonChunks), '_RAW_BACKUP');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const filename = `sauvegarde_base_de_donnees_${new Date().toISOString().split('T')[0]}.xlsx`;

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (err) {
    console.error('❌ Erreur export-database:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de l\'exportation de la base de données: ' + err.message });
  }
});

// Helper pour normaliser le nom d'une section depuis une chaîne quelconque
function normalizeImportedSectionName(rawSec) {
  if (!rawSec) return null;
  const s = String(rawSec).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  if (!s || s === 'all' || s === 'toutes') return null;
  if (s.includes('garcon') || s.includes('boy') || s.includes('banin') || s === 'g') return 'garcons';
  if (s.includes('fille') || s.includes('girl') || s.includes('banat') || s === 'f') return 'filles';
  if (s.includes('maternelle') || s.includes('kg') || s.includes('kindergarten')) return 'maternelle';
  if (s.includes('primaire') || s.includes('primary') || s.includes('elem')) return 'primaire';
  if (['garcons', 'filles', 'primaire', 'maternelle'].includes(s)) return s;
  return null;
}

// Helper intelligent pour déterminer à quelle(s) section(s) appartient une ligne importée sans jamais mélanger les sections
function resolveTargetSectionsForImportedRow(row, rawClassVal, teacherVal, sheetName, allowedSections, isAllMode) {
  const validAllowed = Array.isArray(allowedSections) && allowedSections.length > 0
    ? allowedSections.filter(s => ['garcons', 'filles', 'primaire', 'maternelle'].includes(s))
    : ['garcons', 'filles', 'primaire', 'maternelle'];

  const cleanCls = cleanClassNameServer(rawClassVal || '').toUpperCase();

  // 1. Les classes Maternelle (PS, MS, GS, KG1..3) vont exclusivement en 'maternelle'
  if (/^(PS|MS|GS|KG\s*[1-3])$/i.test(cleanCls)) {
    if (isAllMode || validAllowed.includes('maternelle')) return ['maternelle'];
    return [];
  }

  // 2. Les classes Primaire (PP1..PP5, CP, CE1..2, CM1..2) vont exclusivement en 'primaire'
  if (/^(PP\s*[1-5]|CP|CE\s*[1-2]|CM\s*[1-2])$/i.test(cleanCls)) {
    if (isAllMode || validAllowed.includes('primaire')) return ['primaire'];
    return [];
  }

  // 3. Vérifier si la ligne ou le nom de feuille indique explicitement une section
  const explicitRowSec = normalizeImportedSectionName(row?.Section || row?.section || row?._section) || normalizeImportedSectionName(sheetName);
  if (explicitRowSec) {
    if (isAllMode || validAllowed.includes(explicitRowSec)) return [explicitRowSec];
    if (!isAllMode && validAllowed.length === 1 && /^(PEI\s*[1-5]|DP\s*[1-2])$/i.test(cleanCls) && !row?.Section && !row?.section) {
      return [validAllowed[0]];
    }
    return [];
  }

  // 4. Vérifier si le nom brut de la classe contenait "Garçons" ou "Filles"
  const rawClsStr = String(rawClassVal || '').toLowerCase();
  if (/\b(garçons|garçon|garcons|garcon|boys|banin)\b/i.test(rawClsStr)) {
    if (isAllMode || validAllowed.includes('garcons')) return ['garcons'];
    return [];
  }
  if (/\b(filles|fille|girls|banat)\b/i.test(rawClsStr)) {
    if (isAllMode || validAllowed.includes('filles')) return ['filles'];
    return [];
  }

  // 5. Distinguer strictement la section par le nom de l'enseignant s'il est connu
  const tStr = String(teacherVal || '').trim();
  if (tStr && (isAllMode || validAllowed.length > 1)) {
    if (isAmalSoleTeacher(tStr)) {
      if (/^(PP\s*[1-5]|CP|CE\s*[1-2]|CM\s*[1-2])$/i.test(cleanCls)) return validAllowed.includes('primaire') ? ['primaire'] : [];
      if (/^(PEI\s*[1-5]|DP\s*[1-2])$/i.test(cleanCls)) return validAllowed.includes('filles') ? ['filles'] : [];
      return validAllowed.filter(s => s === 'filles' || s === 'primaire');
    }
    const isMale = maleTeachers.some(m => m.toLowerCase() === tStr.toLowerCase());
    const isFemale = femaleTeachers.some(f => f.toLowerCase() === tStr.toLowerCase());
    const isPrim = primaireTeachers.some(p => p.toLowerCase() === tStr.toLowerCase());
    const isMat = maternelleTeachers.some(m => m.toLowerCase() === tStr.toLowerCase());
    if (isMale && validAllowed.includes('garcons')) return ['garcons'];
    if (isFemale && validAllowed.includes('filles')) return ['filles'];
    if (isPrim && validAllowed.includes('primaire')) return ['primaire'];
    if (isMat && validAllowed.includes('maternelle')) return ['maternelle'];
  }

  // 6. Si la classe est PEI1..5 ou DP1..2, elle ne peut aller que dans garcons et/ou filles (jamais primaire/maternelle)
  if (/^(PEI\s*[1-5]|DP\s*[1-2])$/i.test(cleanCls)) {
    const secondaryAllowed = validAllowed.filter(s => s === 'garcons' || s === 'filles');
    if (secondaryAllowed.length > 0) return secondaryAllowed;
    return [validAllowed[0] || 'garcons'];
  }

  // Par défaut, appliquer aux sections sélectionnées par l'admin
  return validAllowed;
}

// Helper pour synchroniser les devoirs et travaux du plan hebdomadaire vers teacher_homeworks (pour l'Espace Parent & Suivi)
// Écritures groupées et bornées : une opération réseau par lot, pas par séance.
async function writeBulkInChunks(collection, operations, size = 25) {
  for (let i = 0; i < operations.length; i += size) {
    await collection.bulkWrite(operations.slice(i, i + size), { ordered: true });
  }
}

async function syncHomeworksFromPlanRowsToSuivi(db, planRows, section, weekNumber, { strict = false } = {}) {
  try {
    if (!Array.isArray(planRows) || planRows.length === 0) return 0;
    const datesNode = typeof getSectionWeekDates === 'function' ? getSectionWeekDates(section, weekNumber) : null;
    const weekStartDate = datesNode?.start ? new Date(datesNode.start + 'T00:00:00Z') : null;
    let hwCount = 0;
    const operations = [];

    for (const r of planRows) {
      if (!r || typeof r !== 'object') continue;
      const cls = cleanClassNameServer(r[findKey(r, 'Classe') || 'Classe'] || r.Classe || r.classe || '');
      const mat = String(r[findKey(r, 'Matière') || 'Matière'] || r.Matière || r.matiere || r.Matiere || '').trim();
      const ens = String(r[findKey(r, 'Enseignant') || 'Enseignant'] || r.Enseignant || r.enseignant || '').trim();
      const jourRaw = String(r[findKey(r, 'Jour') || 'Jour'] || r.Jour || r.jour || '').trim();
      const perRaw = String(r[findKey(r, 'Période') || 'Période'] || r.Période || r.periode || r.Periode || '').trim();
      const devoirs = String(r[findKey(r, 'Devoirs') || 'Devoirs'] || r.Devoirs || r.devoirs || '').trim();
      const lecon = String(r[findKey(r, 'Leçon') || 'Leçon'] || r.Leçon || r.lecon || r.Lecon || '').trim();
      const travaux = String(r[findKey(r, 'Travaux de classe') || 'Travaux de classe'] || r['Travaux de classe'] || r.Travaux_de_classe || '').trim();

      if (!cls || !mat || mat === '—' || mat === '-') continue;
      const hasHw = devoirs && devoirs !== '—' && devoirs !== '-' && devoirs !== '–';
      const hasCw = (lecon && lecon !== '—' && lecon !== '-') || (travaux && travaux !== '—' && travaux !== '-');
      if (!hasHw && !hasCw) continue;

      let matchedDay = typeof extractDayNameFromString === 'function' ? extractDayNameFromString(jourRaw) : null;
      if (!matchedDay) {
        for (const d of ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi']) {
          if (jourRaw.toLowerCase().includes(d.toLowerCase())) {
            matchedDay = d;
            break;
          }
        }
      }
      if (!matchedDay) matchedDay = 'Dimanche';

      let isoDate = '';
      if (weekStartDate && !isNaN(weekStartDate.getTime()) && typeof getDateForDayNameNode === 'function') {
        const dt = getDateForDayNameNode(weekStartDate, matchedDay);
        if (dt && !isNaN(dt.getTime())) {
          isoDate = dt.toISOString().split('T')[0];
        }
      }

      const hwId = `planhw_${section}_W${weekNumber}_${cls}_${matchedDay}_P${perRaw}_${mat}`.replace(/\s+/g, '_');
      operations.push({ updateOne: {
        filter: { _id: hwId },
        update: {
          $set: {
            _id: hwId,
            section,
            week: Number(weekNumber),
            classe: cls,
            class: cls,
            subject: mat,
            matiere: mat,
            teacher: ens,
            enseignant: ens,
            day: matchedDay,
            periode: perRaw,
            date: isoDate || matchedDay,
            homework: hasHw ? devoirs : '',
            content: hasHw ? devoirs : (lecon || travaux),
            lesson: lecon,
            classwork: travaux,
            source: 'excel_plan_sync',
            updatedAt: new Date()
          }
        },
        upsert: true
      }});
      if (hasHw) hwCount++;
    }
    await writeBulkInChunks(db.collection('teacher_homeworks'), operations);
    return hwCount;
  } catch (err) {
    console.warn('Note syncHomeworksFromPlanRowsToSuivi:', err.message);
    if (strict) throw err;
    return 0;
  }
}

// 2. Importer et restaurer les données Excel ou JSON vers TOUS LES ENDROITS (Plan, Emploi du temps, Suivi, Notes, Élèves)
// avec choix de la/des semaine(s) et de la/des section(s)
app.post('/api/admin/import-database', async (req, res) => {
  try {
    const db = await connectToDatabase();
    const now = new Date();

    // 1. Extraire les paramètres de ciblage (Sections, Semaines, Endroits cibles)
    let rawSections = req.body?.sections || req.body?.section || req.query?.section || 'all';
    if (typeof rawSections === 'string') {
      try {
        if (rawSections.startsWith('[')) rawSections = JSON.parse(rawSections);
      } catch (e) {}
    }
    const isAllSections = rawSections === 'all' || (Array.isArray(rawSections) && rawSections.includes('all'));
    const targetSections = isAllSections
      ? ['garcons', 'filles', 'primaire', 'maternelle']
      : (Array.isArray(rawSections)
          ? rawSections.map(s => normalizeImportedSectionName(s)).filter(Boolean)
          : [normalizeImportedSectionName(rawSections) || 'garcons']);

    let weekMode = String(req.body?.weekMode || req.query?.weekMode || 'auto').toLowerCase().trim();
    let rawWeeks = req.body?.weeks || req.body?.week || req.query?.weeks || [];
    if (typeof rawWeeks === 'string') {
      try {
        if (rawWeeks.startsWith('[')) rawWeeks = JSON.parse(rawWeeks);
        else rawWeeks = rawWeeks.split(',').map(w => parseInt(w.trim(), 10)).filter(w => !isNaN(w));
      } catch (e) {
        rawWeeks = [];
      }
    } else if (typeof rawWeeks === 'number') {
      rawWeeks = [rawWeeks];
    }
    const targetWeeks = Array.isArray(rawWeeks)
      ? rawWeeks.map(w => parseInt(w, 10)).filter(w => !isNaN(w) && w >= 1 && w <= 38)
      : [];
    const fallbackWeek = parseInt(req.body?.fallbackWeek || targetWeeks[0] || 1, 10) || 1;

    let rawTargets = req.body?.targets || {};
    if (typeof rawTargets === 'string') {
      try { rawTargets = JSON.parse(rawTargets); } catch (e) { rawTargets = {}; }
    }
    const targets = {
      plan: rawTargets.plan !== false,
      schedule: rawTargets.schedule !== false,
      suivi: rawTargets.suivi !== false,
      grades: rawTargets.grades !== false,
      students: rawTargets.students !== false,
      publish: rawTargets.publish !== false
    };

    // 2. Récupérer le(s) fichier(s) uploadé(s) ou les données JSON envoyées
    const uploadedFiles = [];
    if (req.files) {
      if (Array.isArray(req.files.files)) uploadedFiles.push(...req.files.files);
      else if (req.files.files) uploadedFiles.push(req.files.files);
      if (Array.isArray(req.files.file)) uploadedFiles.push(...req.files.file);
      else if (req.files.file) uploadedFiles.push(req.files.file);
    }

    let directJsonPayload = null;
    if (req.body && req.body.data && typeof req.body.data === 'object') {
      directJsonPayload = req.body.data;
    } else if (req.body && Array.isArray(req.body.planRows)) {
      directJsonPayload = req.body;
    }

    if (uploadedFiles.length === 0 && !directJsonPayload) {
      return res.status(400).json({ success: false, message: 'Aucun fichier Excel/JSON ou donnée fourni pour l\'importation.' });
    }

    const summary = {
      plansRows: 0,
      weeksUpdated: new Set(),
      sectionsUpdated: new Set(),
      schedulesSynced: 0,
      homeworksSynced: 0,
      evaluations: 0,
      grades: 0,
      students: 0,
      users: 0,
      weeklyNotes: 0
    };

    // Accumulateurs pour toutes les feuilles et fichiers
    const collectedPlanRows = []; // { row, sheetName, explicitWeek }
    const collectedEvalRows = [];
    const collectedGradeRows = [];
    const collectedStudentRows = [];
    const collectedUserRows = [];
    const collectedNoteRows = [];
    const jsonBackupsToProcess = [];

    if (directJsonPayload) {
      if (Array.isArray(directJsonPayload)) {
        directJsonPayload.forEach(r => collectedPlanRows.push({ row: r, sheetName: '', explicitWeek: null }));
      } else if (Array.isArray(directJsonPayload.planRows)) {
        directJsonPayload.planRows.forEach(r => collectedPlanRows.push({ row: r, sheetName: '', explicitWeek: null }));
      } else {
        jsonBackupsToProcess.push(directJsonPayload);
      }
    }

    // 3. Parcourir chaque fichier uploadé (.xlsx, .xls, .json)
    for (const fObj of uploadedFiles) {
      const fName = String(fObj.name || '').toLowerCase();
      const buf = fObj.data;
      if (!buf) continue;

      if (fName.endsWith('.json')) {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          jsonBackupsToProcess.push(parsed);
        } catch (e) {
          console.warn('⚠️ Fichier JSON invalide:', fName, e.message);
        }
        continue;
      }

      const wb = XLSX.read(buf, { type: 'buffer' });

      // Si le classeur contient _RAW_BACKUP, l'extraire aussi
      if (wb.SheetNames.includes('_RAW_BACKUP')) {
        try {
          const chunkRows = XLSX.utils.sheet_to_json(wb.Sheets['_RAW_BACKUP']);
          const fullJsonStr = chunkRows.map(r => r.DATA_CHUNK || '').join('');
          if (fullJsonStr) {
            jsonBackupsToProcess.push(JSON.parse(fullJsonStr));
          }
        } catch (e) {
          console.warn('⚠️ Erreur lecture _RAW_BACKUP:', e.message);
        }
      }

      // Parcourir TOUTES les feuilles du classeur Excel pour ne rien perdre
      for (const sheetName of wb.SheetNames) {
        if (sheetName === '_RAW_BACKUP') continue;
        const sheet = wb.Sheets[sheetName];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
        if (!Array.isArray(rows) || rows.length === 0) continue;

        const firstRowKeys = Object.keys(rows[0] || {}).map(k => k.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim());
        if (firstRowKeys.length === 1 && firstRowKeys[0] === 'info') continue;

        const sNameNorm = sheetName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

        // Détecter si le nom de la feuille contient un numéro de semaine (ex: "S5", "Semaine 12", "Week 3")
        let sheetWeek = null;
        const wkMatch = sheetName.match(/(?:semaine|week|^s)\s*0*(\d{1,2})\b/i);
        if (wkMatch && wkMatch[1]) {
          const parsedW = parseInt(wkMatch[1], 10);
          if (parsedW >= 1 && parsedW <= 38) sheetWeek = parsedW;
        }

        // Détecter si le nom de la feuille est un nom de classe (ex: "PEI1", "PEI2", "DP1", "PP1", "PS")
        const sheetAsClass = cleanClassNameServer(sheetName);
        const isClassSheetName = /^(PEI[1-5]|DP[1-2]|PP[1-5]|PS|MS|GS|KG[1-3])$/i.test(sheetAsClass);

        // Classifier la feuille selon ses colonnes ou son nom
        const hasPlanCols = firstRowKeys.some(k => ['periode', 'jour', 'lecon', 'travaux de classe', 'travaux_de_classe', 'support', 'devoirs'].includes(k)) ||
          (firstRowKeys.some(k => k.includes('enseignant') || k.includes('matiere')) && firstRowKeys.some(k => k.includes('jour') || k.includes('periode') || k.includes('classe')));
        const hasGradeCols = sNameNorm.includes('note') || sNameNorm.includes('bulletin') || sNameNorm.includes('grade') ||
          firstRowKeys.some(k => ['devoirs_hw', 'travaux_cw', 'evaluation', 'examen', 'cw', 'hw'].includes(k));
        const hasEvalCols = sNameNorm === 'evaluations' || sNameNorm.includes('suivi') ||
          (firstRowKeys.some(k => k.includes('eleve')) && firstRowKeys.some(k => ['statut', 'participation', 'comportement'].includes(k)));
        const hasStudentCols = sNameNorm === 'eleves' || sNameNorm === 'students' ||
          (firstRowKeys.includes('nom') && firstRowKeys.some(k => ['date_naissance', 'parent_phone', 'birthday'].includes(k)));
        const hasUserCols = sNameNorm === 'utilisateurs' || sNameNorm === 'users' ||
          firstRowKeys.some(k => ['nom_utilisateur', 'mot_de_passe', 'nom_tableau'].includes(k));

        if (sNameNorm === 'notes_semaine') {
          rows.forEach(r => collectedNoteRows.push(r));
        } else if (hasUserCols) {
          rows.forEach(r => collectedUserRows.push(r));
        } else if (hasStudentCols) {
          rows.forEach(r => collectedStudentRows.push(r));
        } else if (hasEvalCols) {
          rows.forEach(r => collectedEvalRows.push({ ...r, _sheetName: sheetName }));
        } else if (hasGradeCols && !hasPlanCols) {
          rows.forEach(r => collectedGradeRows.push({ ...r, _sheetName: sheetName }));
        } else if (hasPlanCols || sNameNorm === 'plans' || sNameNorm === 'emplois_du_temps' || isClassSheetName) {
          rows.forEach(r => {
            const copy = { ...r };
            if (isClassSheetName && !copy.Classe && !copy.classe && !copy[findKey(copy, 'Classe')]) {
              copy.Classe = sheetAsClass;
            }
            collectedPlanRows.push({ row: copy, sheetName, explicitWeek: sheetWeek });
          });
        } else {
          // Feuille générique : si elle contient Classe/Matière/Enseignant, la traiter comme Plan/Emploi du temps
          rows.forEach(r => {
            const copy = { ...r };
            if (isClassSheetName && !copy.Classe && !copy.classe) copy.Classe = sheetAsClass;
            collectedPlanRows.push({ row: copy, sheetName, explicitWeek: sheetWeek });
          });
        }
      }
    }

    // 4. Extraire les éléments des éventuels objets jsonBackup (_RAW_BACKUP ou fichier .json)
    for (const jb of jsonBackupsToProcess) {
      if (Array.isArray(jb.plans)) {
        jb.plans.forEach(pDoc => {
          const pSec = pDoc.section || (pDoc._id && String(pDoc._id).split('_')[0]) || '';
          const pWk = parseInt(pDoc.week || (pDoc._id && String(pDoc._id).split('_')[1]), 10) || null;
          const pRows = Array.isArray(pDoc.data) ? pDoc.data : (Array.isArray(pDoc.rowsData) ? pDoc.rowsData : []);
          pRows.forEach(r => {
            collectedPlanRows.push({
              row: { ...r, Section: r.Section || r._section || pSec, Semaine: r.Semaine || pWk },
              sheetName: 'Plans',
              explicitWeek: pWk
            });
          });
        });
      }
      if (Array.isArray(jb.evaluations)) {
        jb.evaluations.forEach(ev => collectedEvalRows.push(ev));
      }
      if (Array.isArray(jb.studentGrades)) {
        jb.studentGrades.forEach(g => collectedGradeRows.push(g));
      }
      if (Array.isArray(jb.student_grades)) {
        jb.student_grades.forEach(g => collectedGradeRows.push(g));
      }
      if (Array.isArray(jb.students)) {
        jb.students.forEach(s => collectedStudentRows.push(s));
      }
      if (Array.isArray(jb.users)) {
        jb.users.forEach(u => collectedUserRows.push(u));
      }
      if (Array.isArray(jb.weekly_notes)) {
        jb.weekly_notes.forEach(n => collectedNoteRows.push(n));
      }
    }

    // 5. TRAITEMENT 1 : PLANS HEBDOMADAIRES + EMPLOI DU TEMPS + PUBLICATION PARENTS + DEVOIRS SUIVI
    if ((targets.plan || targets.schedule || targets.suivi) && collectedPlanRows.length > 0) {
      // Regrouper les lignes par (section, week)
      // Structure: Map<section, Map<week, Array<normalizedRow>>>
      const sectionWeekRowsMap = new Map();
      const allRowsBySectionForSchedule = new Map();

      const addRowToSecWeek = (sec, wk, normRow) => {
        if (!sectionWeekRowsMap.has(sec)) sectionWeekRowsMap.set(sec, new Map());
        const wkMap = sectionWeekRowsMap.get(sec);
        if (!wkMap.has(wk)) wkMap.set(wk, []);
        wkMap.get(wk).push({ ...normRow, _section: sec });

        if (!allRowsBySectionForSchedule.has(sec)) allRowsBySectionForSchedule.set(sec, []);
        allRowsBySectionForSchedule.get(sec).push({ ...normRow, _section: sec });
      };

      // Vérifier quelles semaines existent dans le fichier si weekMode !== 'auto'
      const weeksFoundInFile = new Set();
      collectedPlanRows.forEach(({ row, explicitWeek }) => {
        const w = parseInt(row.Semaine || row.semaine || row.Week || explicitWeek, 10);
        if (!isNaN(w) && w >= 1 && w <= 38) weeksFoundInFile.add(w);
      });

      for (const { row, sheetName, explicitWeek } of collectedPlanRows) {
        if (!row || typeof row !== 'object') continue;
        const rawCls = row['Classe'] || row['classe'] || row[findKey(row, 'Classe')] || '';
        const cleanCls = cleanClassNameServer(rawCls);
        const ens = String(row['Enseignant'] || row['enseignant'] || row[findKey(row, 'Enseignant')] || '').trim();
        const mat = String(row['Matière'] || row['Matiere'] || row['matiere'] || row[findKey(row, 'Matière')] || '').trim();
        const per = String(row['Période'] || row['Periode'] || row['periode'] || row[findKey(row, 'Période')] || '').trim();
        const jour = String(row['Jour'] || row['jour'] || row[findKey(row, 'Jour')] || '').trim();
        const lecon = String(row['Leçon'] || row['Lecon'] || row['lecon'] || row[findKey(row, 'Leçon')] || '').trim();
        const travaux = String(row['Travaux de classe'] || row['Travaux_de_classe'] || row['travaux de classe'] || row[findKey(row, 'Travaux de classe')] || '').trim();
        const support = String(row['Support'] || row['support'] || row[findKey(row, 'Support')] || '').trim();
        const devoirs = String(row['Devoirs'] || row['devoirs'] || row[findKey(row, 'Devoirs')] || '').trim();

        if (!cleanCls && !mat && !ens) continue;

        const normRow = {
          'Enseignant': ens,
          'Classe': cleanCls || String(rawCls).trim(),
          'Matière': mat || '—',
          'Période': per || '1',
          'Jour': jour || 'Dimanche',
          'Leçon': lecon,
          'Travaux de classe': travaux,
          'Support': support,
          'Devoirs': devoirs
        };

        // Déterminer la ou les sections cibles pour cette ligne (sans mélanger les sections !)
        const resolvedSecs = resolveTargetSectionsForImportedRow(row, rawCls, ens, sheetName, targetSections, isAllSections);
        if (!resolvedSecs || resolvedSecs.length === 0) continue;

        // Déterminer la ou les semaines cibles pour cette ligne
        const rowWeekNum = parseInt(row.Semaine || row.semaine || row.Week || explicitWeek, 10);
        let weeksForThisRow = [];

        if (weekMode === 'auto') {
          if (!isNaN(rowWeekNum) && rowWeekNum >= 1 && rowWeekNum <= 38) {
            weeksForThisRow = [rowWeekNum];
          } else if (targetWeeks.length > 0) {
            weeksForThisRow = targetWeeks;
          } else {
            weeksForThisRow = [fallbackWeek];
          }
        } else {
          // L'admin a spécifié explicitement 1 semaine, plusieurs semaines ou une plage de semaines
          const desiredWeeks = targetWeeks.length > 0 ? targetWeeks : [fallbackWeek];
          if (weeksFoundInFile.size <= 1 || isNaN(rowWeekNum)) {
            // Le fichier Excel est un plan hebdomadaire type (ou d'une seule semaine) : on l'applique à TOUTES les semaines sélectionnées par l'admin
            weeksForThisRow = desiredWeeks;
          } else {
            // Le fichier Excel contient déjà plusieurs semaines distinctes : on filtre sur les semaines sélectionnées par l'admin
            if (desiredWeeks.includes(rowWeekNum)) {
              weeksForThisRow = [rowWeekNum];
            }
          }
        }

        for (const sec of resolvedSecs) {
          for (const wk of weeksForThisRow) {
            addRowToSecWeek(sec, wk, normRow);
          }
        }
      }

      // Si le fichier avait plusieurs semaines mais que l'admin a demandé d'appliquer sur des semaines non présentes dans le fichier,
      // utiliser la première semaine disponible de la section comme modèle pour remplir les semaines demandées
      if (weekMode !== 'auto' && targetWeeks.length > 0) {
        for (const [sec, wkMap] of sectionWeekRowsMap.entries()) {
          if (wkMap.size > 0) {
            const firstAvailableRows = wkMap.values().next().value;
            for (const targetWk of targetWeeks) {
              if (!wkMap.has(targetWk) && Array.isArray(firstAvailableRows) && firstAvailableRows.length > 0) {
                wkMap.set(targetWk, firstAvailableRows.map(r => ({ ...r })));
              }
            }
          }
        }
      }

      // Enregistrer chaque (section, semaine) dans `plans`, publier dans `published_plans` et synchroniser les devoirs vers `teacher_homeworks`
      for (const [sec, wkMap] of sectionWeekRowsMap.entries()) {
        summary.sectionsUpdated.add(sec);

        for (const [wk, rowsForWeek] of wkMap.entries()) {
          const docId = `${sec}_${wk}`;
          const cleanSecRows = filterPlanDataBySection(rowsForWeek, sec);
          const completedData = ensureAllPeriods1To8ForPlan(cleanSecRows, sec, wk);

          // Préserver les saisies existantes si le champ importé est vide
          const existingDoc = await db.collection('plans').findOne({ _id: docId });
          const existingData = (existingDoc && Array.isArray(existingDoc.data)) ? existingDoc.data : [];

          const mergedData = completedData.map(item => {
            if (!item || typeof item !== 'object') return item;
            const stamped = { ...item, _section: sec };
            const itemMat = String(stamped[findKey(stamped, 'Matière') || 'Matière'] || '').trim();
            if (!itemMat || itemMat === '—' || itemMat === '-') return stamped;

            const match = existingData.find(oldRow => matchPlanRow(oldRow, stamped));
            if (match) {
              const preserved = { ...stamped };
              ['Leçon', 'Devoirs', 'Remarques', 'Notes', 'Travaux de classe', 'Support', 'Observation'].forEach(field => {
                const val = String(preserved[field] || '').trim();
                const oldVal = String(match[field] || '').trim();
                if ((!val || val === '—' || val === '-') && oldVal && oldVal !== '—' && oldVal !== '-') {
                  preserved[field] = match[field];
                }
              });
              return preserved;
            }
            return stamped;
          });

          if (targets.plan) {
            await db.collection('plans').updateOne(
              { _id: docId },
              {
                $set: {
                  _id: docId,
                  week: Number(wk),
                  section: sec,
                  data: mergedData,
                  updatedAt: now
                }
              },
              { upsert: true }
            );
            summary.plansRows += cleanSecRows.length;
            summary.weeksUpdated.add(`S${wk}`);
          }

          if (targets.publish) {
            await db.collection('published_plans').updateOne(
              { _id: docId },
              {
                $set: {
                  _id: docId,
                  section: sec,
                  week: Number(wk),
                  published: true,
                  isPublishedToParents: true,
                  publishedAt: now
                }
              },
              { upsert: true }
            );
          }

          if (targets.suivi) {
            const hwAdded = await syncHomeworksFromPlanRowsToSuivi(db, mergedData, sec, wk);
            summary.homeworksSynced += hwAdded;
          }
        }

        // Synchroniser l'emploi du temps et les enseignants de la section
        if (targets.schedule) {
          const allSecRows = allRowsBySectionForSchedule.get(sec) || [];
          if (allSecRows.length > 0) {
            await syncScheduleAndTeachersFromPlanRows(db, allSecRows, sec);
            summary.schedulesSynced++;
          }
        }
      }
    }

    // 6. TRAITEMENT 2 : SUIVI DES DEVOIRS, PARTICIPATION & COMPORTEMENT (evaluations)
    if (targets.suivi && collectedEvalRows.length > 0) {
      let eCount = 0;
      for (const e of collectedEvalRows) {
        const studentName = String(e.Eleve || e['Élève'] || e.studentName || e.student || e.Nom || '').trim();
        if (!studentName) continue;
        const rawCls = e.Classe || e.class || e.rawClass || '';
        const cleanCls = cleanClassNameServer(rawCls) || String(rawCls).trim();
        const subj = String(e.Matiere || e['Matière'] || e.subject || '').trim();
        const evalBy = String(e.Evalue_Par || e.evaluatedBy || e.Enseignant || 'Admin').trim();
        const resolvedSecs = resolveTargetSectionsForImportedRow(e, rawCls, evalBy, e._sheetName || '', targetSections, isAllSections);

        for (const sec of resolvedSecs) {
          const dateStr = String(e.Date || e.date || new Date().toISOString().split('T')[0]).trim();
          const statusVal = String(e.Statut || e.status || 'Fait').trim();
          const partVal = e.Participation !== undefined && e.Participation !== '' ? Number(e.Participation) : (e.participation !== undefined ? Number(e.participation) : 10);
          const behVal = e.Comportement !== undefined && e.Comportement !== '' ? Number(e.Comportement) : (e.behavior !== undefined ? Number(e.behavior) : 10);
          const commentVal = String(e.Remarque || e.comment || '').trim();

          const evalFilter = {
            section: sec,
            class: cleanCls,
            date: dateStr,
            subject: subj,
            studentName: studentName
          };
          await db.collection('evaluations').updateOne(
            evalFilter,
            {
              $set: {
                section: sec,
                class: cleanCls,
                rawClass: cleanCls,
                date: dateStr,
                subject: subj,
                studentName: studentName,
                status: statusVal,
                participation: isNaN(partVal) ? 10 : partVal,
                behavior: isNaN(behVal) ? 10 : behVal,
                comment: commentVal,
                evaluatedBy: evalBy,
                updatedAt: now
              }
            },
            { upsert: true }
          );
          summary.sectionsUpdated.add(sec);
          eCount++;
        }
      }
      summary.evaluations = eCount;
    }

    // 7. TRAITEMENT 3 : NOTES, MOYENNES CONTINUES CW/HW & BULLETINS (studentGrades + student_grades)
    if (targets.grades && collectedGradeRows.length > 0) {
      let gCount = 0;
      for (const g of collectedGradeRows) {
        // Cas 1 : Document structuré par élève avec objet `subjects` (format student_grades)
        if (g.subjects && typeof g.subjects === 'object') {
          const stName = String(g.student || g.studentName || '').trim();
          const rawCls = g.classe || g.class || '';
          const cleanCls = cleanClassNameServer(rawCls) || String(rawCls).trim();
          const resolvedSecs = resolveTargetSectionsForImportedRow(g, rawCls, '', '', targetSections, isAllSections);
          for (const sec of resolvedSecs) {
            await db.collection('student_grades').updateOne(
              { section: sec, classe: cleanCls, student: stName },
              { $set: { ...g, section: sec, classe: cleanCls, student: stName, updatedAt: now } },
              { upsert: true }
            );
            for (const [subjName, subjScores] of Object.entries(g.subjects)) {
              if (!subjScores || typeof subjScores !== 'object') continue;
              const hw = Number(subjScores.devoirs ?? subjScores.homework ?? subjScores.hw ?? 0) || 0;
              const cw = Number(subjScores.participation ?? subjScores.classwork ?? subjScores.cw ?? 0) || 0;
              const evaluation = Number(subjScores.evaluation ?? 0) || 0;
              const examen = Number(subjScores.examen ?? 0) || 0;
              const total = Number(subjScores.total ?? (hw + cw + evaluation + examen)) || 0;
              await db.collection('studentGrades').updateOne(
                { section: sec, classe: cleanCls, subject: subjName, semester: g.semester || 'S1', studentName: stName },
                {
                  $set: {
                    section: sec,
                    classe: cleanCls,
                    subject: subjName,
                    semester: g.semester || 'S1',
                    studentName: stName,
                    hw,
                    cw,
                    evaluation,
                    examen,
                    total,
                    updatedAt: now.toISOString()
                  }
                },
                { upsert: true }
              );
              gCount++;
            }
            summary.sectionsUpdated.add(sec);
          }
          continue;
        }

        // Cas 2 : Ligne tabulaire Excel (Eleve, Classe, Matiere, Devoirs_HW / HW, Travaux_CW / CW, Evaluation, Examen, Total)
        const stName = String(g.Eleve || g['Élève'] || g.studentName || g.student || g.Nom || '').trim();
        const subj = String(g.Matiere || g['Matière'] || g.subject || '').trim();
        if (!stName || !subj) continue;

        const rawCls = g.Classe || g.classe || g.class || '';
        const cleanCls = cleanClassNameServer(rawCls) || String(rawCls).trim();
        const teacher = String(g.Enseignant || g.teacher || '').trim();
        const semester = String(g.Semestre || g.semester || 'S1').trim();
        const hw = Number(g.Devoirs_HW ?? g.HW ?? g.hw ?? g.Devoirs ?? 14) || 0;
        const cw = Number(g.Travaux_CW ?? g.CW ?? g.cw ?? g.Participation ?? 14) || 0;
        const evaluation = Number(g.Evaluation ?? g['Évaluation'] ?? g.evaluation ?? 0) || 0;
        const examen = Number(g.Examen ?? g.examen ?? 0) || 0;
        const total = Number(g.Total ?? g.total ?? (hw + cw + evaluation + examen)) || 0;

        const resolvedSecs = resolveTargetSectionsForImportedRow(g, rawCls, teacher, g._sheetName || '', targetSections, isAllSections);
        for (const sec of resolvedSecs) {
          await db.collection('studentGrades').updateOne(
            { section: sec, classe: cleanCls, subject: subj, semester, studentName: stName },
            {
              $set: {
                section: sec,
                classe: cleanCls,
                subject: subj,
                semester,
                studentName: stName,
                teacher,
                hw,
                cw,
                evaluation,
                examen,
                total,
                updatedAt: now.toISOString()
              }
            },
            { upsert: true }
          );

          // Synchroniser aussi dans student_grades pour la cumulation continue CW/HW du suivi général
          const sgDoc = await db.collection('student_grades').findOne({ section: sec, classe: cleanCls, student: stName });
          const subjectsObj = (sgDoc && sgDoc.subjects && typeof sgDoc.subjects === 'object') ? { ...sgDoc.subjects } : {};
          subjectsObj[subj] = {
            ...(subjectsObj[subj] || {}),
            participation: cw,
            classwork: cw,
            devoirs: hw,
            homework: hw,
            evaluation,
            examen,
            total
          };
          await db.collection('student_grades').updateOne(
            { section: sec, classe: cleanCls, student: stName },
            {
              $set: {
                section: sec,
                classe: cleanCls,
                student: stName,
                studentName: stName,
                subjects: subjectsObj,
                updatedAt: now
              }
            },
            { upsert: true }
          );
          summary.sectionsUpdated.add(sec);
          gCount++;
        }
      }
      summary.grades = gCount;
    }

    // 8. TRAITEMENT 4 : ÉLÈVES, ENSEIGNANTS & NOTES DE SEMAINE
    if (targets.students) {
      if (collectedStudentRows.length > 0) {
        let sCount = 0;
        for (const s of collectedStudentRows) {
          const stName = String(s.Nom || s.name || s.Eleve || '').trim();
          if (!stName) continue;
          const rawCls = s.Classe || s.class || s.classe || '';
          const cleanCls = cleanClassNameServer(rawCls) || String(rawCls).trim();
          const resolvedSecs = resolveTargetSectionsForImportedRow(s, rawCls, '', '', targetSections, isAllSections);
          for (const sec of resolvedSecs) {
            const sId = `${sec}_${cleanCls}_${stName}`.replace(/\s+/g, '_');
            await db.collection('students').updateOne(
              { _id: sId },
              {
                $set: {
                  _id: sId,
                  name: stName,
                  class: cleanCls,
                  section: sec,
                  birthday: s.Date_Naissance || s.birthday || '',
                  photo: s.Photo || s.photo || '',
                  parentPhone: s.Parent_Phone || s.parentPhone || ''
                }
              },
              { upsert: true }
            );
            sCount++;
          }
        }
        summary.students = sCount;
      }

      if (collectedUserRows.length > 0) {
        let uCount = 0;
        for (const u of collectedUserRows) {
          const uName = String(u.Nom_Utilisateur || u.username || '').trim();
          if (!uName) continue;
          const resolvedSecs = resolveTargetSectionsForImportedRow(u, '', uName, '', targetSections, isAllSections);
          for (const sec of resolvedSecs) {
            const uId = `${sec}_${uName}`;
            await db.collection('users').updateOne(
              { _id: uId },
              {
                $set: {
                  _id: uId,
                  username: uName,
                  tableTeacherName: u.Nom_Tableau || u.tableTeacherName || uName,
                  role: u.Role || u.role || 'teacher',
                  language: u.Langue || u.language || 'fr',
                  password: u.Mot_de_passe || u.password || uName,
                  section: sec
                }
              },
              { upsert: true }
            );
            uCount++;
          }
        }
        summary.users = uCount;
      }

      if (collectedNoteRows.length > 0) {
        let nCount = 0;
        for (const n of collectedNoteRows) {
          const noteText = String(n.Notes || n.notes || '').trim();
          if (!noteText) continue;
          const rawCls = n.Classe || n.classe || '';
          const cleanCls = cleanClassNameServer(rawCls) || String(rawCls).trim();
          const wk = parseInt(n.Semaine || n.week || fallbackWeek, 10) || fallbackWeek;
          const resolvedSecs = resolveTargetSectionsForImportedRow(n, rawCls, '', '', targetSections, isAllSections);
          for (const sec of resolvedSecs) {
            const nId = `${sec}_${wk}_${cleanCls}`;
            await db.collection('weekly_notes').updateOne(
              { _id: nId },
              { $set: { _id: nId, section: sec, week: wk, classe: cleanCls, notes: noteText, updatedAt: now } },
              { upsert: true }
            );
            nCount++;
          }
        }
        summary.weeklyNotes = nCount;
      }
    }

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    const weeksArr = Array.from(summary.weeksUpdated);
    const secsArr = Array.from(summary.sectionsUpdated);

    res.status(200).json({
      success: true,
      message: 'Données Excel importées et propagées vers tous les endroits avec succès !',
      summary: {
        lignes_plan: summary.plansRows,
        semaines: weeksArr.length > 0 ? weeksArr.join(', ') : (targetWeeks.length > 0 ? targetWeeks.map(w => `S${w}`).join(', ') : 'Auto'),
        sections: secsArr.length > 0 ? secsArr.join(', ') : targetSections.join(', '),
        emplois_du_temps_synchronises: summary.schedulesSynced,
        devoirs_suivi_synchronises: summary.homeworksSynced,
        evaluations_suivi: summary.evaluations,
        notes_bulletins: summary.grades,
        eleves: summary.students,
        enseignants: summary.users
      }
    });
  } catch (err) {
    console.error('❌ Erreur import-database:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de l\'importation : ' + err.message });
  }
});

// 3. Vider tous les plans de leçons pour libérer de l'espace disque / base de données
app.post(['/api/admin/clear-lesson-plans', '/api/clear-lesson-plans'], async (req, res) => {
  try {
    const db = await connectToDatabase();
    const r1 = await db.collection('lessonPlans').deleteMany({});
    const r2 = await db.collection('weeklyLessonPlans').deleteMany({});
    if (typeof db.saveToDisk === 'function') db.saveToDisk();
    const totalDeleted = (r1?.deletedCount || 0) + (r2?.deletedCount || 0);
    res.status(200).json({
      success: true,
      message: `Tous les plans de leçons ont été supprimés avec succès pour libérer l'espace (${totalDeleted} supprimés).`
    });
  } catch (err) {
    console.error('❌ Erreur clear-lesson-plans:', err);
    res.status(500).json({ success: false, message: 'Erreur suppression: ' + err.message });
  }
});

// Helper pour nettoyer et convertir les liens Google Drive en URL d'image directe
function formatDriveImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const clean = url.trim();
  if (clean.startsWith('data:image/')) return clean;
  const driveMatch = clean.match(/\/d\/([a-zA-Z0-9_-]+)/) || clean.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (driveMatch && driveMatch[1]) {
    return `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
  }
  return clean;
}

// --- API GESTION DES PHOTOS DES ENSEIGNANTS (GOOGLE DRIVE / LIENS DIRECTS) ---
let teachersPhotosCache = { data: null, expiresAt: 0 };
function invalidateTeachersPhotosCache() {
  teachersPhotosCache = { data: null, expiresAt: 0 };
}

app.get('/api/teachers-photos', async (req, res) => {
  try {
    const now = Date.now();
    if (req.query.force !== 'true' && teachersPhotosCache.data && now < teachersPhotosCache.expiresAt) {
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.status(200).json({ success: true, photos: teachersPhotosCache.data });
    }

    const db = await connectToDatabase();
    const [photosDocs, usersWithPhotos] = await Promise.all([
      db.collection('teachers_photos').find({}).toArray(),
      db.collection('users').find({ photoUrl: { $exists: true, $ne: '' } }).toArray()
    ]);

    const photosMap = {};
    photosDocs.forEach(doc => {
      if (doc.teacherName && doc.photoUrl) {
        photosMap[doc.teacherName] = doc.photoUrl;
      }
    });

    usersWithPhotos.forEach(u => {
      if (u.username && u.photoUrl && !photosMap[u.username]) {
        photosMap[u.username] = u.photoUrl;
      }
      if (u.tableTeacherName && u.photoUrl && !photosMap[u.tableTeacherName]) {
        photosMap[u.tableTeacherName] = u.photoUrl;
      }
    });

    teachersPhotosCache = { data: photosMap, expiresAt: now + 60 * 1000 };
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.status(200).json({ success: true, photos: photosMap });
  } catch (error) {
    console.error('Erreur GET /api/teachers-photos:', error);
    res.status(500).json({ success: false, error: error.message, photos: {} });
  }
});

app.post('/api/teachers-photos', async (req, res) => {
  try {
    const db = await connectToDatabase();
    const { teacherName, photoUrl, section = 'garcons', photos } = req.body;

    if (photos && typeof photos === 'object') {
      const entries = Object.entries(photos).filter(([tName]) => Boolean(tName));
      if (entries.length > 0) {
        const now = new Date();
        const photoOps = entries.map(([tName, pUrl]) => ({
          updateOne: {
            filter: { teacherName: tName.trim() },
            update: { $set: { teacherName: tName.trim(), photoUrl: formatDriveImageUrl(pUrl), updatedAt: now } },
            upsert: true
          }
        }));
        await db.collection('teachers_photos').bulkWrite(photoOps);
        await Promise.all(entries.map(([tName, pUrl]) =>
          db.collection('users').updateMany(
            { $or: [{ username: tName.trim() }, { tableTeacherName: tName.trim() }] },
            { $set: { photoUrl: formatDriveImageUrl(pUrl) } }
          )
        ));
      }
      invalidateTeachersPhotosCache();
      return res.status(200).json({ success: true, message: 'Photos enregistrées avec succès.' });
    }

    if (!teacherName) {
      return res.status(400).json({ success: false, message: 'Nom de l\'enseignant requis.' });
    }

    const cleanUrl = formatDriveImageUrl(photoUrl || '');
    await Promise.all([
      db.collection('teachers_photos').updateOne(
        { teacherName: teacherName.trim() },
        { $set: { teacherName: teacherName.trim(), photoUrl: cleanUrl, section, updatedAt: new Date() } },
        { upsert: true }
      ),
      db.collection('users').updateMany(
        { $or: [{ username: teacherName.trim() }, { tableTeacherName: teacherName.trim() }] },
        { $set: { photoUrl: cleanUrl } }
      )
    ]);

    invalidateTeachersPhotosCache();
    res.status(200).json({ success: true, message: `Photo enregistrée pour ${teacherName}.`, photoUrl: cleanUrl });
  } catch (error) {
    console.error('Erreur POST /api/teachers-photos:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/my-teacher-photo', async (req, res) => {
  try {
    const { username, photoUrl, section = 'garcons' } = req.body;
    if (!username) {
      return res.status(400).json({ success: false, message: 'Nom d\'utilisateur requis.' });
    }
    const db = await connectToDatabase();
    const cleanUrl = formatDriveImageUrl(photoUrl || '');
    
    await Promise.all([
      db.collection('teachers_photos').updateOne(
        { teacherName: username.trim() },
        { $set: { teacherName: username.trim(), photoUrl: cleanUrl, section, updatedAt: new Date() } },
        { upsert: true }
      ),
      db.collection('users').updateMany(
        { $or: [{ username: username.trim() }, { tableTeacherName: username.trim() }] },
        { $set: { photoUrl: cleanUrl } }
      )
    ]);

    invalidateTeachersPhotosCache();
    res.status(200).json({ success: true, message: 'Votre photo a été mise à jour.', photoUrl: cleanUrl });
  } catch (error) {
    console.error('Erreur POST /api/my-teacher-photo:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// GESTION ET CONFIGURATION DES SEMAINES ET DATES DU CALENDRIER SCOLAIRE
// ============================================================================

let _weeksConfigMemoryCache = { data: null, expiresAt: 0 };
function invalidateWeeksConfigCache() {
  _weeksConfigMemoryCache = { data: null, expiresAt: 0 };
}

async function loadWeeksConfigurationFromDb(db, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && _weeksConfigMemoryCache.data && now < _weeksConfigMemoryCache.expiresAt) {
    return _weeksConfigMemoryCache.data;
  }
  try {
    const configDoc = await db.collection('settings').findOne({ _id: 'weeks_configuration' });
    const sectionsConfig = {};
    for (const sec of SCHOOL_SECTIONS) {
      sectionsConfig[sec] = {};
      for (const [wNum, wData] of Object.entries(defaultWeeksConfig)) {
        sectionsConfig[sec][wNum] = { ...wData };
      }
    }

    if (configDoc) {
      if (configDoc.sections && typeof configDoc.sections === 'object') {
        for (const sec of SCHOOL_SECTIONS) {
          const secDoc = configDoc.sections[sec];
          if (secDoc && typeof secDoc === 'object') {
            for (const [wNum, wData] of Object.entries(secDoc)) {
              if (wData && sectionsConfig[sec][wNum]) {
                sectionsConfig[sec][wNum] = {
                  title: wData.title !== undefined ? String(wData.title).trim() : (defaultWeeksConfig[wNum]?.title || `Semaine ${wNum}`),
                  titleAr: wData.titleAr !== undefined ? String(wData.titleAr).trim() : (defaultWeeksConfig[wNum]?.titleAr || `الأسبوع ${wNum}`),
                  start: wData.start !== undefined ? String(wData.start).trim() : (defaultWeeksConfig[wNum]?.start || ''),
                  end: wData.end !== undefined ? String(wData.end).trim() : (defaultWeeksConfig[wNum]?.end || '')
                };
              }
            }
          }
        }
      } else if (configDoc.weeks && typeof configDoc.weeks === 'object') {
        // Rétrocompatibilité avec l'ancien format global mono-section
        for (const sec of SCHOOL_SECTIONS) {
          for (const [wNum, wData] of Object.entries(configDoc.weeks)) {
            if (wData && sectionsConfig[sec][wNum]) {
              sectionsConfig[sec][wNum] = {
                title: wData.title !== undefined ? String(wData.title).trim() : (defaultWeeksConfig[wNum]?.title || `Semaine ${wNum}`),
                titleAr: wData.titleAr !== undefined ? String(wData.titleAr).trim() : (defaultWeeksConfig[wNum]?.titleAr || `الأسبوع ${wNum}`),
                start: wData.start !== undefined ? String(wData.start).trim() : (defaultWeeksConfig[wNum]?.start || ''),
                end: wData.end !== undefined ? String(wData.end).trim() : (defaultWeeksConfig[wNum]?.end || '')
              };
            }
          }
        }
      }
    }

    // Synchroniser en mémoire les plages de dates par section et globales
    for (const sec of SCHOOL_SECTIONS) {
      sectionSpecificWeekDateRangesNode[sec] = sectionSpecificWeekDateRangesNode[sec] || {};
      for (const [wNum, wData] of Object.entries(sectionsConfig[sec])) {
        sectionSpecificWeekDateRangesNode[sec][wNum] = {
          start: wData.start,
          end: wData.end,
          title: wData.title,
          titleAr: wData.titleAr
        };
      }
    }
    for (const [wNum, wData] of Object.entries(sectionsConfig.garcons)) {
      specificWeekDateRangesNode[wNum] = {
        start: wData.start,
        end: wData.end,
        title: wData.title,
        titleAr: wData.titleAr
      };
    }

    const result = {
      sections: sectionsConfig,
      weeks: sectionsConfig.garcons
    };
    _weeksConfigMemoryCache = { data: result, expiresAt: Date.now() + 60 * 1000 };
    return result;
  } catch (err) {
    console.error('Erreur chargement weeks_configuration:', err);
    const fallbackSections = {};
    for (const sec of SCHOOL_SECTIONS) {
      fallbackSections[sec] = JSON.parse(JSON.stringify(defaultWeeksConfig));
    }
    return { sections: fallbackSections, weeks: defaultWeeksConfig };
  }
}

app.get(['/api/weeks-config', '/api/admin/weeks-config'], async (req, res) => {
  try {
    const db = await connectToDatabase();
    const { sections, weeks } = await loadWeeksConfigurationFromDb(db, req.query.force === 'true');
    const requestedSection = String(req.query.section || '').toLowerCase().trim();
    const activeSection = SCHOOL_SECTIONS.includes(requestedSection) ? requestedSection : 'garcons';
    const sectionWeeks = (sections && sections[activeSection]) ? sections[activeSection] : (weeks || defaultWeeksConfig);

    res.setHeader('Cache-Control', 'public, max-age=30');
    res.status(200).json({
      success: true,
      section: activeSection,
      weeks: sectionWeeks,
      sections: sections,
      defaultWeeks: defaultWeeksConfig
    });
  } catch (error) {
    console.error('Erreur GET /api/weeks-config:', error);
    const fallbackSections = {};
    for (const sec of SCHOOL_SECTIONS) {
      fallbackSections[sec] = JSON.parse(JSON.stringify(defaultWeeksConfig));
    }
    res.status(200).json({
      success: true,
      section: 'garcons',
      weeks: defaultWeeksConfig,
      sections: fallbackSections,
      defaultWeeks: defaultWeeksConfig
    });
  }
});

app.post(['/api/admin/weeks-config', '/api/weeks-config'], async (req, res) => {
  try {
    invalidateWeeksConfigCache();
    const db = await connectToDatabase();
    const {
      section: rawSection,
      week,
      title,
      titleAr,
      start,
      end,
      weeks,
      resetToDefault,
      applyToAllSections,
      copyFromSection
    } = req.body;

    const { sections: currentSections } = await loadWeeksConfigurationFromDb(db);
    let targetSection = String(rawSection || 'garcons').toLowerCase().trim();
    if (targetSection !== 'all' && !SCHOOL_SECTIONS.includes(targetSection)) {
      targetSection = 'garcons';
    }

    // 1. Réinitialisation par défaut
    if (resetToDefault) {
      const sectionsToReset = (targetSection === 'all' || applyToAllSections) ? SCHOOL_SECTIONS : [targetSection];
      for (const s of sectionsToReset) {
        currentSections[s] = JSON.parse(JSON.stringify(defaultWeeksConfig));
        for (const [wNum, wData] of Object.entries(defaultWeeksConfig)) {
          sectionSpecificWeekDateRangesNode[s][wNum] = { start: wData.start, end: wData.end };
        }
      }
      for (const [wNum, wData] of Object.entries(defaultWeeksConfig)) {
        specificWeekDateRangesNode[wNum] = { start: wData.start, end: wData.end };
      }

      await db.collection('settings').updateOne(
        { _id: 'weeks_configuration' },
        {
          $set: {
            _id: 'weeks_configuration',
            sections: currentSections,
            weeks: currentSections.garcons,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      const respSection = targetSection === 'all' ? 'garcons' : targetSection;
      return res.status(200).json({
        success: true,
        message: targetSection === 'all' || applyToAllSections
          ? 'Toutes les sections ont été réinitialisées aux dates officielles 2026/2027.'
          : `La section ${targetSection} a été réinitialisée aux dates officielles 2026/2027.`,
        section: respSection,
        weeks: currentSections[respSection],
        sections: currentSections
      });
    }

    // 2. Copier le calendrier depuis une autre section
    if (copyFromSection) {
      const srcSec = String(copyFromSection).toLowerCase().trim();
      if (SCHOOL_SECTIONS.includes(srcSec) && currentSections[srcSec]) {
        currentSections[targetSection] = JSON.parse(JSON.stringify(currentSections[srcSec]));
        for (const [wNum, wData] of Object.entries(currentSections[targetSection])) {
          sectionSpecificWeekDateRangesNode[targetSection][wNum] = { start: wData.start, end: wData.end };
        }

        await db.collection('settings').updateOne(
          { _id: 'weeks_configuration' },
          {
            $set: {
              _id: 'weeks_configuration',
              sections: currentSections,
              weeks: currentSections.garcons,
              updatedAt: new Date()
            }
          },
          { upsert: true }
        );

        return res.status(200).json({
          success: true,
          message: `Le calendrier de la section ${srcSec} a été copié vers la section ${targetSection} avec succès.`,
          section: targetSection,
          weeks: currentSections[targetSection],
          sections: currentSections
        });
      }
    }

    // 3. Mise à jour multiple (objet `weeks`)
    if (weeks && typeof weeks === 'object') {
      const targetSecs = (targetSection === 'all' || applyToAllSections) ? SCHOOL_SECTIONS : [targetSection];
      for (const s of targetSecs) {
        for (const [wNum, wData] of Object.entries(weeks)) {
          if (currentSections[s] && currentSections[s][wNum]) {
            currentSections[s][wNum] = {
              title: wData.title !== undefined ? String(wData.title).trim() : currentSections[s][wNum].title,
              titleAr: wData.titleAr !== undefined ? String(wData.titleAr).trim() : currentSections[s][wNum].titleAr,
              start: wData.start !== undefined ? String(wData.start).trim() : currentSections[s][wNum].start,
              end: wData.end !== undefined ? String(wData.end).trim() : currentSections[s][wNum].end
            };
            sectionSpecificWeekDateRangesNode[s][wNum] = {
              start: currentSections[s][wNum].start,
              end: currentSections[s][wNum].end
            };
          }
        }
      }

      await db.collection('settings').updateOne(
        { _id: 'weeks_configuration' },
        {
          $set: {
            _id: 'weeks_configuration',
            sections: currentSections,
            weeks: currentSections.garcons,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      const respSection = targetSection === 'all' ? 'garcons' : targetSection;
      return res.status(200).json({
        success: true,
        message: `Toutes les semaines ont été mises à jour avec succès pour la section ${targetSection}.`,
        section: respSection,
        weeks: currentSections[respSection],
        sections: currentSections
      });
    }

    // 4. Mise à jour d'une seule semaine (week, title, titleAr, start, end)
    if (week !== undefined && week !== null) {
      const wNum = parseInt(week, 10);
      if (isNaN(wNum) || wNum < 1 || wNum > 52) {
        return res.status(400).json({ message: 'Numéro de semaine invalide.' });
      }

      const targetSecs = (targetSection === 'all' || applyToAllSections) ? SCHOOL_SECTIONS : [targetSection];
      for (const s of targetSecs) {
        if (!currentSections[s]) currentSections[s] = JSON.parse(JSON.stringify(defaultWeeksConfig));
        currentSections[s][wNum] = {
          title: title !== undefined ? String(title).trim() : (currentSections[s][wNum]?.title || `Semaine ${wNum}`),
          titleAr: titleAr !== undefined ? String(titleAr).trim() : (currentSections[s][wNum]?.titleAr || `الأسبوع ${wNum}`),
          start: start !== undefined ? String(start).trim() : (currentSections[s][wNum]?.start || ''),
          end: end !== undefined ? String(end).trim() : (currentSections[s][wNum]?.end || '')
        };
        sectionSpecificWeekDateRangesNode[s][wNum] = {
          start: currentSections[s][wNum].start,
          end: currentSections[s][wNum].end,
          title: currentSections[s][wNum].title,
          titleAr: currentSections[s][wNum].titleAr
        };
      }

      // Synchroniser le fallback global
      specificWeekDateRangesNode[wNum] = {
        start: currentSections.garcons[wNum].start,
        end: currentSections.garcons[wNum].end,
        title: currentSections.garcons[wNum].title,
        titleAr: currentSections.garcons[wNum].titleAr
      };

      await db.collection('settings').updateOne(
        { _id: 'weeks_configuration' },
        {
          $set: {
            _id: 'weeks_configuration',
            sections: currentSections,
            weeks: currentSections.garcons,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      const respSection = targetSection === 'all' ? 'garcons' : targetSection;
      return res.status(200).json({
        success: true,
        message: `Configuration de la semaine ${wNum} mise à jour avec succès pour la section ${targetSection}.`,
        section: respSection,
        week: wNum,
        weekData: currentSections[respSection][wNum],
        weeks: currentSections[respSection],
        sections: currentSections
      });
    }

    return res.status(400).json({ message: 'Données de semaine manquantes.' });
  } catch (error) {
    console.error('Erreur POST /api/admin/weeks-config:', error);
    res.status(500).json({ message: 'Erreur serveur lors de la mise à jour des semaines.' });
  }
});

// ============================================================================
// FONCTIONS AIDES ET HOMELOG/DEVOIRS UTILS
// ============================================================================

function convertGoogleDriveUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const str = url.trim();
  if (!str) return '';
  if (str.startsWith('data:image/')) return str;

  const matchFile = str.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (matchFile && matchFile[1]) {
    return `https://drive.google.com/thumbnail?id=${matchFile[1]}&sz=w2560`;
  }

  const matchD = str.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  if (matchD && matchD[1]) {
    return `https://drive.google.com/thumbnail?id=${matchD[1]}&sz=w2560`;
  }

  const matchId = str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (matchId && matchId[1]) {
    return `https://drive.google.com/thumbnail?id=${matchId[1]}&sz=w2560`;
  }

  return str;
}

async function deleteOldPhotos(collection) {
  try {
    const threeDaysAgo = new Date();
    threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
    const result = await collection.deleteMany({ createdAt: { $lt: threeDaysAgo } });
    return result.deletedCount;
  } catch (e) {
    return 0;
  }
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

const dayNamesFr = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
function getDayNameFr(dateStr) {
  if (!dateStr) return null;
  const m = moment(dateStr);
  if (m.isValid()) {
    return dayNamesFr[m.day()];
  }
  return null;
}

const calculateDailyStar = (evaluations) => {
  if (!evaluations || evaluations.length === 0) return 0;
  const validEvals = evaluations.filter(ev => ev && ev.status !== 'Absent');
  if (validEvals.length === 0) return 0;
  const completedHomework = validEvals.filter(ev => ev.status === 'Fait').length;
  const partiallyCompleted = validEvals.filter(ev => ev.status === 'Partiellement Fait').length;
  const feasibilityRate = ((completedHomework * 1.0 + partiallyCompleted * 0.5) / validEvals.length) * 100;
  if (feasibilityRate > 70) {
    return 1;
  }
  return 0;
};

const calculateStarsLegacy = (evaluations) => {
  const evalsByDay = {};
  (evaluations || []).forEach(ev => {
    if (!ev || !ev.date) return;
    if (!evalsByDay[ev.date]) evalsByDay[ev.date] = [];
    evalsByDay[ev.date].push(ev);
  });
  let stars = 0;
  for (const date in evalsByDay) {
    const dayEvals = evalsByDay[date].filter(ev => ev.status !== 'Absent');
    if (dayEvals.length === 0) continue;
    const doneCount = dayEvals.filter(ev => ev.status === 'Fait').length;
    const partialCount = dayEvals.filter(ev => ev.status === 'Partiellement Fait').length;
    const feasibilityRate = ((doneCount * 1.0 + partialCount * 0.5) / dayEvals.length) * 100;
    if (feasibilityRate > 70) {
      stars += 1;
    }
  }
  return stars;
};

// Semaine effective pour le calcul des étoiles :
// - Dimanche à Jeudi : semaine courante (Dimanche -> Jeudi)
// - Vendredi & Samedi : semaine scolaire qui vient de se terminer (Dimanche -> Jeudi passés)
function getEffectiveStarsWeekRange(baseMoment = null) {
  const today = (baseMoment ? moment(baseMoment) : moment()).startOf('day');
  const dow = today.day(); // 0=Dim, 1=Lun, 2=Mar, 3=Mer, 4=Jeu, 5=Ven, 6=Sam
  let weekStart;
  let weekEnd;
  let isWeekendPreviousWeek = false;
  if (dow === 5) {
    weekStart = today.clone().subtract(5, 'days');
    weekEnd = today.clone().subtract(1, 'days');
    isWeekendPreviousWeek = true;
  } else if (dow === 6) {
    weekStart = today.clone().subtract(6, 'days');
    weekEnd = today.clone().subtract(2, 'days');
    isWeekendPreviousWeek = true;
  } else {
    weekStart = today.clone().day(0);
    weekEnd = today.clone().day(4);
  }
  return {
    weekStartStr: weekStart.format('YYYY-MM-DD'),
    weekEndStr: weekEnd.format('YYYY-MM-DD'),
    isWeekendPreviousWeek
  };
}

// =========================================================================
// CACHE MÉMOIRE PARTAGÉ HAUTE PERFORMANCE (ACCÉLÉRATION ESPACE PARENT / DEVOIRS / RÉSULTATS)
// =========================================================================
const sectionPlansCache = new Map();
const sectionEvalsCache = new Map();
const sectionSubTeachersCache = new Map();
const generalEvaluationsCache = new Map();
const studentsCardStatsCache = new Map();
const inFlightCachePromises = new Map();

function invalidateSectionCaches(section) {
  const sec = String(section || '').trim().toLowerCase();
  if (!sec) {
    sectionPlansCache.clear();
    sectionEvalsCache.clear();
    sectionSubTeachersCache.clear();
    generalEvaluationsCache.clear();
    studentsCardStatsCache.clear();
    return;
  }
  sectionPlansCache.delete(`plans_${sec}`);
  sectionEvalsCache.delete(`evals_${sec}`);
  sectionSubTeachersCache.delete(`subteachers_${sec}`);
  generalEvaluationsCache.delete(sec);
  studentsCardStatsCache.delete(sec);
  for (const key of Array.from(studentsCardStatsCache.keys())) {
    if (key.startsWith(`${sec}_`) || key === sec) {
      studentsCardStatsCache.delete(key);
    }
  }
}

async function runDeduplicatedCacheFetch(cacheMap, cacheKey, ttlMs, fetcher) {
  const now = Date.now();
  const cached = cacheMap.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return cached.data;
  }
  const flightKey = `${cacheKey}__${ttlMs}`;
  if (inFlightCachePromises.has(flightKey)) {
    return inFlightCachePromises.get(flightKey);
  }
  const p = Promise.resolve()
    .then(fetcher)
    .then(data => {
      if (cacheMap.size > 80) cacheMap.clear();
      cacheMap.set(cacheKey, { data, expiresAt: Date.now() + ttlMs });
      return data;
    })
    .finally(() => {
      inFlightCachePromises.delete(flightKey);
    });
  inFlightCachePromises.set(flightKey, p);
  return p;
}

async function getCachedSectionPlans(db, section) {
  return runDeduplicatedCacheFetch(sectionPlansCache, `plans_${section}`, 60 * 1000, async () => {
    let docs = await db.collection('plans').find({
      $or: [
        { section: section },
        { _id: new RegExp(`^${section}_`) },
        { _id: section }
      ]
    }).project({ _id: 1, week: 1, section: 1, data: 1 }).toArray().catch(() => []);

    if ((!docs || docs.length === 0) && section === 'maternelle') {
      docs = await db.collection('plans').find({
        $or: [
          { section: 'primaire' },
          { _id: /^primaire_/ },
          { _id: 'primaire' }
        ]
      }).project({ _id: 1, week: 1, section: 1, data: 1 }).toArray().catch(() => []);
    }
    return docs || [];
  });
}

async function getCachedSectionEvaluations(db, section) {
  return runDeduplicatedCacheFetch(sectionEvalsCache, `evals_${section}`, 45 * 1000, async () => {
    const evalSectionFilter = section === 'garcons'
      ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
      : { section: section };
    return db.collection('evaluations').find(evalSectionFilter).toArray().catch(() => []);
  });
}

async function getCachedClassSubjectTeachers(db, section) {
  return runDeduplicatedCacheFetch(sectionSubTeachersCache, `subteachers_${section}`, 120 * 1000, async () => {
    return db.collection('class_subject_teachers').find({
      $or: [{ section: section }, { section: { $exists: false } }]
    }).toArray().catch(() => []);
  });
}

// Règle des 2 semaines : Si 2 semaines (>= 14 jours ou >= 2 semaines d'écart) passent
// et qu'un devoir n'est pas évalué par l'enseignant, il est automatiquement considéré "Fait" avec 10/10 en comportement/participation.
function isHomeworkAutoValidatedAfterTwoWeeks(exactDateStr, hwWeekNum, currentWeekNum) {
  if (exactDateStr && /^\d{4}-\d{2}-\d{2}$/.test(String(exactDateStr).trim())) {
    const hwDate = new Date(String(exactDateStr).trim() + 'T00:00:00Z');
    if (!isNaN(hwDate.getTime())) {
      const now = new Date();
      const diffDays = (now.getTime() - hwDate.getTime()) / (1000 * 60 * 60 * 24);
      if (diffDays >= 14) return true;
      if (diffDays < 0) return false;
    }
  }
  const wNum = Number(hwWeekNum);
  const curW = Number(currentWeekNum);
  if (wNum > 0 && curW > 0 && (curW - wNum) >= 2) {
    return true;
  }
  return false;
}

// Génère les évaluations automatiques (Fait + 10/10 comportement & participation) pour les devoirs non évalués datant de >= 2 semaines dans la section
function buildTwoWeekAutoEvaluationsForSection(planDocs, existingEvaluations, authoritativeStudents, section) {
  const autoEvals = [];
  if (!Array.isArray(planDocs) || planDocs.length === 0 || !Array.isArray(authoritativeStudents) || authoritativeStudents.length === 0) {
    return autoEvals;
  }
  const norm = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const curWeek = typeof getCurrentWeekNumber === 'function' ? (getCurrentWeekNumber(new Date(), section) || 1) : 1;
  const secWeeksCfg = (typeof sectionSpecificWeekDateRangesNode !== 'undefined' && sectionSpecificWeekDateRangesNode[section]) || specificWeekDateRangesNode || {};

  // Pré-grouper les élèves par classe normalisée pour un accès O(1)
  const studentsByNormClass = new Map();
  authoritativeStudents.forEach(st => {
    const stClsNorm = norm(typeof normalizeStudentClass === 'function' ? normalizeStudentClass(st.class) : st.class);
    if (!studentsByNormClass.has(stClsNorm)) {
      studentsByNormClass.set(stClsNorm, []);
    }
    studentsByNormClass.get(stClsNorm).push(st);
  });

  // Indexer les évaluations existantes par (classe_norm, date, matiere_norm)
  const existingSlotSet = new Set();
  (existingEvaluations || []).forEach(ev => {
    if (!ev || !ev.class || !ev.date) return;
    const cNorm = norm(typeof normalizeStudentClass === 'function' ? normalizeStudentClass(ev.class) : ev.class);
    const rNorm = norm(ev.class);
    const mNorm = norm(ev.subject || '');
    const dStr = String(ev.date).trim();
    if (mNorm) {
      existingSlotSet.add(`${cNorm}_${dStr}_${mNorm}`);
      existingSlotSet.add(`${rNorm}_${dStr}_${mNorm}`);
    }
    existingSlotSet.add(`${cNorm}_${dStr}`);
    existingSlotSet.add(`${rNorm}_${dStr}`);
  });

  const seenHwSlots = new Set();
  planDocs.forEach(doc => {
    const wNum = parseInt(doc.week || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[1] : doc._id), 10);
    if (!wNum || isNaN(wNum)) return;
    const rawDocSec = String(doc.section || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[0] : section)).trim().toLowerCase();
    if (rawDocSec && rawDocSec !== section) return;

    const wDates = secWeeksCfg[wNum] || (specificWeekDateRangesNode && specificWeekDateRangesNode[wNum]) || {};
    const weekStartDate = wDates.start ? new Date(wDates.start + 'T00:00:00Z') : null;
    const rows = Array.isArray(doc.data) ? doc.data : [];

    rows.forEach(row => {
      if (!row || typeof row !== 'object') return;
      const rowDevoirs = String(row['Devoirs'] ?? row.devoirs ?? row[findKey(row, 'Devoirs')] ?? '').trim();
      const hasExplicitDevoir = rowDevoirs !== '' && rowDevoirs !== '-' && rowDevoirs !== '—' && rowDevoirs.toLowerCase() !== 'aucun' && rowDevoirs.toLowerCase() !== 'sans';
      if (!hasExplicitDevoir) return;

      const rowClasse = String(row['Classe'] ?? row.classe ?? row[findKey(row, 'Classe')] ?? '').trim();
      const rowMatiere = String(row['Matière'] ?? row.matiere ?? row[findKey(row, 'Matière')] ?? '').trim();
      const rowJour = String(row['Jour'] ?? row.jour ?? row[findKey(row, 'Jour')] ?? '').trim();
      if (!rowClasse || !rowMatiere) return;

      const canonCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(rowClasse) : rowClasse;
      if (section === 'maternelle' && !['PS', 'MS', 'GS'].includes(String(canonCls).toUpperCase())) return;
      if (section === 'primaire' && ['PS', 'MS', 'GS'].includes(String(canonCls).toUpperCase())) return;

      const dayName = extractDayNameFromString(rowJour) || rowJour;
      let exactDate = '';
      if (weekStartDate && dayName) {
        const dObj = getDateForDayNameNode(weekStartDate, dayName);
        if (dObj && !isNaN(dObj.getTime())) {
          exactDate = dObj.toISOString().split('T')[0];
        }
      }
      if (!exactDate && wDates.start) exactDate = wDates.start;
      if (!exactDate) return;

      if (!isHomeworkAutoValidatedAfterTwoWeeks(exactDate, wNum, curWeek)) return;

      const cNorm = norm(canonCls || rowClasse);
      const mNorm = norm(rowMatiere);
      const slotKey = `${cNorm}_${exactDate}_${mNorm}`;
      if (seenHwSlots.has(slotKey)) return;
      seenHwSlots.add(slotKey);

      if (existingSlotSet.has(slotKey) || existingSlotSet.has(`${norm(rowClasse)}_${exactDate}_${mNorm}`)) {
        return; // Déjà évalué par l'enseignant
      }

      const classStudents = studentsByNormClass.get(cNorm) || authoritativeStudents.filter(st => {
        const stClsNorm = norm(typeof normalizeStudentClass === 'function' ? normalizeStudentClass(st.class) : st.class);
        return stClsNorm === cNorm || (typeof isClassMatchServer === 'function' && isClassMatchServer(st.class, rowClasse));
      });

      classStudents.forEach(st => {
        autoEvals.push({
          studentName: st.name,
          class: st.class,
          date: exactDate,
          subject: rowMatiere,
          status: 'Fait',
          behavior: 10,
          participation: 10,
          section: section,
          isAutoValidated: true
        });
      });
    });
  });

  return autoEvals;
}

const defaultBoysStudents = {
  'PEI1': [
    { name: "Faris BAHKALI", photo: "https://lh3.googleusercontent.com/d/1IB6BKROX3TRxaIIHVVVWbB7-Ii-V8VrC", birthday: "4/2014" },
    { name: "Ibrahim TULI", photo: "https://lh3.googleusercontent.com/d/1B0QUZJhpSad5Fs3qRTugUe4oyTlUDEVu", birthday: "2/2015" }
  ],
  'PEI2': [
    { name: "Ahmed", photo: "https://lh3.googleusercontent.com/d/1cDF-yegSB2tqsWac0AoNttbi8qAALYT1", birthday: "9/2013" },
    { name: "Yasser", photo: "https://lh3.googleusercontent.com/d/1DthaZcLUhfkkxbvaTr4o4XJENIM6ZNsz", birthday: "8/2013" },
    { name: "Eyad", photo: "https://lh3.googleusercontent.com/d/1HGyWS4cC1jWWD25Ah3WcT_eIbUHqFzJ1", birthday: "4/2013" },
    { name: "Ali", photo: "https://lh3.googleusercontent.com/d/18QAEYQWVI2HgQf9Kl_8eJ91cjE-Rjg40", birthday: "4/2013" }
  ],
  'PEI3': [
    { name: "Seifeddine", photo: "https://lh3.googleusercontent.com/d/1tWdPSbtCAsTMB86WzDgqh3Xw01ahm9s6", birthday: "1/2012" },
    { name: "Mohamed", photo: "https://lh3.googleusercontent.com/d/1lB8ObGOvQDVT6FITL2y7C5TYmAGyggFn", birthday: "11/2011" },
    { name: "Wajih", photo: "https://lh3.googleusercontent.com/d/1MH6M05mQamOHevmDffVFNpSFNnxqbxs3", birthday: "6/2012" },
    { name: "Ahmad", photo: "https://lh3.googleusercontent.com/d/1zU-jBuAbYjHanzank9C1BAd00skS1Y5J", birthday: "2/2012" },
    { name: "Adam", photo: "https://lh3.googleusercontent.com/d/15I9p6VSnn1yVmPxRRbGsUkM-fsBKYOWF", birthday: "12/2012" }
  ],
  'PEI4': [
    { name: "Mohamed Younes", photo: "https://lh3.googleusercontent.com/d/1ok8M9EOY71ScKuaW0mHfKUErjKZ4wbe1", birthday: "11/2011" },
    { name: "Mohamed Amine", photo: "https://lh3.googleusercontent.com/d/1UrBw6guz0oBTUy8COGeewIs3XAK773bR", birthday: "12/2012" },
    { name: "Samir", photo: "https://lh3.googleusercontent.com/d/1NdaCH8CU0DJFHXw4D0lItP-QnCswl23b", birthday: "12/2012" },
    { name: "Abdulrahman", photo: "https://lh3.googleusercontent.com/d/1yCTO5StU2tnPY0BEynnWzUveljMIUcLE", birthday: "4/2012" },
    { name: "Youssef", photo: "https://lh3.googleusercontent.com/d/1Bygg5-PYrjjMOZdI5hAe16eZ8ltn772e", birthday: "11/2011" }
  ],
  'PEI5': [
    { name: "Rayane", photo: "", birthday: "3/2010" },
    { name: "Anis", photo: "", birthday: "5/2010" },
    { name: "Taha", photo: "", birthday: "8/2010" },
    { name: "Hamza", photo: "", birthday: "11/2010" }
  ],
  'DP1': [
    { name: "Omar", photo: "", birthday: "2/2009" },
    { name: "Karim", photo: "", birthday: "6/2009" }
  ],
  'DP2': [
    { name: "Bilal S.", photo: "", birthday: "1/2008" },
    { name: "Zaid", photo: "", birthday: "4/2008" },
    { name: "Walid", photo: "", birthday: "8/2008" }
  ]
};

const defaultGirlsStudents = {
  PEI1: [
    { name: "Fatima", photo: "", birthday: "3/2014" },
    { name: "Mariam", photo: "", birthday: "5/2014" },
    { name: "Sarah", photo: "", birthday: "8/2014" },
    { name: "Salma", photo: "", birthday: "10/2014" }
  ],
  PEI2: [
    { name: "Khadija", photo: "", birthday: "4/2013" },
    { name: "Zainab", photo: "", birthday: "7/2013" },
    { name: "Nour", photo: "", birthday: "9/2013" },
    { name: "Amina", photo: "", birthday: "11/2013" }
  ],
  PEI3: [
    { name: "Houda", photo: "", birthday: "2/2012" },
    { name: "Leila", photo: "", birthday: "5/2012" },
    { name: "Zohra", photo: "", birthday: "8/2012" },
    { name: "Aya", photo: "", birthday: "11/2012" }
  ],
  PEI4: [
    { name: "Yasmine", photo: "", birthday: "1/2011" },
    { name: "Hiba", photo: "", birthday: "6/2011" },
    { name: "Rania", photo: "", birthday: "9/2011" },
    { name: "Ines", photo: "", birthday: "12/2011" }
  ],
  PEI5: [
    { name: "Rana", photo: "", birthday: "2/2010" },
    { name: "Malak", photo: "", birthday: "4/2010" },
    { name: "Dina", photo: "", birthday: "7/2010" }
  ],
  DP1: [
    { name: "Lina", photo: "", birthday: "1/2009" },
    { name: "Kenza", photo: "", birthday: "5/2009" },
    { name: "Nouran", photo: "", birthday: "8/2009" }
  ],
  DP2: [
    { name: "Chaimae", photo: "", birthday: "3/2008" },
    { name: "Rim", photo: "", birthday: "7/2008" },
    { name: "Asma", photo: "", birthday: "10/2008" }
  ]
};

const defaultMaternelleStudents = {
  PS: [
    { name: "Adam K.", photo: "", birthday: "5/2023" },
    { name: "Lina M.", photo: "", birthday: "8/2023" },
    { name: "Zaid B.", photo: "", birthday: "2/2023" },
    { name: "Maya S.", photo: "", birthday: "11/2023" }
  ],
  MS: [
    { name: "Youssef T.", photo: "", birthday: "3/2022" },
    { name: "Nour H.", photo: "", birthday: "7/2022" },
    { name: "Kareem A.", photo: "", birthday: "10/2022" },
    { name: "Sarah B.", photo: "", birthday: "1/2022" }
  ],
  GS: [
    { name: "Ilyas R.", photo: "", birthday: "4/2021" },
    { name: "Khadija F.", photo: "", birthday: "6/2021" },
    { name: "Sami D.", photo: "", birthday: "9/2021" },
    { name: "Rania N.", photo: "", birthday: "12/2021" }
  ]
};

const defaultPrimaireStudents = {
  PP1: [
    { name: "Anas C.", photo: "", birthday: "2/2020" },
    { name: "Salma K.", photo: "", birthday: "5/2020" },
    { name: "Bilal E.", photo: "", birthday: "8/2020" },
    { name: "Aya M.", photo: "", birthday: "11/2020" }
  ],
  PP2: [
    { name: "Hamza L.", photo: "", birthday: "3/2019" },
    { name: "Mariam Z.", photo: "", birthday: "7/2019" },
    { name: "Rayane V.", photo: "", birthday: "9/2019" },
    { name: "Ines G.", photo: "", birthday: "12/2019" }
  ],
  PP3: [
    { name: "Yassine S.", photo: "", birthday: "1/2018" },
    { name: "Fatima E.", photo: "", birthday: "4/2018" },
    { name: "Tariq B.", photo: "", birthday: "8/2018" },
    { name: "Hajar D.", photo: "", birthday: "10/2018" }
  ],
  PP4: [
    { name: "Omar N.", photo: "", birthday: "2/2017" },
    { name: "Zineb B.", photo: "", birthday: "6/2017" },
    { name: "Mehdi T.", photo: "", birthday: "9/2017" },
    { name: "Imane L.", photo: "", birthday: "11/2017" }
  ],
  PP5: [
    { name: "Walid K.", photo: "", birthday: "3/2016" },
    { name: "Manal R.", photo: "", birthday: "5/2016" },
    { name: "Ilyas H.", photo: "", birthday: "8/2016" },
    { name: "Soukaina A.", photo: "", birthday: "12/2016" }
  ]
};

// ============================================================================
// API GESTION DES ÉLÈVES (ADMIN)
// ============================================================================

// Cache mémoire pour optimiser la réactivité
const studentsMemoryCache = new Map();

function invalidateStudentsCache(section) {
  if (section) {
    for (const key of studentsMemoryCache.keys()) {
      if (key.startsWith(section)) {
        studentsMemoryCache.delete(key);
      }
    }
  } else {
    studentsMemoryCache.clear();
  }
}

function normalizeStudentClass(cls) {
  if (!cls) return '';
  const str = String(cls).trim();
  const match = str.match(/\b(PEI[1-5]|DP[1-2]|PP[1-5]|PS|MS|GS)\b/i);
  if (match) return match[1].toUpperCase();
  const arabicMap = {
    'الروضة الصغرى': 'PS', 'الروضة المتوسطة': 'MS', 'الروضة الكبرى': 'GS',
    'الابتدائي الأول': 'PP1', 'الابتدائي الثاني': 'PP2', 'الابتدائي الثالث': 'PP3',
    'الابتدائي الرابع': 'PP4', 'الابتدائي الخامس': 'PP5',
    'السادس': 'PEI1', 'الاول متوسط': 'PEI2', 'الثاني متوسط': 'PEI3',
    'الثالث متوسط': 'PEI4', 'الأول ثانوي': 'PEI5', 'الاول ثانوي': 'PEI5',
    'الثاني ثانوي': 'DP1', 'الثالث ثانوي': 'DP2'
  };
  for (const [ar, code] of Object.entries(arabicMap)) {
    if (str.includes(ar)) return code;
  }
  return str.replace(/\s*(garçons|garcons|filles|primaire)\s*/gi, '').trim();
}

function normalizeStudentName(str) {
  if (!str) return '';
  let s = String(str).trim();
  // Suppression des voyelles arabes (Harakat) et Tatweel
  s = s.replace(/[\u064B-\u0652\u0640]/g, '');
  // Normalisation des variantes d'Alif et lettres arabes courantes
  s = s.replace(/[أإآٱ]/g, 'ا');
  s = s.replace(/ى/g, 'ي');
  s = s.replace(/ة/g, 'ه');
  s = s.replace(/ؤ/g, 'و');
  s = s.replace(/ئ/g, 'ي');
  // Normalisation latine (suppression des accents, cédilles, trémas)
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // Minuscule et espaces compressés
  return s.toLowerCase().replace(/\s+/g, ' ');
}

// Récupère la liste officielle des élèves enregistrés par l'administrateur pour une section
async function getAuthoritativeStudents(db, section = 'garcons') {
  try {
    const authCacheKey = `${section}___auth_list`;
    if (studentsMemoryCache.has(authCacheKey)) {
      const cached = studentsMemoryCache.get(authCacheKey);
      if (Array.isArray(cached)) return cached;
    }

    const deletedDocs = await db.collection('deleted_students').find({ section }).toArray();
    const deletedSet = new Set(deletedDocs.map(d => normalizeStudentName(d.name)));

    const rawStudents = await db.collection('students').find({ section }).toArray();
    const studentMap = new Map();

    for (const st of rawStudents) {
      const cleanName = (st.name || '').trim();
      if (!cleanName) continue;
      const norm = normalizeStudentName(cleanName);
      if (deletedSet.has(norm)) continue;

      const key = `${st.section || section}_${norm}`;
      const existing = studentMap.get(key);
      const isNewer = !existing || (st.updatedAt && (!existing.updatedAt || new Date(st.updatedAt) >= new Date(existing.updatedAt)));
      if (isNewer) {
        studentMap.set(key, {
          _id: st._id,
          name: cleanName,
          class: normalizeStudentClass(st.class) || (st.class || '').trim(),
          section: st.section || section,
          photo: st.photo || '',
          birthday: st.birthday || '',
          updatedAt: st.updatedAt || st.createdAt
        });
      }
    }

    const list = Array.from(studentMap.values());
    list.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'fr', { sensitivity: 'base', numeric: true }));
    studentsMemoryCache.set(authCacheKey, list);
    setTimeout(() => studentsMemoryCache.delete(authCacheKey), 30 * 1000);
    return list;
  } catch (err) {
    console.warn('Note getAuthoritativeStudents:', err.message);
    return [];
  }
}

// Fait correspondre un nom brut (d'une évaluation) à l'élève officiel enregistré par l'admin
function matchAdminStudent(rawName, rawClass, authoritativeList) {
  if (!rawName || !authoritativeList || authoritativeList.length === 0) return null;
  const targetNorm = normalizeStudentName(rawName);
  const targetClassNorm = (normalizeStudentClass(rawClass) || (rawClass || '').trim()).toUpperCase();

  // 1. Correspondance exacte sur nom + classe
  let found = authoritativeList.find(s => s.name.trim() === String(rawName).trim() && String(s.class).toUpperCase() === targetClassNorm);
  if (found) return found;

  // 2. Correspondance nom normalisé dans la même classe
  found = authoritativeList.find(s => normalizeStudentName(s.name) === targetNorm && String(s.class).toUpperCase() === targetClassNorm);
  if (found) return found;

  // 3. Correspondance nom normalisé dans toute la section (élève ayant changé de classe)
  found = authoritativeList.find(s => normalizeStudentName(s.name) === targetNorm);
  if (found) return found;

  // 4. Sous-chaîne / inclusion dans la même classe (si longueur >= 3)
  if (targetNorm.length >= 3) {
    found = authoritativeList.find(s => {
      const sNorm = normalizeStudentName(s.name);
      return String(s.class).toUpperCase() === targetClassNorm && (sNorm.includes(targetNorm) || targetNorm.includes(sNorm));
    });
    if (found) return found;

    // 5. Sous-chaîne dans toute la section
    found = authoritativeList.find(s => {
      const sNorm = normalizeStudentName(s.name);
      return sNorm.includes(targetNorm) || targetNorm.includes(sNorm);
    });
    if (found) return found;
  }

  return null;
}

// Harmonisation automatique des évaluations et étoiles existantes vers les noms officiels admin
async function harmonizeEvaluationsForSection(db, section = 'garcons') {
  try {
    const authoritativeList = await getAuthoritativeStudents(db, section);
    if (!authoritativeList || authoritativeList.length === 0) return;

    // 1. Harmoniser la collection evaluations
    const evalQuery = section ? { $or: [{ section }, { section: { $exists: false } }] } : {};
    const evaluations = await db.collection('evaluations').find(evalQuery).toArray();

    for (const ev of evaluations) {
      const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
      if (matched) {
        const needsNameFix = (ev.studentName !== matched.name);
        const needsClassFix = (ev.class !== matched.class);
        if (needsNameFix || needsClassFix) {
          await db.collection('evaluations').updateOne(
            { _id: ev._id },
            { $set: { studentName: matched.name, class: matched.class, section: matched.section } }
          );
        }
      }
    }

    // 2. Harmoniser la collection daily_stars
    const starsQuery = section ? { $or: [{ section }, { section: { $exists: false } }] } : {};
    const stars = await db.collection('daily_stars').find(starsQuery).toArray();

    for (const st of stars) {
      const matched = matchAdminStudent(st.studentName, st.className || st.class, authoritativeList);
      if (matched) {
        const needsNameFix = (st.studentName !== matched.name);
        const needsClassFix = ((st.className || st.class) !== matched.class);
        if (needsNameFix || needsClassFix) {
          await db.collection('daily_stars').updateOne(
            { _id: st._id },
            { $set: { studentName: matched.name, className: matched.class, class: matched.class, section: matched.section } }
          );
        }
      }
    }
  } catch (err) {
    console.warn('Note harmonizeEvaluationsForSection:', err.message);
  }
}

// Harmonisation initiale au démarrage du serveur (désactivée au scope global sur Cloudflare Workers)
if (!IS_CLOUDFLARE_WORKER) {
setTimeout(async () => {
  try {
    const db = await connectToDatabase();
    const matClasses = ['PS', 'MS', 'GS', 'ps', 'ms', 'gs'];
    await db.collection('students').updateMany(
      { section: 'primaire', class: { $in: matClasses } },
      { $set: { section: 'maternelle', updatedAt: new Date() } }
    );
    await db.collection('evaluations').updateMany(
      { section: 'primaire', class: { $in: matClasses } },
      { $set: { section: 'maternelle' } }
    );
    await db.collection('daily_stars').updateMany(
      { section: 'primaire', $or: [
        { class: { $in: matClasses } },
        { className: { $in: matClasses } }
      ]},
      { $set: { section: 'maternelle' } }
    );
    await db.collection('homework').updateMany(
      { section: 'primaire', class: { $in: matClasses } },
      { $set: { section: 'maternelle' } }
    );
    await db.collection('deleted_students').updateMany(
      { section: 'primaire', class: { $in: matClasses } },
      { $set: { section: 'maternelle' } }
    );

    await Promise.all([
      harmonizeEvaluationsForSection(db, 'garcons'),
      harmonizeEvaluationsForSection(db, 'filles'),
      harmonizeEvaluationsForSection(db, 'primaire'),
      harmonizeEvaluationsForSection(db, 'maternelle')
    ]);
  } catch (e) {
    console.warn('Note harmonisation initiale:', e.message);
  }
}, 2000);
}

async function handleGetStudentsList(req, res) {
  try {
    let section = req.query.section || 'garcons';
    const targetClass = req.query.class || req.query.classe;
    const canonicalClass = normalizeStudentClass(targetClass);

    // Auto-détection de la section si spécifiée dans la classe
    if (targetClass && typeof targetClass === 'string') {
      const lower = targetClass.toLowerCase();
      const canonLower = (canonicalClass || '').toLowerCase();
      if (lower.includes('garçon') || lower.includes('garcon')) section = 'garcons';
      else if (lower.includes('fille')) section = 'filles';
      else if (lower.includes('maternelle') || ['ps', 'ms', 'gs'].includes(canonLower) || (typeof isMaternelleClassServer === 'function' && isMaternelleClassServer(targetClass))) {
        section = 'maternelle';
      }
      else if (lower.includes('primaire') || ['pp1', 'pp2', 'pp3', 'pp4', 'pp5'].includes(canonLower)) {
        section = 'primaire';
      }
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const bypassCache = req.query.force === 'true';
    const cacheKey = `${section}_${canonicalClass || targetClass || 'all'}`;
    const nowMs = Date.now();

    if (!bypassCache && studentsMemoryCache.has(cacheKey)) {
      const entry = studentsMemoryCache.get(cacheKey);
      if (entry && Array.isArray(entry.data) && nowMs < entry.expiresAt) {
        return res.status(200).json(entry.data);
      }
      if (Array.isArray(entry)) {
        return res.status(200).json(entry);
      }
      studentsMemoryCache.delete(cacheKey);
    }

    const db = await connectToDatabase();

    // Requêtes indépendantes en parallèle pour réduire la latence
    const [deletedDocs, initCheck, rawStudentsInitial] = await Promise.all([
      db.collection('deleted_students').find({ section: section }).toArray(),
      db.collection('settings').findOne({ _id: `students_init_${section}` }),
      db.collection('students').find({ section: section }).toArray()
    ]);

    const deletedNamesSet = new Set(deletedDocs.map(d => (d.name || '').trim().toLowerCase()));
    let rawStudents = rawStudentsInitial;

    // Auto-seeding initial UNIQUEMENT si la section n'a jamais été initialisée
    if (!initCheck && rawStudents.length === 0) {
      const seedDict = section === 'filles' ? defaultGirlsStudents : (section === 'maternelle' ? defaultMaternelleStudents : (section === 'primaire' ? defaultPrimaireStudents : defaultBoysStudents));
      const seedOps = [];
      const nowDate = new Date();
      for (const [cls, list] of Object.entries(seedDict)) {
        for (const s of list) {
          const cleanSName = (s.name || '').trim();
          if (deletedNamesSet.has(cleanSName.toLowerCase())) continue;
          const studentObj = {
            _id: `${section}_${cls}_${cleanSName}`,
            name: cleanSName,
            photo: s.photo || '',
            birthday: s.birthday || '',
            class: cls,
            section: section,
            createdAt: nowDate,
            updatedAt: nowDate
          };
          seedOps.push({
            updateOne: {
              filter: { _id: studentObj._id },
              update: { $set: studentObj },
              upsert: true
            }
          });
        }
      }
      if (seedOps.length > 0) {
        await db.collection('students').bulkWrite(seedOps);
      }
      await db.collection('settings').updateOne(
        { _id: `students_init_${section}` },
        { $set: { _id: `students_init_${section}`, initializedAt: nowDate } },
        { upsert: true }
      );
      rawStudents = await db.collection('students').find({ section: section }).toArray();
    }

    // Filtrer les élèves supprimés et dédupliquer par nom propre à l'échelle de la section
    const studentMap = new Map();
    for (const st of rawStudents) {
      const normName = (st.name || '').trim();
      if (!normName) continue;
      if (deletedNamesSet.has(normName.toLowerCase())) continue;

      const key = `${st.section || section}_${normName.toLowerCase()}`;
      const existing = studentMap.get(key);
      const isNewer = !existing || (st.updatedAt && (!existing.updatedAt || new Date(st.updatedAt) >= new Date(existing.updatedAt)));

      if (isNewer) {
        studentMap.set(key, {
          _id: st._id,
          name: normName,
          photo: st.photo || '',
          birthday: st.birthday || '',
          class: st.class || '',
          section: st.section || section,
          parentName: st.parentName || '',
          parentPhone: st.parentPhone || '',
          createdAt: st.createdAt || new Date(),
          updatedAt: st.updatedAt || new Date()
        });
      }
    }

    let finalStudents = Array.from(studentMap.values());

    // Si on cherche une classe spécifique, filtrer la liste dédupliquée
    if (targetClass && targetClass !== 'all') {
      finalStudents = finalStudents.filter(s => {
        const stCanonical = normalizeStudentClass(s.class);
        return stCanonical === canonicalClass || s.class === targetClass;
      });
    }

    // Tri alphabétique parfait et stable par nom de l'élève (insensible à la casse et accents)
    finalStudents.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'fr', { sensitivity: 'base', numeric: true }));

    // Mise en cache mémoire avec expiration timestamp (sans fuite de setTimeout)
    studentsMemoryCache.set(cacheKey, { data: finalStudents, expiresAt: nowMs + 45 * 1000 });

    res.status(200).json(finalStudents);
  } catch (error) {
    console.error('Erreur GET /api/admin/students:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
}

app.get('/api/admin/students', handleGetStudentsList);
app.get('/api/students', handleGetStudentsList);

app.post('/api/admin/students', async (req, res) => {
  try {
    const { id, name, originalName, oldName, photo, birthday, class: className, section = 'garcons' } = req.body;
    if (!name || !className || className === 'all') {
      return res.status(400).json({ success: false, message: 'Le nom et une classe valide sont requis.' });
    }
    const db = await connectToDatabase();
    const cleanName = name.trim();
    const cleanOldName = (originalName || oldName || '').trim();
    const cleanClass = normalizeStudentClass(className) || className.trim();
    const studentId = `${section}_${cleanClass}_${cleanName}`;
    const formattedPhoto = convertGoogleDriveUrl(photo || '');

    // Identifier l'ancien élève avant modification éventuelle (par id, originalName ou nom actuel)
    let prevStudent = null;
    if (id) {
      prevStudent = await db.collection('students').findOne({ _id: id });
      if (!prevStudent) {
        try {
          const { ObjectId } = require('mongodb');
          if (ObjectId.isValid(id)) {
            prevStudent = await db.collection('students').findOne({ _id: new ObjectId(id) });
          }
        } catch (e) {}
      }
    }
    if (!prevStudent && cleanOldName) {
      prevStudent = await db.collection('students').findOne({
        name: { $regex: new RegExp(`^${cleanOldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }
    if (!prevStudent && studentId) {
      prevStudent = await db.collection('students').findOne({ _id: studentId });
    }
    if (!prevStudent) {
      prevStudent = await db.collection('students').findOne({
        name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }

    const prevName = cleanOldName || (prevStudent ? (prevStudent.name || '').trim() : '');
    const prevId = prevStudent ? prevStudent._id : id;

    // 1. Retirer immédiatement des élèves supprimés si présent (nouveau nom et ancien nom)
    const namesToUnblock = [cleanName];
    if (prevName && prevName.toLowerCase() !== cleanName.toLowerCase()) {
      namesToUnblock.push(prevName);
    }
    for (const n of namesToUnblock) {
      await db.collection('deleted_students').deleteMany({
        name: { $regex: new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }

    // 2. Si l'identifiant ou le nom a changé, supprimer l'ancien enregistrement pour éviter tout doublon
    if (prevId && String(prevId) !== String(studentId)) {
      await db.collection('students').deleteOne({ _id: prevId });
    }
    if (prevName && prevName.toLowerCase() !== cleanName.toLowerCase()) {
      await db.collection('students').deleteMany({
        name: { $regex: new RegExp(`^${prevName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }

    // 3. Nettoyer les doublons potentiels de cet élève dans cette section
    await db.collection('students').deleteMany({
      _id: { $ne: studentId },
      name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      section: section
    });

    const studentData = {
      _id: studentId,
      name: cleanName,
      photo: formattedPhoto !== '' ? formattedPhoto : (photo === '' ? '' : (prevStudent?.photo || '')),
      birthday: birthday !== undefined ? (birthday || '').trim() : (prevStudent?.birthday || ''),
      class: cleanClass,
      section: section,
      createdAt: prevStudent?.createdAt || new Date(),
      updatedAt: new Date()
    };

    await db.collection('students').updateOne(
      { _id: studentId },
      { $set: studentData },
      { upsert: true }
    );

    // 4. Si le nom ou la classe a été modifié, propager vers TOUTES les collections de suivi sans perdre aucune donnée
    if (prevName) {
      try {
        const nameRegex = { $regex: new RegExp(`^${prevName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
        const sectionOrMissing = { $or: [{ section: section }, { section: { $exists: false } }] };

        if (prevName.toLowerCase() !== cleanName.toLowerCase() || (prevStudent && prevStudent.class !== cleanClass)) {
          await db.collection('evaluations').updateMany(
            { studentName: nameRegex, ...sectionOrMissing },
            { $set: { studentName: cleanName, class: cleanClass, section: section } }
          );
          await db.collection('daily_stars').updateMany(
            { studentName: nameRegex, ...sectionOrMissing },
            { $set: { studentName: cleanName, class: cleanClass, className: cleanClass, section: section } }
          );
          await db.collection('teacher_messages').updateMany(
            { studentName: nameRegex, ...sectionOrMissing },
            { $set: { studentName: cleanName, studentClass: cleanClass } }
          );
        }

        // Mettre à jour l'élève de la semaine s'il correspondait à cet élève (nom et/ou photo)
        const sotwUpdate = {
          name: cleanName,
          studentName: cleanName,
          class: cleanClass,
          className: cleanClass
        };
        if (studentData.photo) {
          sotwUpdate.photo = studentData.photo;
          sotwUpdate.photoUrl = studentData.photo;
        }
        await db.collection('students_of_the_week').updateMany(
          { $or: [{ studentName: nameRegex }, { name: nameRegex }], section: section },
          { $set: sotwUpdate }
        );
      } catch (propErr) {
        console.warn('Note propagation renommage/modification élève:', propErr.message);
      }
    }

    // Harmonisation automatique en arrière-plan
    harmonizeEvaluationsForSection(db, section).catch(e => console.warn(e.message));

    invalidateStudentsCache();

    res.status(200).json({
      success: true,
      message: prevName && prevName !== cleanName
        ? `Élève '${prevName}' renommé en '${cleanName}' avec conservation intégrale de son suivi.`
        : `Élève '${cleanName}' mis à jour avec succès (suivi conservé).`,
      student: studentData,
      previousName: prevName
    });
  } catch (error) {
    console.error('Erreur POST /api/admin/students:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur lors de l\'enregistrement de l\'élève.' });
  }
});

app.delete('/api/admin/students', async (req, res) => {
  try {
    const { id, name, class: className, section = 'garcons' } = req.body;
    const db = await connectToDatabase();
    const cleanName = (name || '').trim();

    // 1. Enregistrer dans la table des suppressions (tombstone) pour empêcher toute réapparition
    if (cleanName) {
      const tombstoneId = `${section}_${cleanName.toLowerCase()}`;
      await db.collection('deleted_students').updateOne(
        { _id: tombstoneId },
        { $set: { _id: tombstoneId, name: cleanName, section: section, deletedAt: new Date() } },
        { upsert: true }
      );
    }

    // 2. Supprimer de la collection students par ID exact
    if (id) {
      await db.collection('students').deleteOne({ _id: id });
      try {
        const { ObjectId } = require('mongodb');
        if (ObjectId.isValid(id)) {
          await db.collection('students').deleteOne({ _id: new ObjectId(id) });
        }
      } catch (e) {}
    }

    // 3. Supprimer tout enregistrement portant ce nom dans cette section
    if (cleanName) {
      await db.collection('students').deleteMany({
        name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }

    invalidateStudentsCache();

    res.status(200).json({ success: true, message: `Élève '${cleanName || id}' supprimé avec succès et retiré définitivement.` });
  } catch (error) {
    console.error('Erreur DELETE /api/admin/students:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur lors de la suppression.' });
  }
});

app.post('/api/admin/students/move', async (req, res) => {
  try {
    const { studentId, oldClass, newClass, name, studentName, section = 'garcons' } = req.body;
    if (!newClass) {
      return res.status(400).json({ success: false, error: 'La nouvelle classe est obligatoire.' });
    }
    const db = await connectToDatabase();
    const targetName = (name || studentName || '').trim();
    const cleanNewClass = normalizeStudentClass(newClass) || newClass.trim();

    let student = null;

    // 1. Chercher par ID direct
    if (studentId) {
      student = await db.collection('students').findOne({ _id: studentId });
      if (!student) {
        try {
          const { ObjectId } = require('mongodb');
          if (ObjectId.isValid(studentId)) {
            student = await db.collection('students').findOne({ _id: new ObjectId(studentId) });
          }
        } catch (e) {}
      }
    }

    // 2. Chercher par nom et ancienne classe
    if (!student && targetName && oldClass) {
      student = await db.collection('students').findOne({
        name: { $regex: new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        class: oldClass,
        section: section
      });
    }

    // 3. Chercher par nom et section
    if (!student && targetName) {
      student = await db.collection('students').findOne({
        name: { $regex: new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        section: section
      });
    }

    // 4. Si l'élève n'était pas encore en base mais dans les dictionnaires par défaut
    if (!student && targetName) {
      const allDicts = [defaultBoysStudents, defaultGirlsStudents, defaultPrimaireStudents, defaultMaternelleStudents];
      for (const dict of allDicts) {
        for (const [cls, list] of Object.entries(dict)) {
          const match = list.find(s => s.name.trim().toLowerCase() === targetName.toLowerCase());
          if (match) {
            student = {
              _id: `${section}_${cls}_${match.name}`,
              name: match.name,
              photo: match.photo || '',
              birthday: match.birthday || '',
              class: cls,
              section: section,
              createdAt: new Date()
            };
            break;
          }
        }
        if (student) break;
      }
    }

    if (!student) {
      return res.status(404).json({ success: false, error: "Élève introuvable." });
    }

    const currentOldClass = student.class || oldClass;
    const finalStudentName = (student.name || targetName).trim();
    const currentSection = student.section || section;
    const oldId = student._id;
    const newId = `${currentSection}_${cleanNewClass}_${finalStudentName}`;

    // 1. Supprimer complètement l'ancien document par son ID
    if (oldId) {
      await db.collection('students').deleteOne({ _id: oldId });
    }

    // 2. Supprimer TOUS les documents de cet élève dans cette section (pour éliminer tout doublon d'ancienne classe)
    await db.collection('students').deleteMany({
      name: { $regex: new RegExp(`^${finalStudentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      section: currentSection
    });

    // 3. Retirer également de la table des supprimés s'il y figurait
    await db.collection('deleted_students').deleteMany({
      name: { $regex: new RegExp(`^${finalStudentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      section: currentSection
    });

    // 4. Créer le document avec la NOUVELLE classe
    const updatedStudent = {
      _id: newId,
      name: finalStudentName,
      photo: student.photo || '',
      birthday: student.birthday || '',
      class: cleanNewClass,
      section: currentSection,
      createdAt: student.createdAt || new Date(),
      updatedAt: new Date()
    };

    await db.collection('students').updateOne(
      { _id: newId },
      { $set: updatedStudent },
      { upsert: true }
    );

    // 5. Mettre à jour les évaluations associées à l'élève vers la nouvelle classe
    try {
      const nameRegex = { $regex: new RegExp(`^${finalStudentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
      await db.collection('evaluations').updateMany(
        { studentName: nameRegex, section: currentSection },
        { $set: { class: cleanNewClass } }
      );
    } catch (evalErr) {
      console.warn('Note mise à jour evaluations:', evalErr.message);
    }

    // 6. Mettre à jour les étoiles journalières si présentes
    try {
      const nameRegex = { $regex: new RegExp(`^${finalStudentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
      await db.collection('daily_stars').updateMany(
        { studentName: nameRegex, section: currentSection },
        { $set: { class: cleanNewClass, className: cleanNewClass } }
      );
    } catch (starErr) {
      console.warn('Note mise à jour daily_stars:', starErr.message);
    }

    // Harmonisation automatique en arrière-plan
    harmonizeEvaluationsForSection(db, currentSection).catch(e => console.warn(e.message));

    // 7. INVALIDER TOUS LES CACHES (Essentiel pour que l'ancienne classe n'affiche plus l'élève)
    invalidateStudentsCache();

    res.status(200).json({
      success: true,
      message: `L'élève '${finalStudentName}' a été déplacé avec succès de ${currentOldClass} vers ${cleanNewClass}.`,
      student: updatedStudent
    });
  } catch (error) {
    console.error('Erreur POST /api/admin/students/move:', error);
    res.status(500).json({ success: false, error: 'Erreur serveur lors du déplacement de l\'élève.' });
  }
});

// ============================================================================
// API PORTAIL DEVOIRS ET ÉVALUATIONS (AVEC TRANSFERT AUTOMATIQUE)
// ============================================================================

function isRowMatchingTeacherExact(rowEns, targetTeacher, tableTeacher, extraAliases = []) {
  if (!rowEns || !String(rowEns).trim()) return false;
  if (!targetTeacher) return false;

  const normEns = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tNorm = normEns(targetTeacher);
  if (!tNorm) return false;
  if (['all', 'tous', 'toutes'].includes(tNorm)) {
    return true;
  }

  const rNorm = normEns(rowEns);
  const candidates = [tNorm];
  if (tableTeacher) {
    const tn = normEns(tableTeacher);
    if (tn && !candidates.includes(tn)) candidates.push(tn);
  }
  if (Array.isArray(extraAliases)) {
    extraAliases.forEach(a => {
      const an = normEns(a);
      if (an && !candidates.includes(an)) candidates.push(an);
    });
  }

  const isMusic = (n) => n.includes('musique') || n.includes('farah') || n.includes('موسيقى');
  const isAmalArabe = (n) => (n.includes('amal') || n.includes('أمل') || n.includes('امل')) && (n.includes('arabe') || n.includes('عربي') || n.includes('عربية'));
  const isAmalSole = (n) => (n.includes('amal') || n.includes('أمل') || n.includes('امل')) && !isAmalArabe(n);

  for (const cand of candidates) {
    if (rNorm === cand) return true;
    if (isMusic(cand)) {
      if (isMusic(rNorm)) return true;
      continue;
    }
    if (isAmalArabe(cand)) {
      if (isAmalArabe(rNorm)) return true;
      continue;
    }
    if (isAmalSole(cand)) {
      if (isAmalSole(rNorm)) return true;
      continue;
    }
    if (cand.length >= 3 && rNorm.length >= 3 && (rNorm.includes(cand) || cand.includes(rNorm))) {
      return true;
    }
  }

  return false;
}

app.get('/api/teacher-homeworks', async (req, res) => {
  try {
    const { teacher, tableTeacher, section = 'garcons', week } = req.query;
    const db = await connectToDatabase();

    const cleanSectionReq = String(section || 'garcons').trim().toLowerCase();
    const isAllSections = !cleanSectionReq || ['all', 'toutes', 'tous'].includes(cleanSectionReq);
    const weekFilterNum = (week && !isNaN(parseInt(week, 10))) ? parseInt(week, 10) : null;

    // 1. Requête DB rapide et STRICTEMENT isolée sur la section active uniquement (aucun mélange entre sections)
    const planQuery = isAllSections
      ? {}
      : { $or: [{ section: cleanSectionReq }, { _id: new RegExp(`^${cleanSectionReq}_`) }, { _id: cleanSectionReq }] };

    const evalQuery = isAllSections
      ? {}
      : { section: cleanSectionReq };

    // Exécuter toutes les requêtes en parallèle pour un chargement ultra-rapide
    const [allPlanDocs, subTeacherDocs, weeksConfigDoc, photosDocs, allUsers, allEvaluations] = await Promise.all([
      readPlanDocuments(db, planQuery, ['Support', 'Objectifs', '_originalCopy']),
      db.collection('class_subject_teachers').find(isAllSections ? {} : { section: cleanSectionReq }).toArray(),
      db.collection('school_weeks_config').find({}).toArray(),
      db.collection('teachers_photos').find({}).toArray(),
      db.collection('users').find({}).toArray().catch(() => []),
      db.collection('evaluations').find(evalQuery, { projection: { class: 1, date: 1, subject: 1 } }).toArray()
    ]);

    const weeksMap = {};
    if (weeksConfigDoc && weeksConfigDoc.length > 0) {
      weeksConfigDoc.forEach(w => {
        weeksMap[w.week] = {
          title: w.title || `Semaine ${w.week}`,
          titleAr: w.titleAr || `الأسبوع ${w.week}`,
          start: w.start,
          end: w.end
        };
      });
    }

    const teachersPhotosMap = {};
    photosDocs.forEach(d => {
      if (d.teacherName && d.photoUrl) {
        teachersPhotosMap[d.teacherName.trim()] = d.photoUrl;
      }
    });

    const extraTeacherAliases = [];
    const norm = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    let targetTeacher = (teacher || '').trim();
    const isSupervisorPlaceholder = !targetTeacher || ['all', 'tous', 'toutes', 'med01', 'racha', 'admin', 'supervisor', 'superviseur'].includes(norm(targetTeacher));

    // Si l'admin ouvre sans enseignant précis, cibler le 1er enseignant de la section pour ne pas charger tous les devoirs de l'école d'un coup
    const defaultTeachersForSec = cleanSectionReq === 'filles'
      ? (typeof femaleTeachers !== 'undefined' ? femaleTeachers : [])
      : (cleanSectionReq === 'maternelle'
          ? (typeof maternelleTeachers !== 'undefined' ? maternelleTeachers : [])
          : (cleanSectionReq === 'primaire'
              ? (typeof primaireTeachers !== 'undefined' ? primaireTeachers : [])
              : (typeof maleTeachers !== 'undefined' ? maleTeachers : [])));

    if (isSupervisorPlaceholder && defaultTeachersForSec.length > 0) {
      targetTeacher = defaultTeachersForSec[0];
    }

    const tNormReq = norm(targetTeacher);
    const tableNormReq = norm(tableTeacher);

    (allUsers || []).forEach(u => {
      const uName = (u.username || '').trim();
      const uTable = (u.tableTeacherName || '').trim();
      if (u.photoUrl) {
        if (uName && !teachersPhotosMap[uName]) teachersPhotosMap[uName] = u.photoUrl;
        if (uTable && !teachersPhotosMap[uTable]) teachersPhotosMap[uTable] = u.photoUrl;
      }
      if (tNormReq || tableNormReq) {
        const uNorm = norm(uName);
        const utNorm = norm(uTable);
        if ((tNormReq && (uNorm === tNormReq || utNorm === tNormReq)) ||
            (tableNormReq && (uNorm === tableNormReq || utNorm === tableNormReq))) {
          if (uName) extraTeacherAliases.push(uName);
          if (uTable) extraTeacherAliases.push(uTable);
        }
      }
    });

    const evalMap = new Set();
    allEvaluations.forEach(ev => {
      if (ev.class && ev.date && ev.subject) {
        const canonCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(ev.class) : ev.class;
        evalMap.add(`${norm(ev.class)}_${String(ev.date).trim()}_${norm(ev.subject)}`);
        if (canonCls) evalMap.add(`${norm(canonCls)}_${String(ev.date).trim()}_${norm(ev.subject)}`);
      }
      if (ev.class && ev.date) {
        const canonCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(ev.class) : ev.class;
        evalMap.add(`${norm(ev.class)}_${String(ev.date).trim()}`);
        if (canonCls) evalMap.add(`${norm(canonCls)}_${String(ev.date).trim()}`);
      }
    });

    const teacherHws = [];
    const sectionTeachersMap = new Map();
    const seenSlotKeys = new Set();

    // Pré-remplir la liste des enseignants de la section pour le sélecteur superviseur
    defaultTeachersForSec.forEach(tName => {
      if (tName && !sectionTeachersMap.has(tName)) {
        sectionTeachersMap.set(tName, {
          name: tName,
          photoUrl: teachersPhotosMap[tName] || '',
          count: 0,
          evaluatedCount: 0
        });
      }
    });

    const resolveRowSection = (docSectionRaw, rowClasse, rowEns) => {
      const clsUpper = String(rowClasse || '').trim().toUpperCase();
      const canonCls = (typeof normalizeStudentClass === 'function' ? normalizeStudentClass(rowClasse) : clsUpper).toUpperCase();
      if (['PS', 'MS', 'GS'].includes(canonCls) || (typeof isMaternelleClassServer === 'function' && isMaternelleClassServer(rowClasse))) {
        return 'maternelle';
      }
      if (['PP1', 'PP2', 'PP3', 'PP4', 'PP5'].includes(canonCls)) {
        return 'primaire';
      }
      if (docSectionRaw && ['garcons', 'filles', 'primaire', 'maternelle'].includes(docSectionRaw)) {
        if (docSectionRaw === 'maternelle' && canonCls && !['PS', 'MS', 'GS'].includes(canonCls)) {
          return 'primaire';
        }
        return docSectionRaw;
      }
      if (rowEns) {
        const ensLower = rowEns.toLowerCase();
        if (typeof femaleTeachers !== 'undefined' && femaleTeachers.some(f => f.toLowerCase() === ensLower)) return 'filles';
        if (typeof maternelleTeachers !== 'undefined' && maternelleTeachers.some(m => m.toLowerCase() === ensLower)) return 'maternelle';
        if (typeof primaireTeachers !== 'undefined' && primaireTeachers.some(p => p.toLowerCase() === ensLower)) return 'primaire';
      }
      return 'garcons';
    };

    const sortedPlanDocs = [...allPlanDocs].sort((a, b) => {
      const wa = parseInt(a.week || (a._id && String(a._id).includes('_') ? String(a._id).split('_')[1] : a._id), 10) || 0;
      const wb = parseInt(b.week || (b._id && String(b._id).includes('_') ? String(b._id).split('_')[1] : b._id), 10) || 0;
      return wa - wb;
    });

    const teacherClassesSet = new Set();

    sortedPlanDocs.forEach(doc => {
      const wNum = parseInt(doc.week || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[1] : doc._id), 10);
      if (!wNum || isNaN(wNum)) return;
      if (weekFilterNum && wNum !== weekFilterNum) return;

      const rawDocSec = String(doc.section || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[0] : cleanSectionReq)).trim().toLowerCase();
      const rows = Array.isArray(doc.data) ? doc.data : (Array.isArray(doc.rowsData) ? doc.rowsData : []);
      if (rows.length === 0) return;

      rows.forEach(row => {
        if (!row || typeof row !== 'object') return;
        let rowEns = String(row[findKey(row, 'Enseignant')] || '').trim();
        const rowDevoirs = String(row[findKey(row, 'Devoirs')] || '').trim();
        const rowClasse = String(row[findKey(row, 'Classe')] || '').trim();
        const rowMatiere = String(row[findKey(row, 'Matière')] || '').trim();

        const effectiveSection = resolveRowSection(rawDocSec, rowClasse, rowEns);
        if (!isAllSections && effectiveSection !== cleanSectionReq) {
          return;
        }

        if (!rowEns && rowClasse && rowMatiere && subTeacherDocs.length > 0) {
          const linkedDoc = subTeacherDocs.find(d =>
            d.enseignant && d.enseignant.trim() &&
            (!d.section || d.section === effectiveSection) &&
            ((typeof isClassMatchServer === 'function' && isClassMatchServer(d.classe, rowClasse)) || d.classe === 'all' || !d.classe) &&
            (typeof isEquivalentSubjectServer === 'function' ? isEquivalentSubjectServer(d.matiere, rowMatiere) : norm(d.matiere) === norm(rowMatiere))
          );
          if (linkedDoc && linkedDoc.enseignant) {
            rowEns = linkedDoc.enseignant.trim();
          }
        }

        if (!rowEns) return;

        // Filtrer strictement les enseignants pour qu'ils appartiennent à la section active
        if (!isAllSections && typeof isTeacherAllowedInSection === 'function' && !isTeacherAllowedInSection(rowEns, effectiveSection)) {
          return;
        }

        // Comptabiliser rapidement les enseignants de la section
        if (!sectionTeachersMap.has(rowEns)) {
          sectionTeachersMap.set(rowEns, {
            name: rowEns,
            photoUrl: teachersPhotosMap[rowEns] || '',
            count: 0,
            evaluatedCount: 0
          });
        }

        // Filtrer immédiatement : chaque enseignant ne peut afficher ou évaluer QUE ses propres devoirs !
        const isMatch = isRowMatchingTeacherExact(rowEns, targetTeacher, tableTeacher, extraTeacherAliases);
        const canonRowCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(rowClasse) : rowClasse;
        if (isMatch && (canonRowCls || rowClasse)) {
          const cleanCls = String(canonRowCls || rowClasse).trim();
          if (cleanCls && cleanCls !== '—' && cleanCls !== '-') {
            teacherClassesSet.add(cleanCls);
          }
        }

        const rowLecon = String(row[findKey(row, 'Leçon')] || '').trim();
        const rowTravaux = String(row[findKey(row, 'Travaux de classe')] || '').trim();

        const hasExplicitDevoir = Boolean(
          rowDevoirs &&
          rowDevoirs !== '-' &&
          rowDevoirs !== '—' &&
          rowDevoirs.toLowerCase() !== 'aucun' &&
          rowDevoirs.toLowerCase() !== 'sans'
        );
        // L'enseignant évalue uniquement les devoirs qu'il a donnés aux élèves (déjà saisis dans la colonne des devoirs)
        if (!hasExplicitDevoir) return;

        const rowJour = String(row[findKey(row, 'Jour')] || '').trim();
        const rowPeriode = String(row[findKey(row, 'Période')] || '').trim();

        const effectiveDevoirText = rowDevoirs;

        const secWeeksCfg = (typeof sectionSpecificWeekDateRangesNode !== 'undefined' && sectionSpecificWeekDateRangesNode[effectiveSection]) || specificWeekDateRangesNode || {};
        const wDates = weeksMap[wNum] || secWeeksCfg[wNum] || (specificWeekDateRangesNode && specificWeekDateRangesNode[wNum]) || { start: '', end: '', title: `Semaine ${wNum}`, titleAr: `الأسبوع ${wNum}` };
        const weekStartDate = wDates.start ? new Date(wDates.start + 'T00:00:00Z') : null;
        const weekRangeText = (wDates.start && wDates.end) ? `${wDates.start} ➔ ${wDates.end}` : '';

        let exactDate = '';
        let formattedDateFr = '';
        const dayName = extractDayNameFromString(rowJour) || rowJour;
        if (weekStartDate && dayName) {
          const dObj = getDateForDayNameNode(weekStartDate, dayName);
          if (dObj && !isNaN(dObj.getTime())) {
            exactDate = dObj.toISOString().split('T')[0];
            formattedDateFr = formatDateFrenchNode(dObj);
          }
        }
        if (!exactDate && wDates.start) {
          exactDate = wDates.start;
        }

        const slotKey = `${effectiveSection}_${wNum}_${norm(rowClasse)}_${norm(dayName || rowJour)}_${norm(rowPeriode)}_${norm(rowMatiere)}_${norm(rowEns)}`;
        if (seenSlotKeys.has(slotKey)) return;
        seenSlotKeys.add(slotKey);

        const evalKeyFull = `${norm(rowClasse)}_${exactDate}_${norm(rowMatiere)}`;
        const evalKeyCanonFull = `${norm(canonRowCls)}_${exactDate}_${norm(rowMatiere)}`;
        const evalKeyClassDate = `${norm(rowClasse)}_${exactDate}`;
        const evalKeyCanonDate = `${norm(canonRowCls)}_${exactDate}`;
        const isManuallyEvaluated = evalMap.has(evalKeyFull) || evalMap.has(evalKeyCanonFull) || evalMap.has(evalKeyClassDate) || evalMap.has(evalKeyCanonDate);
        const curWeekForSec = typeof getCurrentWeekNumber === 'function' ? (getCurrentWeekNumber(new Date(), effectiveSection) || 1) : 1;
        const isAutoValidated = !isManuallyEvaluated && isHomeworkAutoValidatedAfterTwoWeeks(exactDate, wNum, curWeekForSec);
        const isEvaluated = isManuallyEvaluated || isAutoValidated;

        sectionTeachersMap.get(rowEns).count += 1;
        if (isEvaluated) {
          sectionTeachersMap.get(rowEns).evaluatedCount += 1;
        }

        if (!isMatch) return;

        teacherHws.push({
          week: wNum,
          section: effectiveSection,
          weekTitle: wDates.title || `Semaine ${wNum}`,
          weekTitleAr: wDates.titleAr || `الأسبوع ${wNum}`,
          weekStartDate: wDates.start || '',
          weekEndDate: wDates.end || '',
          weekRangeText: weekRangeText,
          classe: canonRowCls || rowClasse,
          rawClasse: rowClasse,
          matiere: rowMatiere || 'Matière Générale',
          jour: dayName || rowJour || 'Dimanche',
          periode: rowPeriode,
          lecon: rowLecon,
          travaux: rowTravaux,
          devoir: effectiveDevoirText,
          hasExplicitDevoir: true,
          enseignant: rowEns,
          teacherPhotoUrl: teachersPhotosMap[rowEns] || '',
          date: exactDate,
          formattedDateFr: formattedDateFr || `${dayName || rowJour} (S${wNum})`,
          isEvaluated: isEvaluated,
          isManuallyEvaluated: isManuallyEvaluated,
          isAutoValidated: isAutoValidated
        });
      });
    });

    // Compléter teacherClassesSet depuis class_subject_teachers pour cet enseignant dans cette section
    subTeacherDocs.forEach(d => {
      if (d && d.enseignant && d.classe && d.classe !== 'all') {
        if (isRowMatchingTeacherExact(d.enseignant, targetTeacher, tableTeacher, extraTeacherAliases)) {
          const c = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(d.classe) : String(d.classe).trim();
          if (c && c !== '—' && c !== '-') teacherClassesSet.add(c);
        }
      }
    });

    const fallbackSection = isAllSections ? 'garcons' : cleanSectionReq;
    const currentSchoolWeek = typeof getCurrentWeekNumber === 'function' ? (getCurrentWeekNumber(new Date(), fallbackSection) || 1) : 1;

    teacherHws.sort((a, b) => {
      if (a.week !== b.week) return a.week - b.week;
      const cComp = String(a.classe).localeCompare(String(b.classe));
      if (cComp !== 0) return cComp;
      return String(a.date || '').localeCompare(String(b.date || ''));
    });

    const sectionTeachers = Array.from(sectionTeachersMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    const teacherClasses = Array.from(teacherClassesSet).sort((a, b) => String(a).localeCompare(String(b), 'fr', { numeric: true }));

    res.status(200).json({
      success: true,
      homeworks: teacherHws,
      teacherClasses,
      currentWeek: currentSchoolWeek,
      sectionTeachers,
      currentTeacher: targetTeacher
    });
  } catch (error) {
    console.error('Erreur GET /api/teacher-homeworks:', error);
    res.status(500).json({ success: false, error: error.message, homeworks: [], teacherClasses: [], sectionTeachers: [] });
  }
});

// ============================================================================
// NOTIFICATIONS ENSEIGNANTS : DEVOIRS DES ÉLÈVES EN ATTENTE D'ÉVALUATION
// ============================================================================
// Le compteur d'évaluations n'a besoin que des séances portant un devoir.
async function readPendingHomeworkPlans(db, query) {
  const plans = db.collection('plans');
  if (db instanceof InMemoryDb || typeof plans.aggregate !== 'function') {
    return readPlanDocuments(db, query, ['Leçon', 'Travaux de classe', 'Support', 'Objectifs', '_originalCopy']);
  }
  const cursor = plans.aggregate([
    { $match: query },
    { $project: {
      week: 1, section: 1,
      data: { $filter: {
        input: { $cond: [
          { $isArray: '$data' }, '$data',
          { $cond: [{ $isArray: '$rowsData' }, '$rowsData', []] }
        ] },
        as: 'row',
        // Conserver les anciennes entêtes non canoniques pour findKey.
        cond: { $cond: [
          { $eq: [{ $type: '$row.Devoirs' }, 'string'] },
          { $not: [{ $in: [{ $toLower: { $trim: { input: '$row.Devoirs' } } }, ['', '-', '—', 'aucun', 'sans']] }] },
          true
        ] }
      } }
    } },
    { $unset: ['data.Leçon', 'data.Travaux de classe', 'data.Support', 'data.Objectifs', 'data._originalCopy'] },
    { $match: { 'data.0': { $exists: true } } }
  ]);
  if (IS_CLOUDFLARE_WORKER && typeof cursor.batchSize === 'function') cursor.batchSize(4);
  return cursor.toArray();
}

async function computePendingEvaluationsSummary(db, { teacher = '', tableTeacher = '', section = 'garcons', isAdminView = false } = {}) {
  const cleanSectionReq = String(section || 'garcons').trim().toLowerCase();
  const allowedSections = ['garcons', 'filles', 'primaire', 'maternelle', 'all'];
  const effectiveSectionReq = allowedSections.includes(cleanSectionReq) ? cleanSectionReq : 'garcons';
  const isAllSections = effectiveSectionReq === 'all';

  const planQuery = isAllSections
    ? {}
    : { $or: [{ section: effectiveSectionReq }, { _id: new RegExp(`^${effectiveSectionReq}_`) }, { _id: effectiveSectionReq }] };
  const evalQuery = isAllSections ? {} : { section: effectiveSectionReq };

  const [allPlanDocs, subTeacherDocs, weeksConfigDoc, allUsers, allEvaluations] = await Promise.all([
    readPendingHomeworkPlans(db, planQuery),
    db.collection('class_subject_teachers').find(isAllSections ? {} : { section: effectiveSectionReq }).toArray(),
    db.collection('school_weeks_config').find({}).toArray(),
    db.collection('users').find({}).toArray().catch(() => []),
    db.collection('evaluations').find(evalQuery, { projection: { class: 1, date: 1, subject: 1 } }).toArray()
  ]);

  const weeksMap = {};
  (weeksConfigDoc || []).forEach(w => {
    weeksMap[w.week] = {
      title: w.title || `Semaine ${w.week}`,
      titleAr: w.titleAr || `الأسبوع ${w.week}`,
      start: w.start,
      end: w.end
    };
  });

  const norm = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const targetTeacher = String(teacher || '').trim();
  const tableTeacherStr = String(tableTeacher || '').trim();
  const tNormReq = norm(targetTeacher);
  const tableNormReq = norm(tableTeacherStr);

  const extraTeacherAliases = [];
  (allUsers || []).forEach(u => {
    const uName = String(u.username || '').trim();
    const uTable = String(u.tableTeacherName || '').trim();
    const uNorm = norm(uName);
    const utNorm = norm(uTable);
    if ((tNormReq && (uNorm === tNormReq || utNorm === tNormReq)) ||
        (tableNormReq && (uNorm === tableNormReq || utNorm === tableNormReq))) {
      if (uName) extraTeacherAliases.push(uName);
      if (uTable) extraTeacherAliases.push(uTable);
    }
  });

  const evalMap = new Set();
  (allEvaluations || []).forEach(ev => {
    if (ev.class && ev.date && ev.subject) {
      const canonCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(ev.class) : ev.class;
      evalMap.add(`${norm(ev.class)}_${String(ev.date).trim()}_${norm(ev.subject)}`);
      if (canonCls) evalMap.add(`${norm(canonCls)}_${String(ev.date).trim()}_${norm(ev.subject)}`);
    }
    if (ev.class && ev.date) {
      const canonCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(ev.class) : ev.class;
      evalMap.add(`${norm(ev.class)}_${String(ev.date).trim()}`);
      if (canonCls) evalMap.add(`${norm(canonCls)}_${String(ev.date).trim()}`);
    }
  });

  const resolveRowSection = (docSectionRaw, rowClasse, rowEns) => {
    const clsUpper = String(rowClasse || '').trim().toUpperCase();
    const canonCls = (typeof normalizeStudentClass === 'function' ? normalizeStudentClass(rowClasse) : clsUpper).toUpperCase();
    if (['PS', 'MS', 'GS'].includes(canonCls) || (typeof isMaternelleClassServer === 'function' && isMaternelleClassServer(rowClasse))) {
      return 'maternelle';
    }
    if (['PP1', 'PP2', 'PP3', 'PP4', 'PP5'].includes(canonCls)) {
      return 'primaire';
    }
    if (docSectionRaw && ['garcons', 'filles', 'primaire', 'maternelle'].includes(docSectionRaw)) {
      if (docSectionRaw === 'maternelle' && canonCls && !['PS', 'MS', 'GS'].includes(canonCls)) {
        return 'primaire';
      }
      return docSectionRaw;
    }
    if (rowEns) {
      const ensLower = rowEns.toLowerCase();
      if (typeof femaleTeachers !== 'undefined' && femaleTeachers.some(f => f.toLowerCase() === ensLower)) return 'filles';
      if (typeof maternelleTeachers !== 'undefined' && maternelleTeachers.some(m => m.toLowerCase() === ensLower)) return 'maternelle';
      if (typeof primaireTeachers !== 'undefined' && primaireTeachers.some(p => p.toLowerCase() === ensLower)) return 'primaire';
    }
    return 'garcons';
  };

  const todayIso = new Date().toISOString().split('T')[0];
  const seenSlotKeys = new Set();
  const pendingItems = [];
  const teachersPendingMap = new Map();
  let totalCount = 0;

  (allPlanDocs || []).forEach(doc => {
    const wNum = parseInt(doc.week || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[1] : doc._id), 10);
    if (!wNum || isNaN(wNum)) return;

    const rawDocSec = String(doc.section || (doc._id && String(doc._id).includes('_') ? String(doc._id).split('_')[0] : effectiveSectionReq)).trim().toLowerCase();
    const rows = Array.isArray(doc.data) ? doc.data : (Array.isArray(doc.rowsData) ? doc.rowsData : []);
    if (rows.length === 0) return;

    rows.forEach(row => {
      if (!row || typeof row !== 'object') return;
      let rowEns = String(row[findKey(row, 'Enseignant')] || '').trim();
      const rowDevoirs = String(row[findKey(row, 'Devoirs')] || '').trim();
      const rowClasse = String(row[findKey(row, 'Classe')] || '').trim();
      const rowMatiere = String(row[findKey(row, 'Matière')] || '').trim();

      const effectiveSection = resolveRowSection(rawDocSec, rowClasse, rowEns);
      if (!isAllSections && effectiveSection !== effectiveSectionReq) return;

      if (!rowEns && rowClasse && rowMatiere && subTeacherDocs.length > 0) {
        const linkedDoc = subTeacherDocs.find(d =>
          d.enseignant && d.enseignant.trim() &&
          (!d.section || d.section === effectiveSection) &&
          ((typeof isClassMatchServer === 'function' && isClassMatchServer(d.classe, rowClasse)) || d.classe === 'all' || !d.classe) &&
          (typeof isEquivalentSubjectServer === 'function' ? isEquivalentSubjectServer(d.matiere, rowMatiere) : norm(d.matiere) === norm(rowMatiere))
        );
        if (linkedDoc && linkedDoc.enseignant) rowEns = linkedDoc.enseignant.trim();
      }
      if (!rowEns) return;

      if (!isAllSections && typeof isTeacherAllowedInSection === 'function' && !isTeacherAllowedInSection(rowEns, effectiveSection)) {
        return;
      }

      const hasExplicitDevoir = Boolean(
        rowDevoirs &&
        rowDevoirs !== '-' &&
        rowDevoirs !== '—' &&
        rowDevoirs.toLowerCase() !== 'aucun' &&
        rowDevoirs.toLowerCase() !== 'sans'
      );
      if (!hasExplicitDevoir) return;

      const rowJour = String(row[findKey(row, 'Jour')] || '').trim();
      const rowPeriode = String(row[findKey(row, 'Période')] || '').trim();
      const canonRowCls = typeof normalizeStudentClass === 'function' ? normalizeStudentClass(rowClasse) : rowClasse;

      const secWeeksCfg = (typeof sectionSpecificWeekDateRangesNode !== 'undefined' && sectionSpecificWeekDateRangesNode[effectiveSection]) || specificWeekDateRangesNode || {};
      const wDates = weeksMap[wNum] || secWeeksCfg[wNum] || (specificWeekDateRangesNode && specificWeekDateRangesNode[wNum]) || { start: '', end: '', title: `Semaine ${wNum}`, titleAr: `الأسبوع ${wNum}` };
      const weekStartDate = wDates.start ? new Date(wDates.start + 'T00:00:00Z') : null;

      let exactDate = '';
      let formattedDateFr = '';
      const dayName = extractDayNameFromString(rowJour) || rowJour;
      if (weekStartDate && dayName) {
        const dObj = getDateForDayNameNode(weekStartDate, dayName);
        if (dObj && !isNaN(dObj.getTime())) {
          exactDate = dObj.toISOString().split('T')[0];
          formattedDateFr = formatDateFrenchNode(dObj);
        }
      }
      if (!exactDate && wDates.start) exactDate = wDates.start;

      const slotKey = `${effectiveSection}_${wNum}_${norm(rowClasse)}_${norm(dayName || rowJour)}_${norm(rowPeriode)}_${norm(rowMatiere)}_${norm(rowEns)}`;
      if (seenSlotKeys.has(slotKey)) return;
      seenSlotKeys.add(slotKey);

      const curWeekForSec = typeof getCurrentWeekNumber === 'function' ? (getCurrentWeekNumber(new Date(), effectiveSection) || 1) : 1;
      // Ne notifier que pour les devoirs de la semaine actuelle ou des semaines passées (pas les devoirs futurs non encore distribués)
      if (wNum > curWeekForSec) return;
      if (exactDate && exactDate > todayIso && wNum >= curWeekForSec) {
        // Devoir planifié plus tard dans la semaine : garder uniquement si c'est aujourd'hui ou déjà passé
        return;
      }

      const evalKeyFull = `${norm(rowClasse)}_${exactDate}_${norm(rowMatiere)}`;
      const evalKeyCanonFull = `${norm(canonRowCls)}_${exactDate}_${norm(rowMatiere)}`;
      const evalKeyClassDate = `${norm(rowClasse)}_${exactDate}`;
      const evalKeyCanonDate = `${norm(canonRowCls)}_${exactDate}`;
      const isManuallyEvaluated = evalMap.has(evalKeyFull) || evalMap.has(evalKeyCanonFull) || evalMap.has(evalKeyClassDate) || evalMap.has(evalKeyCanonDate);
      const isAutoValidated = !isManuallyEvaluated && isHomeworkAutoValidatedAfterTwoWeeks(exactDate, wNum, curWeekForSec);
      const isEvaluated = isManuallyEvaluated || isAutoValidated;

      const isTeacherMatch = isAdminView
        ? true
        : isRowMatchingTeacherExact(rowEns, targetTeacher, tableTeacherStr, extraTeacherAliases);

      if (!isTeacherMatch) return;

      totalCount += 1;
      if (!isEvaluated) {
        const item = {
          week: wNum,
          section: effectiveSection,
          classe: canonRowCls || rowClasse,
          matiere: rowMatiere || 'Matière',
          jour: dayName || rowJour || 'Dimanche',
          date: exactDate,
          formattedDateFr: formattedDateFr || `${dayName || rowJour} (S${wNum})`,
          devoir: rowDevoirs,
          enseignant: rowEns
        };
        pendingItems.push(item);

        if (!teachersPendingMap.has(rowEns)) {
          teachersPendingMap.set(rowEns, { teacher: rowEns, count: 0, classes: new Set(), weeks: new Set() });
        }
        const entry = teachersPendingMap.get(rowEns);
        entry.count += 1;
        if (item.classe) entry.classes.add(item.classe);
        entry.weeks.add(wNum);
      }
    });
  });

  pendingItems.sort((a, b) => {
    if (b.week !== a.week) return b.week - a.week;
    return String(b.date || '').localeCompare(String(a.date || ''));
  });

  const teachersSummary = Array.from(teachersPendingMap.values())
    .map(entry => ({
      teacher: entry.teacher,
      count: entry.count,
      classes: Array.from(entry.classes).sort(),
      weeks: Array.from(entry.weeks).sort((a, b) => b - a)
    }))
    .sort((a, b) => b.count - a.count);

  return {
    pendingCount: pendingItems.length,
    totalCount,
    items: pendingItems.slice(0, 60),
    teachersSummary
  };
}

app.get('/api/teacher-pending-evaluations', async (req, res) => {
  try {
    const teacher = typeof req.query.teacher === 'string' ? req.query.teacher.trim() : '';
    const tableTeacher = typeof req.query.tableTeacher === 'string' ? req.query.tableTeacher.trim() : '';
    const section = typeof req.query.section === 'string' ? req.query.section.trim().toLowerCase() : 'garcons';
    const isAdminFlag = req.query.isAdmin === 'true' || teacher.toLowerCase() === 'all';

    if (!isAdminFlag && !teacher && !tableTeacher) {
      return res.status(200).json({ success: true, pendingCount: 0, totalCount: 0, items: [], teachersSummary: [] });
    }

    const db = await connectToDatabase();
    const summary = await computePendingEvaluationsSummary(db, {
      teacher,
      tableTeacher,
      section,
      isAdminView: isAdminFlag
    });

    res.status(200).json({ success: true, ...summary });
  } catch (error) {
    console.error('Erreur GET /api/teacher-pending-evaluations:', error);
    res.status(500).json({ success: false, pendingCount: 0, items: [], teachersSummary: [], message: 'Erreur serveur.' });
  }
});

app.post('/api/notify-pending-evaluations', async (req, res) => {
  try {
    const section = typeof req.body?.section === 'string' ? req.body.section.trim().toLowerCase() : 'garcons';
    const targetTeacher = typeof req.body?.teacher === 'string' ? req.body.teacher.trim() : '';

    const db = await connectToDatabase();
    const summary = await computePendingEvaluationsSummary(db, {
      teacher: targetTeacher,
      section,
      isAdminView: !targetTeacher
    });

    const teachersToNotify = summary.teachersSummary || [];
    if (teachersToNotify.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'Tous les devoirs ont déjà été évalués. Aucun rappel à envoyer.',
        notificationsSent: 0,
        totalTeachers: 0
      });
    }

    const [subsA, subsB] = await Promise.all([
      db.collection('pushSubscriptions').find({}).toArray().catch(() => []),
      db.collection('subscriptions').find({}).toArray().catch(() => [])
    ]);
    const allSubs = [...subsA, ...subsB];
    const norm = (s) => String(s || '').trim().toLowerCase();

    let notificationsSent = 0;
    const results = [];

    for (const tInfo of teachersToNotify) {
      const tNorm = norm(tInfo.teacher);
      const matchedSub = allSubs.find(sub => sub && sub.subscription && norm(sub.username) === tNorm);
      const classesStr = (tInfo.classes || []).join(', ');
      const lang = typeof getTeacherLanguage === 'function' ? getTeacherLanguage(tInfo.teacher) : 'fr';

      let title = 'Rappel : Évaluation des devoirs';
      let body = `Bonjour ${tInfo.teacher}, vous avez ${tInfo.count} devoir(s) d'élèves à évaluer (${classesStr}). Merci de compléter l'évaluation.`;
      if (lang === 'ar') {
        title = 'تذكير: تقييم واجبات الطلاب';
        body = `مرحباً ${tInfo.teacher}، لديك ${tInfo.count} واجب(ات) للطلاب بانتظار التقييم (${classesStr}). يرجى التقييم.`;
      } else if (lang === 'en') {
        title = 'Reminder: Student Homework Evaluation';
        body = `Hello ${tInfo.teacher}, you have ${tInfo.count} student homework(s) pending evaluation (${classesStr}).`;
      }

      if (matchedSub && matchedSub.subscription) {
        const payload = JSON.stringify({
          title,
          body,
          icon: '/logo-alkawthar.svg',
          badge: '/logo-alkawthar.svg',
          requireInteraction: true,
          vibrate: [200, 100, 200],
          tag: `hw-eval-reminder-${tNorm}-${Date.now()}`,
          data: {
            url: '/?tab=devoirs',
            type: 'homework-evaluation-reminder',
            teacher: tInfo.teacher,
            pendingCount: tInfo.count,
            playSound: true
          }
        });

        try {
          await webpush.sendNotification(matchedSub.subscription, payload);
          notificationsSent++;
          results.push({ teacher: tInfo.teacher, count: tInfo.count, status: 'sent' });
        } catch (err) {
          results.push({ teacher: tInfo.teacher, count: tInfo.count, status: 'error', error: err.message });
          if (err.statusCode === 410) {
            await db.collection('pushSubscriptions').deleteOne({ username: matchedSub.username }).catch(() => {});
          }
        }
      } else {
        results.push({ teacher: tInfo.teacher, count: tInfo.count, status: 'no_subscription' });
      }
    }

    res.status(200).json({
      success: true,
      message: `${notificationsSent} notification(s) push envoyée(s) sur ${teachersToNotify.length} enseignant(s) ayant des devoirs à évaluer.`,
      notificationsSent,
      totalTeachers: teachersToNotify.length,
      results
    });
  } catch (error) {
    console.error('Erreur POST /api/notify-pending-evaluations:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de l\'envoi des rappels d\'évaluation.' });
  }
});

app.get('/api/send-homework-eval-reminders', async (req, res) => {
  try {
    const section = typeof req.query.section === 'string' ? req.query.section.trim().toLowerCase() : 'all';
    req.body = { section };
    const db = await connectToDatabase();
    const summary = await computePendingEvaluationsSummary(db, { section, isAdminView: true });
    res.status(200).json({
      success: true,
      pendingCount: summary.pendingCount,
      teachersWithPending: summary.teachersSummary.length,
      teachersSummary: summary.teachersSummary
    });
  } catch (error) {
    console.error('Erreur GET /api/send-homework-eval-reminders:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
});

app.get('/api/evaluations', async (req, res) => {
  try {
    const { class: className, student: studentQueryParam, studentName: studentNameQueryParam, date: dateQuery, week, directDate, section = 'garcons' } = req.query;
    const studentName = studentQueryParam || studentNameQueryParam;
    if (!className || !dateQuery) {
      return res.status(400).json({ error: 'Classe et date sont requises.' });
    }

    const db = await connectToDatabase();

    // 1. DÉTECTION DU VENDREDI OU SAMEDI -> AFFICHER LES DEVOIRS DU JEUDI PRÉCÉDENT
    let effectiveDateQuery = dateQuery;
    let isWeekendRedirect = false;
    const qDate = new Date(dateQuery + (dateQuery.length === 10 ? 'T00:00:00Z' : ''));
    if (!isNaN(qDate.getTime())) {
      const qDay = qDate.getUTCDay(); // 0=Dimanche, 1=Lundi, 2=Mardi, 3=Mercredi, 4=Jeudi, 5=Vendredi, 6=Samedi
      if (qDay === 5) { // Vendredi -> Jeudi précédent (-1 jour)
        const prevThu = new Date(qDate);
        prevThu.setUTCDate(qDate.getUTCDate() - 1);
        effectiveDateQuery = prevThu.toISOString().split('T')[0];
        isWeekendRedirect = true;
      } else if (qDay === 6) { // Samedi -> Jeudi précédent (-2 jours)
        const prevThu = new Date(qDate);
        prevThu.setUTCDate(qDate.getUTCDate() - 2);
        effectiveDateQuery = prevThu.toISOString().split('T')[0];
        isWeekendRedirect = true;
      }
    }

    const sectionWeekConfig = (sectionSpecificWeekDateRangesNode && sectionSpecificWeekDateRangesNode[section]) || specificWeekDateRangesNode;

    // 2. EXTRACTION RAPIDE (AVEC CACHE & PROJECTION SANS PHOTOS BASE64) DES DEVOIRS DEPUIS 'plans' DE LA SECTION
    const [planDocs, subTeacherDocs] = await Promise.all([
      getCachedSectionPlans(db, section),
      getCachedClassSubjectTeachers(db, section)
    ]);

    const normClass = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const targetNormClass = normClass(className);

    // Identifier toutes les semaines qui contiennent des données ou devoirs pour cette classe
    const weeksWithHomeworks = new Set();
    const weeksWithClassData = new Set();
    planDocs.forEach(doc => {
      const wNum = Number(doc.week);
      if (!wNum || !Array.isArray(doc.data)) return;
      doc.data.forEach(row => {
        const rowClass = row[findKey(row, 'Classe')];
        if (!rowClass) return;
        const rNorm = normClass(rowClass);
        const classMatch = (rNorm === targetNormClass || rNorm.includes(targetNormClass) || targetNormClass.includes(rNorm) || (typeof isClassMatchServer === 'function' && isClassMatchServer(rowClass, className)));
        if (!classMatch) return;
        weeksWithClassData.add(wNum);
        const rowDevoirsClean = String(row[findKey(row, 'Devoirs')] || '').trim();
        const hasExplicitDevoir = rowDevoirsClean !== '' && rowDevoirsClean !== '-' && rowDevoirsClean !== '—' && rowDevoirsClean.toLowerCase() !== 'aucun' && rowDevoirsClean.toLowerCase() !== 'sans';
        if (hasExplicitDevoir) {
          weeksWithHomeworks.add(wNum);
        }
      });
    });

    const availableWeeks = Array.from(weeksWithHomeworks.size > 0 ? weeksWithHomeworks : weeksWithClassData).sort((a, b) => a - b);

    // Déterminer la semaine cible basée sur le paramètre week ou la date effective
    let targetWeekNumber = null;
    if (week && week !== 'true' && !isNaN(parseInt(week, 10))) {
      targetWeekNumber = parseInt(week, 10);
    }
    if (!targetWeekNumber && sectionWeekConfig && typeof sectionWeekConfig === 'object') {
      for (const [wStr, dates] of Object.entries(sectionWeekConfig)) {
        if (dates.start && dates.end && effectiveDateQuery >= dates.start && effectiveDateQuery <= dates.end) {
          targetWeekNumber = parseInt(wStr, 10);
          break;
        }
      }
    }
    if (!targetWeekNumber) {
      targetWeekNumber = getCurrentWeekNumber(new Date(effectiveDateQuery + 'T00:00:00Z'), section);
    }

    // Si l'utilisateur n'a pas forcé une semaine/date précise et que la semaine courante n'a aucun devoir pour cette classe,
    // basculer automatiquement sur la semaine la plus récente contenant des devoirs saisis par les enseignants
    if ((!week || week === 'true') && directDate !== 'true' && !weeksWithHomeworks.has(Number(targetWeekNumber)) && weeksWithHomeworks.size > 0) {
      const sortedHwWeeks = Array.from(weeksWithHomeworks).sort((a, b) => b - a);
      targetWeekNumber = sortedHwWeeks[0];
    }

    const targetWeekConfig = (sectionWeekConfig && sectionWeekConfig[targetWeekNumber]) || {};
    const weekStartDate = targetWeekConfig.start ? new Date(targetWeekConfig.start + 'T00:00:00Z') : null;

    // Préparer la liste des 5 jours d'école (Dimanche à Jeudi) avec leurs dates précises
    const schoolDays = [
      { day: "Dimanche", dayAr: "الأحد", offset: 0 },
      { day: "Lundi", dayAr: "الإثنين", offset: 1 },
      { day: "Mardi", dayAr: "الثلاثاء", offset: 2 },
      { day: "Mercredi", dayAr: "الأربعاء", offset: 3 },
      { day: "Jeudi", dayAr: "الخميس", offset: 4 }
    ].map(sd => {
      let dStr = '';
      if (weekStartDate && !isNaN(weekStartDate.getTime())) {
        const d = new Date(weekStartDate);
        d.setUTCDate(d.getUTCDate() + sd.offset);
        dStr = d.toISOString().split('T')[0];
      }
      return {
        day: sd.day,
        dayAr: sd.dayAr,
        date: dStr,
        count: 0
      };
    });

    // Prioriser le plan de la semaine ciblée
    let targetPlanDoc = planDocs.find(doc => Number(doc.week) === Number(targetWeekNumber));
    if (!targetPlanDoc && planDocs.length > 0) {
      targetPlanDoc = planDocs[0];
    }

    const dayNameFr = isWeekendRedirect ? "Jeudi" : getDayNameFr(effectiveDateQuery);
    const dayNameParsed = isWeekendRedirect ? "Jeudi" : (extractDayNameFromString(effectiveDateQuery) || extractDayNameFromString(dayNameFr) || dayNameFr);
    const cleanDateQuery = String(effectiveDateQuery).trim().toLowerCase();

    const homeworks = [];
    const weeklyHomeworks = [];
    const seenAssignments = new Set();
    const seenWeekly = new Set();

    // Parcourir les documents de plans de la section (en commençant par la semaine cible)
    const docsToProcess = targetPlanDoc ? [targetPlanDoc, ...planDocs.filter(d => d !== targetPlanDoc)] : planDocs;

    docsToProcess.forEach(doc => {
      if (Array.isArray(doc.data)) {
        const isTargetWeek = Number(doc.week) === Number(targetWeekNumber);
        const docWConfig = (sectionWeekConfig && sectionWeekConfig[doc.week]) || (specificWeekDateRangesNode && specificWeekDateRangesNode[doc.week]) || {};
        const docStartDate = docWConfig.start ? new Date(docWConfig.start + 'T00:00:00Z') : null;

        doc.data.forEach(row => {
          const rowClass = row[findKey(row, 'Classe')];
          const rowDay = row[findKey(row, 'Jour')];
          const rowDevoirs = row[findKey(row, 'Devoirs')];
          const rowMatiere = row[findKey(row, 'Matière')];
          const rowEnseignant = row[findKey(row, 'Enseignant')];
          const rowPeriode = row[findKey(row, 'Période')];
          const rowLecon = row[findKey(row, 'Leçon')];
          const rowTravaux = row[findKey(row, 'Travaux de classe')];
          const rowSupport = row[findKey(row, 'Support')];

          const rowDevoirsClean = String(rowDevoirs || '').trim();
          const hasExplicitDevoir = rowDevoirsClean !== '' && rowDevoirsClean !== '-' && rowDevoirsClean !== '—' && rowDevoirsClean.toLowerCase() !== 'aucun' && rowDevoirsClean.toLowerCase() !== 'sans';
          if (rowClass && hasExplicitDevoir) {
            if (section === 'maternelle' && typeof isMaternelleClassServer === 'function' && !isMaternelleClassServer(rowClass)) return;
            if (section === 'primaire' && typeof isMaternelleClassServer === 'function' && isMaternelleClassServer(rowClass)) return;
            const rNorm = normClass(rowClass);
            const classMatch = (rNorm === targetNormClass || rNorm.includes(targetNormClass) || targetNormClass.includes(rNorm) || (typeof isClassMatchServer === 'function' && isClassMatchServer(rowClass, className)));

            if (classMatch) {
              const stdDay = extractDayNameFromString(rowDay) || getDayNameFr(rowDay) || String(rowDay || '').trim();
              let exactRowDate = '';
              let formattedDateFr = '';

              if (docStartDate && stdDay) {
                const dObj = getDateForDayNameNode(docStartDate, stdDay);
                if (dObj && !isNaN(dObj.getTime())) {
                  exactRowDate = dObj.toISOString().split('T')[0];
                  formattedDateFr = formatDateFrenchNode(dObj);
                }
              }

              // Mettre à jour le compteur du jour d'école pour la semaine cible (uniquement si devoir dans colonne Devoirs)
              if (isTargetWeek && stdDay) {
                const sDayObj = schoolDays.find(sd => sd.day === stdDay || (exactRowDate && sd.date === exactRowDate));
                if (sDayObj) {
                  sDayObj.count++;
                }
              }

              // Vérifier si cette ligne correspond à la date demandée (ou au jeudi précédent en cas de vendredi/samedi)
              let matchToday = false;
              if (exactRowDate && (exactRowDate === dateQuery || exactRowDate === effectiveDateQuery)) {
                matchToday = true;
              } else if (rowDay) {
                const cleanRowDay = String(rowDay).trim().toLowerCase();
                const cleanStdDay = String(stdDay).trim().toLowerCase();
                const cleanDayQuery = String(dayNameParsed || '').trim().toLowerCase();
                if (
                  cleanRowDay === cleanDateQuery ||
                  cleanRowDay.includes(cleanDateQuery) ||
                  (isTargetWeek && cleanStdDay && cleanStdDay === cleanDayQuery) ||
                  (isTargetWeek && cleanRowDay.includes(cleanDayQuery))
                ) {
                  matchToday = true;
                }
              }

              const effectiveAssignment = rowDevoirsClean;
              const resolvedTeacher = (rowEnseignant && String(rowEnseignant).trim() && String(rowEnseignant).trim() !== '—')
                ? String(rowEnseignant).trim()
                : resolveSectionTeacher(section, rowClass, rowMatiere, rowEnseignant, subTeacherDocs);

              const hwItem = {
                week: doc.week,
                subject: rowMatiere || 'Matière',
                assignment: effectiveAssignment,
                teacher: resolvedTeacher,
                period: rowPeriode || '',
                lesson: (rowLecon && String(rowLecon).trim() !== '—') ? String(rowLecon).trim() : '',
                classWork: (rowTravaux && String(rowTravaux).trim() !== '—') ? String(rowTravaux).trim() : '',
                support: (rowSupport && String(rowSupport).trim() !== '—') ? String(rowSupport).trim() : '',
                day: stdDay || rowDay || '',
                exactDate: exactRowDate,
                formattedDateFr: formattedDateFr,
                section: section
              };

              const uniqueKey = `${doc.week}_${rowMatiere}_${effectiveAssignment}_${stdDay}`;

              if (matchToday) {
                if (!seenAssignments.has(uniqueKey)) {
                  seenAssignments.add(uniqueKey);
                  homeworks.push(hwItem);
                }
              }

              if (isTargetWeek) {
                if (!seenWeekly.has(uniqueKey)) {
                  seenWeekly.add(uniqueKey);
                  weeklyHomeworks.push(hwItem);
                }
              }
            }
          }
        });
      }
    });

    // 2. RÉCUPÉRER LES ÉVALUATIONS DÉJÀ ENREGISTRÉES (POUR LE JOUR ET TOUTE LA SEMAINE CIBLÉE, STRICTEMENT ISOLÉES PAR SECTION)
    const evalDatesSet = new Set([dateQuery, effectiveDateQuery].filter(Boolean));
    schoolDays.forEach(sd => { if (sd.date) evalDatesSet.add(sd.date); });
    homeworks.forEach(hw => { if (hw.exactDate) evalDatesSet.add(hw.exactDate); });
    weeklyHomeworks.forEach(hw => { if (hw.exactDate) evalDatesSet.add(hw.exactDate); });
    const evalDates = Array.from(evalDatesSet);

    const [authoritativeList, cachedSectionEvals] = await Promise.all([
      getAuthoritativeStudents(db, section),
      getCachedSectionEvaluations(db, section)
    ]);
    const canonicalClassName = normalizeStudentClass(className);
    const evalDatesSetLookup = new Set(evalDates);
    const targetStudentMatched = studentName ? matchAdminStudent(studentName, className, authoritativeList) : null;
    const targetStudentNorm = studentName ? (targetStudentMatched ? targetStudentMatched.name : studentName.trim()).toLowerCase() : '';

    let evaluations = (cachedSectionEvals || []).filter(ev => {
      if (!ev || !ev.date || !evalDatesSetLookup.has(ev.date)) return false;
      const evCanon = normalizeStudentClass(ev.class);
      const classOk = ev.class === className || (canonicalClassName && (ev.class === canonicalClassName || evCanon === canonicalClassName));
      if (!classOk) return false;
      if (targetStudentNorm) {
        const m = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
        const evNameNorm = (m ? m.name : (ev.studentName || '')).trim().toLowerCase();
        if (evNameNorm !== targetStudentNorm) return false;
      }
      return true;
    });

    // Harmonisation stricte des évaluations retournées avec les noms officiels enregistrés par l'admin
    evaluations = (evaluations || []).map(ev => {
      const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
      if (matched) {
        return { ...ev, studentName: matched.name, class: matched.class, section: section };
      }
      return { ...ev, section: section };
    });

    // Règle des 2 semaines : si 2 semaines passent et qu'un devoir n'est pas évalué, il est considéré Fait avec 10/10 de comportement et participation
    const curWeekNumForSection = getCurrentWeekNumber(new Date(), section);
    const classStudentsInSection = authoritativeList.filter(s => {
      const scNorm = normClass(s.class);
      return scNorm === targetNormClass || scNorm.includes(targetNormClass) || targetNormClass.includes(scNorm) || isClassMatchServer(s.class, className);
    });
    const targetStudentsForAuto = studentName
      ? classStudentsInSection.filter(s => s.name.toLowerCase() === (matchAdminStudent(studentName, className, authoritativeList)?.name || studentName.trim()).toLowerCase())
      : classStudentsInSection;

    const allHwsToCheckAuto = [...homeworks, ...weeklyHomeworks];
    allHwsToCheckAuto.forEach(hw => {
      const hwDate = hw.exactDate || effectiveDateQuery;
      if (isHomeworkAutoValidatedAfterTwoWeeks(hwDate, hw.week, curWeekNumForSection)) {
        hw.isAutoValidated = true;
        targetStudentsForAuto.forEach(st => {
          const alreadyHas = evaluations.some(ev =>
            ev.studentName && ev.studentName.toLowerCase() === st.name.toLowerCase() &&
            (!ev.date || ev.date === hwDate) &&
            isEquivalentSubjectServer(ev.subject, hw.subject)
          );
          if (!alreadyHas) {
            evaluations.push({
              date: hwDate,
              studentName: st.name,
              class: st.class || className,
              subject: hw.subject,
              status: 'Fait',
              behavior: 10,
              participation: 10,
              section: section,
              autoValidated: true,
              notes: 'Validé automatiquement (délai de 2 semaines dépassé)'
            });
          }
        });
      }
    });

    // Calcul de la faisabilité du jour et de l'étoile quotidienne (> 70% faisabilité -> 1 étoile ⭐)
    const todayEvaluationsOnly = evaluations.filter(ev => !ev.date || ev.date === dateQuery || ev.date === effectiveDateQuery);
    const activeStatusesToday = todayEvaluationsOnly.filter(ev => ev.status && ev.status !== 'Absent');
    const dailyFeasibilityRate = activeStatusesToday.length > 0
      ? Math.round(((activeStatusesToday.filter(e => e.status === 'Fait').length + activeStatusesToday.filter(e => e.status === 'Partiellement Fait').length * 0.5) / activeStatusesToday.length) * 100)
      : 0;
    const earnedDailyStar = calculateDailyStar(todayEvaluationsOnly);

    let responseData = { 
      homeworks, 
      weeklyHomeworks,
      schoolDays,
      evaluations: evaluations || [],
      dailyFeasibilityRate,
      earnedDailyStar,
      targetWeek: targetWeekNumber,
      availableWeeks,
      isWeekendRedirect,
      effectiveDate: effectiveDateQuery,
      weekStartDate: targetWeekConfig.start || '',
      weekEndDate: targetWeekConfig.end || ''
    };

    // 3. ÉVALUATIONS DE LA SEMAINE (SI SOLLICITÉES)
    if (week === 'true' && studentName) {
      responseData.weeklyEvaluations = evaluations || [];
    }

    res.status(200).json(responseData);
  } catch (error) {
    console.error('Erreur GET /api/evaluations:', error);
    res.status(500).json({ error: 'Erreur serveur', details: error.message });
  }
});

app.post('/api/evaluations', async (req, res) => {
  try {
    const { evaluations, section = 'garcons' } = req.body;
    if (!evaluations || !Array.isArray(evaluations) || evaluations.length === 0) {
      return res.status(200).json({ message: 'Aucune évaluation à enregistrer.' });
    }
    const db = await connectToDatabase();
    const authoritativeList = await getAuthoritativeStudents(db, section);

    const operations = evaluations.map(ev => {
      const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
      const finalStudentName = matched ? matched.name : (ev.studentName || '').trim();
      const finalClass = matched ? matched.class : (normalizeStudentClass(ev.class) || ev.class);
      // Note de comportement (/10) et note de participation en classe (/10) distinctes
      const behaviorVal = ev.behavior !== undefined && ev.behavior !== null && ev.behavior !== '' ? Math.min(10, Math.max(0, Number(ev.behavior))) : 10;
      const participationVal = ev.participation !== undefined && ev.participation !== null && ev.participation !== '' ? Math.min(10, Math.max(0, Number(ev.participation))) : 10;

      return {
        updateOne: {
          filter: { date: ev.date, studentName: finalStudentName, class: finalClass, subject: ev.subject, section: section },
          update: { 
            $set: { 
              ...ev, 
              studentName: finalStudentName, 
              class: finalClass, 
              behavior: behaviorVal,
              participation: participationVal,
              section: section, 
              updatedAt: new Date() 
            } 
          },
          upsert: true
        }
      };
    });
    await db.collection('evaluations').bulkWrite(operations);

    // Mettre à jour automatiquement les étoiles quotidiennes (daily_stars) pour les élèves évalués de cette section (> 70% faisabilité = 1 étoile)
    try {
      const affectedPairs = new Map();
      evaluations.forEach(ev => {
        const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
        const sName = matched ? matched.name : (ev.studentName || '').trim();
        const cName = matched ? matched.class : (normalizeStudentClass(ev.class) || ev.class);
        if (ev.date && sName && cName) {
          affectedPairs.set(`${ev.date}|||${sName}|||${cName}`, { date: ev.date, studentName: sName, className: cName });
        }
      });

      const starOps = [];
      for (const item of affectedPairs.values()) {
        const dayEvals = await db.collection('evaluations').find({
          date: item.date,
          studentName: item.studentName,
          class: item.className,
          section: section
        }).toArray();
        const earnedStar = calculateDailyStar(dayEvals);
        const validEvals = dayEvals.filter(e => e.status && e.status !== 'Absent');
        const feasibilityRate = validEvals.length > 0
          ? Math.round(((validEvals.filter(e => e.status === 'Fait').length + validEvals.filter(e => e.status === 'Partiellement Fait').length * 0.5) / validEvals.length) * 100)
          : 0;
        starOps.push({
          updateOne: {
            filter: { date: item.date, studentName: item.studentName, className: item.className, section: section },
            update: {
              $set: {
                date: item.date,
                studentName: item.studentName,
                className: item.className,
                section: section,
                earnedStar,
                feasibilityRate,
                updatedAt: new Date()
              }
            },
            upsert: true
          }
        });
      }
      if (starOps.length > 0) {
        await db.collection('daily_stars').bulkWrite(starOps);
      }
    } catch (starErr) {
      console.warn('Avertissement mise à jour daily_stars:', starErr.message);
    }

    invalidateSectionCaches(section);
    res.status(200).json({ message: 'Évaluations enregistrées avec succès.' });
  } catch (error) {
    console.error('Erreur POST /api/evaluations:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Fonction utilitaire pour sélectionner chaque dimanche les 3 élèves ayant le plus d'étoiles dans la section
async function computeTop3StudentsOfWeekForSection(db, section, authList) {
  const sectionFilter = section === 'garcons'
    ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
    : { section: section };

  const allSectionEvalsRaw = await db.collection('evaluations').find(sectionFilter).toArray();
  const planDocs = await db.collection('plans').find({
    $or: [{ section: section }, { _id: new RegExp(`^${section}_`) }, { _id: section }]
  }).toArray().catch(() => []);

  // Inclure les devoirs auto-validés après 2 semaines (Fait + 10/10)
  const allSectionEvals = buildTwoWeekAutoEvaluationsForSection(planDocs, allSectionEvalsRaw, authList, section);

  // Déterminer la fenêtre de la semaine écoulée (ou toutes les évaluations récentes si la semaine écoulée n'en a pas encore)
  const today = moment().startOf('day');
  // Si on est Dimanche (day === 0), on regarde la semaine précédente (Dimanche à Jeudi derniers), sinon la semaine courante + précédente
  const lastSunday = today.day() === 0 ? today.clone().subtract(7, 'days') : today.clone().day(0);
  const lastSundayStr = lastSunday.format('YYYY-MM-DD');

  const recentEvals = allSectionEvals.filter(ev => ev.date && ev.date >= lastSundayStr);
  const effectiveEvals = recentEvals.length > 0 ? recentEvals : allSectionEvals;

  const studentMap = new Map();
  // Initialiser avec les élèves officiels de la section
  (authList || []).forEach(st => {
    const key = `${st.class}|||${st.name}`;
    studentMap.set(key, {
      name: st.name,
      class: st.class,
      photo: st.photo || st.photoUrl || '',
      evals: []
    });
  });

  effectiveEvals.forEach(ev => {
    const matched = matchAdminStudent(ev.studentName, ev.class, authList);
    const sName = matched ? matched.name : (ev.studentName || '').trim();
    const cName = matched ? matched.class : (normalizeStudentClass(ev.class) || ev.class || '');
    if (!sName || !cName) return;
    const key = `${cName}|||${sName}`;
    if (!studentMap.has(key)) {
      studentMap.set(key, {
        name: sName,
        class: cName,
        photo: matched ? (matched.photo || matched.photoUrl || '') : '',
        evals: []
      });
    }
    studentMap.get(key).evals.push(ev);
  });

  const rankedStudents = [];
  for (const stObj of studentMap.values()) {
    if (stObj.evals.length === 0) continue;
    // Calculer le nombre d'étoiles (1 étoile par jour où la faisabilité des devoirs > 70%)
    const stars = calculateStarsLegacy(stObj.evals);
    const validEvals = stObj.evals.filter(e => e.status && e.status !== 'Absent');
    const doneCount = validEvals.filter(e => e.status === 'Fait').length;
    const partialCount = validEvals.filter(e => e.status === 'Partiellement Fait').length;
    const feasibilityRate = validEvals.length > 0 ? Math.round(((doneCount + partialCount * 0.5) / validEvals.length) * 100) : 100;
    const avgBehavior = validEvals.length > 0
      ? validEvals.reduce((sum, e) => sum + (Number(e.behavior ?? 10) || 10), 0) / validEvals.length
      : 10;

    if (stars > 0 || feasibilityRate > 70) {
      const displayStars = Math.max(1, stars);
      const cleanPhoto = convertGoogleDriveUrl(stObj.photo || '');
      rankedStudents.push({
        name: stObj.name,
        class: stObj.class,
        stars: displayStars,
        feasibilityRate,
        avgBehavior: Math.round(avgBehavior),
        progressPercentage: Math.round(feasibilityRate * 0.6 + (avgBehavior / 10) * 40),
        photo: cleanPhoto,
        photoUrl: cleanPhoto,
        section: section
      });
    }
  }

  // Trier par nombre d'étoiles décroissant, puis taux de faisabilité des devoirs, puis comportement
  rankedStudents.sort((a, b) => {
    if (b.stars !== a.stars) return b.stars - a.stars;
    if (b.feasibilityRate !== a.feasibilityRate) return b.feasibilityRate - a.feasibilityRate;
    return b.avgBehavior - a.avgBehavior;
  });

  const top3 = rankedStudents.slice(0, 3).map((st, idx) => {
    const rankLabelsFr = ['1er Prix d\'Excellence', '2ème Prix d\'Excellence', '3ème Prix d\'Excellence'];
    const rankLabelsAr = ['المركز الأول في التميز', 'المركز الثاني في التميز', 'المركز الثالث في التميز'];
    return {
      ...st,
      rank: idx + 1,
      rankLabelFr: rankLabelsFr[idx] || `Top ${idx + 1}`,
      rankLabelAr: rankLabelsAr[idx] || `المركز ${idx + 1}`,
      congratsMessageFr: `Toutes nos chaleureuses félicitations à ${st.name} (${st.class}) — ${rankLabelsFr[idx]} avec ${st.stars} étoile${st.stars > 1 ? 's' : ''} ⭐ et ${st.feasibilityRate}% de réussite dans ses devoirs cette semaine !`,
      congratsMessageAr: `ألف مبروك للطالب(ة) المتميز(ة) ${st.name} (${st.class}) لحصوله على ${rankLabelsAr[idx]} برصيد ${st.stars} نجوم ⭐ وانضباطه المثالي خلال هذا الأسبوع!`
    };
  });

  return top3;
}

app.get('/api/weekly-summary', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();
    const authList = await getAuthoritativeStudents(db, section);

    // 1. Calculer automatiquement les 3 meilleurs élèves de la semaine ayant le plus d'étoiles (> 70% faisabilité quotidienne) dans cette section
    const autoTop3 = await computeTop3StudentsOfWeekForSection(db, section, authList);

    // 2. Chercher si des élèves de la semaine ont aussi été configurés manuellement dans cette section
    let existing = await db.collection('students_of_the_week').find({ section: section }).sort({ updatedAt: -1, createdAt: -1 }).limit(3).toArray();
    const manualEnriched = (existing || []).map((st, idx) => {
      let photo = st.photo || st.photoUrl || '';
      if (!photo) {
        const matched = matchAdminStudent(st.name || st.studentName, st.class || st.className, authList);
        if (matched && (matched.photo || matched.photoUrl)) {
          photo = matched.photo || matched.photoUrl;
        }
      }
      const cleanName = st.name || st.studentName || 'Élève d\'Excellence';
      const cleanClass = st.class || st.className || 'Classe d\'Honneur';
      const starsCount = Number(st.stars) || 5;
      return {
        ...st,
        rank: idx + 1,
        name: cleanName,
        class: cleanClass,
        stars: starsCount,
        photo: convertGoogleDriveUrl(photo),
        photoUrl: convertGoogleDriveUrl(photo),
        section: section,
        congratsMessageFr: st.congratsMessageFr || st.congratulations || `Toutes nos chaleureuses félicitations à ${cleanName} (${cleanClass}) pour son assiduité exemplaire et ses ${starsCount} étoiles ⭐ cette semaine !`,
        congratsMessageAr: st.congratsMessageAr || st.congratulationsAr || "ألف مبروك للطالب المتميز على تفوقه الدراسي وانضباطه المثالي وجهوده الرائعة خلال هذا الأسبوع!"
      };
    });

    // Fusionner pour toujours proposer jusqu'à 3 élèves de la semaine (strictement de la section active)
    const combinedTop3 = [];
    const seenNames = new Set();

    // Prioriser le classement automatique des 3 élèves ayant le plus d'étoiles chaque dimanche, complété par les entrées manuelles
    [...autoTop3, ...manualEnriched].forEach(st => {
      const nKey = String(st.name || '').trim().toLowerCase();
      if (!nKey || seenNames.has(nKey)) return;
      if (combinedTop3.length < 3) {
        seenNames.add(nKey);
        combinedTop3.push({
          ...st,
          rank: combinedTop3.length + 1
        });
      }
    });

    // 3. Fallback si moins de 3 élèves trouvés : compléter avec les élèves de la section
    if (combinedTop3.length < 3 && authList && authList.length > 0) {
      const sortedWithPhotos = [...authList].sort((a, b) => (b.photo ? 1 : 0) - (a.photo ? 1 : 0));
      for (const chosen of sortedWithPhotos) {
        if (combinedTop3.length >= 3) break;
        const nKey = String(chosen.name || '').trim().toLowerCase();
        if (!nKey || seenNames.has(nKey)) continue;
        seenNames.add(nKey);
        const rnk = combinedTop3.length + 1;
        combinedTop3.push({
          rank: rnk,
          name: chosen.name,
          class: chosen.class,
          stars: 5 - (rnk - 1),
          photo: convertGoogleDriveUrl(chosen.photo || ''),
          photoUrl: convertGoogleDriveUrl(chosen.photo || ''),
          congratsMessageFr: `Toutes nos félicitations à ${chosen.name} (${chosen.class}) pour son assiduité exemplaire, son engagement remarquable et sa motivation continue !`,
          congratsMessageAr: "ألف مبروك للطالب المتميز على تفوقه الدراسي وانضباطه المثالي وجهوده الرائعة خلال هذا الأسبوع! متمنين له دوام التألق والنجاح.",
          section: section
        });
      }
    }

    return res.status(200).json({
      studentsOfWeek: combinedTop3,
      showDisplay: combinedTop3.length > 0,
      isLastWeek: moment().day() === 0
    });
  } catch (error) {
    console.error('Erreur GET /api/weekly-summary:', error);
    res.status(500).json({ studentsOfWeek: [], showDisplay: false });
  }
});

// Résumé rapide pour l'Espace Parent :
// - Étoiles STRICTEMENT par semaine (semaine courante Dim-Jeu ; ou Vendredi/Samedi = semaine qui vient de s'achever)
// - 1 Élève de la semaine par classe (qui ramasse le plus d'étoiles cette semaine)
// - 1 Élève de la semaine de TOUTES les classes (affiché avant d'accéder aux classes)
// - Tendance bilingue (Excellent / En amélioration / En régression)
async function computeSectionWeeklyCardsSnapshot(db, section) {
  const { weekStartStr, weekEndStr, isWeekendPreviousWeek } = getEffectiveStarsWeekRange();
  const prevWeekStartStr = moment(weekStartStr, 'YYYY-MM-DD').subtract(7, 'days').format('YYYY-MM-DD');
  const prevWeekEndStr = moment(weekEndStr, 'YYYY-MM-DD').subtract(7, 'days').format('YYYY-MM-DD');

  const evalSectionFilter = section === 'garcons'
    ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
    : { section: section };

  const [authList, rawEvaluations, planDocs, dailyStarsDocs, manualSotwDocs] = await Promise.all([
    getAuthoritativeStudents(db, section),
    getCachedSectionEvaluations(db, section),
    getCachedSectionPlans(db, section),
    db.collection('daily_stars').find({
      ...evalSectionFilter,
      date: { $gte: prevWeekStartStr, $lte: weekEndStr }
    }).toArray().catch(() => []),
    db.collection('students_of_the_week').find({ section: section }).sort({ updatedAt: -1, createdAt: -1 }).limit(3).toArray().catch(() => [])
  ]);

  // 1. Étoiles quotidiennes (semaine effective + semaine précédente de secours pour le podium si début dimanche)
  const weekDailyStarsMap = new Map();
  const prevWeekDailyStarsMap = new Map();
  (dailyStarsDocs || []).forEach(st => {
    const matched = matchAdminStudent(st.studentName, st.className || st.class, authList);
    const sName = (matched ? matched.name : (st.studentName || '')).trim();
    if (!sName) return;
    const normKey = sName.toLowerCase();
    const earned = Number(st.earnedStar) || 0;
    if (earned <= 0) return;
    if (st.date && st.date >= weekStartStr && st.date <= weekEndStr) {
      weekDailyStarsMap.set(normKey, (weekDailyStarsMap.get(normKey) || 0) + earned);
    } else if (st.date && st.date >= prevWeekStartStr && st.date <= prevWeekEndStr) {
      prevWeekDailyStarsMap.set(normKey, (prevWeekDailyStarsMap.get(normKey) || 0) + earned);
    }
  });

  // 2. Évaluations par élève (brutes pour tendance + semaine effective pour étoiles & faisabilité)
  const rawEvalsByStudentMap = new Map();
  const weekEvalsByStudentMap = new Map();
  const prevWeekEvalsByStudentMap = new Map();

  (rawEvaluations || []).forEach(ev => {
    const matched = matchAdminStudent(ev.studentName, ev.class, authList);
    const sName = (matched ? matched.name : (ev.studentName || '')).trim();
    if (!sName) return;
    const normKey = sName.toLowerCase();
    if (!rawEvalsByStudentMap.has(normKey)) rawEvalsByStudentMap.set(normKey, []);
    rawEvalsByStudentMap.get(normKey).push(ev);
    if (ev.date && ev.date >= weekStartStr && ev.date <= weekEndStr) {
      if (!weekEvalsByStudentMap.has(normKey)) weekEvalsByStudentMap.set(normKey, []);
      weekEvalsByStudentMap.get(normKey).push(ev);
    } else if (ev.date && ev.date >= prevWeekStartStr && ev.date <= prevWeekEndStr) {
      if (!prevWeekEvalsByStudentMap.has(normKey)) prevWeekEvalsByStudentMap.set(normKey, []);
      prevWeekEvalsByStudentMap.get(normKey).push(ev);
    }
  });

  // Compléter par les auto-validations de 2 semaines UNIQUEMENT pour la tendance s'il y a des plans
  const autoEvals = buildTwoWeekAutoEvaluationsForSection(planDocs, rawEvaluations, authList, section);
  const allEvalsByStudentMap = new Map(rawEvalsByStudentMap);
  (autoEvals || []).forEach(ev => {
    const matched = matchAdminStudent(ev.studentName, ev.class, authList);
    const sName = (matched ? matched.name : (ev.studentName || '')).trim();
    if (!sName) return;
    const normKey = sName.toLowerCase();
    const list = allEvalsByStudentMap.get(normKey) ? [...allEvalsByStudentMap.get(normKey)] : [];
    list.push(ev);
    allEvalsByStudentMap.set(normKey, list);
  });

  const scoreEval = (ev) => {
    if (!ev || ev.status === 'Absent') return null;
    const hwPct = ev.status === 'Fait' ? 100 : (ev.status === 'Partiellement Fait' ? 50 : 0);
    const bVal = ev.behavior != null && !isNaN(Number(ev.behavior)) ? Number(ev.behavior) : 10;
    const pVal = ev.participation != null && !isNaN(Number(ev.participation)) ? Number(ev.participation) : 10;
    const cwPct = Math.min(100, Math.max(0, ((bVal + pVal) / 20) * 100));
    return Math.round(hwPct * 0.40 + cwPct * 0.60);
  };

  const computeWeekMetrics = (evals) => {
    const valid = (evals || []).filter(e => e && e.status && e.status !== 'Absent');
    if (valid.length === 0) return { feasibilityRate: 0, avgCW: 0, evalCount: 0 };
    const done = valid.filter(e => e.status === 'Fait').length;
    const partial = valid.filter(e => e.status === 'Partiellement Fait').length;
    const feasibilityRate = Math.round(((done + partial * 0.5) / valid.length) * 100);
    const avgCW = valid.reduce((sum, e) => {
      const b = Number(e.behavior ?? 10) || 10;
      const p = Number(e.participation ?? 10) || 10;
      return sum + (b + p) / 2;
    }, 0) / valid.length;
    return { feasibilityRate, avgCW: Math.round(avgCW * 10) / 10, evalCount: valid.length };
  };

  const statsByStudent = {};
  const studentsByClass = new Map();
  const allStudentEntries = [];

  (authList || []).forEach(st => {
    const cleanName = (st.name || '').trim();
    if (!cleanName) return;
    const normKey = cleanName.toLowerCase();
    const canonCls = normalizeStudentClass(st.class) || String(st.class || '').trim();

    const stWeekEvals = weekEvalsByStudentMap.get(normKey) || [];
    const stPrevWeekEvals = prevWeekEvalsByStudentMap.get(normKey) || [];
    const stRawEvals = rawEvalsByStudentMap.get(normKey) || [];
    const stAllEvals = allEvalsByStudentMap.get(normKey) || [];

    // Étoiles STRICTEMENT pour la semaine effective (Dim-Jeu courant ; ou Ven/Sam -> Dim-Jeu qui vient de finir)
    const dailyWeekStars = weekDailyStarsMap.get(normKey) || 0;
    const evalWeekStars = calculateStarsLegacy(stWeekEvals);
    const weekStars = Math.max(dailyWeekStars, evalWeekStars);

    // Étoiles semaine précédente (utilisé uniquement en secours de podium si personne n'a encore d'étoiles cette semaine)
    const prevWeekStars = Math.max(
      prevWeekDailyStarsMap.get(normKey) || 0,
      calculateStarsLegacy(stPrevWeekEvals)
    );

    const weekMetrics = computeWeekMetrics(stWeekEvals);
    const prevWeekMetrics = computeWeekMetrics(stPrevWeekEvals);

    // Tendance bilingue (Excellent / En amélioration / En régression)
    const sourceForTrend = stRawEvals.length > 0 ? stRawEvals : stAllEvals;
    const scoredChrono = sourceForTrend
      .map(ev => ({
        date: String(ev.date || ev.updatedAt || ''),
        score: scoreEval(ev)
      }))
      .filter(item => item.score !== null)
      .sort((a, b) => a.date.localeCompare(b.date));

    let trend = 'excellent';
    let overallScore = 100;

    if (scoredChrono.length >= 2) {
      overallScore = Math.round(scoredChrono.reduce((acc, x) => acc + x.score, 0) / scoredChrono.length);
      const splitIdx = Math.max(1, Math.floor(scoredChrono.length / 2));
      const earlier = scoredChrono.slice(0, splitIdx);
      const recent = scoredChrono.slice(splitIdx);
      const earlierAvg = earlier.reduce((acc, x) => acc + x.score, 0) / earlier.length;
      const recentAvg = recent.reduce((acc, x) => acc + x.score, 0) / recent.length;
      const delta = recentAvg - earlierAvg;

      if ((overallScore >= 85 && delta >= -4) || recentAvg >= 90) {
        trend = 'excellent';
      } else if (delta >= 4 || (overallScore >= 70 && delta >= 0)) {
        trend = 'improving';
      } else if (delta <= -4 || overallScore < 70) {
        trend = 'regressing';
      } else {
        trend = overallScore >= 80 ? 'excellent' : 'improving';
      }
    } else if (scoredChrono.length === 1) {
      overallScore = scoredChrono[0].score;
      if (overallScore >= 85) trend = 'excellent';
      else if (overallScore >= 65) trend = 'improving';
      else trend = 'regressing';
    }

    const entry = {
      name: cleanName,
      normKey,
      class: canonCls,
      photo: convertGoogleDriveUrl(st.photo || ''),
      stars: weekStars,
      weekStars,
      prevWeekStars,
      feasibilityRate: weekMetrics.feasibilityRate,
      avgCW: weekMetrics.avgCW,
      evalCount: weekMetrics.evalCount,
      prevFeasibilityRate: prevWeekMetrics.feasibilityRate,
      prevAvgCW: prevWeekMetrics.avgCW,
      trend,
      overallScore,
      isClassStudentOfTheWeek: false,
      isOverallStudentOfTheWeek: false,
      isStudentOfTheWeek: false
    };

    statsByStudent[normKey] = entry;
    allStudentEntries.push(entry);
    if (!studentsByClass.has(canonCls)) studentsByClass.set(canonCls, []);
    studentsByClass.get(canonCls).push(entry);
  });

  // Fonction de comparaison : qui a ramassé le plus d'étoiles cette semaine
  const compareWeeklyCandidates = (a, b, usePrevWeekFallback = false) => {
    const aStars = usePrevWeekFallback ? a.prevWeekStars : a.stars;
    const bStars = usePrevWeekFallback ? b.prevWeekStars : b.stars;
    if (bStars !== aStars) return bStars - aStars;
    const aFeas = usePrevWeekFallback ? a.prevFeasibilityRate : a.feasibilityRate;
    const bFeas = usePrevWeekFallback ? b.prevFeasibilityRate : b.feasibilityRate;
    if (bFeas !== aFeas) return bFeas - aFeas;
    const aCw = usePrevWeekFallback ? a.prevAvgCW : a.avgCW;
    const bCw = usePrevWeekFallback ? b.prevAvgCW : b.avgCW;
    if (bCw !== aCw) return bCw - aCw;
    if (b.overallScore !== a.overallScore) return b.overallScore - a.overallScore;
    if ((b.photo ? 1 : 0) !== (a.photo ? 1 : 0)) return (b.photo ? 1 : 0) - (a.photo ? 1 : 0);
    return a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' });
  };

  // 3. Choisir 1 Élève de la Semaine PAR CLASSE (le plus d'étoiles cette semaine dans sa classe)
  const classWinnersByClass = {};
  for (const [clsName, clsList] of studentsByClass.entries()) {
    if (!clsList || clsList.length === 0) continue;
    const withWeekStars = clsList.filter(s => s.stars > 0);
    let winner = null;
    if (withWeekStars.length > 0) {
      winner = [...withWeekStars].sort((a, b) => compareWeeklyCandidates(a, b, false))[0];
    } else {
      const withPrevStars = clsList.filter(s => s.prevWeekStars > 0);
      if (withPrevStars.length > 0) {
        winner = [...withPrevStars].sort((a, b) => compareWeeklyCandidates(a, b, true))[0];
      } else {
        // Vérifier s'il y a un élève de la semaine défini manuellement dans cette classe
        const manualInClass = (manualSotwDocs || []).find(doc => {
          const mCls = normalizeStudentClass(doc.class || doc.className) || String(doc.class || doc.className || '').trim();
          return mCls === clsName;
        });
        if (manualInClass) {
          const matched = matchAdminStudent(manualInClass.name || manualInClass.studentName, clsName, authList);
          if (matched && statsByStudent[matched.name.toLowerCase()]) {
            winner = statsByStudent[matched.name.toLowerCase()];
          }
        }
        // Sinon, si des évaluations existent cette semaine dans la classe, prendre le meilleur évalué
        if (!winner) {
          const evaluatedThisWeek = clsList.filter(s => s.evalCount > 0);
          if (evaluatedThisWeek.length > 0) {
            winner = [...evaluatedThisWeek].sort((a, b) => compareWeeklyCandidates(a, b, false))[0];
          }
        }
      }
    }

    if (winner) {
      winner.isClassStudentOfTheWeek = true;
      winner.isStudentOfTheWeek = true;
      classWinnersByClass[clsName] = {
        name: winner.name,
        class: winner.class,
        photo: winner.photo,
        stars: winner.stars > 0 ? winner.stars : winner.prevWeekStars,
        weekStars: winner.stars,
        feasibilityRate: winner.stars > 0 ? winner.feasibilityRate : winner.prevFeasibilityRate,
        trend: winner.trend,
        section
      };
    }
  }

  // 4. Choisir 1 Élève de la Semaine de TOUTES LES CLASSES (affiché avant d'accéder aux classes)
  let overallWinnerEntry = null;
  let overallUsesPrevWeek = false;
  const allWithWeekStars = allStudentEntries.filter(s => s.stars > 0);
  if (allWithWeekStars.length > 0) {
    overallWinnerEntry = [...allWithWeekStars].sort((a, b) => compareWeeklyCandidates(a, b, false))[0];
  } else {
    const allWithPrevStars = allStudentEntries.filter(s => s.prevWeekStars > 0);
    if (allWithPrevStars.length > 0) {
      overallWinnerEntry = [...allWithPrevStars].sort((a, b) => compareWeeklyCandidates(a, b, true))[0];
      overallUsesPrevWeek = true;
    } else if (manualSotwDocs && manualSotwDocs.length > 0) {
      const mFirst = manualSotwDocs[0];
      const matched = matchAdminStudent(mFirst.name || mFirst.studentName, mFirst.class || mFirst.className, authList);
      if (matched && statsByStudent[matched.name.toLowerCase()]) {
        overallWinnerEntry = statsByStudent[matched.name.toLowerCase()];
      }
    }
    if (!overallWinnerEntry && allStudentEntries.length > 0) {
      const anyEvaluated = allStudentEntries.filter(s => s.evalCount > 0);
      const pool = anyEvaluated.length > 0 ? anyEvaluated : allStudentEntries;
      overallWinnerEntry = [...pool].sort((a, b) => compareWeeklyCandidates(a, b, false))[0];
    }
  }

  let overallWinner = null;
  if (overallWinnerEntry) {
    overallWinnerEntry.isOverallStudentOfTheWeek = true;
    overallWinnerEntry.isStudentOfTheWeek = true;
    overallWinner = {
      name: overallWinnerEntry.name,
      class: overallWinnerEntry.class,
      photo: overallWinnerEntry.photo,
      stars: overallUsesPrevWeek ? overallWinnerEntry.prevWeekStars : overallWinnerEntry.stars,
      weekStars: overallWinnerEntry.stars,
      feasibilityRate: overallUsesPrevWeek ? overallWinnerEntry.prevFeasibilityRate : overallWinnerEntry.feasibilityRate,
      trend: overallWinnerEntry.trend,
      isPreviousWeekFallback: overallUsesPrevWeek,
      section
    };
  }

  return {
    section,
    weekRange: { start: weekStartStr, end: weekEndStr, isWeekendPreviousWeek },
    overallWinner,
    classWinnersByClass,
    statsByStudent
  };
}

app.get('/api/students-cards-summary', async (req, res) => {
  try {
    const allowedSections = ['garcons', 'filles', 'primaire', 'maternelle'];
    const rawSection = typeof req.query.section === 'string' ? req.query.section.trim().toLowerCase() : 'garcons';
    const section = allowedSections.includes(rawSection) ? rawSection : 'garcons';
    const rawClass = typeof req.query.class === 'string' ? req.query.class.trim() : (typeof req.query.classe === 'string' ? req.query.classe.trim() : '');
    const canonicalClass = rawClass && rawClass !== 'all' ? (normalizeStudentClass(rawClass) || rawClass) : '';
    const forceRefresh = req.query.force === 'true';

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

    if (forceRefresh) {
      studentsCardStatsCache.delete(section);
    }

    const db = await connectToDatabase();
    const snapshot = await runDeduplicatedCacheFetch(
      studentsCardStatsCache,
      section,
      30 * 1000,
      () => computeSectionWeeklyCardsSnapshot(db, section)
    );

    // Filtrer statsByStudent à la classe demandée pour garder une réponse ultra-légère
    let filteredStats = snapshot.statsByStudent;
    if (canonicalClass) {
      filteredStats = {};
      for (const [k, v] of Object.entries(snapshot.statsByStudent)) {
        if (v.class === canonicalClass || v.class === rawClass) {
          filteredStats[k] = v;
        }
      }
    }

    return res.status(200).json({
      section,
      class: canonicalClass || 'all',
      weekRange: snapshot.weekRange,
      overallWinner: snapshot.overallWinner,
      classWinner: canonicalClass ? (snapshot.classWinnersByClass[canonicalClass] || null) : null,
      classWinnersByClass: snapshot.classWinnersByClass,
      statsByStudent: filteredStats
    });
  } catch (error) {
    console.error('Erreur GET /api/students-cards-summary:', error);
    return res.status(500).json({ statsByStudent: {}, overallWinner: null, classWinnersByClass: {} });
  }
});

app.get('/api/student-of-the-week', async (req, res) => {
  try {
    const { section = 'garcons' } = req.query;
    const db = await connectToDatabase();
    const authList = await getAuthoritativeStudents(db, section);

    // Calculer les 3 élèves de la semaine ayant le plus d'étoiles dans cette section
    const autoTop3 = await computeTop3StudentsOfWeekForSection(db, section, authList);

    const manualDocs = await db.collection('students_of_the_week').find(
      { section: section }
    ).sort({ updatedAt: -1, createdAt: -1 }).limit(3).toArray();

    const manualFormatted = (manualDocs || []).map(doc => {
      const studentName = (doc.name || doc.studentName || '').trim();
      const studentClass = (doc.class || doc.className || '').trim();
      let profilePhoto = '';
      if (studentName) {
        const matched = matchAdminStudent(studentName, studentClass, authList);
        if (matched && (matched.photo || matched.photoUrl)) {
          profilePhoto = convertGoogleDriveUrl(matched.photo || matched.photoUrl);
        }
      }
      const finalPhoto = profilePhoto || convertGoogleDriveUrl(doc.photoUrl || doc.photo || '');
      return {
        name: studentName,
        class: studentClass,
        stars: doc.stars || 5,
        photoUrl: finalPhoto,
        photo: finalPhoto,
        congratulations: doc.congratsMessageFr || doc.congratulations || '',
        congratulationsAr: doc.congratsMessageAr || doc.congratulationsAr || '',
        section: section,
        updatedAt: doc.updatedAt
      };
    });

    const top3List = [];
    const seen = new Set();
    [...autoTop3, ...manualFormatted].forEach(item => {
      const k = String(item.name || '').trim().toLowerCase();
      if (!k || seen.has(k)) return;
      if (top3List.length < 3) {
        seen.add(k);
        top3List.push({
          rank: top3List.length + 1,
          name: item.name,
          class: item.class,
          stars: item.stars || 5,
          photoUrl: item.photoUrl || item.photo || '',
          congratulations: item.congratulations || item.congratsMessageFr || '',
          congratulationsAr: item.congratulationsAr || item.congratsMessageAr || '',
          section: section
        });
      }
    });

    if (top3List.length === 0) {
      return res.status(200).json({ name: '', class: '', stars: 5, photoUrl: '', congratulations: '', congratulationsAr: '', top3: [] });
    }

    const first = top3List[0];
    res.status(200).json({
      name: first.name,
      class: first.class,
      stars: first.stars,
      photoUrl: first.photoUrl,
      congratulations: first.congratulations,
      congratulationsAr: first.congratulationsAr,
      top3: top3List
    });
  } catch (err) {
    console.error('Erreur GET /api/student-of-the-week:', err);
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/student-of-the-week', async (req, res) => {
  try {
    const {
      name,
      className,
      class: clsParam,
      section = 'garcons',
      stars = 5,
      photoUrl = '',
      congratulations = '',
      congratulationsAr = '',
      congratsMessageFr = '',
      congratsMessageAr = ''
    } = req.body;
    if (!name) return res.status(400).json({ message: 'Nom d\'élève requis.' });
    const targetClass = className || clsParam || '';
    const db = await connectToDatabase();
    const today = moment().startOf('day');
    const weekIdentifier = today.format('YYYY-[W]WW');

    // Priorité à la photo du profil de l'élève tel qu'il s'affiche dans l'interface devoirs
    const authList = await getAuthoritativeStudents(db, section);
    const matched = matchAdminStudent(name, targetClass, authList);
    let finalPhoto = '';
    if (matched && (matched.photo || matched.photoUrl)) {
      finalPhoto = convertGoogleDriveUrl(matched.photo || matched.photoUrl);
    }
    if (!finalPhoto && photoUrl) {
      finalPhoto = convertGoogleDriveUrl(photoUrl);
    }

    const frText = (congratulations || congratsMessageFr || '').trim() ||
      `Toutes nos chaleureuses félicitations à ${name.trim()} pour son assiduité exemplaire, son engagement remarquable et son comportement d'excellence cette semaine ! Continue ainsi vers les sommets du succès !`;
    const arText = (congratulationsAr || congratsMessageAr || '').trim() ||
      "ألف مبروك للطالب المتميز على تفوقه وانضباطه المثالي وجهوده الرائعة خلال هذا الأسبوع! متمنين له دوام التألق والنجاح المستمر.";

    const doc = {
      name: name.trim(),
      studentName: name.trim(),
      class: targetClass,
      className: targetClass,
      stars: Number(stars) || 5,
      photo: finalPhoto,
      photoUrl: finalPhoto,
      congratulations: frText,
      congratsMessageFr: frText,
      congratulationsAr: arText,
      congratsMessageAr: arText,
      weekIdentifier: weekIdentifier,
      section: section,
      updatedAt: new Date()
    };

    await db.collection('students_of_the_week').deleteMany({ section: section });
    await db.collection('students_of_the_week').insertOne(doc);

    // Si une photo personnalisée est spécifiée et que l'élève existe, synchroniser son profil
    if (finalPhoto && targetClass) {
      await db.collection('students').updateOne(
        { name: { $regex: new RegExp(`^${name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }, section: section },
        { $set: { photo: finalPhoto, updatedAt: new Date() } }
      );
    }

    invalidateSectionCaches(section);
    res.status(200).json({ success: true, message: 'Élève de la semaine enregistré avec succès !', student: doc });
  } catch (err) {
    console.error('Erreur POST /api/student-of-the-week:', err);
    res.status(500).json({ message: err.message });
  }
});

app.get('/api/daily-stars', async (req, res) => {
  try {
    const { studentName, className, date, week, section = 'garcons' } = req.query;
    const db = await connectToDatabase();
    const authoritativeList = await getAuthoritativeStudents(db, section);
    let query = { section: section };
    if (studentName) {
      const matched = matchAdminStudent(studentName, className, authoritativeList);
      const targetName = matched ? matched.name : studentName.trim();
      query.studentName = { $regex: new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
    }
    if (className) {
      const canonical = normalizeStudentClass(className);
      query.className = (canonical && canonical !== className) ? { $in: [className, canonical] } : className;
    }
    if (date) query.date = date;

    let effectiveWeekRange = null;
    if (week) {
      effectiveWeekRange = getEffectiveStarsWeekRange();
      query.date = {
        $gte: effectiveWeekRange.weekStartStr,
        $lte: effectiveWeekRange.weekEndStr
      };
    }

    let stars = await db.collection('daily_stars').find(query).toArray();
    stars = (stars || []).map(st => {
      const matched = matchAdminStudent(st.studentName, st.className || st.class, authoritativeList);
      return matched ? { ...st, studentName: matched.name, className: matched.class, class: matched.class } : st;
    });

    // Calcul cohérent avec la règle hebdomadaire (si daily_stars pas encore synchronisé pour certains jours de la semaine)
    let weeklyStarsTotal = stars.reduce((acc, curr) => acc + (Number(curr.earnedStar) || 0), 0);
    if (week && studentName && effectiveWeekRange) {
      const matched = matchAdminStudent(studentName, className, authoritativeList);
      const targetNorm = (matched ? matched.name : studentName.trim()).toLowerCase();
      const cachedEvals = await getCachedSectionEvaluations(db, section);
      const stWeekEvals = (cachedEvals || []).filter(ev => {
        if (!ev || !ev.date || ev.date < effectiveWeekRange.weekStartStr || ev.date > effectiveWeekRange.weekEndStr) return false;
        const m = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
        const evName = (m ? m.name : (ev.studentName || '')).trim().toLowerCase();
        return evName === targetNorm;
      });
      const evalWeekStars = calculateStarsLegacy(stWeekEvals);
      weeklyStarsTotal = Math.max(weeklyStarsTotal, evalWeekStars);
    }

    res.status(200).json({ stars, weeklyStarsTotal, weekRange: effectiveWeekRange });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/daily-stars', async (req, res) => {
  try {
    const { date, section = 'garcons' } = req.body;
    const targetDate = date || moment().format('YYYY-MM-DD');
    const db = await connectToDatabase();
    const authoritativeList = await getAuthoritativeStudents(db, section);

    const evaluations = await db.collection('evaluations').find({ date: targetDate, section }).toArray();
    if (evaluations.length === 0) {
      return res.status(200).json({ message: 'Aucune évaluation pour cette date.', date: targetDate });
    }

    const evalsByStudent = {};
    evaluations.forEach(ev => {
      const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
      const sName = matched ? matched.name : (ev.studentName || '').trim();
      const cName = matched ? matched.class : (normalizeStudentClass(ev.class) || ev.class);
      const key = `${sName}_${cName}`;
      if (!evalsByStudent[key]) {
        evalsByStudent[key] = { studentName: sName, className: cName, evaluations: [] };
      }
      evalsByStudent[key].evaluations.push(ev);
    });

    const dailyStars = [];
    for (const key in evalsByStudent) {
      const sData = evalsByStudent[key];
      const earnedStarValue = calculateDailyStar(sData.evaluations);
      const starRecord = {
        date: targetDate,
        studentName: sData.studentName,
        className: sData.className,
        class: sData.className,
        earnedStar: earnedStarValue,
        section: section,
        createdAt: new Date()
      };
      await db.collection('daily_stars').updateOne(
        { date: targetDate, studentName: sData.studentName, className: sData.className, section: section },
        { $set: starRecord },
        { upsert: true }
      );
      dailyStars.push(starRecord);
    }
    res.status(200).json({ message: `Traité pour ${dailyStars.length} élèves.`, stars: dailyStars });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/photo-of-the-day', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();
    await deleteOldPhotos(db.collection('photos_of_the_day'));
    const latest = await db.collection('photos_of_the_day').find({ section }).sort({ createdAt: -1 }).limit(1).toArray();
    res.status(200).json(latest[0] || {});
  } catch (e) {
    res.status(500).json({});
  }
});

app.post('/api/photo-of-the-day', async (req, res) => {
  try {
    let { imageUrl, comment, section = 'garcons' } = req.body;
    if (!imageUrl) return res.status(400).json({ error: 'URL requise' });
    imageUrl = convertGoogleDriveUrl(imageUrl);
    const db = await connectToDatabase();
    await db.collection('photos_of_the_day').insertOne({ url: imageUrl, comment: comment || '', section, createdAt: new Date() });
    res.status(200).json({ message: 'Photo de félicitations ajoutée.', convertedUrl: imageUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/photo-2', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();
    await deleteOldPhotos(db.collection('photos_celebration_2'));
    const latest = await db.collection('photos_celebration_2').find({ section }).sort({ createdAt: -1 }).limit(1).toArray();
    res.status(200).json(latest[0] || {});
  } catch (e) {
    res.status(500).json({});
  }
});

app.post('/api/photo-2', async (req, res) => {
  try {
    let { imageUrl, comment, section = 'garcons' } = req.body;
    if (!imageUrl) return res.status(400).json({ error: 'URL requise' });
    imageUrl = convertGoogleDriveUrl(imageUrl);
    const db = await connectToDatabase();
    await db.collection('photos_celebration_2').insertOne({ url: imageUrl, comment: comment || '', section, createdAt: new Date() });
    res.status(200).json({ message: 'Photo 2 ajoutée.', convertedUrl: imageUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/photo-3', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();
    await deleteOldPhotos(db.collection('photos_celebration_3'));
    const latest = await db.collection('photos_celebration_3').find({ section }).sort({ createdAt: -1 }).limit(1).toArray();
    res.status(200).json(latest[0] || {});
  } catch (e) {
    res.status(500).json({});
  }
});

app.post('/api/photo-3', async (req, res) => {
  try {
    let { imageUrl, comment, section = 'garcons' } = req.body;
    if (!imageUrl) return res.status(400).json({ error: 'URL requise' });
    imageUrl = convertGoogleDriveUrl(imageUrl);
    const db = await connectToDatabase();
    await db.collection('photos_celebration_3').insertOne({ url: imageUrl, comment: comment || '', section, createdAt: new Date() });
    res.status(200).json({ message: 'Photo 3 ajoutée.', convertedUrl: imageUrl });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/send-message', async (req, res) => {
  try {
    const { teacherName, parentName, parentPhone, message, timestamp, section = 'garcons', studentName, studentClass } = req.body;
    if (!teacherName || !parentName || !message) return res.status(400).json({ error: 'Données incomplètes' });
    const db = await connectToDatabase();
    const doc = {
      teacherName: String(teacherName).trim(),
      parentName: String(parentName).trim(),
      parentPhone: String(parentPhone || '').trim(),
      studentName: String(studentName || '').trim(),
      studentClass: String(studentClass || '').trim(),
      message: String(message).trim(),
      date: timestamp || new Date().toISOString(),
      read: false,
      section,
      createdAt: new Date()
    };
    const result = await db.collection('teacher_messages').insertOne(doc);
    res.status(200).json({ message: 'Message envoyé avec succès', id: result.insertedId, doc });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/get-messages', async (req, res) => {
  try {
    const { teacherName, section = 'garcons' } = req.query;
    const db = await connectToDatabase();
    let query = {};
    if (teacherName && teacherName !== 'all') {
      const cleanT = String(teacherName).replace(/^(M\.|Mme|Mr|Prof|Professeur|Oustadh|الاستاذ|الأستاذ)\s+/i, '').trim();
      const escapedT = cleanT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.teacherName = { $regex: new RegExp(escapedT, 'i') };
    } else if (section && section !== 'all') {
      query.$or = [{ section: section }, { section: { $exists: false } }];
    }
    const messages = await db.collection('teacher_messages').find(query).sort({ createdAt: -1 }).toArray();
    if (messages.length === 0) {
      return res.status(200).json([]);
    }
    
    // Récupérer toutes les réponses associées en parallèle
    const msgIds = messages.map(m => String(m._id));
    const [replies, parentReplies] = await Promise.all([
      db.collection('teacher_replies').find({ messageId: { $in: msgIds } }).sort({ createdAt: 1 }).toArray(),
      db.collection('parent_chat_replies').find({ messageId: { $in: msgIds } }).sort({ createdAt: 1 }).toArray().catch(() => [])
    ]);

    const repliesMap = {};
    replies.forEach(r => {
      const mid = String(r.messageId);
      if (!repliesMap[mid]) repliesMap[mid] = [];
      repliesMap[mid].push({ ...r, type: 'teacher' });
    });
    parentReplies.forEach(pr => {
      const mid = String(pr.messageId);
      if (!repliesMap[mid]) repliesMap[mid] = [];
      repliesMap[mid].push({ ...pr, type: 'parent', replyText: pr.text });
    });

    // Trier les réponses par ordre chronologique
    Object.keys(repliesMap).forEach(mid => {
      repliesMap[mid].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    });

    const enrichedMessages = messages.map(m => ({
      ...m,
      id: String(m._id),
      replies: repliesMap[String(m._id)] || []
    }));

    res.status(200).json(enrichedMessages);
  } catch (e) {
    console.error('Erreur /api/get-messages:', e);
    res.status(500).json([]);
  }
});

app.post('/api/mark-messages-read', async (req, res) => {
  try {
    const { teacherName, section = 'garcons', messageId } = req.body;
    const db = await connectToDatabase();
    if (messageId) {
      const { ObjectId } = require('mongodb');
      let query = { _id: messageId };
      if (ObjectId.isValid(messageId)) {
        query = { $or: [{ _id: new ObjectId(messageId) }, { _id: messageId }] };
      }
      await db.collection('teacher_messages').updateOne(query, { $set: { read: true } });
      return res.status(200).json({ message: 'Message marqué comme lu' });
    }
    if (!teacherName) return res.status(400).json({ error: 'Nom enseignant requis' });
    const cleanT = String(teacherName).replace(/^(M\.|Mme|Mr|Prof|Professeur|Oustadh|الاستاذ|الأستاذ)\s+/i, '').trim();
    const regexT = new RegExp(cleanT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    await db.collection('teacher_messages').updateMany({ teacherName: regexT, read: false }, { $set: { read: true } });
    res.status(200).json({ message: 'Messages marqués comme lus' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/unread-count', async (req, res) => {
  try {
    const { teacherName, section = 'garcons' } = req.query;
    if (!teacherName) return res.status(400).json({ error: 'Nom enseignant requis' });
    const db = await connectToDatabase();
    let query = { read: false };
    if (teacherName !== 'all') {
      const cleanT = String(teacherName).replace(/^(M\.|Mme|Mr|Prof|Professeur|Oustadh|الاستاذ|الأستاذ)\s+/i, '').trim();
      query.teacherName = { $regex: new RegExp(cleanT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') };
    }
    const count = await db.collection('teacher_messages').countDocuments(query);
    res.status(200).json({ count });
  } catch (e) {
    res.status(500).json({ count: 0 });
  }
});

// Endpoint permettant à l'enseignant d'initier un message direct à un parent d'élève
app.post('/api/teacher-send-message', async (req, res) => {
  try {
    const { teacherName, parentName, parentPhone, studentName, studentClass, message, section = 'garcons' } = req.body;
    if (!teacherName || !message || String(message).trim() === '') {
      return res.status(400).json({ error: 'Nom enseignant et texte du message requis' });
    }
    const db = await connectToDatabase();
    const doc = {
      teacherName: String(teacherName).trim(),
      parentName: String(parentName || "Parent d'élève").trim(),
      parentPhone: String(parentPhone || '').trim(),
      studentName: String(studentName || '').trim(),
      studentClass: String(studentClass || '').trim(),
      message: String(message).trim(),
      date: new Date().toISOString(),
      read: true,
      fromTeacher: true,
      section,
      createdAt: new Date()
    };
    const result = await db.collection('teacher_messages').insertOne(doc);
    
    // Insérer dans teacher_replies pour déclencher la notification non-lue du parent
    await db.collection('teacher_replies').insertOne({
      messageId: String(result.insertedId),
      teacherName: String(teacherName).trim(),
      parentPhone: String(parentPhone || '').trim(),
      replyText: String(message).trim(),
      readByParent: false,
      createdAt: new Date()
    });

    res.status(200).json({ success: true, message: 'Message envoyé au parent avec succès', id: result.insertedId, doc });
  } catch (e) {
    console.error('Erreur /api/teacher-send-message:', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/parent-register', async (req, res) => {
  try {
    const { firstName, lastName, phone, password, section = 'garcons' } = req.body;
    if (!firstName || !lastName || !phone || !password) {
      return res.status(400).json({ error: 'Tous les champs sont requis' });
    }
    const db = await connectToDatabase();
    const existing = await db.collection('parent_accounts').findOne({ phone });
    if (existing) {
      return res.status(409).json({ error: 'Ce numéro de téléphone est déjà enregistré' });
    }
    const hashedPassword = hashPassword(password);
    await db.collection('parent_accounts').insertOne({
      firstName, lastName, phone, password: hashedPassword, section, createdAt: new Date()
    });
    res.status(201).json({ message: 'Compte créé avec succès', parent: { firstName, lastName, phone } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/parent-login', async (req, res) => {
  try {
    const { phone, password } = req.body;
    if (!phone || !password) return res.status(400).json({ error: 'Numéro et mot de passe requis' });
    const hashedPassword = hashPassword(password);
    const db = await connectToDatabase();
    const parent = await db.collection('parent_accounts').findOne({ phone, password: hashedPassword });
    if (!parent) return res.status(401).json({ error: 'Identifiants incorrects' });
    await db.collection('parent_accounts').updateOne({ phone }, { $set: { lastLogin: new Date() } });
    res.status(200).json({ message: 'Connexion réussie', parent: { firstName: parent.firstName, lastName: parent.lastName, phone: parent.phone } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/parent-messages', async (req, res) => {
  try {
    const { phone, name, studentName } = req.query;
    if (!phone && !name && !studentName) return res.status(200).json({ messages: [], data: [] });
    const db = await connectToDatabase();
    
    const escapeRegExpSafe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let queryConditions = [];
    if (phone && phone.trim()) {
      const cleanPhone = phone.trim();
      queryConditions.push({ parentPhone: cleanPhone });
      const digitsOnly = cleanPhone.replace(/[^0-9]/g, '');
      if (digitsOnly.length >= 7) {
        queryConditions.push({ parentPhone: { $regex: new RegExp(escapeRegExpSafe(digitsOnly.slice(-7))) } });
      }
    }
    if (name && name.trim()) {
      queryConditions.push({ parentName: { $regex: new RegExp(escapeRegExpSafe(name.trim()), 'i') } });
    }
    if (studentName && studentName.trim()) {
      queryConditions.push({ studentName: { $regex: new RegExp(escapeRegExpSafe(studentName.trim()), 'i') } });
    }

    const query = queryConditions.length > 1 ? { $or: queryConditions } : (queryConditions[0] || {});
    const messages = await db.collection('teacher_messages').find(query).sort({ createdAt: -1 }).toArray();
    if (messages.length === 0) {
      return res.status(200).json({ messages: [], data: [] });
    }

    const msgIds = messages.map(m => String(m._id));
    const [replies, parentReplies] = await Promise.all([
      db.collection('teacher_replies').find({ messageId: { $in: msgIds } }).sort({ createdAt: 1 }).toArray(),
      db.collection('parent_chat_replies').find({ messageId: { $in: msgIds } }).sort({ createdAt: 1 }).toArray().catch(() => [])
    ]);

    const repliesMap = {};
    replies.forEach(r => {
      const mid = String(r.messageId);
      if (!repliesMap[mid]) repliesMap[mid] = [];
      repliesMap[mid].push({ ...r, type: 'teacher' });
    });
    parentReplies.forEach(pr => {
      const mid = String(pr.messageId);
      if (!repliesMap[mid]) repliesMap[mid] = [];
      repliesMap[mid].push({ ...pr, type: 'parent', replyText: pr.text });
    });

    // Trier les réponses par ordre chronologique
    Object.keys(repliesMap).forEach(mid => {
      repliesMap[mid].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    });

    const enrichedMessages = messages.map(m => ({
      ...m,
      id: String(m._id),
      replies: repliesMap[String(m._id)] || []
    }));

    res.status(200).json({ messages: enrichedMessages, data: enrichedMessages });
  } catch (e) {
    console.error('Erreur /api/parent-messages:', e);
    res.status(500).json({ messages: [], data: [] });
  }
});

app.get('/api/parent-unread-replies', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(200).json({ unreadCount: 0 });
    const db = await connectToDatabase();
    const cleanPhone = phone.trim();
    const digitsOnly = cleanPhone.replace(/[^0-9]/g, '');
    let query = {
      readByParent: false,
      $or: [
        { parentPhone: cleanPhone },
        ...(digitsOnly.length >= 8 ? [{ parentPhone: { $regex: new RegExp(digitsOnly.slice(-8)) } }] : [])
      ]
    };
    const count = await db.collection('teacher_replies').countDocuments(query);
    res.status(200).json({ unreadCount: count });
  } catch (e) {
    res.status(500).json({ unreadCount: 0 });
  }
});

app.post('/api/mark-replies-read', async (req, res) => {
  try {
    const { phone, messageId } = req.body;
    const db = await connectToDatabase();
    let filter = { readByParent: false };
    if (messageId) {
      filter.messageId = String(messageId);
    } else if (phone) {
      const cleanPhone = String(phone).trim();
      const digitsOnly = cleanPhone.replace(/[^0-9]/g, '');
      filter.$or = [
        { parentPhone: cleanPhone },
        ...(digitsOnly.length >= 8 ? [{ parentPhone: { $regex: new RegExp(digitsOnly.slice(-8)) } }] : [])
      ];
    } else {
      return res.status(400).json({ error: 'Téléphone ou messageId requis' });
    }
    await db.collection('teacher_replies').updateMany(filter, { $set: { readByParent: true } });
    res.status(200).json({ message: 'Réponses marquées comme lues' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/send-reply', async (req, res) => {
  try {
    let { messageId, teacherName, parentPhone, replyText } = req.body;
    if (!messageId || !replyText || String(replyText).trim() === '') {
      return res.status(400).json({ error: 'Identifiant du message et texte de la réponse requis' });
    }
    const db = await connectToDatabase();
    const { ObjectId } = require('mongodb');

    let origMsg = null;
    try {
      if (ObjectId.isValid(messageId)) {
        origMsg = await db.collection('teacher_messages').findOne({ _id: new ObjectId(messageId) });
      }
    } catch (eId) {}
    if (!origMsg) {
      origMsg = await db.collection('teacher_messages').findOne({ _id: messageId });
    }

    if (!parentPhone && origMsg && origMsg.parentPhone) {
      parentPhone = origMsg.parentPhone;
    }
    if (!teacherName && origMsg && origMsg.teacherName) {
      teacherName = origMsg.teacherName;
    }
    if (!teacherName) teacherName = 'Enseignant';
    if (!parentPhone) parentPhone = '';

    const newReply = {
      messageId: String(messageId),
      teacherName: String(teacherName).trim(),
      parentPhone: String(parentPhone).trim(),
      replyText: String(replyText).trim(),
      readByParent: false,
      createdAt: new Date()
    };
    const insRes = await db.collection('teacher_replies').insertOne(newReply);
    newReply._id = insRes.insertedId;

    // Mettre à jour le statut du message d'origine
    try {
      if (origMsg && origMsg._id) {
        await db.collection('teacher_messages').updateOne(
          { _id: origMsg._id },
          { $set: { replied: true, read: true, repliedAt: new Date(), lastReply: String(replyText).trim() } }
        );
      }
    } catch (updateErr) {
      console.warn('Note: update message status non critique:', updateErr.message);
    }

    res.status(200).json({ success: true, message: 'Réponse envoyée avec succès', reply: newReply });
  } catch (e) {
    console.error('Erreur /api/send-reply:', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/parent-send-chat', async (req, res) => {
  try {
    const { messageId, text, parentName, parentPhone } = req.body;
    if (!messageId || !text || String(text).trim() === '') {
      return res.status(400).json({ error: 'Message ID et texte requis' });
    }
    const db = await connectToDatabase();
    const { ObjectId } = require('mongodb');
    let origMsg = null;
    if (ObjectId.isValid(messageId)) {
      origMsg = await db.collection('teacher_messages').findOne({ _id: new ObjectId(messageId) });
    }
    if (!origMsg) {
      origMsg = await db.collection('teacher_messages').findOne({ _id: messageId });
    }

    const replyItem = {
      messageId: String(messageId),
      sender: 'parent',
      parentName: parentName || (origMsg ? origMsg.parentName : 'Parent'),
      parentPhone: parentPhone || (origMsg ? origMsg.parentPhone : ''),
      teacherName: origMsg ? origMsg.teacherName : '',
      text: String(text).trim(),
      createdAt: new Date()
    };
    await db.collection('parent_chat_replies').insertOne(replyItem);

    // Marquer le message comme non-lu pour que l'enseignant ait sa notification 1 en rouge
    if (origMsg && origMsg._id) {
      await db.collection('teacher_messages').updateOne(
        { _id: origMsg._id },
        { $set: { read: false, replied: false, lastParentReply: String(text).trim(), updatedAt: new Date() } }
      );
    }
    res.status(200).json({ success: true, item: replyItem });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/get-conversation', async (req, res) => {
  try {
    const { messageId } = req.query;
    if (!messageId) return res.status(400).json({ error: 'ID requis' });
    const db = await connectToDatabase();
    const message = await db.collection('teacher_messages').findOne({ _id: new (require('mongodb').ObjectId)(messageId) });
    const replies = await db.collection('teacher_replies').find({ messageId }).sort({ createdAt: 1 }).toArray();
    res.status(200).json({ message, replies });
  } catch (e) {
    res.status(500).json({ message: null, replies: [] });
  }
});

// ============================================================================
// ROUTES ADMIN : SUPERVISION DE TOUS LES MESSAGES ENSEIGNANTS - PARENTS
// ============================================================================
app.get('/api/admin/all-messages', async (req, res) => {
  try {
    const { section, teacherName, search } = req.query;
    const db = await connectToDatabase();
    
    let query = {};
    if (section && section !== 'all') {
      query.section = section;
    }
    if (teacherName && teacherName !== 'all') {
      query.teacherName = teacherName;
    }
    if (search && search.trim() !== '') {
      const searchRegex = new RegExp(search.trim(), 'i');
      query.$or = [
        { teacherName: searchRegex },
        { parentName: searchRegex },
        { parentPhone: searchRegex },
        { message: searchRegex }
      ];
    }
    
    const messages = await db.collection('teacher_messages').find(query).sort({ createdAt: -1 }).toArray();
    
    // Récupérer toutes les réponses associées à ces messages
    const messageIds = messages.map(m => String(m._id));
    const replies = await db.collection('teacher_replies').find({ messageId: { $in: messageIds } }).sort({ createdAt: 1 }).toArray();
    
    const repliesMap = {};
    replies.forEach(rep => {
      if (!repliesMap[rep.messageId]) repliesMap[rep.messageId] = [];
      repliesMap[rep.messageId].push(rep);
    });
    
    const enrichedMessages = messages.map(m => ({
      ...m,
      replies: repliesMap[String(m._id)] || []
    }));
    
    res.status(200).json({ success: true, total: enrichedMessages.length, messages: enrichedMessages });
  } catch (error) {
    console.error('Erreur GET /api/admin/all-messages:', error);
    res.status(500).json({ success: false, error: error.message, messages: [] });
  }
});

app.delete('/api/admin/delete-message/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ success: false, error: 'ID requis' });
    const db = await connectToDatabase();
    const objId = new (require('mongodb').ObjectId)(id);
    await db.collection('teacher_messages').deleteOne({ _id: objId });
    await db.collection('teacher_replies').deleteMany({ messageId: id });
    res.status(200).json({ success: true, message: 'Message et réponses supprimés avec succès.' });
  } catch (error) {
    console.error('Erreur DELETE /api/admin/delete-message:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// ROUTES ADMIN : GESTION DE LA PUBLICATION ET AUTORISATION DES PLANS AUX PARENTS
// ============================================================================
app.get('/api/plan-publication-status', async (req, res) => {
  try {
    const { section } = req.query;
    const db = await connectToDatabase();
    let query = {};
    if (section && section !== 'all') {
      query.section = section;
    }
    const list = await db.collection('published_plans').find(query).toArray();
    const statusMap = {};
    list.forEach(item => {
      statusMap[item.week] = Boolean(item.published ?? item.isPublishedToParents);
    });
    res.status(200).json({ success: true, publishedPlans: list, statusMap });
  } catch (error) {
    console.error('Erreur GET /api/plan-publication-status:', error);
    res.status(500).json({ success: false, error: error.message, publishedPlans: [], statusMap: {} });
  }
});

app.post('/api/admin/toggle-plan-publication', async (req, res) => {
  try {
    const rawWeek = req.body.week ?? req.body.weekNumber;
    const section = req.body.section || 'garcons';
    const published = req.body.published ?? req.body.isPublishedToParents;
    const updatedBy = req.body.updatedBy || req.body.adminUser || 'Admin';

    const weekNumber = parseInt(rawWeek, 10);
    if (isNaN(weekNumber) || !section) {
      return res.status(400).json({ success: false, error: 'Semaine ou section invalide.' });
    }
    const db = await connectToDatabase();
    const isPub = Boolean(published);
    const sectionsToUpdate = (section === 'all') ? ['garcons', 'filles', 'primaire', 'maternelle', 'all'] : [section];

    for (const secKey of sectionsToUpdate) {
      const docId = `${secKey}_${weekNumber}`;
      await db.collection('published_plans').updateOne(
        { _id: docId },
        {
          $set: {
            week: weekNumber,
            section: secKey,
            published: isPub,
            isPublishedToParents: isPub,
            updatedAt: new Date(),
            updatedBy: updatedBy
          }
        },
        { upsert: true }
      );
    }
    
    console.log(`📢 [PUBLICATION] Semaine S${weekNumber} (${section} -> ${sectionsToUpdate.join(', ')}) -> ${isPub ? 'PUBLIÉE AUX PARENTS' : 'MASQUÉE'}`);
    res.status(200).json({ success: true, week: weekNumber, weekNumber, section, published: isPub, isPublishedToParents: isPub });
  } catch (error) {
    console.error('Erreur POST /api/admin/toggle-plan-publication:', error);
    res.status(500).json({ success: false, error: error.message, message: error.message });
  }
});

app.post('/api/translate-text', async (req, res) => {
  try {
    const { text, targetLang } = req.body;
    if (!text) return res.status(400).json({ error: 'Texte requis' });
    const translations = {
      'Fait': 'أنجز', 'Non Fait': 'لم ينجز', 'Partiellement Fait': 'أنجز جزئياً', 'Absent': 'غائب',
      'Excellent': 'ممتاز', 'Très bien': 'جيد جداً', 'Bien': 'جيد', 'Moyen': 'متوسط', 'Faible': 'ضعيف',
      'أنجز': 'Fait', 'لم ينجز': 'Non Fait', 'أنجز جزئياً': 'Partiellement Fait', 'غائب': 'Absent'
    };
    let translatedText = text;
    for (const [key, val] of Object.entries(translations)) {
      translatedText = translatedText.replace(new RegExp(key, 'gi'), val);
    }
    res.status(200).json({ originalText: text, translatedText, targetLang });
  } catch (e) {
    res.status(500).json({ originalText: text, translatedText: text });
  }
});

app.get('/api/general-evaluations', async (req, res) => {
  try {
    const allowedSections = ['garcons', 'filles', 'primaire', 'maternelle'];
    const rawSec = typeof req.query.section === 'string' ? req.query.section.trim().toLowerCase() : 'garcons';
    const section = allowedSections.includes(rawSec) ? rawSec : 'garcons';
    const filterStudent = typeof req.query.student === 'string' ? req.query.student.trim() : '';
    const filterClasse = typeof req.query.classe === 'string' ? req.query.classe.trim() : (typeof req.query.class === 'string' ? req.query.class.trim() : '');
    const forceRefresh = req.query.force === 'true';

    if (forceRefresh) {
      generalEvaluationsCache.delete(section);
    }

    const db = await connectToDatabase();
    const results = await runDeduplicatedCacheFetch(generalEvaluationsCache, section, 45 * 1000, async () => {
      const evalSectionFilter = section === 'garcons'
        ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
        : { section: section };

      const [authoritativeList, rawEvaluations, studentGradesDocs, directStudentGradesColDocs, planDocs] = await Promise.all([
        getAuthoritativeStudents(db, section),
        getCachedSectionEvaluations(db, section),
        db.collection('student_grades').find(evalSectionFilter).toArray().catch(() => []),
        db.collection('studentGrades').find(evalSectionFilter).toArray().catch(() => []),
        getCachedSectionPlans(db, section)
      ]);

      // Appliquer la règle des 2 semaines : tout devoir non évalué après 2 semaines est considéré Fait avec 10/10
      const evaluations = buildTwoWeekAutoEvaluationsForSection(planDocs, rawEvaluations, authoritativeList, section);

      const classSubjectsMap = {};
    planDocs.forEach(doc => {
      if (!Array.isArray(doc.data)) return;
      doc.data.forEach(r => {
        const rawCls = r[findKey(r, 'Classe')];
        const rawMat = r[findKey(r, 'Matière')];
        if (!rawCls || !rawMat) return;
        const mTrim = String(rawMat).trim();
        if (!mTrim || mTrim === '—' || mTrim === '-') return;
        const cNorm = normalizeStudentClass(rawCls) || String(rawCls).trim();
        if (!classSubjectsMap[cNorm]) classSubjectsMap[cNorm] = new Set();
        classSubjectsMap[cNorm].add(mTrim);
      });
    });

    // 1. Initialiser les fiches de suivi pour TOUS les élèves enregistrés par l'admin dans la section
    const studentEvaluations = {};
    for (const st of authoritativeList) {
      const key = `${st.class}|||${st.name}`;
      const initBySubj = {};
      const cSubjs = classSubjectsMap[st.class] || new Set();
      cSubjs.forEach(subj => {
        initBySubj[subj] = { behaviors: [], participations: [], statuses: [], directCwScores: [], directHwScores: [] };
      });
      studentEvaluations[key] = {
        classe: st.class,
        student: st.name,
        photo: st.photo || '',
        behaviors: [], participations: [], statuses: [],
        directCwScores: [], directHwScores: [],
        bySubject: initBySubj
      };
    }

    // 2. Associer chaque évaluation quotidienne à son élève officiel admin
    evaluations.forEach(ev => {
      const matched = matchAdminStudent(ev.studentName, ev.class, authoritativeList);
      const sName = matched ? matched.name : (ev.studentName || '').trim();
      const cName = matched ? matched.class : (normalizeStudentClass(ev.class) || ev.class);
      if (!sName || !cName) return;

      const key = `${cName}|||${sName}`;
      if (!studentEvaluations[key]) {
        studentEvaluations[key] = {
          classe: cName,
          student: sName,
          behaviors: [], participations: [], statuses: [],
          directCwScores: [], directHwScores: [],
          bySubject: {}
        };
      }
      const sd = studentEvaluations[key];
      const subj = (ev.subject || '').trim();
      if (subj && !sd.bySubject[subj]) {
        sd.bySubject[subj] = { behaviors: [], participations: [], statuses: [], directCwScores: [], directHwScores: [] };
      }
      const bNum = parseFloat(ev.behavior);
      const pNum = parseFloat(ev.participation);
      if (!isNaN(bNum)) { sd.behaviors.push(bNum); if (subj) sd.bySubject[subj].behaviors.push(bNum); }
      if (!isNaN(pNum)) { sd.participations.push(pNum); if (subj) sd.bySubject[subj].participations.push(pNum); }
      if (ev.status) { sd.statuses.push(ev.status); if (subj) sd.bySubject[subj].statuses.push(ev.status); }
    });

    // 3. Intégrer également les notes saisies dans student_grades et studentGrades (Participation/Classwork & Devoirs/Homework) pour la cumulation continue
    studentGradesDocs.forEach(gDoc => {
      const gStudent = gDoc.student || gDoc.studentName || '';
      const gClass = gDoc.classe || gDoc.class || '';
      const matched = matchAdminStudent(gStudent, gClass, authoritativeList);
      const sName = matched ? matched.name : String(gStudent).trim();
      const cName = matched ? matched.class : (normalizeStudentClass(gClass) || String(gClass).trim());
      if (!sName || !cName) return;

      const key = `${cName}|||${sName}`;
      if (!studentEvaluations[key]) return;
      const sd = studentEvaluations[key];
      const subjectsObj = gDoc.subjects || {};
      for (const [subjName, subjVals] of Object.entries(subjectsObj)) {
        const cleanSubj = String(subjName || '').trim();
        if (!cleanSubj || !subjVals || typeof subjVals !== 'object') continue;
        if (!sd.bySubject[cleanSubj]) {
          sd.bySubject[cleanSubj] = { behaviors: [], participations: [], statuses: [], directCwScores: [], directHwScores: [] };
        }
        const cwVal = parseFloat(subjVals.participation ?? subjVals.classwork);
        const hwVal = parseFloat(subjVals.devoirs ?? subjVals.homework);
        if (!isNaN(cwVal) && cwVal >= 0) {
          sd.directCwScores.push(cwVal);
          sd.bySubject[cleanSubj].directCwScores.push(cwVal);
        }
        if (!isNaN(hwVal) && hwVal >= 0) {
          sd.directHwScores.push(hwVal);
          sd.bySubject[cleanSubj].directHwScores.push(hwVal);
        }
      }
    });

    directStudentGradesColDocs.forEach(gRow => {
      const gStudent = gRow.studentName || gRow.student || '';
      const gClass = gRow.classe || gRow.class || '';
      const cleanSubj = String(gRow.subject || '').trim();
      if (!gStudent || !cleanSubj) return;
      const matched = matchAdminStudent(gStudent, gClass, authoritativeList);
      const sName = matched ? matched.name : String(gStudent).trim();
      const cName = matched ? matched.class : (normalizeStudentClass(gClass) || String(gClass).trim());
      if (!sName || !cName) return;
      const key = `${cName}|||${sName}`;
      if (!studentEvaluations[key]) return;
      const sd = studentEvaluations[key];
      if (!sd.bySubject[cleanSubj]) {
        sd.bySubject[cleanSubj] = { behaviors: [], participations: [], statuses: [], directCwScores: [], directHwScores: [] };
      }
      const cwVal = parseFloat(gRow.cw);
      const hwVal = parseFloat(gRow.hw);
      if (!isNaN(cwVal) && cwVal >= 0) {
        sd.directCwScores.push(cwVal);
        sd.bySubject[cleanSubj].directCwScores.push(cwVal);
      }
      if (!isNaN(hwVal) && hwVal >= 0) {
        sd.directHwScores.push(hwVal);
        sd.bySubject[cleanSubj].directHwScores.push(hwVal);
      }
    });

    function calcScores(behaviors, participations, statuses, isPEI1, directCwScores = [], directHwScores = []) {
      const maxPB = isPEI1 ? 30 : 20;
      const hasDailyPB = behaviors.length > 0 || participations.length > 0;
      const avgB = behaviors.length > 0 ? behaviors.reduce((a, b) => a + b, 0) / behaviors.length : (participations.length > 0 ? participations.reduce((a, b) => a + b, 0) / participations.length : 10);
      const avgP = participations.length > 0 ? participations.reduce((a, b) => a + b, 0) / participations.length : (behaviors.length > 0 ? avgB : 10);
      let rawPB = ((avgB + avgP) / 2) / 10 * maxPB;

      if (directCwScores.length > 0) {
        const avgDirectCw = directCwScores.reduce((a, b) => a + b, 0) / directCwScores.length;
        rawPB = hasDailyPB ? ((rawPB + avgDirectCw) / 2) : avgDirectCw;
      } else if (!hasDailyPB) {
        rawPB = maxPB;
      }
      // Arrondi à un chiffre d'unité (pas de virgule) pour CW
      const participationBehaviorScore = Math.min(maxPB, Math.max(0, Math.round(rawPB)));
      
      const activeStatuses = statuses.filter(s => s !== 'Absent');
      const total = activeStatuses.length;
      const done = activeStatuses.filter(s => s === 'Fait').length;
      const partial = activeStatuses.filter(s => s === 'Partiellement Fait').length;
      const nonFait = activeStatuses.filter(s => s === 'Non Fait').length;
      let homeworkRate = total > 0 ? Math.round(((done + partial * 0.5) / total) * 100) : 100;
      let rawHW = total > 0 ? (((done + partial * 0.5) / total) * 20) : 20;

      if (directHwScores.length > 0) {
        const avgDirectHw = directHwScores.reduce((a, b) => a + b, 0) / directHwScores.length;
        rawHW = total > 0 ? ((rawHW + avgDirectHw) / 2) : avgDirectHw;
        homeworkRate = Math.min(100, Math.max(0, Math.round((rawHW / 20) * 100)));
      }
      // Arrondi à un chiffre d'unité (pas de virgule) pour HW
      const homeworkScore = Math.min(20, Math.max(0, Math.round(rawHW)));

      const participationRate = Math.min(100, Math.max(0, Math.round((avgP / 10) * 100)));
      const behaviorRate = Math.min(100, Math.max(0, Math.round((avgB / 10) * 100)));
      const cwRate = Math.min(100, Math.max(0, Math.round((participationBehaviorScore / maxPB) * 100)));

      // Calcul de la progression globale sur 100% : Devoirs (40%), Participation & Comportement (60%)
      let overallProgress = Math.round(homeworkRate * 0.40 + cwRate * 0.60);
      overallProgress = Math.min(100, Math.max(0, overallProgress));

      return {
        participationBehaviorScore,
        classworkScore: participationBehaviorScore,
        homeworkScore,
        maxPB,
        maxCW: maxPB,
        maxHW: 20,
        cwRate,
        avgB: Math.round(avgB),
        avgP: Math.round(avgP),
        participationRate,
        behaviorRate,
        homeworkRate,
        overallProgress,
        totalHw: statuses.length,
        doneCount: done,
        partialCount: partial,
        nonFaitCount: nonFait,
        evalCount: behaviors.length + participations.length + statuses.length + directCwScores.length + directHwScores.length
      };
    }

      const computedResults = Object.values(studentEvaluations).map(sd => {
      const isPEI1 = String(sd.classe || '').toUpperCase().includes('PEI1');
      const maxPB = isPEI1 ? 30 : 20;
      const global = calcScores(sd.behaviors, sd.participations, sd.statuses, isPEI1, sd.directCwScores, sd.directHwScores);
      const subjectScores = {};
      for (const [subj, data] of Object.entries(sd.bySubject)) {
        subjectScores[subj] = calcScores(data.behaviors, data.participations, data.statuses, isPEI1, data.directCwScores, data.directHwScores);
      }
      return {
        classe: sd.classe,
        student: sd.student,
        isPEI1,
        maxPB,
        maxCW: maxPB,
        maxHW: 20,
        participationBehaviorScore: global.participationBehaviorScore,
        classworkScore: global.classworkScore,
        homeworkScore: global.homeworkScore,
        cwRate: global.cwRate,
        totalScore: Math.round(global.participationBehaviorScore + global.homeworkScore),
        totalMax: maxPB + 20,
        overallProgress: global.overallProgress,
        homeworkRate: global.homeworkRate,
        participationRate: global.participationRate,
        behaviorRate: global.behaviorRate,
        avgParticipation: global.avgP,
        avgBehavior: global.avgB,
        totalHomeworks: global.totalHw,
        doneCount: global.doneCount,
        partialCount: global.partialCount,
        nonFaitCount: global.nonFaitCount,
        subjectScores
      };
    });

      // Tri stable par classe puis par nom d'élève dans le même ordre alphabétique officiel
      computedResults.sort((a, b) => {
        const clsComp = (a.classe || '').localeCompare(b.classe || '', 'fr', { numeric: true });
        if (clsComp !== 0) return clsComp;
        return (a.student || '').localeCompare(b.student || '', 'fr', { sensitivity: 'base', numeric: true });
      });

      return computedResults;
    });

    // Filtrage optionnel ultra-rapide par élève / classe (réduit la réponse de ~200Ko à ~2Ko dans l'Espace Parent)
    if (filterStudent) {
      const norm = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const targetS = norm(filterStudent);
      const targetC = norm(filterClasse);
      const matched = results.find(d => {
        const sNorm = norm(d.student);
        const cNorm = norm(d.classe);
        const nameOk = sNorm === targetS || sNorm.includes(targetS) || targetS.includes(sNorm);
        const clsOk = !targetC || cNorm === targetC || cNorm.includes(targetC) || targetC.includes(cNorm);
        return nameOk && clsOk;
      }) || results.find(d => norm(d.student) === targetS);
      return res.status(200).json(matched ? [matched] : []);
    }

    res.status(200).json(results);
  } catch (e) {
    console.error('Erreur /api/general-evaluations:', e);
    res.status(500).json([]);
  }
});

// Exclude transient editing snapshots at the database boundary. Projection
// never updates the stored records; every real lesson/homework field is retained.
const PLAN_WITHOUT_UI_COPY = { projection: { 'data._originalCopy': 0 } };
function buildWorkerPlanReadPipeline(section, week) {
  const docId = `${section}_${week}`;
  const matchWeek = { week, section };
  const lookup = (from, as, pipeline) => ({ $lookup: { from, as, pipeline } });
  return [
    { $match: { _id: docId } },
    { $limit: 1 },
    { $unset: 'data._originalCopy' },
    lookup('lessonPlans', '_cfLessonPlans', [
      { $match: matchWeek }, { $project: { _id: 1 } }
    ]),
    lookup('weeklyLessonPlans', '_cfWeeklyPlans', [
      { $match: matchWeek }, { $project: { classe: 1, _id: 0 } }
    ]),
    lookup('class_schedules', '_cfSchedules', [
      { $match: { section } }, { $limit: 1 }, { $project: { _id: 1 } }
    ]),
    lookup('class_subject_teachers', '_cfTeachers', [
      { $match: { section } }, { $project: { classe: 1, matiere: 1, enseignant: 1, _id: 0 } }
    ]),
    lookup('published_plans', '_cfPublication', [
      { $match: { $or: [
        { _id: docId }, { week, section }, { week: String(week), section },
        { _id: `all_${week}` }, { week, section: 'all' }
      ] } },
      { $limit: 1 }, { $project: { published: 1, isPublishedToParents: 1 } }
    ]),
    lookup('special_days', '_cfSpecialDays', [
      { $match: {
        $or: [{ section }, { section: 'all' }, { section: { $exists: false } }],
        week: { $in: [week, String(week)] }
      } }
    ])
  ];
}

app.get('/api/plans/:week', async (req, res) => {
  const weekNumber = parseInt(req.params.week, 10);
  const section = req.query.section || 'garcons';
  if (isNaN(weekNumber)) return res.status(400).json({ message: 'Semaine invalide.' });
  try {
    const db = await connectToDatabase();
    
    const docId = `${section}_${weekNumber}`;
    // In Workers, let Atlas join small related documents and discard UI-only
    // snapshots before BSON decoding. Nothing is written by this aggregation.
    let bundledPlan = null;
    if (IS_CLOUDFLARE_WORKER && !(db instanceof InMemoryDb) && typeof section === 'string') {
      try {
        bundledPlan = await db.collection('plans').aggregate(buildWorkerPlanReadPipeline(section, weekNumber)).next();
      } catch (err) {
        // Keep the original read path for Atlas versions/large legacy documents.
        console.warn('Lecture groupée du plan indisponible:', err.codeName || err.code || 'aggregate');
      }
    }
    let planDocument = bundledPlan || await db.collection('plans').findOne({ _id: docId }, PLAN_WITHOUT_UI_COPY);
    if (!planDocument) {
      planDocument = await db.collection('plans').findOne({
        $or: [
          { week: weekNumber, section: section },
          { week: String(weekNumber), section: section }
        ]
      }, PLAN_WITHOUT_UI_COPY);
      if (planDocument) {
        planDocument._id = docId;
        planDocument.section = section;
        planDocument.week = weekNumber;
        await db.collection('plans').updateOne(
          { _id: docId },
          { $set: planDocument },
          { upsert: true }
        );
      }
    }
    
    if (planDocument) {
      const [lessonPlans, weeklyPlans, existingSchedCount, subTeacherDocs, pubDoc, specialDays] = bundledPlan
        ? [bundledPlan._cfLessonPlans, bundledPlan._cfWeeklyPlans, bundledPlan._cfSchedules.length,
           bundledPlan._cfTeachers, bundledPlan._cfPublication[0] || null, bundledPlan._cfSpecialDays]
        : await Promise.all([
        db.collection('lessonPlans').find({ week: weekNumber, section: section }, { projection: { _id: 1 } }).toArray(),
        db.collection('weeklyLessonPlans').find({ week: weekNumber, section: section }, { projection: { classe: 1 } }).toArray(),
        db.collection('class_schedules').findOne({ section }, { projection: { _id: 1 } }).then(doc => doc ? 1 : 0).catch(() => 1),
        db.collection('class_subject_teachers').find({ section }).toArray(),
        db.collection('published_plans').findOne({
          $or: [
            { _id: `${section}_${weekNumber}` },
            { _id: `${section}_${String(weekNumber)}` },
            { week: weekNumber, section: section },
            { week: String(weekNumber), section: section },
            { _id: `all_${weekNumber}` },
            { week: weekNumber, section: 'all' }
          ]
        }),
        db.collection('special_days').find({
          $or: [{ section: section }, { section: 'all' }, { section: { $exists: false } }],
          $and: [{ $or: [{ week: weekNumber }, { week: String(weekNumber) }] }]
        }).toArray()
      ]);

      const availableLessonPlanIds = new Set(lessonPlans.map(lp => lp._id));
      const availableWeeklyPlans = weeklyPlans.map(p => p.classe);

      // Normalisation des classes de la section (sans jamais filtrer ni écraser le contenu du plan/Excel importé)
      let rawData = filterPlanDataBySection(planDocument.data || [], section);

      // Si des cours existent dans ce plan mais que class_schedules pour cette section est vide, synchroniser l'emploi du temps avec le plan
      if (!existingSchedCount && rawData.length > 0) {
        try {
          await syncScheduleAndTeachersFromPlanRows(db, rawData, section);
        } catch (e) {}
      }

      // Pré-indexation O(1) des liaisons Matière ➔ Enseignant pour éviter les scans linéaires par ligne
      const subTeacherExactMap = new Map();
      const subTeacherGlobalDocs = [];
      const subTeacherClassDocs = [];
      subTeacherDocs.forEach(d => {
        if (!d.enseignant || !d.enseignant.trim() || !d.matiere) return;
        const tTrim = d.enseignant.trim();
        if (d.classe && d.classe !== 'all') {
          const cleanC = cleanClassNameServer(d.classe) || d.classe.trim();
          subTeacherExactMap.set(`${cleanC.toLowerCase()}_${d.matiere.trim().toLowerCase()}`, tTrim);
          subTeacherClassDocs.push({ ...d, _cleanClassLower: cleanC.toLowerCase(), _ensTrim: tTrim });
        } else {
          subTeacherGlobalDocs.push({ ...d, _ensTrim: tTrim });
        }
      });

      const enrichedData = rawData.map(row => {
        const ensKey = findKey(row, 'Enseignant') || 'Enseignant';
        const clsKey = findKey(row, 'Classe') || 'Classe';
        let enseignant = String(row[ensKey] || '').trim();
        const classe = cleanClassNameServer(row[clsKey]) || String(row[clsKey] || '').trim();
        if (classe) row[clsKey] = classe;
        const matiere = row[findKey(row, 'Matière')] || '';
        const periode = row[findKey(row, 'Période')] || '';
        const jour = row[findKey(row, 'Jour')] || '';

        const isPlaceholderSubj = !matiere || !String(matiere).trim() || String(matiere).trim() === '—' || String(matiere).trim() === '-';

        // Si l'enseignant est déjà défini dans l'Excel / le plan, on le conserve tel quel.
        // On n'utilise class_subject_teachers que si l'enseignant de la ligne est vide.
        if (!isPlaceholderSubj && (!enseignant || enseignant === '—' || enseignant === '-') && classe && matiere && subTeacherDocs.length > 0) {
          const exactFast = subTeacherExactMap.get(`${classe.toLowerCase()}_${String(matiere).trim().toLowerCase()}`);
          if (exactFast) {
            enseignant = exactFast;
            row[ensKey] = enseignant;
          } else {
            const clsLower = classe.toLowerCase();
            const exactClassLinkedDoc = subTeacherClassDocs.find(d =>
              (d._cleanClassLower === clsLower || isClassMatchServer(d.classe, classe)) &&
              isEquivalentSubjectServer(d.matiere, matiere)
            );
            if (exactClassLinkedDoc) {
              enseignant = exactClassLinkedDoc._ensTrim;
              row[ensKey] = enseignant;
            } else {
              const globalLinkedDoc = subTeacherGlobalDocs.find(d => isEquivalentSubjectServer(d.matiere, matiere));
              if (globalLinkedDoc) {
                enseignant = globalLinkedDoc._ensTrim;
                row[ensKey] = enseignant;
              }
            }
          }
        }
        
        if (availableLessonPlanIds.size > 0) {
          const potentialLessonPlanId = `${section}_${weekNumber}_${enseignant}_${classe}_${matiere}_${periode}_${jour}`.replace(/\s+/g, '_');
          if (availableLessonPlanIds.has(potentialLessonPlanId)) {
            return { ...row, lessonPlanId: potentialLessonPlanId };
          }
          const fallbackId = `${weekNumber}_${enseignant}_${classe}_${matiere}_${periode}_${jour}`.replace(/\s+/g, '_');
          if (availableLessonPlanIds.has(fallbackId)) {
            return { ...row, lessonPlanId: fallbackId };
          }
        }
        return row;
      });

      // Garantie absolue de toutes les périodes de 1 à 8 pour chaque jour et chaque classe (sans aucun doublon)
      const finalSectionData = ensureAllPeriods1To8ForPlan(enrichedData, section, weekNumber);
      
      const isPublishedToParents = (pubDoc && (pubDoc.published !== undefined || pubDoc.isPublishedToParents !== undefined))
        ? Boolean(pubDoc.published ?? pubDoc.isPublishedToParents)
        : (finalSectionData && finalSectionData.length > 0);

      (specialDays || []).forEach(d => {
        if ((!d.photos || d.photos.length === 0) && /f[eê]te\s*nationale/i.test(d.title || '')) {
          d.photos = [{
            url: 'https://drive.google.com/thumbnail?id=1tLpelITZSuch6gckvasulKDnm__aeF78&sz=w2560',
            caption: 'Célébration Fête Nationale'
          }];
        }
      });

      res.status(200).json({ 
          planData: finalSectionData, 
          classNotes: planDocument.classNotes || {},
          classNotesPhotos: planDocument.classNotesPhotos || {},
          classNotesEnabled: planDocument.classNotesEnabled || {},
          availableWeeklyPlans: availableWeeklyPlans,
          isPublishedToParents: isPublishedToParents,
          specialDays: specialDays || []
      });
    } else {
      // Chercher si un emploi du temps canonique existe déjà pour les classes de cette section afin de pré-peupler proprement la semaine
      let canonicalTemplatesDocs = await db.collection('class_schedules').find({ section }).toArray();
      if (!canonicalTemplatesDocs || canonicalTemplatesDocs.length === 0) {
        // Chercher un autre plan de la même section pour en extraire la structure d'emploi du temps
        const otherSecPlans = await db.collection('plans').find({ section }, PLAN_WITHOUT_UI_COPY).toArray();
        let bestPlan = null;
        let bestCount = 0;
        for (const sp of otherSecPlans) {
          const validCount = (sp.data || []).filter(r => {
            const m = String(r[findKey(r, 'Matière')] || r.Matière || '').trim();
            return m && m !== '—' && m !== '-';
          }).length;
          if (validCount > bestCount) {
            bestCount = validCount;
            bestPlan = sp;
          }
        }
        if (bestPlan && Array.isArray(bestPlan.data) && bestCount > 0) {
          await syncScheduleAndTeachersFromPlanRows(db, bestPlan.data, section);
          canonicalTemplatesDocs = await db.collection('class_schedules').find({ section }).toArray();
        }
      }
      const templateRows = [];
      if (canonicalTemplatesDocs && canonicalTemplatesDocs.length > 0) {
        canonicalTemplatesDocs.forEach(tDoc => {
          const cleanCls = cleanClassNameServer(tDoc.classe) || tDoc.classe;
          if (cleanCls && isClassAllowedInSection(cleanCls, section) && Array.isArray(tDoc.slots)) {
            tDoc.slots.forEach(s => {
              if (s.matiere && String(s.matiere).trim() && String(s.matiere).trim() !== '—' && String(s.matiere).trim() !== '-') {
                const cleanEns = (s.enseignant && isTeacherAllowedInSection(s.enseignant, section)) ? String(s.enseignant).trim() : '';
                templateRows.push({
                  'Enseignant': cleanEns,
                  'Jour': s.jour,
                  'Période': String(s.periode),
                  'Classe': cleanCls,
                  'Matière': s.matiere,
                  'Leçon': '',
                  'Travaux de classe': '',
                  'Support': '',
                  'Devoirs': '',
                  '_section': section
                });
              }
            });
          }
        });
      }
      const defaultEmptyData = ensureAllPeriods1To8ForPlan(templateRows, section, weekNumber);
      const pubDoc = await db.collection('published_plans').findOne({
        $or: [
          { _id: `${section}_${weekNumber}` },
          { _id: `${section}_${String(weekNumber)}` },
          { week: weekNumber, section: section },
          { week: String(weekNumber), section: section },
          { _id: `all_${weekNumber}` },
          { week: weekNumber, section: 'all' }
        ]
      });
      const isPublishedToParents = pubDoc ? Boolean(pubDoc.published ?? pubDoc.isPublishedToParents) : false;
      const specialDays = await db.collection('special_days').find({ 
        $or: [{ section: section }, { section: 'all' }, { section: { $exists: false } }],
        $and: [{ $or: [{ week: weekNumber }, { week: String(weekNumber) }] }]
      }).toArray();
      (specialDays || []).forEach(d => {
        if ((!d.photos || d.photos.length === 0) && /f[eê]te\s*nationale/i.test(d.title || '')) {
          d.photos = [{
            url: 'https://drive.google.com/thumbnail?id=1tLpelITZSuch6gckvasulKDnm__aeF78&sz=w2560',
            caption: 'Célébration Fête Nationale'
          }];
        }
      });
      res.status(200).json({ planData: defaultEmptyData, classNotes: {}, classNotesPhotos: {}, classNotesEnabled: {}, availableWeeklyPlans: [], isPublishedToParents, specialDays: specialDays || [] });
    }
  } catch (error) {
    console.error('Erreur MongoDB /plans/:week:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Synchroniser automatiquement class_schedules et class_subject_teachers à partir des lignes du Tableau de Saisie (ex: import Excel)
async function syncScheduleAndTeachersFromPlanRows(db, rows, section) {
  if (!db || !Array.isArray(rows) || rows.length === 0) return;
  try {
    const isPlaceholderMat = (m) => {
      const s = String(m || '').trim();
      return !s || s === '—' || s === '-' || s === '–';
    };

    const classSlotsMap = new Map();
    const canonicalClassNames = new Map();

    rows.forEach(row => {
      if (!row || typeof row !== 'object') return;
      const rawClsInput = String(row[findKey(row, 'Classe')] || row.Classe || row.classe || '').trim();
      const rawCls = cleanClassNameServer(rawClsInput);
      if (!rawCls || rawCls === '—' || rawCls === '-') return;

      const clsLow = rawCls.toLowerCase();
      if (!canonicalClassNames.has(clsLow)) {
        canonicalClassNames.set(clsLow, rawCls);
      }
      const clsName = canonicalClassNames.get(clsLow);
      if (!classSlotsMap.has(clsName)) {
        classSlotsMap.set(clsName, new Map());
      }

      const mat = String(row[findKey(row, 'Matière')] || row['Matière'] || row.matiere || '').trim();
      if (isPlaceholderMat(mat)) return;

      const rawJour = row[findKey(row, 'Jour')] || row['Jour'] || row.jour || '';
      const day = (typeof extractDayNameFromString === 'function' ? extractDayNameFromString(rawJour) : rawJour) || String(rawJour).trim();
      const rawPer = row[findKey(row, 'Période')] || row['Période'] || row.periode || '1';
      const per = String(rawPer).replace(/[^0-9]/g, '') || '1';
      const ens = String(row[findKey(row, 'Enseignant')] || row['Enseignant'] || row.enseignant || '').trim();

      if (!day || !per) return;
      const slotKey = `${day.toLowerCase()}_${per}`;
      const existing = classSlotsMap.get(clsName).get(slotKey);
      if (!existing || (!existing.enseignant && ens && ens !== '—')) {
        classSlotsMap.get(clsName).set(slotKey, {
          jour: day,
          periode: String(per),
          matiere: mat,
          enseignant: (ens && ens !== '—' && ens !== '-') ? ens : (existing?.enseignant || ''),
          hasContent: true
        });
      }
    });

    const uploadedClasses = Array.from(classSlotsMap.keys());
    if (uploadedClasses.length === 0) return;

    const now = new Date();
    // Supprimer de class_schedules toute classe de cette section qui n'existe plus dans le plan importé
    await db.collection('class_schedules').deleteMany({
      section,
      classe: { $nin: uploadedClasses }
    });

    const scheduleOps = [];
    const cstOpsMap = new Map();

    for (const cls of uploadedClasses) {
      const slots = Array.from(classSlotsMap.get(cls).values());
      scheduleOps.push({
        updateOne: {
          filter: { section, classe: cls },
          update: {
            $set: {
              section,
              classe: cls,
              slots,
              updatedAt: now
            }
          },
          upsert: true
        }
      });

      for (const s of slots) {
        if (s.matiere && s.enseignant && s.enseignant !== '—' && s.enseignant !== '-') {
          const cstKey = `${cls}__${s.matiere}`;
          cstOpsMap.set(cstKey, {
            updateOne: {
              filter: { section, classe: cls, matiere: s.matiere },
              update: {
                $set: {
                  section,
                  classe: cls,
                  matiere: s.matiere,
                  enseignant: s.enseignant,
                  updatedAt: now
                }
              },
              upsert: true
            }
          });
        }
      }
    }

    const writeTasks = [];
    if (scheduleOps.length > 0) writeTasks.push(db.collection('class_schedules').bulkWrite(scheduleOps));
    if (cstOpsMap.size > 0) writeTasks.push(db.collection('class_subject_teachers').bulkWrite(Array.from(cstOpsMap.values())));
    if (writeTasks.length > 0) await Promise.all(writeTasks);

    // Mettre à jour la visibilité des classes pour que l'Emploi du Temps et le Tableau de Saisie aient strictement les mêmes classes
    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          visibleClasses: uploadedClasses.sort(),
          hiddenClasses: [],
          updatedAt: now
        }
      },
      { upsert: true }
    );
  } catch (err) {
    console.warn('Note syncScheduleAndTeachersFromPlanRows:', err.message);
  }
}

app.post('/api/save-plan', async (req, res) => {
  const weekNumber = parseInt(req.body.week, 10);
  const data = req.body.data;
  const rawSection = String(req.body.section || 'garcons').toLowerCase().trim();
  const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(rawSection) ? rawSection : 'garcons';
  if (isNaN(weekNumber) || !Array.isArray(data)) return res.status(400).json({ message: 'Données invalides.' });
  try {
    const db = await connectToDatabase();
    const docId = `${section}_${weekNumber}`;
    const now = new Date();

    // Filtrer strictement les données pour exclure les cours des autres sections
    const cleanSectionData = filterPlanDataBySection(data, section);
    const completedData = ensureAllPeriods1To8ForPlan(cleanSectionData, section, weekNumber);

    // Récupérer le plan existant pour préserver les notes, leçons et devoirs saisis par les enseignants UNIQUEMENT si la matière correspond au créneau
    const existingDoc = await db.collection('plans').findOne({ _id: docId }, PLAN_WITHOUT_UI_COPY);
    const existingData = (existingDoc && Array.isArray(existingDoc.data)) ? existingDoc.data : [];

    const mergedData = completedData.map(item => {
      if (!item || typeof item !== 'object') return item;
      const stamped = { ...item, _section: section };
      const itemMat = String(stamped[findKey(stamped, 'Matière') || 'Matière'] || '').trim();
      const isPlaceholder = !itemMat || itemMat === '—' || itemMat === '-';
      if (isPlaceholder) return stamped;

      const match = existingData.find(oldRow => {
        if (!matchPlanRow(oldRow, stamped)) return false;
        const oldMat = String(oldRow[findKey(oldRow, 'Matière') || 'Matière'] || '').trim();
        return oldMat && isEquivalentSubjectServer(oldMat, itemMat);
      });
      if (match) {
        const preserved = { ...stamped };
        ['Leçon', 'Devoirs', 'Remarques', 'Notes', 'Travaux de classe', 'Support', 'Observation'].forEach(field => {
          const val = String(preserved[field] || '').trim();
          const oldVal = String(match[field] || '').trim();
          if ((!val || val === '—' || val === '-') && oldVal && oldVal !== '—' && oldVal !== '-') {
            preserved[field] = match[field];
          }
        });
        return preserved;
      }
      return stamped;
    });

    await db.collection('plans').updateOne(
      { _id: docId },
      { 
        $set: { 
          _id: docId,
          week: weekNumber, 
          section: section, 
          data: mergedData, 
          updatedAt: now 
        } 
      },
      { upsert: true }
    );

    // Synchroniser immédiatement l'emploi du temps, la publication parents et les devoirs suivi avec le plan enregistré
    await syncScheduleAndTeachersFromPlanRows(db, mergedData, section);
    await db.collection('published_plans').updateOne(
      { _id: docId },
      { $set: { _id: docId, section, week: weekNumber, published: true, isPublishedToParents: true, publishedAt: now } },
      { upsert: true }
    );
    await syncHomeworksFromPlanRowsToSuivi(db, mergedData, section, weekNumber);
    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    invalidateSectionCaches(section);
    console.log(`💾 [Save Plan] S${weekNumber} (${section}): ${mergedData.length} lignes enregistrées et synchronisées avec l'emploi du temps et le suivi.`);
    res.status(200).json({ 
      success: true,
      message: `Plan S${weekNumber} pour la section ${section} enregistré et synchronisé avec l'emploi du temps et le suivi.`,
      section: section,
      week: weekNumber
    });
  } catch (error) {
    console.error('Erreur MongoDB /save-plan:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Enregistrement d'un plan Excel vers plusieurs semaines pour chaque section séparée
app.post('/api/save-multiple-weeks', async (req, res) => {
  try {
    const { weeks, data, section: rawSection = 'garcons' } = req.body;
    const cleanSection = String(rawSection || 'garcons').toLowerCase().trim();
    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(cleanSection) ? cleanSection : 'garcons';

    if (!Array.isArray(weeks) || weeks.length === 0 || !Array.isArray(data) || data.length === 0) {
      return res.status(400).json({ message: 'Données ou liste de semaines invalides.' });
    }
    const validWeeks = weeks.map(w => parseInt(w, 10)).filter(w => !isNaN(w) && w >= 1 && w <= 38);
    if (validWeeks.length === 0) {
      return res.status(400).json({ message: 'Aucune semaine valide sélectionnée.' });
    }
    const db = await connectToDatabase();
    const now = new Date();

    // Filtrer strictement les données pour exclure toute autre section
    const cleanSectionData = filterPlanDataBySection(data, section);

    // Récupérer les documents existants pour ces semaines afin de PRÉSERVER les notes et données saisies par les enseignants !
    const existingDocs = await db.collection('plans').find({ _id: { $in: validWeeks.map(w => `${section}_${w}`) } }).toArray();
    const existingMap = new Map();
    existingDocs.forEach(d => existingMap.set(d._id, d));

    const mergedByWeek = new Map();
    const operations = validWeeks.map(w => {
      const docId = `${section}_${w}`;
      const existingDoc = existingMap.get(docId);
      const existingData = (existingDoc && Array.isArray(existingDoc.data)) ? existingDoc.data : [];

      const completedWeekData = ensureAllPeriods1To8ForPlan(cleanSectionData, section, w);

      // Fusionner les données pour ne JAMAIS supprimer ou écraser les notes, leçons ou devoirs saisis par les enseignants
      const mergedData = completedWeekData.map(newItem => {
        if (!newItem || typeof newItem !== 'object') return newItem;
        const stamped = { ...newItem, _section: section };

        // Trouver la ligne existante correspondante
        const match = existingData.find(oldRow => matchPlanRow(oldRow, stamped));
        if (match) {
          const preserved = { ...stamped };
          ['Leçon', 'Devoirs', 'Remarques', 'Notes', 'Travaux de classe', 'Support', 'Observation'].forEach(field => {
            if ((!preserved[field] || String(preserved[field]).trim() === '') && match[field] && String(match[field]).trim() !== '') {
              preserved[field] = match[field];
            }
          });
          return preserved;
        }
        return stamped;
      });
      mergedByWeek.set(w, mergedData);

      return {
        updateOne: {
          filter: { _id: docId },
          update: { 
            $set: { 
              _id: docId,
              week: w, 
              section: section, 
              data: mergedData, 
              updatedAt: now 
            }
          },
          upsert: true
        }
      };
    });

    await db.collection('plans').bulkWrite(operations);
    // Synchroniser immédiatement l'emploi du temps, la publication parents et les devoirs du suivi
    await syncScheduleAndTeachersFromPlanRows(db, cleanSectionData, section);
    for (const w of validWeeks) {
      const docId = `${section}_${w}`;
      await db.collection('published_plans').updateOne(
        { _id: docId },
        { $set: { _id: docId, section, week: w, published: true, isPublishedToParents: true, publishedAt: now } },
        { upsert: true }
      );
      await syncHomeworksFromPlanRowsToSuivi(db, mergedByWeek.get(w) || cleanSectionData, section, w);
    }
    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`[Multi-Weeks Upload] ${cleanSectionData.length} lignes appliquées aux semaines ${validWeeks.join(', ')} et synchronisées avec l'emploi du temps et le suivi (${section}).`);
    res.status(200).json({ 
      success: true,
      message: `Fichier Excel appliqué avec succès à ${validWeeks.length} semaine(s) pour la section ${section} et synchronisé avec l'emploi du temps et le suivi.`,
      savedWeeks: validWeeks,
      section: section
    });
  } catch (error) {
    console.error('Erreur MongoDB /api/save-multiple-weeks:', error);
    res.status(500).json({ message: 'Erreur lors de l\'enregistrement multi-semaines: ' + error.message });
  }
});

app.post('/api/save-notes', async (req, res) => {
  const weekNumber = parseInt(req.body.week, 10);
  const {
    classe,
    notes,
    photoUrl = '',
    notesPhoto = '',
    section = 'garcons',
    applyNote = true,
    applyScope = 'single',
    targetClasses = []
  } = req.body;

  const cleanSection = typeof section === 'string' ? section.trim().toLowerCase() : 'garcons';
  const scope = ['single', 'all', 'selected'].includes(applyScope) ? applyScope : 'single';
  const isNoteApplied = applyNote !== false;

  if (isNaN(weekNumber)) return res.status(400).json({ message: 'Semaine invalide.' });
  if (scope === 'single' && (!classe || typeof classe !== 'string')) {
    return res.status(400).json({ message: 'Classe requise.' });
  }

  const sanitizeClassKey = (c) => {
    if (typeof c !== 'string') return '';
    const trimmed = c.trim();
    if (!trimmed || trimmed.includes('$') || trimmed.includes('.')) return '';
    return trimmed;
  };

  try {
    const db = await connectToDatabase();
    const docId = `${cleanSection}_${weekNumber}`;
    const existingDoc = await db.collection('plans').findOne({ _id: docId });

    // Déterminer la liste exacte des classes ciblées
    let resolvedClasses = [];
    if (scope === 'all') {
      const classSet = new Set();
      const defaultSecClasses = cleanSection === 'maternelle'
        ? ['PS', 'MS', 'GS']
        : (cleanSection === 'primaire'
            ? ['PP1', 'PP2', 'PP3', 'PP4', 'PP5']
            : ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2']);
      defaultSecClasses.forEach(c => classSet.add(c));
      if (Array.isArray(targetClasses)) {
        targetClasses.forEach(c => {
          const s = sanitizeClassKey(c);
          if (s) classSet.add(s);
        });
      }
      if (existingDoc && Array.isArray(existingDoc.data)) {
        existingDoc.data.forEach(r => {
          const k = findKey(r, 'Classe');
          const c = k ? sanitizeClassKey(String(r[k] || '')) : '';
          if (c && (typeof isClassAllowedInSection !== 'function' || isClassAllowedInSection(c, cleanSection))) {
            classSet.add(c);
          }
        });
      }
      const primaryClean = sanitizeClassKey(classe);
      if (primaryClean) classSet.add(primaryClean);
      resolvedClasses = Array.from(classSet);
    } else if (scope === 'selected') {
      const list = Array.isArray(targetClasses) ? targetClasses.map(sanitizeClassKey).filter(Boolean) : [];
      if (list.length === 0) {
        return res.status(400).json({ message: 'Veuillez sélectionner au moins une classe.' });
      }
      resolvedClasses = Array.from(new Set(list));
    } else {
      const singleClean = sanitizeClassKey(classe);
      if (!singleClean) return res.status(400).json({ message: 'Nom de classe invalide.' });
      resolvedClasses = [singleClean];
    }

    const updateFields = {
      week: weekNumber,
      section: cleanSection,
      updatedAt: new Date()
    };

    const rawNote = notes !== undefined && notes !== null ? String(notes) : null;
    const rawPhoto = (photoUrl || notesPhoto) !== undefined ? String(photoUrl || notesPhoto).trim() : null;

    const updatedClassNotes = { ...(existingDoc?.classNotes || {}) };
    const updatedClassNotesPhotos = { ...(existingDoc?.classNotesPhotos || {}) };
    const updatedClassNotesEnabled = { ...(existingDoc?.classNotesEnabled || {}) };

    resolvedClasses.forEach(clsKey => {
      const existingNote = (existingDoc && existingDoc.classNotes && existingDoc.classNotes[clsKey]) ? existingDoc.classNotes[clsKey] : '';
      const existingPhoto = (existingDoc && existingDoc.classNotesPhotos && existingDoc.classNotesPhotos[clsKey]) ? existingDoc.classNotesPhotos[clsKey] : '';
      const finalNote = rawNote !== null ? rawNote : existingNote;
      const finalPhoto = rawPhoto !== null ? rawPhoto : existingPhoto;

      updateFields[`classNotes.${clsKey}`] = finalNote;
      updateFields[`classNotesPhotos.${clsKey}`] = finalPhoto;
      updateFields[`classNotesEnabled.${clsKey}`] = isNoteApplied;

      updatedClassNotes[clsKey] = finalNote;
      updatedClassNotesPhotos[clsKey] = finalPhoto;
      updatedClassNotesEnabled[clsKey] = isNoteApplied;
    });

    await db.collection('plans').updateOne(
      { _id: docId },
      { $set: updateFields },
      { upsert: true }
    );

    res.status(200).json({
      message: isNoteApplied
        ? `Note appliquée avec succès à ${resolvedClasses.length} classe(s).`
        : `Note désactivée (non appliquée) pour ${resolvedClasses.length} classe(s).`,
      appliedClasses: resolvedClasses,
      applyNote: isNoteApplied,
      applyScope: scope,
      notes: rawNote !== null ? rawNote : '',
      photoUrl: rawPhoto !== null ? rawPhoto : '',
      classNotes: updatedClassNotes,
      classNotesPhotos: updatedClassNotesPhotos,
      classNotesEnabled: updatedClassNotesEnabled
    });
  } catch (error) {
    console.error('Erreur MongoDB /save-notes:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Verrouillage asynchrone par document pour éviter les écrasements concurrents (Race Conditions)
const planLocks = new Map();

function withPlanLock(docId, asyncFn) {
  const prevPromise = planLocks.get(docId) || Promise.resolve();
  const currentPromise = prevPromise
    .catch(() => {})
    .then(async () => {
      return await asyncFn();
    });
  planLocks.set(docId, currentPromise);
  currentPromise.finally(() => {
    if (planLocks.get(docId) === currentPromise) {
      planLocks.delete(docId);
    }
  }).catch(() => {});
  return currentPromise;
}

function matchPlanRow(elem, criteria) {
  if (!elem || !criteria) return false;
  
  // 1. Identifiant explicite
  if (criteria._rowId && elem._rowId && String(criteria._rowId) === String(elem._rowId)) return true;
  if (criteria._id && elem._id && String(criteria._id) === String(elem._id)) return true;
  if (criteria.rowId && elem.rowId && String(criteria.rowId) === String(elem.rowId)) return true;

  const getF = (obj, field) => {
    const k = findKey(obj, field);
    return k ? String(obj[k] || '').trim() : '';
  };

  const ensE = getF(elem, 'Enseignant').toLowerCase();
  const ensC = getF(criteria, 'Enseignant').toLowerCase();
  const clsE_raw = getF(elem, 'Classe');
  const clsC_raw = getF(criteria, 'Classe');
  const jourE_raw = getF(elem, 'Jour');
  const jourC_raw = getF(criteria, 'Jour');
  const perE = String(getF(elem, 'Période')).replace(/[^0-9]/g, '');
  const perC = String(getF(criteria, 'Période')).replace(/[^0-9]/g, '');
  const matE = getF(elem, 'Matière');
  const matC = getF(criteria, 'Matière');

  const normCls = (c) => {
    if (!c) return '';
    const upper = String(c).trim().toUpperCase();
    const match = upper.match(/\b(PEI[1-5]|DP[1-2]|PP[1-5]|PS|MS|GS)\b/);
    return match ? match[1] : upper.replace(/\b(GARÇONS|GARCONS|FILLES|PRIMAIRE|MATERNELLE)\b/g, '').trim();
  };

  const clsE = normCls(clsE_raw);
  const clsC = normCls(clsC_raw);

  const normDay = (d) => {
    if (!d) return '';
    const dayName = extractDayNameFromString(d);
    return dayName ? dayName.toLowerCase() : String(d).trim().toLowerCase();
  };

  const jourE = normDay(jourE_raw);
  const jourC = normDay(jourC_raw);

  // Correspondance par slot unique normalisé (Classe, Jour, Période)
  if (clsE && jourE && perE && clsE === clsC && jourE === jourC && perE === perC) {
    return true;
  }

  // Correspondance élargie incluant l'enseignant ou la matière
  if (clsE && jourE && perE && clsE === clsC && jourE === jourC && perE === perC) {
    if (!matE || !matC || matE === '—' || matC === '—' || isEquivalentSubjectServer(matE, matC)) {
      return true;
    }
  }

  return false;
}

app.post('/api/save-row', async (req, res) => {
  const weekNumber = parseInt(req.body.week, 10);
  const rowData = req.body.data || {};
  const originalData = req.body.originalData;
  const rawSec = String(req.body.section || rowData._section || 'garcons').toLowerCase().trim();
  const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(rawSec) ? rawSec : 'garcons';
  if (isNaN(weekNumber) || typeof rowData !== 'object') {
    return res.status(400).json({ message: 'Données invalides.' });
  }
  if (rowData.isReadOnlyCrossSection || (rowData._section && String(rowData._section).toLowerCase().trim() !== section)) {
    return res.status(403).json({ message: 'Action refusée : les données de l\'autre section sont en lecture seule stricte.' });
  }
  const clsK = findKey(rowData, 'Classe') || 'Classe';
  const ensK = findKey(rowData, 'Enseignant') || 'Enseignant';
  if (rowData[clsK] && !isClassAllowedInSection(rowData[clsK], section)) {
    return res.status(403).json({ message: 'Classe non autorisée dans cette section.' });
  }
  if (rowData[ensK] && !isTeacherAllowedInSection(rowData[ensK], section)) {
    return res.status(403).json({ message: 'Enseignant(e) d\'une autre section non autorisé(e) dans cette section.' });
  }
  delete rowData.isReadOnlyCrossSection;
        delete rowData._originalCopy;
  rowData._section = section;

  try {
    const db = await connectToDatabase();
    const docId = `${section}_${weekNumber}`;
    const now = new Date();

    const result = await withPlanLock(docId, async () => {
      let planDoc = await db.collection('plans').findOne({ _id: docId }, PLAN_WITHOUT_UI_COPY);
      if (!planDoc) {
        planDoc = { _id: docId, section: section, week: weekNumber, data: [], updatedAt: now };
      }
      if (!Array.isArray(planDoc.data)) {
        planDoc.data = [];
      }

      let targetIdx = -1;
      // 1. Chercher avec originalData si fourni
      if (originalData) {
        targetIdx = planDoc.data.findIndex(elem => matchPlanRow(elem, originalData));
      }
      // 2. Chercher avec rowData si non trouvé
      if (targetIdx === -1) {
        targetIdx = planDoc.data.findIndex(elem => matchPlanRow(elem, rowData));
      }

      if (targetIdx !== -1) {
        planDoc.data[targetIdx] = {
          ...planDoc.data[targetIdx],
          ...rowData,
          _section: section,
          updatedAt: now
        };
      } else {
        // Si la ligne n'existait pas encore, l'ajouter directement pour ne jamais perdre de saisie
        planDoc.data.push({
          ...rowData,
          _section: section,
          updatedAt: now
        });
      }

      await db.collection('plans').updateOne(
        { _id: docId },
        { $set: { week: weekNumber, section: section, data: planDoc.data, updatedAt: now } },
        { upsert: true }
      );

      return { updatedAt: now };
    });

    res.status(200).json({
      message: 'Ligne enregistrée avec succès.',
      updatedData: { updatedAt: result.updatedAt }
    });
  } catch (error) {
    console.error('Erreur /save-row:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Enregistrement groupé (batch) ultra-rapide et atomique de toutes les lignes affichées
app.post('/api/save-rows-batch', async (req, res) => {
  const weekNumber = parseInt(req.body.week, 10);
  const rows = req.body.rows;
  const rawSec = String(req.body.section || 'garcons').toLowerCase().trim();
  const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(rawSec) ? rawSec : 'garcons';

  if (isNaN(weekNumber) || !Array.isArray(rows)) {
    return res.status(400).json({ message: 'Données ou liste de lignes invalides.' });
  }

  try {
    const db = await connectToDatabase();
    const docId = `${section}_${weekNumber}`;
    const now = new Date();

    const result = await withPlanLock(docId, async () => {
      let planDoc = await db.collection('plans').findOne({ _id: docId }, PLAN_WITHOUT_UI_COPY);
      if (!planDoc) {
        planDoc = { _id: docId, section: section, week: weekNumber, data: [], updatedAt: now };
      }
      if (!Array.isArray(planDoc.data)) {
        planDoc.data = [];
      }

      let updatedCount = 0;
      let insertedCount = 0;

      rows.forEach(item => {
        const rowData = item.data || item;
        if (!rowData || typeof rowData !== 'object') return;
        if (rowData.isReadOnlyCrossSection || (rowData._section && String(rowData._section).toLowerCase().trim() !== section)) {
          return;
        }
        const clsK = findKey(rowData, 'Classe') || 'Classe';
        const ensK = findKey(rowData, 'Enseignant') || 'Enseignant';
        if (rowData[clsK] && !isClassAllowedInSection(rowData[clsK], section)) return;
        if (rowData[ensK] && !isTeacherAllowedInSection(rowData[ensK], section)) return;

        delete rowData.isReadOnlyCrossSection;
        delete rowData._originalCopy;
        const originalData = item.originalData || null;
        rowData._section = section;

        let targetIdx = -1;
        if (originalData) {
          targetIdx = planDoc.data.findIndex(elem => matchPlanRow(elem, originalData));
        }
        if (targetIdx === -1) {
          targetIdx = planDoc.data.findIndex(elem => matchPlanRow(elem, rowData));
        }

        if (targetIdx !== -1) {
          planDoc.data[targetIdx] = {
            ...planDoc.data[targetIdx],
            ...rowData,
            _section: section,
            updatedAt: now
          };
          updatedCount++;
        } else {
          planDoc.data.push({
            ...rowData,
            _section: section,
            updatedAt: now
          });
          insertedCount++;
        }
      });

      await db.collection('plans').updateOne(
        { _id: docId },
        { $set: { week: weekNumber, section: section, data: planDoc.data, updatedAt: now } },
        { upsert: true }
      );

      return { total: rows.length, updatedCount, insertedCount, updatedAt: now };
    });

    res.status(200).json({
      success: true,
      message: `${result.total} ligne(s) enregistrée(s) avec succès.`,
      updatedCount: result.updatedCount,
      insertedCount: result.insertedCount,
      updatedAt: result.updatedAt
    });
  } catch (error) {
    console.error('Erreur /api/save-rows-batch:', error);
    res.status(500).json({ message: 'Erreur serveur lors de l\'enregistrement groupé.' });
  }
});

// Suppression sécurisée et définitive d'une ligne de tableau par l'administrateur
app.post('/api/admin/delete-plan-row', async (req, res) => {
  const weekNumber = parseInt(req.body.week, 10);
  const rowData = req.body.row;
  const rawSection = String(req.body.section || 'garcons').toLowerCase().trim();
  const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(rawSection) ? rawSection : 'garcons';

  if (isNaN(weekNumber) || !rowData || typeof rowData !== 'object') {
    return res.status(400).json({ message: 'Données ou ligne invalide.' });
  }

  try {
    const db = await connectToDatabase();
    const docId = `${section}_${weekNumber}`;
    const now = new Date();

    const result = await withPlanLock(docId, async () => {
      let planDoc = await db.collection('plans').findOne({
        $or: [
          { _id: docId },
          { week: weekNumber, section: section },
          { week: String(weekNumber), section: section }
        ]
      });

      if (!planDoc || !Array.isArray(planDoc.data)) {
        return { deleted: false, remainingCount: 0 };
      }

      let deletedIndex = -1;

      // 1. Chercher par identifiant explicite
      if (rowData._id || rowData._rowId || rowData.rowId) {
        deletedIndex = planDoc.data.findIndex(elem => {
          if (!elem || typeof elem !== 'object') return false;
          if (rowData._id && elem._id && String(elem._id) === String(rowData._id)) return true;
          if (rowData._rowId && elem._rowId && String(elem._rowId) === String(rowData._rowId)) return true;
          if (rowData.rowId && elem.rowId && String(elem.rowId) === String(rowData.rowId)) return true;
          return false;
        });
      }

      // 2. Chercher avec matchPlanRow
      if (deletedIndex === -1) {
        deletedIndex = planDoc.data.findIndex(elem => elem && typeof elem === 'object' && matchPlanRow(elem, rowData));
      }

      // 3. Chercher par égalité sémantique des colonnes clés
      if (deletedIndex === -1) {
        const getVal = (obj, key) => {
          const k = findKey(obj, key);
          return k ? String(obj[k] || '').trim().toLowerCase() : '';
        };
        const ensC = getVal(rowData, 'Enseignant');
        const clsC = getVal(rowData, 'Classe');
        const jourC = getVal(rowData, 'Jour');
        const perC = getVal(rowData, 'Période');
        const matC = getVal(rowData, 'Matière');

        deletedIndex = planDoc.data.findIndex(elem => {
          if (!elem || typeof elem !== 'object') return false;
          const ensE = getVal(elem, 'Enseignant');
          const clsE = getVal(elem, 'Classe');
          const jourE = getVal(elem, 'Jour');
          const perE = getVal(elem, 'Période');
          const matE = getVal(elem, 'Matière');
          return (ensE === ensC && clsE === clsC && jourE === jourC && perE === perC && matE === matC);
        });
      }

      // 4. Si la ligne avait été complètement vidée (l'utilisateur avait effacé ses données)
      if (deletedIndex === -1) {
        const isBlank = (obj) => {
          if (!obj || typeof obj !== 'object') return true;
          return Object.entries(obj).every(([k, v]) => {
            if (k.startsWith('_') || k === 'updatedAt' || k === '__v') return true;
            return !v || String(v).trim() === '';
          });
        };
        if (isBlank(rowData)) {
          deletedIndex = planDoc.data.findIndex(elem => isBlank(elem));
        }
      }

      if (deletedIndex !== -1) {
        planDoc.data.splice(deletedIndex, 1);
        await db.collection('plans').updateOne(
          { _id: planDoc._id },
          { $set: { data: planDoc.data, updatedAt: now } }
        );
        console.log(`🗑️ [Delete Row] S${weekNumber} (${section}): 1 ligne supprimée. Restantes: ${planDoc.data.length}`);
        return { deleted: true, remainingCount: planDoc.data.length };
      }

      return { deleted: false, remainingCount: planDoc.data.length };
    });

    res.status(200).json({
      success: true,
      message: result.deleted ? 'Ligne supprimée avec succès du tableau.' : 'Ligne introuvable ou déjà supprimée.',
      deleted: result.deleted,
      remainingRows: result.remainingCount
    });
  } catch (error) {
    console.error('Erreur /api/admin/delete-plan-row:', error);
    res.status(500).json({ message: 'Erreur serveur lors de la suppression de la ligne.' });
  }
});

// --------------------- Gestion des Journées Spéciales / Fusion des Jours & Photos ---------------------

app.get('/api/special-days', async (req, res) => {
  try {
    const { section, week } = req.query;
    const db = await connectToDatabase();
    const query = {};
    if (section && section !== 'all') {
      query.section = section;
    } else if (!section) {
      query.section = 'garcons';
    }
    if (week) {
      const weekNum = parseInt(week, 10);
      query.$or = [{ week: weekNum }, { week: String(weekNum) }, { week: String(week) }];
    }
    const days = await db.collection('special_days').find(query).toArray();
    (days || []).forEach(d => {
      if ((!d.photos || d.photos.length === 0) && /f[eê]te\s*nationale/i.test(d.title || '')) {
        d.photos = [{
          url: 'https://drive.google.com/thumbnail?id=1tLpelITZSuch6gckvasulKDnm__aeF78&sz=w2560',
          caption: 'Célébration Fête Nationale'
        }];
      }
    });
    res.status(200).json(days || []);
  } catch (error) {
    console.error('Erreur /api/special-days GET:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// ROUTES DISTRIBUTION ANNUELLE (RÉPARTITION ANNUELLE DES ENSEIGNANTS)
// ============================================================================

app.get('/api/annual-distribution', async (req, res) => {
  try {
    const { teacher, classe, matiere, section, schoolYear } = req.query;
    const db = await connectToDatabase();
    const allList = await db.collection('annual_distributions').find({}).toArray();

    const filtered = (allList || []).filter(d => {
      if (section && section !== 'all' && String(d.section || '').toLowerCase() !== String(section).toLowerCase()) return false;
      if (teacher && String(d.teacher || '').trim().toLowerCase() !== String(teacher).trim().toLowerCase()) return false;
      if (classe && classe !== 'Toutes' && classe !== 'all' && !isClassMatchServer(d.classe, classe)) return false;
      if (matiere && matiere !== 'Toutes' && matiere !== 'all' && !isEquivalentSubjectServer(d.matiere, matiere)) return false;
      if (schoolYear && d.schoolYear && d.schoolYear !== schoolYear) return false;
      return true;
    });

    if (teacher && classe && matiere) {
      return res.status(200).json(filtered[0] || null);
    }

    res.status(200).json(filtered);
  } catch (error) {
    console.error('Erreur GET /api/annual-distribution:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/annual-distribution', async (req, res) => {
  try {
    const {
      teacher,
      classe,
      matiere,
      section = 'garcons',
      schoolYear = '2025-2026',
      totalSessionsPerYear,
      sessionsPerWeek,
      weeksCount,
      sessions = [],
      notes = ''
    } = req.body;

    if (!teacher || !classe || !matiere) {
      return res.status(400).json({ error: 'Enseignant, Classe et Matière sont requis.' });
    }

    const tTrim = String(teacher).trim();
    const cTrim = String(classe).trim();
    const mTrim = String(matiere).trim();
    const sTrim = String(section || 'garcons').trim();
    const yTrim = String(schoolYear || '2025-2026').trim();

    const distId = `${tTrim}_${cTrim}_${mTrim}_${sTrim}_${yTrim}`.replace(/\s+/g, '_');
    const db = await connectToDatabase();

    const totalSessions = parseInt(totalSessionsPerYear, 10) || (Array.isArray(sessions) ? sessions.length : 120);
    const perWeek = parseInt(sessionsPerWeek, 10) || 4;
    const weeks = parseInt(weeksCount, 10) || 30;

    const doc = {
      _id: distId,
      teacher: tTrim,
      classe: cTrim,
      matiere: mTrim,
      section: sTrim,
      schoolYear: yTrim,
      totalSessionsPerYear: totalSessions,
      sessionsPerWeek: perWeek,
      weeksCount: weeks,
      sessions: Array.isArray(sessions) ? sessions : [],
      notes: String(notes || ''),
      updatedAt: new Date().toISOString()
    };

    await db.collection('annual_distributions').updateOne(
      { _id: distId },
      { $set: doc },
      { upsert: true }
    );

    res.status(200).json({ success: true, distribution: doc, message: 'Distribution annuelle enregistrée avec succès.' });
  } catch (error) {
    console.error('Erreur POST /api/annual-distribution:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/annual-distribution/upload-excel', async (req, res) => {
  try {
    let buffer = null;

    if (req.files && req.files.file) {
      buffer = req.files.file.data;
    } else if (req.body && req.body.fileBase64) {
      buffer = Buffer.from(req.body.fileBase64.replace(/^data:.*?;base64,/, ''), 'base64');
    }

    if (!buffer) {
      return res.status(400).json({ error: 'Aucun fichier Excel fourni.' });
    }

    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) {
      return res.status(400).json({ error: 'Fichier Excel vide ou illisible.' });
    }

    const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    if (!rawRows || rawRows.length === 0) {
      return res.status(400).json({ error: 'Aucune ligne détectée dans la feuille Excel.' });
    }

    const findCol = (row, candidates) => {
      const keys = Object.keys(row);
      for (const cand of candidates) {
        const match = keys.find(k => k.trim().toLowerCase() === cand.toLowerCase());
        if (match && row[match] !== undefined) return row[match];
      }
      for (const cand of candidates) {
        const match = keys.find(k => k.trim().toLowerCase().includes(cand.toLowerCase()));
        if (match && row[match] !== undefined) return row[match];
      }
      return '';
    };

    const sessions = [];
    let sessionCount = 0;

    rawRows.forEach((r, idx) => {
      const sessionNumRaw = findCol(r, ['seance', 'séance', 'session', 'n°', 'no', 'num', 'numero', 'الحصة', 'رقم']);
      const weekRaw = findCol(r, ['semaine', 'week', 'الأسبوع', 'اسبوع', 'sem']);
      const dayRaw = findCol(r, ['jour', 'day', 'اليوم', 'يوم', 'jours']);
      const periodRaw = findCol(r, ['periode', 'période', 'period', 'heure', 'الحصة', 'الفترة']);
      const termRaw = findCol(r, ['trimestre', 'semestre', 'term', 'الفصل']);
      const unitRaw = findCol(r, ['unite', 'unité', 'chapitre', 'module', 'axe', 'unit', 'chapter', 'المحور', 'الوحدة']);
      const lessonRaw = findCol(r, ['lecon', 'leçon', 'titre', 'lesson', 'title', 'intitule', 'intitulé', 'الدرس', 'عنوان الدرس']);
      const classworkRaw = findCol(r, ['travaux', 'travaux de classe', 'activites', 'activités', 'classwork', 'activite', 'العمل الصفي', 'أنشطة التعلم']);
      const supportRaw = findCol(r, ['support', 'ressources', 'outils', 'manuel', 'resources', 'الوسائل', 'المعينات']);
      const homeworkRaw = findCol(r, ['devoirs', 'devoir', 'homework', 'evaluation', 'évaluation', 'الواجبات', 'العمل المنزلي']);

      if (!lessonRaw && !classworkRaw && !unitRaw && !homeworkRaw && !sessionNumRaw) {
        return;
      }

      sessionCount++;
      const weekNum = parseInt(weekRaw, 10) || (Math.floor((sessionCount - 1) / 4) + 1);
      const sessionNum = parseInt(sessionNumRaw, 10) || sessionCount;

      const schoolDaysList = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi'];
      const defaultDay = schoolDaysList[(sessionCount - 1) % 5];
      const parsedPeriod = parseInt(periodRaw, 10) || (((sessionCount - 1) % 4) + 1);

      sessions.push({
        sessionNumber: sessionNum,
        week: weekNum,
        day: String(dayRaw || defaultDay).trim(),
        period: parsedPeriod,
        term: String(termRaw || (weekNum <= 10 ? 'Trimestre 1' : (weekNum <= 20 ? 'Trimestre 2' : 'Trimestre 3'))).trim(),
        unit: String(unitRaw || '').trim(),
        lessonTitle: String(lessonRaw || '').trim(),
        classwork: String(classworkRaw || '').trim(),
        support: String(supportRaw || '').trim(),
        homework: String(homeworkRaw || '').trim(),
        completed: false
      });
    });

    res.status(200).json({
      success: true,
      count: sessions.length,
      sessions: sessions,
      message: `${sessions.length} séances extraites avec succès depuis le fichier Excel.`
    });
  } catch (error) {
    console.error('Erreur /api/annual-distribution/upload-excel:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/annual-distribution/download-template', (req, res) => {
  try {
    const wb = XLSX.utils.book_new();
    const headers = [
      'Séance N°',
      'Semaine',
      'Jour',
      'Période',
      'Trimestre',
      'Unité / Chapitre',
      'Titre de la Leçon',
      'Activités / Travaux de classe',
      'Support / Ressources',
      'Devoirs / Évaluation'
    ];
    const sampleRows = [
      [1, 1, 'Dimanche', 1, 'Trimestre 1', 'Unité 1', 'Prise de contact et révisions', 'Évaluation diagnostique', 'Manuel p.6-7', 'Exercice 1 p.8'],
      [2, 1, 'Lundi', 2, 'Trimestre 1', 'Unité 1', 'Leçon 1 : Les notions de base', 'Lecture et analyse de texte', 'Cahier d activités', 'Fiche n°1'],
      [3, 1, 'Mardi', 1, 'Trimestre 1', 'Unité 1', 'Leçon 2 : Applications pratiques', 'Exercices d entraînement en groupe', 'Tableau interactif', 'Exercice 3 p.9'],
      [4, 1, 'Mercredi', 3, 'Trimestre 1', 'Unité 1', 'Bilan et remédiation', 'Correction collective et synthèse', 'Fiches de remédiation', 'Auto-évaluation'],
      [5, 2, 'Dimanche', 1, 'Trimestre 1', 'Unité 2', 'Leçon 3 : Approfondissement', 'Découverte de la nouvelle règle', 'Manuel p.12', 'Exercice 1 p.13']
    ];
    const ws = XLSX.utils.aoa_to_sheet([headers, ...sampleRows]);
    ws['!cols'] = [
      { wch: 10 },
      { wch: 12 },
      { wch: 14 },
      { wch: 18 },
      { wch: 32 },
      { wch: 35 },
      { wch: 22 },
      { wch: 25 }
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Distribution_Annuelle');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="Modele_Distribution_Annuelle.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (error) {
    console.error('Erreur download-template:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/annual-distribution/fill-weekly-plan', async (req, res) => {
  try {
    const { teacher, classe, matiere, section = 'garcons', week, mode = 'by_week', schoolYear = '2025-2026' } = req.body;
    const weekNum = parseInt(week, 10);
    if (!teacher || !weekNum) {
      return res.status(400).json({ error: 'Enseignant et Semaine sont requis.' });
    }

    const db = await connectToDatabase();
    
    // Récupérer le plan de la semaine
    const planDoc = await db.collection('plans').findOne({
      $or: [
        { _id: `${section}_${weekNum}` },
        { _id: `${section}_${String(weekNum)}` },
        { week: weekNum, section: section },
        { week: String(weekNum), section: section }
      ]
    });

    if (!planDoc || !planDoc.data || planDoc.data.length === 0) {
      return res.status(404).json({ error: `Aucun plan hebdomadaire trouvé pour la semaine ${weekNum} (${section}).` });
    }

    // Récupérer la distribution annuelle
    const allDists = await db.collection('annual_distributions').find({
      section: section
    }).toArray();

    const distDoc = allDists.find(d => {
      const tMatch = String(d.teacher || '').trim().toLowerCase() === String(teacher).trim().toLowerCase();
      const cMatch = !classe || classe === 'Toutes' || isClassMatchServer(d.classe, classe);
      const mMatch = !matiere || matiere === 'Toutes' || isEquivalentSubjectServer(d.matiere, matiere);
      const yMatch = !schoolYear || !d.schoolYear || d.schoolYear === schoolYear;
      return tMatch && cMatch && mMatch && yMatch;
    });

    if (!distDoc || !distDoc.sessions || distDoc.sessions.length === 0) {
      return res.status(404).json({ error: 'Aucune distribution annuelle trouvée pour cet enseignant/classe/matière.' });
    }

    const leconK = findKey(planDoc.data[0] || {}, 'Leçon') || 'Leçon';
    const taskK = findKey(planDoc.data[0] || {}, 'Travaux de classe') || 'Travaux de classe';
    const supportK = findKey(planDoc.data[0] || {}, 'Support') || 'Support';
    const devoirsK = findKey(planDoc.data[0] || {}, 'Devoirs') || 'Devoirs';
    const ensK = findKey(planDoc.data[0] || {}, 'Enseignant') || 'Enseignant';
    const clsK = findKey(planDoc.data[0] || {}, 'Classe') || 'Classe';
    const matK = findKey(planDoc.data[0] || {}, 'Matière') || 'Matière';

    // Trouver les sessions correspondantes
    let matchingSessions = [];
    if (mode === 'by_week') {
      matchingSessions = distDoc.sessions.filter(s => parseInt(s.week, 10) === weekNum);
    }
    if (matchingSessions.length === 0) {
      matchingSessions = distDoc.sessions.filter(s => !s.completed);
    }

    if (matchingSessions.length === 0) {
      return res.status(400).json({ error: 'Toutes les séances de la distribution sont déjà marquées comme réalisées ou aucune séance trouvée pour cette semaine.' });
    }

    let updatedCount = 0;
    let sessionIdx = 0;

    planDoc.data.forEach(row => {
      const rowTeacher = (row[ensK] || '').trim();
      const rowClass = (row[clsK] || '').trim();
      const rowSubject = (row[matK] || '').trim();

      const teacherMatches = rowTeacher.toLowerCase() === teacher.trim().toLowerCase();
      const classMatches = !classe || classe === 'Toutes' || isClassMatchServer(rowClass, classe);
      const subjectMatches = !matiere || matiere === 'Toutes' || isEquivalentSubjectServer(rowSubject, matiere);

      if (teacherMatches && classMatches && subjectMatches && sessionIdx < matchingSessions.length) {
        const s = matchingSessions[sessionIdx];
        if (s.lessonTitle) row[leconK] = s.lessonTitle;
        if (s.classwork) row[taskK] = s.classwork;
        if (s.support) row[supportK] = s.support;
        if (s.homework) row[devoirsK] = s.homework;
        row.updatedAt = new Date().toISOString();
        
        s.completed = true;
        s.completedInWeek = weekNum;
        s.completedDate = new Date().toISOString();
        
        updatedCount++;
        sessionIdx++;
      }
    });

    if (updatedCount > 0) {
      await db.collection('plans').updateOne(
        { _id: planDoc._id },
        { $set: { data: planDoc.data, updatedAt: new Date().toISOString() } }
      );
      await db.collection('annual_distributions').updateOne(
        { _id: distDoc._id },
        { $set: { sessions: distDoc.sessions, updatedAt: new Date().toISOString() } }
      );
    }

    res.status(200).json({
      success: true,
      updatedCount,
      message: `${updatedCount} séance(s) remplie(s) dans le plan hebdomadaire depuis la distribution annuelle.`,
      planData: planDoc.data
    });
  } catch (error) {
    console.error('Erreur fill-weekly-plan:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/annual-distribution/sync-from-weekly-plan', async (req, res) => {
  try {
    const {
      teacher,
      classe,
      matiere,
      section = 'garcons',
      schoolYear = '2025-2026',
      week,
      fromWeek = 1,
      upToWeek,
      sessionsPerWeek: reqSessionsPerWeek,
      totalSessionsPerYear: reqTotalSessions
    } = req.body;

    if (!teacher) {
      return res.status(400).json({ error: 'Enseignant requis.' });
    }

    const startWeek = Math.max(1, parseInt(fromWeek, 10) || 1);
    const endWeek = parseInt(upToWeek, 10) || parseInt(week, 10) || 38;
    const normSec = String(section || 'garcons').trim().toLowerCase();

    const db = await connectToDatabase();
    
    // Charger la configuration officielle des semaines et dates
    const { sections: weeksSections } = await loadWeeksConfigurationFromDb(db);
    const secWeeksCfg = (weeksSections && weeksSections[normSec]) || defaultWeeksConfig;

    // Récupérer tous les plans enregistrés
    const allPlanDocs = await db.collection('plans').find().toArray();
    if (!allPlanDocs || allPlanDocs.length === 0) {
      return res.status(404).json({ error: `Aucun plan hebdomadaire enregistré.` });
    }

    // Récupérer les liaisons Matière ➔ Enseignant pour la section
    let subTeacherDocs = [];
    try {
      subTeacherDocs = await db.collection('class_subject_teachers').find({ section: normSec }).toArray();
    } catch (e) {}

    // Récupérer tous les jours spéciaux / événements (ex: Semaine d'orientation, Fête Nationale, etc.)
    let allSpecialDays = [];
    try {
      allSpecialDays = await db.collection('special_days').find({
        $or: [{ section: normSec }, { section: 'all' }, { section: { $exists: false } }]
      }).toArray();
    } catch (e) {}

    // Filtrer et dédupliquer les plans de la section par semaine [1..38]
    const planByWeekMap = new Map();
    for (const p of allPlanDocs) {
      let pSec = (p.section || '').trim().toLowerCase();
      if (!pSec && p._id && String(p._id).includes('_')) {
        pSec = String(p._id).split('_')[0].toLowerCase();
      }
      if (!pSec) pSec = 'garcons';

      const secMatch = (pSec === normSec);
      if (!secMatch) continue;

      let w = parseInt(p.week, 10);
      if (isNaN(w) && p._id && String(p._id).includes('_')) {
        w = parseInt(String(p._id).split('_')[1], 10);
      }
      if (isNaN(w) || w < 1 || w > 52) continue;
      if (!Array.isArray(p.data) || p.data.length === 0) continue;

      const existing = planByWeekMap.get(w);
      if (!existing || (String(p._id) === `${normSec}_${w}`)) {
        planByWeekMap.set(w, p);
      }
    }

    const relevantWeeks = Array.from(planByWeekMap.keys())
      .filter(w => w >= startWeek && w <= endWeek)
      .sort((a, b) => a - b);

    if (relevantWeeks.length === 0 && allPlanDocs.length === 0) {
      return res.status(404).json({ 
        error: `Aucun plan hebdomadaire trouvé entre la Semaine ${startWeek} et la Semaine ${endWeek} pour la section ${section}.` 
      });
    }

    // Fonction d'identification d'une ligne appartenant à l'enseignant / classe / matière
    const cleanTeacherTarget = teacher.trim().toLowerCase();
    let targetClass = (classe && classe !== 'all' && classe !== 'Toutes') ? classe.trim() : '';
    let targetSubject = (matiere && matiere !== 'all' && matiere !== 'Toutes') ? matiere.trim() : '';

    // Si classe ou matière non spécifiées, les détecter depuis les plans ou liaisons
    if (!targetClass || !targetSubject) {
      for (const w of Array.from(planByWeekMap.keys()).sort((a, b) => a - b)) {
        const p = planByWeekMap.get(w);
        if (!p || !Array.isArray(p.data)) continue;
        for (const r of p.data) {
          const ensK = findKey(r, 'Enseignant') || 'Enseignant';
          const clsK = findKey(r, 'Classe') || 'Classe';
          const matK = findKey(r, 'Matière') || 'Matière';
          const rEns = String(r[ensK] || '').trim();
          const rCls = String(r[clsK] || '').trim();
          const rMat = String(r[matK] || '').trim();
          if (rEns.toLowerCase() === cleanTeacherTarget) {
            if (!targetClass && rCls) targetClass = rCls;
            if (!targetSubject && rMat) targetSubject = rMat;
            if (targetClass && targetSubject) break;
          }
        }
        if (targetClass && targetSubject) break;
      }
    }

    if (!targetClass) targetClass = 'Toutes';
    if (!targetSubject) targetSubject = 'Toutes';

    // Fonction pour vérifier si une ligne du plan correspond au filtre (enseignant + classe + matière)
    const doesRowMatchTarget = (row) => {
      const ensK = findKey(row, 'Enseignant') || 'Enseignant';
      const clsK = findKey(row, 'Classe') || 'Classe';
      const matK = findKey(row, 'Matière') || 'Matière';
      let rowTeacher = String(row[ensK] || '').trim();
      const rowClass = String(row[clsK] || '').trim();
      const rowSubject = String(row[matK] || '').trim();

      if (targetClass !== 'Toutes' && !isClassMatchServer(rowClass, targetClass)) return false;
      if (targetSubject !== 'Toutes' && !isEquivalentSubjectServer(rowSubject, targetSubject)) return false;

      // Vérifier aussi la liaison automatique Matière ➔ Enseignant si la ligne a un enseignant vide ou mis à jour
      if (rowClass && rowSubject && subTeacherDocs.length > 0) {
        const linked = subTeacherDocs.find(d =>
          d.enseignant && d.enseignant.trim() &&
          (isClassMatchServer(d.classe, rowClass) || d.classe === 'all' || !d.classe) &&
          isEquivalentSubjectServer(d.matiere, rowSubject)
        );
        if (linked && linked.enseignant) {
          if (linked.enseignant.trim().toLowerCase() === cleanTeacherTarget) return true;
        }
      }

      if (rowTeacher.toLowerCase() === cleanTeacherTarget) return true;
      // Si classe et matière sont explicitement choisies et correspondent, et que l'enseignant de la ligne est vide
      if (!rowTeacher && targetClass !== 'Toutes' && targetSubject !== 'Toutes') return true;

      return false;
    };

    const schoolDaysList = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi'];
    const dayOrder = { 'dimanche': 1, 'lundi': 2, 'mardi': 3, 'mercredi': 4, 'jeudi': 5, 'vendredi': 6, 'samedi': 7 };

    const normalizeSlotRow = (row, fallbackIdx = 0) => {
      const jourK = findKey(row, 'Jour') || 'Jour';
      const periodeK = findKey(row, 'Période') || 'Période';
      const rawDay = String(row[jourK] || '').trim();
      const dayName = extractDayNameFromString(rawDay) || rawDay || schoolDaysList[fallbackIdx % 5];
      const rawPer = String(row[periodeK] || '').replace(/\D/g, '');
      const periodNum = parseInt(rawPer, 10) || (fallbackIdx + 1);
      return { day: dayName, period: periodNum };
    };

    // 1. Détecter l'emploi du temps exact (créneaux hebdomadaires : Jour + Période) et le nombre exact de séances par semaine
    // On analyse toutes les semaines enregistrées pour trouver les créneaux officiels de cette classe et matière sans doublons
    const weeklySlotPatterns = [];
    for (const [w, pDoc] of planByWeekMap.entries()) {
      if (!pDoc || !Array.isArray(pDoc.data)) continue;
      const matchingRows = pDoc.data.filter(doesRowMatchTarget);
      if (matchingRows.length === 0) continue;

      const seenInWeek = new Set();
      const weekSlots = [];
      matchingRows.forEach((r, idx) => {
        const { day, period } = normalizeSlotRow(r, idx);
        const key = `${day.toLowerCase()}_${period}`;
        if (!seenInWeek.has(key)) {
          seenInWeek.add(key);
          weekSlots.push({ day, period });
        }
      });

      weekSlots.sort((a, b) => {
        const dA = dayOrder[a.day.toLowerCase()] || 99;
        const dB = dayOrder[b.day.toLowerCase()] || 99;
        if (dA !== dB) return dA - dB;
        return a.period - b.period;
      });

      if (weekSlots.length > 0) {
        weeklySlotPatterns.push({ week: w, slots: weekSlots });
      }
    }

    // Choisir le pattern d'emploi du temps le plus représentatif (mode statistique ou semaine la plus récente)
    let canonicalSlots = [];
    if (weeklySlotPatterns.length > 0) {
      const freqMap = new Map();
      weeklySlotPatterns.forEach(item => {
        const sig = item.slots.map(s => `${s.day}_${s.period}`).join('|');
        freqMap.set(sig, (freqMap.get(sig) || 0) + 1);
      });
      let bestSig = '';
      let bestCount = 0;
      for (const [sig, count] of freqMap.entries()) {
        if (count >= bestCount) {
          bestCount = count;
          bestSig = sig;
        }
      }
      const bestPattern = weeklySlotPatterns.find(item => item.slots.map(s => `${s.day}_${s.period}`).join('|') === bestSig);
      if (bestPattern) canonicalSlots = bestPattern.slots;
    }

    const cleanYear = String(schoolYear || '2025-2026').trim();
    const distId = `${teacher.trim()}_${targetClass}_${targetSubject}_${normSec}_${cleanYear}`.replace(/\s+/g, '_');
    let distDoc = await db.collection('annual_distributions').findOne({ _id: distId });

    // Si un nombre de séances par semaine est détecté depuis l'emploi du temps réel, on l'utilise en priorité
    const detectedPerWeek = canonicalSlots.length > 0
      ? canonicalSlots.length
      : (parseInt(reqSessionsPerWeek, 10) || (distDoc ? parseInt(distDoc.sessionsPerWeek, 10) : 0) || 4);

    const sessionsPerWeek = Math.max(detectedPerWeek, 1);

    // Si canonicalSlots est vide ou a moins d'éléments que sessionsPerWeek, compléter proprement avec des jours distincts
    if (canonicalSlots.length < sessionsPerWeek) {
      const usedKeys = new Set(canonicalSlots.map(s => `${s.day.toLowerCase()}_${s.period}`));
      for (let i = canonicalSlots.length; i < sessionsPerWeek; i++) {
        const candDay = schoolDaysList[i % schoolDaysList.length];
        let candPer = Math.floor(i / schoolDaysList.length) + 1;
        while (usedKeys.has(`${candDay.toLowerCase()}_${candPer}`)) {
          candPer++;
        }
        usedKeys.add(`${candDay.toLowerCase()}_${candPer}`);
        canonicalSlots.push({ day: candDay, period: candPer });
      }
      canonicalSlots.sort((a, b) => {
        const dA = dayOrder[a.day.toLowerCase()] || 99;
        const dB = dayOrder[b.day.toLowerCase()] || 99;
        if (dA !== dB) return dA - dB;
        return a.period - b.period;
      });
    }

    const targetWeeksCount = Math.max(
      endWeek,
      distDoc && parseInt(distDoc.weeksCount, 10) ? parseInt(distDoc.weeksCount, 10) : 30,
      30
    );

    if (!distDoc) {
      distDoc = {
        _id: distId,
        teacher: teacher.trim(),
        classe: targetClass,
        matiere: targetSubject,
        section: normSec,
        schoolYear: cleanYear,
        totalSessionsPerYear: sessionsPerWeek * targetWeeksCount,
        sessionsPerWeek: sessionsPerWeek,
        weeksCount: targetWeeksCount,
        sessions: [],
        updatedAt: new Date().toISOString()
      };
    }

    // Sauvegarder les séances futures (> endWeek) déjà saisies manuellement par l'enseignant dans la distribution existante
    const preservedManualByWeek = new Map();
    if (Array.isArray(distDoc.sessions)) {
      distDoc.sessions.forEach(s => {
        const w = parseInt(s.week, 10);
        if (!isNaN(w) && (s.lessonTitle || s.classwork || s.support || s.homework || s.unit)) {
          if (!preservedManualByWeek.has(w)) preservedManualByWeek.set(w, []);
          preservedManualByWeek.get(w).push(s);
        }
      });
    }

    const newSessions = [];
    let syncedCount = 0;
    const weeksWithData = new Set();

    // Helper pour formater la date d'une semaine (ex: "30/08 - 03/09")
    const getWeekDateBadge = (wNum) => {
      const wDates = secWeeksCfg[wNum] || defaultWeeksConfig[wNum];
      if (wDates && wDates.start) {
        const sP = String(wDates.start).split('-');
        const eP = String(wDates.end || wDates.start).split('-');
        if (sP.length === 3 && eP.length === 3) {
          return `${sP[2]}/${sP[1]} - ${eP[2]}/${eP[1]}`;
        }
      }
      return '';
    };

    // Helper pour récupérer le contenu d'orientation / événement spécial pour une semaine et un jour donnés
    const getSpecialOrOrientationContent = (wNum, dayName, sessionIdxInWeek) => {
      const wCfg = secWeeksCfg[wNum] || defaultWeeksConfig[wNum] || {};
      const weekTitle = String(wCfg.title || '').trim();
      const isOrientationTitle = /orientation|accueil|rentr[eé]e|diagnostic|تهيئة|استقبال|تمهيد/i.test(weekTitle);

      // Chercher un jour spécial enregistré pour cette semaine
      const weekSpecials = allSpecialDays.filter(sd => parseInt(sd.week, 10) === wNum);
      const daySpecial = weekSpecials.find(sd => {
        const sdDay = extractDayNameFromString(sd.day) || String(sd.day || '').trim();
        const dayMatch = !sdDay || sdDay.toLowerCase() === String(dayName || '').toLowerCase();
        const sdCls = String(sd.classe || 'all').trim().toLowerCase();
        const clsMatch = sdCls === 'all' || sdCls === 'toutes' || !sdCls || (targetClass !== 'Toutes' && isClassMatchServer(sd.classe, targetClass));
        return dayMatch && clsMatch;
      }) || weekSpecials[0];

      if (daySpecial && daySpecial.title) {
        return {
          unit: `Unité 1 • ${daySpecial.title}`,
          lessonTitle: `${daySpecial.title} — Accueil, orientation et présentation du programme (${targetSubject !== 'Toutes' ? targetSubject : 'Matière'})`,
          classwork: daySpecial.message || daySpecial.description || `Séance d'accueil, activités brise-glace, consignes de travail et évaluation diagnostique`,
          support: 'Guide de rentrée, tableau, fiches diagnostiques',
          homework: 'Préparation du matériel scolaire et révision des acquis'
        };
      }

      // Si c'est la Semaine 1 (Semaine d'orientation) ou une semaine marquée Orientation dans le calendrier
      if (wNum === 1 || isOrientationTitle) {
        const orientationTemplates = [
          {
            lessonTitle: `Semaine d'orientation : Accueil des élèves et prise de contact`,
            classwork: `Présentation du programme annuel de ${targetSubject !== 'Toutes' ? targetSubject : 'la matière'}, des méthodes de travail et des règles de vie de classe`,
            support: `Programme officiel, règlement intérieur, tableau`,
            homework: `Préparer le cahier et le matériel de ${targetSubject !== 'Toutes' ? targetSubject : 'la matière'}`
          },
          {
            lessonTitle: `Semaine d'orientation : Évaluation diagnostique des prérequis`,
            classwork: `Test diagnostique écrit et oral pour évaluer les acquis antérieurs et identifier les besoins des élèves`,
            support: `Fiches d'évaluation diagnostique, tableau`,
            homework: `Réviser les notions fondamentales vues l'année précédente`
          },
          {
            lessonTitle: `Semaine d'orientation : Correction du test diagnostique et remédiation`,
            classwork: `Correction collective et interactive de l'évaluation diagnostique, consolidation des bases essentielles`,
            support: `Cahier d'activités, tableau, fiches de consolidation`,
            homework: `Compléter la fiche de révision et consolider les acquis`
          },
          {
            lessonTitle: `Semaine d'orientation : Introduction à l'Unité 1 et méthodologie`,
            classwork: `Découverte des objectifs de la première unité pédagogique, organisation des groupes et activités préparatoires`,
            support: `Manuel scolaire, support visuel et tableau`,
            homework: `Lecture préparatoire de la première leçon du manuel`
          }
        ];
        const tpl = orientationTemplates[sessionIdxInWeek % orientationTemplates.length];
        return {
          unit: `Unité 1 • Orientation & Diagnostic`,
          lessonTitle: tpl.lessonTitle,
          classwork: tpl.classwork,
          support: tpl.support,
          homework: tpl.homework
        };
      }

      // Pour toute autre semaine antérieure ou égale à endWeek où un créneau n'aurait pas été rempli
      return {
        unit: `Unité ${Math.floor((wNum - 1) / 3) + 1}`,
        lessonTitle: `Consolidation des acquis et suivi pédagogique (Semaine ${wNum})`,
        classwork: `Activités d'application, exercices pratiques et révision dirigée en classe`,
        support: `Manuel scolaire, cahier d'exercices, tableau`,
        homework: `Exercices de consolidation et révision de la leçon`
      };
    };

    // 2. Construire les séances semaine par semaine de 1 à targetWeeksCount sans doublons ni vides
    for (let wNum = 1; wNum <= targetWeeksCount; wNum++) {
      const wDates = secWeeksCfg[wNum] || defaultWeeksConfig[wNum] || {};
      const weekDatesBadge = getWeekDateBadge(wNum);
      const termNum = wNum <= 10 ? 'Trimestre 1' : (wNum <= 20 ? 'Trimestre 2' : 'Trimestre 3');
      const defaultUnit = `Unité ${Math.floor((wNum - 1) / 3) + 1}`;
      const isWithinSyncRange = (wNum >= startWeek && wNum <= endWeek);

      const planDoc = planByWeekMap.get(wNum);
      const rawMatchingRows = (planDoc && Array.isArray(planDoc.data)) ? planDoc.data.filter(doesRowMatchTarget) : [];

      // Dédupliquer les lignes du plan hebdomadaire pour cette semaine par (Jour + Période)
      // Si deux lignes ont le même Jour+Période, on fusionne/garde celle qui est remplie
      const dedupedPlanRowsMap = new Map();
      rawMatchingRows.forEach((row, rIdx) => {
        const { day, period } = normalizeSlotRow(row, rIdx);
        const leconK = findKey(row, 'Leçon') || 'Leçon';
        const taskK = findKey(row, 'Travaux de classe') || 'Travaux de classe';
        const supportK = findKey(row, 'Support') || 'Support';
        const devoirsK = findKey(row, 'Devoirs') || 'Devoirs';
        const objK = findKey(row, 'Objectifs') || 'Objectifs';

        const lessonTitle = String(row[leconK] || '').trim();
        const classwork = String(row[taskK] || row[objK] || '').trim();
        const support = String(row[supportK] || '').trim();
        const homework = String(row[devoirsK] || '').trim();

        const slotKey = `${day.toLowerCase()}_${period}`;
        if (!dedupedPlanRowsMap.has(slotKey)) {
          dedupedPlanRowsMap.set(slotKey, {
            day,
            period,
            lessonTitle,
            classwork,
            support,
            homework,
            hasContent: Boolean(lessonTitle || classwork || support || homework)
          });
        } else {
          // Fusionner avec l'entrée existante si la nouvelle contient des informations supplémentaires
          const existing = dedupedPlanRowsMap.get(slotKey);
          if (!existing.lessonTitle && lessonTitle) existing.lessonTitle = lessonTitle;
          if (!existing.classwork && classwork) existing.classwork = classwork;
          if (!existing.support && support) existing.support = support;
          if (!existing.homework && homework) existing.homework = homework;
          existing.hasContent = Boolean(existing.lessonTitle || existing.classwork || existing.support || existing.homework);
        }
      });

      const weekPlanSlots = Array.from(dedupedPlanRowsMap.values()).sort((a, b) => {
        const dA = dayOrder[a.day.toLowerCase()] || 99;
        const dB = dayOrder[b.day.toLowerCase()] || 99;
        if (dA !== dB) return dA - dB;
        return a.period - b.period;
      });

      // Aligner exactement sur le nombre de séances par semaine (sessionsPerWeek)
      // Si la semaine dans le plan a des créneaux, on prend ses créneaux (limités ou complétés à sessionsPerWeek)
      const weekFinalSlots = [];
      const usedSlotKeys = new Set();

      for (const s of weekPlanSlots) {
        if (weekFinalSlots.length < sessionsPerWeek) {
          weekFinalSlots.push(s);
          usedSlotKeys.add(`${s.day.toLowerCase()}_${s.period}`);
        }
      }

      // Compléter jusqu'à sessionsPerWeek avec les créneaux de l'emploi du temps (canonicalSlots)
      for (const cSlot of canonicalSlots) {
        if (weekFinalSlots.length >= sessionsPerWeek) break;
        const key = `${cSlot.day.toLowerCase()}_${cSlot.period}`;
        if (!usedSlotKeys.has(key)) {
          usedSlotKeys.add(key);
          weekFinalSlots.push({
            day: cSlot.day,
            period: cSlot.period,
            lessonTitle: '',
            classwork: '',
            support: '',
            homework: '',
            hasContent: false
          });
        }
      }

      // Au cas où il manquerait encore un créneau pour atteindre sessionsPerWeek
      let fallbackIdx = 0;
      while (weekFinalSlots.length < sessionsPerWeek) {
        const dName = schoolDaysList[fallbackIdx % schoolDaysList.length];
        const pNum = Math.floor(fallbackIdx / schoolDaysList.length) + 1;
        const key = `${dName.toLowerCase()}_${pNum}`;
        if (!usedSlotKeys.has(key)) {
          usedSlotKeys.add(key);
          weekFinalSlots.push({
            day: dName,
            period: pNum,
            lessonTitle: '',
            classwork: '',
            support: '',
            homework: '',
            hasContent: false
          });
        }
        fallbackIdx++;
      }

      // Trier chronologiquement par Jour puis Période dans la semaine
      weekFinalSlots.sort((a, b) => {
        const dA = dayOrder[a.day.toLowerCase()] || 99;
        const dB = dayOrder[b.day.toLowerCase()] || 99;
        if (dA !== dB) return dA - dB;
        return a.period - b.period;
      });

      const manualForWeek = preservedManualByWeek.get(wNum) || [];

      if (isWithinSyncRange) {
        weeksWithData.add(wNum);
      }

      weekFinalSlots.forEach((slot, sIdx) => {
        const prevManual = manualForWeek[sIdx] || null;
        let lessonTitle = slot.lessonTitle || (prevManual ? prevManual.lessonTitle : '') || '';
        let classwork = slot.classwork || (prevManual ? prevManual.classwork : '') || '';
        let support = slot.support || (prevManual ? prevManual.support : '') || '';
        let homework = slot.homework || (prevManual ? prevManual.homework : '') || '';
        let unit = (prevManual && prevManual.unit) ? prevManual.unit : defaultUnit;

        if (isWithinSyncRange) {
          // Pour la période synchronisée (Sem 1 ➔ Présent), ne jamais laisser de champs vides (ex: Semaine 1 d'orientation)
          const fallbackInfo = getSpecialOrOrientationContent(wNum, slot.day, sIdx);
          if (!lessonTitle && !classwork && !homework) {
            lessonTitle = fallbackInfo.lessonTitle;
            classwork = fallbackInfo.classwork;
            support = support || fallbackInfo.support;
            homework = fallbackInfo.homework;
            unit = fallbackInfo.unit || unit;
          } else {
            // Compléter les champs secondaires s'ils sont vides pour avoir une distribution bien remplie
            if (!lessonTitle) {
              lessonTitle = classwork.split('\n')[0].substring(0, 90) || fallbackInfo.lessonTitle;
            }
            if (!classwork) {
              classwork = `Activités d'apprentissage et exercices d'application : ${lessonTitle}`;
            }
            if (!support) {
              support = `Manuel scolaire, cahier d'activités, tableau`;
            }
            if (!homework) {
              homework = `Exercices d'application et révision du cours`;
            }
          }

          syncedCount++;
          newSessions.push({
            sessionNumber: newSessions.length + 1,
            week: wNum,
            weekDates: weekDatesBadge,
            startDate: wDates.start || '',
            endDate: wDates.end || '',
            day: slot.day,
            period: slot.period,
            term: termNum,
            unit: unit,
            lessonTitle,
            classwork,
            support,
            homework,
            completed: true,
            completedInWeek: wNum,
            completedDate: (planDoc && planDoc.updatedAt) ? planDoc.updatedAt : new Date().toISOString()
          });
        } else {
          // Semaines futures après endWeek : préserver ce qui a été saisi ou laisser prêt avec l'emploi du temps exact
          const hasFutureContent = Boolean(lessonTitle || classwork || support || homework);
          newSessions.push({
            sessionNumber: newSessions.length + 1,
            week: wNum,
            weekDates: weekDatesBadge,
            startDate: wDates.start || '',
            endDate: wDates.end || '',
            day: slot.day,
            period: slot.period,
            term: termNum,
            unit: unit,
            lessonTitle,
            classwork,
            support,
            homework,
            completed: Boolean(prevManual && prevManual.completed),
            completedInWeek: (prevManual && prevManual.completedInWeek) ? prevManual.completedInWeek : (hasFutureContent ? wNum : null),
            completedDate: (prevManual && prevManual.completedDate) ? prevManual.completedDate : null
          });
        }
      });
    }

    distDoc.sessions = newSessions;
    distDoc.weeksCount = targetWeeksCount;
    distDoc.sessionsPerWeek = sessionsPerWeek;
    distDoc.totalSessionsPerYear = newSessions.length;
    distDoc.updatedAt = new Date().toISOString();

    await db.collection('annual_distributions').updateOne(
      { _id: distDoc._id },
      { $set: distDoc },
      { upsert: true }
    );

    const weeksArray = Array.from(weeksWithData).sort((a, b) => a - b);
    const weeksLabel = weeksArray.length > 0 
      ? `de la Semaine ${weeksArray[0]} à la Semaine ${weeksArray[weeksArray.length - 1]}`
      : `de la Semaine ${startWeek} à la Semaine ${endWeek}`;

    res.status(200).json({
      success: true,
      syncedCount,
      sessionsPerWeek,
      weeksScannedCount: weeksArray.length,
      weeksLabel,
      distribution: distDoc,
      message: `${syncedCount} séance(s) synchronisée(s) avec succès ${weeksLabel} (${sessionsPerWeek} séance(s)/semaine selon l'emploi du temps, sans doublons ni champs vides) !`
    });
  } catch (error) {
    console.error('Erreur sync-from-weekly-plan:', error);
    res.status(500).json({ error: error.message });
  }
});


app.post('/api/special-days', async (req, res) => {
  try {
    const { section = 'garcons', week, day, classe = 'all', type = 'no_courses', title, description, message, isNoSchool = true, photos = [] } = req.body;
    const weekNum = parseInt(week, 10);
    if (!day || isNaN(weekNum)) {
      return res.status(400).json({ error: 'Jour et Semaine requis.' });
    }
    
    // Normalisation de la classe ('all', 'ALL', 'toutes' -> 'all')
    const rawClass = String(classe || 'all').trim();
    const normClass = (rawClass.toLowerCase() === 'all' || rawClass.toLowerCase() === 'toutes' || rawClass === '') ? 'all' : rawClass;

    // Normalisation du jour
    const rawDay = String(day).trim();
    const dayMap = {
      'dimanche': 'Dimanche', 'أحد': 'Dimanche', 'الأحد': 'Dimanche',
      'lundi': 'Lundi', 'إثنين': 'Lundi', 'الاثنين': 'Lundi',
      'mardi': 'Mardi', 'ثلاثاء': 'Mardi', 'الثلاثاء': 'Mardi',
      'mercredi': 'Mercredi', 'أربعاء': 'Mercredi', 'الأربعاء': 'Mercredi',
      'jeudi': 'Jeudi', 'خميس': 'Jeudi', 'الخميس': 'Jeudi'
    };
    const normDay = dayMap[rawDay.toLowerCase()] || (rawDay.charAt(0).toUpperCase() + rawDay.slice(1));

    // Nettoyage et formatage des photos
    const cleanedPhotos = (Array.isArray(photos) ? photos : []).map(p => {
      if (typeof p === 'string' && p.trim()) {
        return { url: convertGoogleDriveUrl(p.trim()), caption: '' };
      }
      if (p && typeof p === 'object' && (p.url || p.src || p.data)) {
        return {
          url: convertGoogleDriveUrl(String(p.url || p.src || p.data || '').trim()),
          caption: String(p.caption || p.name || '').trim()
        };
      }
      return null;
    }).filter(p => p && p.url);

    // Support si une photo unique directe est passée
    const directPhoto = req.body.photoUrl || req.body.photo || req.body.image || req.body.imageUrl;
    if (directPhoto && typeof directPhoto === 'string' && directPhoto.trim()) {
      cleanedPhotos.push({
        url: convertGoogleDriveUrl(directPhoto.trim()),
        caption: title || 'Photo'
      });
    }

    // Auto-inclusion de l'affiche officielle pour la Fête Nationale si la liste est vide
    if (cleanedPhotos.length === 0 && /f[eê]te\s*nationale/i.test(title || '')) {
      cleanedPhotos.push({
        url: 'https://drive.google.com/thumbnail?id=1tLpelITZSuch6gckvasulKDnm__aeF78&sz=w2560',
        caption: 'Célébration Fête Nationale'
      });
    }

    const db = await connectToDatabase();
    const docId = `${section}_${weekNum}_${normDay}_${normClass}`;
    const doc = {
      _id: docId,
      section,
      week: weekNum,
      day: normDay,
      classe: normClass,
      type: type || 'no_courses',
      title: title || 'Journée Sans Cours',
      description: description || message || '',
      message: message || description || '',
      isNoSchool: Boolean(isNoSchool),
      photos: cleanedPhotos,
      updatedAt: new Date()
    };
    await db.collection('special_days').updateOne(
      { _id: docId },
      { $set: doc },
      { upsert: true }
    );
    console.log(`[Special Day] Journée ${normDay} S${weekNum} (${section}, classe: ${normClass}) enregistrée: "${title}" avec ${cleanedPhotos.length} photo(s).`);
    res.status(200).json({ success: true, message: 'Journée spéciale enregistrée avec succès.', specialDay: doc });
  } catch (error) {
    console.error('Erreur /api/special-days POST:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/special-days/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const db = await connectToDatabase();
    await db.collection('special_days').deleteOne({ _id: id });
    console.log(`[Special Day] Journée spéciale supprimée: ${id}`);
    res.status(200).json({ success: true, message: 'Journée spéciale supprimée.' });
  } catch (error) {
    console.error('Erreur /api/special-days/:id DELETE:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/special-days', async (req, res) => {
  try {
    const { id, section, week, day, classe = 'all' } = (req.body && Object.keys(req.body).length > 0) ? req.body : req.query;
    const db = await connectToDatabase();
    let query = {};
    if (id) {
      query = { _id: id };
    } else if (section && week && day) {
      query = { _id: `${section}_${parseInt(week, 10)}_${day}_${classe || 'all'}` };
    } else {
      return res.status(400).json({ error: 'Identifiant manquant.' });
    }
    await db.collection('special_days').deleteOne(query);
    console.log(`[Special Day] Journée spéciale supprimée:`, query);
    res.status(200).json({ success: true, message: 'Journée spéciale supprimée.' });
  } catch (error) {
    console.error('Erreur /api/special-days DELETE:', error);
    res.status(500).json({ error: error.message });
  }
});

const escapeRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function detectClassDuplicateTarget(className, allExistingClasses) {
  if (!className) return null;
  const str = String(className).trim();
  // Regex pour détecter les suffixes de section redondants : PEI1 Garçons -> PEI1, DP2 Garçons -> DP2, etc.
  const suffixMatch = str.match(/^(.+?)\s*(?:Garçons|Garcons|Filles|Fille|Section\s*Garçons|Section\s*Filles)$/i);
  if (suffixMatch) {
    const candidate = suffixMatch[1].trim();
    if (allExistingClasses.some(c => c.toLowerCase() === candidate.toLowerCase())) {
      return candidate;
    }
  }
  // Détection par code canonique
  const canonMatch = str.match(/\b(PEI[1-5]|DP[1-2]|PP[1-5]|PS|MS|GS)\b/i);
  if (canonMatch) {
    const canonCode = canonMatch[1].toUpperCase();
    if (canonCode.toLowerCase() !== str.toLowerCase() && allExistingClasses.some(c => c.toLowerCase() === canonCode.toLowerCase())) {
      return canonCode;
    }
  }
  return null;
}

// Lectures ciblées : éviter les réponses BSON de plusieurs Mo sur les sockets Workers.
async function readPlanDocuments(db, query, omittedFields = []) {
  const projection = {};
  for (const field of omittedFields) {
    projection['data.' + field] = 0;
    projection['rowsData.' + field] = 0;
  }
  const cursor = db.collection('plans').find(query, omittedFields.length ? { projection } : {});
  if (IS_CLOUDFLARE_WORKER && typeof cursor.batchSize === 'function') cursor.batchSize(2);
  return cursor.toArray();
}

// Les listes de matières/enseignants n'ont besoin que des combinaisons distinctes.
async function readPlanAssignmentDocuments(db, query) {
  const plans = db.collection('plans');
  if (!(db instanceof InMemoryDb) && typeof plans.aggregate === 'function') {
    const grouped = await plans.aggregate([
      { $match: query },
      { $unwind: { path: '$data', includeArrayIndex: 'rowIndex' } },
      { $sort: { week: -1, rowIndex: 1 } },
      { $group: {
        _id: { classe: '$data.Classe', matiere: '$data.Matière', enseignant: '$data.Enseignant' },
        week: { $first: '$week' }, rowIndex: { $first: '$rowIndex' }
      } },
      { $sort: { week: -1, rowIndex: 1 } }
    ]).toArray();
    if (grouped.every(r => r._id && ['classe', 'matiere', 'enseignant'].every(k => typeof r._id[k] === 'string'))) {
      return grouped.map(r => ({
        week: r.week,
        data: [{ Classe: r._id.classe, 'Matière': r._id.matiere, Enseignant: r._id.enseignant }]
      }));
    }
  }
  // Compatibilité avec les plans anciens contenant des entêtes non canoniques.
  return readPlanDocuments(db, query, ['Leçon', 'Devoirs', 'Travaux de classe', 'Support', 'Objectifs', '_originalCopy']);
}

async function readPlanClassCounts(db, section) {
  const counts = new Map();
  const add = (raw, count) => {
    const c = cleanClassNameServer(String(raw || '').trim());
    if (!c || c === '—' || c === '-' || !isClassAllowedInSection(c, section)) return;
    const key = c.toLowerCase();
    const previous = counts.get(key);
    if (previous) previous.count += count;
    else counts.set(key, { name: c, count });
  };
  const plans = db.collection('plans');
  if (!(db instanceof InMemoryDb) && typeof plans.aggregate === 'function') {
    // La collection MongoDB utilise la clé canonique Classe. Ne transférer que les noms et compteurs.
    const grouped = await plans.aggregate([
      { $match: { section } },
      { $unwind: '$data' },
      { $group: { _id: '$data.Classe', count: { $sum: 1 } } }
    ]).toArray();
    if (grouped.every(g => typeof g._id === 'string' && g._id.trim())) {
      grouped.forEach(g => add(g._id, g.count));
      return Array.from(counts.values());
    }
    // Plans anciens avec clés non canoniques : préserver la résolution findKey existante.
  }
  const docs = await readPlanDocuments(db, { section },
    ['Leçon', 'Devoirs', 'Travaux de classe', 'Support', 'Objectifs', '_originalCopy']);
  docs.forEach(p => {
    if (!Array.isArray(p.data)) return;
    p.data.forEach(r => {
      if (r && typeof r === 'object') add(r[findKey(r, 'Classe')] || r.Classe || r.classe, 1);
    });
  });
  return Array.from(counts.values());
}

app.get('/api/all-classes', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();

    // MongoDB ne renvoie que les classes et leurs compteurs, pas les plans complets.
    const planClasses = await readPlanClassCounts(db, section);
    if (planClasses.length > 0) {
      return res.status(200).json(planClasses.map(c => c.name).sort());
    }

    // 2. Fallback vers class_schedules de la section
    const schedDocs = await db.collection('class_schedules').find({ section }).toArray();
    if (schedDocs && schedDocs.length > 0) {
      const schedClassSet = new Set();
      schedDocs.forEach(d => {
        const c = cleanClassNameServer(d.classe);
        if (c && isClassAllowedInSection(c, section)) schedClassSet.add(c);
      });
      if (schedClassSet.size > 0) {
        return res.status(200).json(Array.from(schedClassSet).sort());
      }
    }

    let baseList = [];
    if (section === 'maternelle') {
      baseList = ['PS', 'MS', 'GS'];
    } else if (section === 'primaire') {
      baseList = ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'];
    } else {
      baseList = ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2'];
    }

    res.status(200).json(baseList.sort());
  } catch (error) {
    console.error('Erreur MongoDB /api/all-classes:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// --------------------- ROUTES DE GESTION & SUPPRESSION DES CLASSES ---------------------

app.get('/api/admin/classes', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const db = await connectToDatabase();

    const planClasses = await readPlanClassCounts(db, section);
    const countMap = Object.fromEntries(planClasses.map(c => [c.name, c.count]));
    let allList = planClasses.map(c => c.name);

    // Uniquement si aucun plan n'a de classes, utiliser la liste par défaut propre
    if (allList.length === 0) {
      if (section === 'maternelle') allList = ['PS', 'MS', 'GS'];
      else if (section === 'primaire') allList = ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'];
      else allList = ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2'];
    }

    const duplicates = [];
    const classItems = allList.sort().map(name => {
      const count = countMap[name] || 0;
      return {
        name,
        count,
        visible: true,
        isDuplicate: false,
        suggestedMerge: null
      };
    });

    res.status(200).json({
      section,
      classes: classItems,
      duplicatesFound: duplicates,
      visibleClasses: classItems.map(c => c.name),
      hiddenClasses: []
    });
  } catch (error) {
    console.error('Erreur /api/admin/classes:', error);
    res.status(500).json({ error: error.message });
  }
});

// Ajouter une nouvelle classe à une section
app.post('/api/admin/add-class', async (req, res) => {
  try {
    const { section = 'garcons', classe } = req.body;
    if (!classe || !String(classe).trim()) {
      return res.status(400).json({ error: 'Nom de classe manquant.' });
    }
    const newClass = String(classe).trim().toUpperCase();
    const db = await connectToDatabase();

    const visDoc = await db.collection('settings').findOne({ _id: `classes_visibility_${section}` });
    const currentHidden = (visDoc && Array.isArray(visDoc.hiddenClasses) ? visDoc.hiddenClasses : [])
      .filter(c => c.toLowerCase() !== newClass.toLowerCase());
    const currentVisible = Array.from(new Set([
      ...(visDoc && Array.isArray(visDoc.visibleClasses) ? visDoc.visibleClasses : []),
      newClass
    ]));

    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          visibleClasses: currentVisible,
          hiddenClasses: currentHidden,
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    // Initialiser une entrée class_schedules si elle n'existe pas
    const existingSched = await db.collection('class_schedules').findOne({ section, classe: newClass });
    if (!existingSched) {
      await db.collection('class_schedules').insertOne({
        section,
        classe: newClass,
        slots: [],
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`➕ [Admin] Nouvelle classe "${newClass}" ajoutée à la section ${section}.`);
    res.status(200).json({
      success: true,
      message: `Classe "${newClass}" ajoutée avec succès à la section ${section}.`,
      classe: newClass,
      visibleClasses: currentVisible
    });
  } catch (error) {
    console.error('Erreur /api/admin/add-class:', error);
    res.status(500).json({ error: error.message });
  }
});

// Supprimer définitivement une classe
app.post('/api/admin/delete-class', async (req, res) => {
  try {
    const { section = 'garcons', classe } = req.body;
    if (!classe || !String(classe).trim()) {
      return res.status(400).json({ error: 'Nom de classe manquant.' });
    }
    const targetClass = String(classe).trim();
    const db = await connectToDatabase();

    // 1. Supprimer toutes les lignes de cette classe dans les plans de la section
    const plans = await db.collection('plans').find({ section }).toArray();
    let totalDeletedRows = 0;

    for (const p of plans) {
      if (Array.isArray(p.data)) {
        const initialLen = p.data.length;
        p.data = p.data.filter(r => {
          const c = String(r.Classe || r.classe || (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : '') || '').trim();
          return c.toLowerCase() !== targetClass.toLowerCase();
        });
        if (p.data.length !== initialLen) {
          totalDeletedRows += (initialLen - p.data.length);
          if (p.classNotes && p.classNotes[targetClass]) delete p.classNotes[targetClass];
          if (p.classNotesPhotos && p.classNotesPhotos[targetClass]) delete p.classNotesPhotos[targetClass];
          await db.collection('plans').updateOne(
            { _id: p._id },
            { $set: { data: p.data, classNotes: p.classNotes || {}, classNotesPhotos: p.classNotesPhotos || {}, updatedAt: new Date() } }
          );
        }
      }
    }

    // 2. Nettoyer l'emploi du temps canonique (class_schedules)
    await db.collection('class_schedules').deleteMany({
      section,
      classe: { $regex: new RegExp(`^${escapeRegex(targetClass)}$`, 'i') }
    });

    // 3. Nettoyer les liaisons de matières (class_subject_teachers)
    await db.collection('class_subject_teachers').deleteMany({
      section,
      classe: { $regex: new RegExp(`^${escapeRegex(targetClass)}$`, 'i') }
    });

    // 4. Enregistrer dans les classes masquées pour empêcher sa réapparition
    const visDoc = await db.collection('settings').findOne({ _id: `classes_visibility_${section}` });
    const currentHidden = new Set(visDoc && Array.isArray(visDoc.hiddenClasses) ? visDoc.hiddenClasses : []);
    currentHidden.add(targetClass);
    const currentVisible = (visDoc && Array.isArray(visDoc.visibleClasses) ? visDoc.visibleClasses : [])
      .filter(c => c.toLowerCase() !== targetClass.toLowerCase());

    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          hiddenClasses: Array.from(currentHidden),
          visibleClasses: currentVisible,
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`🗑️ [Admin] Classe "${targetClass}" supprimée de la section ${section} (${totalDeletedRows} lignes supprimées).`);
    res.status(200).json({
      success: true,
      message: `Classe "${targetClass}" supprimée avec succès (${totalDeletedRows} cours effacés).`,
      deletedCount: totalDeletedRows,
      visibleClasses: currentVisible
    });
  } catch (error) {
    console.error('Erreur /api/admin/delete-class:', error);
    res.status(500).json({ error: error.message });
  }
});

// Fusionner une classe (ex: "PEI1 Garçons" -> "PEI1")
app.post('/api/admin/merge-class', async (req, res) => {
  try {
    const { section = 'garcons', sourceClass, targetClass } = req.body;
    if (!sourceClass || !targetClass || !String(sourceClass).trim() || !String(targetClass).trim()) {
      return res.status(400).json({ error: 'Classes source et cible requises.' });
    }
    const src = String(sourceClass).trim();
    const dst = String(targetClass).trim();
    if (src.toLowerCase() === dst.toLowerCase()) {
      return res.status(400).json({ error: 'La classe source et cible sont identiques.' });
    }

    const db = await connectToDatabase();
    const plans = await db.collection('plans').find({ section }).toArray();
    let totalMergedRows = 0;

    for (const p of plans) {
      if (Array.isArray(p.data)) {
        let modified = false;
        p.data.forEach(r => {
          const cKey = r.Classe !== undefined ? 'Classe' : (r.classe !== undefined ? 'classe' : null);
          if (cKey && String(r[cKey]).trim().toLowerCase() === src.toLowerCase()) {
            r[cKey] = dst;
            modified = true;
            totalMergedRows++;
          }
        });
        if (modified) {
          if (p.classNotes && p.classNotes[src]) {
            p.classNotes[dst] = (p.classNotes[dst] ? p.classNotes[dst] + '\n' : '') + p.classNotes[src];
            delete p.classNotes[src];
          }
          if (p.classNotesPhotos && p.classNotesPhotos[src] && !p.classNotesPhotos[dst]) {
            p.classNotesPhotos[dst] = p.classNotesPhotos[src];
            delete p.classNotesPhotos[src];
          }
          await db.collection('plans').updateOne(
            { _id: p._id },
            { $set: { data: p.data, classNotes: p.classNotes || {}, classNotesPhotos: p.classNotesPhotos || {}, updatedAt: new Date() } }
          );
        }
      }
    }

    // Mettre à jour aussi dans élèves, devoirs et liaisons de professeurs
    await db.collection('students').updateMany(
      { section, classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
      { $set: { classe: dst } }
    );
    await db.collection('homework').updateMany(
      { section, classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
      { $set: { classe: dst } }
    );
    await db.collection('class_subject_teachers').updateMany(
      { section, classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
      { $set: { classe: dst } }
    );

    // Mettre la source dans hiddenClasses pour éviter qu'elle ne réapparaisse
    const visDoc = await db.collection('settings').findOne({ _id: `classes_visibility_${section}` });
    const currentHidden = new Set(visDoc && Array.isArray(visDoc.hiddenClasses) ? visDoc.hiddenClasses : []);
    currentHidden.add(src);
    const currentVisible = new Set(visDoc && Array.isArray(visDoc.visibleClasses) ? visDoc.visibleClasses : []);
    currentVisible.delete(src);
    currentVisible.add(dst);

    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          hiddenClasses: Array.from(currentHidden),
          visibleClasses: Array.from(currentVisible),
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`🔀 [Admin] Classe "${src}" fusionnée dans "${dst}" (${totalMergedRows} cours mis à jour).`);
    res.status(200).json({
      success: true,
      message: `La classe "${src}" a été fusionnée dans "${dst}" avec succès (${totalMergedRows} cours mis à jour).`,
      mergedCount: totalMergedRows
    });
  } catch (error) {
    console.error('Erreur /api/admin/merge-class:', error);
    res.status(500).json({ error: error.message });
  }
});

// Nettoyer automatiquement tous les doublons de la section (ex: "PEI1 Garçons" -> "PEI1")
app.post('/api/admin/auto-clean-duplicates', async (req, res) => {
  try {
    const { section = 'garcons' } = req.body;
    const db = await connectToDatabase();

    // 1. Récupérer toutes les classes potentielles depuis plans, class_schedules et settings
    const rawClasses = await db.collection('plans').distinct('data.Classe', { section: section, 'data.Classe': { $nin: [null, ""] } });
    const distinctInDb = (rawClasses || []).map(c => String(c || '').trim()).filter(c => c.length > 0);

    const schedClasses = await db.collection('class_schedules').distinct('classe', { section });
    const distinctSched = (schedClasses || []).map(c => String(c || '').trim()).filter(c => c.length > 0);

    const visDoc = await db.collection('settings').findOne({ _id: `classes_visibility_${section}` });
    const visClasses = (visDoc && Array.isArray(visDoc.visibleClasses)) ? visDoc.visibleClasses : [];

    let defaultList = [];
    if (section === 'maternelle') defaultList = ['PS', 'MS', 'GS'];
    else if (section === 'primaire') defaultList = ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'];
    else defaultList = ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2'];

    const allList = Array.from(new Set([...defaultList, ...distinctInDb, ...distinctSched, ...visClasses]));
    const duplicatesToMerge = [];

    allList.forEach(name => {
      const target = detectClassDuplicateTarget(name, allList);
      if (target && target.toLowerCase() !== name.toLowerCase()) {
        duplicatesToMerge.push({ source: name, target });
      }
    });

    if (duplicatesToMerge.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'Aucun doublon détecté pour cette section.',
        mergedCount: 0,
        mergedPairs: []
      });
    }

    const plans = await db.collection('plans').find({ section }).toArray();
    let totalMergedRows = 0;
    const currentHidden = new Set(visDoc && Array.isArray(visDoc.hiddenClasses) ? visDoc.hiddenClasses : []);
    const currentVisible = new Set(visDoc && Array.isArray(visDoc.visibleClasses) ? visDoc.visibleClasses : defaultList);

    for (const pair of duplicatesToMerge) {
      const src = pair.source;
      const dst = pair.target;

      // a) Mettre à jour toutes les lignes des plans hebdomadaires
      for (const p of plans) {
        if (Array.isArray(p.data)) {
          let modified = false;
          p.data.forEach(r => {
            const cKey = r.Classe !== undefined ? 'Classe' : (r.classe !== undefined ? 'classe' : null);
            if (cKey && String(r[cKey]).trim().toLowerCase() === src.toLowerCase()) {
              r[cKey] = dst;
              modified = true;
              totalMergedRows++;
            }
          });
          if (modified) {
            if (p.classNotes && p.classNotes[src]) {
              p.classNotes[dst] = (p.classNotes[dst] ? p.classNotes[dst] + '\n' : '') + p.classNotes[src];
              delete p.classNotes[src];
            }
            await db.collection('plans').updateOne(
              { _id: p._id },
              { $set: { data: p.data, classNotes: p.classNotes || {}, updatedAt: new Date() } }
            );
          }
        }
      }

      // b) Fusionner dans class_schedules
      const srcSched = await db.collection('class_schedules').findOne({
        section,
        classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') }
      });
      if (srcSched && Array.isArray(srcSched.slots)) {
        const dstSched = await db.collection('class_schedules').findOne({
          section,
          classe: { $regex: new RegExp(`^${escapeRegex(dst)}$`, 'i') }
        });
        const existingDstSlots = (dstSched && Array.isArray(dstSched.slots)) ? dstSched.slots : [];
        const mergedSlotsMap = new Map();
        existingDstSlots.forEach(s => {
          if (s && s.jour && s.periode) mergedSlotsMap.set(`${s.jour.toLowerCase()}_${s.periode}`, s);
        });
        srcSched.slots.forEach(s => {
          if (s && s.jour && s.periode && !mergedSlotsMap.has(`${s.jour.toLowerCase()}_${s.periode}`)) {
            mergedSlotsMap.set(`${s.jour.toLowerCase()}_${s.periode}`, s);
          }
        });
        await db.collection('class_schedules').updateOne(
          { section, classe: dst },
          { $set: { section, classe: dst, slots: Array.from(mergedSlotsMap.values()), updatedAt: new Date() } },
          { upsert: true }
        );
      }
      await db.collection('class_schedules').deleteMany({
        section,
        classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') }
      });

      // c) Mettre à jour class_subject_teachers
      await db.collection('class_subject_teachers').updateMany(
        { section, classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
        { $set: { classe: dst } }
      );

      // d) Mettre à jour les élèves et devoirs
      await db.collection('students').updateMany(
        { section, $or: [
          { classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
          { class: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } }
        ] },
        { $set: { classe: dst, class: dst } }
      );
      await db.collection('homework').updateMany(
        { section, classe: { $regex: new RegExp(`^${escapeRegex(src)}$`, 'i') } },
        { $set: { classe: dst } }
      );

      // e) Mettre à jour la visibilité
      currentHidden.add(src);
      currentVisible.delete(src);
      currentVisible.add(dst);
    }

    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          hiddenClasses: Array.from(currentHidden),
          visibleClasses: Array.from(currentVisible),
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`✨ [Admin] ${duplicatesToMerge.length} doublons nettoyés et fusionnés (${totalMergedRows} cours).`);
    res.status(200).json({
      success: true,
      message: `${duplicatesToMerge.length} doublon(s) nettoyé(s) et fusionné(s) avec succès (${totalMergedRows} cours mis à jour).`,
      mergedCount: totalMergedRows,
      mergedPairs: duplicatesToMerge,
      visibleClasses: Array.from(currentVisible)
    });
  } catch (error) {
    console.error('Erreur /api/admin/auto-clean-duplicates:', error);
    res.status(500).json({ error: error.message });
  }
});

// Appliquer / importer les classes et l'emploi du temps depuis le tableau de saisie hebdomadaire
app.post('/api/admin/import-schedule-from-plan', async (req, res) => {
  try {
    const { section = 'garcons', week = 1, clientPlanData = [] } = req.body;
    const db = await connectToDatabase();

    // 1. Rassembler les lignes du plan hebdomadaire (en privilégiant clientPlanData et la semaine demandée, puis les autres plans de la section)
    let candidateRows = [];
    if (Array.isArray(clientPlanData) && clientPlanData.length > 0) {
      candidateRows.push(...clientPlanData);
    }

    const planDocs = await db.collection('plans').find({ section }).toArray();
    // Mettre la semaine demandée en premier
    planDocs.sort((a, b) => (Number(a.week) === Number(week) ? -1 : (Number(b.week) === Number(week) ? 1 : 0)));
    planDocs.forEach(p => {
      if (Array.isArray(p.data)) {
        candidateRows.push(...p.data);
      }
    });

    const isPlaceholderMat = (m) => {
      const s = String(m || '').trim();
      return !s || s === '—' || s === '-' || s === '–';
    };

    // Extraire strictement les classes présentes dans le Tableau de Saisie (sans inventer de classes absentes)
    const canonicalClassNames = new Map();
    const classSlotsMap = new Map();

    candidateRows.forEach(row => {
      if (!row || typeof row !== 'object') return;
      const rawClsInput = String(row[findKey(row, 'Classe')] || row.Classe || row.classe || '').trim();
      const rawCls = cleanClassNameServer(rawClsInput);
      if (!rawCls || rawCls === '—' || rawCls === '-') return;
      if (!isClassAllowedInSection(rawCls, section)) return;

      const clsLow = rawCls.toLowerCase();
      if (!canonicalClassNames.has(clsLow)) {
        canonicalClassNames.set(clsLow, rawCls);
      }
      const targetClass = canonicalClassNames.get(clsLow);
      if (!classSlotsMap.has(targetClass)) {
        classSlotsMap.set(targetClass, new Map());
      }

      const mat = String(row[findKey(row, 'Matière')] || row['Matière'] || row.matiere || '').trim();
      if (isPlaceholderMat(mat)) return;

      const rawJour = row[findKey(row, 'Jour')] || row['Jour'] || row.jour || '';
      const day = (typeof extractDayNameFromString === 'function' ? extractDayNameFromString(rawJour) : rawJour) || String(rawJour).trim();
      const rawPer = row[findKey(row, 'Période')] || row['Période'] || row.periode || '1';
      const per = String(rawPer).replace(/[^0-9]/g, '') || '1';
      const rawEns = String(row[findKey(row, 'Enseignant')] || row['Enseignant'] || row.enseignant || '').trim();
      const ens = isTeacherAllowedInSection(rawEns, section) ? rawEns : '';

      const slotKey = `${day.toLowerCase()}_${per}`;
      const existing = classSlotsMap.get(targetClass).get(slotKey);

      const lec = String(row[findKey(row, 'Leçon')] || row['Leçon'] || '').trim();
      const dev = String(row[findKey(row, 'Devoirs')] || row['Devoirs'] || '').trim();
      const hasContent = Boolean((lec && lec !== '—' && lec !== '-') || (dev && dev !== '—' && dev !== '-'));

      // Conserver strictement le nom de l'enseignant et de la matière tels qu'ils figurent dans le tableau de saisie / Excel
      if (!existing || (!existing.hasContent && hasContent) || (!existing.enseignant && ens && ens !== '—')) {
        classSlotsMap.get(targetClass).set(slotKey, {
          jour: day,
          periode: per,
          matiere: mat,
          enseignant: (ens && ens !== '—' && ens !== '-') ? ens : (existing?.enseignant || ''),
          hasContent: hasContent || (existing?.hasContent || false),
          lessonPreview: (lec && lec !== '—' && lec !== '-') ? lec.substring(0, 50) : '',
          homeworkPreview: (dev && dev !== '—' && dev !== '-') ? dev.substring(0, 50) : ''
        });
      }
    });

    // Enregistrer chaque classe dans class_schedules et supprimer les classes qui n'existent pas dans le tableau de saisie
    let totalImportedSlots = 0;
    const finalClasses = Array.from(classSlotsMap.keys()).sort();

    if (finalClasses.length > 0) {
      await db.collection('class_schedules').deleteMany({
        section,
        classe: { $nin: finalClasses }
      });
      await db.collection('class_subject_teachers').deleteMany({
        section,
        classe: { $nin: [...finalClasses, 'all'] }
      });
    }

    for (const cls of finalClasses) {
      const slots = Array.from(classSlotsMap.get(cls).values());
      totalImportedSlots += slots.length;

      await db.collection('class_schedules').updateOne(
        { section, classe: cls },
        {
          $set: {
            section,
            classe: cls,
            slots,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );

      // Mettre à jour class_subject_teachers en conservant exactement les enseignants saisis
      for (const s of slots) {
        if (s.matiere && s.enseignant && s.enseignant !== '—' && s.enseignant !== '-') {
          await db.collection('class_subject_teachers').updateOne(
            { section, classe: cls, matiere: s.matiere },
            { $set: { section, classe: cls, matiere: s.matiere, enseignant: s.enseignant, updatedAt: new Date() } },
            { upsert: true }
          );
        }
      }
    }

    // Mettre à jour la visibilité des classes pour que l'Emploi du Temps ait strictement les mêmes classes que le Tableau de Saisie
    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          visibleClasses: finalClasses,
          hiddenClasses: [],
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`📥 [Admin] Emploi du temps synchronisé depuis le tableau de saisie (${section}): ${finalClasses.length} classes, ${totalImportedSlots} créneaux.`);
    res.status(200).json({
      success: true,
      message: `Emploi du temps et classes synchronisés avec succès depuis le tableau de saisie (${finalClasses.length} classes, ${totalImportedSlots} créneaux).`,
      classes: finalClasses,
      totalSlots: totalImportedSlots,
      visibleClasses: finalClasses
    });
  } catch (error) {
    console.error('Erreur /api/admin/import-schedule-from-plan:', error);
    res.status(500).json({ error: error.message });
  }
});

// Enregistrer la visibilité des classes pour l'affichage sur le tableau
app.post('/api/admin/set-class-visibility', async (req, res) => {
  try {
    const { section = 'garcons', visibleClasses = [], hiddenClasses = [] } = req.body;
    const db = await connectToDatabase();

    const cleanVisible = Array.isArray(visibleClasses) ? visibleClasses.map(c => String(c).trim()).filter(Boolean) : [];
    const cleanHidden = Array.isArray(hiddenClasses) ? hiddenClasses.map(c => String(c).trim()).filter(Boolean) : [];

    await db.collection('settings').updateOne(
      { _id: `classes_visibility_${section}` },
      {
        $set: {
          section,
          visibleClasses: cleanVisible,
          hiddenClasses: cleanHidden,
          updatedAt: new Date()
        }
      },
      { upsert: true }
    );

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    console.log(`👁️ [Admin] Visibilité des classes mise à jour pour section ${section}: ${cleanVisible.length} visibles, ${cleanHidden.length} masquées.`);
    res.status(200).json({
      success: true,
      message: 'Paramètres d\'affichage des classes enregistrés avec succès.',
      visibleClasses: cleanVisible,
      hiddenClasses: cleanHidden
    });
  } catch (error) {
    console.error('Erreur /api/admin/set-class-visibility:', error);
    res.status(500).json({ error: error.message });
  }
});

// --------------------- Gestion & Réorganisation de l'Emploi du Temps ---------------------

app.get('/api/admin/schedule-class', async (req, res) => {
  try {
    const section = req.query.section || 'garcons';
    const week = parseInt(req.query.week, 10) || 1;
    const classe = req.query.classe || '';

    const db = await connectToDatabase();
    const docId = `${section}_${week}`;

    let planDoc = await db.collection('plans').findOne({
      $or: [
        { _id: docId },
        { _id: `${section}_${String(week)}` },
        { week: week, section: section },
        { week: String(week), section: section }
      ]
    });

    let sourceRows = [];
    if (planDoc && Array.isArray(planDoc.data)) {
      sourceRows = planDoc.data;
    } else {
      const fallbackDoc = await db.collection('plans').findOne({
        section: section,
        'data.Classe': { $exists: true }
      });
      if (fallbackDoc && Array.isArray(fallbackDoc.data)) {
        sourceRows = fallbackDoc.data;
      }
    }

    const classRows = (classe && isClassAllowedInSection(classe, section))
      ? sourceRows.filter(r => {
          const c = r[findKey(r, 'Classe')];
          return c && isClassAllowedInSection(c, section) && isClassMatchServer(c, classe);
        })
      : [];

    const dayValuesOrder = { "Dimanche": 1, "Lundi": 2, "Mardi": 3, "Mercredi": 4, "Jeudi": 5 };
    const getDayOrd = (j) => dayValuesOrder[extractDayNameFromString(j) || j] || 99;
    const getPerNum = (p) => { const n = parseInt(p, 10); return isNaN(n) ? 99 : n; };

    const isPlaceholderMat = (m) => {
      const s = String(m || '').trim();
      return !s || s === '—' || s === '-' || s === '–';
    };

    const slotDedupeMap = new Map();
    classRows.forEach(row => {
      const mat = String(row[findKey(row, 'Matière')] || '').trim();
      if (isPlaceholderMat(mat)) return; // Ignorer les lignes de remplissage vides ("—")

      const rawJour = row[findKey(row, 'Jour')] || '';
      const day = extractDayNameFromString(rawJour) || String(rawJour).trim();
      const rawPer = row[findKey(row, 'Période')] || '1';
      const per = String(rawPer).replace(/[^0-9]/g, '') || String(rawPer).trim();
      const rawEns = String(row[findKey(row, 'Enseignant')] || '').trim();
      const ens = isTeacherAllowedInSection(rawEns, section) ? rawEns : '';
      const lec = String(row[findKey(row, 'Leçon')] || '').trim();
      const dev = String(row[findKey(row, 'Devoirs')] || '').trim();
      const obj = String(row[findKey(row, 'Objectifs')] || '').trim();
      const tra = String(row[findKey(row, 'Travaux de classe')] || '').trim();
      const hasContent = Boolean(
        (lec && lec !== '—' && lec !== '-') ||
        (dev && dev !== '—' && dev !== '-') ||
        (obj && obj !== '—' && obj !== '-') ||
        (tra && tra !== '—' && tra !== '-')
      );

      const candidate = {
        jour: day,
        periode: per,
        matiere: mat,
        enseignant: ens,
        hasContent,
        lessonPreview: (lec && lec !== '—' && lec !== '-') ? lec.substring(0, 50) : '',
        homeworkPreview: (dev && dev !== '—' && dev !== '-') ? dev.substring(0, 50) : ''
      };

      const slotKey = `${day.toLowerCase()}_${per}`;
      if (!slotDedupeMap.has(slotKey)) {
        slotDedupeMap.set(slotKey, candidate);
      } else {
        const existing = slotDedupeMap.get(slotKey);
        if (!existing.hasContent && candidate.hasContent) {
          slotDedupeMap.set(slotKey, candidate);
        } else if (existing.matiere === candidate.matiere && !existing.enseignant && candidate.enseignant) {
          existing.enseignant = candidate.enseignant;
        }
      }
    });

    // Si aucun créneau trouvé dans les plans pour cette classe, vérifier la sauvegarde canonique dans class_schedules
    if (slotDedupeMap.size === 0 && classe && isClassAllowedInSection(classe, section)) {
      try {
        const savedSched = await db.collection('class_schedules').findOne({
          section,
          classe: { $regex: new RegExp(`^${escapeRegex(classe.trim())}$`, 'i') }
        });
        if (savedSched && Array.isArray(savedSched.slots)) {
          savedSched.slots.forEach(s => {
            if (!isPlaceholderMat(s.matiere)) {
              const day = extractDayNameFromString(s.jour) || String(s.jour || '').trim();
              const per = String(s.periode || '1').replace(/[^0-9]/g, '') || '1';
              const slotKey = `${day.toLowerCase()}_${per}`;
              const rawEns = String(s.enseignant || '').trim();
              const ens = isTeacherAllowedInSection(rawEns, section) ? rawEns : '';
              if (!slotDedupeMap.has(slotKey)) {
                slotDedupeMap.set(slotKey, {
                  jour: day,
                  periode: per,
                  matiere: String(s.matiere).trim(),
                  enseignant: ens,
                  hasContent: false,
                  lessonPreview: '',
                  homeworkPreview: ''
                });
              }
            }
          });
        }
      } catch (e) {}
    }

    const slots = Array.from(slotDedupeMap.values());

    slots.sort((a, b) => {
      const dDiff = getDayOrd(a.jour) - getDayOrd(b.jour);
      if (dDiff !== 0) return dDiff;
      return getPerNum(a.periode) - getPerNum(b.periode);
    });

    const distinctSubjects = Array.from(
      new Set(
        sourceRows
          .map(r => String(r[findKey(r, 'Matière')] || '').trim())
          .filter(m => !isPlaceholderMat(m))
      )
    ).sort();

    // Récupérer les liaisons enregistrées Matière ➔ Enseignant en donnant priorité aux enseignants du plan de la classe
    const subjectTeachersMap = {};
    classRows.forEach(r => {
      const m = String(r[findKey(r, 'Matière')] || '').trim();
      const e = String(r[findKey(r, 'Enseignant')] || '').trim();
      if (!isPlaceholderMat(m) && e && e !== '—' && e !== '-' && isTeacherAllowedInSection(e, section) && !subjectTeachersMap[m]) {
        subjectTeachersMap[m] = e;
      }
    });

    try {
      const savedMappings = await db.collection('class_subject_teachers').find({
        section: section,
        $or: [{ classe: classe }, { classe: 'all' }, { classe: '' }, { classe: { $exists: false } }]
      }).toArray();
      savedMappings.forEach(m => {
        if (!isPlaceholderMat(m.matiere) && m.enseignant && String(m.enseignant).trim() && String(m.enseignant).trim() !== '—' && isTeacherAllowedInSection(m.enseignant, section)) {
          if (m.classe && isClassMatchServer(m.classe, classe)) {
            subjectTeachersMap[m.matiere.trim()] = m.enseignant.trim();
          } else if (!subjectTeachersMap[m.matiere.trim()]) {
            subjectTeachersMap[m.matiere.trim()] = m.enseignant.trim();
          }
        }
      });
    } catch (e) {}

    // Attribuer l'enseignant lié aux créneaux qui n'en ont pas encore ou selon la liaison de la classe
    slots.forEach(s => {
      if (s.matiere && !isPlaceholderMat(s.matiere)) {
        let linkedTeacher = subjectTeachersMap[s.matiere.trim()];
        if (!linkedTeacher) {
          for (const [mKey, eVal] of Object.entries(subjectTeachersMap)) {
            if (isEquivalentSubjectServer(s.matiere, mKey)) {
              linkedTeacher = eVal;
              break;
            }
          }
        }
        if (linkedTeacher && linkedTeacher.trim() && isTeacherAllowedInSection(linkedTeacher, section) && (!s.enseignant || !s.enseignant.trim() || s.enseignant === '—')) {
          s.enseignant = linkedTeacher.trim();
        }
      }
    });

    const teachersSet = new Set();
    try {
      const users = await db.collection('users').find({
        role: { $ne: 'admin' },
        $or: [{ section: section }, { section: 'all' }]
      }).toArray();
      users.forEach(u => {
        const name = (u.nom || u.username || '').trim();
        if (name && isTeacherAllowedInSection(name, section)) teachersSet.add(name);
      });
    } catch (e) {}

    // Toujours inclure tous les enseignants de cette section présents dans le plan hebdomadaire / Excel importé
    sourceRows.forEach(r => {
      const e = String(r[findKey(r, 'Enseignant')] || '').trim();
      if (e && e !== '—' && e !== '-' && isTeacherAllowedInSection(e, section)) teachersSet.add(e);
    });
    const teachers = Array.from(teachersSet).sort();

    const distinctClasses = Array.from(
      new Set(
        sourceRows
          .map(r => cleanClassNameServer(String(r[findKey(r, 'Classe')] || '').trim()))
          .filter(c => c && c !== '—' && c !== '-' && isClassAllowedInSection(c, section))
      )
    ).sort();
    const filledSlotsCount = slots.filter(s => s.hasContent).length;

    res.status(200).json({
      success: true,
      section,
      week,
      classe,
      slots,
      teachers,
      subjectTeachersMap,
      distinctSubjects,
      distinctClasses,
      filledSlotsCount,
      totalSlots: slots.length
    });
  } catch (error) {
    console.error('Erreur /api/admin/schedule-class:', error);
    res.status(500).json({ error: error.message });
  }
});

// Endpoints dédiés pour la liaison Matière ➔ Enseignant par classe
app.get('/api/admin/class-subject-teachers', async (req, res) => {
  try {
    const { section = 'garcons', classe = '' } = req.query;
    const db = await connectToDatabase();
    const query = { section };
    if (classe) {
      query.$or = [{ classe }, { classe: 'all' }];
    }
    const docs = await db.collection('class_subject_teachers').find(query).toArray();
    const mapping = {};
    docs.forEach(d => {
      if (d.matiere && d.enseignant && d.matiere.trim() !== '—' && d.matiere.trim() !== '-' && isTeacherAllowedInSection(d.enseignant, section)) {
        mapping[d.matiere.trim()] = d.enseignant.trim();
      }
    });
    res.status(200).json({ success: true, mapping, docs });
  } catch (error) {
    console.error('Erreur GET /api/admin/class-subject-teachers:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/class-subject-teachers', async (req, res) => {
  try {
    const { section: rawSec = 'garcons', classe = '', assignments = {}, singleUpdate = null } = req.body;
    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSec).toLowerCase().trim())
      ? String(rawSec).toLowerCase().trim()
      : 'garcons';
    if (!classe) return res.status(400).json({ error: 'Classe requise.' });

    // Fusionner singleUpdate si fourni
    if (singleUpdate && singleUpdate.matiere) {
      assignments[singleUpdate.matiere] = singleUpdate.enseignant || '';
    }

    const cleanClasse = cleanClassNameServer(classe) || classe.trim();
    if (!isClassAllowedInSection(cleanClasse, section)) {
      return res.status(400).json({ error: `La classe "${cleanClasse}" n'appartient pas à la section ${section}.` });
    }
    const db = await connectToDatabase();
    const now = new Date();
    for (const [matiere, enseignant] of Object.entries(assignments)) {
      if (!matiere || !matiere.trim() || matiere.trim() === '—' || matiere.trim() === '-') continue;
      const cleanMat = matiere.trim();
      const rawEns = (enseignant || '').trim();
      const cleanEns = isTeacherAllowedInSection(rawEns, section) ? rawEns : '';
      await db.collection('class_subject_teachers').updateOne(
        { section, classe: cleanClasse, matiere: cleanMat },
        { $set: { section, classe: cleanClasse, matiere: cleanMat, enseignant: cleanEns, updatedAt: now } },
        { upsert: true }
      );
    }

    // Répercuter immédiatement les enseignants liés UNIQUEMENT sur les semaines de CETTE section
    try {
      const planDocs = await db.collection('plans').find({
        $or: [
          { section: section },
          { _id: { $regex: new RegExp(`^${section}_`, 'i') } }
        ]
      }).toArray();

      for (const pDoc of planDocs) {
        if (Array.isArray(pDoc.data) && pDoc.data.length > 0) {
          let modified = false;
          pDoc.data.forEach(row => {
            const rowCls = row[findKey(row, 'Classe')];
            const rowMat = row[findKey(row, 'Matière')];
            if (rowCls && isClassMatchServer(rowCls, classe) && rowMat && String(rowMat).trim() !== '—') {
              let matchedEns = assignments[rowMat.trim()];
              if (matchedEns === undefined) {
                for (const [mKey, eVal] of Object.entries(assignments)) {
                  if (isEquivalentSubjectServer(rowMat, mKey)) {
                    matchedEns = eVal;
                    break;
                  }
                }
              }
              if (matchedEns !== undefined) {
                const cleanEns = (matchedEns || '').trim();
                const ensKey = findKey(row, 'Enseignant') || 'Enseignant';
                if (row[ensKey] !== cleanEns) {
                  row[ensKey] = cleanEns;
                  modified = true;
                }
              }
            }
          });
          if (modified) {
            await db.collection('plans').updateOne(
              { _id: pDoc._id },
              { $set: { data: pDoc.data, updatedAt: now } }
            );
          }
        }
      }
      if (typeof db.saveToDisk === 'function') db.saveToDisk();
    } catch (syncErr) {
      console.warn('Note synchronisation class_subject_teachers vers plans:', syncErr.message);
    }

    res.status(200).json({ success: true, message: 'Liaisons Matières ➔ Enseignants enregistrées et appliquées à l\'emploi du temps et au tableau.' });
  } catch (error) {
    console.error('Erreur POST /api/admin/class-subject-teachers:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/delete-subject-from-schedule', async (req, res) => {
  try {
    const { section = 'garcons', classe, matiere, deleteFromPlans = true } = req.body;
    if (!classe || !matiere) {
      return res.status(400).json({ error: 'Classe et Matière sont requises.' });
    }

    const db = await connectToDatabase();
    const cleanMat = String(matiere).trim();
    const normSubj = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const targetNormMat = normSubj(cleanMat);

    // 1. Supprimer de class_subject_teachers
    await db.collection('class_subject_teachers').deleteMany({
      section,
      classe,
      $or: [
        { matiere: cleanMat },
        { matiere: { $regex: new RegExp(`^${escapeRegex(cleanMat)}$`, 'i') } }
      ]
    });

    // 2. Supprimer également du modèle d'emploi du temps canonique (class_schedules)
    try {
      const schedDoc = await db.collection('class_schedules').findOne({
        section,
        classe: { $regex: new RegExp(`^${escapeRegex(classe.trim())}$`, 'i') }
      });
      if (schedDoc && Array.isArray(schedDoc.slots)) {
        const updatedSlots = schedDoc.slots.filter(s => {
          const sMat = String(s.matiere || '').trim();
          return !(normSubj(sMat) === targetNormMat || isEquivalentSubjectServer(sMat, cleanMat));
        });
        await db.collection('class_schedules').updateOne(
          { _id: schedDoc._id },
          { $set: { slots: updatedSlots, updatedAt: new Date() } }
        );
      }
    } catch (e) {}

    let modifiedPlansCount = 0;
    if (deleteFromPlans !== false) {
      // 3. Parcourir tous les plans de cette section et retirer les lignes de cette matière pour cette classe
      const allPlans = await db.collection('plans').find({
        $or: [
          { section: section },
          { _id: { $regex: new RegExp(`^${section}_`, 'i') } }
        ]
      }).toArray();

      for (const pDoc of allPlans) {
        if (!Array.isArray(pDoc.data)) continue;
        let modified = false;
        const filteredData = pDoc.data.filter(row => {
          const rowCls = row[findKey(row, 'Classe')];
          const isClass = rowCls && isClassMatchServer(rowCls, classe);
          if (!isClass) return true;

          const rowMat = String(row[findKey(row, 'Matière')] || '').trim();
          const isMat = rowMat && (normSubj(rowMat) === targetNormMat || isEquivalentSubjectServer(rowMat, cleanMat));
          if (isMat) {
            modified = true;
            return false;
          }
          return true;
        });

        if (modified) {
          const docWeek = parseInt(pDoc.week, 10) || parseInt(String(pDoc._id || '').split('_')[1], 10) || 1;
          const cleanWeekData = ensureAllPeriods1To8ForPlan(filteredData, section, docWeek);
          await db.collection('plans').updateOne(
            { _id: pDoc._id },
            { $set: { data: cleanWeekData, updatedAt: new Date() } }
          );
          modifiedPlansCount++;
        }
      }
      if (typeof db.saveToDisk === 'function') db.saveToDisk();
    }

    res.status(200).json({
      success: true,
      message: `Matière "${cleanMat}" supprimée avec succès de l'emploi du temps de la classe ${classe}.`,
      modifiedPlansCount
    });
  } catch (error) {
    console.error('Erreur POST /api/admin/delete-subject-from-schedule:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/reorganize-schedule', async (req, res) => {
  try {
    const {
      section: rawSection = 'garcons',
      classe: targetClasse,
      startWeek = 1,
      endWeek = 1,
      weeks: explicitWeeks = null,
      targetMode = 'single',
      slots = [],
      classSchedules = {},
      deletedSubjects = [],
      applyFilledSchedule = false
    } = req.body;

    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase().trim())
      ? String(rawSection).toLowerCase().trim()
      : 'garcons';

    let sWeek = parseInt(startWeek, 10) || 1;
    let eWeek = parseInt(endWeek, 10) || sWeek;
    let targetWeeksList = [];

    if (Array.isArray(explicitWeeks) && explicitWeeks.length > 0) {
      targetWeeksList = Array.from(
        new Set(
          explicitWeeks
            .map(w => parseInt(w, 10))
            .filter(w => !isNaN(w) && w >= 1 && w <= 38)
        )
      ).sort((a, b) => a - b);
      if (targetWeeksList.length > 0) {
        sWeek = targetWeeksList[0];
        eWeek = targetWeeksList[targetWeeksList.length - 1];
      }
    }

    if (targetWeeksList.length === 0) {
      if (targetMode === 'all_year' || targetMode === 'all') {
        sWeek = 1;
        eWeek = 38;
      } else if (targetMode === 'remaining') {
        sWeek = Math.max(1, Math.min(38, sWeek));
        eWeek = 38;
      } else if (targetMode === 'previous') {
        eWeek = Math.max(1, Math.min(38, parseInt(endWeek || startWeek, 10) || 1));
        sWeek = 1;
      } else if (targetMode === 'range') {
        const w1 = Math.max(1, Math.min(38, sWeek));
        const w2 = Math.max(1, Math.min(38, eWeek));
        sWeek = Math.min(w1, w2);
        eWeek = Math.max(w1, w2);
      } else {
        sWeek = Math.max(1, Math.min(38, sWeek));
        eWeek = sWeek;
      }
      for (let w = sWeek; w <= eWeek; w++) {
        targetWeeksList.push(w);
      }
    }

    const isPlaceholderMat = (m) => {
      const s = String(m || '').trim();
      return !s || s === '—' || s === '-' || s === '–';
    };

    const schedulesToApply = {};
    if (targetClasse && Array.isArray(slots)) {
      const cleanTarget = cleanClassNameServer(targetClasse) || String(targetClasse).trim();
      if (cleanTarget && isClassAllowedInSection(cleanTarget, section)) {
        schedulesToApply[cleanTarget] = slots;
      }
    }
    if (classSchedules && typeof classSchedules === 'object') {
      for (const [cls, clsSlots] of Object.entries(classSchedules)) {
        if (cls && Array.isArray(clsSlots)) {
          const cleanCls = cleanClassNameServer(cls) || String(cls).trim();
          if (cleanCls && isClassAllowedInSection(cleanCls, section)) {
            schedulesToApply[cleanCls] = clsSlots;
          }
        }
      }
    }

    if (Object.keys(schedulesToApply).length === 0) {
      return res.status(400).json({ error: `Aucune classe valide pour la section ${section} n'a été fournie.` });
    }

    const db = await connectToDatabase();
    const dayValuesOrder = { "Dimanche": 1, "Lundi": 2, "Mardi": 3, "Mercredi": 4, "Jeudi": 5 };
    const getDayOrd = (j) => dayValuesOrder[extractDayNameFromString(j) || j] || 99;
    const getPerNum = (p) => { const n = parseInt(p, 10); return isNaN(n) ? 99 : n; };

    // Nettoyer et dédupliquer strictement les créneaux soumis par (Jour, Période) en ignorant les placeholders "—"
    // et en filtrant strictement les enseignants pour que chaque section reste 100% indépendante !
    for (const [cls, rawSlots] of Object.entries(schedulesToApply)) {
      const dedupedSlotMap = new Map();
      (rawSlots || []).forEach(slot => {
        if (!slot || isPlaceholderMat(slot.matiere)) return;
        const cleanDay = extractDayNameFromString(slot.jour) || String(slot.jour || '').trim();
        const cleanPer = String(slot.periode || '1').replace(/[^0-9]/g, '') || '1';
        if (!cleanDay) return;
        const origDay = extractDayNameFromString(slot.originalJour || slot.jour) || cleanDay;
        const origPer = String(slot.originalPeriode || slot.periode || '1').replace(/[^0-9]/g, '') || cleanPer;
        const rawEns = String(slot.enseignant || '').trim();
        const cleanEns = (rawEns && rawEns !== '—' && rawEns !== '-' && isTeacherAllowedInSection(rawEns, section)) ? rawEns : '';
        const slotKey = `${cleanDay.toLowerCase()}_${cleanPer}`;
        dedupedSlotMap.set(slotKey, {
          jour: cleanDay,
          periode: cleanPer,
          originalJour: origDay,
          originalPeriode: origPer,
          matiere: String(slot.matiere).trim(),
          enseignant: cleanEns
        });
      });

      const cleanSlotsList = Array.from(dedupedSlotMap.values());
      cleanSlotsList.sort((a, b) => {
        const dDiff = getDayOrd(a.jour) - getDayOrd(b.jour);
        if (dDiff !== 0) return dDiff;
        return getPerNum(a.periode) - getPerNum(b.periode);
      });
      schedulesToApply[cls] = cleanSlotsList;
    }

    // Une seule écriture par emploi et par liaison matière/enseignant distincte.
    const nowAuto = new Date();
    const scheduleOperations = [];
    const teacherOperations = new Map();
    for (const [cls, clsSlots] of Object.entries(schedulesToApply)) {
      scheduleOperations.push({ updateOne: {
        filter: { section, classe: cls },
        update: { $set: {
          section, classe: cls,
          slots: clsSlots.map(s => ({ jour: s.jour, periode: s.periode, matiere: s.matiere, enseignant: s.enseignant })),
          updatedAt: nowAuto
        }},
        upsert: true
      }});
      for (const slot of clsSlots) {
        const matiere = String(slot.matiere || '').trim();
        const enseignant = String(slot.enseignant || '').trim();
        if (!matiere || !enseignant || !isTeacherAllowedInSection(enseignant, section)) continue;
        teacherOperations.set(JSON.stringify([cls, matiere]), { updateOne: {
          filter: { section, classe: cls, matiere },
          update: { $set: { section, classe: cls, matiere, enseignant, updatedAt: nowAuto }},
          upsert: true
        }});
      }
    }
    await writeBulkInChunks(db.collection('class_schedules'), scheduleOperations);
    await writeBulkInChunks(db.collection('class_subject_teachers'), Array.from(teacherOperations.values()));

    let affectedWeeksCount = 0;
    let totalUpdatedRows = 0;
    const synchronizationWarnings = [];
    const now = new Date();
    const normSubj = (s) => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    for (const w of targetWeeksList) {
      const docId = `${section}_${w}`;

      await withPlanLock(docId, async () => {
        let planDoc = await db.collection('plans').findOne({
          $or: [
            { _id: docId },
            { _id: `${section}_${String(w)}` },
            { week: w, section: section },
            { week: String(w), section: section }
          ]
        }, PLAN_WITHOUT_UI_COPY);

        const hasExistingPlanData = Boolean(planDoc && Array.isArray(planDoc.data) && planDoc.data.length > 0);
        // Si la semaine est vide et qu'on n'est pas en mode d'application explicite sur cette semaine/plage, ne pas créer de semaine vide
        const isExplicitTarget = Boolean(applyFilledSchedule || targetMode === 'single' || targetMode === 'range' || targetMode === 'custom_weeks');
        if (!hasExistingPlanData && !isExplicitTarget) {
          return;
        }

        let weekRows = hasExistingPlanData ? [...planDoc.data] : [];
        let weekModified = false;

        for (const [clsName, newSlots] of Object.entries(schedulesToApply)) {
          if (!isClassAllowedInSection(clsName, section)) continue;

          const isTargetClass = (row) => {
            const rowCls = row[findKey(row, 'Classe')];
            return rowCls && isClassMatchServer(rowCls, clsName);
          };

          const oldClassRows = weekRows.filter(isTargetClass);
          // Si la classe n'est pas présente dans cette semaine et qu'on n'a pas demandé d'appliquer l'emploi rempli, ne pas ajouter de classe
          if (oldClassRows.length === 0 && !applyFilledSchedule) {
            continue;
          }
          if (newSlots.length === 0 && oldClassRows.length === 0) {
            continue;
          }

          const otherRows = weekRows.filter(r => !isTargetClass(r));
          const canonicalClassNameInWeek = (oldClassRows[0] && cleanClassNameServer(oldClassRows[0][findKey(oldClassRows[0], 'Classe')])) || clsName;

          const oldValidRows = oldClassRows.filter(r => {
            const m = r[findKey(r, 'Matière')];
            return !isPlaceholderMat(m);
          });

          const usedOldRows = new Set();
          const remappedClassRows = [];

          // 1. Associer chaque créneau avec sa position d'origine (originalJour + originalPeriode) ou actuelle (jour + periode)
          // Cela garantit que toutes les données déjà saisies (Leçon, Devoirs, Travaux de classe, Support, Objectifs) sont 100% conservées !
          const exactMatchesMap = new Map();
          newSlots.forEach((slot, idx) => {
            const origDay = extractDayNameFromString(slot.originalJour || slot.jour) || slot.originalJour || slot.jour;
            const origPer = String(slot.originalPeriode || slot.periode).replace(/[^0-9]/g, '') || String(slot.periode);
            const targetDay = extractDayNameFromString(slot.jour) || slot.jour;
            const targetPer = String(slot.periode).replace(/[^0-9]/g, '') || String(slot.periode);

            // Priorité 1A : Correspondance sur (originalJour, originalPeriode) + Matière
            let exactOld = oldValidRows.find(oldRow => {
              if (usedOldRows.has(oldRow)) return false;
              const oDay = extractDayNameFromString(oldRow[findKey(oldRow, 'Jour')]) || oldRow[findKey(oldRow, 'Jour')];
              const oPer = String(oldRow[findKey(oldRow, 'Période')] || '').replace(/[^0-9]/g, '');
              const oMat = oldRow[findKey(oldRow, 'Matière')] || '';
              return (
                String(oDay).toLowerCase() === String(origDay).toLowerCase() &&
                oPer === origPer &&
                (normSubj(oMat) === normSubj(slot.matiere) || isEquivalentSubjectServer(oMat, slot.matiere))
              );
            });

            // Priorité 1B : Correspondance sur (targetDay, targetPer) + Matière
            if (!exactOld) {
              exactOld = oldValidRows.find(oldRow => {
                if (usedOldRows.has(oldRow)) return false;
                const oDay = extractDayNameFromString(oldRow[findKey(oldRow, 'Jour')]) || oldRow[findKey(oldRow, 'Jour')];
                const oPer = String(oldRow[findKey(oldRow, 'Période')] || '').replace(/[^0-9]/g, '');
                const oMat = oldRow[findKey(oldRow, 'Matière')] || '';
                return (
                  String(oDay).toLowerCase() === String(targetDay).toLowerCase() &&
                  oPer === targetPer &&
                  (normSubj(oMat) === normSubj(slot.matiere) || isEquivalentSubjectServer(oMat, slot.matiere))
                );
              });
            }

            if (exactOld) {
              usedOldRows.add(exactOld);
              exactMatchesMap.set(idx, exactOld);
            }
          });

          // 2. Ensuite, pour les créneaux déplacés ou modifiés, associer par matière en priorisant les lignes ayant du contenu saisi
          newSlots.forEach((slot, idx) => {
            let matchedOldRow = exactMatchesMap.get(idx) || null;

            if (!matchedOldRow) {
              // Chercher d'abord une ancienne ligne de la même matière ayant du contenu (leçon/devoirs) non encore utilisée
              matchedOldRow = oldValidRows.find(oldRow => {
                if (usedOldRows.has(oldRow)) return false;
                const oMat = oldRow[findKey(oldRow, 'Matière')] || '';
                const sameSubj = (normSubj(oMat) === normSubj(slot.matiere) || isEquivalentSubjectServer(oMat, slot.matiere));
                if (!sameSubj) return false;
                const lec = String(oldRow[findKey(oldRow, 'Leçon')] || '').trim();
                const dev = String(oldRow[findKey(oldRow, 'Devoirs')] || '').trim();
                const tra = String(oldRow[findKey(oldRow, 'Travaux de classe')] || '').trim();
                const sup = String(oldRow[findKey(oldRow, 'Support')] || '').trim();
                const obj = String(oldRow[findKey(oldRow, 'Objectifs')] || '').trim();
                return Boolean((lec && lec !== '—') || (dev && dev !== '—') || (tra && tra !== '—') || (sup && sup !== '—') || (obj && obj !== '—'));
              });

              // Sinon, n'importe quelle ancienne ligne de la même matière non encore utilisée
              if (!matchedOldRow) {
                matchedOldRow = oldValidRows.find(oldRow => {
                  if (usedOldRows.has(oldRow)) return false;
                  const oMat = oldRow[findKey(oldRow, 'Matière')] || '';
                  return (normSubj(oMat) === normSubj(slot.matiere) || isEquivalentSubjectServer(oMat, slot.matiere));
                });
              }

              if (matchedOldRow) {
                usedOldRows.add(matchedOldRow);
              }
            }

            if (matchedOldRow) {
              const jourKey = findKey(matchedOldRow, 'Jour') || 'Jour';
              const perKey = findKey(matchedOldRow, 'Période') || 'Période';
              const ensKey = findKey(matchedOldRow, 'Enseignant') || 'Enseignant';
              const matKey = findKey(matchedOldRow, 'Matière') || 'Matière';
              const clsKey = findKey(matchedOldRow, 'Classe') || 'Classe';

              const existingEns = String(matchedOldRow[ensKey] || '').trim();
              const resolvedEns = (slot.enseignant && slot.enseignant.trim() && isTeacherAllowedInSection(slot.enseignant, section))
                ? slot.enseignant.trim()
                : (isTeacherAllowedInSection(existingEns, section) ? existingEns : '');

              const updatedRow = {
                ...matchedOldRow,
                [clsKey]: canonicalClassNameInWeek,
                [jourKey]: slot.jour,
                [perKey]: String(slot.periode),
                [matKey]: slot.matiere,
                [ensKey]: resolvedEns,
                _section: section,
                updatedAt: now
              };

              remappedClassRows.push(updatedRow);
            } else {
              const sampleRow = oldClassRows[0] || weekRows[0] || {};
              const jourKey = findKey(sampleRow, 'Jour') || 'Jour';
              const perKey = findKey(sampleRow, 'Période') || 'Période';
              const ensKey = findKey(sampleRow, 'Enseignant') || 'Enseignant';
              const matKey = findKey(sampleRow, 'Matière') || 'Matière';
              const clsKey = findKey(sampleRow, 'Classe') || 'Classe';
              const lecKey = findKey(sampleRow, 'Leçon') || 'Leçon';
              const objKey = findKey(sampleRow, 'Objectifs') || 'Objectifs';
              const traKey = findKey(sampleRow, 'Travaux de classe') || 'Travaux de classe';
              const devKey = findKey(sampleRow, 'Devoirs') || 'Devoirs';
              const supKey = findKey(sampleRow, 'Support') || 'Support';

              const newRow = {
                [ensKey]: (slot.enseignant && isTeacherAllowedInSection(slot.enseignant, section)) ? slot.enseignant : '',
                [jourKey]: slot.jour,
                [perKey]: String(slot.periode),
                [clsKey]: canonicalClassNameInWeek,
                [matKey]: slot.matiere,
                [lecKey]: '',
                [objKey]: '',
                [traKey]: '',
                [devKey]: '',
                [supKey]: '',
                _section: section,
                updatedAt: now
              };
              remappedClassRows.push(newRow);
            }
          });

          // Préserver également toute ancienne ligne ayant une leçon, un devoir, un travail de classe ou un support déjà saisi
          // (sauf si explicitement supprimée via deletedSubjects) pour ne jamais perdre de données déjà saisies !
          const deletedNormSet = new Set((deletedSubjects || []).map(d => normSubj(d)));
          oldValidRows.forEach(oldRow => {
            if (usedOldRows.has(oldRow)) return;
            const oMat = oldRow[findKey(oldRow, 'Matière')] || '';
            if (deletedNormSet.has(normSubj(oMat))) return;
            const lec = String(oldRow[findKey(oldRow, 'Leçon')] || '').trim();
            const dev = String(oldRow[findKey(oldRow, 'Devoirs')] || '').trim();
            const tra = String(oldRow[findKey(oldRow, 'Travaux de classe')] || '').trim();
            const sup = String(oldRow[findKey(oldRow, 'Support')] || '').trim();
            const obj = String(oldRow[findKey(oldRow, 'Objectifs')] || '').trim();
            if ((lec && lec !== '—') || (dev && dev !== '—') || (tra && tra !== '—') || (sup && sup !== '—') || (obj && obj !== '—')) {
              usedOldRows.add(oldRow);
              remappedClassRows.push(oldRow);
            }
          });

          remappedClassRows.sort((a, b) => {
            const jA = a[findKey(a, 'Jour')];
            const jB = b[findKey(b, 'Jour')];
            const pA = a[findKey(a, 'Période')];
            const pB = b[findKey(b, 'Période')];
            const dDiff = getDayOrd(jA) - getDayOrd(jB);
            if (dDiff !== 0) return dDiff;
            return getPerNum(pA) - getPerNum(pB);
          });

          weekRows = [...otherRows, ...remappedClassRows];
          weekModified = true;
          totalUpdatedRows += remappedClassRows.length;
        }

        if (weekModified) {
          const targetDocId = planDoc ? planDoc._id : docId;
          // Ne pas écraser un plan modifié par un autre enseignant pendant la lecture.
          const filter = { _id: targetDocId };
          if (planDoc && !(db instanceof InMemoryDb)) {
            filter.updatedAt = Object.prototype.hasOwnProperty.call(planDoc, 'updatedAt')
              ? planDoc.updatedAt : { $exists: false };
          }
          const writeResult = await db.collection('plans').updateOne(
            filter,
            {
              $set: {
                _id: targetDocId,
                week: w,
                section: section,
                data: weekRows,
                updatedAt: now
              }
            },
            { upsert: !planDoc }
          );
          if (planDoc && writeResult.matchedCount === 0) {
            const conflict = new Error('La semaine ' + w + ' a été modifiée simultanément. Rechargez-la avant de réappliquer.');
            conflict.code = 'SCHEDULE_CONFLICT';
            throw conflict;
          }
          affectedWeeksCount++;
          try {
            // Les autres classes de la semaine n'ont pas été modifiées : ne pas réécrire leurs devoirs.
            const changedRows = weekRows.filter(row => {
              const cls = row && row[findKey(row, 'Classe')];
              return cls && Object.keys(schedulesToApply).some(c => isClassMatchServer(cls, c));
            });
            await syncHomeworksFromPlanRowsToSuivi(db, changedRows, section, w, { strict: true });
          } catch (e) {
            synchronizationWarnings.push(w);
          }
        }
      });
    }

    if (typeof db.saveToDisk === 'function') db.saveToDisk();

    res.status(200).json({
      success: true,
      message: `Emploi du temps appliqué avec succès pour la section ${section} (${affectedWeeksCount} semaine(s) actualisée(s) tout en conservant 100% des données déjà saisies).`,
      affectedWeeksCount,
      totalUpdatedRows,
      synchronizationWarnings,
      startWeek: sWeek,
      endWeek: eWeek,
      weeks: targetWeeksList,
      section,
      targetMode
    });
  } catch (error) {
    console.error('Erreur /api/admin/reorganize-schedule:', error?.name, error?.code, error?.message);
    res.status(error?.code === 'SCHEDULE_CONFLICT' ? 409 : 500).json({ error: 'Erreur lors de l\'application de l\'emploi du temps: ' + error.message });
  }
});

// --------------------- Génération Word (plan hebdo) ---------------------

app.post('/api/generate-word', async (req, res) => {
  try {
    const { week, classe, data, notes, section: rawSection = 'garcons' } = req.body;
    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase()) ? String(rawSection).toLowerCase() : 'garcons';
    const weekNumber = Number(week);
    if (!Number.isInteger(weekNumber) || !classe || !Array.isArray(data)) {
      return res.status(400).json({ message: 'Données invalides.' });
    }

    let templateBuffer;
    try {
      templateBuffer = await getWordTemplateBuffer();
    } catch (e) {
      console.error("Erreur de récupération du modèle Word:", e);
      return res.status(500).json({ message: `Erreur récupération modèle Word.` });
    }

    const zip = new PizZip(templateBuffer);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      nullGetter: () => "",
    });

    const groupedByDay = {};
    const dayOrder = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi"];
    const datesNode = getSectionWeekDates(section, weekNumber);
    let weekStartDateNode = null;
    if (datesNode?.start) {
      weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
    }
    if (!weekStartDateNode || isNaN(weekStartDateNode.getTime())) {
      return res.status(500).json({ message: `Dates serveur manquantes pour S${weekNumber}.` });
    }

    const sampleRow = data[0] || {};
    const defaultJourKey = findKey(sampleRow, 'Jour') || 'Jour',
          defaultPeriodeKey = findKey(sampleRow, 'Période') || 'Période',
          defaultMatiereKey = findKey(sampleRow, 'Matière') || 'Matière',
          defaultLeconKey = findKey(sampleRow, 'Leçon') || 'Leçon',
          defaultTravauxKey = findKey(sampleRow, 'Travaux de classe') || 'Travaux de classe',
          defaultSupportKey = findKey(sampleRow, 'Support') || 'Support',
          defaultDevoirsKey = findKey(sampleRow, 'Devoirs') || 'Devoirs';

    data.forEach(item => {
      const rawDay = item[findKey(item, 'Jour')] || item[defaultJourKey] || '';
      const day = extractDayNameFromString(rawDay) || rawDay;
      if (day && dayOrder.includes(day)) {
        if (!groupedByDay[day]) groupedByDay[day] = [];
        groupedByDay[day].push(item);
      }
    });

    const joursData = dayOrder.map(dayName => {
      if (!groupedByDay[dayName]) return null;

      const dateOfDay = getDateForDayNameNode(weekStartDateNode, dayName);
      const formattedDate = dateOfDay ? formatDateFrenchNode(dateOfDay) : dayName;

      const entriesMap = new Map();
      (groupedByDay[dayName] || []).forEach(item => {
        const pVal = parseInt(item[findKey(item, 'Période')] || item[defaultPeriodeKey] || 0, 10);
        if (pVal >= 1 && pVal <= 8 && !entriesMap.has(pVal)) {
          entriesMap.set(pVal, item);
        }
      });

      const all8Entries = [];
      for (let p = 1; p <= 8; p++) {
        if (entriesMap.has(p)) {
          all8Entries.push(entriesMap.get(p));
        } else {
          all8Entries.push({
            [defaultPeriodeKey]: String(p),
            [defaultMatiereKey]: '—',
            [defaultLeconKey]: '',
            [defaultTravauxKey]: '—',
            [defaultSupportKey]: '',
            [defaultDevoirsKey]: ''
          });
        }
      }

      const matieres = all8Entries.map(item => ({
        matiere: item[findKey(item, 'Matière')] || item[defaultMatiereKey] || "—",
        Lecon: formatTextForWord(item[findKey(item, 'Leçon')] || item[defaultLeconKey], { color: 'FF0000' }),
        travailDeClasse: formatTextForWord(item[findKey(item, 'Travaux de classe')] || item[defaultTravauxKey]),
        Support: formatTextForWord(item[findKey(item, 'Support')] || item[defaultSupportKey], { color: 'FF0000', italic: true }),
        devoirs: formatTextForWord(item[findKey(item, 'Devoirs')] || item[defaultDevoirsKey], { color: '0000FF', italic: true })
      }));

      return { jourDateComplete: formattedDate, matieres: matieres };
    }).filter(Boolean);

    const displayWeekNumber = getEffectiveDisplayWeekServer(section, weekNumber, req.body.displayWeek, classe);
    let plageSemaineText = `Semaine ${displayWeekNumber}`;
    if (datesNode?.start && datesNode?.end) {
      const startD = new Date(datesNode.start + 'T00:00:00Z');
      const endD = new Date(datesNode.end + 'T00:00:00Z');
      if (!isNaN(startD.getTime()) && !isNaN(endD.getTime())) {
        plageSemaineText = `du ${formatDateFrenchNode(startD)} à ${formatDateFrenchNode(endD)}`;
      }
    }

    const templateData = {
      semaine: displayWeekNumber,
      Semaine: displayWeekNumber,
      classe: classe,
      jours: joursData,
      notes: formatTextForWord(notes),
      plageSemaine: plageSemaineText
    };

    doc.render(templateData);

    const buf = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
    const filename = `Plan_hebdomadaire_S${displayWeekNumber}_${classe.replace(/[^a-z0-9]/gi, '_')}.docx`;

    // 1. Enregistrement du plan de leçon dans MongoDB
    try {
      const db = await connectToDatabase();
      const lessonPlanId = `${section}_S${weekNumber}_${classe.replace(/[^a-z0-9]/gi, '_')}`;
      
      await db.collection('weeklyLessonPlans').updateOne(
          { _id: lessonPlanId },
          { 
              $set: { 
                  week: weekNumber, 
                  classe: classe, 
                  section: section,
                  filename: filename, 
                  fileData: buf, 
                  updatedAt: new Date() 
              },
              $setOnInsert: { createdAt: new Date() }
          },
          { upsert: true }
      );
      console.log(`✅ Plan de leçon ${lessonPlanId} (${section}) enregistré dans MongoDB.`);
    } catch (dbError) {
      console.error(`❌ Erreur lors de l'enregistrement du plan de leçon dans MongoDB:`, dbError);
      // On continue pour envoyer le fichier même en cas d'échec de l'enregistrement
    }
    // Fin 1. Enregistrement du plan de leçon dans MongoDB
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.send(buf);

  } catch (error) {
    console.error('❌ Erreur serveur /generate-word:', error);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Erreur interne /generate-word.' });
    }
	  }
	});

	// --------------------- Génération ZIP (Plans de Leçon Multiples) ---------------------

	app.post('/api/generate-weekly-plans-zip', async (req, res) => {
	  try {
	    const { week, classes, data, notes, section: rawSection = 'garcons' } = req.body;
	    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase()) ? String(rawSection).toLowerCase() : 'garcons';
	    const weekNumber = Number(week);
	    if (!Number.isInteger(weekNumber) || !Array.isArray(classes) || !Array.isArray(data)) {
	      return res.status(400).json({ message: 'Données invalides (semaine, classes ou data manquantes).' });
	    }

	    // Configuration du ZIP
	    const archive = archiver('zip', { zlib: { level: 9 } });
	    const zipDisplayWeek = getEffectiveDisplayWeekServer(section, weekNumber, req.body.displayWeek, classes[0]);
	    const filename = `Plans_Hebdomadaires_S${zipDisplayWeek}_${classes.length}_Classes.zip`;

	    res.setHeader('Content-Type', 'application/zip');
	    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
	    archive.pipe(res);

	    const dayOrder = ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi"];
	    const datesNode = getSectionWeekDates(section, weekNumber);
	    let weekStartDateNode = null;
	    if (datesNode?.start) {
	      weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
	    }
	    if (!weekStartDateNode || isNaN(weekStartDateNode.getTime())) {
	      archive.abort();
	      return res.status(500).json({ message: `Dates serveur manquantes pour S${weekNumber}.` });
	    }

	    let templateBuffer;
	    try {
	      templateBuffer = await getWordTemplateBuffer();
	    } catch (e) {
	      console.error("Erreur de récupération du modèle Word:", e);
	      archive.abort();
	      return res.status(500).json({ message: `Erreur récupération modèle Word.` });
	    }

	    let plageSemaineText = `Semaine ${weekNumber}`;
	    if (datesNode?.start && datesNode?.end) {
	      const startD = new Date(datesNode.start + 'T00:00:00Z');
	      const endD = new Date(datesNode.end + 'T00:00:00Z');
	      if (!isNaN(startD.getTime()) && !isNaN(endD.getTime())) {
	        plageSemaineText = `du ${formatDateFrenchNode(startD)} à ${formatDateFrenchNode(endD)}`;
	      }
	    }

	    const sampleRow = data[0] || {};
	    const jourKey = findKey(sampleRow, 'Jour'),
	          periodeKey = findKey(sampleRow, 'Période'),
	          matiereKey = findKey(sampleRow, 'Matière'),
	          leconKey = findKey(sampleRow, 'Leçon'),
	          travauxKey = findKey(sampleRow, 'Travaux de classe'),
	          supportKey = findKey(sampleRow, 'Support'),
	          devoirsKey = findKey(sampleRow, 'Devoirs');

	    for (const classe of classes) {
	      const classData = data.filter(item => {
	        const itemClass = item[findKey(item, 'Classe')] || item.Classe || item.classe;
	        return itemClass && (itemClass === classe || isClassMatchServer(itemClass, classe));
	      });
	      const classNotes = notes[classe] || '';

	      if (classData.length === 0) {
	        console.warn(`Aucune donnée trouvée pour la classe ${classe}. Sautée.`);
	        continue;
	      }

	      const groupedByDay = {};
	      classData.forEach(item => {
	        const day = item[jourKey];
	        if (day && dayOrder.includes(day)) {
	          if (!groupedByDay[day]) groupedByDay[day] = [];
	          groupedByDay[day].push(item);
	        }
	      });

	      const joursData = dayOrder.map(dayName => {
	        if (!groupedByDay[dayName]) return null;

	        const dateOfDay = getDateForDayNameNode(weekStartDateNode, dayName);
	        const formattedDate = dateOfDay ? formatDateFrenchNode(dateOfDay) : dayName;

	        const entriesMap = new Map();
	        (groupedByDay[dayName] || []).forEach(item => {
	          const pVal = parseInt(item[periodeKey] || 0, 10);
	          if (pVal >= 1 && pVal <= 8 && !entriesMap.has(pVal)) {
	            entriesMap.set(pVal, item);
	          }
	        });

	        const all8Entries = [];
	        for (let p = 1; p <= 8; p++) {
	          if (entriesMap.has(p)) {
	            all8Entries.push(entriesMap.get(p));
	          } else {
	            all8Entries.push({
	              [periodeKey]: String(p),
	              [matiereKey]: '—',
	              [leconKey]: '',
	              [travauxKey]: '—',
	              [supportKey]: '',
	              [devoirsKey]: ''
	            });
	          }
	        }

	        const matieres = all8Entries.map(item => ({
	          matiere: item[matiereKey] || "—",
	          Lecon: formatTextForWord(item[leconKey], { color: 'FF0000' }),
	          travailDeClasse: formatTextForWord(item[travauxKey]),
	          Support: formatTextForWord(item[supportKey], { color: 'FF0000', italic: true }),
	          devoirs: formatTextForWord(item[devoirsKey], { color: '0000FF', italic: true })
	        }));

	        return { jourDateComplete: formattedDate, matieres: matieres };
	      }).filter(Boolean);

	      const clsDisplayWeek = getEffectiveDisplayWeekServer(section, weekNumber, req.body.displayWeek, classe);
	      const templateData = {
	        semaine: clsDisplayWeek,
	        Semaine: clsDisplayWeek,
	        classe: classe,
	        jours: joursData,
	        notes: formatTextForWord(classNotes),
	        plageSemaine: plageSemaineText
	      };

	      // Créer une nouvelle instance de Docxtemplater pour chaque classe
	      const zip = new PizZip(templateBuffer);
	      const doc = new Docxtemplater(zip, {
	        paragraphLoop: true,
	        nullGetter: () => "",
	      });

	      doc.render(templateData);

	      const buf = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
	      const docxFilename = `Plan_hebdomadaire_S${clsDisplayWeek}_${classe.replace(/[^a-z0-9]/gi, '_')}.docx`;

	      // Enregistrement du plan de leçon dans MongoDB (comme dans /api/generate-word)
	      try {
	        const db = await connectToDatabase();
	        const lessonPlanId = `${section}_S${weekNumber}_${classe.replace(/[^a-z0-9]/gi, '_')}`;
	        
	        await db.collection('weeklyLessonPlans').updateOne(
	            { _id: lessonPlanId },
	            { 
	                $set: { 
	                    week: weekNumber, 
	                    classe: classe, 
	                    section: section,
	                    filename: docxFilename, 
	                    fileData: buf, 
	                    updatedAt: new Date() 
	                },
	                $setOnInsert: { createdAt: new Date() }
	            },
	            { upsert: true }
	        );
	        console.log(`✅ Plan de leçon ${lessonPlanId} (${section}) enregistré dans MongoDB.`);
	      } catch (dbError) {
	        console.error(`❌ Erreur lors de l'enregistrement du plan de leçon dans MongoDB:`, dbError);
	      }
	      
	      // Ajouter le DOCX au ZIP
	      archive.append(buf, { name: docxFilename });
	    }

	    archive.finalize();

	  } catch (error) {
	    console.error('❌ Erreur serveur /generate-weekly-plans-zip:', error);
	    if (!res.headersSent) {
	      res.status(500).json({ message: 'Erreur interne /generate-weekly-plans-zip.' });
	    }
	  }
	});

	// --------------------- Génération Plan Hebdomadaire Stylisé (Design & PDF) ---------------------

	app.post('/api/generate-design-plan', async (req, res) => {
	  try {
	    const { week, classe, data, notes, section: rawSection = 'garcons', theme = 'indigo', showPhotos = true, download = false, isParent = false } = req.body;
	    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase()) ? String(rawSection).toLowerCase() : 'garcons';
	    const weekNumber = Number(week);
	    if (!Number.isInteger(weekNumber) || !classe) {
	      return res.status(400).json({ message: 'Numéro de semaine et classe obligatoires pour la génération du plan hebdomadaire.' });
	    }

	    const db = await connectToDatabase();

	    let planData = Array.isArray(data) ? data : [];
	    if (planData.length === 0) {
	      let planDoc = await db.collection('plans').findOne({
	        $or: [
	          { _id: `${section}_${weekNumber}` },
	          { _id: `${section}_${String(weekNumber)}` },
	          { week: weekNumber, section: section },
	          { week: String(weekNumber), section: section },
	          { _id: String(weekNumber) },
	          { week: weekNumber }
	        ]
	      });
	      if (!planDoc) {
	        planDoc = await db.collection('published_plans').findOne({
	          $or: [
	            { _id: `${section}_${weekNumber}` },
	            { week: weekNumber, section: section }
	          ]
	        });
	      }
	      planData = planDoc ? (planDoc.data || planDoc.planData || []) : [];
	    }

	    // Filtrage souple par section si la ligne porte un marqueur explicite différent
	    if (Array.isArray(planData) && planData.length > 0) {
	      planData = planData.filter(row => {
	        if (!row || typeof row !== 'object') return false;
	        if (row._section && String(row._section).toLowerCase().trim() !== section) {
	          return false;
	        }
	        return true;
	      });
	    }

	    // Traiter la classe demandée : filtrer les séances de cette classe sans jamais supprimer les enseignants qui l'ont remplie
	    if (classe && typeof classe === 'string' && !['toutes', 'all', 'classe'].includes(classe.trim().toLowerCase())) {
	      const targetNorm = classe.trim().toLowerCase().replace(/[\s\-_]+/g, '');
	      const classMatches = planData.filter(r => {
	        if (!r || typeof r !== 'object') return false;
	        const rawC = String(
	          r['Classe'] || r['classe'] || r['class'] || r['الفصل'] || r['الصف'] ||
	          (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : '') || ''
	        ).trim();
	        if (!rawC) return false;
	        const cNorm = rawC.toLowerCase().replace(/[\s\-_]+/g, '');
	        if (cNorm === targetNorm) return true;
	        if (typeof isClassMatchServer === 'function' && isClassMatchServer(rawC, classe)) return true;
	        return cNorm.includes(targetNorm) || targetNorm.includes(cNorm);
	      });
	      if (classMatches.length > 0) {
	        planData = classMatches;
	      }
	    }

	    let classNotes = '';
	    let isClassNoteDisabled = (req.body.noteEnabled === false);
	    // Vérifier en base si la note de cette classe a été désactivée (non appliquée)
	    if (!isClassNoteDisabled) {
	      try {
	        const checkPlanDocs = await db.collection('plans').find({
	          $or: [
	            { _id: `${section}_${weekNumber}` },
	            { _id: `${section}_${String(weekNumber)}` },
	            { week: weekNumber, section: section },
	            { week: String(weekNumber), section: section }
	          ]
	        }).toArray();
	        const normTargetDis = String(classe).toLowerCase().replace(/[\s\-_]+/g, '');
	        for (const pDoc of checkPlanDocs) {
	          const enabledMap = pDoc.classNotesEnabled;
	          if (enabledMap && typeof enabledMap === 'object') {
	            if (enabledMap[classe] === false) {
	              isClassNoteDisabled = true;
	              break;
	            }
	            for (const [k, v] of Object.entries(enabledMap)) {
	              const normK = String(k).toLowerCase().replace(/[\s\-_]+/g, '');
	              if (normK === normTargetDis && v === false) {
	                isClassNoteDisabled = true;
	                break;
	              }
	            }
	            if (isClassNoteDisabled) break;
	          }
	        }
	      } catch (e) {}
	    }

	    if (!isClassNoteDisabled) {
	    // 1. Si `notes` a été fourni directement en chaîne
	    if (typeof notes === 'string' && notes.trim() !== '') {
	      classNotes = notes.trim();
	    } else if (notes && typeof notes === 'object') {
	      // 2. Si `notes` a été fourni en dictionnaire
	      if (notes[classe] && typeof notes[classe] === 'string' && notes[classe].trim() !== '') {
	        classNotes = notes[classe].trim();
	      } else {
	        const normTarget = String(classe).toLowerCase().replace(/[\s\-_]+/g, '');
	        for (const [k, v] of Object.entries(notes)) {
	          if (typeof v === 'string' && v.trim() !== '') {
	            const normK = String(k).toLowerCase().replace(/[\s\-_]+/g, '');
	            if (normK === normTarget || normK.includes(normTarget) || normTarget.includes(normK)) {
	              classNotes = v.trim();
	              break;
	            }
	          }
	        }
	      }
	    }

	    // 3. Chercher dans la collection 'plans' pour cette section STRICTEMENT
	    if (!classNotes) {
	      try {
	        const planDocs = await db.collection('plans').find({
	          $or: [
	            { _id: `${section}_${weekNumber}` },
	            { _id: `${section}_${String(weekNumber)}` },
	            { week: weekNumber, section: section },
	            { week: String(weekNumber), section: section }
	          ]
	        }).toArray();

	        for (const pDoc of planDocs) {
	          const cNotes = pDoc.classNotes || pDoc.notes;
	          if (cNotes && typeof cNotes === 'object') {
	            if (cNotes[classe] && typeof cNotes[classe] === 'string' && cNotes[classe].trim() !== '') {
	              classNotes = cNotes[classe].trim();
	              break;
	            }
	            const normTarget = String(classe).toLowerCase().replace(/[\s\-_]+/g, '');
	            for (const [k, v] of Object.entries(cNotes)) {
	              if (typeof v === 'string' && v.trim() !== '') {
	                const normK = String(k).toLowerCase().replace(/[\s\-_]+/g, '');
	                if (normK === normTarget || normK.includes(normTarget) || normTarget.includes(normK)) {
	                  classNotes = v.trim();
	                  break;
	                }
	              }
	            }
	            if (classNotes) break;
	          }
	        }
	      } catch (ne) {
	        console.warn('Erreur lecture classNotes depuis plans:', ne.message);
	      }
	    }

	    // 4. Repli sur 'weekly_notes' pour cette section strictement
	    if (!classNotes) {
	      try {
	        const notesDoc = await db.collection('weekly_notes').findOne({ week: weekNumber, section: section });
	        if (notesDoc && notesDoc.notes && notesDoc.notes[classe]) {
	          classNotes = notesDoc.notes[classe];
	        }
	      } catch (ne) {
	        console.warn('Erreur lecture weekly_notes:', ne.message);
	      }
	    }
	    }

	    // Récupérer la photo de la semaine associée aux remarques pour cette section strictement
	    let classNotesPhoto = isClassNoteDisabled ? '' : (req.body.notesPhoto || req.body.photoUrl || '');
	    if (!isClassNoteDisabled && !classNotesPhoto) {
	      try {
	        const planDocs = await db.collection('plans').find({
	          $or: [
	            { _id: `${section}_${weekNumber}` },
	            { _id: `${section}_${String(weekNumber)}` },
	            { week: weekNumber, section: section },
	            { week: String(weekNumber), section: section }
	          ]
	        }).toArray();

	        for (const pDoc of planDocs) {
	          const cPhotos = pDoc.classNotesPhotos || pDoc.notesPhotos;
	          if (cPhotos && typeof cPhotos === 'object') {
	            if (cPhotos[classe] && typeof cPhotos[classe] === 'string' && cPhotos[classe].trim() !== '') {
	              classNotesPhoto = cPhotos[classe].trim();
	              break;
	            }
	            const normTarget = String(classe).toLowerCase().replace(/[\s\-_]+/g, '');
	            for (const [k, v] of Object.entries(cPhotos)) {
	              if (typeof v === 'string' && v.trim() !== '') {
	                const normK = String(k).toLowerCase().replace(/[\s\-_]+/g, '');
	                if (normK === normTarget || normK.includes(normTarget) || normTarget.includes(normK)) {
	                  classNotesPhoto = v.trim();
	                  break;
	                }
	              }
	            }
	            if (classNotesPhoto) break;
	          }
	        }
	      } catch (pe) {
	        console.warn('Erreur lecture classNotesPhotos depuis plans:', pe.message);
	      }
	    }

	    // Récupérer les journées spéciales / fusionnées
	    let specialDays = [];
	    try {
	      specialDays = await db.collection('special_days').find({ 
	        $or: [{ section: section }, { section: 'all' }, { section: { $exists: false } }],
	        $and: [{ $or: [{ week: weekNumber }, { week: String(weekNumber) }] }]
	      }).toArray();
	      (specialDays || []).forEach(d => {
	        if ((!d.photos || d.photos.length === 0) && /f[eê]te\s*nationale/i.test(d.title || '')) {
	          d.photos = [{
	            url: 'https://drive.google.com/thumbnail?id=1tLpelITZSuch6gckvasulKDnm__aeF78&sz=w2560',
	            caption: 'Célébration Fête Nationale'
	          }];
	        }
	      });
	    } catch (sde) {
	      console.warn('Erreur lecture special_days dans generate-design-plan:', sde.message);
	    }

	    // Option d'ajouter ou non la photo de l'enseignant
	    const shouldShowPhotos = showPhotos !== false && String(showPhotos) !== 'false' && showPhotos !== 0 && String(showPhotos) !== '0';
	    const teachersPhotos = {};
	    if (shouldShowPhotos) {
	      const photosDocs = await db.collection('teachers_photos').find({}).toArray();
	      photosDocs.forEach(d => {
	        if (d.teacherName && d.photoUrl) teachersPhotos[d.teacherName] = d.photoUrl;
	      });
	      const usersWithPhotos = await db.collection('users').find({ photoUrl: { $exists: true, $ne: '' } }).toArray();
	      usersWithPhotos.forEach(u => {
	        if (u.username && u.photoUrl && !teachersPhotos[u.username]) teachersPhotos[u.username] = u.photoUrl;
	        if (u.tableTeacherName && u.photoUrl && !teachersPhotos[u.tableTeacherName]) teachersPhotos[u.tableTeacherName] = u.photoUrl;
	      });
	    }

	    const datesNode = getSectionWeekDates(section, weekNumber);
	    let weekStartDateNode = null;
	    let plageSemaineText = '';
	    if (datesNode?.start) {
	      weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
	      if (datesNode?.end) {
	        const startD = new Date(datesNode.start + 'T00:00:00Z');
	        const endD = new Date(datesNode.end + 'T00:00:00Z');
	        if (!isNaN(startD.getTime()) && !isNaN(endD.getTime())) {
	          plageSemaineText = `du ${formatDateFrenchNode(startD)} à ${formatDateFrenchNode(endD)}`;
	        }
	      }
	    }

	    const displayWeekNumber = getEffectiveDisplayWeekServer(section, weekNumber, req.body.displayWeek, classe);
	    const html = generateDesignPlanHtml({
	      week: displayWeekNumber,
	      classe,
	      data: planData,
	      notes: classNotes,
	      notesPhoto: classNotesPhoto,
	      section,
	      theme,
	      showPhotos: shouldShowPhotos,
	      teachersPhotos,
	      weekStartDate: weekStartDateNode,
	      weekDateRange: plageSemaineText,
	      semester: 1,
	      specialDays: specialDays || [],
	      isParent: isParent === true || String(req.body.isParent) === 'true'
	    });

	    if (download) {
	      const filename = `Plan_Hebdomadaire_S${displayWeekNumber}_${section}_${classe.replace(/[^a-z0-9]/gi, '_')}.html`;
	      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
	      res.setHeader('Content-Type', 'text/html; charset=utf-8');
	      return res.send(html);
	    }

	    res.setHeader('Content-Type', 'text/html; charset=utf-8');
	    return res.send(html);
	  } catch (error) {
	    console.error('❌ Erreur /api/generate-design-plan:', error);
	    res.status(500).json({ message: 'Erreur lors de la génération du plan hebdomadaire: ' + error.message });
	  }
	});

	// --------------------- Proxy Sécurisé Photos Google Drive ---------------------
	app.get('/api/proxy-drive-image/:id', async (req, res) => {
	  try {
	    const fileId = req.params.id;
	    if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
	      return res.status(400).send('ID Drive invalide');
	    }
	    const directUrl = `https://lh3.googleusercontent.com/d/${fileId}=s400`;
	    const driveResp = await fetch(directUrl, {
	      headers: {
	        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
	      }
	    });
	    if (driveResp.ok) {
	      const contentType = driveResp.headers.get('content-type') || 'image/jpeg';
	      res.setHeader('Content-Type', contentType);
	      res.setHeader('Cache-Control', 'public, max-age=86400');
	      return driveResp.body.pipe(res);
	    }
	    // Repli vers uc?export=view
	    const fallbackUrl = `https://drive.google.com/uc?export=view&id=${fileId}`;
	    const fbResp = await fetch(fallbackUrl);
	    if (fbResp.ok) {
	      const contentType = fbResp.headers.get('content-type') || 'image/jpeg';
	      res.setHeader('Content-Type', contentType);
	      res.setHeader('Cache-Control', 'public, max-age=86400');
	      return fbResp.body.pipe(res);
	    }
	    return res.status(404).send('Photo non trouvée sur Drive');
	  } catch (err) {
	    console.warn('Proxy image Drive warn:', err.message);
	    return res.status(500).send('Erreur proxy image');
	  }
	});

	// --------------------- Téléchargement Plan de Leçon (DOCX) ---------------------

	app.get('/api/download-weekly-plan/:week/:classe', async (req, res) => {
	  try {
	    const weekNumber = Number(req.params.week);
	    const classe = req.params.classe;
	    const rawSection = String(req.query.section || 'garcons').toLowerCase().trim();
	    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(rawSection) ? rawSection : 'garcons';
	    if (!Number.isInteger(weekNumber) || !classe) {
	      return res.status(400).json({ message: 'Semaine ou classe invalide.' });
	    }

	    const lessonPlanId = `${section}_S${weekNumber}_${classe.replace(/[^a-z0-9]/gi, '_')}`;
	    const db = await connectToDatabase();
	    let planDocument = await db.collection('weeklyLessonPlans').findOne({ _id: lessonPlanId });
	    if (!planDocument) {
	      planDocument = await db.collection('weeklyLessonPlans').findOne({ week: weekNumber, classe: classe, section: section });
	    }

	    if (!planDocument || !planDocument.fileData) {
	      console.log(`⚠️ Plan de leçon non trouvé pour ${lessonPlanId}`);
	      return res.status(404).json({ message: 'Plan de leçon non généré ou non trouvé.' });
	    }

	    console.log(`✅ Plan de leçon trouvé pour ${lessonPlanId}. Envoi du fichier.`);
	    res.setHeader('Content-Disposition', `attachment; filename="${planDocument.filename}"`);
	    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
	    res.send(planDocument.fileData.buffer); // fileData est un BSON Binary, on utilise .buffer pour le Buffer Node.js

	    // Supprimer immédiatement le plan de leçon de la base de données pour libérer l'espace disque
	    try {
	      await db.collection('weeklyLessonPlans').deleteOne({ _id: planDocument._id });
	      if (typeof db.saveToDisk === 'function') db.saveToDisk();
	      console.log(`🗑️ [Libération Espace] Plan de leçon hebdomadaire ${planDocument._id} supprimé de la base de données après téléchargement sur disque.`);
	    } catch (delErr) {
	      console.warn('⚠️ Erreur suppression weekly plan après téléchargement:', delErr.message);
	    }

	  } catch (error) {
	    console.error('❌ Erreur serveur /download-weekly-plan:', error);
	    if (!res.headersSent) {
	      res.status(500).json({ message: 'Erreur interne /download-weekly-plan.' });
	    }
	  }
	});

	// --------------------- Génération Excel (workbook) ---------------------

app.post('/api/generate-excel-workbook', async (req, res) => {
  try {
    const weekNumber = Number(req.body.week);
    const section = (req.body.section || 'garcons').toLowerCase().trim();
    const requestedClass = req.body.classe ? String(req.body.classe).trim() : null;
    const customData = req.body.data;
    const customNotes = req.body.notes;

    if (!Number.isInteger(weekNumber)) return res.status(400).json({ message: 'Semaine invalide.' });

    const db = await connectToDatabase();
    let planData = [];
    let classNotes = {};

    if (Array.isArray(customData) && customData.length > 0) {
      planData = customData;
      if (customNotes && typeof customNotes === 'object') classNotes = customNotes;
    } else {
      const docId = `${section}_${weekNumber}`;
      let planDocument = await db.collection('plans').findOne({ _id: docId });
      if (!planDocument) {
        planDocument = await db.collection('plans').findOne({ week: weekNumber, section: section });
      }

      if (!planDocument?.data?.length) {
        return res.status(404).json({ message: `Aucune donnée pour la Semaine ${weekNumber} (${section}).` });
      }
      planData = planDocument.data;
      const rawNotes = planDocument.classNotes || {};
      const enabledMap = planDocument.classNotesEnabled || {};
      classNotes = {};
      Object.keys(rawNotes).forEach(k => {
        if (enabledMap[k] !== false) classNotes[k] = rawNotes[k];
      });
    }

    const finalHeaders = [ 'Enseignant', 'Jour', 'Période', 'Classe', 'Matière', 'Leçon', 'Travaux de classe', 'Support', 'Devoirs' ];
    const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

    const formatRows = (rows) => {
      return rows.map(item => {
        const row = {};
        finalHeaders.forEach(header => {
          const itemKey = findKey(item, header);
          row[header] = itemKey ? (item[itemKey] || '') : '';
        });
        return row;
      });
    };

    const workbook = XLSX.utils.book_new();

    if (requestedClass && requestedClass !== 'ALL') {
      // 1. Export INDÉPENDANT d'une classe unique
      const classRows = planData.filter(row => {
        const clsVal = row[findKey(row, 'Classe')] || row['Classe'] || row['classe'];
        return clsVal && isClassMatchServer(clsVal, requestedClass);
      });

      if (classRows.length === 0) {
        return res.status(404).json({ message: `Aucune séance trouvée pour la classe '${requestedClass}' en Semaine ${weekNumber}.` });
      }

      const formatted = formatRows(classRows);
      const worksheet = XLSX.utils.json_to_sheet(formatted, { header: finalHeaders });
      worksheet['!cols'] = [
        { wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 22 },
        { wch: 45 }, { wch: 45 }, { wch: 25 }, { wch: 45 }
      ];
      const safeSheetName = requestedClass.substring(0, 30).replace(/[*?:/\\\[\]]/g, '_');
      XLSX.utils.book_append_sheet(workbook, worksheet, safeSheetName);

      const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
      const filename = `Plan_Hebdomadaire_S${weekNumber}_${section}_${requestedClass.replace(/[^a-z0-9]/gi, '_')}.xlsx`;
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.send(buffer);
    } else {
      // 2. Export COMPLET de la section : onglets par classe + onglet Global
      const distinctClasses = [];
      planData.forEach(row => {
        const clsVal = row[findKey(row, 'Classe')];
        if (clsVal && !distinctClasses.includes(clsVal.trim())) {
          distinctClasses.push(clsVal.trim());
        }
      });
      distinctClasses.sort();

      // Onglet Global
      const formattedGlobal = formatRows(planData);
      const wsGlobal = XLSX.utils.json_to_sheet(formattedGlobal, { header: finalHeaders });
      wsGlobal['!cols'] = [
        { wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 22 },
        { wch: 45 }, { wch: 45 }, { wch: 25 }, { wch: 45 }
      ];
      XLSX.utils.book_append_sheet(workbook, wsGlobal, `Global_${section}`);

      // Onglets dédiés par classe
      distinctClasses.forEach(clsName => {
        const cRows = planData.filter(row => {
          const clsVal = row[findKey(row, 'Classe')];
          return clsVal && norm(clsVal) === norm(clsName);
        });
        if (cRows.length > 0) {
          const formattedCls = formatRows(cRows);
          const wsCls = XLSX.utils.json_to_sheet(formattedCls, { header: finalHeaders });
          wsCls['!cols'] = [
            { wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 22 },
            { wch: 45 }, { wch: 45 }, { wch: 25 }, { wch: 45 }
          ];
          const safeSheetName = clsName.substring(0, 30).replace(/[*?:/\\\[\]]/g, '_');
          XLSX.utils.book_append_sheet(workbook, wsCls, safeSheetName);
        }
      });

      const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
      const filename = `Plan_Hebdomadaire_S${weekNumber}_${section}_Complet.xlsx`;
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.send(buffer);
    }
  } catch (error) {
    console.error('❌ Erreur serveur /generate-excel-workbook:', error);
    if (!res.headersSent) res.status(500).json({ message: 'Erreur interne Excel.' });
  }
});

// --------------- Rapport Excel par classe (toutes semaines) ------------

app.post('/api/full-report-by-class', async (req, res) => {
  try {
    const { classe: requestedClass, section = 'garcons' } = req.body;
    if (!requestedClass) return res.status(400).json({ message: 'Classe requise.' });

    const db = await connectToDatabase();
    let allPlans = await db.collection('plans').find({ section: section }).sort({ week: 1 }).toArray();
    if (!allPlans || allPlans.length === 0) return res.status(404).json({ message: 'Aucune donnée.' });

    const dataBySubject = {};
    const monthsFrench = ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"];

    allPlans.forEach(plan => {
      const weekNumber = plan.week;
      let monthName = 'N/A';
      const weekDates = getSectionWeekDates(section, weekNumber);
      if (weekDates?.start) {
        try {
          const startDate = new Date(weekDates.start + 'T00:00:00Z');
          monthName = monthsFrench[startDate.getUTCMonth()];
        } catch (e) {}
      }

      (plan.data || []).forEach(item => {
        const itemClassKey = findKey(item, 'classe');
        const itemSubjectKey = findKey(item, 'matière');
        if (itemClassKey && item[itemClassKey] === requestedClass && itemSubjectKey && item[itemSubjectKey]) {
          const subject = item[itemSubjectKey];
          if (!dataBySubject[subject]) dataBySubject[subject] = [];
          const row = {
            'Mois': monthName,
            'Semaine': weekNumber,
            'Période': item[findKey(item, 'période')] || '',
            'Leçon': item[findKey(item, 'leçon')] || '',
            'Travaux de classe': item[findKey(item, 'travaux de classe')] || '',
            'Support': item[findKey(item, 'support')] || '',
            'Devoirs': item[findKey(item, 'devoirs')] || ''
          };
          dataBySubject[subject].push(row);
        }
      });
    });

    const subjectsFound = Object.keys(dataBySubject);
    if (subjectsFound.length === 0) return res.status(404).json({ message: `Aucune donnée pour la classe '${requestedClass}'.` });

    const workbook = XLSX.utils.book_new();
    const headers = ['Mois', 'Semaine', 'Période', 'Leçon', 'Travaux de classe', 'Support', 'Devoirs'];

    subjectsFound.sort().forEach(subject => {
      const safeSheetName = subject.substring(0, 30).replace(/[*?:/\\\[\]]/g, '_');
      const worksheet = XLSX.utils.json_to_sheet(dataBySubject[subject], { header: headers });
      worksheet['!cols'] = [
        { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 40 }, { wch: 40 }, { wch: 25 }, { wch: 40 }
      ];
      XLSX.utils.book_append_sheet(workbook, worksheet, safeSheetName);
    });

    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
    const filename = `Rapport_Complet_${section}_${requestedClass.replace(/[^a-z0-9]/gi, '_')}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (error) {
    console.error('❌ Erreur serveur /full-report-by-class:', error);
    if (!res.headersSent) res.status(500).json({ message: 'Erreur interne du rapport.' });
  }
});

// // ======================= GESTION MULTI-CLÉS IA (GROQ & GEMINI) ==================

function getAllGroqApiKeys() {
  const keys = [];
  const addKeyStr = (str) => {
    if (!str) return;
    str.split(/[\n,;]+/).forEach(k => {
      const trimmed = k.trim();
      if (trimmed.length > 10) {
        keys.push(trimmed);
      }
    });
  };

  addKeyStr(process.env.GROQ_API_KEYS);
  addKeyStr(process.env.GROQ_API_KEY);
  addKeyStr(process.env.GROQ_API_KEY_BACKUP);
  for (let i = 1; i <= 30; i++) {
    addKeyStr(process.env[`GROQ_API_KEY_${i}`]);
    addKeyStr(process.env[`GROQ_API_KEY_${i}_BACKUP`]);
  }
  return Array.from(new Set(keys));
}

function getAllGeminiApiKeys() {
  const keys = [];
  const addKeyStr = (str) => {
    if (!str) return;
    str.split(/[\n,;]+/).forEach(k => {
      const trimmed = k.trim();
      if (trimmed.length > 10) {
        keys.push(trimmed);
      }
    });
  };

  addKeyStr(process.env.GEMINI_API_KEYS);
  addKeyStr(process.env.GEMINI_API_KEY);
  addKeyStr(process.env.API_KEY);
  addKeyStr(process.env.GEMINI_API_KEY_BACKUP);
  addKeyStr(process.env.GOOGLE_API_KEY);
  addKeyStr(process.env.GEMINI_KEY);
  for (let i = 1; i <= 30; i++) {
    addKeyStr(process.env[`GEMINI_API_KEY_${i}`]);
    addKeyStr(process.env[`GEMINI_API_KEY_${i}_BACKUP`]);
    addKeyStr(process.env[`GOOGLE_API_KEY_${i}`]);
  }
  return Array.from(new Set(keys));
}

let globalGroqKeyIndex = 0;
let globalGeminiKeyIndex = 0;

/**
 * Appelle les APIs IA avec rotation circulaire infinie entre toutes les clés configurées
 * (GEMINI 1..N et GROQ 1..N, boucle continue avec basculement automatique et repli multi-modèles)
 */
async function callAiWithKeyRotation(prompt, contextLog = 'Lesson Plan') {
  const groqKeys = getAllGroqApiKeys();
  const geminiKeys = getAllGeminiApiKeys();

  if (groqKeys.length === 0 && geminiKeys.length === 0) {
    throw new Error("Aucune clé API IA (GEMINI ou GROQ) n'est configurée sur le serveur. Veuillez ajouter vos clés dans les variables d'environnement.");
  }

  let lastError = null;

  // 1. Tenter les clés GEMINI configurées en boucle circulaire
  if (geminiKeys.length > 0) {
    const totalGemini = geminiKeys.length;
    for (let attempt = 0; attempt < totalGemini; attempt++) {
      const gIdx = (globalGeminiKeyIndex + attempt) % totalGemini;
      const currentGeminiKey = geminiKeys[gIdx];
      const keyDisplay = `GEMINI #${gIdx + 1}/${totalGemini} (...${currentGeminiKey.slice(-4)})`;

      console.log(`🤖 [${contextLog}] Tentative avec ${keyDisplay}`);

      // Essayer les modèles standard les plus fiables sur Generative Language API
      const geminiConfigs = [
        { model: 'gemini-3.8-flash', apiVersion: 'v1beta' },
        { model: 'gemini-flash-latest', apiVersion: 'v1beta' },
        { model: 'gemini-2.5-flash', apiVersion: 'v1beta' }
      ];

      let keyHasQuotaError = false;

      for (const cfg of geminiConfigs) {
        try {
          // Utiliser le SDK @google/genai si disponible
          if (GoogleGenAI) {
            try {
              const ai = new GoogleGenAI({
                apiKey: currentGeminiKey,
                httpOptions: {
                  headers: {
                    'User-Agent': 'aistudio-build',
                  }
                }
              });
              const aiResp = await ai.models.generateContent({
                model: cfg.model,
                contents: prompt,
              });
              const aiText = aiResp?.text ? aiResp.text.trim() : null;
              if (aiText) {
                globalGeminiKeyIndex = (gIdx + 1) % totalGemini;
                console.log(`✅ [${contextLog}] Succès avec SDK @google/genai ${keyDisplay} (modèle: ${cfg.model})`);
                return { content: aiText, provider: `GEMINI (clé ${gIdx + 1}/${totalGemini})`, model: cfg.model };
              }
            } catch (sdkErr) {
              // Si erreur 429 quota, marquer et propager
              if (sdkErr.status === 429 || (sdkErr.message && sdkErr.message.includes('429'))) {
                lastError = new Error(`Quota GEMINI clé #${gIdx + 1} épuisé (429)`);
                keyHasQuotaError = true;
                break;
              }
            }
          }

          const url = `https://generativelanguage.googleapis.com/${cfg.apiVersion}/models/${cfg.model}:generateContent?key=${currentGeminiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }]
            })
          });

          if (response.ok) {
            const data = await response.json();
            let content = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (!content && Array.isArray(data?.candidates?.[0]?.content?.parts)) {
              content = data.candidates[0].content.parts.map(p => p.text || '').join('').trim();
            }
            if (content) {
              globalGeminiKeyIndex = (gIdx + 1) % totalGemini;
              console.log(`✅ [${contextLog}] Succès avec ${keyDisplay} (modèle: ${cfg.model})`);
              return { content, provider: `GEMINI (clé ${gIdx + 1}/${totalGemini})`, model: cfg.model };
            }
          }

          const status = response.status;
          const errBody = await response.json().catch(() => ({}));
          console.warn(`⚠️ [${contextLog}] ${keyDisplay} [${cfg.model}] - HTTP ${status}: ${errBody.error?.message || response.statusText}`);

          if (status === 429) {
            lastError = new Error(`Quota GEMINI clé #${gIdx + 1} épuisé (429)`);
            keyHasQuotaError = true;
            break; // Passer directement à la clé suivante
          } else if (status === 404) {
            // Modèle non trouvé pour cette version, tester le modèle suivant sur cette clé
            continue;
          } else {
            lastError = new Error(errBody.error?.message || `Erreur GEMINI ${status}`);
          }
        } catch (geminiErr) {
          console.error(`❌ [${contextLog}] Erreur réseau ${keyDisplay}:`, geminiErr.message);
          lastError = geminiErr;
        }
      }

      if (!keyHasQuotaError && geminiConfigs.length > 0) {
        // Passer à la clé suivante si tous les modèles de cette clé ont échoué
        continue;
      }
    }
    console.warn(`⚠️ [${contextLog}] Toutes les clés GEMINI (${totalGemini}) ont été testées. Test des clés GROQ de secours si disponibles...`);
  }

  // 2. Tenter les clés GROQ disponibles en boucle circulaire
  if (groqKeys.length > 0) {
    const totalGroq = groqKeys.length;
    for (let attempt = 0; attempt < totalGroq; attempt++) {
      const keyIdx = (globalGroqKeyIndex + attempt) % totalGroq;
      const currentGroqKey = groqKeys[keyIdx];
      const keyDisplay = `GROQ #${keyIdx + 1}/${totalGroq} (...${currentGroqKey.slice(-4)})`;
      
      console.log(`🤖 [${contextLog}] Tentative avec ${keyDisplay}`);

      const modelsToTry = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];

      for (const model of modelsToTry) {
        try {
          const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${currentGroqKey}`
            },
            body: JSON.stringify({
              model: model,
              messages: [{ role: 'user', content: prompt }],
              temperature: 0.7,
              max_tokens: 2048
            })
          });

          if (response.ok) {
            const data = await response.json();
            const content = data?.choices?.[0]?.message?.content?.trim();
            if (content) {
              globalGroqKeyIndex = (keyIdx + 1) % totalGroq;
              console.log(`✅ [${contextLog}] Succès avec ${keyDisplay} (modèle: ${model})`);
              return { content, provider: `GROQ (clé ${keyIdx + 1}/${totalGroq})`, model };
            }
          }

          const status = response.status;
          const errBody = await response.json().catch(() => ({}));
          console.warn(`⚠️ [${contextLog}] ${keyDisplay} - HTTP ${status}: ${errBody.error?.message || response.statusText}`);

          if (status === 429) {
            lastError = new Error(`Quota GROQ clé #${keyIdx + 1} épuisé (429)`);
            continue;
          } else {
            lastError = new Error(errBody.error?.message || `Erreur GROQ ${status}`);
            break;
          }
        } catch (fetchErr) {
          console.error(`❌ [${contextLog}] Erreur réseau ${keyDisplay}:`, fetchErr.message);
          lastError = fetchErr;
          break;
        }
      }
    }
  }

  throw new Error(`⚠️ QUOTA API ÉPUISÉ : Toutes les clés API (${geminiKeys.length} GEMINI + ${groqKeys.length} GROQ) ont atteint leur limite. Veuillez vérifier vos clés ou réessayer. Détails: ${lastError?.message || ''}`);
}

// --------------------- Helper Jour Férié & Cycle Maternelle ---------------------
// Note: isMaternelleClassServer est déjà définie en haut du fichier.

function isHolidayRowServer(rowData, specialDaysList = [], week = null, section = null) {
  if (!rowData || typeof rowData !== 'object') return false;

  const holidayRegex = /(f[eé]ri[eé]|vacance|cong[eé]|f[eê]te|a[iï]d|eid|sans\s*cours|pas\s*de\s*cours|journ[eé]e\s*p[eé]dagogique|عطلة|إجازة|عيد|لا\s*توجد\s*دروس)/i;

  const lecon = String(rowData['Leçon'] || rowData['lecon'] || rowData['Lecon'] || '').trim();
  const travaux = String(rowData['Travaux de classe'] || rowData['travaux'] || rowData['Travaux'] || '').trim();
  const matiere = String(rowData['Matière'] || rowData['matiere'] || rowData['Matiere'] || '').trim();
  const devoirs = String(rowData['Devoirs'] || rowData['devoirs'] || '').trim();
  const objectifs = String(rowData['Objectifs'] || rowData['objectifs'] || '').trim();

  if (holidayRegex.test(lecon) || holidayRegex.test(travaux) || holidayRegex.test(matiere) || holidayRegex.test(devoirs) || holidayRegex.test(objectifs)) {
    return true;
  }

  const jour = String(rowData['Jour'] || rowData['jour'] || '').trim();
  const classe = String(rowData['Classe'] || rowData['classe'] || '').trim();

  if (Array.isArray(specialDaysList) && specialDaysList.length > 0 && jour) {
    const normDay = jour.toLowerCase().replace(/[^a-zà-ÿ]/g, '');
    const normCls = classe.toLowerCase().replace(/[\s\-_]+/g, '');
    const normSec = String(section || rowData.section || '').toLowerCase();

    const isMatch = specialDaysList.some(sd => {
      if (!sd) return false;
      if (week && sd.week && Number(sd.week) !== Number(week)) return false;
      if (normSec && sd.section && sd.section !== 'all' && sd.section.toLowerCase() !== normSec) return false;

      const sdDay = String(sd.day || '').toLowerCase().replace(/[^a-zà-ÿ]/g, '');
      if (!normDay.includes(sdDay) && !sdDay.includes(normDay)) return false;

      const sdCls = String(sd.classe || 'all').toLowerCase().replace(/[\s\-_]+/g, '');
      if (sdCls !== 'all' && sdCls !== normCls && !normCls.includes(sdCls) && !sdCls.includes(normCls)) return false;

      const isNoSchool = Boolean(sd.isNoSchool || sd.type === 'no_courses' || sd.type === 'holiday');
      const textMatch = holidayRegex.test(sd.title || '') || holidayRegex.test(sd.description || '') || holidayRegex.test(sd.message || '');
      return isNoSchool || textMatch;
    });

    if (isMatch) return true;
  }

  return false;
}

// --------------------- Génération IA (REST, v1, modèle dynamique) ------

app.post('/api/generate-ai-lesson-plan', async (req, res) => {
  let docxBufferToSend = null;
  let filenameToSend = 'plan_de_lecon.docx';
  let lessonPlanIdToSend = '';

  try {
    console.log('📝 [AI Lesson Plan] Nouvelle demande de génération');
    
    const groqKeys = getAllGroqApiKeys();
    const geminiKeys = getAllGeminiApiKeys();
    const hasAiKeys = (groqKeys.length > 0 || geminiKeys.length > 0);
    console.log(`🔧 [AI Lesson Plan] Pool IA actif: ${groqKeys.length} clé(s) GROQ, ${geminiKeys.length} clé(s) GEMINI`);

    const { week, rowData } = req.body;
    if (!rowData || typeof rowData !== 'object' || !week) {
      console.error('❌ [AI Lesson Plan] Données invalides:', { week, hasRowData: !!rowData });
      return res.status(400).json({ message: "Les données de la ligne ou de la semaine sont manquantes." });
    }

    const weekNumber = Number(week);
    const db = await connectToDatabase();

    // Règle 2 : Ne pas générer de plan de leçon si la séance tombe un jour férié ou chômé
    const specialDays = await db.collection('special_days').find({
      $or: [
        { week: weekNumber },
        { week: String(weekNumber) }
      ]
    }).toArray();

    if (isHolidayRowServer(rowData, specialDays, weekNumber, req.body.section)) {
      const cls = rowData.Classe || rowData.classe || '';
      const jr = rowData.Jour || rowData.jour || '';
      console.log(`⏸️ [AI Lesson Plan] Séance ignorée car jour férié/chômé: ${cls} - ${jr}`);
      return res.status(400).json({
        isHoliday: true,
        message: "Cette séance correspond à un jour férié ou chômé. Aucun plan de leçon n'a été généré pour cette date."
      });
    }
    
    console.log(`✅ [AI Lesson Plan] Génération pour semaine ${week}`);

    // Charger le modèle Word (depuis l'URL ou modèle intégré de secours)
    let templateBuffer;
    try {
      templateBuffer = await getLessonTemplateBuffer();
    } catch (e) {
      console.warn("⚠️ Récupération modèle distant échouée, utilisation du modèle interne:", e.message);
      templateBuffer = createDefaultLessonTemplateZip();
    }

    // Extraire données de la ligne
    const enseignant = rowData[findKey(rowData, 'Enseignant')] || '';
    const classe = rowData[findKey(rowData, 'Classe')] || '';
    const matiere = rowData[findKey(rowData, 'Matière')] || '';
    const rawLecon = rowData[findKey(rowData, 'Leçon')] || '';
    const lecon = (rawLecon && rawLecon.trim().length > 0 && rawLecon !== '-') ? rawLecon.trim() : `${matiere || 'Séance'} (${classe || ''})`;
    const jour = rowData[findKey(rowData, 'Jour')] || '';
    const seance = rowData[findKey(rowData, 'Période')] || '';
    const support = rowData[findKey(rowData, 'Support')] || 'Non spécifié';
    const travaux = rowData[findKey(rowData, 'Travaux de classe')] || 'Non spécifié';
    const devoirsPrevus = rowData[findKey(rowData, 'Devoirs')] || 'Non spécifié';
    
    console.log(`📚 [AI Lesson Plan] Données: ${enseignant} | ${classe} | ${matiere} | ${lecon}`);

    // Date formatée
    let formattedDate = "";
    const rawSection = req.body.section || rowData._section || 'garcons';
    const section = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase()) ? String(rawSection).toLowerCase() : 'garcons';
    const displayWeekNumber = getEffectiveDisplayWeekServer(section, weekNumber, req.body.displayWeek, classe);
    const datesNode = getSectionWeekDates(section, weekNumber);
    if (jour && datesNode?.start) {
      const weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
      if (!isNaN(weekStartDateNode.getTime())) {
        const dayName = extractDayNameFromString(jour);
        if (dayName) {
          const dateOfDay = getDateForDayNameNode(weekStartDateNode, dayName);
          if (dateOfDay) formattedDate = formatDateFrenchNode(dateOfDay);
        }
      }
    }

    let aiData = null;
    let providerUsed = 'Modèle Pédagogique';

    // 1. Tenter la génération par l'IA si des clés sont présentes
    if (hasAiKeys) {
      const jsonStructure = `{"TitreUnite":"un titre d'unité pertinent pour la leçon","Methodes":"liste des méthodes d'enseignement","Outils":"liste des outils de travail","Objectifs":"une liste concise des objectifs d'apprentissage (compétences, connaissances), séparés par des sauts de ligne (\\\\n). Commence chaque objectif par un tiret (-).","etapes":[{"phase":"Introduction","duree":"5 min","activite":"Description de l'activité d'introduction pour l'enseignant et les élèves."},{"phase":"Activité Principale","duree":"25 min","activite":"Description de l'activité principale, en intégrant les 'travaux de classe' et le 'support' si possible."},{"phase":"Synthèse","duree":"10 min","activite":"Description de l'activité de conclusion et de vérification des acquis."},{"phase":"Clôture","duree":"5 min","activite":"Résumé rapide et annonce des devoirs."}],"Ressources":"les ressources spécifiques à utiliser.","Devoirs":"une suggestion de devoirs.","DiffLents":"une suggestion pour aider les apprenants en difficulté.","DiffTresPerf":"une suggestion pour stimuler les apprenants très performants.","DiffTous":"une suggestion de différenciation pour toute la classe."}`;

      const lessonLang = detectLessonLanguage(enseignant, matiere, lecon, travaux);
      let prompt;
      if (lessonLang === 'en') {
        prompt = `Return ONLY valid JSON. No markdown, no code fences, no commentary.
CRITICAL MANDATORY INSTRUCTION: You MUST strictly and faithfully generate the lesson plan specifically for the requested Subject: [${matiere}], Class: [${classe}], and Lesson Topic: [${lecon}].
- Subject: ${matiere}, Class: ${classe}, Lesson Topic: ${lecon}
- Planned Classwork: ${travaux}
- Mentioned Support/Materials: ${support}
- Planned Homework: ${devoirsPrevus}

STRICT PEDAGOGICAL COMPLIANCE RULES:
1. The unit title, learning objectives, methods, tools, and ALL lesson stages (Introduction, Main Activity, Synthesis, Wrap-up) MUST FOCUS DIRECTLY AND EXCLUSIVELY on this specific lesson topic: [${lecon}].
2. Explicitly incorporate the planned classwork [${travaux}] and support materials [${support}] into the main activity.
3. The homework must directly support [${devoirsPrevus}] and reinforce "${lecon}".
4. DO NOT invent, substitute, or drift to any other topic or chapter.

Use the following JSON structure with professional, concrete values in English (keys exactly as specified):
${jsonStructure}`;
      } else if (lessonLang === 'ar') {
        prompt = `أعد فقط JSON صالحًا. بدون Markdown أو أسوار كود أو تعليقات.
تعليمات أساسية وإلزامية قطعية: يجب عليك بناء وتصميم كامل خطة الدرس لعنوان وموضوع الدرس المُدخل تحديداً من قبل المعلم: [${lecon}].
- المادة: ${matiere}، الفصل: ${classe}، موضوع الدرس: [${lecon}]
- أعمال الصف المخطط لها: ${travaux}
- الدعم والمعينات التعليمية: ${support}
- الواجبات المخطط لها: ${devoirsPrevus}

قواعد بيداغوجية إلزامية صارمة:
1. يجب أن تدور جميع الأهداف التعليمية، عنوان الوحدة، الوسائل، ومراحل سير الدرس (التهيئة، بناء التعلمات، التقويم والتركيب، الخاتمة) حصراً ومباشرة حول هذا الدرس تحديداً: [${lecon}].
2. ادمج صراحة في النشاط الرئيسي أعمال الصف المحددة: [${travaux}] والسند: [${support}].
3. يجب أن تتوافق الواجبات المنزلية بدقة مع: [${devoirsPrevus}] وموضوع الدرس [${lecon}].
4. يُمنع منعاً باتاً استبدال هذا الموضوع أو الانحراف إلى درس عام أو فصل مختلف.

استخدم البنية التالية بالقيم المهنية والملموسة (المفاتيح كما هي بالإنجليزية):
${jsonStructure}`;
      } else {
        prompt = `Renvoie UNIQUEMENT du JSON valide. Pas de markdown, pas de blocs de code, pas de commentaire.
INSTRUCTION FONDAMENTALE ET ABSOLUE : Vous DEVEZ impérativement et fidèlement concevoir l'intégralité de la fiche de préparation pour le Thème de leçon EXACTEMENT saisi : « ${lecon} », pour la matière « ${matiere} » et la classe « ${classe} ».
- Matière : ${matiere}, Classe : ${classe}, Thème saisi : « ${lecon} »
- Travaux de classe : ${travaux}
- Support/Matériel : ${support}
- Devoirs prévus : ${devoirsPrevus}

RÈGLES PÉDAGOGIQUES STRICTES DE CONFORMITÉ :
1. Le titre de l'unité, les compétences/objectifs d'apprentissage, les méthodes, les outils, et toutes les étapes du déroulement (Introduction, Activité Principale, Synthèse, Clôture) DOIVENT TOUS porter DIRECTEMENT et EXCLUSIVEMENT sur la leçon « ${lecon} ».
2. Vous devez intégrer explicitement dans l'activité principale les travaux de classe : « ${travaux} » et le support : « ${support} ».
3. Les devoirs doivent être directement alignés avec « ${devoirsPrevus} » et la leçon « ${lecon} ».
4. Interdiction formelle et absolue de changer de thème, de dériver vers un autre chapitre ou d'extrapoler vers une autre leçon.

Utilise la structure JSON suivante (valeurs concrètes et professionnelles ; clés strictement identiques) :
${jsonStructure}`;
      }

      try {
        const { content: rawText, provider } = await callAiWithKeyRotation(prompt, `AI Lesson Plan (${enseignant} - ${matiere})`);
        providerUsed = provider;
        try {
          aiData = JSON.parse(rawText);
        } catch {
          const cleaned = rawText.replace(/^```json\s*|\s*```$/g, '').trim();
          aiData = JSON.parse(cleaned);
        }
      } catch (aiErr) {
        console.warn(`⚠️ [AI Lesson Plan] Quota ou indisponibilité IA (${aiErr.message}). Basculement sur le générateur pédagogique intégré.`);
      }
    }

    // 2. Si l'IA n'est pas configurée ou a échoué (quota, format JSON...), utiliser le générateur pédagogique intégré
    if (!aiData) {
      console.log(`💡 [AI Lesson Plan] Utilisation du moteur pédagogique intégré pour ${matiere} (${classe})`);
      aiData = generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus);
      providerUsed = 'Moteur Pédagogique Intégré';
    }

    // Préparer le DOCX
    const zip = new PizZip(templateBuffer);
    const doc = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true, nullGetter: () => "" });

    let minutageString = "";
    let contenuString = "";
    if (aiData.etapes && Array.isArray(aiData.etapes)) {
      minutageString = aiData.etapes.map(e => e.duree || "").join('\n');
      contenuString = aiData.etapes.map(e => `▶ ${e.phase || ""}:\n${e.activite || ""}`).join('\n\n');
    }

    const templateData = {
      ...aiData,
      Semaine: displayWeekNumber,
      semaine: displayWeekNumber,
      Lecon: lecon,
      Matiere: matiere,
      Classe: classe,
      Jour: jour,
      Seance: seance,
      NomEnseignant: enseignant,
      Date: formattedDate,
      Deroulement: minutageString,
      Contenu: contenuString,
    };

    doc.render(templateData);
    const buf = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });

    // Format: Matière_Classe_Semaine_Séance_Enseignant.docx
    const filename = `${sanitizeForFilename(matiere || 'Cours')}_${sanitizeForFilename(classe || 'Classe')}_S${displayWeekNumber}_P${sanitizeForFilename(seance || '1')}_${sanitizeForFilename(enseignant || 'Prof')}.docx`;
    console.log(`📄 [AI Lesson Plan] Fichier produit: ${filename} (via ${providerUsed})`);

    const lessonPlanId = `${section}_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_');

    docxBufferToSend = buf;
    filenameToSend = filename;
    lessonPlanIdToSend = lessonPlanId;

    // Sauvegarder dans MongoDB (collection lessonPlans) pour consultation et téléchargement ultérieur
    try {
      const db = await connectToDatabase();
      await db.collection('lessonPlans').updateOne(
        { _id: lessonPlanId },
        {
          $set: {
            _id: lessonPlanId,
            week: weekNumber,
            section,
            enseignant,
            classe,
            matiere,
            periode: seance,
            jour,
            filename,
            fileBuffer: buf,
            aiData,
            createdAt: new Date(),
            rowData
          }
        },
        { upsert: true }
      );
      console.log(`💾 [AI Lesson Plan] Sauvegardé dans MongoDB: ${lessonPlanId} (${section})`);
    } catch (saveDbErr) {
      console.error('⚠️ [AI Lesson Plan] Erreur sauvegarde MongoDB (non bloquante):', saveDbErr.message);
    }

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('X-Lesson-Plan-Id', lessonPlanId);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Lesson-Plan-Id');
    res.send(buf);
    console.log('✅ [AI Lesson Plan] Génération terminée avec succès');

  } catch (error) {
    console.error('❌ Erreur serveur /generate-ai-lesson-plan:', error);
    if (!res.headersSent) {
      // En cas de panne imprévue, générer un fichier de secours immédiat pour éviter toute erreur utilisateur
      try {
        const emergencyZip = new PizZip(createDefaultLessonTemplateZip());
        const emergencyDoc = new Docxtemplater(emergencyZip, { paragraphLoop: true, linebreaks: true, nullGetter: () => "" });
        emergencyDoc.render({
          Matiere: req.body?.rowData?.['Matière'] || 'Matière',
          Classe: req.body?.rowData?.['Classe'] || 'Classe',
          NomEnseignant: req.body?.rowData?.['Enseignant'] || 'Enseignant',
          Semaine: req.body?.week || '1',
          Jour: req.body?.rowData?.['Jour'] || '',
          Seance: req.body?.rowData?.['Période'] || '',
          Lecon: req.body?.rowData?.['Leçon'] || 'Plan de leçon',
          TitreUnite: 'Séance pédagogique',
          Objectifs: '- Acquisition des compétences disciplinaires requises\n- Réalisation des exercices d\'application',
          Methodes: 'Pédagogie active',
          Outils: 'Manuel et cahier',
          Contenu: '▶ Introduction (5 min):\nRappel et annonce des objectifs.\n\n▶ Activité Principale (25 min):\nExercices d\'application et travaux guidés.\n\n▶ Synthèse & Clôture (15 min):\nBilan de la séance et vérification des acquis.',
          Ressources: 'Supports scolaires',
          Devoirs: req.body?.rowData?.['Devoirs'] || 'Révision de la leçon',
          DiffLents: 'Accompagnement individualisé',
          DiffTresPerf: 'Exercices d\'approfondissement',
          DiffTous: 'Pratique collective'
        });
        const emergencyBuf = emergencyDoc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
        res.setHeader('Content-Disposition', `attachment; filename="Plan_Lecon_S${req.body?.week || 1}.docx"`);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.send(emergencyBuf);
      } catch (fatalErr) {
        res.status(500).json({ message: "Erreur lors de la création du document Word." });
      }
    }
  }
});

// Sauvegarder un plan de leçon généré dans MongoDB
app.post('/api/save-lesson-plan', async (req, res) => {
  try {
    console.log('💾 [Save Lesson Plan] Sauvegarde d\'un plan de leçon');
    
    const { week, rowData, fileBuffer, filename } = req.body;
    
    if (!week || !rowData || !fileBuffer || !filename) {
      return res.status(400).json({ message: 'Données manquantes pour la sauvegarde.' });
    }
    
    const db = await connectToDatabase();
    
    // Créer ou mettre à jour le document du plan de leçon
    const enseignant = rowData[findKey(rowData, 'Enseignant')] || '';
    const classe = rowData[findKey(rowData, 'Classe')] || '';
    const matiere = rowData[findKey(rowData, 'Matière')] || '';
    const periode = rowData[findKey(rowData, 'Période')] || '';
    const jour = rowData[findKey(rowData, 'Jour')] || '';
    
    const lessonPlanId = `${week}_${enseignant}_${classe}_${matiere}_${periode}_${jour}`.replace(/\s+/g, '_');
    
    await db.collection('lessonPlans').updateOne(
      { _id: lessonPlanId },
      {
        $set: {
          week: Number(week),
          enseignant,
          classe,
          matiere,
          periode,
          jour,
          filename,
          fileBuffer: Buffer.from(fileBuffer, 'base64'),
          createdAt: new Date(),
          rowData
        }
      },
      { upsert: true }
    );
    
    console.log(`✅ [Save Lesson Plan] Plan sauvegardé: ${lessonPlanId}`);
    res.status(200).json({ success: true, message: 'Plan de leçon sauvegardé.', lessonPlanId });
    
  } catch (error) {
    console.error('❌ Erreur sauvegarde plan de leçon:', error);
    res.status(500).json({ message: 'Erreur lors de la sauvegarde du plan de leçon.' });
  }
});

// ============================================================================
// NOUVELLE ROUTE: Génération multiple de plans de leçon IA en ZIP
// ============================================================================
app.post('/api/generate-multiple-ai-lesson-plans', async (req, res) => {
  try {
    console.log('📚 [Multiple AI Lesson Plans] Nouvelle demande de génération multiple');
    
    const groqKeys = getAllGroqApiKeys();
    const geminiKeys = getAllGeminiApiKeys();
    
    if (groqKeys.length === 0 && geminiKeys.length === 0) {
      console.warn("⚠️ [Multiple AI] Clés API IA non trouvées. Le système utilisera la base de données et le générateur pédagogique autonome.");
    } else {
      console.log(`🔧 [Multiple AI] Pool IA actif: ${groqKeys.length} clé(s) GROQ, ${geminiKeys.length} clé(s) GEMINI`);
    }

    const rowsData = req.body.rowsData || req.body.rows || req.body.data || [];
    const week = req.body.week;
    if (!Array.isArray(rowsData) || rowsData.length === 0 || !week) {
      return res.status(400).json({ message: "Données invalides ou vides." });
    }

    const weekNumber = Number(week);
    const rawSection = req.body.section || 'garcons';
    const batchSection = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase()) ? String(rawSection).toLowerCase() : 'garcons';
    const sampleClass = (rowsData[0] && (rowsData[0][findKey(rowsData[0], 'Classe')] || rowsData[0].Classe)) || '';
    const batchDisplayWeekNumber = getEffectiveDisplayWeekServer(batchSection, weekNumber, req.body.displayWeek, sampleClass);
    console.log(`✅ [Multiple AI Lesson Plans] Génération de ${rowsData.length} plans pour semaine ${weekNumber} (affichage S${batchDisplayWeekNumber})`);

    const db = await connectToDatabase();
    const specialDays = await db.collection('special_days').find({
      $or: [
        { week: weekNumber },
        { week: String(weekNumber) }
      ]
    }).toArray();

    // Déterminer les enseignants distincts
    const teacherKey = findKey(rowsData[0] || {}, 'Enseignant') || 'Enseignant';
    const distinctTeachers = Array.from(new Set([
      ...(Array.isArray(req.body.teachers) ? req.body.teachers : []),
      ...rowsData.map(r => (r[teacherKey] || r.Enseignant || '').trim())
    ].filter(Boolean)));

    // Préparer toutes les lignes valides (en éliminant les jours fériés)
    const validRows = [];
    const skippedRows = [];
    
    for (let i = 0; i < rowsData.length; i++) {
      const rowData = rowsData[i];
      if (rowData && typeof rowData === 'object') {
        if (isHolidayRowServer(rowData, specialDays, weekNumber, req.body.section)) {
          const cls = rowData.Classe || rowData.classe || '';
          const jr = rowData.Jour || rowData.jour || '';
          const mat = rowData.Matière || rowData.matiere || '';
          skippedRows.push({ index: i + 1, reason: `Jour férié / chômé (${cls} - ${jr} - ${mat})` });
          console.log(`⏸️ [Multiple AI] Ligne ${i + 1} ignorée (jour férié): ${cls} - ${jr} - ${mat}`);
        } else {
          validRows.push({ index: i, rowData });
        }
      } else {
        skippedRows.push({ index: i+1, reason: 'Ligne invalide' });
      }
    }
    
    console.log(`📊 [Multiple AI] ${validRows.length} lignes valides pour ${distinctTeachers.length} enseignant(s) (${skippedRows.length} ignorées)`);
    
    if (validRows.length === 0) {
      return res.status(400).json({ 
        isHoliday: true,
        message: "Toutes les séances sélectionnées correspondent à des jours fériés ou chômés. Aucun plan de leçon n'a été généré."
      });
    }

    // Charger le modèle Word une seule fois (depuis l'URL ou modèle intégré de secours)
    let templateBuffer;
    try {
      templateBuffer = await getLessonTemplateBuffer();
    } catch (e) {
      console.error("Erreur récupération modèle:", e);
      return res.status(500).json({ message: "Impossible de récupérer ou générer le modèle de leçon." });
    }

    // Nom du ZIP :
    // Si un seul enseignant : "Plan de lecon-nom d'enseignant-semaine(numero de semaine).zip"
    let zipFilename;
    if (distinctTeachers.length === 1) {
      const teacherClean = sanitizeForFilename(distinctTeachers[0]);
      zipFilename = `Plan de lecon-${teacherClean}-semaine(${batchDisplayWeekNumber}).zip`;
    } else {
      zipFilename = `Plans_Lecons_Semaine_${batchDisplayWeekNumber}_${distinctTeachers.length || rowsData.length}_enseignants.zip`;
    }

    // Configuration du ZIP avec gestion d'erreurs
    const archive = archiver('zip', { zlib: { level: 6 } });

    archive.on('warning', (err) => {
      console.warn('[Archiver warning]:', err);
    });
    archive.on('error', (err) => {
      console.error('[Archiver error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ message: `Erreur d'archivage ZIP: ${err.message}` });
      }
    });

    const cleanAsciiFilename = zipFilename.replace(/[^\x20-\x7E]/g, '_');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${cleanAsciiFilename}"; filename*=UTF-8''${encodeURIComponent(zipFilename)}"`);
    archive.pipe(res);

    const datesNode = getSectionWeekDates(req.body.section, weekNumber);

    let successCount = 0;
    let errorCount = 0;
    let fromDbCount = 0;

    const lessonPlanCache = new Map();
    try {
      if (db) {
        // Pré-charger en lot les fiches déjà existantes dans MongoDB pour un batch ultra-rapide
        const allPossibleIds = [];
        validRows.forEach(({ rowData }, idx) => {
          const ens = rowData[findKey(rowData, 'Enseignant')] || rowData.Enseignant || '';
          const cls = rowData[findKey(rowData, 'Classe')] || rowData.Classe || '';
          const mat = rowData[findKey(rowData, 'Matière')] || rowData.Matière || '';
          const per = rowData[findKey(rowData, 'Période')] || rowData[findKey(rowData, 'Séance')] || rowData.Période || `${idx+1}`;
          const jr = rowData[findKey(rowData, 'Jour')] || rowData.Jour || '';
          if (rowData.lessonPlanId) allPossibleIds.push(rowData.lessonPlanId);
          allPossibleIds.push(`${weekNumber}_${ens}_${cls}_${mat}_${per}_${jr}`.replace(/\s+/g, '_'));
          allPossibleIds.push(`garcons_${weekNumber}_${ens}_${cls}_${mat}_${per}_${jr}`.replace(/\s+/g, '_'));
          allPossibleIds.push(`filles_${weekNumber}_${ens}_${cls}_${mat}_${per}_${jr}`.replace(/\s+/g, '_'));
          allPossibleIds.push(`primaire_${weekNumber}_${ens}_${cls}_${mat}_${per}_${jr}`.replace(/\s+/g, '_'));
          allPossibleIds.push(`maternelle_${weekNumber}_${ens}_${cls}_${mat}_${per}_${jr}`.replace(/\s+/g, '_'));
        });

        const existingPlans = await db.collection('lessonPlans').find({
          $or: [
            { _id: { $in: allPossibleIds } },
            { week: weekNumber }
          ]
        }).toArray();

        existingPlans.forEach(p => {
          if (p._id) lessonPlanCache.set(String(p._id), p);
          const key = `${p.week}_${String(p.enseignant||'').trim().toLowerCase()}_${String(p.classe||'').trim().toLowerCase()}_${String(p.matiere||'').trim().toLowerCase()}_${String(p.periode||'').trim().toLowerCase()}`;
          lessonPlanCache.set(key, p);
        });
        console.log(`📦 [Batch Lesson Plans] ${lessonPlanCache.size} fiches existantes trouvées en cache DB.`);
      }
    } catch (dbInitErr) {
      console.warn("⚠️ Impossible de se connecter à MongoDB lors du batch:", dbInitErr.message);
    }

    const usedZipEntries = new Set();
    const getUniqueZipEntry = (name) => {
      let candidate = name;
      let counter = 2;
      while (usedZipEntries.has(candidate.toLowerCase())) {
        const dotIdx = name.lastIndexOf('.');
        if (dotIdx !== -1) {
          candidate = `${name.substring(0, dotIdx)}_${counter}${name.substring(dotIdx)}`;
        } else {
          candidate = `${name}_${counter}`;
        }
        counter++;
      }
      usedZipEntries.add(candidate.toLowerCase());
      return candidate;
    };

    // Générer chaque plan de leçon
    for (let i = 0; i < validRows.length; i++) {
      const { index: originalIndex, rowData } = validRows[i];
      let docBuffer = null;
      let fromDb = false;
      
      // Extraire données
      const enseignant = rowData[findKey(rowData, 'Enseignant')] || rowData.Enseignant || 'Enseignant';
      const classe = rowData[findKey(rowData, 'Classe')] || rowData.Classe || 'Classe';
      const matiere = rowData[findKey(rowData, 'Matière')] || rowData.Matière || 'Matière';
      let lecon = rowData[findKey(rowData, 'Leçon')] || rowData.Leçon || '';
      const jour = rowData[findKey(rowData, 'Jour')] || rowData.Jour || '';
      const seance = rowData[findKey(rowData, 'Période')] || rowData[findKey(rowData, 'Séance')] || rowData.Période || `${i+1}`;
      const support = rowData[findKey(rowData, 'Support')] || rowData['Support / Matériel'] || 'Non spécifié';
      const travaux = rowData[findKey(rowData, 'Travaux de classe')] || rowData[findKey(rowData, 'Travaux')] || 'Non spécifié';
      const devoirsPrevus = rowData[findKey(rowData, 'Devoirs')] || rowData['Devoirs prévus'] || 'Non spécifié';

      if (!lecon || lecon.trim().length < 2 || lecon.trim() === '-' || lecon.trim().toLowerCase() === 'aucun') {
        lecon = matiere ? `Séance de ${matiere} - ${classe}` : `Séance pédagogique (${classe})`;
      }

      const rowDisplayWeek = getEffectiveDisplayWeekServer(rowData._section || batchSection, weekNumber, req.body.displayWeek, classe);
      const docFilename = `${sanitizeForFilename(matiere)}_${sanitizeForFilename(classe)}_S${rowDisplayWeek}_P${sanitizeForFilename(seance)}_${sanitizeForFilename(enseignant)}.docx`;
      // Organiser en sous-dossiers par enseignant si plusieurs enseignants dans l'archive
      const rawZipEntryName = distinctTeachers.length > 1 
        ? `${sanitizeForFilename(enseignant)}/${docFilename}` 
        : docFilename;
      const zipEntryName = getUniqueZipEntry(rawZipEntryName);

      try {
        // 1. Tenter de récupérer depuis le cache MongoDB pré-chargé
        const possibleIds = [
          rowData.lessonPlanId,
          `${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_'),
          `garcons_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_'),
          `filles_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_'),
          `primaire_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_'),
          `maternelle_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_')
        ].filter(Boolean);

        let cachedPlan = null;
        for (const pid of possibleIds) {
          if (lessonPlanCache.has(pid)) {
            cachedPlan = lessonPlanCache.get(pid);
            break;
          }
        }
        if (!cachedPlan) {
          const matchKey = `${weekNumber}_${String(enseignant).trim().toLowerCase()}_${String(classe).trim().toLowerCase()}_${String(matiere).trim().toLowerCase()}_${String(seance).trim().toLowerCase()}`;
          if (lessonPlanCache.has(matchKey)) {
            cachedPlan = lessonPlanCache.get(matchKey);
          }
        }

        let isCacheMatching = false;
        if (cachedPlan && cachedPlan.fileBuffer && !req.body.forceRegenerate) {
          const curLec = String(lecon || '').trim().toLowerCase();
          const cachedLec = String(cachedPlan.rowData?.[findKey(cachedPlan.rowData, 'Leçon')] || cachedPlan.rowData?.Leçon || cachedPlan.lecon || '').trim().toLowerCase();
          if (curLec && cachedLec && curLec === cachedLec) {
            isCacheMatching = true;
          }
        }

        if (isCacheMatching) {
          const rawBuf = cachedPlan.fileBuffer;
          let b = Buffer.isBuffer(rawBuf) ? rawBuf : null;
          if (!b && rawBuf && typeof rawBuf.value === 'function') b = rawBuf.value(true);
          if (!b && rawBuf && rawBuf.buffer) b = Buffer.isBuffer(rawBuf.buffer) ? rawBuf.buffer : Buffer.from(rawBuf.buffer);
          if (!b && rawBuf) b = Buffer.from(rawBuf);

          if (b && b.length > 200) {
            docBuffer = b;
            fromDb = true;
            fromDbCount++;
          }
        }

        // 2. Si pas en base ou leçon modifiée, générer via IA ou repli pédagogique
        if (!docBuffer) {
          // Date formatée
          let formattedDate = "";
          if (jour && datesNode?.start) {
            const weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
            if (!isNaN(weekStartDateNode.getTime())) {
              const dayName = extractDayNameFromString(jour);
              if (dayName) {
                const dateOfDay = getDateForDayNameNode(weekStartDateNode, dayName);
                if (dateOfDay) formattedDate = formatDateFrenchNode(dateOfDay);
              }
            }
          }

          // Prompt selon la langue de la leçon
          const jsonStructure = `{"TitreUnite":"un titre d'unité pertinent pour la leçon","Methodes":"liste des méthodes d'enseignement","Outils":"liste des outils de travail","Objectifs":"une liste concise des objectifs d'apprentissage (compétences, connaissances), séparés par des sauts de ligne (\\\\n). Commence chaque objectif par un tiret (-).","etapes":[{"phase":"Introduction","duree":"5 min","activite":"Description de l'activité d'introduction pour l'enseignant et les élèves."},{"phase":"Activité Principale","duree":"25 min","activite":"Description de l'activité principale, en intégrant les 'travaux de classe' et le 'support' si possible."},{"phase":"Synthèse","duree":"10 min","activite":"Description de l'activité de conclusion et de vérification des acquis."},{"phase":"Clôture","duree":"5 min","activite":"Résumé rapide et annonce des devoirs."}],"Ressources":"les ressources spécifiques à utiliser.","Devoirs":"une suggestion de devoirs.","DiffLents":"une suggestion pour aider les apprenants en difficulté.","DiffTresPerf":"une suggestion pour stimuler les apprenants très performants.","DiffTous":"une suggestion de différenciation pour toute la classe."}`;

          const lessonLang = detectLessonLanguage(enseignant, matiere, lecon, travaux);
          let prompt;
          if (lessonLang === 'en') {
            prompt = `Return ONLY valid JSON. No markdown, no code fences, no commentary.\n\nCRITICAL MANDATORY INSTRUCTION: You MUST strictly and faithfully generate the lesson plan specifically for the requested Subject: [${matiere}], Class: [${classe}], and Lesson Topic: [${lecon}].\n\n- Subject: ${matiere}, Class: ${classe}, Lesson Topic: ${lecon}\n- Planned Classwork: ${travaux}\n- Mentioned Support/Materials: ${support}\n- Planned Homework: ${devoirsPrevus}\n\nSTRICT PEDAGOGICAL COMPLIANCE RULES:\n1. The unit title, learning objectives, methods, tools, and ALL lesson stages MUST FOCUS DIRECTLY AND EXCLUSIVELY on this specific lesson topic: [${lecon}].\n2. Explicitly integrate into the main activity the planned classwork [${travaux}] and support materials [${support}].\n3. The homework must align with [${devoirsPrevus}] and "${lecon}".\n4. DO NOT invent, substitute, or drift to any other topic.\n\nUse the following JSON structure with professional, concrete values in English (keys exactly as specified):\n${jsonStructure}`;
          } else if (lessonLang === 'ar') {
            prompt = `أعد فقط JSON صالحًا. بدون Markdown أو أسوار كود أو تعليقات.\n\nتعليمات أساسية وإلزامية قطعية: يجب عليك بناء وتصميم كامل خطة الدرس لعنوان وموضوع الدرس المُدخل تحديداً من قبل المعلم: [${lecon}].\n\n- المادة: ${matiere}، الفصل: ${classe}، الموضوع: ${lecon}\n- أعمال الصف المخطط لها: ${travaux}\n- الدعم/المواد: ${support}\n- الواجبات المخطط لها: ${devoirsPrevus}\n\nقواعد بيداغوجية إلزامية صارمة:\n1. يجب أن تدور جميع الأهداف التعليمية، عنوان الوحدة، الوسائل، ومراحل سير الدرس حصراً ومباشرة حول هذا الدرس تحديداً: [${lecon}].\n2. ادمج صراحة في النشاط الرئيسي أعمال الصف: [${travaux}] والسند: [${support}].\n3. يجب أن تتوافق الواجبات بدقة مع: [${devoirsPrevus}] وموضوع الدرس [${lecon}].\n4. يُمنع منعاً باتاً استبدال هذا الموضوع أو توليد درس مختلف أو عام.\n\nاستخدم البنية التالية بالقيم المهنية والملموسة (المفاتيح كما هي بالإنجليزية):\n${jsonStructure}`;
          } else {
            prompt = `Renvoie UNIQUEMENT du JSON valide. Pas de markdown, pas de blocs de code, pas de commentaire.\n\nINSTRUCTION FONDAMENTALE ET ABSOLUE : Vous DEVEZ impérativement et fidèlement concevoir l'intégralité de la fiche de préparation pour le Thème de leçon EXACTEMENT saisi : « ${lecon} », pour la matière « ${matiere} » et la classe « ${classe} ».\n\n- Matière : ${matiere}, Classe : ${classe}, Thème : ${lecon}\n- Travaux de classe : ${travaux}\n- Support/Matériel : ${support}\n- Devoirs prévus : ${devoirsPrevus}\n\nRÈGLES PÉDAGOGIQUES STRICTES DE CONFORMITÉ :\n1. Le titre de l'unité, les objectifs d'apprentissage, les méthodes, les outils, et toutes les étapes du déroulement DOIVENT TOUS porter DIRECTEMENT et EXCLUSIVEMENT sur la leçon « ${lecon} ».\n2. Vous devez intégrer explicitement dans l'activité principale les travaux de classe : « ${travaux} » et le support : « ${support} ».\n3. Les devoirs doivent être directement alignés avec « ${devoirsPrevus} » et la leçon « ${lecon} ».\n4. Interdiction formelle et absolue de changer de thème ou de dériver vers un autre sujet.\n\nUtilise la structure JSON suivante (valeurs concrètes et professionnelles ; clés strictement identiques) :\n${jsonStructure}`;
          }

          let jsonData = null;
          // Pour les lots importants (> 6 fiches), limiter le temps d'appel IA à 4s max pour garantir la fluidité
          if ((groqKeys.length > 0 || geminiKeys.length > 0) && validRows.length <= 15) {
            try {
              const aiPromise = callAiWithKeyRotation(prompt, `Batch Lesson #${i+1}/${validRows.length} (${enseignant})`);
              const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Délai IA dépassé')), 4000));
              const { content: rawContent } = await Promise.race([aiPromise, timeoutPromise]);
              const cleanedJson = rawContent.replace(/```json\n?|```\n?/g, '').trim();
              jsonData = JSON.parse(cleanedJson);
              if (!jsonData.TitreUnite && !jsonData.Objectifs && !jsonData.etapes) {
                throw new Error('Champs essentiels manquants');
              }
            } catch (aiErr) {
              jsonData = generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus);
            }
          } else {
            jsonData = generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus);
          }

          // Générer le document Word
          const zip = new PizZip(templateBuffer);
          const doc = new Docxtemplater(zip, { paragraphLoop: true, nullGetter: () => "" });

          const minutageString = (jsonData.etapes || []).map(e =>
            `${e.phase || ""} (${e.duree || ""}):\n${e.activite || ""}`
          ).join('\n\n');

          const templateData = {
            TitreUnite: jsonData.TitreUnite || "",
            Methodes: jsonData.Methodes || "",
            Outils: jsonData.Outils || "",
            Objectifs: jsonData.Objectifs || "",
            Ressources: jsonData.Ressources || "",
            Devoirs: jsonData.Devoirs || "",
            DiffLents: jsonData.DiffLents || "",
            DiffTresPerf: jsonData.DiffTresPerf || "",
            DiffTous: jsonData.DiffTous || "",
            Semaine: rowDisplayWeek,
            semaine: rowDisplayWeek,
            Jour: jour,
            Classe: classe,
            Matiere: matiere,
            Lecon: lecon,
            Seance: seance,
            NomEnseignant: enseignant,
            Date: formattedDate,
            Deroulement: minutageString,
            Contenu: minutageString,
            Minutage: minutageString,
          };

          doc.render(templateData);
          docBuffer = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });

          // Sauvegarde asynchrone dans MongoDB
          if (db) {
            const lessonPlanId = `${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_');
            db.collection('lessonPlans').updateOne(
              { _id: lessonPlanId },
              {
                $set: {
                  week: weekNumber,
                  enseignant,
                  classe,
                  matiere,
                  periode: seance,
                  jour,
                  filename: docFilename,
                  fileBuffer: docBuffer,
                  aiData: jsonData,
                  createdAt: new Date(),
                  rowData
                }
              },
              { upsert: true }
            ).catch(saveErr => console.warn('Sauvegarde async MongoDB ignorée:', saveErr.message));
          }
        }

        // Ajouter au ZIP
        archive.append(docBuffer, { name: zipEntryName });
        successCount++;

      } catch (error) {
        const classe = rowData[findKey(rowData, 'Classe')] || 'Unknown';
        const matiere = rowData[findKey(rowData, 'Matière')] || 'Unknown';
        const enseignant = rowData[findKey(rowData, 'Enseignant')] || 'Unknown';
        const lecon = rowData[findKey(rowData, 'Leçon')] || 'VIDE';
        
        console.error(`❌ Erreur pour ligne ${i+1}:`, {
          error: error.message,
          stack: error.stack,
          classe,
          matiere,
          enseignant,
          lecon: lecon.substring(0, 50) // Premiers 50 caractères
        });
        errorCount++;
        
        // Ajouter un fichier texte d'erreur DÉTAILLÉ dans le ZIP
        const errorFilename = `ERREUR_${String(i+1).padStart(2, '0')}_${sanitizeForFilename(classe)}_${sanitizeForFilename(matiere)}.txt`;
        const errorContent = `❌ ERREUR DE GÉNÉRATION - PLAN DE LEÇON IA

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📍 INFORMATIONS DE LA LIGNE
  Ligne valide    : ${i+1}/${validRows.length}
  Ligne originale : ${originalIndex+1}/${rowsData.length}
  
👤 ENSEIGNANT     : ${enseignant}
📚 CLASSE         : ${classe}
📖 MATIÈRE        : ${matiere}

📝 LEÇON (premiers 300 caractères) :
${lecon.substring(0, 300)}${lecon.length > 300 ? '...' : ''}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

⚠️  ERREUR DÉTECTÉE :
${error.message}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

🔍 STACK TRACE COMPLET :
${error.stack}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📋 DONNÉES COMPLÈTES DE LA LIGNE :
${JSON.stringify(rowData, null, 2)}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

💡 SOLUTIONS POSSIBLES :
1. Vérifier que la clé API (GROQ ou GEMINI) est valide
2. Vérifier que le quota API n'est pas dépassé
3. Vérifier que la leçon contient suffisamment d'information
4. Réessayer la génération plus tard si c'est un problème de quota
5. Contacter le support si l'erreur persiste

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Date: ${new Date().toISOString()}
Provider IA: ${USE_GROQ ? 'GROQ (llama-3.3-70b-versatile)' : 'GEMINI'}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
        archive.append(Buffer.from(errorContent, 'utf-8'), { name: errorFilename });
      }
    }

    console.log(`📊 [Multiple AI] Résultat: ${successCount} succès, ${errorCount} erreurs`);
    
    // Ajouter un fichier récapitulatif final
    const summaryContent = `📊 RÉCAPITULATIF DE GÉNÉRATION - PLANS DE LEÇON IA
    
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📅 Date de génération : ${new Date().toLocaleString('fr-FR')}
📦 Semaine            : ${week}
🔧 Provider IA        : ${USE_GROQ ? 'GROQ (llama-3.3-70b-versatile)' : 'GEMINI (gemini-3.8-flash)'}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📈 STATISTIQUES :
  Lignes totales reçues  : ${rowsData.length}
  Lignes valides         : ${validRows.length}
  Lignes ignorées        : ${skippedRows.length} (leçons vides)
  
  ✅ Succès              : ${successCount}
  ❌ Erreurs             : ${errorCount}
  
  📊 Taux de réussite    : ${validRows.length > 0 ? Math.round((successCount / validRows.length) * 100) : 0}%

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${errorCount > 0 ? `⚠️  ATTENTION : ${errorCount} erreur(s) détectée(s)
Consultez les fichiers ERREUR_XX_*.txt pour plus de détails.

💡 CAUSES POSSIBLES DES ERREURS :
- Quota API dépassé (429)
- Problème de connexion réseau
- Format de réponse invalide de l'IA
- Données de leçon insuffisantes

🔑 SOLUTION : Configurer GROQ_API_KEY sur Vercel
GROQ offre un quota gratuit plus généreux que GEMINI.
Instructions : Voir README.md du projet
` : '🎉 Toutes les générations ont réussi !'}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📁 CONTENU DU ZIP :
${skippedRows.length > 0 ? `  - 00_LIGNES_IGNOREES.txt (${skippedRows.length} lignes)\n` : ''}  - ${successCount} fichier(s) .docx (plans générés)
${errorCount > 0 ? `  - ${errorCount} fichier(s) ERREUR_*.txt (détails des erreurs)\n` : ''}  - 99_RECAPITULATIF.txt (ce fichier)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Généré par le système de gestion des plans hebdomadaires
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    archive.append(Buffer.from(summaryContent, 'utf-8'), { name: '99_RECAPITULATIF.txt' });
    
    archive.finalize();

  } catch (error) {
    console.error('❌ Erreur serveur /generate-multiple-ai-lesson-plans:', error);
    if (!res.headersSent) {
      res.status(500).json({ message: `Erreur interne: ${error.message}` });
    }
  }
});

// Alias pour compatibilité avec /generate-weekly-lesson-plans
app.post('/api/generate-weekly-lesson-plans', async (req, res) => {
  req.body.rowsData = req.body.rowsData || req.body.data || req.body.rows || [];
  return app._router.handle(req, res, () => {});
});

// ============================================================================
// EXPORT HTML IMPRIMABLE A4 DES PLANS DE LEÇONS (1 SEUL FICHIER HTML / ENSEIGNANT)
// Conserve exactement le design du plan de leçon Word + en-tête officiel Drive
// ============================================================================
app.post('/api/generate-lesson-plans-html', async (req, res) => {
  try {
    const rowsData = req.body.rowsData || req.body.rows || req.body.data || [];
    const week = req.body.week;
    if (!Array.isArray(rowsData) || rowsData.length === 0 || !week) {
      return res.status(400).json({ message: "Données invalides ou vides." });
    }
    if (rowsData.length > 500) {
      return res.status(400).json({ message: "Trop de lignes demandées simultanément (maximum 500)." });
    }

    const weekNumber = Number(week);
    if (isNaN(weekNumber) || weekNumber < 1 || weekNumber > 52) {
      return res.status(400).json({ message: "Numéro de semaine invalide." });
    }

    const rawSection = req.body.section || 'garcons';
    const batchSection = ['garcons', 'filles', 'primaire', 'maternelle'].includes(String(rawSection).toLowerCase())
      ? String(rawSection).toLowerCase()
      : 'garcons';
    const sectionLabels = {
      garcons: 'Section Garçons',
      filles: 'Section Filles',
      primaire: 'Section Primaire',
      maternelle: 'Section Maternelle'
    };

    const sampleClass = (rowsData[0] && (rowsData[0][findKey(rowsData[0], 'Classe')] || rowsData[0].Classe)) || '';
    const batchDisplayWeekNumber = getEffectiveDisplayWeekServer(batchSection, weekNumber, req.body.displayWeek, sampleClass);

    const db = await connectToDatabase();
    const [specialDays, headerImageUri, templateBuffer] = await Promise.all([
      db.collection('special_days').find({
        $or: [{ week: weekNumber }, { week: String(weekNumber) }]
      }).toArray(),
      getOfficialLessonHeaderDataUri(),
      getLessonTemplateBuffer().catch(() => null)
    ]);

    const hasCustomWordTemplate = Boolean(_lessonTemplateCache && _lessonTemplateCache.isCustom && templateBuffer);

    // Filtrer les lignes valides (hors jours fériés)
    const validRows = [];
    for (let i = 0; i < rowsData.length; i++) {
      const rowData = rowsData[i];
      if (!rowData || typeof rowData !== 'object') continue;
      if (isHolidayRowServer(rowData, specialDays, weekNumber, batchSection)) continue;
      validRows.push(rowData);
    }

    if (validRows.length === 0) {
      return res.status(400).json({
        isHoliday: true,
        message: "Toutes les séances sélectionnées correspondent à des jours fériés ou chômés."
      });
    }

    // Pré-charger les fiches existantes en MongoDB pour réutiliser leur contenu / modèle Word
    const lessonPlanCache = new Map();
    try {
      const existingPlans = await db.collection('lessonPlans').find({ week: weekNumber }).toArray();
      existingPlans.forEach(p => {
        if (p._id) lessonPlanCache.set(String(p._id), p);
        const key = `${p.week}_${String(p.enseignant || '').trim().toLowerCase()}_${String(p.classe || '').trim().toLowerCase()}_${String(p.matiere || '').trim().toLowerCase()}_${String(p.periode || '').trim().toLowerCase()}`;
        lessonPlanCache.set(key, p);
      });
    } catch (e) {}

    const groqKeys = getAllGroqApiKeys();
    const geminiKeys = getAllGeminiApiKeys();
    const datesNode = getSectionWeekDates(batchSection, weekNumber);
    const daySortOrder = { dimanche: 1, lundi: 2, mardi: 3, mercredi: 4, jeudi: 5, vendredi: 6, samedi: 7 };

    // Regrouper par enseignant (un seul HTML par enseignant pour toute sa semaine)
    const teacherGroups = new Map();

    for (let i = 0; i < validRows.length; i++) {
      const rowData = validRows[i];
      const enseignant = String(rowData[findKey(rowData, 'Enseignant')] || rowData.Enseignant || 'Enseignant').trim();
      const classe = String(rowData[findKey(rowData, 'Classe')] || rowData.Classe || 'Classe').trim();
      const matiere = String(rowData[findKey(rowData, 'Matière')] || rowData.Matière || 'Matière').trim();
      let lecon = String(rowData[findKey(rowData, 'Leçon')] || rowData.Leçon || '').trim();
      const jour = String(rowData[findKey(rowData, 'Jour')] || rowData.Jour || '').trim();
      const seance = String(rowData[findKey(rowData, 'Période')] || rowData[findKey(rowData, 'Séance')] || rowData.Période || `${i + 1}`).trim();
      const support = String(rowData[findKey(rowData, 'Support')] || rowData['Support / Matériel'] || 'Non spécifié').trim();
      const travaux = String(rowData[findKey(rowData, 'Travaux de classe')] || rowData[findKey(rowData, 'Travaux')] || 'Non spécifié').trim();
      const devoirsPrevus = String(rowData[findKey(rowData, 'Devoirs')] || rowData['Devoirs prévus'] || 'Non spécifié').trim();

      if (!lecon || lecon.length < 2 || lecon === '-' || lecon.toLowerCase() === 'aucun') {
        lecon = matiere ? `Séance de ${matiere} - ${classe}` : `Séance pédagogique (${classe})`;
      }

      const rowDisplayWeek = getEffectiveDisplayWeekServer(rowData._section || batchSection, weekNumber, req.body.displayWeek, classe);

      let formattedDate = '';
      if (jour && datesNode?.start) {
        const weekStartDateNode = new Date(datesNode.start + 'T00:00:00Z');
        if (!isNaN(weekStartDateNode.getTime())) {
          const dayName = extractDayNameFromString(jour);
          if (dayName) {
            const dateOfDay = getDateForDayNameNode(weekStartDateNode, dayName);
            if (dateOfDay) formattedDate = formatDateFrenchNode(dateOfDay);
          }
        }
      }

      // Chercher une fiche existante en cache DB
      const possibleIds = [
        rowData.lessonPlanId,
        `${batchSection}_${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_'),
        `${weekNumber}_${enseignant}_${classe}_${matiere}_${seance}_${jour}`.replace(/\s+/g, '_')
      ].filter(Boolean);

      let cachedPlan = null;
      for (const pid of possibleIds) {
        if (lessonPlanCache.has(pid)) {
          cachedPlan = lessonPlanCache.get(pid);
          break;
        }
      }
      if (!cachedPlan) {
        const matchKey = `${weekNumber}_${enseignant.toLowerCase()}_${classe.toLowerCase()}_${matiere.toLowerCase()}_${seance.toLowerCase()}`;
        if (lessonPlanCache.has(matchKey)) cachedPlan = lessonPlanCache.get(matchKey);
      }

      let docxBuffer = null;
      let jsonData = null;

      if (cachedPlan && !req.body.forceRegenerate) {
        const cachedLec = String(cachedPlan.rowData?.[findKey(cachedPlan.rowData, 'Leçon')] || cachedPlan.rowData?.Leçon || cachedPlan.lecon || '').trim().toLowerCase();
        if (cachedLec && cachedLec === lecon.toLowerCase()) {
          if (cachedPlan.aiData && typeof cachedPlan.aiData === 'object') {
            jsonData = cachedPlan.aiData;
          }
          if (cachedPlan.fileBuffer) {
            const rawBuf = cachedPlan.fileBuffer;
            let b = Buffer.isBuffer(rawBuf) ? rawBuf : null;
            if (!b && rawBuf && typeof rawBuf.value === 'function') b = rawBuf.value(true);
            if (!b && rawBuf && rawBuf.buffer) b = Buffer.isBuffer(rawBuf.buffer) ? rawBuf.buffer : Buffer.from(rawBuf.buffer);
            if (!b && rawBuf) b = Buffer.from(rawBuf);
            if (b && b.length > 200) docxBuffer = b;
          }
        }
      }

      if (!jsonData && !docxBuffer) {
        if ((groqKeys.length > 0 || geminiKeys.length > 0) && validRows.length <= 12) {
          const jsonStructure = `{"TitreUnite":"un titre d'unité pertinent pour la leçon","Methodes":"liste des méthodes d'enseignement","Outils":"liste des outils de travail","Objectifs":"une liste concise des objectifs d'apprentissage (compétences, connaissances), séparés par des sauts de ligne (\\\\n). Commence chaque objectif par un tiret (-).","etapes":[{"phase":"Introduction","duree":"5 min","activite":"Description de l'activité d'introduction."},{"phase":"Activité Principale","duree":"25 min","activite":"Description de l'activité principale intégrant les travaux de classe et le support."},{"phase":"Synthèse","duree":"10 min","activite":"Vérification des acquis et synthèse."},{"phase":"Clôture","duree":"5 min","activite":"Résumé rapide et annonce des devoirs."}],"Ressources":"ressources spécifiques.","Devoirs":"devoirs prévus.","DiffLents":"aide apprenants en difficulté.","DiffTresPerf":"défi apprenants performants.","DiffTous":"différenciation classe entière."}`;
          const lessonLang = detectLessonLanguage(enseignant, matiere, lecon, travaux);
          const prompt = lessonLang === 'ar'
            ? `أعد فقط JSON صالحًا بدون Markdown لدرس: [${lecon}]، المادة: ${matiere}، الفصل: ${classe}، أعمال الصف: ${travaux}، السند: ${support}، الواجبات: ${devoirsPrevus}.\n${jsonStructure}`
            : lessonLang === 'en'
            ? `Return ONLY valid JSON with no markdown for Subject: ${matiere}, Class: ${classe}, Lesson: [${lecon}], Classwork: ${travaux}, Support: ${support}, Homework: ${devoirsPrevus}.\n${jsonStructure}`
            : `Renvoie UNIQUEMENT du JSON valide sans markdown pour Matière : ${matiere}, Classe : ${classe}, Leçon : « ${lecon} », Travaux : ${travaux}, Support : ${support}, Devoirs : ${devoirsPrevus}.\n${jsonStructure}`;
          try {
            const aiPromise = callAiWithKeyRotation(prompt, `HTML Lesson #${i + 1}/${validRows.length} (${enseignant})`);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Délai IA dépassé')), 4000));
            const { content: rawContent } = await Promise.race([aiPromise, timeoutPromise]);
            const cleanedJson = rawContent.replace(/```json\n?|```\n?/g, '').trim();
            const parsed = JSON.parse(cleanedJson);
            if (parsed && (parsed.TitreUnite || parsed.Objectifs || parsed.etapes)) {
              jsonData = parsed;
            }
          } catch (aiErr) {
            jsonData = null;
          }
        }
        if (!jsonData) {
          jsonData = generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus);
        }
      }

      if (!jsonData) {
        jsonData = generatePedagogicalFallbackData(matiere, classe, lecon, enseignant, travaux, support, devoirsPrevus);
      }

      const minutageString = Array.isArray(jsonData.etapes)
        ? jsonData.etapes.map(e => `${e.phase || ''} (${e.duree || ''})`).join('\n')
        : '';
      const contenuString = Array.isArray(jsonData.etapes)
        ? jsonData.etapes.map(e => `▶ ${e.phase || ''} (${e.duree || ''}):\n${e.activite || ''}`).join('\n\n')
        : '';

      const lessonItem = {
        TitreUnite: jsonData.TitreUnite || '',
        Methodes: jsonData.Methodes || '',
        Outils: jsonData.Outils || '',
        Objectifs: jsonData.Objectifs || '',
        etapes: Array.isArray(jsonData.etapes) ? jsonData.etapes : [],
        Ressources: jsonData.Ressources || '',
        Devoirs: jsonData.Devoirs || devoirsPrevus,
        DiffLents: jsonData.DiffLents || '',
        DiffTresPerf: jsonData.DiffTresPerf || '',
        DiffTous: jsonData.DiffTous || '',
        Semaine: rowDisplayWeek,
        semaine: rowDisplayWeek,
        Jour: jour,
        Classe: classe,
        Matiere: matiere,
        Lecon: lecon,
        Seance: seance,
        NomEnseignant: enseignant,
        Date: formattedDate,
        Deroulement: minutageString,
        Contenu: contenuString,
        Minutage: minutageString,
        docxBuffer: null
      };

      // Si un modèle Word personnalisé (LESSON_TEMPLATE_URL) est actif et pas encore de docxBuffer, le rendre pour préserver 100% sa structure Word !
      if (!docxBuffer && hasCustomWordTemplate && templateBuffer) {
        try {
          const zip = new PizZip(templateBuffer);
          const doc = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true, nullGetter: () => '' });
          doc.render(lessonItem);
          docxBuffer = doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
        } catch (tplErr) {
          docxBuffer = null;
        }
      }
      lessonItem.docxBuffer = docxBuffer;

      const dayClean = String(extractDayNameFromString(jour) || jour).toLowerCase().trim();
      const dayRank = daySortOrder[dayClean] || 99;
      const periodMatch = seance.match(/\d+/);
      const periodRank = periodMatch ? parseInt(periodMatch[0], 10) : 99;
      lessonItem._sortDay = dayRank;
      lessonItem._sortPeriod = periodRank;

      const teacherKeyNorm = enseignant.toLowerCase();
      if (!teacherGroups.has(teacherKeyNorm)) {
        teacherGroups.set(teacherKeyNorm, { teacherName: enseignant, lessons: [] });
      }
      teacherGroups.get(teacherKeyNorm).lessons.push(lessonItem);
    }

    // Trier les fiches de chaque enseignant chronologiquement (Jour -> Période -> Classe)
    for (const group of teacherGroups.values()) {
      group.lessons.sort((a, b) => {
        if (a._sortDay !== b._sortDay) return a._sortDay - b._sortDay;
        if (a._sortPeriod !== b._sortPeriod) return a._sortPeriod - b._sortPeriod;
        return String(a.Classe || '').localeCompare(String(b.Classe || ''), 'fr');
      });
    }

    const groupsList = Array.from(teacherGroups.values());

    // Cas 1 : Un seul enseignant -> téléchargement direct d'UN SEUL fichier .html imprimable A4
    if (groupsList.length === 1) {
      const grp = groupsList[0];
      const htmlContent = buildTeacherWeeklyLessonPlansHtml({
        teacherName: grp.teacherName,
        weekDisplay: batchDisplayWeekNumber,
        sectionLabel: sectionLabels[batchSection] || batchSection,
        lessons: grp.lessons,
        headerImageUri
      });
      const teacherClean = sanitizeForFilename(grp.teacherName || 'Enseignant');
      const htmlFilename = `Plan_de_lecon-${teacherClean}-semaine(${batchDisplayWeekNumber}).html`;
      const asciiName = htmlFilename.replace(/[^\x20-\x7E]/g, '_');

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(htmlFilename)}`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      return res.send(htmlContent);
    }

    // Cas 2 : Plusieurs enseignants -> archive ZIP contenant UN fichier .html imprimable A4 PAR ENSEIGNANT
    const zipFilename = `Plans_Lecons_HTML_A4_Semaine_${batchDisplayWeekNumber}_${groupsList.length}_enseignants.zip`;
    const cleanAsciiZip = zipFilename.replace(/[^\x20-\x7E]/g, '_');

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => {
      console.error('[HTML Lesson Plans ZIP error]:', err);
      if (!res.headersSent) {
        res.status(500).json({ message: `Erreur archivage HTML: ${err.message}` });
      }
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${cleanAsciiZip}"; filename*=UTF-8''${encodeURIComponent(zipFilename)}`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    archive.pipe(res);

    const usedNames = new Set();
    for (const grp of groupsList) {
      const htmlContent = buildTeacherWeeklyLessonPlansHtml({
        teacherName: grp.teacherName,
        weekDisplay: batchDisplayWeekNumber,
        sectionLabel: sectionLabels[batchSection] || batchSection,
        lessons: grp.lessons,
        headerImageUri
      });
      const teacherClean = sanitizeForFilename(grp.teacherName || 'Enseignant');
      let entryName = `Plan_de_lecon-${teacherClean}-semaine(${batchDisplayWeekNumber}).html`;
      let counter = 2;
      while (usedNames.has(entryName.toLowerCase())) {
        entryName = `Plan_de_lecon-${teacherClean}_${counter}-semaine(${batchDisplayWeekNumber}).html`;
        counter++;
      }
      usedNames.add(entryName.toLowerCase());
      archive.append(Buffer.from(htmlContent, 'utf8'), { name: entryName });
    }

    archive.finalize();
  } catch (error) {
    console.error('❌ Erreur serveur /api/generate-lesson-plans-html:', error);
    if (!res.headersSent) {
      res.status(500).json({ message: `Erreur lors de la génération HTML des plans de leçon: ${error.message}` });
    }
  }
});

// Télécharger un plan de leçon depuis MongoDB
app.get('/api/download-lesson-plan/:lessonPlanId', async (req, res) => {
  try {
    const { lessonPlanId } = req.params;
    console.log(`📥 [Download Lesson Plan] Téléchargement: ${lessonPlanId}`);
    
    const db = await connectToDatabase();
    let lessonPlan = await db.collection('lessonPlans').findOne({ _id: lessonPlanId });
    if (!lessonPlan) {
      // Recherche souple si l'ID a ou non le préfixe de section
      const strippedId = lessonPlanId.replace(/^(garcons|filles|primaire|maternelle)_/, '');
      lessonPlan = await db.collection('lessonPlans').findOne({
        $or: [
          { _id: strippedId },
          { _id: { $regex: strippedId.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '$', $options: 'i' } }
        ]
      });
    }
    
    if (!lessonPlan) {
      return res.status(404).json({ message: 'Plan de leçon introuvable.' });
    }
    
    const fileData = lessonPlan.fileBuffer;
    let bufToSend;
    if (Buffer.isBuffer(fileData)) {
      bufToSend = fileData;
    } else if (fileData && typeof fileData.value === 'function') {
      bufToSend = fileData.value(true);
    } else if (fileData && fileData.buffer) {
      bufToSend = Buffer.isBuffer(fileData.buffer) ? fileData.buffer : Buffer.from(fileData.buffer);
    } else if (fileData) {
      bufToSend = Buffer.from(fileData);
    }

    if (!bufToSend || bufToSend.length < 100) {
      console.warn(`⚠️ [Download Lesson Plan] Fichier corrompu ou vide (${bufToSend ? bufToSend.length : 0} octets) pour: ${lessonPlanId}`);
      return res.status(404).json({ message: 'Contenu du fichier invalide ou manquant.' });
    }

    res.setHeader('Content-Disposition', `attachment; filename="${lessonPlan.filename || 'plan_de_lecon.docx'}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.send(bufToSend);
    
    console.log(`✅ [Download Lesson Plan] Envoyé: ${lessonPlan.filename}`);

    // Supprimer immédiatement le plan de leçon de la base de données pour libérer l'espace disque
    try {
      await db.collection('lessonPlans').deleteOne({ _id: lessonPlan._id });
      if (typeof db.saveToDisk === 'function') db.saveToDisk();
      console.log(`🗑️ [Libération Espace] Plan de leçon ${lessonPlan._id} supprimé de la base de données après téléchargement sur disque local.`);
    } catch (delErr) {
      console.warn('⚠️ Erreur suppression plan de leçon après téléchargement:', delErr.message);
    }
    
  } catch (error) {
    console.error('❌ Erreur téléchargement plan de leçon:', error);
    res.status(500).json({ message: 'Erreur lors du téléchargement du plan de leçon.' });
  }
});

// Obtenir la liste des plans de leçon pour une semaine spécifique
app.get('/api/lesson-plans/:week', async (req, res) => {
  try {
    const week = parseInt(req.params.week, 10);
    if (isNaN(week)) {
      return res.status(400).json({ message: 'Numéro de semaine invalide.' });
    }
    
    console.log(`📋 [Lesson Plans List] Récupération pour semaine ${week}`);
    
    const db = await connectToDatabase();
    const lessonPlans = await db.collection('lessonPlans')
      .find({ week }, { projection: { fileBuffer: 0 } }) // Exclure le buffer pour économiser la bande passante
      .toArray();
    
    console.log(`✅ [Lesson Plans List] ${lessonPlans.length} plan(s) trouvé(s)`);
    res.status(200).json(lessonPlans);
    
  } catch (error) {
    console.error('❌ Erreur récupération liste plans de leçon:', error);
    res.status(500).json({ message: 'Erreur lors de la récupération des plans de leçon.' });
  }
});

// --------------------- Test de Rappels Forcé (Semaine 17) ---------------------

app.post('/api/test-weekly-reminders', async (req, res) => {
  try {
    const { apiKey, weekNumber } = req.body;
    const targetWeek = weekNumber || 17; // Par défaut à la semaine 17
    
    // Sécurité basique avec clé API
    const CRON_API_KEY = process.env.CRON_API_KEY || 'default-cron-key-change-me';
    if (apiKey !== CRON_API_KEY) {
      return res.status(401).json({ message: 'Non autorisé. Clé API invalide.' });
    }

    console.log(`🧪 [Test Reminders] Test forcé pour la semaine ${targetWeek}`);

    // Récupérer les données de la semaine
    const db = await connectToDatabase();
    const planDocument = await db.collection('plans').findOne({ week: targetWeek });
    
    if (!planDocument || !planDocument.data || planDocument.data.length === 0) {
      return res.status(200).json({ 
        message: `Aucune donnée pour la semaine ${targetWeek}.`,
        week: targetWeek
      });
    }

    // Trouver les enseignants avec des travaux incomplets
    const incompleteTeachers = {};
    const planData = planDocument.data;
    
    planData.forEach(item => {
      const teacher = item[findKey(item, 'Enseignant')];
      const taskVal = item[findKey(item, 'Travaux de classe')];
      const className = item[findKey(item, 'Classe')];
      
      // Un enseignant est incomplet si au moins un "Travaux de classe" est vide
      if (teacher && className && (taskVal == null || String(taskVal).trim() === '')) {
        if (!incompleteTeachers[teacher]) {
          incompleteTeachers[teacher] = new Set();
        }
        incompleteTeachers[teacher].add(className);
      }
    });

    const teachersToNotify = Object.keys(incompleteTeachers);
    console.log(`📊 [Test Reminders] ${teachersToNotify.length} enseignants incomplets:`, teachersToNotify);

    if (teachersToNotify.length === 0) {
      return res.status(200).json({ 
        message: 'Tous les enseignants ont complété leurs plans.',
        week: targetWeek
      });
    }

    // Récupérer les abonnements push depuis MongoDB
    const subscriptions = await db.collection('pushSubscriptions').find({}).toArray();
    
    let notificationsSent = 0;
    const notificationResults = [];

    // Envoyer des notifications à chaque enseignant incomplet
    for (const teacher of teachersToNotify) {
      const subscription = subscriptions.find(sub => sub.username === teacher);
      
      if (subscription && subscription.subscription) {
        const classes = [...incompleteTeachers[teacher]].sort().join(', ');
        const lang = getTeacherLanguage(teacher);
        const msgs = notificationMessages[lang];
        
        // Message de rappel avec urgence
        const message = {
          title: msgs.reminderTitle,
          body: msgs.reminderBody(teacher, targetWeek),
          icon: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          badge: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          requireInteraction: true,
          vibrate: [200, 100, 200, 100, 200],
          tag: `plan-reminder-${targetWeek}-${Date.now()}`, // Tag unique pour chaque rappel
          renotify: true, // Force la réaffichage même si tag similaire
          data: {
            url: process.env.APP_URL || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev',
            week: targetWeek,
            teacher: teacher,
            classes: classes,
            lang: lang,
            playSound: true,
            timestamp: new Date().toISOString()
          }
        };

        try {
          const payload = JSON.stringify(message);
          await webpush.sendNotification(subscription.subscription, payload);
          
          notificationResults.push({
            teacher: teacher,
            classes: classes,
            language: lang,
            status: 'sent'
          });
          
          notificationsSent++;
          console.log(`✅ [Test Reminders] Notification envoyée à ${teacher} (${lang})`);
        } catch (error) {
          console.error(`❌ [Test Reminders] Erreur notification pour ${teacher}:`, error);
          notificationResults.push({
            teacher: teacher,
            status: 'error',
            error: error.message
          });
          
          // Si l'abonnement est invalide (410 Gone), le supprimer
          if (error.statusCode === 410) {
            console.log(`🗑️ Suppression de l'abonnement invalide pour ${teacher}`);
            await db.collection('pushSubscriptions').deleteOne({ username: teacher });
          }
        }
      } else {
        console.log(`ℹ️ [Test Reminders] ${teacher} n'a pas d'abonnement push`);
        notificationResults.push({
          teacher: teacher,
          status: 'no_subscription'
        });
      }
    }

    res.status(200).json({
      message: `Test de rappel forcé terminé pour la semaine ${targetWeek}.`,
      week: targetWeek,
      incompleteCount: teachersToNotify.length,
      notificationsSent: notificationsSent,
      results: notificationResults
    });

  } catch (error) {
    console.error('❌ [Test Reminders] Erreur:', error);
    res.status(500).json({ 
      message: 'Erreur serveur.',
      error: error.message 
    });
  }
});

// --------------------- Système de Notifications Push ---------------------

// Stocker les abonnements push (en production, utiliser une vraie DB)
const pushSubscriptions = new Map();

// Sauvegarder un abonnement push
app.post('/api/subscribe-push', async (req, res) => {
  try {
    const { username, subscription } = req.body;
    if (!username || !subscription) {
      return res.status(400).json({ message: 'Username et subscription requis.' });
    }

    // Sauvegarder dans MongoDB
    const db = await connectToDatabase();
    await db.collection('pushSubscriptions').updateOne(
      { username: username },
      { $set: { subscription: subscription, updatedAt: new Date() } },
      { upsert: true }
    );

    // Cache local
    pushSubscriptions.set(username, subscription);
    
    console.log(`✅ Abonnement push sauvegardé pour ${username}`);
    res.status(200).json({ message: 'Abonnement enregistré avec succès.' });
  } catch (error) {
    console.error('Erreur /subscribe-push:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Désabonner des notifications
app.post('/api/unsubscribe-push', async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) {
      return res.status(400).json({ message: 'Username requis.' });
    }

    const db = await connectToDatabase();
    await db.collection('pushSubscriptions').deleteOne({ username: username });
    pushSubscriptions.delete(username);
    
    console.log(`✅ Désabonnement push pour ${username}`);
    res.status(200).json({ message: 'Désabonnement réussi.' });
  } catch (error) {
    console.error('Erreur /unsubscribe-push:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Messages multilingues pour les notifications
const notificationMessages = {
  fr: {
    title: '⚠️ Plan Hebdomadaire Incomplet',
    body: (teacher, week, classes) => `Bonjour ${teacher}, votre plan pour la semaine ${week} est incomplet pour: ${classes}. Veuillez le compléter.`,
    reminderTitle: '📋 Rappel: Finaliser le Plan Hebdomadaire',
    reminderBody: (teacher, week) => `Bonjour ${teacher}, n'oubliez pas de finaliser votre plan pour la semaine ${week}.`
  },
  ar: {
    title: '⚠️ الخطة الأسبوعية غير مكتملة',
    body: (teacher, week, classes) => `مرحباً ${teacher}، خطتك للأسبوع ${week} غير مكتملة للفصول: ${classes}. يرجى إكمالها.`,
    reminderTitle: '📋 تذكير: أكمل الخطة الأسبوعية',
    reminderBody: (teacher, week) => `مرحباً ${teacher}، لا تنسى إكمال خطتك للأسبوع ${week}.`
  },
  en: {
    title: '⚠️ Incomplete Weekly Plan',
    body: (teacher, week, classes) => `Hello ${teacher}, your plan for week ${week} is incomplete for: ${classes}. Please complete it.`,
    reminderTitle: '📋 Reminder: Finalize Weekly Plan',
    reminderBody: (teacher, week) => `Hello ${teacher}, don't forget to finalize your plan for week ${week}.`
  }
};

// Déterminer la langue d'un enseignant
function getTeacherLanguage(teacher) {
  if (arabicTeachers.includes(teacher)) return 'ar';
  if (englishTeachers.includes(teacher)) return 'en';
  return 'fr';
}

// Vérifier les enseignants incomplets et envoyer des notifications
// Cette route sera appelée par un CRON job chaque LUNDI (3 fois par jour)
app.all('/api/check-incomplete-and-notify', async (req, res) => {
  try {
    const apiKey = (req.body && req.body.apiKey) || req.query.apiKey || req.headers['x-cron-key'] || (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : null);
    
    // Sécurité avec clé API (si configurée dans l'environnement)
    const expectedKey = process.env.CRON_API_KEY || process.env.CRON_SECRET;
    if (expectedKey && apiKey !== expectedKey) {
      return res.status(401).json({ message: 'Non autorisé. Clé Cron invalide.' });
    }

    // Déterminer la semaine actuelle
    const currentDate = new Date();
    let currentWeek = null;
    
    // Trouver la semaine actuelle
    for (const [week, dates] of Object.entries(specificWeekDateRangesNode)) {
      const startDate = new Date(dates.start + 'T00:00:00Z');
      const endDate = new Date(dates.end + 'T23:59:59Z');
      
      if (currentDate >= startDate && currentDate <= endDate) {
        currentWeek = parseInt(week, 10);
        break;
      }
    }

    if (!currentWeek) {
      return res.status(200).json({ message: 'Aucune semaine active actuellement.' });
    }

    console.log(`📅 Vérification des plans incomplets pour la semaine ${currentWeek}`);

    // Récupérer les données de la semaine
    const db = await connectToDatabase();
    const planDocument = await db.collection('plans').findOne({ week: currentWeek });
    
    if (!planDocument || !planDocument.data || planDocument.data.length === 0) {
      return res.status(200).json({ message: `Aucune donnée pour la semaine ${currentWeek}.` });
    }

    // Trouver les enseignants avec des travaux incomplets
    const incompleteTeachers = {};
    const planData = planDocument.data;
    
    planData.forEach(item => {
      const teacher = item[findKey(item, 'Enseignant')];
      const taskVal = item[findKey(item, 'Travaux de classe')];
      const className = item[findKey(item, 'Classe')];
      
      if (teacher && className && (taskVal == null || String(taskVal).trim() === '')) {
        if (!incompleteTeachers[teacher]) {
          incompleteTeachers[teacher] = new Set();
        }
        incompleteTeachers[teacher].add(className);
      }
    });

    const teachersToNotify = Object.keys(incompleteTeachers);
    console.log(`📊 ${teachersToNotify.length} enseignants avec plans incomplets:`, teachersToNotify);

    // Récupérer les abonnements push depuis MongoDB
    const subscriptions = await db.collection('pushSubscriptions').find({}).toArray();
    
    let notificationsSent = 0;
    const notificationResults = [];

    // Envoyer des notifications à chaque enseignant incomplet avec leur langue
    for (const teacher of teachersToNotify) {
      const subscription = subscriptions.find(sub => sub.username === teacher);
      
      if (subscription && subscription.subscription) {
        const classes = [...incompleteTeachers[teacher]].sort().join(', ');
        const lang = getTeacherLanguage(teacher);
        const msgs = notificationMessages[lang];
        
        const message = {
          title: msgs.title,
          body: msgs.body(teacher, currentWeek, classes),
          icon: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          badge: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          requireInteraction: true,
          vibrate: [200, 100, 200, 100, 200],
          tag: `plan-reminder-${currentWeek}`,
          data: {
            url: process.env.APP_URL || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev',
            week: currentWeek,
            teacher: teacher,
            classes: classes,
            lang: lang,
            playSound: true
          }
        };

        try {
          // Envoyer la notification push via web-push
          const payload = JSON.stringify(message);
          
          await webpush.sendNotification(subscription.subscription, payload);
          
          notificationResults.push({
            teacher: teacher,
            classes: classes,
            language: lang,
            status: 'sent',
            message: message
          });
          
          notificationsSent++;
          console.log(`✅ Notification envoyée à ${teacher} (${lang}) pour ${classes}`);
        } catch (error) {
          console.error(`❌ Erreur notification pour ${teacher}:`, error);
          notificationResults.push({
            teacher: teacher,
            status: 'error',
            error: error.message
          });
          
          // Si l'abonnement est invalide (410 Gone), le supprimer
          if (error.statusCode === 410) {
            console.log(`🗑️ Suppression de l'abonnement invalide pour ${teacher}`);
            await db.collection('pushSubscriptions').deleteOne({ username: teacher });
          }
        }
      } else {
        console.log(`ℹ️ ${teacher} n'a pas d'abonnement push`);
        notificationResults.push({
          teacher: teacher,
          status: 'no_subscription'
        });
      }
    }

    res.status(200).json({
      message: `Vérification terminée pour la semaine ${currentWeek}.`,
      week: currentWeek,
      incompleteCount: teachersToNotify.length,
      notificationsSent: notificationsSent,
      results: notificationResults
    });

  } catch (error) {
    console.error('❌ Erreur /check-incomplete-and-notify:', error);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Endpoint pour tester les notifications manuellement
app.post('/api/test-notification', async (req, res) => {
  try {
    const { username } = req.body;
    
    if (!username) {
      return res.status(400).json({ message: 'Username requis.' });
    }

    const db = await connectToDatabase();
    const subscription = await db.collection('pushSubscriptions').findOne({ username: username });
    
    if (!subscription) {
      return res.status(404).json({ message: `Aucun abonnement trouvé pour ${username}.` });
    }

    console.log(`🧪 Test de notification pour ${username}`);
    
    // Envoyer une notification de test
    const testMessage = {
      title: '🧪 Test de Notification',
      body: `Bonjour ${username}, ceci est un test de notification push. Si vous voyez ce message, les notifications fonctionnent correctement !`,
      icon: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
      data: {
        url: process.env.APP_URL || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev',
        teacher: username
      }
    };

    try {
      const payload = JSON.stringify(testMessage);
      await webpush.sendNotification(subscription.subscription, payload);
      
      res.status(200).json({ 
        message: 'Notification de test envoyée avec succès.',
        username: username,
        hasSubscription: true
      });
    } catch (pushError) {
      console.error('❌ Erreur envoi notification test:', pushError);
      
      // Si l'abonnement est invalide (410 Gone), le supprimer
      if (pushError.statusCode === 410) {
        console.log(`🗑️ Suppression de l'abonnement invalide pour ${username}`);
        await db.collection('pushSubscriptions').deleteOne({ username: username });
      }
      
      throw new Error(`Échec d'envoi: ${pushError.message}`);
    }

  } catch (error) {
    console.error('❌ Erreur /test-notification:', error);
    res.status(500).json({ 
      message: 'Erreur serveur.',
      error: error.message 
    });
  }
});

// Endpoint pour obtenir la clé publique VAPID (nécessaire pour le frontend)
app.get('/api/vapid-public-key', (req, res) => {
  res.status(200).json({ publicKey: VAPID_PUBLIC_KEY });
});

// ✅ FONCTIONNALITÉ 3: Système d'alertes automatiques hebdomadaires
// Route pour vérifier et envoyer des alertes TOUTES LES 3 HEURES depuis le LUNDI
// Cette route peut être appelée par Vercel Cron ou un CRON job externe
app.all('/api/send-weekly-reminders', async (req, res) => {
  try {
    const apiKey = (req.body && req.body.apiKey) || req.query.apiKey || req.headers['x-cron-key'] || (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : null);
    
    // Sécurité avec clé API (si configurée dans l'environnement)
    const expectedKey = process.env.CRON_API_KEY || process.env.CRON_SECRET;
    if (expectedKey && apiKey !== expectedKey) {
      return res.status(401).json({ message: 'Non autorisé. Clé API invalide.' });
    }

    const now = new Date();
    const dayOfWeek = now.getDay(); // 0 = Dimanche, 1 = Lundi, ..., 6 = Samedi
    const hourOfDay = now.getHours();

    console.log(`📅 [Weekly Reminders] Vérification: ${now.toISOString()} - Jour: ${dayOfWeek}, Heure: ${hourOfDay}`);

    // ⚠️ IMPORTANT: N'envoyer des alertes QUE du LUNDI (1) au JEUDI (4)
    // Le CRON doit tourner toutes les 3 heures pendant ces jours
    if (dayOfWeek < 1 || dayOfWeek > 4) {
      return res.status(200).json({ 
        message: 'Alerte désactivée (hors période Lundi-Jeudi).',
        day: ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'][dayOfWeek],
        timestamp: now.toISOString()
      });
    }

    // Déterminer la semaine actuelle
    let currentWeek = null;
    
    for (const [week, dates] of Object.entries(specificWeekDateRangesNode)) {
      const startDate = new Date(dates.start + 'T00:00:00Z');
      const endDate = new Date(dates.end + 'T23:59:59Z');
      
      if (now >= startDate && now <= endDate) {
        currentWeek = parseInt(week, 10);
        break;
      }
    }

    if (!currentWeek) {
      return res.status(200).json({ message: 'Aucune semaine active actuellement.' });
    }

    console.log(`📅 [Weekly Reminders] Semaine active: ${currentWeek}`);

    // Récupérer les données de la semaine
    const db = await connectToDatabase();
    const planDocument = await db.collection('plans').findOne({ week: currentWeek });
    
    if (!planDocument || !planDocument.data || planDocument.data.length === 0) {
      return res.status(200).json({ 
        message: `Aucune donnée pour la semaine ${currentWeek}.`,
        week: currentWeek
      });
    }

    // Trouver les enseignants avec des travaux incomplets
    const incompleteTeachers = {};
    const planData = planDocument.data;
    
    planData.forEach(item => {
      const teacher = item[findKey(item, 'Enseignant')];
      const taskVal = item[findKey(item, 'Travaux de classe')];
      const className = item[findKey(item, 'Classe')];
      
      // Un enseignant est incomplet si au moins un "Travaux de classe" est vide
      if (teacher && className && (taskVal == null || String(taskVal).trim() === '')) {
        if (!incompleteTeachers[teacher]) {
          incompleteTeachers[teacher] = new Set();
        }
        incompleteTeachers[teacher].add(className);
      }
    });

    const teachersToNotify = Object.keys(incompleteTeachers);
    console.log(`📊 [Weekly Reminders] ${teachersToNotify.length} enseignants incomplets:`, teachersToNotify);

    if (teachersToNotify.length === 0) {
      return res.status(200).json({ 
        message: 'Tous les enseignants ont complété leurs plans.',
        week: currentWeek,
        timestamp: now.toISOString()
      });
    }

    // Récupérer les abonnements push depuis MongoDB
    const subscriptions = await db.collection('pushSubscriptions').find({}).toArray();
    
    let notificationsSent = 0;
    const notificationResults = [];

    // Envoyer des notifications à chaque enseignant incomplet
    for (const teacher of teachersToNotify) {
      const subscription = subscriptions.find(sub => sub.username === teacher);
      
      if (subscription && subscription.subscription) {
        const classes = [...incompleteTeachers[teacher]].sort().join(', ');
        const lang = getTeacherLanguage(teacher);
        const msgs = notificationMessages[lang];
        
        // Message de rappel avec urgence
        const message = {
          title: msgs.reminderTitle,
          body: msgs.reminderBody(teacher, currentWeek),
          icon: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          badge: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          requireInteraction: true,
          vibrate: [200, 100, 200, 100, 200],
          tag: `plan-reminder-${currentWeek}-${Date.now()}`, // Tag unique pour chaque rappel
          renotify: true, // Force la réaffichage même si tag similaire
          data: {
            url: process.env.APP_URL || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev',
            week: currentWeek,
            teacher: teacher,
            classes: classes,
            lang: lang,
            playSound: true,
            timestamp: now.toISOString()
          }
        };

        try {
          const payload = JSON.stringify(message);
          await webpush.sendNotification(subscription.subscription, payload);
          
          notificationResults.push({
            teacher: teacher,
            classes: classes,
            language: lang,
            status: 'sent',
            timestamp: now.toISOString()
          });
          
          notificationsSent++;
          console.log(`✅ [Weekly Reminders] Notification envoyée à ${teacher} (${lang})`);
        } catch (error) {
          console.error(`❌ [Weekly Reminders] Erreur notification pour ${teacher}:`, error);
          notificationResults.push({
            teacher: teacher,
            status: 'error',
            error: error.message
          });
          
          // Si l'abonnement est invalide (410 Gone), le supprimer
          if (error.statusCode === 410) {
            console.log(`🗑️ Suppression de l'abonnement invalide pour ${teacher}`);
            await db.collection('pushSubscriptions').deleteOne({ username: teacher });
          }
        }
      } else {
        console.log(`ℹ️ [Weekly Reminders] ${teacher} n'a pas d'abonnement push`);
        notificationResults.push({
          teacher: teacher,
          status: 'no_subscription'
        });
      }
    }

    res.status(200).json({
      message: `Rappels hebdomadaires envoyés pour la semaine ${currentWeek}.`,
      week: currentWeek,
      day: 'Lundi',
      hour: hourOfDay,
      incompleteCount: teachersToNotify.length,
      notificationsSent: notificationsSent,
      timestamp: now.toISOString(),
      results: notificationResults
    });

  } catch (error) {
    console.error('❌ [Weekly Reminders] Erreur:', error);
    res.status(500).json({ 
      message: 'Erreur serveur.',
      error: error.message 
    });
  }
});
// ============================================================================
// NOUVELLE ROUTE: Notification en temps réel pour enseignants incomplets
// ============================================================================
app.post('/api/notify-incomplete-teachers', async (req, res) => {
  try {
    const { week, incompleteTeachers } = req.body;
    
    if (!week || !incompleteTeachers || typeof incompleteTeachers !== 'object') {
      return res.status(400).json({ message: 'Paramètres invalides.' });
    }

    const db = await connectToDatabase();
    const teachersToNotify = Object.keys(incompleteTeachers);
    
    if (teachersToNotify.length === 0) {
      return res.status(200).json({ 
        message: 'Aucun enseignant incomplet.',
        notificationsSent: 0 
      });
    }

    console.log(`🔔 Notification en temps réel pour ${teachersToNotify.length} enseignants incomplets`);

    // Récupérer les abonnements push depuis MongoDB
    const subscriptions = await db.collection('pushSubscriptions').find({}).toArray();
    
    let notificationsSent = 0;
    const notificationResults = [];

    // Envoyer des notifications à chaque enseignant incomplet
    for (const teacher of teachersToNotify) {
      const subscription = subscriptions.find(sub => sub.username === teacher);
      
      if (subscription && subscription.subscription) {
        const classes = Array.isArray(incompleteTeachers[teacher]) 
          ? incompleteTeachers[teacher].join(', ')
          : incompleteTeachers[teacher];
        
        const lang = getTeacherLanguage(teacher);
        const msgs = notificationMessages[lang];
        
        const message = {
          title: msgs.title,
          body: msgs.body(teacher, week, classes),
          icon: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          badge: 'https://cdn.glitch.global/1c613b14-019c-488a-a856-d55d64d174d0/al-kawthar-international-schools-jeddah-saudi-arabia-modified.png?v=1739565146299',
          requireInteraction: true,
          vibrate: [200, 100, 200, 100, 200],
          tag: `plan-alert-${week}-${Date.now()}`,
          data: {
            url: process.env.APP_URL || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev',
            week: week,
            teacher: teacher,
            classes: classes,
            lang: lang,
            playSound: true
          }
        };

        try {
          const payload = JSON.stringify(message);
          await webpush.sendNotification(subscription.subscription, payload);
          
          notificationResults.push({
            teacher: teacher,
            classes: classes,
            language: lang,
            status: 'sent'
          });
          
          notificationsSent++;
          console.log(`✅ Notification envoyée à ${teacher} (${lang})`);
        } catch (error) {
          console.error(`❌ Erreur notification pour ${teacher}:`, error);
          notificationResults.push({
            teacher: teacher,
            status: 'error',
            error: error.message
          });
          
          // Si l'abonnement est invalide, le supprimer
          if (error.statusCode === 410) {
            console.log(`🗑️ Suppression abonnement invalide pour ${teacher}`);
            await db.collection('pushSubscriptions').deleteOne({ username: teacher });
          }
        }
      } else {
        console.log(`⚠️ Pas d'abonnement push pour ${teacher}`);
        notificationResults.push({
          teacher: teacher,
          status: 'no_subscription'
        });
      }
    }

    res.status(200).json({
      message: `Notifications envoyées: ${notificationsSent}/${teachersToNotify.length}`,
      notificationsSent: notificationsSent,
      totalIncomplete: teachersToNotify.length,
      results: notificationResults
    });

  } catch (error) {
    console.error('❌ Erreur /notify-incomplete-teachers:', error);
    res.status(500).json({ 
      message: 'Erreur serveur.',
      error: error.message 
    });
  }
});

// ============================================================================
// GESTION DES NOTES DES ÉLÈVES (Semestre 1 & Semestre 2)
// ============================================================================
app.get('/api/student-grades-data', async (req, res) => {
  try {
    const { section = 'garcons', classe, subject, semester = 'S1' } = req.query;
    if (!classe) {
      return res.status(400).json({ error: 'Classe requise' });
    }

    const db = await connectToDatabase();
    const authoritativeList = await getAuthoritativeStudents(db, section);
    const targetClassNorm = (normalizeStudentClass(classe) || classe).trim().toUpperCase();

    // 1. Récupérer UNIQUEMENT les élèves réels de cette classe dans la base de données
    let classStudents = authoritativeList.filter(s => {
      const scNorm = (normalizeStudentClass(s.class) || s.class || '').trim().toUpperCase();
      return scNorm === targetClassNorm || scNorm.includes(targetClassNorm) || targetClassNorm.includes(scNorm);
    });

    if (classStudents.length === 0) {
      const rawSt = await db.collection('students').find({ section }).toArray();
      classStudents = rawSt.filter(s => {
        const scNorm = (normalizeStudentClass(s.class) || s.class || '').trim().toUpperCase();
        return scNorm === targetClassNorm || scNorm.includes(targetClassNorm) || targetClassNorm.includes(scNorm);
      }).map(s => ({
        _id: s._id,
        name: s.name,
        class: s.class,
        section: s.section || section,
        photo: s.photo || ''
      }));
    }

    if (classStudents.length === 0) {
      const seedDict = section === 'filles' ? defaultGirlsStudents : (section === 'maternelle' ? defaultMaternelleStudents : (section === 'primaire' ? defaultPrimaireStudents : defaultBoysStudents));
      const foundList = seedDict[targetClassNorm] || seedDict[classe] || [];
      classStudents = foundList.map(s => ({
        name: s.name,
        class: classe,
        section: section,
        photo: s.photo || ''
      }));
    }

    // Toujours trier les élèves par ordre alphabétique (A -> Z)
    classStudents.sort((a, b) => String(a.name || '').trim().localeCompare(String(b.name || '').trim(), 'fr', { sensitivity: 'base', numeric: true }));

    // 2. Récupérer les notes déjà enregistrées pour cette classe, matière et semestre (les plus récentes en premier)
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const sectionNorm = String(section || 'garcons').trim().toLowerCase();
    const semClean = String(semester || '1').trim();
    const semNum = semClean.replace(/^s(emestre\s*)?/i, '').trim();
    const semesterVariants = Array.from(new Set([semClean, semNum, `S${semNum}`, `Semestre ${semNum}`].filter(Boolean)));
    const sectionVariants = Array.from(new Set([section, sectionNorm].filter(Boolean)));
    const query = { section: { $in: sectionVariants }, semester: { $in: semesterVariants } };
    const rawExistingGrades = await db.collection('studentGrades').find(query).toArray();
    const existingGrades = rawExistingGrades
      .filter(g => {
        const secOk = String(g.section || '').trim().toLowerCase() === sectionNorm;
        if (!secOk) return false;
        const classOk = g.classe === classe || isClassMatchServer(g.classe, classe);
        if (!classOk) return false;
        if (!subject) return true;
        return doesSubjectMatchBulletinEntry(g.subject, subject);
      })
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());

    // 3. Récupérer toutes les évaluations cumulées de la section (indépendance stricte + auto-validation 2 semaines)
    const evalSectionFilter = section === 'garcons'
      ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
      : { section: section };
    const rawEvaluations = await db.collection('evaluations').find(evalSectionFilter).toArray();
    const sectionPlans = await db.collection('plans').find({
      $or: [{ section: section }, { _id: new RegExp(`^${section}_`) }, { _id: section }]
    }).toArray().catch(() => []);
    const allEvaluations = buildTwoWeekAutoEvaluationsForSection(sectionPlans, rawEvaluations, classStudents, section);

    const isPei1 = (targetClassNorm === 'PEI1' || String(classe).toUpperCase().includes('PEI1'));
    const maxCw = isPei1 ? 30 : 20;
    const maxEval = isPei1 ? 20 : 30;
    const maxHw = 20;
    const maxExam = 30;

    // 4. Calcul automatique de CW et HW (arrondis à l'unité, sans virgule) pour chaque élève officiel
    const enrichedStudents = classStudents.map(st => {
      const stName = (st.name || '').trim();
      const normStName = normalizeStudentName(stName);

      // Trouver toutes les évaluations enregistrées pour cet élève
      const studentEvals = allEvaluations.filter(ev => {
        const evNorm = normalizeStudentName(ev.studentName || '');
        const evClass = (normalizeStudentClass(ev.class) || ev.class || '').trim().toUpperCase();
        const nameMatch = (evNorm === normStName || evNorm.includes(normStName) || normStName.includes(evNorm));
        const classMatch = (evClass === targetClassNorm || evClass.includes(targetClassNorm) || targetClassNorm.includes(evClass));
        return nameMatch && classMatch;
      });

      const subjectEvals = subject 
        ? studentEvals.filter(ev => doesSubjectMatchBulletinEntry(ev.subject, subject))
        : studentEvals;
      const effectiveEvals = subjectEvals.length > 0 ? subjectEvals : studentEvals;

      let participations = [];
      let behaviors = [];
      let statuses = [];

      effectiveEvals.forEach(ev => {
        const p = parseFloat(ev.participation);
        const b = parseFloat(ev.behavior);
        if (!isNaN(p)) participations.push(p);
        if (!isNaN(b)) behaviors.push(b);
        if (ev.status) statuses.push(ev.status);
      });

      // 1. Calcul cumulé de la participation/comportement sur /10 ramené sur /20 (ou /30 pour PEI1), ARRONDI À L'UNITÉ
      let autoCw = maxCw; // Par défaut 10/10 -> 20/20 (ou 30/30 pour PEI1)
      if (participations.length > 0 || behaviors.length > 0) {
        const avgB = behaviors.length > 0 ? behaviors.reduce((a, b) => a + b, 0) / behaviors.length : (participations.length > 0 ? participations.reduce((a, b) => a + b, 0) / participations.length : 10);
        const avgP = participations.length > 0 ? participations.reduce((a, b) => a + b, 0) / participations.length : avgB;
        const score10 = Math.min(10, Math.max(0, (avgB + avgP) / 2));
        autoCw = Math.min(maxCw, Math.max(0, Math.round((score10 / 10) * maxCw)));
      }

      // 2. Calcul cumulé de la faisabilité des devoirs sur /20, ARRONDI À L'UNITÉ
      let autoHw = 20;
      const activeStatuses = statuses.filter(s => s !== 'Absent');
      const totalHw = activeStatuses.length;
      if (totalHw > 0) {
        const doneCount = activeStatuses.filter(s => s === 'Fait').length;
        const partialCount = activeStatuses.filter(s => s === 'Partiellement Fait').length;
        const hwPoints = (doneCount * 20.0) + (partialCount * 10.0);
        autoHw = Math.min(20, Math.max(0, Math.round(hwPoints / totalHw)));
      }

      // Vérifier si une note a déjà été saisie manuellement par l'enseignant
      const saved = existingGrades.find(g => normalizeStudentName(g.studentName || '') === normStName);

      const hasEvalActivity = effectiveEvals.length > 0;
      const isSavedNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;
      const hw = (saved && isSavedNum(saved.hw))
        ? Math.round(Number(saved.hw))
        : (hasEvalActivity && autoHw >= 0 ? autoHw : '');
      const cw = (saved && isSavedNum(saved.cw))
        ? Math.round(Number(saved.cw))
        : (hasEvalActivity && autoCw >= 0 ? autoCw : '');
      const evaluation = (saved && isSavedNum(saved.evaluation))
        ? Number(saved.evaluation)
        : '';
      const examen = (saved && isSavedNum(saved.examen))
        ? Number(saved.examen)
        : '';
      const hasAnyGrade = hw !== '' || cw !== '' || evaluation !== '' || examen !== '';
      const rawSum = Math.round((Number(hw) || 0) + (Number(cw) || 0) + (Number(evaluation) || 0) + (Number(examen) || 0));
      const total = hasAnyGrade ? rawSum : '';

      return {
        studentName: stName,
        photo: st.photo || '',
        birthday: st.birthday || '',
        autoHw,
        autoCw,
        hw,
        cw,
        evaluation,
        examen,
        total,
        isSaved: !!saved,
        evalCount: effectiveEvals.length
      };
    });

    enrichedStudents.sort((a, b) => String(a.studentName || '').trim().localeCompare(String(b.studentName || '').trim(), 'fr', { sensitivity: 'base', numeric: true }));

    res.json({
      success: true,
      classe,
      subject,
      semester,
      isPei1,
      maxHw,
      maxCw,
      maxEval,
      maxExam,
      students: enrichedStudents
    });
  } catch (err) {
    console.error('Erreur GET /api/student-grades-data:', err);
    res.status(500).json({ success: false, error: err.message, students: [] });
  }
});

// ============================================================================
// ============================================================================
// EXTRACTION DES MATIÈRES ET ENSEIGNANTS D'UNE CLASSE DEPUIS LE PLAN HEBDOMADAIRE
// ============================================================================
async function extractClassSubjectsAndTeachersFromPlan(db, section, targetClasse) {
  const isPlaceholderMat = (m) => {
    const s = String(m || '').trim();
    return !s || s === '—' || s === '-' || s === '–';
  };

  const plans = await readPlanAssignmentDocuments(db, {
    $or: [{ section: section }, { _id: new RegExp(`^${section}_`) }, { _id: section }]
  });

  // Trier par semaine décroissante pour avoir les enseignants les plus récents en priorité
  plans.sort((a, b) => (Number(b.week) || 0) - (Number(a.week) || 0));

  const subjectsMap = new Map(); // lowerSubject -> canonicalSubjectName
  const subjectTeachers = new Map(); // canonicalSubjectName -> teacherName
  const classesMap = new Map(); // lowerClass -> canonicalClassName

  plans.forEach(p => {
    const rows = Array.isArray(p.data) ? p.data : [];
    rows.forEach(r => {
      if (!r || typeof r !== 'object') return;
      const cls = String(r['Classe'] || r.classe || (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : '') || '').trim();
      if (!cls || cls === '—' || cls === '-') return;

      if (!classesMap.has(cls.toLowerCase())) {
        classesMap.set(cls.toLowerCase(), cls);
      }

      if (targetClasse && !(cls.toLowerCase() === String(targetClasse).trim().toLowerCase() || isClassMatchServer(cls, targetClasse))) {
        return;
      }

      const mat = String(r['Matière'] || r.matiere || (typeof findKey === 'function' ? r[findKey(r, 'Matière')] : '') || '').trim();
      if (isPlaceholderMat(mat)) return;

      // Éviter de dupliquer une matière équivalente déjà présente
      let existingKey = null;
      for (const [k, val] of subjectsMap.entries()) {
        if (k === mat.toLowerCase() || isEquivalentSubjectServer(val, mat)) {
          existingKey = k;
          break;
        }
      }
      const canonSubj = existingKey ? subjectsMap.get(existingKey) : mat;
      if (!existingKey) {
        subjectsMap.set(mat.toLowerCase(), mat);
      }

      const ens = String(r['Enseignant'] || r.enseignant || (typeof findKey === 'function' ? r[findKey(r, 'Enseignant')] : '') || '').trim();
      if (ens && ens !== '—' && ens !== '-' && !subjectTeachers.has(canonSubj)) {
        subjectTeachers.set(canonSubj, ens);
      }
    });
  });

  // Compléter avec class_schedules si nécessaire
  if (targetClasse) {
    try {
      const schedDocs = await db.collection('class_schedules').find({ section }).toArray();
      schedDocs.forEach(doc => {
        if (!doc.classe) return;
        if (!classesMap.has(doc.classe.toLowerCase())) {
          classesMap.set(doc.classe.toLowerCase(), doc.classe.trim());
        }
        if (doc.classe.toLowerCase() === String(targetClasse).trim().toLowerCase() || isClassMatchServer(doc.classe, targetClasse)) {
          (doc.slots || []).forEach(s => {
            const mat = String(s.matiere || '').trim();
            if (isPlaceholderMat(mat)) return;
            let existingKey = null;
            for (const [k, val] of subjectsMap.entries()) {
              if (k === mat.toLowerCase() || isEquivalentSubjectServer(val, mat)) {
                existingKey = k;
                break;
              }
            }
            const canonSubj = existingKey ? subjectsMap.get(existingKey) : mat;
            if (!existingKey) {
              subjectsMap.set(mat.toLowerCase(), mat);
            }
            const ens = String(s.enseignant || '').trim();
            if (ens && ens !== '—' && ens !== '-' && !subjectTeachers.has(canonSubj)) {
              subjectTeachers.set(canonSubj, ens);
            }
          });
        }
      });
    } catch (e) {}
  }

  return {
    classes: Array.from(classesMap.values()).sort(),
    subjects: Array.from(subjectsMap.values()),
    subjectTeachers
  };
}

app.get('/api/teacher-assignments', async (req, res) => {
  try {
    const { teacher, section = 'garcons' } = req.query;
    const db = await connectToDatabase();

    const tRaw = String(teacher || '').trim();
    const tNorm = tRaw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const isAdmin = !tRaw || ['med01', 'racha', 'admin', 'supervisor', 'superviseur'].includes(tNorm);

    const defaultSectionClasses = (section === 'garcons')
      ? ['PEI1 Garçons', 'PEI2 Garçon', 'PEI3 Garçon', 'PEI4 Garçon', 'PEI5 Garçon', 'DP2 Garçons']
      : (section === 'filles'
        ? ['PEI1', 'PEI2', 'PEI3', 'PEI4', 'PEI5', 'DP1', 'DP2']
        : (section === 'primaire' ? ['PP1', 'PP2', 'PP3', 'PP4', 'PP5'] : ['PS', 'MS', 'GS']));

    const fallbackStandardSubjects = (section === 'garcons' || section === 'filles')
      ? ['Mathématiques', 'Français', 'Anglais', 'Arabe', 'Éducation Islamique', 'SVT', 'Physique-Chimie', 'Histoire-Géo', 'Informatique', 'Sport']
      : ['Français', 'Mathématiques', 'Anglais', 'Arabe', 'Éducation Islamique', 'Éveil Scientifique', 'Arts Plastiques', 'Sport'];

    // Extraire les classes et matières réellement présentes dans le plan hebdomadaire de la section
    const plans = await readPlanAssignmentDocuments(db, {
      $or: [{ section: section }, { _id: new RegExp(`^${section}_`) }, { _id: section }]
    });

    const isPlaceholderMat = (m) => {
      const s = String(m || '').trim();
      return !s || s === '—' || s === '-' || s === '–';
    };

    const planClassesMap = new Map();
    const classSubjectsMap = {}; // { [classe]: Set of subjects }

    plans.forEach(p => {
      const rows = Array.isArray(p.data) ? p.data : [];
      rows.forEach(r => {
        if (!r || typeof r !== 'object') return;
        const cls = String(r['Classe'] || r.classe || (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : '') || '').trim();
        if (!cls || cls === '—' || cls === '-') return;
        const clsLow = cls.toLowerCase();
        if (!planClassesMap.has(clsLow)) {
          planClassesMap.set(clsLow, cls);
        }
        const canonCls = planClassesMap.get(clsLow);
        if (!classSubjectsMap[canonCls]) classSubjectsMap[canonCls] = [];

        const mat = String(r['Matière'] || r.matiere || (typeof findKey === 'function' ? r[findKey(r, 'Matière')] : '') || '').trim();
        if (!isPlaceholderMat(mat)) {
          const alreadyHas = classSubjectsMap[canonCls].some(s => s.toLowerCase() === mat.toLowerCase() || isEquivalentSubjectServer(s, mat));
          if (!alreadyHas) {
            classSubjectsMap[canonCls].push(mat);
          }
        }
      });
    });

    const sectionClasses = planClassesMap.size > 0 ? Array.from(planClassesMap.values()).sort() : defaultSectionClasses;

    if (isAdmin) {
      const allPairs = [];
      const allSubjectsSet = new Set();
      sectionClasses.forEach(c => {
        const restrictedSubjects = resolveBulletinSubjectsForClass(c);
        const subjsForClass = restrictedSubjects
          ? restrictedSubjects
          : ((classSubjectsMap[c] && classSubjectsMap[c].length > 0) ? classSubjectsMap[c] : fallbackStandardSubjects);
        classSubjectsMap[c] = subjsForClass;
        subjsForClass.forEach(s => {
          allPairs.push({ classe: c, subject: s });
          allSubjectsSet.add(s);
        });
      });
      return res.json({
        isAdmin: true,
        pairs: allPairs,
        classes: sectionClasses,
        subjects: Array.from(allSubjectsSet),
        classSubjectsMap
      });
    }

    const pairSet = new Set();
    const assignedPairs = [];

    const addPair = (c, s) => {
      if (!c || !s) return;
      const cleanC = c.trim();
      const cleanS = s.trim();
      if (!cleanC || !cleanS || cleanS === '—' || cleanS === '-') return;
      const key = `${cleanC.toLowerCase()}|||${cleanS.toLowerCase()}`;
      if (!pairSet.has(key)) {
        pairSet.add(key);
        assignedPairs.push({ classe: cleanC, subject: cleanS });
      }
    };

    // 1. Recherche dans les lignes des plans hebdomadaires où Enseignant === nom de l'enseignant
    plans.forEach(p => {
      const rows = Array.isArray(p.data) ? p.data : [];
      rows.forEach(r => {
        const ens = String(r['Enseignant'] || r.enseignant || (typeof findKey === 'function' ? r[findKey(r, 'Enseignant')] : '') || '').trim();
        const ensNorm = ens.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (ensNorm && (ensNorm === tNorm || ensNorm.includes(tNorm) || tNorm.includes(ensNorm))) {
          const cls = r['Classe'] || r.classe || (typeof findKey === 'function' ? r[findKey(r, 'Classe')] : '');
          const mat = r['Matière'] || r.matiere || (typeof findKey === 'function' ? r[findKey(r, 'Matière')] : '');
          if (cls && mat) addPair(cls, mat);
        }
      });
    });

    // 2. Recherche dans les liaisons administratives class_subject_teachers
    const subTeacherDocs = await db.collection('class_subject_teachers').find({ section }).toArray();
    subTeacherDocs.forEach(d => {
      const ens = String(d.enseignant || '').trim();
      const ensNorm = ens.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (ensNorm && (ensNorm === tNorm || ensNorm.includes(tNorm) || tNorm.includes(ensNorm))) {
        if (d.classe && d.classe !== 'all') {
          addPair(d.classe, d.matiere);
        } else {
          sectionClasses.forEach(c => addPair(c, d.matiere));
        }
      }
    });

    // 3. Spécificités par profil enseignant si rien trouvé dans les plans
    if (assignedPairs.length === 0) {
      if ((typeof arabicTeachers !== 'undefined' ? arabicTeachers : []).some(t => t.toLowerCase() === tNorm)) {
        sectionClasses.forEach(c => { addPair(c, 'Arabe'); addPair(c, 'Éducation Islamique'); });
      } else if ((typeof englishTeachers !== 'undefined' ? englishTeachers : []).some(t => t.toLowerCase() === tNorm)) {
        sectionClasses.forEach(c => addPair(c, 'Anglais'));
      } else if (tNorm.includes('mohamed')) {
        sectionClasses.forEach(c => addPair(c, 'Mathématiques'));
      } else if (tNorm.includes('sylvano') || tNorm.includes('tonga') || tNorm.includes('oumarou')) {
        sectionClasses.forEach(c => { addPair(c, 'SVT'); addPair(c, 'Physique-Chimie'); });
      } else {
        sectionClasses.forEach(c => addPair(c, 'Français'));
      }
    }

    // Filtrer les matières assignées à l'enseignant selon la liste officielle par classe (PEI1-PEI5, DP2)
    sectionClasses.forEach(c => {
      const restricted = resolveBulletinSubjectsForClass(c);
      if (restricted) classSubjectsMap[c] = restricted;
    });

    const filteredPairs = [];
    const filteredPairKeys = new Set();
    assignedPairs.forEach(p => {
      const restricted = resolveBulletinSubjectsForClass(p.classe);
      if (restricted) {
        const matchedCanonical = restricted.find(allowed => doesSubjectMatchBulletinEntry(p.subject, allowed));
        if (!matchedCanonical) return;
        const k = `${p.classe.toLowerCase()}|||${matchedCanonical.toLowerCase()}`;
        if (!filteredPairKeys.has(k)) {
          filteredPairKeys.add(k);
          filteredPairs.push({ classe: p.classe, subject: matchedCanonical });
        }
      } else {
        const k = `${p.classe.toLowerCase()}|||${p.subject.toLowerCase()}`;
        if (!filteredPairKeys.has(k)) {
          filteredPairKeys.add(k);
          filteredPairs.push(p);
        }
      }
    });

    const assignedClasses = Array.from(new Set(filteredPairs.map(p => p.classe))).sort();
    const assignedSubjects = Array.from(new Set(filteredPairs.map(p => p.subject))).sort();

    res.json({
      isAdmin: false,
      pairs: filteredPairs,
      classes: assignedClasses,
      subjects: assignedSubjects,
      classSubjectsMap
    });
  } catch (err) {
    console.error('Erreur GET /api/teacher-assignments:', err);
    res.status(500).json({ pairs: [], classes: [], subjects: [], classSubjectsMap: {} });
  }
});

// ============================================================================
// MATIÈRES NOTÉES PAR CLASSE POUR LES BULLETINS UNIQUEMENT
// Les autres matières ne disposent pas de notes et sont exclues des bulletins.
// ============================================================================
const BULLETIN_GRADED_SUBJECTS_BY_CLASS = {
  PEI1: ['Anglais', 'IS', 'L.L', 'Maths', 'Arabe', 'Design', 'Sciences', 'EPS', 'ART', 'Musique'],
  PEI2: ['Anglais', 'Maths', 'Biologie', 'Arabe', 'L.L', 'IS', 'Phys. Chimie', 'Design', 'EPS', 'ART', 'Musique'],
  PEI3: ['Anglais', 'Maths', 'Biologie', 'Arabe', 'L.L', 'IS', 'Phys. Chimie', 'Design', 'EPS', 'ART', 'Musique'],
  PEI4: ['Anglais', 'Maths', 'Phys. Chimie', 'Arabe', 'L.L', 'IS', 'Biologie', 'Design', 'EPS', 'ART'],
  PEI5: ['SNT', 'SES', 'L.L', 'Anglais', 'IS', 'Maths', 'Phys. Chimie', 'Biologie', 'Arabe', 'EPS', 'ART'],
  DP2:  ['ES', 'SES', 'Philosophie', 'IS', 'Anglais', 'Maths', 'Biologie', 'Phys. Chimie', 'Arabe', 'EPS', 'ART']
};

const BULLETIN_SUBJECT_ALIASES = {
  'Anglais': ['anglais', 'english', 'eng', 'langueanglaise', 'اللغهالانجليزيه', 'اللغهالانكليزيه', 'الانجليزيه', 'الانكليزيه', 'انجليزي', 'انكليزي'],
  'IS': ['is', 'individusetsocietes', 'individussocietes', 'individualandsocieties', 'individualsand', 'الافرادوالمجتمعات', 'افرادومجتمعات', 'افرادوالمجتمعات'],
  'L.L': ['ll', 'langueetlitterature', 'languelitterature', 'francais', 'french', 'languefrancaise', 'اللغهوالادب', 'لغهوادب', 'فرنسي', 'فرنسيه', 'الفرنسيه', 'اللغهالفرنسيه'],
  'Philosophie': ['philosophie', 'philo', 'philosophy', 'الفلسفه', 'فلسفه'],
  'Maths': ['maths', 'math', 'mathematiques', 'mathematique', 'mathematics', 'الرياضيات', 'رياضيات', 'حساب'],
  'Arabe': ['arabe', 'arabic', 'languearabe', 'اللغهالعربيه', 'لغهعربيه', 'العربيه', 'عربي', 'عربيه'],
  'Design': ['design', 'التصميم', 'تصميم'],
  'Sciences': ['sciences', 'science', 'sciencesgenerales', 'sciencesintegrees', 'العلوم', 'علوم', 'علومعامه', 'العلومالعامه'],
  'Biologie': ['biologie', 'bio', 'biology', 'svt', 'sciencesdelavie', 'sciencesdelavieetdelaterre', 'sciencesnaturelles', 'الاحياء', 'احياء', 'علومطبيعيه', 'العلومالطبيعيه', 'علومالحياهوالارض'],
  'Phys. Chimie': ['physchimie', 'physiquechimie', 'physique', 'chimie', 'physics', 'chemistry', 'spc', 'pc', 'الفيزياءوالكيمياء', 'فيزياءوكيمياء', 'فيزياء', 'الفيزياء', 'كيمياء', 'الكيمياء', 'علومفيزيائيه', 'العلومالفيزيائيه'],
  'SNT': ['snt', 'sciencesnumeriquesettechnologie', 'sciencesnumeriques', 'العلومالرقميهوالتقنيه', 'علومرقميهوتقنيه', 'العلومالرقميه', 'علومرقميه'],
  'SES': ['ses', 'scienceseconomiquesetsociales', 'scienceseconomiques', 'العلومالاقتصاديهوالاجتماعيه', 'علومقتصاديهواجتماعيه', 'العلوماقتصاديهوالاجتماعيه', 'علوماقتصاديهواجتماعيه'],
  'ES': ['es', 'enseignementscientifique', 'التعليمالعلمي', 'تعليمعلمي'],
  'EPS': ['eps', 'sport', 'pe', 'educationphysique', 'educationphysiqueetsportive', 'physicaleducation', 'sports', 'التربيهالبدنيه', 'تربيهبدنيه', 'الرياضه', 'رياضه', 'بدنيه'],
  'ART': ['art', 'arts', 'artsplastiques', 'artplastique', 'visualarts', 'visualart', 'artsappliques', 'dessin', 'الفنون', 'فنون', 'فنونبصريه', 'الفنونالبصريه', 'التربيهالفنيه', 'تربيهفنيه', 'رسم', 'الرسم'],
  'Musique': ['musique', 'music', 'educationmusicale', 'farah', 'الموسيقي', 'موسيقي', 'فرح', 'التربيهالموسيقيه', 'تربيهموسيقيه']
};

function normalizeBulletinSubjectStr(s) {
  if (!s) return '';
  return String(s)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\s\-_()[\]{}:/.,+&]/g, '');
}

function getBulletinCanonicalKey(rawSubject) {
  const norm = normalizeBulletinSubjectStr(rawSubject);
  if (!norm) return null;
  for (const [canonical, aliases] of Object.entries(BULLETIN_SUBJECT_ALIASES)) {
    if (aliases.includes(norm)) return canonical;
  }
  return null;
}

function normalizeBulletinClassKey(classe) {
  const normalized = (normalizeStudentClass(classe) || String(classe || '')).trim().toUpperCase().replace(/\s+/g, '');
  for (const key of Object.keys(BULLETIN_GRADED_SUBJECTS_BY_CLASS)) {
    if (normalized === key || normalized.startsWith(key)) return key;
  }
  return normalized;
}

function resolveBulletinSubjectsForClass(classe, planSubjects = []) {
  const classKey = normalizeBulletinClassKey(classe);
  const allowedList = BULLETIN_GRADED_SUBJECTS_BY_CLASS[classKey];
  if (!allowedList) return null; // Classe hors tableau : conserver le comportement existant

  // Retourner strictement les matières autorisées pour cette classe, dans l'ordre officiel
  return [...allowedList];
}

function doesSubjectMatchBulletinEntry(candidateSubject, targetCanonicalOrName) {
  if (!candidateSubject || !targetCanonicalOrName) return false;
  const candNorm = normalizeBulletinSubjectStr(candidateSubject);
  const targNorm = normalizeBulletinSubjectStr(targetCanonicalOrName);
  if (!candNorm || !targNorm) return false;
  if (candNorm === targNorm) return true;

  const targetCanonical = getBulletinCanonicalKey(targetCanonicalOrName);
  if (targetCanonical) {
    const aliases = BULLETIN_SUBJECT_ALIASES[targetCanonical] || [];
    if (aliases.includes(candNorm)) return true;
    const candCanonical = getBulletinCanonicalKey(candidateSubject);
    if (candCanonical && candCanonical === targetCanonical) return true;
    return false;
  }
  return isEquivalentSubjectServer(candidateSubject, targetCanonicalOrName);
}

// ============================================================================
// DONNÉES COMPLÈTES POUR BULLETINS SCOLAIRES DE TOUTE LA CLASSE (A4)
// Pour PEI1, PEI2, PEI3, PEI4, PEI5 et DP2 : seules les matières notées
// autorisées pour chaque classe sont incluses dans les bulletins.
// ============================================================================
app.get('/api/class-bulletins-data', async (req, res) => {
  try {
    const { section = 'garcons', classe = 'PEI1 Garçons', semester = 'S1', subject = '', subjects: rawSelectedSubjects = '' } = req.query;
    const db = await connectToDatabase();

    const targetClassNorm = (normalizeStudentClass(classe) || classe).trim().toUpperCase();
    const isPei1 = (targetClassNorm === 'PEI1' || String(classe).toUpperCase().includes('PEI1'));
    const maxCw = isPei1 ? 30 : 20;
    const maxEval = isPei1 ? 20 : 30;
    const maxHw = 20;
    const maxExam = 30;

    // 1. Récupérer les élèves réels de cette classe
    const authoritativeList = await getAuthoritativeStudents(db, section);
    let classStudents = authoritativeList.filter(s => {
      const scNorm = (normalizeStudentClass(s.class) || s.class || '').trim().toUpperCase();
      return scNorm === targetClassNorm || scNorm.includes(targetClassNorm) || targetClassNorm.includes(scNorm) || isClassMatchServer(s.class, classe);
    });

    if (classStudents.length === 0) {
      const rawSt = await db.collection('students').find({ section }).toArray();
      classStudents = rawSt.filter(s => {
        const scNorm = (normalizeStudentClass(s.class) || s.class || '').trim().toUpperCase();
        return scNorm === targetClassNorm || scNorm.includes(targetClassNorm) || targetClassNorm.includes(scNorm) || isClassMatchServer(s.class, classe);
      }).map(s => ({
        _id: s._id,
        name: s.name,
        class: s.class,
        section: s.section || section,
        photo: s.photo || ''
      }));
    }

    if (classStudents.length === 0) {
      const seedDict = section === 'filles' ? defaultGirlsStudents : (section === 'maternelle' ? defaultMaternelleStudents : (section === 'primaire' ? defaultPrimaireStudents : defaultBoysStudents));
      const foundList = seedDict[targetClassNorm] || seedDict[classe] || [];
      classStudents = foundList.map(s => ({
        name: s.name,
        class: classe,
        section: section,
        photo: s.photo || ''
      }));
    }

    // Toujours trier les élèves par ordre alphabétique strict (A -> Z)
    classStudents.sort((a, b) => String(a.name || '').trim().localeCompare(String(b.name || '').trim(), 'fr', { sensitivity: 'base', numeric: true }));

    // 2. Déterminer la liste des matières de la classe (strictement filtrée pour les classes notées du bulletin)
    const planExtracted = await extractClassSubjectsAndTeachersFromPlan(db, section, classe);
    const fallbackSubjects = (section === 'garcons' || section === 'filles')
      ? ['Mathématiques', 'Français', 'Anglais', 'Arabe', 'Éducation Islamique', 'SVT', 'Physique-Chimie', 'Histoire-Géo', 'Informatique']
      : ['Français', 'Mathématiques', 'Anglais', 'Arabe', 'Éducation Islamique', 'Éveil Scientifique', 'Arts Plastiques'];

    const restrictedBulletinSubjects = resolveBulletinSubjectsForClass(classe, planExtracted.subjects || []);
    const allClassSubjects = restrictedBulletinSubjects
      ? restrictedBulletinSubjects
      : ((planExtracted.subjects && planExtracted.subjects.length > 0) ? planExtracted.subjects : fallbackSubjects);
    const planSubjectTeachersMap = planExtracted.subjectTeachers || new Map();

    // 3. Filtrer selon les matières sélectionnées par l'administrateur lors du téléchargement / impression
    let selectedSubjectsList = [];
    if (rawSelectedSubjects && String(rawSelectedSubjects).trim()) {
      try {
        const parsed = JSON.parse(String(rawSelectedSubjects));
        if (Array.isArray(parsed)) {
          selectedSubjectsList = parsed.map(s => String(s || '').trim()).filter(Boolean);
        }
      } catch (e) {
        selectedSubjectsList = String(rawSelectedSubjects).split(',').map(s => s.trim()).filter(Boolean);
      }
    } else if (subject && subject !== 'all') {
      selectedSubjectsList = [String(subject).trim()];
    }

    let subjectsToBuild = allClassSubjects;
    if (selectedSubjectsList.length > 0) {
      const filtered = allClassSubjects.filter(s =>
        selectedSubjectsList.some(sel => sel.toLowerCase() === s.toLowerCase() || doesSubjectMatchBulletinEntry(sel, s))
      );
      if (filtered.length > 0) {
        subjectsToBuild = filtered;
      } else if (restrictedBulletinSubjects) {
        subjectsToBuild = [];
      } else {
        subjectsToBuild = selectedSubjectsList;
      }
    }

    // 4. Récupérer toutes les notes enregistrées pour cette classe et ce semestre (les plus récentes en premier)
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const sectionNormBulletin = String(section || 'garcons').trim().toLowerCase();
    const semClean = String(semester || '1').trim();
    const semNum = semClean.replace(/^s(emestre\s*)?/i, '').trim();
    const semesterVariants = Array.from(new Set([semClean, semNum, `S${semNum}`, `Semestre ${semNum}`].filter(Boolean)));
    const allClassGrades = await db.collection('studentGrades').find({
      section: { $in: Array.from(new Set([section, sectionNormBulletin].filter(Boolean))) },
      semester: { $in: semesterVariants }
    }).toArray();
    const savedGrades = allClassGrades
      .filter(g => String(g.section || '').trim().toLowerCase() === sectionNormBulletin && (g.classe === classe || isClassMatchServer(g.classe, classe)))
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());

    // 5. Récupérer les évaluations de la section + auto-validation des devoirs > 2 semaines (10/10 et Fait)
    const evalSectionFilter = section === 'garcons'
      ? { $or: [{ section: 'garcons' }, { section: { $exists: false } }] }
      : { section: section };
    const rawEvaluations = await db.collection('evaluations').find(evalSectionFilter).toArray();
    const sectionPlans = await db.collection('plans').find({
      $or: [{ section: section }, { _id: new RegExp(`^${section}_`) }, { _id: section }]
    }).toArray().catch(() => []);
    const allEvaluations = buildTwoWeekAutoEvaluationsForSection(sectionPlans, rawEvaluations, classStudents, section);

    // 6. Récupérer les liaisons enseignants-matières
    const subTeacherDocs = await db.collection('class_subject_teachers').find({ section }).toArray();

    const getTeacherForSubject = (subj, savedGradeDoc) => {
      if (savedGradeDoc && savedGradeDoc.teacher && String(savedGradeDoc.teacher).trim() && String(savedGradeDoc.teacher).trim() !== '—') {
        return String(savedGradeDoc.teacher).trim();
      }
      if (planSubjectTeachersMap.has(subj)) {
        return planSubjectTeachersMap.get(subj);
      }
      for (const [k, v] of planSubjectTeachersMap.entries()) {
        if (doesSubjectMatchBulletinEntry(k, subj) && v) return v;
      }
      const matchedAlias = resolveSectionTeacher(section, classe, subj, '', subTeacherDocs);
      if (matchedAlias && matchedAlias !== '—') return matchedAlias;
      const aliases = BULLETIN_SUBJECT_ALIASES[subj] || [];
      for (const alias of aliases) {
        const res = resolveSectionTeacher(section, classe, alias, '', subTeacherDocs);
        if (res && res !== '—') return res;
      }
      return matchedAlias;
    };

    // Fonction de calcul strict (arrondi à l'unité pour CW et HW, case vide si note non saisie) pour un élève et une matière
    const computeStudentSubjectGrade = (stName, subj) => {
      const normStName = normalizeStudentName(stName);
      const saved = savedGrades.find(g => 
        normalizeStudentName(g.studentName || '') === normStName &&
        doesSubjectMatchBulletinEntry(g.subject, subj)
      );

      const stEvals = allEvaluations.filter(ev => {
        const evNorm = normalizeStudentName(ev.studentName || '');
        return (evNorm === normStName || evNorm.includes(normStName)) && doesSubjectMatchBulletinEntry(ev.subject, subj);
      });

      let computedHw = '';
      let computedCw = '';

      if (stEvals.length > 0) {
        const participations = [];
        const behaviors = [];
        const statuses = [];
        stEvals.forEach(ev => {
          const p = parseFloat(ev.participation);
          const b = parseFloat(ev.behavior);
          if (!isNaN(p)) participations.push(p);
          if (!isNaN(b)) behaviors.push(b);
          if (ev.status) statuses.push(ev.status);
        });

        // Calcul cumulé de CW sur /20 (ou /30 pour PEI1) ARRONDI À L'UNITÉ
        if (participations.length > 0 || behaviors.length > 0) {
          const avgB = behaviors.length > 0 ? (behaviors.reduce((a, b) => a + b, 0) / behaviors.length) : (participations.length > 0 ? (participations.reduce((a, b) => a + b, 0) / participations.length) : 10);
          const avgP = participations.length > 0 ? (participations.reduce((a, b) => a + b, 0) / participations.length) : avgB;
          const score10 = Math.min(10, Math.max(0, (avgB + avgP) / 2));
          const cwVal = Math.min(maxCw, Math.max(0, Math.round((score10 / 10) * maxCw)));
          if (cwVal > 0) computedCw = cwVal;
        }

        // Calcul cumulé de HW sur /20 (Fait = 100%, Partiellement Fait = 50%, Non Fait = 0%) ARRONDI À L'UNITÉ
        const activeStatuses = statuses.filter(s => s !== 'Absent');
        if (activeStatuses.length > 0) {
          const done = activeStatuses.filter(s => s === 'Fait').length;
          const partial = activeStatuses.filter(s => s === 'Partiellement Fait').length;
          const hwPts = (done * 20.0) + (partial * 10.0);
          const hwVal = Math.min(20, Math.max(0, Math.round(hwPts / activeStatuses.length)));
          if (hwVal > 0) computedHw = hwVal;
        }
      }

      const isSavedGradeNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;
      const hw = (saved && isSavedGradeNum(saved.hw))
        ? Math.round(Number(saved.hw))
        : computedHw;
      const cw = (saved && isSavedGradeNum(saved.cw))
        ? Math.round(Number(saved.cw))
        : computedCw;
      const evaluation = (saved && isSavedGradeNum(saved.evaluation))
        ? Number(saved.evaluation)
        : '';
      const examen = (saved && isSavedGradeNum(saved.examen))
        ? Number(saved.examen)
        : '';

      const hasAnySavedGrade = hw !== '' || cw !== '' || evaluation !== '' || examen !== '';
      const rawTotal = Math.round((Number(hw) || 0) + (Number(cw) || 0) + (Number(evaluation) || 0) + (Number(examen) || 0));
      const totalSubj = hasAnySavedGrade ? rawTotal : '';

      let appreciation = '';
      let mention = '';
      if (totalSubj !== '') {
        if (totalSubj >= 90) { appreciation = 'Excellent travail, élève brillant et régulier.'; mention = 'Excellent'; }
        else if (totalSubj >= 80) { appreciation = 'Très bon travail, résultats très satisfaisants.'; mention = 'Très Bien'; }
        else if (totalSubj >= 70) { appreciation = 'Bon travail, implication constante.'; mention = 'Bien'; }
        else if (totalSubj >= 60) { appreciation = 'Ensemble satisfaisant, poursuivez vos efforts.'; mention = 'Assez Bien'; }
        else if (totalSubj >= 50) { appreciation = 'Résultats passables, intensifiez les révisions.'; mention = 'Passable'; }
        else { appreciation = 'En cours d\'acquisition, poursuivez les efforts.'; mention = 'En cours'; }
      }

      const teacherName = getTeacherForSubject(subj, saved);

      return {
        subject: subj,
        teacher: teacherName,
        hw,
        cw,
        evaluation,
        examen,
        total: totalSubj,
        appreciation,
        mention
      };
    };

    // 7. Construire les fiches de notes par matière pour les matières sélectionnées
    const subjectSheets = subjectsToBuild.map(subj => {
      const teacherName = getTeacherForSubject(subj, null);

      const subjStudents = classStudents.map(st => {
        const stName = (st.name || '').trim();
        const res = computeStudentSubjectGrade(stName, subj);
        return {
          studentName: stName,
          photo: st.photo || '',
          birthday: st.birthday || '',
          hw: res.hw,
          cw: res.cw,
          evaluation: res.evaluation,
          examen: res.examen,
          total: res.total,
          appreciation: res.appreciation,
          mention: res.mention
        };
      });

      // Calcul du rang selon la note décroissante sans altérer l'ordre alphabétique des élèves
      const rankedByGrade = [...subjStudents].sort((a, b) => (Number(b.total) || 0) - (Number(a.total) || 0));
      rankedByGrade.forEach((s, idx) => {
        s.rank = (Number(s.total) || 0) > 0 ? (idx + 1) : '';
      });
      // Maintenir impérativement l'ordre alphabétique (A -> Z) des noms d'élèves
      subjStudents.sort((a, b) => String(a.studentName || '').trim().localeCompare(String(b.studentName || '').trim(), 'fr', { sensitivity: 'base', numeric: true }));

      const totals = subjStudents.map(s => Number(s.total) || 0).filter(t => t > 0);
      const subjAvg = totals.length > 0 ? Math.round((totals.reduce((a, b) => a + b, 0) / totals.length) * 10) / 10 : '';
      const subjMax = totals.length > 0 ? Math.max(...totals) : '';
      const subjMin = totals.length > 0 ? Math.min(...totals) : '';
      const passCount = totals.filter(t => t >= 50).length;
      const successRate = totals.length > 0 ? Math.round((passCount / totals.length) * 100) : '';

      return {
        subject: subj,
        teacher: teacherName,
        classe,
        section,
        semester,
        isPei1,
        maxHw,
        maxCw,
        maxEval,
        maxExam,
        students: subjStudents,
        stats: {
          totalStudents: subjStudents.length,
          classAverage: subjAvg,
          maxGrade: subjMax,
          minGrade: subjMin,
          successRate
        }
      };
    });

    // 8. Construire les bulletins récapitulatifs par élève uniquement avec les matières sélectionnées (issues du plan hebdo)
    const studentsBulletins = classStudents.map(st => {
      const stName = (st.name || '').trim();
      const subjectResults = [];
      let totalPoints = 0;
      let gradedSubjectsCount = 0;

      subjectsToBuild.forEach(subj => {
        const res = computeStudentSubjectGrade(stName, subj);
        if (res.total !== '' && Number(res.total) > 0) {
          totalPoints += Number(res.total);
          gradedSubjectsCount++;
        }
        subjectResults.push(res);
      });

      const generalAverage = gradedSubjectsCount > 0 ? Math.round((totalPoints / gradedSubjectsCount) * 10) / 10 : '';
      let mention = '';
      if (generalAverage !== '') {
        if (generalAverage >= 85) mention = 'Très Bien (Félicitations)';
        else if (generalAverage >= 75) mention = 'Bien (Compliments)';
        else if (generalAverage >= 65) mention = 'Assez Bien (Encouragements)';
        else if (generalAverage >= 50) mention = 'Passable / Satisfaisant';
        else mention = 'En cours d\'acquisition';
      }

      return {
        studentName: stName,
        photo: st.photo || '',
        birthday: st.birthday || '',
        subjects: subjectResults,
        generalAverage,
        mention
      };
    });

    // Calcul du rang selon la moyenne générale décroissante sans altérer l'ordre alphabétique des élèves
    const rankedBulletins = [...studentsBulletins].sort((a, b) => (Number(b.generalAverage) || 0) - (Number(a.generalAverage) || 0));
    rankedBulletins.forEach((st, idx) => {
      st.rank = (Number(st.generalAverage) || 0) > 0 ? (idx + 1) : '';
    });
    // Maintenir impérativement l'ordre alphabétique (A -> Z) des noms d'élèves
    studentsBulletins.sort((a, b) => String(a.studentName || '').trim().localeCompare(String(b.studentName || '').trim(), 'fr', { sensitivity: 'base', numeric: true }));

    const averagesList = studentsBulletins.map(s => Number(s.generalAverage) || 0).filter(a => a > 0);
    const classAvg = averagesList.length > 0 ? Math.round((averagesList.reduce((a, b) => a + b, 0) / averagesList.length) * 10) / 10 : '';
    const maxAvg = averagesList.length > 0 ? Math.max(...averagesList) : '';
    const minAvg = averagesList.length > 0 ? Math.min(...averagesList) : '';

    res.json({
      success: true,
      classe,
      section,
      semester,
      subject,
      isPei1,
      maxHw,
      maxCw,
      maxEval,
      maxExam,
      allClassSubjects,
      subjects: subjectsToBuild,
      subjectSheets,
      students: studentsBulletins,
      classStats: {
        totalStudents: studentsBulletins.length,
        classAverage: classAvg,
        maxAverage: maxAvg,
        minAverage: minAvg
      }
    });
  } catch (err) {
    console.error('Erreur GET /api/class-bulletins-data:', err);
    res.status(500).json({ success: false, error: err.message, students: [], subjectSheets: [] });
  }
});

app.get('/api/student-grades', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const { section, classe, subject, semester } = req.query;
    const db = await connectToDatabase();
    const query = {};
    if (section) {
      const secNorm = String(section).trim().toLowerCase();
      query.section = { $in: Array.from(new Set([section, secNorm].filter(Boolean))) };
    }
    if (semester) {
      const semClean = String(semester).trim();
      const semNum = semClean.replace(/^s(emestre\s*)?/i, '').trim();
      query.semester = { $in: Array.from(new Set([semClean, semNum, `S${semNum}`, `Semestre ${semNum}`].filter(Boolean))) };
    }
    const rawGrades = await db.collection('studentGrades').find(query).toArray();
    const grades = rawGrades
      .filter(g => {
        if (section && String(g.section || '').trim().toLowerCase() !== String(section).trim().toLowerCase()) return false;
        if (classe && !(g.classe === classe || isClassMatchServer(g.classe, classe))) return false;
        if (subject && !doesSubjectMatchBulletinEntry(g.subject, subject)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
    res.json({ grades });
  } catch (error) {
    console.error('Erreur GET /api/student-grades:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/student-grades', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { section, classe, subject, teacher, semester, studentGrades } = req.body;
    if (!section || !classe || !subject || !semester || !Array.isArray(studentGrades)) {
      return res.status(400).json({ success: false, message: 'Paramètres manquants ou invalides.' });
    }
    const sectionNorm = String(section).trim().toLowerCase();
    const cleanClasse = String(classe).trim();
    const cleanSubject = String(subject).trim();
    const semClean = String(semester).trim();
    const semNum = semClean.replace(/^s(emestre\s*)?/i, '').trim();
    const semCanon = (semNum === '1' || semNum === '2') ? `S${semNum}` : semClean;
    const semesterVariants = Array.from(new Set([semClean, semNum, semCanon, `S${semNum}`, `Semestre ${semNum}`].filter(Boolean)));
    const sectionVariants = Array.from(new Set([section, sectionNorm].filter(Boolean)));

    const db = await connectToDatabase();
    const col = db.collection('studentGrades');
    const nowIso = new Date().toISOString();

    const parseGradeOrNull = (val) => {
      if (val === '' || val === null || val === undefined) return null;
      const normalized = String(val).replace(',', '.').trim();
      if (normalized === '') return null;
      const num = Number(normalized);
      if (!Number.isFinite(num) || num < 0) return null;
      return num;
    };

    // Charger les entrées existantes correspondantes pour mettre à jour sans créer de doublons fantômes
    const existingCandidates = await col.find({
      section: { $in: sectionVariants },
      semester: { $in: semesterVariants }
    }).toArray();
    const existingMatching = existingCandidates
      .filter(g => {
        if (String(g.section || '').trim().toLowerCase() !== sectionNorm) return false;
        if (!(g.classe === cleanClasse || isClassMatchServer(g.classe, cleanClasse))) return false;
        return doesSubjectMatchBulletinEntry(g.subject, cleanSubject);
      })
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());

    const gradeOps = [];
    let savedCount = 0;

    for (const sg of studentGrades) {
      const studentName = String(sg?.studentName || '').trim();
      if (!studentName) continue;
      const normName = normalizeStudentName(studentName);

      const hwRaw = parseGradeOrNull(sg.hw);
      const cwRaw = parseGradeOrNull(sg.cw);
      const hwParsed = hwRaw === null ? null : Math.round(hwRaw);
      const cwParsed = cwRaw === null ? null : Math.round(cwRaw);
      const evalParsed = parseGradeOrNull(sg.evaluation);
      const examParsed = parseGradeOrNull(sg.examen);

      const hasAnyGrade = hwParsed !== null || cwParsed !== null || evalParsed !== null || examParsed !== null;
      const sumVal = Math.round((hwParsed ?? 0) + (cwParsed ?? 0) + (evalParsed ?? 0) + (examParsed ?? 0));
      const totalParsed = hasAnyGrade ? sumVal : null;

      const docFields = {
        section: sectionNorm,
        classe: cleanClasse,
        subject: cleanSubject,
        semester: semCanon,
        studentName,
        teacher: String(teacher || '').trim(),
        hw: hwParsed,
        cw: cwParsed,
        evaluation: evalParsed,
        examen: examParsed,
        total: totalParsed,
        updatedAt: nowIso
      };

      const matchingDocs = existingMatching.filter(g => normalizeStudentName(g.studentName || '') === normName);
      if (matchingDocs.length > 0) {
        const primaryDoc = matchingDocs[0];
        gradeOps.push({
          updateOne: {
            filter: { _id: primaryDoc._id },
            update: { $set: docFields },
            upsert: false
          }
        });
        for (let i = 1; i < matchingDocs.length; i++) {
          if (matchingDocs[i]._id !== undefined && matchingDocs[i]._id !== primaryDoc._id) {
            gradeOps.push({
              deleteOne: { filter: { _id: matchingDocs[i]._id } }
            });
          }
        }
      } else {
        gradeOps.push({
          updateOne: {
            filter: { section: sectionNorm, classe: cleanClasse, subject: cleanSubject, semester: semCanon, studentName },
            update: { $set: docFields },
            upsert: true
          }
        });
      }
      savedCount++;
    }

    if (gradeOps.length > 0) {
      await col.bulkWrite(gradeOps);
    }

    if (typeof db.flushToDisk === 'function') {
      await db.flushToDisk();
    } else if (typeof db.saveToDisk === 'function') {
      db.saveToDisk();
    }
    invalidateSectionCaches(sectionNorm);
    res.json({
      success: true,
      message: `Notes enregistrées avec succès (${savedCount} élève(s)).`,
      savedCount,
      section: sectionNorm,
      classe: cleanClasse,
      subject: cleanSubject,
      semester: semCanon
    });
  } catch (error) {
    console.error('Erreur POST /api/student-grades:', error);
    res.status(500).json({ success: false, message: error.message, error: error.message });
  }
});

// Toujours renvoyer une réponse JSON propre pour toute route /api/* inconnue
app.use('/api', (req, res) => {
  return res.status(404).json({
    success: false,
    error: 'Route API introuvable',
    message: `La route API ${req.method} ${req.originalUrl} n'existe pas.`
  });
});

// Middleware de gestion d'erreur global et fallback si base de données déconnectée
app.use((err, req, res, next) => {
  if (err.name === 'MongooseError' || err.name === 'MongoNetworkError' || err.name === 'MongoServerSelectionError' || (err.message && err.message.includes('buffering timed out'))) {
    console.warn('[AI Studio] Base de données hors ligne — réponse de secours renvoyée');
    if (req.method === 'GET') {
      return res.json(req.path.endsWith('s') || req.path.endsWith('s/') ? [] : {});
    }
    return res.status(503).json({ error: 'Service temporairement indisponible (base de données hors ligne)' });
  }
  console.error('Erreur non gérée:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Erreur interne du serveur' });
  }
});

// Configuration Port et Host — Port 3000 requis pour l'environnement AI Studio
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// Ne démarrer le serveur d'écoute HTTP que si on n'est pas sur Vercel ni Cloudflare Workers (géré par worker.mjs)
if (!process.env.VERCEL && !IS_CLOUDFLARE_WORKER) {
  const server = app.listen(PORT, HOST, () => {
    console.log(`✅ Server is running and listening on http://${HOST}:${PORT}`);
    console.log(`🚀 Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`🔑 IA Provider: ${USE_GROQ ? 'GROQ (llama-3.3-70b)' : 'GEMINI'}`);
    console.log(`📊 MongoDB: ${MONGO_URL ? '✅ Configured' : '❌ Missing'}`);
    console.log(`📄 Templates: ${LESSON_TEMPLATE_URL && WORD_TEMPLATE_URL ? '✅ Configured' : '❌ Missing'}`);
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('error', (err) => {
    console.error('⚠️ HTTP Server error:', err.message);
  });
}

// Enregistrer l'instance globale pour éviter les rechargements multiples
global.appInstance = app;

// Export obligatoire pour Vercel Serverless Functions et Cloudflare Workers (worker.mjs)
module.exports = app;

