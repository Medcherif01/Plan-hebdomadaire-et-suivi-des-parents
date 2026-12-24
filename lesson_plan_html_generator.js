// ============================================================================
// LESSON PLAN HTML GENERATOR - Export HTML Imprimable A4 (Marges A4 officielles)
// Regroupe tous les plans de leçon de la semaine d'un enseignant dans un seul
// fichier HTML imprimable, fidèle au design du plan de leçon Word, avec
// l'en-tête officiel Google Drive intégré en base64 (impression 100% hors-ligne).
// ============================================================================

const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const fetch = (typeof globalThis.fetch === 'function') ? globalThis.fetch.bind(globalThis) : null;

const OFFICIAL_HEADER_DRIVE_URL = 'https://drive.google.com/uc?export=download&id=1nhRiukXpw2MaNekhxPzKLlY0oIppUt_D';
const SAFE_GEN_DIR = (typeof __dirname === 'string' && __dirname) ? __dirname : '';
const LOCAL_HEADER_FALLBACK_PATH = SAFE_GEN_DIR ? path.join(SAFE_GEN_DIR, 'public', 'lesson-plan-header.png') : '';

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

function stripWordRevisionMarkup(xmlStr) {
  if (!xmlStr) return '';
  return xmlStr
    .replace(/<w:tblGridChange\b[^>]*>[\s\S]*?<\/w:tblGridChange>/g, '')
    .replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/g, '')
    .replace(/<w:rPrChange\b[^>]*>[\s\S]*?<\/w:rPrChange>/g, '')
    .replace(/<w:pPrChange\b[^>]*>[\s\S]*?<\/w:pPrChange>/g, '')
    .replace(/<w:tcPrChange\b[^>]*>[\s\S]*?<\/w:tcPrChange>/g, '')
    .replace(/<w:tblPrChange\b[^>]*>[\s\S]*?<\/w:tblPrChange>/g, '')
    .replace(/<w:sectPrChange\b[^>]*>[\s\S]*?<\/w:sectPrChange>/g, '');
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
      const pt = Math.max(7.5, Math.min(20, Number(szMatch[1]) / 2));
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

  const runs = extractTopLevelChildren(pInner, ['w:r', 'w:hyperlink', 'w:ins']);
  let content = '';
  for (const node of runs) {
    if (node.tag === 'w:r') {
      content += renderOoxmlRun(node.inner);
    } else if (node.tag === 'w:hyperlink' || node.tag === 'w:ins') {
      const innerRuns = extractTopLevelChildren(node.inner, ['w:r']);
      content += innerRuns.map(r => renderOoxmlRun(r.inner)).join('');
    }
  }

  if (!content.trim()) {
    return '<p class="word-p word-p-empty"></p>';
  }
  if (!isRtl && containsArabic(content.replace(/<[^>]+>/g, ''))) {
    isRtl = true;
  }
  const dirAttr = isRtl ? ' dir="rtl"' : '';
  const styleAttr = styles.length > 0 ? ` style="${styles.join(';')}"` : '';
  return `<p class="word-p"${dirAttr}${styleAttr}>${content}</p>`;
}

