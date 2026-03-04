/**
 * company-name.js — Clean Hungarian company names for Apollo/org search.
 *
 * Strips legal suffixes (Kft, Zrt, etc.) and business descriptors
 * (Ipari és Szolgáltató, Kereskedelmi, etc.) that waste tokens and
 * prevent Apollo from matching.
 */

/**
 * Clean company name for Apollo search and org enrichment.
 * @param {string} name - Raw beneficiary name from GINOP
 * @returns {string} - Cleaned name suitable for search
 */
export function cleanCompanyName(name) {
  if (!name || typeof name !== 'string') return '';
  let cleaned = name.trim();

  // 1. Expand long legal forms to short (in case spelled out)
  cleaned = cleaned
    .replace(/Korlátolt Felelősségű Társaság/gi, '')
    .replace(/Korlátolt Felelősségü Társaság/gi, '')
    .replace(/Betéti Társaság/gi, '')
    .replace(/Zártkörűen Működő Részvénytársaság/gi, '')
    .replace(/Zártkörüen Működő Részvénytársaság/gi, '')
    .replace(/Nyilvánosan Működő Részvénytársaság/gi, '')
    .replace(/Közkereseti Társaság/gi, '');

  // 2. Strip location/legal phrases
  const phrases = [
    'Magyarország',
    'Hungary',
    'Ipari és Szolgáltató',
    'Építőipari Szolgáltató',
    'Épitőipari Szolgáltató', // typo variant
    'Kereskedelmi és Szolgáltató',
    'Kereskedelmi és Forgalmazó',
  ];
  for (const p of [...phrases].sort((a, b) => b.length - a.length)) {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, 'giu'), '');
  }

  // 3. Strip legal suffixes (Kft, Zrt, Bt, Nyrt, Kkt)
  cleaned = cleaned
    .replace(/\b(Kft\.?|Zrt\.?|Bt\.?|Nyrt\.?|Kkt\.?)\s*$/i, '')
    .replace(/\b(Kft\.?|Zrt\.?|Bt\.?|Nyrt\.?|Kkt\.?)\b/gi, '');

  // 4. Strip common Hungarian business descriptors (single words)
  const descriptors = [
    'Nagykereskedelmi', 'Kiskereskedelmi',
    'Csomagolástechnikai', 'Rendszerinformatikai',
    'Kompresszorforgalmazó', 'Létesítményüzemeltető',
    'Ingatlanfejlesztő', 'Ingatlankezelő',
    'Vendéglátóipari', 'Környezetvédelmi', 'Élelmiszeripari',
    'Belsőépítészeti', 'Szállítmányozó',
    'Automatizálási', 'Hőszigetelőüveggyártó',
    'Kereskedelmi', 'Szolgáltató', 'Építőipari', 'Forgalmazó',
    'Vendéglátó', 'Idegenforgalmi', 'Gyógyszerészeti',
    'Egészségügyi', 'Szemorvosi', 'Fogorvosi',
    'Logisztikai', 'Biztosítási', 'Fuvarozási',
    'Cukrászati', 'Bútorgyártó', 'Csomagolási',
    'Kivitelező', 'Értékesítő', 'Fejlesztő',
    'Tanácsadó', 'Üzemeltető', 'Szerelőipari',
    'Rugógyártó', 'Papíripari', 'Sütőipari',
    'Fémipari', 'Faipari', 'Innovációs',
    'Mérnöki', 'Termelő', 'Beruházó',
    'Tervező', 'Reklám', 'Marketing', 'Pénzügyi',
    'Építő', 'Ipari', 'Gyártó', 'Szerviz',
    'Orvosi', 'Kutató', 'Alkusz', 'Cukrász',
    'Mérnök', 'Iroda', 'Könyvszakértő', 'Adótanácsadó',
    'Tüzelőanyag', 'Építőanyag', 'Épitőanyag',
    'Hobbiállat', 'Felszerelés', 'Alapanyag', 'Dekoráció',
    'Villamossági', 'Betonelem',
  ];
  for (const desc of [...descriptors].sort((a, b) => b.length - a.length)) {
    const escaped = desc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, 'giu'), '');
  }

  // 5. Strip filler words, conjunctions, punctuation
  cleaned = cleaned
    .replace(/(?:^|\s)és(?:\s|$)/gi, ' ')
    .replace(/(?:^|\s)ÉS(?:\s|$)/g, ' ')
    .replace(/&amp;/g, ' ')
    .replace(/&/g, ' ')
    .replace(/["""„]/g, '')
    .replace(/[,:;()]/g, ' ')
    .replace(/\s*-\s*/g, ' ');

  // 6. Collapse whitespace, trim, remove trailing/leading punctuation and orphan hyphens
  cleaned = cleaned
    .replace(/\s+/g, ' ')
    .replace(/[\s,\-–]+$/g, '')
    .replace(/^[\s,\-–]+/g, '')
    .replace(/\s*-\s*$/g, '')
    .replace(/^\s*-\s*/g, '')
    .trim();

  return cleaned;
}
