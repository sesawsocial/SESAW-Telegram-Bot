const ADJACENCY_CSV_URL =
  "https://raw.githubusercontent.com/sesawsocial/SESAW-Telegram-Bot/main/data/Confini%20comuni%20ER.csv";
const MUNICIPALITIES_GEOJSON_URL =
  "https://raw.githubusercontent.com/Sesaw-italia/geojson/main/emilia_romagna_municipalities.geojson";

const PROVINCE_CODES: Record<string, string> = {
  "bologna": "BO",
  "ferrara": "FE",
  "forli-cesena": "FC",
  "forli cesena": "FC",
  "modena": "MO",
  "parma": "PR",
  "piacenza": "PC",
  "ravenna": "RA",
  "reggio nell'emilia": "RE",
  "reggio emilia": "RE",
  "rimini": "RN"
};

export interface MunicipalityTerritory {
  name: string;
  province: string;
}

interface TerritoryData {
  municipalities: Map<string, MunicipalityTerritory>;
  adjacency: Map<string, string[]>;
}

interface MunicipalitiesGeoJSON {
  type: "FeatureCollection";
  features: {
    geometry: { type: string; coordinates: unknown };
    properties: Record<string, unknown> | null;
  }[];
}

let territoryPromise: Promise<TerritoryData> | null = null;
let geoJsonPromise: Promise<MunicipalitiesGeoJSON> | null = null;

export function normalizeMunicipalityName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("it")
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSemicolonCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (quoted) {
      if (character === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ";") {
      row.push(cell.trim());
      cell = "";
    } else if (character === "\n") {
      row.push(cell.replace(/\r$/, "").trim());
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }

  if (cell.length || row.length) {
    row.push(cell.replace(/\r$/, "").trim());
    rows.push(row);
  }
  return rows;
}

