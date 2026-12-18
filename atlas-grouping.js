// @ts-check

/**
 * Geographic regions metadata used by both the interactive SVG world atlas
 * and the card grouping engine.
 */
export const ATLAS_REGIONS = Object.freeze([
  { id: 'central-eu', label: 'Közép-Európa', shortLabel: 'Közép-Eu.', mapLabelX: 468, mapLabelY: 132 },
  { id: 'west-north-eu', label: 'Nyugat- és Észak-Európa', shortLabel: 'Ny./É.-Eu.', mapLabelX: 422, mapLabelY: 96 },
  { id: 'south-east-eu', label: 'Dél- és Kelet-Európa', shortLabel: 'D./K.-Eu.', mapLabelX: 540, mapLabelY: 120 },
  { id: 'north-america', label: 'Észak-Amerika', shortLabel: 'É.-Amerika', mapLabelX: 175, mapLabelY: 128 },
  { id: 'south-america', label: 'Dél- és Közép-Amerika', shortLabel: 'D.-Amerika', mapLabelX: 256, mapLabelY: 286 },
  { id: 'asia', label: 'Ázsia', shortLabel: 'Ázsia', mapLabelX: 678, mapLabelY: 154 },
  { id: 'africa', label: 'Afrika', shortLabel: 'Afrika', mapLabelX: 472, mapLabelY: 258 },
  { id: 'oceania', label: 'Óceánia', shortLabel: 'Óceánia', mapLabelX: 774, mapLabelY: 318 },
  { id: 'unknown', label: 'Besorolatlan', shortLabel: 'Ismeretlen', mapLabelX: 0, mapLabelY: 0 }
]);

const REGION_MAP = new Map(ATLAS_REGIONS.map((r) => [r.id, r]));

/**
 * Crisp schematic world atlas silhouettes (viewBox="0 0 900 420") grouped by
 * interactive region ID. Pure local vector data — zero external requests.
 */
export const WORLD_ATLAS_REGION_SHAPES = Object.freeze([
  {
    id: 'north-america',
    paths: [
      // North America main landmass + Greenland + Central America bridge
      'M62,74 L126,56 L196,48 L266,52 L288,80 L258,108 L268,128 L234,162 L212,188 L194,198 L206,222 L192,226 L168,196 L138,184 L112,158 L98,120 L66,98 Z',
      'M296,26 L354,20 L372,42 L346,66 L306,58 Z',
      'M214,204 L238,208 L232,218 L212,212 Z'
    ]
  },
  {
    id: 'south-america',
    paths: [
      'M218,224 L256,220 L294,242 L316,274 L300,312 L274,352 L252,388 L236,386 L232,344 L222,298 L204,256 Z'
    ]
  },
  {
    id: 'west-north-eu',
    paths: [
      // British Isles + France/Benelux/Iberia-west + Scandinavia
      'M392,102 L406,96 L410,114 L394,118 Z',
      'M404,122 L434,114 L444,128 L438,148 L412,150 L402,136 Z',
      'M434,54 L468,42 L486,58 L478,86 L454,96 L432,84 Z'
    ]
  },
  {
    id: 'central-eu',
    paths: [
      // Central Europe (Germany, Austria, Hungary, Czechia, Slovakia, Poland, Switzerland, Romania, Balkans-north)
      'M442,106 L486,102 L506,120 L500,152 L468,158 L446,150 L438,128 Z'
    ]
  },
  {
    id: 'south-east-eu',
    paths: [
      // Southern Europe (Iberia/Italy/Greece) + Eastern Europe / Russia west
      'M396,152 L428,152 L426,174 L396,172 Z',
      'M442,154 L466,156 L474,180 L462,184 L450,168 Z',
      'M480,158 L508,152 L514,174 L492,184 L482,174 Z',
      'M488,52 L568,46 L610,64 L604,112 L554,132 L508,124 L486,100 Z'
    ]
  },
  {
    id: 'africa',
    paths: [
      'M402,186 L468,184 L512,196 L536,230 L516,278 L494,328 L466,356 L444,352 L434,302 L408,266 L388,232 L392,202 Z',
      'M528,296 L540,294 L536,326 L524,324 Z'
    ]
  },
  {
    id: 'asia',
    paths: [
      'M530,136 L608,68 L698,58 L786,74 L816,108 L784,152 L764,196 L724,226 L682,218 L646,232 L614,204 L574,196 L534,176 Z',
      'M772,158 L792,156 L798,184 L778,192 Z',
      'M686,234 L742,238 L746,258 L692,254 Z'
    ]
  },
  {
    id: 'oceania',
    paths: [
      'M716,282 L788,274 L824,304 L814,344 L768,354 L722,334 Z',
      'M838,342 L856,334 L860,358 L840,368 Z'
    ]
  }
]);

