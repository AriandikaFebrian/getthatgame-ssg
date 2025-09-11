// src/app/api/scrape-games/route.ts
import { NextResponse } from "next/server";
import puppeteer from "puppeteer";
import fs from "fs";
import path from "path";
import axios from "axios";
import { Game } from "../../../../types";

const BASE_URL = "https://elamigos.site";
const CONCURRENT_TABS = 3;
const RAWG_API_KEY = process.env.RAWG_API_KEY;
const RAWG_BASE = "https://api.rawg.io/api";

// helper slug
function slugify(title: string) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Ambil detail RAWG (search -> detail)
async function fetchRawgDetail(title: string) {
  if (!RAWG_API_KEY) return null;
  try {
    const searchRes = await axios.get(`${RAWG_BASE}/games`, {
      params: { key: RAWG_API_KEY, search: title, page_size: 1 },
    });
    const rawgGame = searchRes.data.results?.[0];
    if (!rawgGame) return null;

    const idOrSlug = rawgGame.slug || rawgGame.id;
    const detailRes = await axios.get(`${RAWG_BASE}/games/${idOrSlug}`, {
      params: { key: RAWG_API_KEY },
    });
    return detailRes.data;
  } catch (err) {
    console.warn("RAWG fetch error:", (err as any)?.message || err);
    return null;
  }
}

// Enrichment dari RAWG → desc, sys req & ss gameplay
async function enrichWithRAWG(game: Game): Promise<Game> {
  try {
    const detail = await fetchRawgDetail(game.title);
    if (!detail) return game;

    const englishTags =
      detail.tags
        ?.map((t: any) => t.name)
        .filter((tag: string) => /^[\x00-\x7F]+$/.test(tag)) || [];

    game.rating = game.rating || detail.rating || 0;
    game.releaseDate = game.releaseDate || detail.released || "";
    game.developer =
      game.developer || (detail.developers?.map((d: any) => d.name).join(", ") || "");
    game.publisher =
      game.publisher || (detail.publishers?.map((p: any) => p.name).join(", ") || "");

    if (!game.genres || game.genres.length === 0) {
      game.genres = detail.genres?.map((g: any) => g.name) || [];
    }
    if (!game.tags || game.tags.length === 0) {
      game.tags =
        englishTags.length > 0
          ? Array.from(new Set(englishTags))
          : detail.tags?.map((t: any) => t.name) || [];
    }

    if (detail.description_raw) {
      game.description = detail.description_raw;
    }

    const pcPlatform =
      detail.platforms?.find(
        (p: any) =>
          p?.platform?.name?.toLowerCase() === "pc" ||
          p?.platform?.slug?.toLowerCase() === "pc"
      ) || null;

    const req = pcPlatform?.requirements || null;
    let sys = "";
    if (req) {
      const min = typeof req.minimum === "string" ? req.minimum.trim() : null;
      const rec = typeof req.recommended === "string" ? req.recommended.trim() : null;
      if (min || rec) {
        sys += "System requirements for PC\n";
        if (min) sys += `\n${min}\n\n`;
        if (rec) sys += `\n${rec}\n`;
      }
    }
    if (sys && sys.trim().length > "System requirements for PC".length) {
      game.systemRequirements = sys.trim();
    }

    (game as any).metacritic = detail.metacritic || null;

    // Scrape screenshot gameplay dari RAWG web
    try {
      const rawgSlug = detail.slug;
      const browser = await puppeteer.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(`https://rawg.io/games/${rawgSlug}`, { waitUntil: "networkidle2" });

      const gameplayScreenshots: string[] = await page.$$eval(
        "div.game__screenshots-item img.game__screenshot-image",
        (imgs: Element[]) => imgs.map(img => (img as HTMLImageElement).src)
      );

      if (gameplayScreenshots.length > 0) {
        game.screenshots = gameplayScreenshots.slice(0, 5); // max 5 ss
      } else if (!game.screenshots || game.screenshots.length === 0) {
        // fallback ke API
        if (detail.short_screenshots && detail.short_screenshots.length > 0) {
          game.screenshots = detail.short_screenshots.slice(0, 3).map((s: any) => s.image);
        } else if (detail.background_image) {
          game.screenshots = [detail.background_image];
        }
      }

      await browser.close();
    } catch (err) {
      console.warn("Failed to fetch RAWG gameplay screenshots", game.title);
    }

    return game;
  } catch (err) {
    console.warn("RAWG enrichment failed for", game.title, (err as any)?.message || err);
    return game;
  }
}

