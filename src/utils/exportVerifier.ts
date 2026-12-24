import { domToJpeg } from 'modern-screenshot';
import type { CanvasBlock, SiteCloudConfig, SitePage } from '../types/builder';
import { resolvePortableMediaUrl } from './mediaLibraryStore';
import { generateHtmlExport } from './webStudioCodeGen';

export type ExportVerifyStage = 'idle' | 'capturing' | 'analyzing' | 'fixing' | 'done' | 'error';

export interface ElementStyleFix {
  id: string;
  css: string;
}

export interface VerifyExportResult {
  html: string;
  summary: string;
  issuesFixed: string[];
  model: string;
  usedVisualSnapshot: boolean;
  usedExportSnapshot: boolean;
}

interface CompactBlockSummary {
  id: string;
  type: string;
  name: string;
  text: string;
  style?: Record<string, unknown>;
}

/**
 * Recursively converts local IndexedDB (idb://) and blob: media references
 * into portable Base64 data URLs so standalone exported HTML5 files work anywhere.
 */
export async function resolveBlocksMediaPortable(blocks: CanvasBlock[]): Promise<CanvasBlock[]> {
  const resolveOne = async (block: CanvasBlock): Promise<CanvasBlock> => {
    const next: CanvasBlock = { ...block };

    if (typeof block.imageUrl === 'string' && block.imageUrl.trim()) {
      next.imageUrl = await resolvePortableMediaUrl(block.imageUrl);
    }
    if (typeof block.videoUrl === 'string' && block.videoUrl.trim()) {
      next.videoUrl = await resolvePortableMediaUrl(block.videoUrl);
    }
    if (block.style?.bgImageUrl && block.style.bgImageUrl.trim()) {
      next.style = {
        ...next.style,
        bgImageUrl: await resolvePortableMediaUrl(block.style.bgImageUrl),
      };
    }
    if (Array.isArray(block.itemImages) && block.itemImages.length > 0) {
      next.itemImages = await Promise.all(
        block.itemImages.map(async (u) =>
          typeof u === 'string' && u.trim() ? (await resolvePortableMediaUrl(u)) ?? u : u
        )
      );
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      next.children = await Promise.all(block.children.map((ch) => resolveOne(ch)));
    }
    return next;
  };

  return Promise.all(blocks.map((b) => resolveOne(b)));
}

/**
 * Replaces large inline Base64 data URLs with compact placeholders before sending
 * HTML to the backend verifier, then restores them losslessly afterward.
 */
export function tokenizeLargeDataUrls(html: string): {
  sanitizedHtml: string;
  tokenMap: Record<string, string>;
} {
  const tokenMap: Record<string, string> = {};
  let idx = 0;
  const sanitizedHtml = html.replace(
    /data:(?:image|video|audio|application\/pdf)\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/g,
    (match) => {
      const token = `__SL_ASSET_${idx++}__`;
      tokenMap[token] = match;
      return token;
    }
  );
  return { sanitizedHtml, tokenMap };
}

export function restoreDataUrlTokens(html: string, tokenMap: Record<string, string>): string {
  let out = html;
  for (const [token, dataUrl] of Object.entries(tokenMap)) {
    out = out.split(token).join(dataUrl);
  }
  return out;
}

/**
 * Captures a DOM element as a compressed JPEG data URL using modern-screenshot
 * (handles Tailwind v4 oklch/color-mix cleanly). Returns null if capture fails
 * (e.g. tainted cross-origin canvas) so export never blocks.
 */
export async function captureElementJpegBase64(el: HTMLElement | null): Promise<string | null> {
  if (!el) return null;
  try {
    const dataUrl = await Promise.race<string>([
      domToJpeg(el, {
        quality: 0.78,
        scale: 1,
        backgroundColor: '#0f172a',
        timeout: 7000,
        fetch: {
          requestInit: { mode: 'cors' },
        },
        filter: (node) => {
          if (node instanceof HTMLElement && node.dataset.slIgnoreCapture === 'true') {
            return false;
          }
          return true;
        },
      }),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('Preview capture timed out')), 8000)
      ),
    ]);
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/jpeg;base64,')) {
      return dataUrl;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds a lightweight summary of block structure & key styles for ground-truth comparison.
 */