/**
 * ISO 3166-1 / WNS 2-letter code -> { country, regionId }
 * @type {Record<string, { country: string, regionId: string }>}
 */
const WNS_COUNTRY_MAP = Object.freeze({
  HU: { country: 'Magyarország', regionId: 'central-eu' },
  AT: { country: 'Ausztria', regionId: 'central-eu' },
  DE: { country: 'Németország', regionId: 'central-eu' },
  CZ: { country: 'Csehország', regionId: 'central-eu' },
  CS: { country: 'Csehszlovákia', regionId: 'central-eu' },
  SK: { country: 'Szlovákia', regionId: 'central-eu' },
  PL: { country: 'Lengyelország', regionId: 'central-eu' },
  CH: { country: 'Svájc', regionId: 'central-eu' },
  LI: { country: 'Liechtenstein', regionId: 'central-eu' },
  RO: { country: 'Románia', regionId: 'central-eu' },
  SI: { country: 'Szlovénia', regionId: 'central-eu' },
  HR: { country: 'Horvátország', regionId: 'central-eu' },
  RS: { country: 'Szerbia', regionId: 'central-eu' },
  YU: { country: 'Jugoszlávia', regionId: 'central-eu' },
  BA: { country: 'Bosznia-Hercegovina', regionId: 'central-eu' },
  UA: { country: 'Ukrajna', regionId: 'central-eu' },
  GB: { country: 'Egyesült Királyság', regionId: 'west-north-eu' },
  UK: { country: 'Egyesült Királyság', regionId: 'west-north-eu' },
  FR: { country: 'Franciaország', regionId: 'west-north-eu' },
  MC: { country: 'Monaco', regionId: 'west-north-eu' },
  BE: { country: 'Belgium', regionId: 'west-north-eu' },
  NL: { country: 'Hollandia', regionId: 'west-north-eu' },
  LU: { country: 'Luxemburg', regionId: 'west-north-eu' },
  IE: { country: 'Írország', regionId: 'west-north-eu' },
  SE: { country: 'Svédország', regionId: 'west-north-eu' },
  NO: { country: 'Norvégia', regionId: 'west-north-eu' },
  DK: { country: 'Dánia', regionId: 'west-north-eu' },
  FI: { country: 'Finnország', regionId: 'west-north-eu' },
  IS: { country: 'Izland', regionId: 'west-north-eu' },
  IT: { country: 'Olaszország', regionId: 'south-east-eu' },
  VA: { country: 'Vatikán', regionId: 'south-east-eu' },
  SM: { country: 'San Marino', regionId: 'south-east-eu' },
  ES: { country: 'Spanyolország', regionId: 'south-east-eu' },
  PT: { country: 'Portugália', regionId: 'south-east-eu' },
  GR: { country: 'Görögország', regionId: 'south-east-eu' },
  BG: { country: 'Bulgária', regionId: 'south-east-eu' },
  AL: { country: 'Albánia', regionId: 'south-east-eu' },
  MT: { country: 'Málta', regionId: 'south-east-eu' },
  CY: { country: 'Ciprus', regionId: 'south-east-eu' },
  RU: { country: 'Oroszország', regionId: 'south-east-eu' },
  SU: { country: 'Szovjetunió', regionId: 'south-east-eu' },
  BY: { country: 'Fehéroroszország', regionId: 'south-east-eu' },
  EE: { country: 'Észtország', regionId: 'south-east-eu' },
  LV: { country: 'Lettország', regionId: 'south-east-eu' },
  LT: { country: 'Litvánia', regionId: 'south-east-eu' },
  US: { country: 'Egyesült Államok', regionId: 'north-america' },
  CA: { country: 'Kanada', regionId: 'north-america' },
  MX: { country: 'Mexikó', regionId: 'north-america' },
  BR: { country: 'Brazília', regionId: 'south-america' },
  AR: { country: 'Argentína', regionId: 'south-america' },
  CL: { country: 'Chile', regionId: 'south-america' },
  CO: { country: 'Kolumbia', regionId: 'south-america' },
  PE: { country: 'Peru', regionId: 'south-america' },
  CU: { country: 'Kuba', regionId: 'south-america' },
  UY: { country: 'Uruguay', regionId: 'south-america' },
  VE: { country: 'Venezuela', regionId: 'south-america' },
  JP: { country: 'Japán', regionId: 'asia' },
  CN: { country: 'Kína', regionId: 'asia' },
  TW: { country: 'Tajvan', regionId: 'asia' },
  KR: { country: 'Dél-Korea', regionId: 'asia' },
  IN: { country: 'India', regionId: 'asia' },
  TH: { country: 'Thaiföld', regionId: 'asia' },
  VN: { country: 'Vietnám', regionId: 'asia' },
  ID: { country: 'Indonézia', regionId: 'asia' },
  MY: { country: 'Malajzia', regionId: 'asia' },
  SG: { country: 'Szingapúr', regionId: 'asia' },
  PH: { country: 'Fülöp-szigetek', regionId: 'asia' },
  IL: { country: 'Izrael', regionId: 'asia' },
  TR: { country: 'Törökország', regionId: 'asia' },
  IR: { country: 'Irán', regionId: 'asia' },
  MN: { country: 'Mongólia', regionId: 'asia' },
  EG: { country: 'Egyiptom', regionId: 'africa' },
  ZA: { country: 'Dél-Afrika', regionId: 'africa' },
  MA: { country: 'Marokkó', regionId: 'africa' },
  TN: { country: 'Tunézia', regionId: 'africa' },
  DZ: { country: 'Algéria', regionId: 'africa' },
  KE: { country: 'Kenya', regionId: 'africa' },
  NG: { country: 'Nigéria', regionId: 'africa' },
  ET: { country: 'Etiópia', regionId: 'africa' },
  GH: { country: 'Ghána', regionId: 'africa' },
  AU: { country: 'Ausztrália', regionId: 'oceania' },
  NZ: { country: 'Új-Zéland', regionId: 'oceania' }
});

