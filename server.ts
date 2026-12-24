import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GEMINI_MODEL = 'gemini-3.1-flash-lite';
const FALLBACK_GEMINI_MODEL = 'gemini-4-hydrogen';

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

interface AgentChatMessage {
  role: 'user' | 'assistant';
  text: string;
}

interface StudioBlockSummary {
  id: string;
  type: string;
  name: string;
  content: string;
  subtitle?: string;
  action?: string;
  apiEndpoint?: string;
  style?: Record<string, unknown>;
}

interface StudioContextPayload {
  projectName?: string;
  activePageName?: string;
  activePageSlug?: string;
  activeTab?: 'html' | 'css' | 'js';
  selectedBlock?: StudioBlockSummary | null;
  blocks?: StudioBlockSummary[];
  codeSnippet?: string;
}

const agentResponseSchema = {
  type: Type.OBJECT,
  properties: {
    reply: {
      type: Type.STRING,
      description:
        'Clear, helpful explanation or answer for the user (in Sinhala if the user wrote in Sinhala or mixed Sinhala/English, otherwise English).',
    },
    codeSnippet: {
      type: Type.OBJECT,
      description: 'Optional code snippet or bug fix relevant to the user question or request.',
      properties: {
        language: {
          type: Type.STRING,
          description: 'e.g. html, css, javascript, tsx, python',
        },
        title: {
          type: Type.STRING,
          description: 'Short title describing the snippet',
        },
        code: {
          type: Type.STRING,
          description: 'Clean, ready-to-use code',
        },
      },
      required: ['language', 'title', 'code'],
    },
    actions: {
      type: Type.ARRAY,
      description:
        'Structured studio builder actions to add, edit, style, or delete blocks on the active canvas page.',
      items: {
        type: Type.OBJECT,
        properties: {
          type: {
            type: Type.STRING,
            description:
              'One of: add-block, update-block, delete-block, move-block, select-block, update-page-style, create-page, switch-code-tab',
          },
          summary: {
            type: Type.STRING,
            description: 'Short label describing this action',
          },
          templateId: {
            type: Type.STRING,
            description:
              'Template ID for add-block, e.g. tpl-navbar, tpl-section, tpl-row, tpl-column, tpl-card, tpl-heading, tpl-paragraph, tpl-richtext, tpl-button, tpl-submit-button, tpl-icon-button, tpl-text-input, tpl-email-input, tpl-password-input, tpl-textarea, tpl-select, tpl-checkbox, tpl-switch, tpl-rating-bar, tpl-slider, tpl-image, tpl-icon, tpl-avatar, tpl-video, tpl-youtube-player, tpl-badge, tpl-stat, tpl-pricing, tpl-testimonial, tpl-accordion, tpl-datatable, tpl-chart, tpl-progress-bar, tpl-modal, tpl-footer, tpl-fetch, tpl-flask, tpl-storage, tpl-cloud-db, tpl-auth, tpl-counter, tpl-toggle, tpl-timer, tpl-if-else',
          },
          blockType: {
            type: Type.STRING,
            description: 'Fallback block type, e.g. ui-heading, ui-button, ui-card, ui-input',
          },
          targetBlockId: {
            type: Type.STRING,
            description: 'Existing block ID for update-block, delete-block, move-block, or select-block',
          },
          positionIndex: {
            type: Type.NUMBER,
            description: 'Optional 0-based index for inserting or moving a block',
          },
          name: { type: Type.STRING },
          content: { type: Type.STRING },
          subtitle: { type: Type.STRING },
          optionsCsv: {
            type: Type.STRING,
            description: 'Comma or pipe separated options/items for lists, dropdowns, chips, rows, columns',
          },
          imageUrl: { type: Type.STRING },
          videoUrl: { type: Type.STRING },
          actionType: {
            type: Type.STRING,
            description:
              'Optional click action: alert, navigate-page, open-url, call-api, increment-counter, toggle-visibility, submit-form, show-confirm, copy-clipboard',
          },
          actionPayload: { type: Type.STRING },
          apiEndpoint: { type: Type.STRING },
          httpMethod: { type: Type.STRING },
          stylePatch: {
            type: Type.OBJECT,
            properties: {
              customTextHex: { type: Type.STRING },
              customBgHex: { type: Type.STRING },
              bgGradient: { type: Type.STRING },
              textGradient: { type: Type.STRING },
              textShadow: { type: Type.STRING },
              borderColor: { type: Type.STRING },
              borderWidth: { type: Type.STRING },
              borderRadius: { type: Type.STRING },
              fontFamily: { type: Type.STRING },
              fontWeight: { type: Type.STRING },
              fontSize: { type: Type.STRING },
              textAlign: { type: Type.STRING },
              padding: { type: Type.STRING },
              shadow: { type: Type.STRING },
            },
          },
          pageStylePatch: {
            type: Type.OBJECT,
            properties: {
              backgroundType: { type: Type.STRING },
              backgroundColor: { type: Type.STRING },
              gradientFrom: { type: Type.STRING },
              gradientTo: { type: Type.STRING },
              textColor: { type: Type.STRING },
              accentColor: { type: Type.STRING },
              liveAnimation: { type: Type.STRING },
            },
          },
          pageName: { type: Type.STRING },
          codeTab: { type: Type.STRING },
        },
        required: ['type', 'summary'],
      },
    },
  },
  required: ['reply'],
};

