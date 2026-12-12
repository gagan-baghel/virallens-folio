import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import {
  getDocument,
  OPS,
  type PDFDocumentProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import { createWorker, OEM } from "tesseract.js";

const require = createRequire(import.meta.url);
const pdfAssets = dirname(require.resolve("pdfjs-dist/package.json"));
const ocrLanguage = dirname(
  require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
);

export const maxPages = 96;
export const maxFileBytes = 10_000_000;

export async function openPDF(pdf: Uint8Array, pageLimit = maxPages) {
  const task = getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: false,
    stopAtErrors: true,
    maxImageSize: 12_000_000,
    canvasMaxAreaInBytes: 16_000_000,
    standardFontDataUrl: join(pdfAssets, "standard_fonts") + sep,
    cMapUrl: join(pdfAssets, "cmaps") + sep,
    cMapPacked: true,
    wasmUrl: join(pdfAssets, "wasm") + sep,
  });
  try {
    const document = await task.promise;
    if (document.numPages < 1 || document.numPages > pageLimit)
      throw new Error("Choose a PDF with 1 to " + pageLimit + " pages.");
    return document;
  } catch (error) {
    await task.destroy().catch(() => {});
    if (error instanceof Error && error.message.startsWith("Choose a PDF"))
      throw error;
    throw Error(
      "This PDF could not be opened. Check the file and remove any password.",
    );
  }
}

async function canvasPage(
  document: PDFDocumentProxy,
  page: number,
  size: number,
) {
  const source = await document.getPage(page);
  const natural = source.getViewport({ scale: 1 });
  const viewport = source.getViewport({
    scale: Math.min(3, size / Math.max(natural.width, natural.height)),
  });
  const canvas = createCanvas(
    Math.max(1, Math.ceil(viewport.width)),
    Math.max(1, Math.ceil(viewport.height)),
  );
  try {
    await source.render({
      canvas: null,
      canvasContext: canvas.getContext(
        "2d",
      ) as unknown as CanvasRenderingContext2D,
      viewport,
      annotationMode: 0,
    }).promise;
    return canvas;
  } finally {
    source.cleanup();
  }
}

export async function renderPage(pdf: Uint8Array, page: number, jpeg = false) {
  const document = await openPDF(pdf, jpeg ? maxPages : 800);
  try {
    const canvas = await canvasPage(document, page, jpeg ? 1200 : 1600);
    return jpeg
      ? canvas.toBuffer("image/jpeg", 82)
      : canvas.toBuffer("image/png");
  } finally {
    await document.loadingTask.destroy();
  }
}

// PDF.js reports positioned fragments. Preserve row breaks and table column gaps.
export async function pageText(document: PDFDocumentProxy, page: number) {
  const source = await document.getPage(page);
  try {
    const { items } = await source.getTextContent();
    const fragments = items
      .flatMap((item) =>
        "str" in item && item.str.trim()
          ? [
              {
                text: item.str.trim(),
                x: item.transform[4],
                y: item.transform[5],
                width: item.width,
              },
            ]
          : [],
      )
      .slice(0, 10_000)
      .sort((a, b) => b.y - a.y || a.x - b.x);
    const rows: { y: number; pieces: typeof fragments }[] = [];
    for (const part of fragments) {
      const row = rows.at(-1);
      if (row && Math.abs(part.y - row.y) <= 3) row.pieces.push(part);
      else rows.push({ y: part.y, pieces: [part] });
    }
    return rows
      .map((row, index) => {
        let end = 0;
        let line = "";
        for (const part of row.pieces.sort((a, b) => a.x - b.x)) {
          const gap = line
            ? Math.min(28, Math.max(1, Math.round((part.x - end) / 5)))
            : 0;
          line += " ".repeat(gap) + part.text;
          end = part.x + part.width;
        }
        return index && rows[index - 1].y - row.y > 29 ? "\n" + line : line;
      })
      .join("\n")
      .slice(0, 100_000);
  } finally {
    source.cleanup();
  }
}

// A scan can have a selectable page number or title. Avoid rendering sparse
// text-only pages and small logos just because their text layer is short.
export async function requiresOCR(
  document: PDFDocumentProxy,
  page: number,
  text: string,
) {
  if (!text.trim()) return true;
  if (text.replace(/\s/g, "").length >= 120) return false;
  const source = await document.getPage(page);
  try {
    const { fnArray, argsArray } = await source.getOperatorList();
    return fnArray.some((op, index) => {
      const args = argsArray[index];
      if (op === OPS.paintImageXObject) return args[1] * args[2] >= 60000;
      if (
        op === OPS.paintInlineImageXObject ||
        op === OPS.paintImageMaskXObject
      )
        return args[0]?.width * args[0]?.height >= 60000;
      return false;
    });
  } finally {
    source.cleanup();
  }
}