/**
 * Accent-insensitive normalized keyword dictionary for country matching.
 * Ordered with more specific terms first (e.g., Csehszlovákia before Csehország).
 */
const COUNTRY_KEYWORD_RULES = Object.freeze([
  { re: /\b(csehszlovakia|czechoslovakia|ceskoslovensko)\b/, country: 'Csehszlovákia', regionId: 'central-eu', code: 'CS' },
  { re: /\b(magyarorszag|hungary|magyar posta|magyar|hun)\b/, country: 'Magyarország', regionId: 'central-eu', code: 'HU' },
  { re: /\b(ausztria|austria|osterreich|oesterreich)\b/, country: 'Ausztria', regionId: 'central-eu', code: 'AT' },
  { re: /\b(nemetorszag|germany|deutschland|deutsches reich|bundesrepublik|ddr|brd|ndk|nszk)\b/, country: 'Németország', regionId: 'central-eu', code: 'DE' },
  { re: /\b(csehorszag|czechia|czech republic|czech)\b/, country: 'Csehország', regionId: 'central-eu', code: 'CZ' },
  { re: /\b(szlovakia|slovakia|slovensko)\b/, country: 'Szlovákia', regionId: 'central-eu', code: 'SK' },
  { re: /\b(lengyelorszag|poland|polska)\b/, country: 'Lengyelország', regionId: 'central-eu', code: 'PL' },
  { re: /\b(svajc|switzerland|schweiz|suisse|helvetia)\b/, country: 'Svájc', regionId: 'central-eu', code: 'CH' },
  { re: /\b(romania|erdely|posta romana)\b/, country: 'Románia', regionId: 'central-eu', code: 'RO' },
  { re: /\b(szlovenia|slovenia|slovenija)\b/, country: 'Szlovénia', regionId: 'central-eu', code: 'SI' },
  { re: /\b(horvatorszag|croatia|hrvatska)\b/, country: 'Horvátország', regionId: 'central-eu', code: 'HR' },
  { re: /\b(szerbia|serbia|srbija)\b/, country: 'Szerbia', regionId: 'central-eu', code: 'RS' },
  { re: /\b(jugoszlavia|yugoslavia|jugoslavija)\b/, country: 'Jugoszlávia', regionId: 'central-eu', code: 'YU' },
  { re: /\b(ukrajna|ukraine)\b/, country: 'Ukrajna', regionId: 'central-eu', code: 'UA' },
  { re: /\b(liechtenstein)\b/, country: 'Liechtenstein', regionId: 'central-eu', code: 'LI' },
  { re: /\b(egyesult kiralysag|nagy-britannia|nagy britannia|great britain|united kingdom|england|brit)\b/, country: 'Egyesült Királyság', regionId: 'west-north-eu', code: 'GB' },
  { re: /\b(franciaorszag|france|republique francaise)\b/, country: 'Franciaország', regionId: 'west-north-eu', code: 'FR' },
  { re: /\b(hollandia|netherlands|nederland)\b/, country: 'Hollandia', regionId: 'west-north-eu', code: 'NL' },
  { re: /\b(belgium|belgique|belgie)\b/, country: 'Belgium', regionId: 'west-north-eu', code: 'BE' },
  { re: /\b(luxemburg|luxembourg)\b/, country: 'Luxemburg', regionId: 'west-north-eu', code: 'LU' },
  { re: /\b(irorszag|ireland|eire)\b/, country: 'Írország', regionId: 'west-north-eu', code: 'IE' },
  { re: /\b(svedorszag|sweden|sverige)\b/, country: 'Svédország', regionId: 'west-north-eu', code: 'SE' },
  { re: /\b(norvegia|norway|norge)\b/, country: 'Norvégia', regionId: 'west-north-eu', code: 'NO' },
  { re: /\b(dania|denmark|danmark)\b/, country: 'Dánia', regionId: 'west-north-eu', code: 'DK' },
  { re: /\b(finnorszag|finland|suomi)\b/, country: 'Finnország', regionId: 'west-north-eu', code: 'FI' },
  { re: /\b(izland|iceland|island)\b/, country: 'Izland', regionId: 'west-north-eu', code: 'IS' },
  { re: /\b(monaco)\b/, country: 'Monaco', regionId: 'west-north-eu', code: 'MC' },
  { re: /\b(olaszorszag|italy|italia)\b/, country: 'Olaszország', regionId: 'south-east-eu', code: 'IT' },
  { re: /\b(vatikan|vatican|poste vaticane)\b/, country: 'Vatikán', regionId: 'south-east-eu', code: 'VA' },
  { re: /\b(san marino)\b/, country: 'San Marino', regionId: 'south-east-eu', code: 'SM' },
  { re: /\b(spanyolorszag|spain|espana)\b/, country: 'Spanyolország', regionId: 'south-east-eu', code: 'ES' },
  { re: /\b(portugalia|portugal)\b/, country: 'Portugália', regionId: 'south-east-eu', code: 'PT' },
  { re: /\b(gorogorszag|greece|hellas)\b/, country: 'Görögország', regionId: 'south-east-eu', code: 'GR' },
  { re: /\b(bulgaria)\b/, country: 'Bulgária', regionId: 'south-east-eu', code: 'BG' },
  { re: /\b(albania|shqiperia)\b/, country: 'Albánia', regionId: 'south-east-eu', code: 'AL' },
  { re: /\b(malta)\b/, country: 'Málta', regionId: 'south-east-eu', code: 'MT' },
  { re: /\b(szovjetunio|soviet union|ussr|cccp|szu)\b/, country: 'Szovjetunió', regionId: 'south-east-eu', code: 'SU' },
  { re: /\b(oroszorszag|russia|rossiya)\b/, country: 'Oroszország', regionId: 'south-east-eu', code: 'RU' },
  { re: /\b(egyesult allamok|united states|usa|amerikai egyesult allamok)\b/, country: 'Egyesült Államok', regionId: 'north-america', code: 'US' },
  { re: /\b(kanada|canada)\b/, country: 'Kanada', regionId: 'north-america', code: 'CA' },
  { re: /\b(mexiko|mexico)\b/, country: 'Mexikó', regionId: 'north-america', code: 'MX' },
  { re: /\b(brazilia|brazil|brasil)\b/, country: 'Brazília', regionId: 'south-america', code: 'BR' },
  { re: /\b(argentina)\b/, country: 'Argentína', regionId: 'south-america', code: 'AR' },
  { re: /\b(chile)\b/, country: 'Chile', regionId: 'south-america', code: 'CL' },
  { re: /\b(kuba|cuba)\b/, country: 'Kuba', regionId: 'south-america', code: 'CU' },
  { re: /\b(kolumbia|colombia)\b/, country: 'Kolumbia', regionId: 'south-america', code: 'CO' },
  { re: /\b(peru)\b/, country: 'Peru', regionId: 'south-america', code: 'PE' },
  { re: /\b(japan|nippon)\b/, country: 'Japán', regionId: 'asia', code: 'JP' },
  { re: /\b(kina|china|zhongguo)\b/, country: 'Kína', regionId: 'asia', code: 'CN' },
  { re: /\b(india)\b/, country: 'India', regionId: 'asia', code: 'IN' },
  { re: /\b(del-korea|del korea|south korea|korea)\b/, country: 'Dél-Korea', regionId: 'asia', code: 'KR' },
  { re: /\b(thaifold|thailand)\b/, country: 'Thaiföld', regionId: 'asia', code: 'TH' },
  { re: /\b(vietnam)\b/, country: 'Vietnám', regionId: 'asia', code: 'VN' },
  { re: /\b(indonezia|indonesia)\b/, country: 'Indonézia', regionId: 'asia', code: 'ID' },
  { re: /\b(izrael|israel)\b/, country: 'Izrael', regionId: 'asia', code: 'IL' },
  { re: /\b(torokorszag|turkey|turkiye)\b/, country: 'Törökország', regionId: 'asia', code: 'TR' },
  { re: /\b(mongolia)\b/, country: 'Mongólia', regionId: 'asia', code: 'MN' },
  { re: /\b(egyiptom|egypt)\b/, country: 'Egyiptom', regionId: 'africa', code: 'EG' },
  { re: /\b(del-afrika|del afrika|south africa)\b/, country: 'Dél-Afrika', regionId: 'africa', code: 'ZA' },
  { re: /\b(marokko|morocco)\b/, country: 'Marokkó', regionId: 'africa', code: 'MA' },
  { re: /\b(tunezia|tunisia)\b/, country: 'Tunézia', regionId: 'africa', code: 'TN' },
  { re: /\b(kenya)\b/, country: 'Kenya', regionId: 'africa', code: 'KE' },
  { re: /\b(nigeria)\b/, country: 'Nigéria', regionId: 'africa', code: 'NG' },
  { re: /\b(ausztralia|australia)\b/, country: 'Ausztrália', regionId: 'oceania', code: 'AU' },
  { re: /\b(uj-zeland|uj zeland|new zealand)\b/, country: 'Új-Zéland', regionId: 'oceania', code: 'NZ' }
]);

