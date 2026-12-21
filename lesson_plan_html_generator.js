// ============================================================================
// LESSON PLAN HTML GENERATOR - Export HTML Imprimable A4 (Marges A4 officielles)
// Regroupe tous les plans de leçon de la semaine d'un enseignant dans un seul
// fichier HTML imprimable, fidèle au design du plan de leçon Word, avec
// l'en-tête officiel Google Drive intégré en base64 (impression 100% hors-ligne).
// ============================================================================

const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const fetch = require('node-fetch');

const OFFICIAL_HEADER_DRIVE_URL = 'https://drive.google.com/uc?export=download&id=1nhRiukXpw2MaNekhxPzKLlY0oIppUt_D';
const LOCAL_HEADER_FALLBACK_PATH = path.join(__dirname, 'public', 'lesson-plan-header.png');

let cachedHeaderDataUri = null;
let cachedHeaderExpiresAt = 0;
let headerFetchInFlight = null;
const HEADER_CACHE_TTL_MS = 60 * 60 * 1000; // 1 heure

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function containsArabic(text) {
  if (!text || typeof text !== 'string') return false;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

function detectLang(lesson) {
  const sample = `${lesson.Matiere || ''} ${lesson.Lecon || ''} ${lesson.TitreUnite || ''} ${lesson.Objectifs || ''}`;
  if (containsArabic(sample)) return 'ar';
  const mat = String(lesson.Matiere || '').toLowerCase();
  if (/\b(english|anglais|science|math)\b/i.test(mat) && /\b(unit|lesson|homework|objectives|students)\b/i.test(sample)) {
    return 'en';
  }
  if (/anglais|english/i.test(mat) && !/[éèêàùçôî]/i.test(sample)) return 'en';
  return 'fr';
}

function formatMultilineHtml(text) {
  if (!text) return '<span class="empty-val">—</span>';
  const lines = String(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1));
  if (lines.length === 0) return '<span class="empty-val">—</span>';
  return lines.map(l => escapeHtml(l)).join('<br>');
}

function formatObjectivesHtml(text) {
  if (!text) return '<span class="empty-val">—</span>';
  const lines = String(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '<span class="empty-val">—</span>';
  const bulletLines = lines.map(l => l.replace(/^[-•*▪▶]\s*/, '').trim()).filter(Boolean);
  if (bulletLines.length === 0) return '<span class="empty-val">—</span>';
  return `<ul class="lp-obj-list">${bulletLines.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

// Chargement + mise en cache mémoire de l'image d'en-tête officielle (Google Drive -> fallback disque local)
async function getOfficialLessonHeaderDataUri() {
  const now = Date.now();
  if (cachedHeaderDataUri && now < cachedHeaderExpiresAt) {
    return cachedHeaderDataUri;
  }
  if (headerFetchInFlight) return headerFetchInFlight;

  headerFetchInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const resp = await fetch(OFFICIAL_HEADER_DRIVE_URL, {
          redirect: 'follow',
          signal: controller.signal
        });
        if (resp.ok) {
          const contentType = String(resp.headers.get('content-type') || 'image/png').split(';')[0].trim();
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf && buf.length > 500 && contentType.startsWith('image/')) {
            cachedHeaderDataUri = `data:${contentType};base64,${buf.toString('base64')}`;
            cachedHeaderExpiresAt = Date.now() + HEADER_CACHE_TTL_MS;
            return cachedHeaderDataUri;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      // Bascule silencieuse sur la copie locale haute définition
    }

    try {
      if (fs.existsSync(LOCAL_HEADER_FALLBACK_PATH)) {
        const localBuf = await fs.promises.readFile(LOCAL_HEADER_FALLBACK_PATH);
        if (localBuf && localBuf.length > 500) {
          cachedHeaderDataUri = `data:image/png;base64,${localBuf.toString('base64')}`;
          cachedHeaderExpiresAt = Date.now() + HEADER_CACHE_TTL_MS;
          return cachedHeaderDataUri;
        }
      }
    } catch (e) {}

    return OFFICIAL_HEADER_DRIVE_URL;
  })();

  try {
    return await headerFetchInFlight;
  } finally {
    headerFetchInFlight = null;
  }
}

// ============================================================================
// CONVERTISSEUR OOXML (DOCX word/document.xml) -> HTML FIDÈLE AU MODÈLE WORD
// Utilisé automatiquement si un vrai modèle Word personnalisé (.docx avec
// tableaux) est configuré via LESSON_TEMPLATE_URL ou stocké en base MongoDB.
// ============================================================================

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getAttr(tagXml, attrName) {
  if (!tagXml) return '';
  const re = new RegExp(`\\b${attrName}\\s*=\\s*"([^"]*)"`, 'i');
  const m = tagXml.match(re);
  return m ? m[1] : '';
}