// Scrape single game detail dari ElAmigos
async function scrapeGameDetail(url: string): Promise<Game | null> {
  let browser: puppeteer.Browser | null = null;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "networkidle2" });

    const title = await page.$eval("h2", (el) => (el.textContent || "").trim()).catch(() => "");
    if (!title) {
      await browser.close();
      return null;
    }
    const slug = slugify(title);

    const h3Texts: string[] = await page.$$eval(
      "h3, .postcontent h3",
      (els: Element[]) => els.map((e) => (e.textContent || "").trim())
    ).catch(() => []);

    let crackInfo = "";
    let uploadSize = "";
    let rarParts = "";
    let isoSize = "";
    let compressions = "";
    let languages: string[] = [];

    h3Texts.forEach((txt) => {
      const lower = txt.toLowerCase();
      if (!crackInfo && lower.includes("crack")) crackInfo = txt;
      else if (lower.includes("upload size"))
        uploadSize = txt.replace(/Upload size.*?:/i, "").trim();
      else if (lower.includes("rar parts"))
        rarParts = txt.replace(/RAR parts:?/i, "").trim();
      else if (lower.includes("iso image size"))
        isoSize = txt.replace(/ISO image size:?/i, "").trim();
      else if (lower.includes("number of compressions"))
        compressions = txt.replace(/Number of compressions:?/i, "").trim();
      else if (lower.includes("languages"))
        languages = txt
          .replace(/Languages:?/i, "")
          .split(",")
          .map((s) => s.trim());
    });

    const coverImage = await page.$eval("img", (el) => (el as HTMLImageElement).src).catch(() => "");
    let screenshots: string[] = [];

    const mirrorHosts = ["1fichier", "google-drive", "mega", "gofile", "pixeldrain"];
    const downloadLinks: Game["downloadLinks"] = [];

    for (const host of mirrorHosts) {
      const files =
        (await page.$$eval(`a[href*="${host}"]`, (links: Element[]) =>
          links.map((link) => ({
            name: (link.textContent || "Part").trim() || "Part",
            url: (link as HTMLAnchorElement).href || "unknown",
            size: "unknown",
            host,
          }))
        ).catch(() => [])) || [];

      if (files.length > 0) {
        downloadLinks.push({ label: host, host, files });
      }
    }

    if (downloadLinks.length === 0) {
      downloadLinks.push({
        label: "unknown",
        host: "unknown",
        files: [{ name: "unknown", url: "unknown", size: "unknown", host: "unknown" }],
      });
    }

    await browser.close();
    browser = null;

    const game: Game = {
      slug,
      title,
      coverImage,
      bannerImage: coverImage,
      platform: "PC",
      rating: 0,
      releaseDate: "",
      developer: "",
      publisher: "",
      description: "",
      genres: [],
      tags: [],
      languages,
      screenshots,
      fileSize: uploadSize || isoSize || "",
      splitInfo: rarParts || compressions || "",
      downloadLinks,
      systemRequirements: "",
      installationNotes: crackInfo || "",
      filecryptInfo: {
        rarPassword: "GetThatGame.Net",
        note: "All download links are interchangeable",
        filesize: uploadSize || isoSize || "",
      },
    };

    const enriched = await enrichWithRAWG(game);
    return enriched;
  } catch (err) {
    console.error("Failed to scrape", url, (err as any)?.message || err);
    if (browser) await browser.close();
    return null;
  }
}