/**
 * Strips Hungarian/Latin diacritics and lowercases text for robust matching.
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeForAtlasMatch(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Returns region label metadata safely.
 * @param {string} regionId
 */
export function getAtlasRegionMeta(regionId) {
  return REGION_MAP.get(regionId) || REGION_MAP.get('unknown');
}

/**
 * Matches a country name string against our known rules.
 * @param {string} rawCountry
 */
function matchCountryByText(rawCountry) {
  const norm = normalizeForAtlasMatch(rawCountry);
  if (!norm) return null;
  for (const rule of COUNTRY_KEYWORD_RULES) {
    if (rule.re.test(norm)) {
      return { country: rule.country, countryCode: rule.code, regionId: rule.regionId };
    }
  }
  return null;
}

/**
 * Infers issuing country and geographical region from a stamp record using:
 * 1. Explicit `stamp.orszag` field
 * 2. `Ország: ...` / `Country: ...` line in `stamp.megjegyzes` (written by Colnect & Gemini AI!)
 * 3. WNS number ISO prefix (e.g. `HU001.02` -> Magyarország)
 * 4. Country keywords in title / series / storage / notes
 *
 * @param {Record<string, any>} stamp
 * @returns {{ country: string, countryCode: string, regionId: string, regionLabel: string, source: 'orszag' | 'notes' | 'wns' | 'keyword' | 'unknown' }}
 */