function renderOoxmlTable(tblInner) {
  // Extraire uniquement le w:tblGrid direct (sans jamais absorber w:tblGridChange ni les sous-tableaux)
  const rawGridCols = [];
  const directGrids = extractTopLevelChildren(tblInner, ['w:tblGrid']);
  if (directGrids.length > 0) {
    const cleanGridInner = directGrids[0].inner.replace(/<w:tblGridChange\b[^>]*>[\s\S]*?<\/w:tblGridChange>/g, '');
    const directCols = extractTopLevelChildren(cleanGridInner, ['w:gridCol']);
    for (const colNode of directCols) {
      const wVal = Number(getAttr(colNode.xml, 'w:w'));
      if (Number.isFinite(wVal) && wVal > 0) {
        rawGridCols.push(wVal);
      }
    }
  }

  const directTblPrs = extractTopLevelChildren(tblInner, ['w:tblPr']);
  const tblPrXml = directTblPrs.length > 0 ? directTblPrs[0].inner : '';
  const isTblRtl = tblPrXml ? /<w:bidiVisual\b(?![^>]*w:val="0")/.test(tblPrXml) : false;

  // Vérifier si le tableau Word est explicitement sans bordures
  let isBorderless = false;
  const tblBordersMatch = tblPrXml.match(/<w:tblBorders\b[^>]*>([\s\S]*?)<\/w:tblBorders>/);
  if (tblBordersMatch) {
    const bXml = tblBordersMatch[1];
    const borderVals = [];
    const bRe = /<w:(?:top|bottom|left|right|insideH|insideV)\b[^>]*w:val="([^"]+)"/g;
    let bm;
    while ((bm = bRe.exec(bXml)) !== null) borderVals.push(bm[1].toLowerCase());
    if (borderVals.length >= 4 && borderVals.every(v => v === 'none' || v === 'nil')) {
      isBorderless = true;
    }
  }

  const rowNodes = extractTopLevelChildren(tblInner, ['w:tr']);
  // Pré-analyser vMerge et gridSpan pour calculer rowspan et le nombre exact de colonnes réelles
  const gridRows = rowNodes.map(rNode => {
    const cellNodes = extractTopLevelChildren(rNode.inner, ['w:tc']);
    return cellNodes.map(cNode => {
      const directTcPrs = extractTopLevelChildren(cNode.inner, ['w:tcPr']);
      const tcPr = directTcPrs.length > 0 ? directTcPrs[0].inner : '';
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
      const tcWTag = tcPr.match(/<w:tcW\b[^>]*>/);
      let widthVal = 0;
      if (tcWTag) {
        const wNum = Number(getAttr(tcWTag[0], 'w:w'));
        if (Number.isFinite(wNum) && wNum > 0) widthVal = wNum;
      }
      const vAlignMatch = tcPr.match(/<w:vAlign\b[^>]*w:val="([^"]+)"/);
      const vAlign = vAlignMatch ? vAlignMatch[1] : '';

      const children = extractTopLevelChildren(cNode.inner, ['w:p', 'w:tbl']);
      // Nettoyer les paragraphes vides en trop en fin de cellule
      const renderedChildren = children.map(ch => (ch.tag === 'w:tbl' ? renderOoxmlTable(ch.inner) : renderOoxmlParagraph(ch.inner)));
      while (renderedChildren.length > 1 && renderedChildren[renderedChildren.length - 1] === '<p class="word-p word-p-empty"></p>') {
        renderedChildren.pop();
      }
      const innerHtml = renderedChildren.join('');

      return {
        colspan,
        rowspan: 1,
        vMerge,
        skip: false,
        bgColor,
        widthVal,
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

  // Nombre exact de colonnes utilisées par les lignes du tableau
  let maxRowCols = 0;
  for (const row of gridRows) {
    const spanSum = row.reduce((acc, c) => acc + c.colspan, 0);
    if (spanSum > maxRowCols) maxRowCols = spanSum;
  }

  // Extraire le texte brut de chaque cellule pour mesurer la densité réelle d'écriture par colonne
  function extractPlainTextFromHtml(htmlStr) {
    if (!htmlStr) return '';
    return String(htmlStr)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#039;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Largeurs de référence depuis le modèle Word (w:tblGrid ou tcW)
  let baseGridCols = [];
  if (maxRowCols > 0) {
    if (rawGridCols.length >= maxRowCols) {
      baseGridCols = rawGridCols.slice(0, maxRowCols);
    } else if (rawGridCols.length > 0) {
      const avgW = rawGridCols.reduce((a, b) => a + b, 0) / rawGridCols.length;
      baseGridCols = [...rawGridCols];
      while (baseGridCols.length < maxRowCols) baseGridCols.push(avgW);
    } else {
      const fullRow = gridRows.find(r => r.length === maxRowCols && r.every(c => c.colspan === 1 && c.widthVal > 0));
      if (fullRow) {
        baseGridCols = fullRow.map(c => c.widthVal);
      } else {
        baseGridCols = new Array(maxRowCols).fill(1);
      }
    }
  }

  let colgroupHtml = '';
  if (maxRowCols > 0) {
    const baseTotal = baseGridCols.reduce((a, b) => a + b, 0) || maxRowCols;
    const basePcts = baseGridCols.map(w => (w / baseTotal) * 100);

    if (maxRowCols === 1) {
      colgroupHtml = '<colgroup><col style="width:100.00%"></colgroup>';
    } else {
      // Analyser la quantité réelle de texte dans chaque colonne (en priorisant les cellules colspan=1)
      const colStats = Array.from({ length: maxRowCols }, () => ({
        totalChars: 0,
        maxCellChars: 0,
        maxWordLen: 4,
        shadedCount: 0,
        cellCount: 0,
        fallbackChars: 0
      }));

      for (const row of gridRows) {
        let colIdx = 0;
        for (const cell of row) {
          if (!cell.skip) {
            const plain = extractPlainTextFromHtml(cell.innerHtml);
            const len = plain.length;
            const isShaded = Boolean(cell.bgColor && cell.bgColor.toLowerCase() !== '#ffffff');
            if (cell.colspan === 1 && colIdx < maxRowCols) {
              const st = colStats[colIdx];
              st.cellCount += 1;
              st.totalChars += len;
              if (len > st.maxCellChars) st.maxCellChars = len;
              if (isShaded) st.shadedCount += 1;
              if (plain) {
                const words = plain.split(/\s+/);
                for (const w of words) {
                  const wl = Math.min(16, w.length);
                  if (wl > st.maxWordLen) st.maxWordLen = wl;
                }
              }
            } else if (cell.colspan > 1) {
              const share = len / cell.colspan;
              for (let k = 0; k < cell.colspan && colIdx + k < maxRowCols; k++) {
                colStats[colIdx + k].fallbackChars += share;
              }
            }
          }
          colIdx += cell.colspan;
        }
      }

      // Calculer le poids intelligent de chaque colonne : plus de texte = colonne plus large
      const rawWeights = colStats.map((st) => {
        const effTotal = st.cellCount > 0 ? st.totalChars : st.fallbackChars;
        const effMax = st.cellCount > 0 ? st.maxCellChars : st.fallbackChars;
        const isShadedLabel = st.cellCount > 0 && st.shadedCount >= Math.ceil(st.cellCount * 0.6) && effMax <= 30;
        const isTimingOrTiny = effMax <= 20 && effTotal <= 50;

        const charSignal = Math.max(10, effMax * 0.72 + effTotal * 0.28);
        let weight = Math.pow(charSignal, 0.66);
        if (isShadedLabel) weight *= 0.72;
        else if (isTimingOrTiny) weight *= 0.70;
        return weight;
      });

      const weightSum = rawWeights.reduce((a, b) => a + b, 0) || maxRowCols;
      const contentPcts = rawWeights.map(w => (w / weightSum) * 100);

      // Mélanger 78% densité réelle du texte + 22% proportions d'origine du tableau Word
      let pcts = contentPcts.map((cp, idx) => cp * 0.78 + basePcts[idx] * 0.22);

      // Bornes de lisibilité (aucun mot d'en-tête coupé, tout en maximisant les colonnes riches)
      const baseMin = maxRowCols === 2 ? 15 : maxRowCols === 3 ? 13 : maxRowCols === 4 ? 9 : 7;
      const maxCap = maxRowCols === 2 ? 84 : maxRowCols === 3 ? 64 : maxRowCols === 4 ? 54 : 46;
      let minBounds = colStats.map(st => Math.max(baseMin, Math.min(18, st.maxWordLen * 0.82)));
      const minSum = minBounds.reduce((a, b) => a + b, 0);
      if (minSum > 82) {
        const shrink = 82 / minSum;
        minBounds = minBounds.map(m => m * shrink);
      }

      // Normalisation itérative dans [minBounds[i], maxCap] avec somme exacte à 100.00%
      for (let iter = 0; iter < 5; iter++) {
        pcts = pcts.map((p, i) => Math.max(minBounds[i], Math.min(maxCap, p)));
        const sum = pcts.reduce((a, b) => a + b, 0);
        const diff = 100 - sum;
        if (Math.abs(diff) < 0.01) break;
        const adjustable = pcts
          .map((p, i) => ({ i, room: diff > 0 ? maxCap - p : p - minBounds[i] }))
          .filter(x => x.room > 0.01);
        const totalRoom = adjustable.reduce((a, b) => a + b.room, 0);
        if (totalRoom <= 0.01) break;
        for (const item of adjustable) {
          pcts[item.i] += diff * (item.room / totalRoom);
        }
      }

      const finalSum = pcts.reduce((a, b) => a + b, 0) || 100;
      pcts = pcts.map(p => (p / finalSum) * 100);
      colgroupHtml = `<colgroup>${pcts.map(p => `<col style="width:${p.toFixed(2)}%">`).join('')}</colgroup>`;
    }
  }

  const rowsHtml = gridRows.map((row, rowIdx) => {
    const cellsHtml = row
      .filter(c => !c.skip)
      .map(c => {
        const attrs = [];
        if (c.colspan > 1) attrs.push(`colspan="${c.colspan}"`);
        if (c.rowspan > 1) attrs.push(`rowspan="${c.rowspan}"`);
        const styles = [];
        const isShaded = Boolean(c.bgColor && c.bgColor.toLowerCase() !== '#ffffff');
        if (isShaded) {
          styles.push(`background-color:${c.bgColor}`);
        }
        if (c.vAlign === 'center') styles.push('vertical-align:middle');
        else if (c.vAlign === 'bottom') styles.push('vertical-align:bottom');
        else if (isShaded && rowIdx === 0) styles.push('vertical-align:middle');
        if (styles.length > 0) attrs.push(`style="${styles.join(';')}"`);
        const attrStr = attrs.length > 0 ? ' ' + attrs.join(' ') : '';
        return `<td${attrStr}>${c.innerHtml || '&nbsp;'}</td>`;
      })
      .join('');
    return `<tr>${cellsHtml}</tr>`;
  }).join('');

  const tblClasses = isBorderless ? 'word-native-table word-native-table-borderless' : 'word-native-table';
  return `<table class="${tblClasses}"${isTblRtl ? ' dir="rtl"' : ''}>${colgroupHtml}<tbody>${rowsHtml}</tbody></table>`;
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
    const rawDocXml = docXmlFile.asText();
    if (!rawDocXml || !rawDocXml.includes('<w:tbl')) {
      // Le modèle intégré basique de secours ne contient pas de tableaux Word :
      // on utilise alors notre mise en page Word structurée officielle haute fidélité.
      return null;
    }
    const docXml = stripWordRevisionMarkup(rawDocXml);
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
        const isEmptyP = pHtml === '<p class="word-p word-p-empty"></p>';
        // Ignorer les paragraphes vides tout en haut ou consécutifs (ancre d'image / sauts inutiles)
        if (isEmptyP && (parts.length === 0 || parts[parts.length - 1] === '<p class="word-p word-p-empty"></p>')) {
          continue;
        }
        parts.push(pHtml);
      }
    }
    // Retirer les paragraphes vides en fin de document pour ne pas gaspiller de hauteur A4
    while (parts.length > 0 && parts[parts.length - 1] === '<p class="word-p word-p-empty"></p>') {
      parts.pop();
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

  // Calcul dynamique de largeur selon la densité réelle d'écriture de chaque colonne
  function computeProportionalSplit(texts, minPct, maxPct) {
    const weights = texts.map(t => Math.pow(Math.max(18, String(t || '').trim().length), 0.62));
    const sumW = weights.reduce((a, b) => a + b, 0) || texts.length;
    let pcts = weights.map(w => Math.max(minPct, Math.min(maxPct, (w / sumW) * 100)));
    const finalSum = pcts.reduce((a, b) => a + b, 0) || 100;
    return pcts.map(p => Number(((p / finalSum) * 100).toFixed(1)));
  }

  const [methodsW, toolsW] = computeProportionalSplit([lesson.Methodes, lesson.Outils], 28, 72);
  const [resW, hwW] = computeProportionalSplit([lesson.Ressources, lesson.Devoirs], 28, 72);
  const [diffSlowW, diffHighW, diffAllW] = computeProportionalSplit(
    [lesson.DiffLents, lesson.DiffTresPerf, lesson.DiffTous],
    22,
    52
  );

  // Colonne Minutage compacte (17%) au profit de Contenu & Activités (83%)
  const timingColW = 17;
  const activityColW = 83;

  return `
    <div class="lp-structured-body" dir="${dirAttr}">
      <div class="lp-title-bar">${escapeHtml(L.docTitle)}</div>

      <table class="lp-word-table lp-meta-table">
        <colgroup>
          <col style="width:12%">
          <col style="width:24%">
          <col style="width:11%">
          <col style="width:27%">
          <col style="width:11%">
          <col style="width:15%">
        </colgroup>
        <tbody>
          <tr>
            <td class="lp-lbl">${escapeHtml(L.teacher)}</td>
            <td class="lp-val"><strong>${escapeHtml(lesson.NomEnseignant || '—')}</strong></td>
            <td class="lp-lbl">${escapeHtml(L.subject)}</td>
            <td class="lp-val"><strong>${escapeHtml(lesson.Matiere || '—')}</strong></td>
            <td class="lp-lbl">${escapeHtml(L.classe)}</td>
            <td class="lp-val"><strong>${escapeHtml(lesson.Classe || '—')}</strong></td>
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
        <colgroup>
          <col style="width:${methodsW}%">
          <col style="width:${toolsW}%">
        </colgroup>
        <thead>
          <tr>
            <th>${escapeHtml(L.methods)}</th>
            <th>${escapeHtml(L.tools)}</th>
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
        <colgroup>
          <col style="width:${timingColW}%">
          <col style="width:${activityColW}%">
        </colgroup>
        <thead>
          <tr><th colspan="2">${escapeHtml(L.progression)}</th></tr>
          <tr class="lp-subhead-row">
            <td>${escapeHtml(L.timingCol)}</td>
            <td>${escapeHtml(L.activityCol)}</td>
          </tr>
        </thead>
        <tbody>
          ${stageRowsHtml}
        </tbody>
      </table>

      <table class="lp-word-table lp-section-table">
        <colgroup>
          <col style="width:${resW}%">
          <col style="width:${hwW}%">
        </colgroup>
        <thead>
          <tr>
            <th>${escapeHtml(L.resources)}</th>
            <th>${escapeHtml(L.homework)}</th>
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
        <colgroup>
          <col style="width:${diffSlowW}%">
          <col style="width:${diffHighW}%">
          <col style="width:${diffAllW}%">
        </colgroup>
        <thead>
          <tr><th colspan="3">${escapeHtml(L.diffTitle)}</th></tr>
          <tr class="lp-subhead-row">
            <td>${escapeHtml(L.diffSlow)}</td>
            <td>${escapeHtml(L.diffHigh)}</td>
            <td>${escapeHtml(L.diffAll)}</td>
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
        <div class="a4-page-frame">
          <header class="a4-page-header" role="banner">
            <img src="${escapeHtml(headerImageUri)}" alt="Les Écoles Internationales Al Kawthar" class="a4-header-img" />
          </header>

          <main class="a4-body-viewport">
            <div class="a4-body-scaler">
              ${bodyHtml}
            </div>
          </main>

          <footer class="a4-sheet-footer" role="contentinfo">
            <span>${escapeHtml(footerMeta)}</span>
            <span>Fiche ${pageNum} / ${totalCount}</span>
          </footer>
        </div>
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
    /* Marges A4 Portrait : 0.5 cm (5mm) de tous les côtés */
    @page {
      size: A4 portrait;
      margin: 5mm;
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
      font-size: 9.5pt;
      line-height: 1.32;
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
      gap: 8px;
      flex-wrap: wrap;
      font-size: 0.9rem;
    }

    .print-toolbar-badge {
      background: #1D6495;
      color: #FFFFFF;
      padding: 3px 10px;
      border-radius: 6px;
      font-weight: 700;
      font-size: 0.78rem;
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
      padding: 20px 0 36px 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 22px;
    }

    /* Feuille A4 Portrait exacte à l'écran avec marges 0.5 cm (5mm) de tous les côtés */
    .a4-sheet {
      display: block;
      width: 210mm;
      height: 297mm;
      padding: 5mm;
      background: #FFFFFF;
      box-shadow: 0 6px 24px rgba(15, 23, 42, 0.14);
      position: relative;
      overflow: hidden;
      page-break-after: always;
      break-after: page;
      page-break-inside: avoid;
      break-inside: avoid;
    }

    .a4-sheet.is-last-page {
      page-break-after: auto;
      break-after: auto;
    }

    /* Zone imprimable exacte : 200mm × 287mm (210-10 × 297-10) */
    .a4-page-frame {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }

    /* En-tête de page fixe (séparé du corps du plan de leçon) */
    .a4-page-header {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 22mm;
      padding-bottom: 1.5mm;
      border-bottom: 1.5px solid #1D6495;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #FFFFFF;
      z-index: 2;
    }

    .a4-header-img {
      width: 100%;
      max-height: 20mm;
      height: auto;
      object-fit: contain;
      display: block;
      margin: 0 auto;
    }

    /* Zone dédiée exclusivement au plan de leçon (sous l'en-tête de page, au-dessus du pied de page) */
    .a4-body-viewport {
      position: absolute;
      top: 25mm;
      left: 0;
      right: 0;
      bottom: 7.5mm;
      width: 100%;
      direction: ltr;
      overflow: hidden;
    }

    .a4-body-scaler {
      width: 100%;
      transform-origin: top left;
    }

    /* Pied de page fixe (séparé du corps du plan de leçon) */
    .a4-sheet-footer {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 6mm;
      padding-top: 2px;
      border-top: 1px solid #CBD5E1;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 7.8pt;
      color: #475569;
      background: #FFFFFF;
      z-index: 2;
    }

    .word-native-wrapper,
    .lp-structured-body {
      width: 100%;
    }

    /* Titre principal style Word */
    .lp-title-bar {
      text-align: center;
      font-size: 12pt;
      font-weight: 700;
      letter-spacing: 0.4px;
      color: #FFFFFF;
      background: #1D6495;
      padding: 4px 10px;
      margin: 0 0 6px 0;
      border: 1px solid #164E75;
    }

    /* Tableaux style Microsoft Word — 100% largeur utile A4 (200mm), colonnes pondérées par contenu */
    .lp-word-table,
    .word-native-table {
      width: 100% !important;
      max-width: 100% !important;
      border-collapse: collapse;
      table-layout: fixed;
      margin: 0 0 7px 0;
      font-size: 9.2pt;
    }

    .lp-word-table th,
    .lp-word-table td,
    .word-native-table th,
    .word-native-table td {
      border: 1px solid #334155;
      padding: 4.5px 7px;
      vertical-align: top;
      word-break: normal;
      overflow-wrap: break-word;
      hyphens: none;
      line-height: 1.35;
    }

    .word-native-table-borderless th,
    .word-native-table-borderless td {
      border: none !important;
    }

    /* Mode compact automatique si le contenu dépasse légèrement 1 page A4 */
    .a4-body-scaler.is-compact .lp-word-table,
    .a4-body-scaler.is-compact .word-native-table {
      margin-bottom: 4px;
      font-size: 8.7pt;
    }

    .a4-body-scaler.is-compact .lp-word-table th,
    .a4-body-scaler.is-compact .lp-word-table td,
    .a4-body-scaler.is-compact .word-native-table th,
    .a4-body-scaler.is-compact .word-native-table td {
      padding: 2.5px 5px;
      line-height: 1.24;
    }

    .a4-body-scaler.is-compact .word-native-wrapper .word-p {
      margin: 1px 0;
      line-height: 1.24;
    }

    .lp-word-table thead th {
      background: #1D6495;
      color: #FFFFFF;
      font-weight: 700;
      font-size: 9.2pt;
      text-align: left;
      padding: 3.5px 7px;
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
      font-size: 8.8pt;
      white-space: nowrap;
    }

    .lp-meta-table .lp-val {
      background: #FFFFFF;
      color: #0F172A;
    }

    .lp-lesson-topic {
      background: #F8FAFC !important;
      color: #0F3B5C !important;
      font-size: 9.5pt;
    }

    .lp-subhead-row td {
      background: #E8F1F8;
      color: #0F3B5C;
      font-weight: 700;
      font-size: 8.7pt;
      padding: 3px 6px;
    }

    .lp-content-cell {
      line-height: 1.32;
      min-height: 16px;
    }

    .lp-obj-list {
      margin: 0;
      padding-left: 15px;
    }

    [dir="rtl"] .lp-obj-list {
      padding-left: 0;
      padding-right: 15px;
    }

    .lp-obj-list li {
      margin-bottom: 1.5px;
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
      font-size: 8.2pt;
      color: #475569;
      margin-top: 1px;
    }

    .lp-stage-act {
      line-height: 1.3;
    }

    .empty-val {
      color: #94A3B8;
    }

    .word-native-wrapper > .word-p:first-child {
      margin-top: 0;
      margin-bottom: 6px;
    }

    .word-native-wrapper .word-p {
      margin: 1.5px 0;
      line-height: 1.34;
    }

    .word-native-wrapper .word-p-empty {
      margin: 0;
      height: 5px;
      line-height: 5px;
      font-size: 2px;
    }

    .print-toolbar-hint {
      width: 100%;
      font-size: 0.78rem;
      color: #CBD5E1;
      border-top: 1px solid #1E293B;
      padding-top: 5px;
      margin-top: 2px;
    }

    /* Règles strictes d'impression A4 Portrait — Marges 0.5 cm (5mm) — 1 plan par page */
    @media print {
      html, body {
        background: #FFFFFF !important;
        width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
      }

      .print-toolbar {
        display: none !important;
      }

      .sheets-container {
        padding: 0 !important;
        margin: 0 !important;
        gap: 0 !important;
        display: block !important;
        width: 100% !important;
      }

      .a4-sheet {
        display: block !important;
        width: 100% !important;
        height: 286mm !important; /* 297mm - 10mm (marges 5mm haut+bas) - 1mm sécurité */
        max-height: 286mm !important;
        padding: 0 !important;
        margin: 0 !important;
        box-shadow: none !important;
        border: none !important;
        overflow: hidden !important;
        page-break-after: always !important;
        break-after: page !important;
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }

      .a4-sheet.is-last-page {
        page-break-after: auto !important;
        break-after: auto !important;
      }
    }
  </style>
</head>
<body>
  <div class="print-toolbar">
    <div class="print-toolbar-info">
      <strong>Plans de Leçon : ${safeTeacher}</strong>
      <span class="print-toolbar-badge">Semaine ${safeWeek}</span>
      ${safeSection ? `<span class="print-toolbar-badge" style="background:#0D9488;">${safeSection}</span>` : ''}
      <span class="print-toolbar-badge" style="background:#475569;">${totalCount} fiche(s) • 1 fiche / page</span>
      <span class="print-toolbar-badge" style="background:#334155;">A4 Portrait • Marges 0,5 cm</span>
    </div>
    <div class="print-toolbar-actions">
      <select onchange="if(this.value){var el=document.getElementById(this.value);if(el)el.scrollIntoView({behavior:'smooth'});}">
        <option value="">Aller à une fiche...</option>
        ${navOptionsHtml}
      </select>
      <button type="button" class="print-btn" onclick="fitAllLessonSheetsToOnePage(); window.print();">Enregistrer en PDF / Imprimer (A4)</button>
    </div>
    <div class="print-toolbar-hint">
      Export PDF rapide : cliquez sur « Enregistrer en PDF / Imprimer (A4) » → Destination : <strong>Enregistrer au format PDF</strong> • Marges : <strong>Par défaut (0,5 cm)</strong> • <strong>Graphiques d'arrière-plan</strong> activés.
    </div>
  </div>

  <div class="sheets-container">
    ${pagesHtml}
  </div>

  <script>
    function fitSingleLessonSheet(sheet) {
      var viewport = sheet.querySelector('.a4-body-viewport');
      var scaler = sheet.querySelector('.a4-body-scaler');
      if (!viewport || !scaler) return;

      // Réinitialiser avant mesure (l'en-tête de page reste toujours fixe et indépendant)
      scaler.classList.remove('is-compact');
      scaler.style.width = '100%';
      scaler.style.transform = '';

      // La zone .a4-body-viewport a déjà sa hauteur exacte entre l'en-tête et le pied de page
      var availableH = Math.max(240, Math.floor(viewport.clientHeight - 6));

      // Étape 1 : le contenu tient naturellement sur 1 page A4
      if (scaler.scrollHeight <= availableH) {
        return;
      }

      // Étape 2 : mode compact (espacements légèrement réduits sans réduire la largeur ni l'échelle)
      scaler.classList.add('is-compact');
      if (scaler.scrollHeight <= availableH) {
        return;
      }

      // Étape 3 : recherche dichotomique de la plus grande échelle s qui tient sur 1 seule page
      // en conservant 100% de la largeur utile (width = 100/s %) sans jamais toucher à l'en-tête de page
      var lo = 0.42;
      var hi = 1.0;
      var best = lo;
      for (var i = 0; i < 8; i++) {
        var mid = (lo + hi) / 2;
        scaler.style.width = (100 / mid).toFixed(4) + '%';
        var scaledH = scaler.scrollHeight * mid;
        if (scaledH <= availableH) {
          best = mid;
          lo = mid;
        } else {
          hi = mid;
        }
      }
      scaler.style.width = (100 / best).toFixed(4) + '%';
      if (scaler.scrollHeight * best > availableH) {
        best = Math.max(0.28, availableH / Math.max(1, scaler.scrollHeight));
        scaler.style.width = (100 / best).toFixed(4) + '%';
      }
      scaler.style.transform = 'scale(' + best.toFixed(4) + ')';
    }

    function fitAllLessonSheetsToOnePage() {
      var sheets = document.querySelectorAll('.a4-sheet');
      for (var i = 0; i < sheets.length; i++) {
        fitSingleLessonSheet(sheets[i]);
      }
    }

    document.addEventListener('DOMContentLoaded', fitAllLessonSheetsToOnePage);
    window.addEventListener('load', fitAllLessonSheetsToOnePage);
    window.addEventListener('beforeprint', fitAllLessonSheetsToOnePage);
    if (window.matchMedia) {
      var mql = window.matchMedia('print');
      if (mql && mql.addEventListener) {
        mql.addEventListener('change', function(e) {
          if (e.matches) fitAllLessonSheetsToOnePage();
        });
      }
    }
  </script>
</body>
</html>`;
}

module.exports = {
  OFFICIAL_HEADER_DRIVE_URL,
  getOfficialLessonHeaderDataUri,
  tryConvertCustomDocxBufferToHtml,
  buildTeacherWeeklyLessonPlansHtml
};
