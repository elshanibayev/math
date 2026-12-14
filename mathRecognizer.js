/**
 * mathRecognizer.js
 * - Exports strokes to a high-contrast black-on-white Base64 PNG with smart bounding-box crop
 * - Calls Gemini API or OpenAI Vision API with strict JSON schema prompt
 * - Normalizes LaTeX -> math.js syntax (nested \frac, powers, roots, implicit multiplication)
 * - Verifies/computes numerical answers with math.js
 * - Provides a local fallback mode using lazy-loaded Tesseract.js + math.js
 */

(function (global) {
  'use strict';

  const DEFAULT_MODELS = {
    gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview', 'gemini-2.0-flash'],
    openai: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o'],
  };

const SYSTEM_PROMPT = `Ты — эксперт по распознаванию рукописных математических формул и математик-вычислитель.
На изображении чёрными линиями на белом фоне написана математическая формула или уравнение (нарисованное рукой в воздухе).
Внимательно распознай выражение (включая целые и десятичные числа, обыкновенные дроби \\frac{a}{b}, степени ^{}, корни \\sqrt{}, скобки, знаки +, -, \\cdot, \\times, \\div, переменные и уравнения), реши его и верни ответ СТРОГО в формате JSON без markdown-обёртки и пояснений вокруг JSON:
{
  "latex": "строго валидная формула в LaTeX (только исходное выражение/уравнение без ответа, если ответ не написан)",
  "steps": ["Краткий шаг 1", "Краткий шаг 2"],
  "answer": "итоговый ответ (число, дробь или упрощённое выражение в чистом виде или LaTeX)"
}
Правила:
- В "latex" используй стандартный синтаксис KaTeX: \\frac{a}{b}, a^{b}, \\sqrt{x}, \\cdot, \\times.
- В "steps" дай 1–4 лаконичных шага решения на русском языке.
- В "answer" запиши точный итоговый ответ.`;

/**
 * Render vector strokes onto an offscreen white canvas with crisp black ink,
 * tightly cropped around the drawing with generous padding for optimal OCR.
 * @param {Array<{points: Array<{x:number,y:number}>, width: number}>} strokes
 * @param {number} sourceWidth
 * @param {number} sourceHeight
 * @returns {string} data URL (image/png)
 */
function exportStrokesToBase64(strokes, sourceWidth, sourceHeight) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const stroke of strokes) {
    for (const pt of stroke.points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }

  if (!isFinite(minX)) {
    throw new Error('Холст пуст — сначала нарисуйте формулу.');
  }

  const pad = 48;
  const cropX = Math.max(0, minX - pad);
  const cropY = Math.max(0, minY - pad);
  const cropW = Math.min(sourceWidth - cropX, maxX - minX + pad * 2);
  const cropH = Math.min(sourceHeight - cropY, maxY - minY + pad * 2);

  // Target reasonable high-res size (max 1280px wide) so vision models see fine superscripts/fractions clearly
  const maxDim = 1280;
  const minDim = 320;
  let scale = 1;
  const largest = Math.max(cropW, cropH);
  if (largest > maxDim) {
    scale = maxDim / largest;
  } else if (largest < minDim) {
    scale = Math.min(2, minDim / Math.max(largest, 1));
  }

  const outW = Math.max(160, Math.round(cropW * scale));
  const outH = Math.max(120, Math.round(cropH * scale));

  const offscreen = document.createElement('canvas');
  offscreen.width = outW;
  offscreen.height = outH;
  const ctx = offscreen.getContext('2d');

  // Pure white background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, outW, outH);

  // Crisp black strokes
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#000000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const stroke of strokes) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) continue;

    const lineW = Math.max(4, (stroke.width || 6) * scale * 1.15);
    ctx.lineWidth = lineW;

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc((pts[0].x - cropX) * scale, (pts[0].y - cropY) * scale, lineW / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }

    ctx.beginPath();
    ctx.moveTo((pts[0].x - cropX) * scale, (pts[0].y - cropY) * scale);
    for (let i = 1; i < pts.length - 1; i++) {
      const currX = (pts[i].x - cropX) * scale;
      const currY = (pts[i].y - cropY) * scale;
      const midX = ((pts[i].x + pts[i + 1].x) / 2 - cropX) * scale;
      const midY = ((pts[i].y + pts[i + 1].y) / 2 - cropY) * scale;
      ctx.quadraticCurveTo(currX, currY, midX, midY);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo((last.x - cropX) * scale, (last.y - cropY) * scale);
    ctx.stroke();
  }

  return offscreen.toDataURL('image/png');
}

/**
 * Extract balanced {...} group starting at openBraceIndex.
 */
function readBraceGroup(str, openBraceIndex) {
  if (str[openBraceIndex] !== '{') return null;
  let depth = 0;
  for (let i = openBraceIndex; i < str.length; i++) {
    if (str[i] === '{') depth++;
    else if (str[i] === '}') {
      depth--;
      if (depth === 0) {
        return {
          content: str.slice(openBraceIndex + 1, i),
          endIndex: i,
        };
      }
    }
  }
  return null;
}

/**
 * Replace all (possibly nested) \frac{a}{b} with ((a)/(b)).
 */
function replaceFractions(expr) {
  let result = expr;
  let guard = 0;
  while (guard++ < 30) {
    const idx = result.search(/\\d?frac\s*\{/);
    if (idx === -1) break;
    const firstBrace = result.indexOf('{', idx);
    const numGroup = readBraceGroup(result, firstBrace);
    if (!numGroup) break;

    let nextIdx = numGroup.endIndex + 1;
    while (nextIdx < result.length && /\s/.test(result[nextIdx])) nextIdx++;
    const denGroup = readBraceGroup(result, nextIdx);
    if (!denGroup) break;

    const num = replaceFractions(numGroup.content);
    const den = replaceFractions(denGroup.content);
    result = result.slice(0, idx) + `((${num})/(${den}))` + result.slice(denGroup.endIndex + 1);
  }
  return result;
}

/**
 * Replace \sqrt[n]{x} and \sqrt{x} with math.js syntax.
 */
function replaceRoots(expr) {
  let result = expr;
  let guard = 0;
  while (guard++ < 30) {
    const idx = result.indexOf('\\sqrt');
    if (idx === -1) break;
    let cursor = idx + 5;
    while (cursor < result.length && /\s/.test(result[cursor])) cursor++;

    let nth = null;
    if (result[cursor] === '[') {
      const closeBracket = result.indexOf(']', cursor);
      if (closeBracket !== -1) {
        nth = result.slice(cursor + 1, closeBracket);
        cursor = closeBracket + 1;
        while (cursor < result.length && /\s/.test(result[cursor])) cursor++;
      }
    }

    const bodyGroup = readBraceGroup(result, cursor);
    if (!bodyGroup) break;

    const inner = replaceRoots(bodyGroup.content);
    const replacement = nth ? `nthRoot((${inner}), (${nth}))` : `sqrt(${inner})`;
    result = result.slice(0, idx) + replacement + result.slice(bodyGroup.endIndex + 1);
  }
  return result;
}

/**
 * Convert LaTeX expression into valid math.js syntax.
 */
function normalizeLatexToMathJs(latex) {
  if (!latex || typeof latex !== 'string') return '';

  let s = latex.trim();

  // Remove outer $...$ or \[...\]
  s = s.replace(/^\$\$?|\$\$?$/g, '').replace(/^\\\[|\\\]$/g, '').trim();

  // If expression ends with "= ?" or "=", strip trailing assignment
  s = s.replace(/=\s*\??\s*$/, '').trim();

  // Convert comma decimal separator (e.g., 2,5 -> 2.5)
  s = s.replace(/(\d),(\d)/g, '$1.$2');

  // Remove spacing & sizing commands
  s = s
    .replace(/\\left|\\right/g, '')
    .replace(/\\,|\\;|\\:|\\!|\\quad|\\qquad|\\ /g, ' ')
    .replace(/\\text\{[^}]*\}/g, '');

  // Handle nested fractions and roots
  s = replaceFractions(s);
  s = replaceRoots(s);

  // Operators & constants
  s = s
    .replace(/\\cdot|\\times|\u00D7|\u22C5/g, '*')
    .replace(/\\div|\u00F7/g, '/')
    .replace(/\u2212|\u2013|\u2014/g, '-')
    .replace(/\\pi\b/g, 'pi')
    .replace(/\\sin\b/g, 'sin')
    .replace(/\\cos\b/g, 'cos')
    .replace(/\\tan\b/g, 'tan')
    .replace(/\\ln\b/g, 'log')
    .replace(/\\log\b/g, 'log10')
    .replace(/\\abs\s*\{([^}]+)\}/g, 'abs($1)');

  // Replace remaining braces in exponents and groupings: ^{...} -> ^(...)
  s = s.replace(/\^\s*\{/g, '^(');
  s = s.replace(/\{/g, '(').replace(/\}/g, ')');

  // Normalize percent: 50% -> (50/100)
  s = s.replace(/(\d+(?:\.\d+)?)%/g, '($1/100)');

  // Explicit multiplication before parentheses and constants:
  // 2(3+4) -> 2*(3+4), (1+2)(3+4) -> (1+2)*(3+4), 2pi -> 2*pi
  s = s.replace(/(\d|\))\s*\(/g, '$1*(');
  s = s.replace(/(\d)\s*(pi|sqrt|sin|cos|tan|log|abs)\b/g, '$1*$2');
  s = s.replace(/\)\s*(\d)/g, ')*$1');

  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Safely evaluate a LaTeX expression using math.js when it's purely numeric.
 * Returns { verified: boolean, value: string | null, normalized: string }
 */
function verifyWithMathJs(latex) {
  const normalized = normalizeLatexToMathJs(latex);
  if (!normalized || typeof window.math === 'undefined') {
    return { verified: false, value: null, normalized };
  }

  // Skip equations with "=" (e.g., 2x + 3 = 7) or unknown algebraic variables
  if (normalized.includes('=')) {
    return { verified: false, value: null, normalized };
  }

  try {
    const res = window.math.evaluate(normalized);
    if (typeof res === 'number' && Number.isFinite(res)) {
      const formatted = window.math.format(res, { precision: 10 });
      return { verified: true, value: String(formatted), normalized };
    }
    if (res && typeof res === 'object' && typeof res.re === 'number' && Number.isFinite(res.re)) {
      return { verified: true, value: window.math.format(res, { precision: 10 }), normalized };
    }
  } catch (_) {
    // Symbolic / non-evaluable expression — keep AI answer
  }
  return { verified: false, value: null, normalized };
}

/**
 * Parse JSON cleanly from model response (even if wrapped in ```json ... ```).
 */
function extractJson(text) {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Модель вернула ответ не в формате JSON.');
  }
}

