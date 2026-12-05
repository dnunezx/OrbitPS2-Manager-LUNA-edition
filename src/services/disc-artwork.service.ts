import { nativeImage } from "electron";
import conflicts from "../data/ps1-disc-conflicts.json";
import { DISC_ICON_SIZE, encodeDiscScanIcon } from "../utils/png-artwork";

const PSX_DATACENTER = "https://psxdatacenter.com";
const DISC_ART_TIMEOUT_MS = 6_000;
const CONFLICTING_PS1_SERIALS = new Set(conflicts.conflicts);
const catalogues = new Map<string, Promise<Map<string, string | null>>>();

async function downloadDiscArtwork(
  url: string,
  mimeType: string,
  maxBytes: number,
  redirect: RequestRedirect = "error",
): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DISC_ART_TIMEOUT_MS), redirect });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith(mimeType)) {
    await response.body?.cancel();
    throw new Error(`Disc artwork unavailable (${response.status}).`);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("Disc artwork response exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function downloadArchiveDiscIcon(url: string): Promise<Buffer> {
  return downloadDiscArtwork(url, "image/png", 128 * 1024, "follow");
}

function psxPage(html: string, pathPattern: RegExp): URL[] {
  return Array.from(html.matchAll(/\bhref\s*=\s*(["'])([^"']+)\1/gi), ([, , href]) => {
    try {
      const url = new URL(href, PSX_DATACENTER);
      return url.origin === PSX_DATACENTER && pathPattern.test(url.pathname) ? url : null;
    } catch {
      return null;
    }
  }).filter((url) => url !== null);
}

export function findPs1DiscScanUrl(html: string, serial: string): string | undefined {
  const links = psxPage(html, /^\/images\/(?:hires|covers)\/[A-Z]\/[^/]+\/[^/]+\/[^/]+\.html$/i);
  const discMarker = `${serial}-D-`;
  const discLinks = links.filter((url) => url.pathname.split("/").pop()?.toUpperCase().startsWith(discMarker));
  // The archive's original US Final Fantasy VII Disc 1 link shows Disc 3.
  // The Greatest Hits scan has the correct Disc 1 label.
  const preferred = serial === "SCUS-94163" ? "GH" : "ALL";
  const scan = discLinks.find((url) => url.pathname.toUpperCase().endsWith(`${discMarker}${preferred}.HTML`))
    ?? (preferred === "ALL" ? discLinks[0] : undefined);
  if (scan) return `${scan.origin}${scan.pathname.replace(/\.html$/i, ".jpg")}`;
}

export function ps1CataloguePages(html: string): Map<string, string | null> {
  const pages = new Map<string, string | null>();
  for (const [row] of Array.from(html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi))) {
    const serialCell = row.match(/<td\b[^>]*\bclass\s*=\s*["']col2["'][^>]*>([\s\S]*?)<\/td>/i)?.[1];
    if (!serialCell) continue;

    const [page] = psxPage(row, /^\/games\/[A-Z]\/[^/]+\/[A-Z]{4}-\d{5}\.html$/i);
    if (!page) continue;

    for (const serial of serialCell.toUpperCase().match(/\b[A-Z]{4}-\d{5}\b/g) ?? []) {
      const previous = pages.get(serial);
      pages.set(serial, previous === undefined || previous === page.href ? page.href : null);
    }
  }
  return pages;
}

function loadCatalogue(fileName: string): Promise<Map<string, string | null>> {
  let pending = catalogues.get(fileName);
  if (!pending) {
    pending = downloadDiscArtwork(`${PSX_DATACENTER}/${fileName}`, "text/html", 3 * 1024 * 1024)
      .then((html) => ps1CataloguePages(html.toString("latin1")))
      .catch((error) => {
        catalogues.delete(fileName);
        throw error;
      });
    catalogues.set(fileName, pending);
  }
  return pending;
}

async function findPs1DiscScan(serial: string): Promise<string | undefined> {
  const directPage = `${PSX_DATACENTER}/games/${serial}.html`;
  const direct = await downloadDiscArtwork(directPage, "text/html", 1024 * 1024).catch(() => null);
  const scan = direct && findPs1DiscScanUrl(direct.toString("latin1"), serial);
  if (scan) return scan;

  // Multi-disc releases can share one page under the first disc's serial.
  const catalogue = /^(SCES|SLES|SCED|SLED)/.test(serial) ? "plist.html"
    : /^(SCUS|SLUS|SCUD|LSPN)/.test(serial) ? "ulist.html" : "jlist.html";
  const page = (await loadCatalogue(catalogue)).get(serial);
  if (!page || (direct && page.endsWith(`/${serial}.html`))) return;
  const html = await downloadDiscArtwork(page, "text/html", 1024 * 1024);
  return findPs1DiscScanUrl(html.toString("latin1"), serial);
}

export async function downloadPs1DiscIcon(gameId: string): Promise<{ url: string; buffer: Buffer } | null> {
  if (!/^[A-Z]{4}_\d{3}\.\d{2}$/.test(gameId) || CONFLICTING_PS1_SERIALS.has(gameId)) return null;
  const serial = gameId.replace("_", "-").replace(".", "");
  const url = await findPs1DiscScan(serial);
  if (!url) return null;

  const scan = nativeImage.createFromBuffer(await downloadDiscArtwork(url, "image/jpeg", 6 * 1024 * 1024));
  const { width, height } = scan.getSize();
  const square = Math.min(width, height);
  if (square < DISC_ICON_SIZE * 2 || Math.max(width, height) > square * 1.15) return null;

  const centered = scan.crop({ x: Math.floor((width - square) / 2), y: Math.floor((height - square) / 2), width: square, height: square });
  const resized = centered.resize({ width: DISC_ICON_SIZE, height: DISC_ICON_SIZE, quality: "best" });
  return { url, buffer: encodeDiscScanIcon(resized.toPNG()) };
}