function sanitizeHexColor(val) {
  if (!val) return '';
  const clean = String(val).replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `#${clean}`;
  return '';
}

function extractTopLevelChildren(xmlStr, allowedTags) {
  const results = [];
  const tagSet = new Set(allowedTags);
  let i = 0;
  const len = xmlStr.length;

  while (i < len) {
    const lt = xmlStr.indexOf('<', i);
    if (lt === -1) break;
    if (xmlStr[lt + 1] === '/' || xmlStr[lt + 1] === '?' || xmlStr[lt + 1] === '!') {
      const gt = xmlStr.indexOf('>', lt + 1);
      i = gt === -1 ? len : gt + 1;
      continue;
    }
    const nameMatch = xmlStr.slice(lt + 1, lt + 60).match(/^([a-zA-Z0-9:_-]+)/);
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[1];
    const openEnd = xmlStr.indexOf('>', lt + 1);
    if (openEnd === -1) break;

    const isSelfClosing = xmlStr[openEnd - 1] === '/';
    if (isSelfClosing) {
      if (tagSet.has(tagName)) {
        results.push({ tag: tagName, xml: xmlStr.slice(lt, openEnd + 1), inner: '' });
      }
      i = openEnd + 1;
      continue;
    }

    // Trouver la balise fermante correspondante en gérant l'imbrication
    let depth = 1;
    let cursor = openEnd + 1;
    const openTokenRe = new RegExp(`<(\\/)?${tagName.replace(':', '\\:')}(?=[\\s/>])`, 'g');
    openTokenRe.lastIndex = cursor;
    let closeStart = -1;
    let closeEnd = -1;

    while (depth > 0) {
      const m = openTokenRe.exec(xmlStr);
      if (!m) break;
      const isClose = Boolean(m[1]);
      const gt = xmlStr.indexOf('>', m.index);
      if (gt === -1) break;
      if (isClose) {
        depth--;
        if (depth === 0) {
          closeStart = m.index;
          closeEnd = gt + 1;
          break;
        }
      } else {
        const selfClose = xmlStr[gt - 1] === '/';
        if (!selfClose) depth++;
      }
      openTokenRe.lastIndex = gt + 1;
    }

    if (closeEnd === -1) {
      i = openEnd + 1;
      continue;
    }

    if (tagSet.has(tagName)) {
      results.push({
        tag: tagName,
        xml: xmlStr.slice(lt, closeEnd),
        inner: xmlStr.slice(openEnd + 1, closeStart)
      });
    }
    i = closeEnd;
  }
  return results;
}

function renderOoxmlRun(runInner) {
  let styleParts = [];
  const rPrMatch = runInner.match(/<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/);
  let isRtlRun = false;
  if (rPrMatch) {
    const rPr = rPrMatch[1];
    if (/<w:b\b(?![^>]*w:val="0"|[^>]*w:val="false")/.test(rPr)) styleParts.push('font-weight:700');
    if (/<w:i\b(?![^>]*w:val="0"|[^>]*w:val="false")/.test(rPr)) styleParts.push('font-style:italic');
    if (/<w:u\b(?![^>]*w:val="none")/.test(rPr)) styleParts.push('text-decoration:underline');
    const colorMatch = rPr.match(/<w:color\b[^>]*w:val="([^"]+)"/);
    if (colorMatch) {
      const hex = sanitizeHexColor(colorMatch[1]);
      if (hex) styleParts.push(`color:${hex}`);
    }
    const szMatch = rPr.match(/<w:sz\b[^>]*w:val="(\d+)"/);
    if (szMatch) {
      const pt = Math.max(7.5, Math.min(24, Number(szMatch[1]) / 2));
      styleParts.push(`font-size:${pt}pt`);
    }
    if (/<w:rtl\b(?![^>]*w:val="0"|[^>]*w:val="false")/.test(rPr)) {
      isRtlRun = true;
    }
  }

  // Ignorer les dessins/images intégrées dans le corps Word (l'en-tête officiel Drive remplace le logo)
  const cleanedInner = runInner
    .replace(/<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/g, '')
    .replace(/<w:drawing\b[^>]*>[\s\S]*?<\/w:drawing>/g, '')
    .replace(/<w:pict\b[^>]*>[\s\S]*?<\/w:pict>/g, '');

  let html = '';
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
  let m;
  while ((m = tokenRe.exec(cleanedInner)) !== null) {
    if (m[0].startsWith('<w:br')) {
      html += '<br>';
    } else if (m[0].startsWith('<w:tab')) {
      html += '&nbsp;&nbsp;&nbsp;&nbsp;';
    } else if (m[1] !== undefined) {
      html += escapeHtml(decodeXmlEntities(m[1]));
    }
  }

  if (!html) return '';
  if (styleParts.length > 0 || isRtlRun) {
    const dirAttr = isRtlRun ? ' dir="rtl"' : '';
    const styleAttr = styleParts.length > 0 ? ` style="${styleParts.join(';')}"` : '';
    return `<span${dirAttr}${styleAttr}>${html}</span>`;
  }
  return html;
}