async function getTerritoryData(): Promise<TerritoryData> {
  if (!territoryPromise) {
    territoryPromise = (async () => {
      const response = await fetch(ADJACENCY_CSV_URL, {
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`Errore lettura confini comunali: HTTP ${response.status}`);

      const rows = parseSemicolonCsv(await response.text());
      if (
        rows.length < 2 ||
        rows[0][0] !== "COMUNE" ||
        rows[0][1] !== "COMUNE ADIACENTE"
      ) {
        throw new Error("Formato CSV dei confini comunali non valido.");
      }

      const municipalities = new Map<string, MunicipalityTerritory>();
      const adjacencySets = new Map<string, Set<string>>();

      for (const row of rows.slice(1)) {
        const municipality = row[0];
        const neighbor = row[1];
        const province = row[2];
        if (!municipality || !province) continue;

        const municipalityKey = normalizeMunicipalityName(municipality);
        municipalities.set(municipalityKey, { name: municipality, province });

        if (neighbor) {
          if (!adjacencySets.has(municipalityKey)) {
            adjacencySets.set(municipalityKey, new Set<string>());
          }
          adjacencySets.get(municipalityKey)?.add(neighbor);
        }
      }

      const adjacency = new Map<string, string[]>();
      for (const [key, names] of adjacencySets) {
        adjacency.set(key, [...names]);
      }

      return { municipalities, adjacency };
    })().catch((error) => {
      territoryPromise = null;
      throw error;
    });
  }
  return territoryPromise;
}

export async function resolveProvinceCode(value: string): Promise<string | null> {
  const normalized = normalizeMunicipalityName(
    value.replace(/^provincia\s+/i, "").replace(/^di\s+/i, "")
  );
  return PROVINCE_CODES[normalized] ?? null;
}

export async function resolveMunicipality(value: string): Promise<MunicipalityTerritory | null> {
  const data = await getTerritoryData();
  return data.municipalities.get(normalizeMunicipalityName(value)) ?? null;
}

export async function getAdjacentMunicipalities(municipality: string): Promise<string[]> {
  const data = await getTerritoryData();
  return data.adjacency.get(normalizeMunicipalityName(municipality)) ?? [];
}

async function getMunicipalitiesGeoJSON(): Promise<MunicipalitiesGeoJSON> {
  if (!geoJsonPromise) {
    geoJsonPromise = (async () => {
      const response = await fetch(MUNICIPALITIES_GEOJSON_URL, {
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error(`Errore lettura geometrie comunali: HTTP ${response.status}`);
      const data = await response.json() as MunicipalitiesGeoJSON;
      if (data.type !== "FeatureCollection" || !Array.isArray(data.features)) {
        throw new Error("Il GeoJSON dei comuni non ha un formato valido.");
      }
      return data;
    })().catch((error) => {
      geoJsonPromise = null;
      throw error;
    });
  }
  return geoJsonPromise;
}

function pointOnSegment(
  x: number, y: number, x1: number, y1: number, x2: number, y2: number
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSquared = dx * dx + dy * dy;

  // Un segmento degenere (due vertici consecutivi identici) non contiene
  // qualsiasi punto: contiene soltanto il proprio vertice.
  if (lengthSquared <= 1e-20) {
    return (x - x1) ** 2 + (y - y1) ** 2 <= 1e-20;
  }

  const cross = (x - x1) * dy - (y - y1) * dx;
  if (Math.abs(cross) > 1e-10) return false;
  const dot = (x - x1) * dx + (y - y1) * dy;
  if (dot < 0) return false;
  return dot <= lengthSquared;
}

function pointInRing(longitude: number, latitude: number, value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 4) return false;
  let inside = false;

  for (let i = 0, j = value.length - 1; i < value.length; j = i++) {
    const current = value[i];
    const previous = value[j];
    if (!Array.isArray(current) || !Array.isArray(previous)) continue;

    const x1 = Number(previous[0]);
    const y1 = Number(previous[1]);
    const x2 = Number(current[0]);
    const y2 = Number(current[1]);
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;

    if (pointOnSegment(longitude, latitude, x1, y1, x2, y2)) return true;
    const intersects = ((y1 > latitude) !== (y2 > latitude)) &&
      (longitude < ((x2 - x1) * (latitude - y1)) / (y2 - y1) + x1);
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygon(longitude: number, latitude: number, value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (!pointInRing(longitude, latitude, value[0])) return false;
  for (let i = 1; i < value.length; i += 1) {
    if (pointInRing(longitude, latitude, value[i])) return false;
  }
  return true;
}

/** Identica alla ricerca per punto-in-poligono già usata dalla mappa territoriale SESAW. */
export async function findMunicipalityAtCoordinates(
  latitude: number,
  longitude: number
): Promise<string | null> {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const geojson = await getMunicipalitiesGeoJSON();

  for (const feature of geojson.features) {
    const name = feature.properties?.name;
    if (typeof name !== "string" || !name.trim()) continue;

    const { type, coordinates } = feature.geometry;
    if (type === "Polygon" && pointInPolygon(longitude, latitude, coordinates)) {
      return name.trim();
    }
    if (
      type === "MultiPolygon" &&
      Array.isArray(coordinates) &&
      coordinates.some((polygon) => pointInPolygon(longitude, latitude, polygon))
    ) {
      return name.trim();
    }
  }
  return null;
}


const PUBLIC_TERRITORY_URL = "https://sesaw-dati-pubblici.pages.dev/territorio.json";

interface PublicTerritoryMunicipality {
  municipality_name: string;
  province_code: string;
  unione?: string | null;
}
interface PublicTerritoryDocument {
  provinces: { name: string; code: string }[];
  municipalities: PublicTerritoryMunicipality[];
}
let publicTerritoryPromise: Promise<PublicTerritoryDocument> | null = null;

async function getPublicTerritory(): Promise<PublicTerritoryDocument> {
  if (!publicTerritoryPromise) {
    publicTerritoryPromise = (async () => {
      const response = await fetch(PUBLIC_TERRITORY_URL, {
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`Errore lettura territorio SESAW: HTTP ${response.status}`);
      const data = await response.json() as PublicTerritoryDocument;
      if (!Array.isArray(data.municipalities) || !Array.isArray(data.provinces)) {
        throw new Error("Formato del territorio pubblico SESAW non valido.");
      }
      return data;
    })().catch((error) => {
      publicTerritoryPromise = null;
      throw error;
    });
  }
  return publicTerritoryPromise;
}

export interface MunicipalityUnion {
  name: string;
  index: number;
}

async function getUnionNames(): Promise<string[]> {
  const data = await getPublicTerritory();
  return [...new Set(data.municipalities
    .map((item) => item.unione?.trim() ?? "")
    .filter((name) => name && normalizeMunicipalityName(name) !== "nessuna"))]
    .sort((a, b) => a.localeCompare(b, "it"));
}

export async function resolveUnion(value: string): Promise<MunicipalityUnion | null> {
  const names = await getUnionNames();
  const fullQuery = normalizeMunicipalityName(value);
  const query = normalizeMunicipalityName(
    value.replace(/^unione(?:\s+dei)?(?:\s+comuni)?\s+/i, "")
  );
  const index = names.findIndex((name) => {
    const normalized = normalizeMunicipalityName(name);
    return normalized === fullQuery || normalized === query ||
      normalized.replace(/^unione(?:\s+dei)?(?:\s+comuni)?\s+/, "") === query;
  });
  return index < 0 ? null : { name: names[index], index };
}

export async function getUnionNameByIndex(index: number): Promise<string | null> {
  const names = await getUnionNames();
  return Number.isInteger(index) && index >= 0 ? names[index] ?? null : null;
}

export async function getMunicipalitiesInUnion(unionName: string): Promise<string[]> {
  const data = await getPublicTerritory();
  const target = normalizeMunicipalityName(unionName);
  return data.municipalities
    .filter((item) => normalizeMunicipalityName(item.unione ?? "") === target)
    .map((item) => item.municipality_name);
}


/** Suggerisce comuni dal territorio pubblico quando l'utente scrive un nome incompleto. */
export async function findMunicipalitySuggestions(value: string): Promise<string[]> {
  const query = normalizeMunicipalityName(value);
  if (!query) return [];
  const data = await getPublicTerritory();
  const names = [...new Set(data.municipalities.map((item) => item.municipality_name))];
  const normalizedNames = names.map((name) => ({
    name,
    normalized: normalizeMunicipalityName(name)
  }));
  const startsWith = normalizedNames
    .filter((item) => item.normalized.startsWith(query))
    .sort((a, b) => a.name.localeCompare(b.name, "it"));
  const matches = startsWith.length
    ? startsWith
    : normalizedNames
        .filter((item) => item.normalized.split(" ").some((part) => part.startsWith(query)))
        .sort((a, b) => a.name.localeCompare(b.name, "it"));
  return matches.slice(0, 5).map((item) => item.name);
}