export function inferStampOrigin(stamp) {
  if (!stamp || typeof stamp !== 'object') {
    return {
      country: 'Ismeretlen ország',
      countryCode: '',
      regionId: 'unknown',
      regionLabel: 'Besorolatlan',
      source: 'unknown'
    };
  }

  // 1. Explicit country field
  const explicit = String(stamp.orszag || '').trim();
  if (explicit) {
    const matched = matchCountryByText(explicit);
    const regionId = matched ? matched.regionId : 'unknown';
    return {
      country: matched ? matched.country : explicit.slice(0, 80),
      countryCode: matched ? matched.countryCode : '',
      regionId,
      regionLabel: getAtlasRegionMeta(regionId)?.label || 'Besorolatlan',
      source: 'orszag'
    };
  }

  // 2. Explicit "Ország: ..." / "Country: ..." in notes
  const notes = String(stamp.megjegyzes || '');
  const noteMatch = notes.match(/(?:^|\n|\s)(?:orsz[aá]g|country)\s*:\s*([^\n;,|·]+)/i);
  if (noteMatch && noteMatch[1]) {
    const noteCountry = noteMatch[1].trim().slice(0, 80);
    const matched = matchCountryByText(noteCountry);
    if (noteCountry) {
      const regionId = matched ? matched.regionId : 'unknown';
      return {
        country: matched ? matched.country : noteCountry,
        countryCode: matched ? matched.countryCode : '',
        regionId,
        regionLabel: getAtlasRegionMeta(regionId)?.label || 'Besorolatlan',
        source: 'notes'
      };
    }
  }

  // 3. WNS number prefix (e.g., HU001.02, DE012.23)
  const wns = String(stamp.wnsSzam || '').trim().toUpperCase();
  const wnsMatch = wns.match(/^([A-Z]{2})\d/);
  if (wnsMatch) {
    const code = wnsMatch[1];
    const info = Object.hasOwn(WNS_COUNTRY_MAP, code) ? WNS_COUNTRY_MAP[code] : null;
    if (info) {
      return {
        country: info.country,
        countryCode: code,
        regionId: info.regionId,
        regionLabel: getAtlasRegionMeta(info.regionId)?.label || 'Besorolatlan',
        source: 'wns'
      };
    }
  }

  // 4. Country keyword fallback across text fields
  const combined = [stamp.megnevezes, stamp.sorozatNeve, stamp.megjegyzes, stamp.hely]
    .filter(Boolean)
    .join(' ');
  const kwMatched = matchCountryByText(combined);
  if (kwMatched) {
    return {
      country: kwMatched.country,
      countryCode: kwMatched.countryCode,
      regionId: kwMatched.regionId,
      regionLabel: getAtlasRegionMeta(kwMatched.regionId)?.label || 'Besorolatlan',
      source: 'keyword'
    };
  }

  return {
    country: 'Ismeretlen ország',
    countryCode: '',
    regionId: 'unknown',
    regionLabel: 'Besorolatlan',
    source: 'unknown'
  };
}