function renderOoxmlParagraph(pInner) {
  let styles = [];
  let isRtl = false;
  const pPrMatch = pInner.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/);
  if (pPrMatch) {
    const pPr = pPrMatch[1];
    const jcMatch = pPr.match(/<w:jc\b[^>]*w:val="([^"]+)"/);
    if (jcMatch) {
      const map = { left: 'left', start: 'left', right: 'right', end: 'right', center: 'center', both: 'justify' };
      if (map[jcMatch[1]]) styles.push(`text-align:${map[jcMatch[1]]}`);
    }
    if (/<w:bidi\b(?![^>]*w:val="0"|[^>]*w:val="false")/.test(pPr)) {
      isRtl = true;
    }
    const shdMatch = pPr.match(/<w:shd\b[^>]*w:fill="([^"]+)"/);
    if (shdMatch) {
      const hex = sanitizeHexColor(shdMatch[1]);
      if (hex && hex.toLowerCase() !== '#ffffff') styles.push(`background-color:${hex};padding:2px 5px`);
    }
  }

  const runs = extractTopLevelChildren(pInner, ['w:r', 'w:hyperlink']);
  let content = '';
  for (const node of runs) {
    if (node.tag === 'w:r') {
      content += renderOoxmlRun(node.inner);
    } else if (node.tag === 'w:hyperlink') {
      const innerRuns = extractTopLevelChildren(node.inner, ['w:r']);
      content += innerRuns.map(r => renderOoxmlRun(r.inner)).join('');
    }
  }

  if (!content.trim()) {
    return '<p class="word-p word-p-empty">&nbsp;</p>';
  }
  if (!isRtl && containsArabic(content.replace(/<[^>]+>/g, ''))) {
    isRtl = true;
  }
  const dirAttr = isRtl ? ' dir="rtl"' : '';
  const styleAttr = styles.length > 0 ? ` style="${styles.join(';')}"` : '';
  return `<p class="word-p"${dirAttr}${styleAttr}>${content}</p>`;
}

