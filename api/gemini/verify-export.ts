import { GoogleGenAI } from '@google/genai';

interface VercelLikeReq {
  method?: string;
  body?: unknown;
}

interface VercelLikeRes {
  status: (code: number) => VercelLikeRes;
  json: (data: unknown) => void;
  setHeader: (name: string, value: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientHighDemandError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset')
  );
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes('api key') || lower.includes('401') || lower.includes('unauthenticated')) {
    return { status: 401, message: 'GEMINI_API_KEY is invalid or unauthorized.' };
  }
  if (lower.includes('429') || lower.includes('quota') || lower.includes('resource_exhausted')) {
    return { status: 429, message: 'Gemini AI rate limit exceeded. Please try again shortly.' };
  }
  if (lower.includes('timeout') || lower.includes('deadline') || lower.includes('504')) {
    return { status: 504, message: 'Gemini AI response timed out. Please retry or download Baseline HTML.' };
  }
  if (isTransientHighDemandError(err)) {
    return { status: 503, message: 'Gemini AI servers are temporarily busy (503). Please retry.' };
  }
  return { status: 500, message: raw || 'Failed to verify HTML5 export with Gemini AI.' };
}

function parseAllowedImageDataUrl(raw?: unknown): { mime_type: 'image/png' | 'image/jpeg'; data: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(trimmed);
  if (!match) return null;
  const mime_type = match[1] as 'image/png' | 'image/jpeg';
  const data = match[2].replace(/\s+/g, '');
  if (!data || data.length > 3_500_000) return null;
  return { mime_type, data };
}

function sanitizeCssSnippet(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .slice(0, maxLen)
    .replace(/<\s*\/?\s*style[^>]*>/gi, '')
    .replace(/<\s*\/?\s*script[^>]*>/gi, '')
    .replace(/[<>]/g, '')
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;]*;?/gi, '')
    .replace(/-moz-binding\s*:[^;]*;?/gi, '')
    .trim();
}

function sanitizeElementId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
}