/**
 * Extracts a numeric year (1840–2099) from free-form stamp year strings like "1952", "1952-1954", "ca. 1938".
 * @param {unknown} rawYear
 * @returns {number | null}
 */
export function parseStampYear(rawYear) {
  const str = String(rawYear ?? '').trim();
  if (!str) return null;
  const match = str.match(/\b(18[4-9]\d|19\d{2}|20\d{2})\b/);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) ? num : null;
}

/**
 * Computes chronological decade/era bucket metadata for a numeric year.
 * @param {number | null} year
 */
export function getDecadeInfo(year) {
  if (year === null || !Number.isFinite(year)) {
    return { key: 'undated', label: 'Év nélkül', shortLabel: 'N/A', sortKey: 9999 };
  }
  if (year < 1900) {
    return { key: '1840-1899', label: '1840–1899 (Klasszikus)', shortLabel: '1800-as', sortKey: 1840 };
  }
  const start = Math.floor(year / 10) * 10;
  return {
    key: `${start}s`,
    label: `${start}–${start + 9}`,
    shortLabel: `${start}-es`,
    sortKey: start
  };
}

/**
 * Enriches lightweight stamp records with origin, year, and decade metadata.
 * @param {Array<Record<string, any>>} records
 */
export function buildAtlasDataset(records) {
  const items = [];
  const regionsSet = new Set();
  const countriesSet = new Set();
  const decadesMap = new Map();
  let minYear = null;
  let maxYear = null;
  let identifiedCount = 0;

  for (const r of records || []) {
    if (!r || !r.id) continue;
    const origin = inferStampOrigin(r);
    const yearNum = parseStampYear(r.ev);
    const decade = getDecadeInfo(yearNum);
    const qty = Math.max(1, Number(r.db) || 1);

    regionsSet.add(origin.regionId);
    if (origin.regionId !== 'unknown') {
      countriesSet.add(origin.country);
      identifiedCount += 1;
    }

    if (yearNum !== null) {
      if (minYear === null || yearNum < minYear) minYear = yearNum;
      if (maxYear === null || yearNum > maxYear) maxYear = yearNum;
    }

    const dEntry = decadesMap.get(decade.key) || { ...decade, records: 0, pieces: 0 };
    dEntry.records += 1;
    dEntry.pieces += qty;
    decadesMap.set(decade.key, dEntry);

    items.push({
      id: String(r.id),
      uuid: r.uuid ? String(r.uuid) : '',
      megnevezes: String(r.megnevezes || 'Névtelen bélyeg'),
      ev: String(r.ev || ''),
      yearNum,
      decadeKey: decade.key,
      decadeLabel: decade.label,
      decadeSortKey: decade.sortKey,
      db: qty,
      sorozatNeve: String(r.sorozatNeve || ''),
      tipus: String(r.tipus || ''),
      allapot: String(r.allapot || ''),
      katalogusszam: String(r.katalogusszam || ''),
      wnsSzam: String(r.wnsSzam || ''),
      colnectSzam: String(r.colnectSzam || ''),
      hasImage: Boolean(r.hasImage),
      country: origin.country,
      countryCode: origin.countryCode,
      regionId: origin.regionId,
      regionLabel: origin.regionLabel,
      originSource: origin.source,
      searchText: normalizeForAtlasMatch(
        [
          r.id,
          r.megnevezes,
          r.sorozatNeve,
          r.ev,
          r.katalogusszam,
          r.wnsSzam,
          r.colnectSzam,
          origin.country,
          origin.regionLabel
        ].join(' ')
      )
    });
  }

  const knownRegionsCount = Array.from(regionsSet).filter((id) => id !== 'unknown').length;
  const availableDecades = Array.from(decadesMap.values()).sort((a, b) => a.sortKey - b.sortKey);

  return {
    items,
    totalRecords: items.length,
    totalPieces: items.reduce((sum, it) => sum + it.db, 0),
    identifiedCount,
    knownRegionsCount,
    countriesCount: countriesSet.size,
    minYear,
    maxYear,
    availableDecades
  };
}