function renderOoxmlTable(tblInner) {
  // Largeurs de colonnes depuis w:tblGrid
  const gridCols = [];
  const gridMatch = tblInner.match(/<w:tblGrid\b[^>]*>([\s\S]*?)<\/w:tblGrid>/);
  if (gridMatch) {
    const colRe = /<w:gridCol\b[^>]*w:w="(\d+)"/g;
    let cm;
    while ((cm = colRe.exec(gridMatch[1])) !== null) {
      gridCols.push(Number(cm[1]));
    }
  }
  const totalGridW = gridCols.reduce((a, b) => a + b, 0);

  const tblPrMatch = tblInner.match(/<w:tblPr\b[^>]*>([\s\S]*?)<\/w:tblPr>/);
  const isTblRtl = tblPrMatch ? /<w:bidiVisual\b(?![^>]*w:val="0")/.test(tblPrMatch[1]) : false;

  const rowNodes = extractTopLevelChildren(tblInner, ['w:tr']);
  // Pré-analyser vMerge pour calculer les rowspan correctement
  const gridRows = rowNodes.map(rNode => {
    const cellNodes = extractTopLevelChildren(rNode.inner, ['w:tc']);
    return cellNodes.map(cNode => {
      const tcPrMatch = cNode.inner.match(/<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/);
      const tcPr = tcPrMatch ? tcPrMatch[1] : '';
      const spanMatch = tcPr.match(/<w:gridSpan\b[^>]*w:val="(\d+)"/);
      const colspan = spanMatch ? Math.max(1, Number(spanMatch[1])) : 1;
      const vMergeMatch = tcPr.match(/<w:vMerge\b([^>]*)\/?>/);
      let vMerge = null;
      if (vMergeMatch) {
        const val = getAttr(vMergeMatch[1], 'w:val');
        vMerge = val === 'restart' ? 'restart' : 'continue';
      }
      const shdMatch = tcPr.match(/<w:shd\b[^>]*w:fill="([^"]+)"/);
      const bgColor = shdMatch ? sanitizeHexColor(shdMatch[1]) : '';
      const tcWMatch = tcPr.match(/<w:tcW\b[^>]*w:w="(\d+)"/);
      const widthTwips = tcWMatch ? Number(tcWMatch[1]) : 0;
      const vAlignMatch = tcPr.match(/<w:vAlign\b[^>]*w:val="([^"]+)"/);
      const vAlign = vAlignMatch ? vAlignMatch[1] : '';

      const children = extractTopLevelChildren(cNode.inner, ['w:p', 'w:tbl']);
      const innerHtml = children.map(ch => (ch.tag === 'w:tbl' ? renderOoxmlTable(ch.inner) : renderOoxmlParagraph(ch.inner))).join('');

      return {
        colspan,
        rowspan: 1,
        vMerge,
        skip: false,
        bgColor,
        widthTwips,
        vAlign,
        innerHtml
      };
    });
  });

  // Résoudre vMerge (rowspan)
  const colTracker = [];
  for (let r = 0; r < gridRows.length; r++) {
    let colIdx = 0;
    for (const cell of gridRows[r]) {
      if (cell.vMerge === 'continue' && colTracker[colIdx]) {
        colTracker[colIdx].rowspan += 1;
        cell.skip = true;
      } else {
        for (let k = 0; k < cell.colspan; k++) {
          colTracker[colIdx + k] = cell;
        }
      }
      colIdx += cell.colspan;
    }
  }

  let colgroupHtml = '';
  if (totalGridW > 0 && gridCols.length > 0) {
    colgroupHtml = `<colgroup>${gridCols.map(w => `<col style="width:${((w / totalGridW) * 100).toFixed(2)}%">`).join('')}</colgroup>`;
  }

  const rowsHtml = gridRows.map(row => {
    const cellsHtml = row
      .filter(c => !c.skip)
      .map(c => {
        const attrs = [];
        if (c.colspan > 1) attrs.push(`colspan="${c.colspan}"`);
        if (c.rowspan > 1) attrs.push(`rowspan="${c.rowspan}"`);
        const styles = [];
        if (c.bgColor && c.bgColor.toLowerCase() !== '#ffffff') {
          styles.push(`background-color:${c.bgColor}`);
        }
        if (c.vAlign === 'center') styles.push('vertical-align:middle');
        else if (c.vAlign === 'bottom') styles.push('vertical-align:bottom');
        if (!totalGridW && c.widthTwips > 0) {
          const pct = Math.min(100, Math.round((c.widthTwips / 10000) * 100));
          if (pct > 3) styles.push(`width:${pct}%`);
        }
        if (styles.length > 0) attrs.push(`style="${styles.join(';')}"`);
        return `<td ${attrs.join(' ')}>${c.innerHtml || '&nbsp;'}</td>`;
      })
      .join('');
    return `<tr>${cellsHtml}</tr>`;
  }).join('');

  return `<table class="word-native-table"${isTblRtl ? ' dir="rtl"' : ''}>${colgroupHtml}<tbody>${rowsHtml}</tbody></table>`;
}

/**
 * Convertit le corps d'un fichier .docx personnalisé (contenant des tableaux Word)
 * en fragment HTML fidèle au design Word d'origine.
 * Retourne null si le .docx provient du modèle basique de secours (sans tableaux).
 */
function tryConvertCustomDocxBufferToHtml(docxBuffer) {
  if (!docxBuffer || docxBuffer.length < 200) return null;
  try {
    const zip = new PizZip(docxBuffer);
    const docXmlFile = zip.file('word/document.xml');
    if (!docXmlFile) return null;
    const docXml = docXmlFile.asText();
    if (!docXml || !docXml.includes('<w:tbl')) {
      // Le modèle intégré basique de secours ne contient pas de tableaux Word :
      // on utilise alors notre mise en page Word structurée officielle haute fidélité.
      return null;
    }
    const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
    if (!bodyMatch) return null;

    const blocks = extractTopLevelChildren(bodyMatch[1], ['w:p', 'w:tbl']);
    if (blocks.length === 0) return null;

    const parts = [];
    for (const blk of blocks) {
      if (blk.tag === 'w:tbl') {
        parts.push(renderOoxmlTable(blk.inner));
      } else if (blk.tag === 'w:p') {
        const pHtml = renderOoxmlParagraph(blk.inner);
        // Ignorer les paragraphes vides tout en haut (souvent ancre de l'image d'en-tête Word)
        if (parts.length === 0 && pHtml.includes('word-p-empty')) continue;
        parts.push(pHtml);
      }
    }
    const joined = parts.join('\n').trim();
    return joined.length > 50 ? joined : null;
  } catch (err) {
    return null;
  }
}