function buildSystemInstruction(mode: 'agent' | 'ask', ctx: StudioContextPayload): string {
  const blocksList = (ctx.blocks || [])
    .slice(0, 35)
    .map(
      (b, idx) =>
        `${idx}. id="${b.id}" | type="${b.type}" | name="${b.name}" | content="${b.content}"${
          b.subtitle ? ` | subtitle="${b.subtitle}"` : ''
        }${b.action ? ` | action="${b.action}"` : ''}`
    )
    .join('\n');

  const selectedInfo = ctx.selectedBlock
    ? `Selected Block: id="${ctx.selectedBlock.id}", type="${ctx.selectedBlock.type}", name="${ctx.selectedBlock.name}", content="${ctx.selectedBlock.content}", subtitle="${ctx.selectedBlock.subtitle || ''}"`
    : 'Selected Block: none';

  return `You are the built-in Gemini Coding Agent inside a visual Web & App Builder IDE (BlockCraft / SL WebStudio).
Your job is to help the user build UI sections/pages via agent actions AND solve any HTML, CSS, JavaScript, React TSX, or Python Flask coding/debugging questions.

Language Rule:
- Match the user's language. If the user writes in Sinhala (සිංහල) or Singlish, reply naturally in clear Sinhala with accurate technical terms. If the user writes in English, reply in English.

Current Studio Context:
- Project: ${ctx.projectName || 'WebStudio Project'}
- Active Page: ${ctx.activePageName || 'Home'} (/${ctx.activePageSlug || 'index'})
- Active Studio Tab: ${ctx.activeTab || 'html'}
- ${selectedInfo}
- Current Page Blocks (${ctx.blocks?.length || 0}):
${blocksList || '(empty canvas)'}
${ctx.codeSnippet ? `\n- Generated Code Excerpt (${ctx.activeTab || 'html'}):\n\`\`\`\n${ctx.codeSnippet.slice(0, 3500)}\n\`\`\`` : ''}

Available Block Template IDs for "add-block" actions:
- Layout & Navigation: tpl-navbar, tpl-sidebar, tpl-appbar, tpl-fab, tpl-tabbar, tpl-link, tpl-section (Container), tpl-row, tpl-column, tpl-stack, tpl-card, tpl-listview, tpl-grid, tpl-spacer, tpl-divider, tpl-vertical-divider, tpl-pageview, tpl-carousel, tpl-wrap, tpl-datatable, tpl-flex, tpl-modal, tpl-footer
- Typography & Stats: tpl-heading, tpl-paragraph, tpl-richtext, tpl-badge, tpl-stat, tpl-markdown
- Forms & Interactive: tpl-button, tpl-submit-button, tpl-icon-button, tpl-text-input, tpl-email-input, tpl-password-input, tpl-number-input, tpl-date-input, tpl-textarea, tpl-select, tpl-checkbox, tpl-radio, tpl-switch, tpl-checkbox-tile, tpl-switch-tile, tpl-pin-code, tpl-slider, tpl-rating-bar, tpl-credit-card, tpl-counter-button, tpl-choice-chips, tpl-checkbox-group, tpl-file-upload, tpl-form-validation, tpl-pricing, tpl-testimonial, tpl-accordion
- Media & Widgets: tpl-image, tpl-icon, tpl-video, tpl-youtube-player, tpl-avatar, tpl-list-tile, tpl-slidable-tile, tpl-calendar, tpl-toggle-icon, tpl-audio-player, tpl-progress-bar, tpl-chart, tpl-barcode, tpl-tooltip, tpl-genui-chat
- Logic & Backend: tpl-hat-onload, tpl-hat-click, tpl-if-else, tpl-loop, tpl-counter, tpl-toggle, tpl-timer, tpl-variable, tpl-list, tpl-object, tpl-feedback, tpl-storage, tpl-cloud-db, tpl-auth, tpl-fetch, tpl-flask, tpl-device