/**
 * Formats a year span cleanly, e.g. "1952–1988", "1952", or "Év nélkül".
 * @param {number | null} minYear
 * @param {number | null} maxYear
 */
export function formatYearSpan(minYear, maxYear) {
  if (minYear === null || maxYear === null) return 'Év nélkül';
  return minYear === maxYear ? String(minYear) : `${minYear}–${maxYear}`;
}

/**
 * Maps a region's count relative to the maximum region count into a CSS intensity class.
 * @param {number} count
 * @param {number} maxCount
 * @returns {string}
 */
export function computeHeatLevel(count, maxCount) {
  if (count <= 0 || maxCount <= 0) return 'heat-0';
  const ratio = count / maxCount;
  if (ratio >= 0.7) return 'heat-4';
  if (ratio >= 0.4) return 'heat-3';
  if (ratio >= 0.18) return 'heat-2';
  return 'heat-1';
}

/**
 * Filters and groups an Atlas dataset by regions, countries, or chronological decades.
 *
 * @param {ReturnType<typeof buildAtlasDataset>} dataset
 * @param {{
 *   groupBy?: 'regions' | 'countries' | 'timeline',
 *   regionFilter?: string,
 *   decadeFilter?: string,
 *   search?: string,
 *   sortBy?: 'count-desc' | 'timeline-asc' | 'timeline-desc' | 'name-asc'
 * }} [options]
 */