/**
 * Fetch available Gemini models supporting generateContent for the user's key.
 */
async function fetchAvailableGeminiModels(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Не удалось загрузить модели Gemini (HTTP ${response.status}). Проверьте API-ключ.`);
  }
  const data = await response.json();
  const models = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((name) => name.includes('gemini') && !name.includes('embedding'));

  // Sort newest / flash-pro first
  models.sort((a, b) => b.localeCompare(a));
  return models;
}

/**
 * Recognize & solve via Google Gemini API.
 */
async function recognizeWithGemini(base64Png, apiKey, model) {
  const base64Data = base64Png.replace(/^data:image\/\w+;base64,/, '');
  const chosenModel = (model || 'gemini-2.5-flash').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: SYSTEM_PROMPT }],
    },
    contents: [
      {
        role: 'user',
        parts: [
          { text: 'Распознай формулу на изображении и реши её. Верни только JSON.' },
          {
            inlineData: {
              mimeType: 'image/png',
              data: base64Data,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    let msg = `Ошибка Gemini API (HTTP ${response.status})`;
    try {
      const errJson = JSON.parse(errText);
      if (errJson?.error?.message) msg += `: ${errJson.error.message}`;
    } catch (_) {
      // ignore
    }
    throw new Error(msg);
  }

  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) {
    throw new Error('Gemini вернул пустой ответ.');
  }

  const parsed = extractJson(text);
  return {
    latex: String(parsed.latex || '').trim(),
    steps: Array.isArray(parsed.steps) ? parsed.steps : parsed.steps ? [String(parsed.steps)] : [],
    answer: parsed.answer !== undefined && parsed.answer !== null ? String(parsed.answer).trim() : '',
    sourceLabel: `Gemini (${chosenModel})`,
  };
}

/**
 * Recognize & solve via OpenAI Vision API.
 */
async function recognizeWithOpenAI(base64Png, apiKey, model) {
  const chosenModel = (model || 'gpt-4.1-mini').trim();
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: chosenModel,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Распознай рукописную формулу на изображении и реши её. Верни строгий JSON.' },
            {
              type: 'image_url',
              image_url: {
                url: base64Png,
                detail: 'high',
              },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    let msg = `Ошибка OpenAI API (HTTP ${response.status})`;
    try {
      const errJson = JSON.parse(errText);
      if (errJson?.error?.message) msg += `: ${errJson.error.message}`;
    } catch (_) {
      // ignore
    }
    throw new Error(msg);
  }

  const data = await response.json();
  const text = data?.choices?.[0]?.message?.content || '';
  if (!text) {
    throw new Error('OpenAI вернул пустой ответ.');
  }

  const parsed = extractJson(text);
  return {
    latex: String(parsed.latex || '').trim(),
    steps: Array.isArray(parsed.steps) ? parsed.steps : parsed.steps ? [String(parsed.steps)] : [],
    answer: parsed.answer !== undefined && parsed.answer !== null ? String(parsed.answer).trim() : '',
    sourceLabel: `OpenAI (${chosenModel})`,
  };
}

/**
 * Lazy-load Tesseract.js only when local fallback OCR is invoked.
 */
let tesseractLoadPromise = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoadPromise) {
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      script.async = true;
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => reject(new Error('Не удалось загрузить Tesseract.js из CDN.'));
      document.head.appendChild(script);
    });
  }
  return tesseractLoadPromise;
}

/**
 * Local fallback mode (no API key required): Tesseract.js OCR + math.js evaluator.
 */
function prepareForOcr(base64Png) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      // Tesseract works best with ~80-120px tall text and wide white margins
      const targetH = 110;
      const scale = targetH / img.height;
      const w = Math.max(80, Math.round(img.width * scale));
      const pad = 40;
      const c = document.createElement('canvas');
      c.width = w + pad * 2;
      c.height = targetH + pad * 2;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, pad, pad, w, targetH);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('Не удалось подготовить изображение.'));
    img.src = base64Png;
  });
}

async function recognizeLocally(base64Png, onProgress) {
  if (onProgress) onProgress('Загрузка локального OCR (Tesseract.js)…');
  const Tesseract = await loadTesseract();
  const prepared = await prepareForOcr(base64Png);

  if (onProgress) onProgress('Локальное распознавание символов…');
  const worker = await Tesseract.createWorker('eng');
  let data;
  try {
    await worker.setParameters({
      tessedit_char_whitelist: '0123456789+-*/()^.=xX',
      tessedit_pageseg_mode: '7',
    });
    ({ data } = await worker.recognize(prepared));
  } finally {
    await worker.terminate();
  }

  let raw = (data.text || '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    throw new Error('Локальный OCR не увидел символов. Локальный режим плохо читает рукописный текст — подключите Gemini/OpenAI API в ⚙️ или введите выражение вручную в поле «Исправить формулу» после распознавания.');
  }

  // Clean common OCR artifacts
  const cleanedExpr = raw
    .replace(/[xX×]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[—–]/g, '-')
    .replace(/=\s*$/, '')
    .trim();

  const latex = cleanedExpr.replace(/\*/g, ' \\cdot ');
  const mathCheck = verifyWithMathJs(latex);

  return {
    latex,
    steps: mathCheck.verified
      ? [`Распознано локально: ${cleanedExpr}`, `Вычислено через math.js: ${mathCheck.normalized} = ${mathCheck.value}`]
      : [`Распознанный текст: ${raw}`, 'Для дробей, степеней и сложных формул подключите API-ключ Gemini или OpenAI в настройках ⚙️.'],
    answer: mathCheck.verified ? mathCheck.value : 'Не удалось вычислить локально',
    verified: mathCheck.verified,
    sourceLabel: 'Локальный OCR',
  };
}

/**
 * Solve an expression typed/corrected manually (LaTeX or plain text).
 */
function solveExpression(text) {
  const latex = String(text || '').trim();
  if (!latex) throw new Error('Пустое выражение.');
  const check = verifyWithMathJs(latex);
  return {
    latex,
    steps: check.verified ? [`math.js: ${check.normalized} = ${check.value}`] : [],
    answer: check.verified ? check.value : 'Не удалось вычислить (возможно, есть переменные)',
    verified: check.verified,
    sourceLabel: 'Ручной ввод',
  };
}

/**
 * Unified recognition + math.js verification pipeline.
 */
async function recognizeAndSolve({ strokes, canvasWidth, canvasHeight, settings, onProgress }) {
  const base64Png = exportStrokesToBase64(strokes, canvasWidth, canvasHeight);
  const hasKey = Boolean(settings.apiKey && settings.apiKey.trim().length > 5);

  let result;
  if (settings.provider === 'local' || !hasKey) {
    result = await recognizeLocally(base64Png, onProgress);
  } else if (settings.provider === 'openai') {
    if (onProgress) onProgress('Отправка в OpenAI Vision…');
    result = await recognizeWithOpenAI(base64Png, settings.apiKey.trim(), settings.model);
  } else {
    if (onProgress) onProgress('Отправка в Google Gemini…');
    result = await recognizeWithGemini(base64Png, settings.apiKey.trim(), settings.model);
  }

  // Re-verify numeric expressions with math.js for maximum calculation accuracy
  const check = verifyWithMathJs(result.latex);
  if (check.verified && check.value !== null) {
    result.verified = true;
    result.mathJsValue = check.value;
    // Prefer math.js exact evaluation when AI answer is empty or differs numerically
    const aiNum = Number(String(result.answer).replace(',', '.'));
    const jsNum = Number(check.value);
    if (!result.answer || (!Number.isNaN(aiNum) && !Number.isNaN(jsNum) && Math.abs(aiNum - jsNum) > 1e-6)) {
      result.answer = check.value;
    }
  } else {
    result.verified = Boolean(result.verified);
  }

  return result;
}

  global.AirMath = global.AirMath || {};
  global.AirMath.DEFAULT_MODELS = DEFAULT_MODELS;
  global.AirMath.exportStrokesToBase64 = exportStrokesToBase64;
  global.AirMath.normalizeLatexToMathJs = normalizeLatexToMathJs;
  global.AirMath.verifyWithMathJs = verifyWithMathJs;
  global.AirMath.fetchAvailableGeminiModels = fetchAvailableGeminiModels;
  global.AirMath.recognizeAndSolve = recognizeAndSolve;
  global.AirMath.solveExpression = solveExpression;
})(window);
