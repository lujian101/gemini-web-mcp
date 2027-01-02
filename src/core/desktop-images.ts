import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { translate, type ResolvedLocale } from "./i18n.js";

type Size = { width: number; height: number };
export type DesktopImageDecoder = (buffer: Buffer) => {
  getSize(): Size;
  resize(size: Size): { getSize(): Size; toJPEG(quality: number): Buffer };
};

/** Limit the total encoded image payload of one response. Preserve text block order. */
export function compressDesktopImages(result: CallToolResult, locale: ResolvedLocale, decode: DesktopImageDecoder) {
  const content: CallToolResult["content"] = [];
  let remaining = 1024 * 1024;
  let inputRemaining = 20 * 1024 * 1024;
  for (const block of result.content) {
    if (block.type !== "image") {
      content.push(block);
      continue;
    }
    let sent = false;
    try {
      if (remaining && block.data.length <= inputRemaining && /^image\/(png|jpe?g)$/i.test(block.mimeType)) {
        inputRemaining -= block.data.length;
        const image = decode(Buffer.from(block.data, "base64"));
        const { width, height } = image.getSize();
        if (width > 0 && height > 0 && width * height <= 64_000_000) {
          for (const limit of [1600, 1200, 800]) {
            const scale = Math.min(1, limit / Math.max(width, height));
            const resized = image.resize({
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
            });
            const jpeg = resized.toJPEG(limit === 1600 ? 80 : 65);
            if (!jpeg.length || jpeg.length > remaining) continue;
            const out = resized.getSize();
            remaining -= jpeg.length;
            content.push({ type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64") });
            content.push({ type: "text", text: translate(locale, "desktop.capsule.dimensions", {
              original: `${width}×${height}`, output: `${out.width}×${out.height}`,
            }) });
            sent = true;
            break;
          }
        }
      }
    } catch {
      // Never return the unbounded original on a codec error.
    }
    if (!sent) content.push({ type: "text", text: translate(locale, "desktop.capsule.omitted") });
  }
  return { ...result, content };
}