export function filterAndGroupAtlasDataset(dataset, options = {}) {
  const groupBy = options.groupBy || 'regions';
  const regionFilter = String(options.regionFilter || '');
  const decadeFilter = String(options.decadeFilter || '');
  const sortBy = options.sortBy || (groupBy === 'timeline' ? 'timeline-asc' : 'count-desc');
  const normQuery = normalizeForAtlasMatch(options.search || '');

  // Region totals across search+decade (so map always reflects current search/decade!)
  /** @type {Map<string, { id: string, label: string, shortLabel: string, records: number, pieces: number }>} */
  const regionStats = new Map();
  for (const reg of ATLAS_REGIONS) {
    regionStats.set(reg.id, { id: reg.id, label: reg.label, shortLabel: reg.shortLabel, records: 0, pieces: 0 });
  }

  /** @type {typeof dataset.items} */
  const filteredBySearchAndDecade = [];
  for (const item of dataset.items) {
    if (decadeFilter && item.decadeKey !== decadeFilter) continue;
    if (normQuery && !item.searchText.includes(normQuery)) continue;
    filteredBySearchAndDecade.push(item);
    const rs = regionStats.get(item.regionId) || regionStats.get('unknown');
    if (rs) {
      rs.records += 1;
      rs.pieces += item.db;
    }
  }

  const maxMapRegionCount = Math.max(
    0,
    ...Array.from(regionStats.values())
      .filter((r) => r.id !== 'unknown')
      .map((r) => r.records)
  );

  // Filtered items matching region + search (for decade timeline bars!)
  /** @type {Map<string, { key: string, label: string, shortLabel: string, sortKey: number, records: number, pieces: number }>} */
  const timelineBarsMap = new Map();
  for (const item of dataset.items) {
    if (regionFilter && item.regionId !== regionFilter) continue;
    if (normQuery && !item.searchText.includes(normQuery)) continue;
    const bar = timelineBarsMap.get(item.decadeKey) || {
      key: item.decadeKey,
      label: item.decadeLabel,
      shortLabel: getDecadeInfo(item.yearNum).shortLabel,
      sortKey: item.decadeSortKey,
      records: 0,
      pieces: 0
    };
    bar.records += 1;
    bar.pieces += item.db;
    timelineBarsMap.set(item.decadeKey, bar);
  }
  const timelineBars = Array.from(timelineBarsMap.values()).sort((a, b) => a.sortKey - b.sortKey);
  const maxTimelineBarCount = Math.max(0, ...timelineBars.map((b) => b.records));

  // Final filtered items matching all 3 filters
  const filteredItems = filteredBySearchAndDecade.filter(
    (item) => !regionFilter || item.regionId === regionFilter
  );

  // Group into interactive cards
  /** @type {Map<string, {
   *   key: string,
   *   title: string,
   *   kicker: string,
   *   regionId: string,
   *   sortYear: number,
   *   minYear: number | null,
   *   maxYear: number | null,
   *   records: number,
   *   pieces: number,
   *   countries: Set<string>,
   *   items: typeof dataset.items
   * }>} */
  const groupsMap = new Map();

  for (const item of filteredItems) {
    let key = '';
    let title = '';
    let kicker = '';
    let regionId = item.regionId;
    let sortYear = item.yearNum ?? 9999;

    if (groupBy === 'regions') {
      key = `region:${item.regionId}`;
      title = item.regionLabel;
      kicker = 'Földrajzi régió';
    } else if (groupBy === 'countries') {
      key = `country:${item.regionId}:${item.country}`;
      title = item.country;
      kicker = item.regionLabel;
    } else {
      key = `decade:${item.decadeKey}`;
      title = item.decadeLabel;
      kicker = 'Időrendi korszak';
      regionId = '';
      sortYear = item.decadeSortKey;
    }

    const g = groupsMap.get(key) || {
      key,
      title,
      kicker,
      regionId,
      sortYear,
      minYear: null,
      maxYear: null,
      records: 0,
      pieces: 0,
      countries: new Set(),
      items: []
    };

    g.records += 1;
    g.pieces += item.db;
    if (item.regionId !== 'unknown') {
      g.countries.add(item.country);
    }
    if (item.yearNum !== null) {
      if (g.minYear === null || item.yearNum < g.minYear) g.minYear = item.yearNum;
      if (g.maxYear === null || item.yearNum > g.maxYear) g.maxYear = item.yearNum;
      if (groupBy !== 'timeline' && item.yearNum < g.sortYear) g.sortYear = item.yearNum;
    }
    g.items.push(item);
    groupsMap.set(key, g);
  }

  const groups = Array.from(groupsMap.values()).map((g) => {
    const sortedItems = [...g.items].sort((a, b) => {
      const ya = a.yearNum ?? 9999;
      const yb = b.yearNum ?? 9999;
      if (ya !== yb) return ya - yb;
      return a.megnevezes.localeCompare(b.megnevezes, 'hu');
    });
    return {
      key: g.key,
      title: g.title,
      kicker: g.kicker,
      regionId: g.regionId,
      yearSpan: formatYearSpan(g.minYear, g.maxYear),
      minYear: g.minYear,
      maxYear: g.maxYear,
      sortYear: g.sortYear,
      records: g.records,
      pieces: g.pieces,
      countryCount: g.countries.size,
      previewItems: sortedItems.filter((it) => it.hasImage).slice(0, 4),
      items: sortedItems
    };
  });

  groups.sort((a, b) => {
    if (sortBy === 'timeline-asc') {
      if (a.sortYear !== b.sortYear) return a.sortYear - b.sortYear;
      return a.title.localeCompare(b.title, 'hu');
    }
    if (sortBy === 'timeline-desc') {
      const ya = a.maxYear ?? -1;
      const yb = b.maxYear ?? -1;
      if (ya !== yb) return yb - ya;
      return a.title.localeCompare(b.title, 'hu');
    }
    if (sortBy === 'name-asc') {
      return a.title.localeCompare(b.title, 'hu');
    }
    // count-desc
    if (b.records !== a.records) return b.records - a.records;
    if (b.pieces !== a.pieces) return b.pieces - a.pieces;
    return a.title.localeCompare(b.title, 'hu');
  });

  return {
    filteredItems,
    groups,
    regionStats: Array.from(regionStats.values()),
    maxMapRegionCount,
    timelineBars,
    maxTimelineBarCount
  };
}