export async function ocrWithText(
  document: PDFDocumentProxy,
  page: number,
  text: string,
) {
  const scanned = (await ocrPage(document, page)).trim();
  if (!scanned) return text;
  const missing = text
    .split("\n")
    .filter((line) => line.trim() && !scanned.includes(line.trim()));
  return [...missing, scanned].join("\n");
}

export async function ocrPage(document: PDFDocumentProxy, page: number) {
  const canvas = await canvasPage(document, page, 1500);
  const worker = await createWorker("eng", OEM.LSTM_ONLY, {
    langPath: ocrLanguage,
    cacheMethod: "none",
    workerPath: require.resolve("tesseract.js/src/worker-script/node/index.js"),
    corePath: require.resolve(
      "tesseract.js-core/tesseract-core-simd-lstm.wasm.js",
    ),
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await worker.setParameters({ preserve_interword_spaces: "1" });
    const result = await Promise.race([
      worker.recognize(canvas.toBuffer("image/png")),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(Error("OCR timed out.")), 12_000);
      }),
    ]);
    return result.data.text.slice(0, 100_000);
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}

export async function extract(pdf: Uint8Array, current: () => boolean) {
  const document = await openPDF(pdf, 800);
  try {
    const pages: string[] = [];
    for (let page = 1; page <= document.numPages; page++) {
      if (!current()) throw Error("Document changed.");
      const text = await pageText(document, page);
      pages.push(
        (await requiresOCR(document, page, text))
          ? await ocrWithText(document, page, text)
          : text,
      );
    }
    if (!pages.some((page) => page.trim()))
      throw Error("No readable text found. Try a sharper scan.");
    return pages;
  } finally {
    await document.loadingTask.destroy();
  }
}

function tableBlocks(lines: string[]) {
  const columns = lines.map((line) => line.trim().split(/ {3,}|\t+/).length);
  const blocks: string[] = [];
  let prose: string[] = [];
  for (let index = 0; index < lines.length; ) {
    const count = columns[index];
    if (count < 2 || columns[index + 1] !== count) {
      prose.push(lines[index++]);
      continue;
    }
    if (prose.length) blocks.push(prose.join("\n"));
    prose = [];
    const header = lines[index++];
    let batch = header;
    while (columns[index] === count) {
      const row = lines[index++];
      if (batch !== header && batch.length + row.length + 1 > 1400) {
        blocks.push(batch);
        batch = header;
      }
      batch += "\n" + row;
    }
    blocks.push(batch);
  }
  if (prose.length) blocks.push(prose.join("\n"));
  return blocks;
}

export function passages(
  page: string,
  path: string[] = [],
): { body: string; heading: string }[] {
  const result: { body: string; heading: string }[] = [];
  for (const block of page.trim().split(/\n\s*\n/)) {
    const lines = block.trim().split("\n");
    const first = lines[0].trim();
    const numbered = /^(\d+(?:\.\d+)*)(?:[.)]|\s)\s*[A-Za-z]/.exec(first);
    const title =
      first.length <= 90 &&
      first.split(/\s+/).length <= 9 &&
      !/ {3,}|[.!?;]$/.test(first) &&
      /^[A-Z]/.test(first);
    if (
      numbered ||
      (title && (lines.length === 1 || /^[A-Z\s]+$/.test(first)))
    ) {
      const depth = numbered ? Math.min(numbered[1].split(".").length, 4) : 1;
      path.splice(Math.min(path.length, depth - 1));
      path.push(first);
    }
    const heading = path.join(" › ");
    for (const text of tableBlocks(lines)) {
      for (let start = 0; start < text.length; ) {
        let end = Math.min(start + 1400, text.length);
        if (end < text.length) {
          const boundary = Math.max(
            text.lastIndexOf("\n", end),
            text.lastIndexOf(" ", end),
          );
          if (boundary > start + 900) end = boundary;
        }
        result.push({ body: text.slice(start, end).trim(), heading });
        if (end === text.length) break;
        start = end - 180;
      }
    }
  }
  return result.filter((chunk) => chunk.body.length > 0);
}