// ============================================================================
// RENDU OFFICIEL FORMAT WORD A4 STRUCTURÉ (Fidèle à tous les champs du Word)
// ============================================================================

function renderStructuredWordLessonHtml(lesson) {
  const lang = detectLang(lesson);
  const isAr = lang === 'ar';
  const isEn = lang === 'en';
  const dirAttr = isAr ? 'rtl' : 'ltr';

  const L = isAr
    ? {
        docTitle: 'خطة تحضير الدرس',
        teacher: 'المعلم / الأستاذ',
        subject: 'المادة',
        classe: 'الفصل / الصف',
        week: 'الأسبوع',
        dayDate: 'اليوم والتاريخ',
        period: 'الحصة',
        unit: 'عنوان الوحدة',
        lessonTitle: 'عنوان الدرس',
        objectives: 'الأهداف التعليمية',
        methods: 'طرق التدريس',
        tools: 'الوسائل والأدوات التعليمية',
        progression: 'سير الدرس والأنشطة',
        timingCol: 'التوقيت / المرحلة',
        activityCol: 'المحتوى والأنشطة الصفية',
        resources: 'المصادر والمراجع',
        homework: 'الواجب المنزلي',
        diffTitle: 'التمايز البيداغوجي',
        diffSlow: 'الدعم والمعالجة (المتعثرون)',
        diffHigh: 'الإثراء والتعميق (المتفوقون)',
        diffAll: 'المقاربة الجماعية (جميع المتعلمين)'
      }
    : isEn
    ? {
        docTitle: 'LESSON PLAN',
        teacher: 'Teacher',
        subject: 'Subject',
        classe: 'Class',
        week: 'Week',
        dayDate: 'Day & Date',
        period: 'Period',
        unit: 'Unit Title',
        lessonTitle: 'Lesson Topic',
        objectives: 'Learning Objectives',
        methods: 'Teaching Methods',
        tools: 'Tools & Materials',
        progression: 'Lesson Procedure & Activities',
        timingCol: 'Timing / Stage',
        activityCol: 'Content & Classroom Activities',
        resources: 'Pedagogical Resources',
        homework: 'Homework',
        diffTitle: 'Differentiation',
        diffSlow: 'Support & Scaffolding',
        diffHigh: 'Extension & Challenge',
        diffAll: 'Whole-Class Approach'
      }
    : {
        docTitle: 'FICHE DE PRÉPARATION DE LEÇON',
        teacher: 'Enseignant',
        subject: 'Matière',
        classe: 'Classe',
        week: 'Semaine',
        dayDate: 'Jour & Date',
        period: 'Séance / Période',
        unit: 'Titre de l’unité',
        lessonTitle: 'Titre de la leçon',
        objectives: 'Objectifs d’apprentissage',
        methods: 'Méthodes d’enseignement',
        tools: 'Outils & Matériel',
        progression: 'Déroulement de la séance',
        timingCol: 'Minutage / Phase',
        activityCol: 'Contenu & Activités',
        resources: 'Ressources pédagogiques',
        homework: 'Devoirs à la maison',
        diffTitle: 'Différenciation pédagogique',
        diffSlow: 'Soutien & Remédiation',
        diffHigh: 'Approfondissement',
        diffAll: 'Démarche collective (Toute la classe)'
      };

  const dayDateStr = [lesson.Jour, lesson.Date].filter(Boolean).join(' — ') || '—';

  // Construire les lignes du tableau de déroulement (étapes structurées ou fallback Contenu/Deroulement)
  let stageRowsHtml = '';
  if (Array.isArray(lesson.etapes) && lesson.etapes.length > 0) {
    stageRowsHtml = lesson.etapes
      .map(st => {
        const phase = escapeHtml(st.phase || '');
        const duree = escapeHtml(st.duree || '');
        const act = formatMultilineHtml(st.activite || '');
        return `
          <tr>
            <td class="lp-stage-time">
              <div class="lp-stage-phase">${phase}</div>
              ${duree ? `<div class="lp-stage-dur">${duree}</div>` : ''}
            </td>
            <td class="lp-stage-act">${act}</td>
          </tr>`;
      })
      .join('');
  } else {
    stageRowsHtml = `
      <tr>
        <td class="lp-stage-time">${formatMultilineHtml(lesson.Deroulement || '45 min')}</td>
        <td class="lp-stage-act">${formatMultilineHtml(lesson.Contenu || '')}</td>
      </tr>`;
  }

  return `
    <div class="lp-structured-body" dir="${dirAttr}">
      <div class="lp-title-bar">${escapeHtml(L.docTitle)}</div>

      <table class="lp-word-table lp-meta-table">
        <tbody>
          <tr>
            <td class="lp-lbl" style="width:16%">${escapeHtml(L.teacher)}</td>
            <td class="lp-val" style="width:20%"><strong>${escapeHtml(lesson.NomEnseignant || '—')}</strong></td>
            <td class="lp-lbl" style="width:14%">${escapeHtml(L.subject)}</td>
            <td class="lp-val" style="width:22%"><strong>${escapeHtml(lesson.Matiere || '—')}</strong></td>
            <td class="lp-lbl" style="width:12%">${escapeHtml(L.classe)}</td>
            <td class="lp-val" style="width:16%"><strong>${escapeHtml(lesson.Classe || '—')}</strong></td>
          </tr>
          <tr>
            <td class="lp-lbl">${escapeHtml(L.week)}</td>
            <td class="lp-val">${escapeHtml(String(lesson.Semaine || '—'))}</td>
            <td class="lp-lbl">${escapeHtml(L.dayDate)}</td>
            <td class="lp-val">${escapeHtml(dayDateStr)}</td>
            <td class="lp-lbl">${escapeHtml(L.period)}</td>
            <td class="lp-val">${escapeHtml(String(lesson.Seance || '—'))}</td>
          </tr>
          <tr>
            <td class="lp-lbl">${escapeHtml(L.unit)}</td>
            <td class="lp-val" colspan="5">${formatMultilineHtml(lesson.TitreUnite)}</td>
          </tr>
          <tr>
            <td class="lp-lbl">${escapeHtml(L.lessonTitle)}</td>
            <td class="lp-val lp-lesson-topic" colspan="5"><strong>${formatMultilineHtml(lesson.Lecon)}</strong></td>
          </tr>
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table">
        <thead>
          <tr><th colspan="2">${escapeHtml(L.objectives)}</th></tr>
        </thead>
        <tbody>
          <tr><td colspan="2" class="lp-content-cell">${formatObjectivesHtml(lesson.Objectifs)}</td></tr>
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table">
        <thead>
          <tr>
            <th style="width:50%">${escapeHtml(L.methods)}</th>
            <th style="width:50%">${escapeHtml(L.tools)}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.Methodes)}</td>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.Outils)}</td>
          </tr>
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table lp-stages-table">
        <thead>
          <tr><th colspan="2">${escapeHtml(L.progression)}</th></tr>
          <tr class="lp-subhead-row">
            <td style="width:24%">${escapeHtml(L.timingCol)}</td>
            <td style="width:76%">${escapeHtml(L.activityCol)}</td>
          </tr>
        </thead>
        <tbody>
          ${stageRowsHtml}
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table">
        <thead>
          <tr>
            <th style="width:50%">${escapeHtml(L.resources)}</th>
            <th style="width:50%">${escapeHtml(L.homework)}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.Ressources)}</td>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.Devoirs)}</td>
          </tr>
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table lp-diff-table">
        <thead>
          <tr><th colspan="3">${escapeHtml(L.diffTitle)}</th></tr>
          <tr class="lp-subhead-row">
            <td style="width:33.33%">${escapeHtml(L.diffSlow)}</td>
            <td style="width:33.33%">${escapeHtml(L.diffHigh)}</td>
            <td style="width:33.34%">${escapeHtml(L.diffAll)}</td>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.DiffLents)}</td>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.DiffTresPerf)}</td>
            <td class="lp-content-cell">${formatMultilineHtml(lesson.DiffTous)}</td>
          </tr>
        </tbody>
      </table>
    </div>`;
}