export default async function handler(req: VercelLikeReq, res: VercelLikeRes): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim() || apiKey === 'MY_GEMINI_API_KEY') {
    res.status(503).json({
      error: 'GEMINI_API_KEY is not configured in the server environment variables.',
    });
    return;
  }

  let body: Record<string, unknown> = {};
  if (typeof req.body === 'string') {
    try {
      body = JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
  } else if (req.body && typeof req.body === 'object') {
    body = req.body as Record<string, unknown>;
  }

  const pageName =
    typeof body.pageName === 'string' && body.pageName.trim()
      ? body.pageName.trim().slice(0, 100)
      : 'Home';
  const slug =
    typeof body.slug === 'string' && body.slug.trim()
      ? body.slug.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'index'
      : 'index';
  const generatedHtml = typeof body.generatedHtml === 'string' ? body.generatedHtml.trim() : '';

  if (!generatedHtml) {
    res.status(400).json({ error: 'generatedHtml is required for export verification.' });
    return;
  }
  if (generatedHtml.length > 260_000) {
    res.status(413).json({ error: 'Generated HTML payload is too large to analyze.' });
    return;
  }

  const previewImg = parseAllowedImageDataUrl(body.previewImageBase64);
  const exportImg = parseAllowedImageDataUrl(body.exportImageBase64);
  const viewportWidth =
    typeof body.viewportWidth === 'number' && Number.isFinite(body.viewportWidth)
      ? Math.max(320, Math.min(1920, Math.round(body.viewportWidth)))
      : 1280;

  const blocksSummary = Array.isArray(body.blocksSummary)
    ? body.blocksSummary.slice(0, 80).map((item) => {
        const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          id: sanitizeElementId(obj.id),
          type: typeof obj.type === 'string' ? obj.type.slice(0, 50) : '',
          name: typeof obj.name === 'string' ? obj.name.slice(0, 80) : '',
          text: typeof obj.text === 'string' ? obj.text.slice(0, 120) : '',
          style:
            obj.style && typeof obj.style === 'object'
              ? JSON.parse(JSON.stringify(obj.style).slice(0, 600))
              : undefined,
        };
      })
    : [];

  const verifyModel = 'gemini-helium';
  const systemInstruction = `You are a senior frontend QA engineer fixing visual mismatches between a live web builder Preview (ground truth) and its standalone exported HTML5 code.

Analyze carefully:
1. Background colors, gradients, contrast, text readability, and light/dark theme alignment.
2. Typography (font families, sizes, weights, line heights, letter spacing, text alignment).
3. Layout & spacing (section padding, gap, flex/grid wrapping, nested row/column widths, card borders, rounded corners, shadows, alignment).
4. Missing Tailwind v4 utility fallbacks (backdrop-blur-xs, shadow-xs, bg-white/6, bg-white/8, border-white/8, oklch-derived colors, etc.) because the exported HTML uses Tailwind v3 Play CDN.
5. Buttons, navbars, badges, avatars, images (object-fit, aspect ratio, clipping), and horizontal overflow prevention.

Strict output rules:
- Return ONLY safe, surgical CSS overrides in "verifiedCss" and optional per-element inline CSS fixes in "elementFixes" (using existing DOM element ids such as "sl-el-..." or "sl-page-root").
- NEVER output <script>, <style>, @import, javascript:, HTML tags, or destructive selectors that hide visible content.
- Keep all existing layouts responsive across mobile and desktop.
- Write "summary" and "issuesFixed" concisely in clear Sinhala (with short English technical terms where helpful).`;

  const inputParts: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mime_type: 'image/png' | 'image/jpeg'; data: string }
  > = [];

  if (previewImg) {
    inputParts.push({
      type: 'text',
      text: `Image 1: ACTUAL LIVE PREVIEW (Ground Truth) at ~${viewportWidth}px width for page "${pageName}" (${slug}.html).`,
    });
    inputParts.push({
      type: 'image',
      mime_type: previewImg.mime_type,
      data: previewImg.data,
    });
  }
  if (exportImg) {
    inputParts.push({
      type: 'text',
      text: `Image 2: CURRENT EXPORTED HTML5 RENDER before AI fixes. Compare every section carefully against Image 1.`,
    });
    inputParts.push({
      type: 'image',
      mime_type: exportImg.mime_type,
      data: exportImg.data,
    });
  }

  const htmlSlice =
    generatedHtml.length > 60_000
      ? `${generatedHtml.slice(0, 60_000)}\n<!-- [truncated for audit] -->`
      : generatedHtml;

  inputParts.push({
    type: 'text',
    text: [
      `Page: ${pageName} (${slug}.html), Target viewport: ${viewportWidth}px`,
      `Visual screenshots attached: preview=${Boolean(previewImg)}, export=${Boolean(exportImg)}`,
      blocksSummary.length > 0
        ? `Live blocks summary (ground-truth styles/structure):\n${JSON.stringify(blocksSummary)}`
        : '',
      `Current generated HTML5 (large data URLs are tokenized as __SL_ASSET_N__ and will be restored automatically — DO NOT alter or mention tokens):\n${htmlSlice}`,
      `Inspect every difference between the live preview and the exported HTML5. Provide surgical CSS rules in "verifiedCss" (scoped to #sl-page-root when appropriate) and targeted fixes in "elementFixes" so the downloaded HTML5 matches the preview faithfully. If the export already matches closely, return minimal polishing CSS and note that in Sinhala.`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  });

  const verifySchema = {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      issuesFixed: { type: 'array', items: { type: 'string' } },
      verifiedCss: { type: 'string' },
      elementFixes: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, css: { type: 'string' } },
          required: ['id', 'css'],
        },
      },
    },
    required: ['summary', 'issuesFixed', 'verifiedCss', 'elementFixes'],
  };

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: verifyModel,
        store: false,
        system_instruction: systemInstruction,
        input: inputParts,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: verifySchema,
        },
      });

      const rawText = (interaction.output_text || '').trim();
      if (!rawText) {
        throw new Error('Empty response received from Gemini visual verifier.');
      }

      const parsed = JSON.parse(rawText) as {
        summary?: unknown;
        issuesFixed?: unknown;
        verifiedCss?: unknown;
        elementFixes?: unknown;
      };

      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 400)
          : 'HTML5 export එක පරීක්ෂා කර දෘශ්‍ය අඩුපාඩු නිවැරදි කරන ලදී.';
      const issuesFixed = Array.isArray(parsed.issuesFixed)
        ? parsed.issuesFixed
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim().slice(0, 180))
            .slice(0, 12)
        : [];
      const verifiedCss = sanitizeCssSnippet(parsed.verifiedCss, 24_000);
      const elementFixes = Array.isArray(parsed.elementFixes)
        ? parsed.elementFixes
            .slice(0, 60)
            .map((item) => {
              const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
              const id = sanitizeElementId(obj.id);
              const css = sanitizeCssSnippet(obj.css, 1000);
              return id && css ? { id, css } : null;
            })
            .filter((x): x is { id: string; css: string } => x !== null)
        : [];

      res.status(200).json({
        summary,
        issuesFixed,
        verifiedCss,
        elementFixes,
        model: verifyModel,
        usedVisualSnapshot: Boolean(previewImg),
        usedExportSnapshot: Boolean(exportImg),
      });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isTransientHighDemandError(err)) {
        await sleep(1200);
        continue;
      }
      break;
    }
  }

  const mapped = mapGeminiError(lastErr);
  res.status(mapped.status).json({ error: mapped.message });
}