function buildBlocksSummary(blocks: CanvasBlock[]): CompactBlockSummary[] {
  const flat: CompactBlockSummary[] = [];
  const walk = (list: CanvasBlock[]) => {
    for (const b of list) {
      if (flat.length >= 60) return;
      const st = b.style || {};
      const pickStyle: Record<string, unknown> = {};
      for (const key of [
        'bgColor',
        'textColor',
        'fontSize',
        'fontWeight',
        'fontFamily',
        'textAlign',
        'paddingPx',
        'marginPx',
        'borderRadiusPx',
        'borderWidthPx',
        'borderColor',
        'boxShadow',
        'glassEffect',
        'hoverEffect',
        'animationPreset',
        'gapPx',
        'gridCols',
        'flexDirection',
        'isHidden',
      ] as const) {
        const val = (st as Record<string, unknown>)[key];
        if (val !== undefined && val !== '' && val !== false && val !== 0) {
          pickStyle[key] = val;
        }
      }
      flat.push({
        id: b.id,
        type: b.type,
        name: b.name || b.type,
        text: (b.content || '').slice(0, 80),
        style: Object.keys(pickStyle).length > 0 ? pickStyle : undefined,
      });
      if (Array.isArray(b.children) && b.children.length > 0) {
        walk(b.children);
      }
    }
  };
  walk(blocks);
  return flat;
}

/**
 * Sanitizes AI-returned CSS client-side before injecting into the exported HTML5 document.
 */
export function sanitizeVerifiedCss(css: string): string {
  if (!css) return '';
  return css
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

/**
 * Injects sanitized CSS overrides and element-level rules cleanly into the
 * <style id="sl-ai-verified-css"> placeholder slot without touching scripts or markup.
 */
export function applyVerifiedCssAndFixes(
  html: string,
  verifiedCss: string,
  elementFixes: ElementStyleFix[]
): string {
  const safeMainCss = sanitizeVerifiedCss(verifiedCss);
  const safeElementRules = elementFixes
    .map((fix) => {
      const safeId = fix.id.replace(/[^a-zA-Z0-9_-]/g, '');
      const safeCss = sanitizeVerifiedCss(fix.css);
      if (!safeId || !safeCss) return '';
      // Match both direct id and sl-el- prefixed id generated by webStudioCodeGen
      const selector = safeId.startsWith('sl-')
        ? `#sl-page-root #${safeId}, #${safeId}`
        : `#sl-page-root #sl-el-${safeId}, #sl-el-${safeId}, #sl-page-root #${safeId}`;
      return `${selector} { ${safeCss} }`;
    })
    .filter(Boolean)
    .join('\n');

  const combined = [safeMainCss, safeElementRules].filter(Boolean).join('\n\n').trim();
  if (!combined) return html;

  const placeholderRe = /<style\s+id=["']sl-ai-verified-css["'][^>]*>[\s\S]*?<\/style>/i;
  const injectedTag = `<style id="sl-ai-verified-css">\n/* AI Verified Preview-Match Overrides */\n${combined}\n</style>`;

  if (placeholderRe.test(html)) {
    return html.replace(placeholderRe, injectedTag);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `  ${injectedTag}\n</head>`);
  }
  return html;
}

/**
 * Captures the baseline generated HTML inside a hidden offscreen iframe (same-origin,
 * NO allow-scripts needed for pure static layout/CSS inspection) with a tight timeout.
 * Falls back cleanly to null if anything fails or times out.
 */
async function captureExportedHtmlSnapshot(
  html: string,
  widthPx: number
): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  let iframe: HTMLIFrameElement | null = null;
  try {
    iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.style.position = 'fixed';
    iframe.style.left = '-10000px';
    iframe.style.top = '0';
    iframe.style.width = `${Math.max(360, Math.min(1440, Math.round(widthPx)))}px`;
    iframe.style.height = '900px';
    iframe.style.border = '0';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    document.body.appendChild(iframe);

    // Load safe stripped HTML without scripts so sandboxed static render is instantaneous
    const staticHtml = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2500);
      iframe!.onload = () => {
        clearTimeout(timer);
        setTimeout(resolve, 200);
      };
      iframe!.srcdoc = staticHtml;
    });

    const doc = iframe.contentDocument;
    if (!doc || !doc.body) return null;
    const rootEl = (doc.getElementById('sl-page-root') || doc.body) as HTMLElement;
    return await captureElementJpegBase64(rootEl);
  } catch {
    return null;
  } finally {
    if (iframe && iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  }
}

