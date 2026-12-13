import type { ContentItem, OrganizedCatalog } from '../types/streamvault';
import { inferIndustryFromLanguage } from './validation';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

export function organizeCatalog(items: ContentItem[]): OrganizedCatalog {
  if (items.length === 0) {
    return {
      featured: [],
      latestUploads: [],
      top10Today: [],
      weeklyTop10: [],
      imdbTopRated: [],
      byIndustry: [],
      byYear: [],
      byGenre: [],
    };
  }

  const now = Date.now();

  const featuredExplicit = items.filter((item) => item.featured);
  const featured =
    featuredExplicit.length > 0
      ? [...featuredExplicit].sort((a, b) => b.createdAtMs - a.createdAtMs)
      : [...items].sort((a, b) => b.imdb - a.imdb).slice(0, 3);

  const latestUploads = [...items].sort((a, b) => b.createdAtMs - a.createdAtMs);

  // Top 10 Today: only real titles viewed in the last 24h with dailyViews > 0
  const top10Today = [...items]
    .filter((item) => item.dailyViews > 0 && now - item.lastViewedAtMs <= DAY_MS)
    .sort((a, b) => b.dailyViews - a.dailyViews)
    .slice(0, 10);

  // Weekly Top 10: only real titles viewed in the last 7 days with weeklyViews > 0
  const weeklyTop10 = [...items]
    .filter((item) => item.weeklyViews > 0 && now - item.lastViewedAtMs <= WEEK_MS)
    .sort((a, b) => b.weeklyViews - a.weeklyViews)
    .slice(0, 10);

  // IMDb Top Rated
  const imdbTopRated = [...items].sort((a, b) => b.imdb - a.imdb);

  // By Industry & Universe Collections (e.g. "Hollywood" + "MCU" / "DC" both listed cleanly)
  const industryMap = new Map<string, ContentItem[]>();
  const addToIndustryGroup = (groupKey: string, item: ContentItem) => {
    const list = industryMap.get(groupKey) ?? [];
    if (!list.some((existing) => existing.id === item.id)) {
      list.push(item);
      industryMap.set(groupKey, list);
    }
  };
  for (const item of latestUploads) {
    const industryName = (item.industry && item.industry.trim()) || inferIndustryFromLanguage(item.language);
    addToIndustryGroup(industryName, item);
    if (Array.isArray(item.collections)) {
      for (const col of item.collections) {
        const cleanCol = col.trim();
        if (cleanCol && cleanCol !== industryName) {
          addToIndustryGroup(cleanCol, item);
        }
      }
    }
  }
  const byIndustry = Array.from(industryMap.entries())
    .sort(([, aList], [, bList]) => bList.length - aList.length)
    .map(([industry, groupItems]) => ({
      industry,
      items: groupItems,
    }));

  // By Year (newest release year first)
  const yearMap = new Map<number, ContentItem[]>();
  for (const item of latestUploads) {
    const list = yearMap.get(item.year) ?? [];
    list.push(item);
    yearMap.set(item.year, list);
  }
  const byYear = Array.from(yearMap.entries())
    .sort(([yA], [yB]) => yB - yA)
    .map(([year, groupItems]) => ({
      year,
      label: `${year} Releases`,
      items: groupItems,
    }));

  // By Genre
  const genreMap = new Map<string, ContentItem[]>();
  for (const item of latestUploads) {
    for (const g of item.genre) {
      const list = genreMap.get(g) ?? [];
      list.push(item);
      genreMap.set(g, list);
    }
  }
  const byGenre = Array.from(genreMap.entries())
    .sort(([, aList], [, bList]) => bList.length - aList.length)
    .map(([genre, groupItems]) => ({
      genre,
      items: groupItems,
    }));

  return {
    featured,
    latestUploads,
    top10Today,
    weeklyTop10,
    imdbTopRated,
    byIndustry,
    byYear,
    byGenre,
  };
}