/**
 * Génère un document HTML autonome imprimable au format A4 (marges A4 officielles)
 * regroupant TOUS les plans de leçon de la semaine d'un enseignant.
 *
 * @param {Object} params
 * @param {string} params.teacherName - Nom de l'enseignant
 * @param {string|number} params.weekDisplay - Numéro de semaine affiché
 * @param {string} params.sectionLabel - Libellé de la section
 * @param {Array<Object>} params.lessons - Liste ordonnée des plans de leçon de cet enseignant
 * @param {string} params.headerImageUri - Image d'en-tête (base64 data URI ou URL Drive)
 */
function buildTeacherWeeklyLessonPlansHtml({
  teacherName,
  weekDisplay,
  sectionLabel = '',
  lessons = [],
  headerImageUri = OFFICIAL_HEADER_DRIVE_URL
}) {
  const safeTeacher = escapeHtml(teacherName || 'Enseignant');
  const safeWeek = escapeHtml(String(weekDisplay || '1'));
  const safeSection = escapeHtml(sectionLabel || '');
  const totalCount = lessons.length;

  const navOptionsHtml = lessons
    .map((item, idx) => {
      const lbl = `${idx + 1}. ${item.Classe || ''} — ${item.Matiere || ''} (${item.Jour || ''} P${item.Seance || ''})`;
      return `<option value="lesson-page-${idx + 1}">${escapeHtml(lbl)}</option>`;
    })
    .join('');

  const pagesHtml = lessons
    .map((item, idx) => {
      const pageNum = idx + 1;
      const isLast = idx === lessons.length - 1;
      // Si un vrai template Word personnalisé avec tableaux a été rendu en .docx, l'utiliser en priorité !
      const nativeWordBody = item.docxBuffer ? tryConvertCustomDocxBufferToHtml(item.docxBuffer) : null;
      const bodyHtml = nativeWordBody
        ? `<div class="word-native-wrapper">${nativeWordBody}</div>`
        : renderStructuredWordLessonHtml(item);

      const footerMeta = [
        item.NomEnseignant || teacherName,
        item.Classe,
        item.Matiere,
        `Semaine ${item.Semaine || weekDisplay}`
      ]
        .filter(Boolean)
        .join(' • ');

      return `
      <section id="lesson-page-${pageNum}" class="a4-sheet${isLast ? ' is-last-page' : ''}">
        <header class="a4-header-banner">
          <img src="${escapeHtml(headerImageUri)}" alt="Les Écoles Internationales Al Kawthar" class="a4-header-img" />
          <div class="a4-header-rule"></div>
        </header>

        <main class="a4-sheet-content">
          ${bodyHtml}
        </main>

        <footer class="a4-sheet-footer">
          <span>${escapeHtml(footerMeta)}</span>
          <span>Fiche ${pageNum} / ${totalCount}</span>
        </footer>
      </section>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Plans de Leçon — ${safeTeacher} — Semaine ${safeWeek}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 10mm 12mm 10mm 12mm;
    }

    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: #E2E8F0;
      color: #0F172A;
      font-family: 'Calibri', 'Segoe UI', 'Tahoma', 'Arial', sans-serif;
      font-size: 10pt;
      line-height: 1.38;
    }

    /* Barre d'impression écran uniquement (masquée automatiquement à l'impression) */
    .print-toolbar {
      position: sticky;
      top: 0;
      z-index: 1000;
      background: #0F172A;
      color: #F8FAFC;
      padding: 10px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      box-shadow: 0 4px 14px rgba(15, 23, 42, 0.25);
    }

    .print-toolbar-info {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 0.92rem;
    }

    .print-toolbar-badge {
      background: #1D6495;
      color: #FFFFFF;
      padding: 3px 10px;
      border-radius: 999px;
      font-weight: 700;
      font-size: 0.8rem;
    }

    .print-toolbar-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .print-toolbar select {
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid #334155;
      background: #1E293B;
      color: #F8FAFC;
      font-size: 0.85rem;
      max-width: 300px;
    }

    .print-btn {
      background: #10B981;
      color: #FFFFFF;
      border: none;
      padding: 8px 18px;
      border-radius: 8px;
      font-weight: 700;
      font-size: 0.9rem;
      cursor: pointer;
    }

    .print-btn:hover {
      background: #059669;
    }

    .sheets-container {
      padding: 18px 0 36px 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 20px;
    }

    /* Feuille A4 exacte à l'écran */
    .a4-sheet {
      width: 210mm;
      min-height: 297mm;
      padding: 10mm 12mm 10mm 12mm;
      background: #FFFFFF;
      box-shadow: 0 6px 24px rgba(15, 23, 42, 0.14);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      position: relative;
      page-break-after: always;
      break-after: page;
    }

    .a4-sheet.is-last-page {
      page-break-after: auto;
      break-after: auto;
    }

    .a4-header-banner {
      width: 100%;
      margin-bottom: 6px;
      text-align: center;
    }

    .a4-header-img {
      width: 100%;
      max-height: 24mm;
      height: auto;
      object-fit: contain;
      display: block;
      margin: 0 auto;
    }

    .a4-header-rule {
      height: 2px;
      background: #1D6495;
      margin-top: 4px;
      border-radius: 1px;
    }

    .a4-sheet-content {
      flex: 1 1 auto;
    }

    .a4-sheet-footer {
      margin-top: 8px;
      padding-top: 4px;
      border-top: 1px solid #CBD5E1;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 8pt;
      color: #475569;
    }

    /* Titre principal style Word */
    .lp-title-bar {
      text-align: center;
      font-size: 13pt;
      font-weight: 700;
      letter-spacing: 0.4px;
      color: #FFFFFF;
      background: #1D6495;
      padding: 5px 10px;
      margin: 4px 0 8px 0;
      border: 1px solid #164E75;
    }

    /* Tableaux style Microsoft Word */
    .lp-word-table,
    .word-native-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      margin-bottom: 7px;
      font-size: 9.5pt;
    }

    .lp-word-table th,
    .lp-word-table td,
    .word-native-table th,
    .word-native-table td {
      border: 1px solid #475569;
      padding: 4.5px 7px;
      vertical-align: top;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }

    .lp-word-table thead th {
      background: #1D6495;
      color: #FFFFFF;
      font-weight: 700;
      font-size: 9.5pt;
      text-align: left;
      padding: 4px 8px;
    }

    [dir="rtl"] .lp-word-table thead th,
    [dir="rtl"] .lp-word-table td {
      text-align: right;
      font-family: 'Tahoma', 'Arial', 'Calibri', sans-serif;
    }

    .lp-meta-table .lp-lbl {
      background: #E8F1F8;
      color: #0F3B5C;
      font-weight: 700;
      font-size: 9pt;
      white-space: nowrap;
    }

    .lp-meta-table .lp-val {
      background: #FFFFFF;
      color: #0F172A;
    }

    .lp-lesson-topic {
      background: #F8FAFC !important;
      color: #0F3B5C !important;
      font-size: 10pt;
    }

    .lp-subhead-row td {
      background: #E8F1F8;
      color: #0F3B5C;
      font-weight: 700;
      font-size: 9pt;
      padding: 3.5px 7px;
    }

    .lp-content-cell {
      line-height: 1.4;
      min-height: 18px;
    }

    .lp-obj-list {
      margin: 0;
      padding-left: 16px;
    }

    [dir="rtl"] .lp-obj-list {
      padding-left: 0;
      padding-right: 16px;
    }

    .lp-obj-list li {
      margin-bottom: 2px;
    }

    .lp-stage-time {
      background: #F8FAFC;
      font-weight: 600;
      color: #0F3B5C;
    }

    .lp-stage-phase {
      font-weight: 700;
      color: #1D6495;
    }

    .lp-stage-dur {
      font-size: 8.5pt;
      color: #475569;
      margin-top: 2px;
    }

    .lp-stage-act {
      line-height: 1.38;
    }

    .empty-val {
      color: #94A3B8;
    }

    .word-native-wrapper .word-p {
      margin: 2px 0;
      line-height: 1.35;
    }

    .word-native-wrapper .word-p-empty {
      margin: 0;
      line-height: 0.6;
    }

    .lp-word-table tr,
    .word-native-table tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* Règles strictes d'impression A4 (zéro bordure écran, marges exactes @page) */
    @media print {
      html, body {
        background: #FFFFFF !important;
      }

      .print-toolbar {
        display: none !important;
      }

      .sheets-container {
        padding: 0 !important;
        gap: 0 !important;
        display: block !important;
      }

      .a4-sheet {
        width: 100% !important;
        min-height: 277mm !important; /* 297mm - 20mm marges @page */
        padding: 0 !important;
        margin: 0 !important;
        box-shadow: none !important;
        border: none !important;
      }
    }
  </style>
</head>
<body>
  <div class="print-toolbar">
    <div class="print-toolbar-info">
      <strong>Plans de Leçon (A4) : ${safeTeacher}</strong>
      <span class="print-toolbar-badge">Semaine ${safeWeek}</span>
      ${safeSection ? `<span class="print-toolbar-badge" style="background:#0D9488;">${safeSection}</span>` : ''}
      <span class="print-toolbar-badge" style="background:#475569;">${totalCount} fiche(s)</span>
    </div>
    <div class="print-toolbar-actions">
      <select onchange="if(this.value){var el=document.getElementById(this.value);if(el)el.scrollIntoView({behavior:'smooth'});}">
        <option value="">Aller à une fiche...</option>
        ${navOptionsHtml}
      </select>
      <button type="button" class="print-btn" onclick="window.print()">Imprimer / Enregistrer en PDF (A4)</button>
    </div>
  </div>

  <div class="sheets-container">
    ${pagesHtml}
  </div>
</body>
</html>`;
}

module.exports = {
  OFFICIAL_HEADER_DRIVE_URL,
  getOfficialLessonHeaderDataUri,
  tryConvertCustomDocxBufferToHtml,
  buildTeacherWeeklyLessonPlansHtml
};