export interface VerifyAndPrepareParams {
  projectName: string;
  page: SitePage;
  pages: SitePage[];
  cloudConfig?: SiteCloudConfig;
  previewElement: HTMLElement | null;
  onStage?: (stage: ExportVerifyStage, message: string) => void;
}

/**
 * Full end-to-end HTML5 export verification pipeline:
 * 1. Resolves idb:// / blob: media into portable Base64 data URLs
 * 2. Generates upgraded baseline HTML5
 * 3. Captures live Preview screenshot + safe export snapshot (best-effort)
 * 4. Calls POST /api/gemini/verify-export (multimodal Gemini audit)
 * 5. Injects sanitized surgical CSS overrides & restores all media tokens
 */
export async function verifyAndPrepareHtmlExport({
  projectName,
  page,
  pages,
  cloudConfig,
  previewElement,
  onStage,
}: VerifyAndPrepareParams): Promise<VerifyExportResult> {
  const pageLabel = page.name || 'Home';
  onStage?.('capturing', `${pageLabel}: Preview සහ Media සූදානම් කරමින්...`);

  const portableBlocks = await resolveBlocksMediaPortable(page.blocks || []);

  const baselineHtml = generateHtmlExport(
    projectName,
    portableBlocks,
    pages,
    page.pageStyle,
    cloudConfig,
    page.logicFlows || []
  );

  const viewportWidth = previewElement?.getBoundingClientRect().width || 1280;
  const { sanitizedHtml, tokenMap } = tokenizeLargeDataUrls(baselineHtml);

  // Capture screenshots in parallel with non-blocking graceful fallback
  const [previewImageBase64, exportImageBase64] = await Promise.all([
    captureElementJpegBase64(previewElement),
    captureExportedHtmlSnapshot(baselineHtml, viewportWidth),
  ]);

  onStage?.('analyzing', `${pageLabel}: AI Preview සහ Export සංසන්දනය කරමින්...`);

  const response = await fetch('/api/gemini/verify-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pageName: pageLabel,
      slug: page.slug || 'index',
      generatedHtml: sanitizedHtml,
      previewImageBase64: previewImageBase64 || undefined,
      exportImageBase64: exportImageBase64 || undefined,
      blocksSummary: buildBlocksSummary(portableBlocks),
      viewportWidth: Math.round(viewportWidth),
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    summary?: string;
    issuesFixed?: string[];
    verifiedCss?: string;
    elementFixes?: ElementStyleFix[];
    model?: string;
    usedVisualSnapshot?: boolean;
    usedExportSnapshot?: boolean;
  };

  if (!response.ok) {
    throw new Error(payload.error || 'AI export verification failed. Please retry or download baseline HTML.');
  }

  onStage?.('fixing', `${pageLabel}: අඩුපාඩු නිවැරදි කර HTML5 සකස් කරමින්...`);

  const patchedTokenizedHtml = applyVerifiedCssAndFixes(
    sanitizedHtml,
    payload.verifiedCss || '',
    Array.isArray(payload.elementFixes) ? payload.elementFixes : []
  );
  const finalHtml = restoreDataUrlTokens(patchedTokenizedHtml, tokenMap);

  return {
    html: finalHtml,
    summary: payload.summary || 'AI පරීක්ෂාව සාර්ථකයි. HTML5 නිවැරදි කර download කරන ලදී.',
    issuesFixed: Array.isArray(payload.issuesFixed) ? payload.issuesFixed : [],
    model: payload.model || 'gemini-helium',
    usedVisualSnapshot: Boolean(payload.usedVisualSnapshot),
    usedExportSnapshot: Boolean(payload.usedExportSnapshot),
  };
}