// scrape banyak & simpan
async function scrapeAllGames(gameLinks: { url: string }[]) {
  const results: Game[] = [];
  const dataDir = path.join(process.cwd(), "src", "data");
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, "games.ts");

  let index = 0;
  while (index < gameLinks.length) {
    const batch = gameLinks.slice(index, index + CONCURRENT_TABS);
    const batchResults = await Promise.all(batch.map((link) => scrapeGameDetail(link.url)));
    batchResults.forEach((res) => {
      if (res) results.push(res);
    });

    let content = 'import { Game } from "../types";\n\nexport const games: Game[] = [\n';
    results.forEach((g) => {
      content += "  {\n";
      content += `    slug: ${JSON.stringify(g.slug)},\n`;
      content += `    title: ${JSON.stringify(g.title)},\n`;
      content += `    coverImage: ${JSON.stringify(g.coverImage)},\n`;
      content += `    bannerImage: ${JSON.stringify(g.bannerImage)},\n`;
      content += `    platform: ${JSON.stringify(g.platform)},\n`;
      content += `    rating: ${JSON.stringify(g.rating)},\n`;
      content += `    releaseDate: ${JSON.stringify(g.releaseDate)},\n`;
      content += `    developer: ${JSON.stringify(g.developer)},\n`;
      content += `    publisher: ${JSON.stringify(g.publisher)},\n`;
      content += `    description: ${JSON.stringify(g.description)},\n`;
      content += `    genres: ${JSON.stringify(g.genres)},\n`;
      content += `    tags: ${JSON.stringify(g.tags)},\n`;
      content += `    languages: ${JSON.stringify(g.languages)},\n`;
      content += `    screenshots: ${JSON.stringify(g.screenshots)},\n`;
      content += `    fileSize: ${JSON.stringify(g.fileSize)},\n`;
      content += `    splitInfo: ${JSON.stringify(g.splitInfo)},\n`;
      content += `    downloadLinks: ${JSON.stringify(g.downloadLinks)},\n`;
      content += `    systemRequirements: ${JSON.stringify(g.systemRequirements)},\n`;
      content += `    installationNotes: ${JSON.stringify(g.installationNotes)},\n`;
      content += `    filecryptInfo: ${JSON.stringify(g.filecryptInfo)},\n`;
      content += `    metacritic: ${(g as any).metacritic ?? null},\n`;
      content += "  },\n";
    });
    content += "];\n";
    fs.writeFileSync(filePath, content, "utf-8");

    console.log(`Saved batch up to index ${index + batch.length}, total games: ${results.length}`);
    index += CONCURRENT_TABS;
  }

  return results;
}

// API Route
export async function GET() {
  try {
    const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    const page = await browser.newPage();
    await page.goto(BASE_URL, { waitUntil: "networkidle2" });

    const gameLinks: { url: string }[] = await page.$$eval("a[href]", (links: Element[]) => {
      const BASE_URL = "https://elamigos.site";
      return Array.from(links)
        .map((link) => {
          const href = (link as HTMLAnchorElement).getAttribute("href") || "";
          const fullUrl = href.startsWith("http") ? href : `${BASE_URL}/${href.replace(/^\/+/, "")}`;
          return fullUrl;
        })
        .filter((u) => /\/(data|game|download)\//i.test(u))
        .map((u) => ({ url: u }));
    });

    await browser.close();

    const uniqueLinks = Array.from(new Map(gameLinks.map((g) => [g.url, g])).values());
    const games = await scrapeAllGames(uniqueLinks);

    return NextResponse.json({ success: true, gamesCount: games.length });
  } catch (err) {
    console.error((err as any)?.message || err);
    return NextResponse.json({ success: false, error: (err as Error).message });
  }
}