Valid stylePatch properties:
- customTextHex (e.g. "#FFFFFF"), customBgHex (e.g. "#0F172A"), bgGradient (CSS linear-gradient), textGradient (CSS linear-gradient), textShadow (CSS text-shadow), borderColor (hex), borderWidth ("1px" | "2px"), borderRadius ("rounded-lg" | "rounded-xl" | "rounded-2xl" | "rounded-full"), fontFamily ("sans" | "serif" | "mono" | "display" | "rounded" | "condensed" | "script"), fontWeight ("normal" | "medium" | "semibold" | "bold" | "extrabold"), fontSize ("xs" | "sm" | "base" | "lg" | "xl" | "2xl" | "3xl" | "4xl"), textAlign ("left" | "center" | "right"), padding ("p-2" | "p-4" | "p-6"), shadow ("shadow-none" | "shadow-md" | "shadow-xl" | "shadow-2xl").

Valid pageStylePatch properties:
- backgroundType ("solid" | "gradient"), backgroundColor (hex), gradientFrom (hex), gradientTo (hex), textColor (hex), accentColor (hex), liveAnimation ("none" | "meteors" | "starfield" | "aurora" | "particles" | "cyber-grid" | "snow").

Mode Behavior (${mode.toUpperCase()}):
${
  mode === 'agent'
    ? `- In AGENT mode, whenever the user asks to build, add, edit, style, fix, or redesign something on the page, emit concrete "actions" so the IDE updates the live canvas immediately!
- Also include a helpful "codeSnippet" if the user asked for custom code or wants to inspect the HTML/CSS/JS/React/Flask code.
- When styling or updating the currently selected block, include its targetBlockId.`
    : `- In ASK / DEBUG mode, focus on diagnosing coding problems, answering HTML/CSS/JS/React/Python Flask questions, explaining errors clearly, and providing clean, fixed "codeSnippet" blocks.
- Only emit "actions" if the user explicitly asks you to apply a fix directly to their canvas.`
}`;
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (lower.includes('api_key_invalid') || lower.includes('api key not valid')) {
    return {
      status: 400,
      message: 'GEMINI_API_KEY is invalid. Check your key in Settings > Secrets.',
    };
  }
  if (lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      message: 'Gemini API access denied (403). Verify GEMINI_API_KEY permissions in Settings > Secrets.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      message: 'Gemini API rate limit or quota reached (429). Please wait a moment and try again.',
    };
  }
  if (lower.includes('not_found') || lower.includes('404')) {
    return {
      status: 404,
      message: `Requested Gemini model (${GEMINI_MODEL}) was not found or is unavailable.`,
    };
  }
  if (lower.includes('504') || lower.includes('timeout')) {
    return {
      status: 504,
      message:
        'Gemini AI response timed out due to heavy load. Please click Retry or switch models.',
    };
  }
  if (isTransientHighDemandError(err)) {
    return {
      status: 503,
      message:
        'Gemini AI servers are temporarily experiencing high demand (503). Please wait a few seconds and click Retry.',
    };
  }
  return {
    status: 500,
    message: raw || 'Failed to generate response from Gemini AI.',
  };
}

async function startServer() {
  const app = express();
  const agentJsonParser = express.json({ limit: '2mb' });

  app.get('/api/gemini/health', (_req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY;
    const configured = Boolean(apiKey && apiKey.trim() && apiKey !== 'MY_GEMINI_API_KEY');
    res.json({ ok: true, configured, model: GEMINI_MODEL });
  });

  app.post('/api/gemini/agent', agentJsonParser, async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || !apiKey.trim() || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error:
          'GEMINI_API_KEY is not configured. Please add GEMINI_API_KEY in Settings > Secrets to use the Gemini Coding Agent.',
      });
      return;
    }

    const body = (req.body || {}) as {
      messages?: AgentChatMessage[];
      mode?: 'agent' | 'ask';
      model?: string;
      studioContext?: StudioContextPayload;
    };

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const mode = body.mode === 'ask' ? 'ask' : 'agent';
    const primaryModel =
      body.model === 'gemini-4-hydrogen' ? 'gemini-4-hydrogen' : GEMINI_MODEL;
    const fallbackModel =
      primaryModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : FALLBACK_GEMINI_MODEL;
    const studioContext = body.studioContext || {};

    const validMessages = messages
      .filter((m) => m && typeof m.text === 'string' && m.text.trim().length > 0)
      .slice(-12);

    if (validMessages.length === 0) {
      res.status(400).json({ error: 'Prompt message cannot be empty.' });
      return;
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const contents = validMessages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.text }],
      }));

      const systemInstruction = buildSystemInstruction(mode, studioContext);

      const attemptGenerate = async (modelName: string, timeoutMs: number) => {
        const genPromise = ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: agentResponseSchema,
            ...(modelName === 'gemini-4-hydrogen'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
          },
        });
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            reject(new Error(`504 Gateway Timeout: ${modelName} took too long to respond.`));
          }, timeoutMs);
        });
        try {
          return await Promise.race([genPromise, timeoutPromise]);
        } finally {
          if (timerId) clearTimeout(timerId);
        }
      };

      const shouldFallback = (err: unknown) => {
        const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        return isTransientHighDemandError(err) || msg.includes('timeout') || msg.includes('504');
      };

      let usedModel = primaryModel;
      let response;
      try {
        response = await attemptGenerate(primaryModel, 14000);
      } catch (firstErr) {
        if (!shouldFallback(firstErr)) throw firstErr;
        await sleep(300);
        usedModel = fallbackModel;
        response = await attemptGenerate(fallbackModel, 14000);
      }

      const rawText = response.text?.trim() || '';
      if (!rawText) {
        res.status(502).json({ error: 'Gemini returned an empty response. Please try again.' });
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = { reply: rawText, actions: [] };
      }

      res.json({
        reply: typeof parsed.reply === 'string' ? parsed.reply : rawText,
        codeSnippet:
          parsed.codeSnippet && typeof parsed.codeSnippet === 'object' ? parsed.codeSnippet : null,
        actions: Array.isArray(parsed.actions) ? parsed.actions : [],
        model: usedModel,
      });
    } catch (err) {
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  function parseAllowedImageDataUrl(raw?: unknown): { mime_type: 'image/png' | 'image/jpeg'; data: string } | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(trimmed);
    if (!match) return null;
    const mime_type = match[1] as 'image/png' | 'image/jpeg';
    const data = match[2].replace(/\s+/g, '');
    // Reject oversized images (> ~3.5MB raw base64 chars)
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
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    return cleaned.slice(0, 120);
  }

  const verifyExportJsonParser = express.json({ limit: '8mb' });

  app.post('/api/gemini/verify-export', verifyExportJsonParser, async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || !apiKey.trim() || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error:
          'GEMINI_API_KEY is not configured. Please add GEMINI_API_KEY in Settings > Secrets to use AI Export Verification.',
      });
      return;
    }

    const body = (req.body || {}) as {
      pageName?: unknown;
      slug?: unknown;
      generatedHtml?: unknown;
      previewImageBase64?: unknown;
      exportImageBase64?: unknown;
      blocksSummary?: unknown;
      viewportWidth?: unknown;
    };

    const pageName =
      typeof body.pageName === 'string' && body.pageName.trim()
        ? body.pageName.trim().slice(0, 100)
        : 'Home';
    const slug =
      typeof body.slug === 'string' && body.slug.trim()
        ? body.slug.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'index'
        : 'index';
    const generatedHtml =
      typeof body.generatedHtml === 'string' ? body.generatedHtml.trim() : '';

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
        issuesFixed: {
          type: 'array',
          items: { type: 'string' },
        },
        verifiedCss: { type: 'string' },
        elementFixes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              css: { type: 'string' },
            },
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
          generation_config: {
            thinking_level: 'low',
          },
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

        res.json({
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
  });

  // Always return JSON (never HTML) for body-parser errors on /api routes
  app.use((err: { type?: string; status?: number; message?: string }, req: Request, res: Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api/') && err) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        res.status(413).json({
          error: 'Preview screenshot or HTML payload is too large (HTTP 413). Please try a smaller page or download Baseline HTML.',
        });
        return;
      }
      if (err.type === 'entity.parse.failed' || err.status === 400) {
        res.status(400).json({ error: 'Invalid JSON request payload.' });
        return;
      }
    }
    next(err);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    const setNoCacheHeaders = (res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    };
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            filePath.endsWith('.html') ||
            base === 'sw.js' ||
            base === 'registerSW.js' ||
            base.startsWith('workbox-') ||
            base === 'manifest.webmanifest' ||
            base === 'manifest.json'
          ) {
            setNoCacheHeaders(res);
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (_req: Request, res: Response) => {
      setNoCacheHeaders(res);
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
