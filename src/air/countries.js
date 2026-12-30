// Which country an aircraft is registered in, from its 24-bit address: ICAO gives each state a block of
// addresses (Annex 10, Volume III, Chapter 9). [first address, how many leading bits are fixed, ISO code].

const BLOCKS = [
  // 12-bit blocks and larger: the first hex digits say it all
  [0x100000, 4, 'ru'], [0x300000, 6, 'it'], [0x340000, 6, 'es'], [0x380000, 6, 'fr'], [0x3c0000, 6, 'de'],
  [0x400000, 6, 'gb'], [0xa00000, 4, 'us'], [0xc00000, 6, 'ca'], [0x7c0000, 6, 'au'], [0x780000, 6, 'cn'], [0x800000, 6, 'in'], [0x840000, 6, 'jp'],
  [0xe00000, 6, 'ar'], [0xe40000, 6, 'br'],
  // Africa
  [0x004000, 14, 'zw'], [0x006000, 12, 'mz'], [0x008000, 9, 'za'], [0x010000, 9, 'eg'], [0x018000, 9, 'ly'], [0x020000, 9, 'ma'], [0x028000, 9, 'tn'],
  [0x030000, 14, 'bw'], [0x032000, 12, 'bi'], [0x034000, 12, 'cm'], [0x035000, 14, 'km'], [0x036000, 12, 'cg'], [0x038000, 12, 'ci'], [0x03e000, 12, 'ga'],
  [0x040000, 12, 'et'], [0x042000, 12, 'gq'], [0x044000, 12, 'gh'], [0x046000, 12, 'gn'], [0x048000, 14, 'gw'], [0x04a000, 14, 'ls'], [0x04c000, 12, 'ke'],
  [0x050000, 12, 'lr'], [0x054000, 12, 'mg'], [0x058000, 12, 'mw'], [0x05a000, 14, 'mv'], [0x05c000, 12, 'ml'], [0x05e000, 14, 'mr'], [0x060000, 14, 'mu'],
  [0x062000, 12, 'ne'], [0x064000, 12, 'ng'], [0x068000, 12, 'ug'], [0x06a000, 12, 'qa'], [0x06c000, 12, 'cf'], [0x06e000, 12, 'rw'], [0x070000, 12, 'sn'],
  [0x074000, 14, 'sc'], [0x076000, 14, 'sl'], [0x078000, 12, 'so'], [0x07a000, 14, 'sz'], [0x07c000, 12, 'sd'], [0x080000, 12, 'tz'], [0x084000, 12, 'td'],
  [0x088000, 12, 'tg'], [0x08a000, 12, 'zm'], [0x08c000, 12, 'cd'], [0x090000, 12, 'ao'], [0x094000, 14, 'bj'], [0x096000, 14, 'cv'], [0x098000, 14, 'dj'],
  [0x09a000, 12, 'gm'], [0x09c000, 12, 'bf'], [0x09e000, 14, 'st'], [0x0a0000, 9, 'dz'],
  // the Caribbean, Central and South America
  [0x0a8000, 12, 'bs'], [0x0aa000, 14, 'bb'], [0x0ab000, 14, 'bz'], [0x0ac000, 11, 'co'], [0x0ae000, 12, 'cr'], [0x0b0000, 12, 'cu'], [0x0b2000, 12, 'sv'],
  [0x0b4000, 12, 'gt'], [0x0b6000, 12, 'gy'], [0x0b8000, 12, 'ht'], [0x0ba000, 12, 'hn'], [0x0bc000, 14, 'vc'], [0x0be000, 12, 'jm'], [0x0c0000, 12, 'ni'],
  [0x0c2000, 12, 'pa'], [0x0c4000, 12, 'do'], [0x0c6000, 12, 'tt'], [0x0c8000, 12, 'sr'], [0x0ca000, 14, 'ag'], [0x0cc000, 14, 'gd'], [0x0d0000, 9, 'mx'],
  [0x0d8000, 9, 've'], [0xe80000, 12, 'cl'], [0xe84000, 12, 'ec'], [0xe88000, 12, 'py'], [0xe8c000, 12, 'pe'], [0xe90000, 12, 'uy'], [0xe94000, 12, 'bo'],
  [0xc8c000, 14, 'lc'],
  // Europe
  [0x201000, 14, 'na'], [0x202000, 14, 'er'],
  [0x440000, 9, 'at'], [0x448000, 9, 'be'], [0x450000, 9, 'bg'], [0x458000, 9, 'dk'], [0x460000, 9, 'fi'], [0x468000, 9, 'gr'], [0x470000, 9, 'hu'],
  [0x478000, 9, 'no'], [0x480000, 9, 'nl'], [0x488000, 9, 'pl'], [0x490000, 9, 'pt'], [0x498000, 9, 'cz'], [0x4a0000, 9, 'ro'], [0x4a8000, 9, 'se'],
  [0x4b0000, 9, 'ch'], [0x4b8000, 9, 'tr'], [0x4c0000, 9, 'rs'], [0x4c8000, 14, 'cy'], [0x4ca000, 12, 'ie'], [0x4cc000, 12, 'is'], [0x4d0000, 14, 'lu'],
  [0x4d2000, 14, 'mt'], [0x4d4000, 14, 'mc'], [0x500000, 14, 'sm'], [0x501000, 14, 'al'], [0x501c00, 14, 'hr'], [0x502c00, 14, 'lv'], [0x503c00, 14, 'lt'],
  [0x504c00, 14, 'md'], [0x505c00, 14, 'sk'], [0x506c00, 14, 'si'], [0x507c00, 14, 'uz'], [0x508000, 9, 'ua'], [0x510000, 14, 'by'], [0x511000, 14, 'ee'],
  [0x512000, 14, 'mk'], [0x513000, 14, 'ba'], [0x514000, 14, 'ge'], [0x515000, 14, 'tj'], [0x516000, 14, 'me'],
  // the Middle East and Asia
  [0x600000, 14, 'am'], [0x600800, 14, 'az'], [0x601000, 14, 'kg'], [0x601800, 14, 'tm'], [0x680000, 14, 'bt'], [0x681000, 14, 'fm'], [0x682000, 14, 'mn'],
  [0x683000, 14, 'kz'], [0x684000, 14, 'pw'], [0x700000, 12, 'af'], [0x702000, 12, 'bd'], [0x704000, 12, 'mm'], [0x706000, 12, 'kw'], [0x708000, 12, 'la'],
  [0x70a000, 12, 'np'], [0x70c000, 14, 'om'], [0x70e000, 12, 'kh'], [0x710000, 9, 'sa'], [0x718000, 9, 'kr'], [0x720000, 9, 'kp'], [0x728000, 9, 'iq'],
  [0x730000, 9, 'ir'], [0x738000, 9, 'il'], [0x740000, 9, 'jo'], [0x748000, 9, 'lb'], [0x750000, 9, 'my'], [0x758000, 9, 'ph'], [0x760000, 9, 'pk'],
  [0x768000, 9, 'sg'], [0x770000, 9, 'lk'], [0x778000, 9, 'sy'], [0x880000, 9, 'th'], [0x888000, 9, 'vn'], [0x890000, 12, 'ye'], [0x894000, 12, 'bh'],
  [0x895000, 14, 'bn'], [0x896000, 12, 'ae'], [0x897000, 14, 'sb'], [0x898000, 12, 'pg'], [0x899000, 14, 'tw'], [0x8a0000, 9, 'id'],
  // the Pacific
  [0x900000, 14, 'mh'], [0x901000, 14, 'ck'], [0x902000, 14, 'ws'], [0xc80000, 9, 'nz'], [0xc88000, 12, 'fj'], [0xc8a000, 14, 'nr'], [0xc8d000, 14, 'to'],
  [0xc8e000, 14, 'ki'], [0xc90000, 14, 'vu'], [0xc91000, 14, 'ad'], [0xc92000, 14, 'dm'], [0xc93000, 14, 'kn'], [0xc94000, 14, 'ss'],
  [0xc95000, 14, 'tl'], [0xc97000, 14, 'tv'],
];

// Blocks inside a bigger one: these are looked at first.
const INSIDE = [[0x789000, 12, 'hk']];

const RANGES = BLOCKS.map(([start, bits, code]) => ({ start, end: start + 2 ** (24 - bits) - 1, code })).sort((a, b) => a.start - b.start);

export const COUNTRY_CODES = [...new Set([...RANGES.map((r) => r.code), ...INSIDE.map((b) => b[2])])].sort();

/** The ISO code of the country an address belongs to ("a1b2c3" -> "us"), or null. */
export function countryOf(hex) {
  if (!/^[0-9a-f]{6}$/i.test(String(hex))) return null; // "~" marks an address that isn't an aircraft's own
  const n = parseInt(hex, 16);
  for (const [start, bits, code] of INSIDE) if (n >= start && n < start + 2 ** (24 - bits)) return code;
  let lo = 0, hi = RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (n < RANGES[mid].start) hi = mid - 1;
    else if (n > RANGES[mid].end) lo = mid + 1;
    else return RANGES[mid].code;
  }
  return null;
}
