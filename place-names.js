// Names for a point on the map: its country, or the ocean or sea if it is on water.
// Copied from pick-a-place-model/main.js so the story page's tooltip names places
// the same way. If you change one, change the other.

import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";

// d3.geoContains is slow (spherical point-in-polygon), and this runs on every mouse move.
// Precompute each country's lat/lon bounding box and only run the exact test on the
// few countries whose box contains the point.
export function makeCountryLookup(countries) {
  const index = countries.features.map((feature) => ({ feature, bounds: d3.geoBounds(feature) }));

  function inBounds([[west, south], [east, north]], lon, lat) {
    if (lat < south || lat > north) return false;
    // west > east means the box crosses the antimeridian (e.g. Russia, Fiji)
    return west <= east ? lon >= west && lon <= east : lon >= west || lon <= east;
  }

  return function countryAt(lat, lon) {
    for (const { feature, bounds } of index) {
      if (inBounds(bounds, lon, lat) && d3.geoContains(feature, [lon, lat])) return feature.properties.name;
    }
    return null;
  };
}

// Name the ocean (or major enclosed sea) at a point that isn't on land.
// There is no ocean outline data, so this uses simple, approximate boundaries; good for a
// tooltip, not exact near the edges between oceans.
// Enclosed seas come first (rough boxes; only reached for points not on land). The Caspian is
// listed so it isn't mislabeled as an ocean, since it's not inside any country outline.
const SEAS = [
  { name: "Caspian Sea", test: (lat, lon) => lat > 36 && lat < 47.5 && lon > 46 && lon < 55.5 },
  { name: "Black Sea", test: (lat, lon) => lat > 40.5 && lat < 47.5 && lon > 27 && lon < 42 },
  { name: "Mediterranean Sea", test: (lat, lon) => lat >= 30 && lat < 46 && lon > -6 && lon < 37 },
  { name: "Red Sea", test: (lat, lon) => lat > 12.5 && lat < 30 && lon > 32 && lon < 43.5 },
  { name: "Persian Gulf", test: (lat, lon) => lat > 23.5 && lat < 30.5 && lon > 47.5 && lon < 56.5 },
  { name: "Gulf of Mexico", test: (lat, lon) => lat >= 18 && lat < 31 && lon > -98 && lon < -80.5 && !(lat < 21.6 && lon > -90) },
  { name: "Caribbean Sea", test: (lat, lon) => lat > 9 && lat < 22.5 && lon > -89 && lon < -60 && (lon > -84 || lat > 15) },
  { name: "Hudson Bay", test: (lat, lon) => lat > 51 && lat < 64.5 && lon > -95.5 && lon < -77 },
  // Hudson Strait + Ungava Bay: connects Hudson Bay to the Labrador Sea; not open Atlantic
  { name: "Hudson Strait", test: (lat, lon) => lat > 58 && lat < 64.5 && lon >= -77 && lon < -64.5 },
  { name: "Baltic Sea", test: (lat, lon) => lat > 53.5 && lat < 66 && lon > 9.5 && lon < 30.5 && !(lat < 58 && lon < 12) },
];

export function waterAt(lat, lon) {
  for (const sea of SEAS) if (sea.test(lat, lon)) return sea.name;
  if (lat >= 66) return "Arctic Ocean";
  if (lat <= -60) return "Southern Ocean";

  // Indian Ocean: east of Africa (20°E south of the Cape), west of Indonesia and Tasmania.
  if (lon >= 20 && lon < 147 && lat < 31) {
    if (lat < -10 || lon < 100) return "Indian Ocean"; // incl. Arabian Sea, Bay of Bengal
    if (lat < -7.5 && lon < 130) return "Indian Ocean"; // south of Java / Lesser Sunda Islands
  }

  // Atlantic vs Pacific: a longitude inside the Americas at this latitude.
  // Water east of it is Atlantic, west of it is Pacific.
  const americas =
    lat < -55 ? -67 : // Drake Passage: Cape Horn meridian
    lat < -5 ? -70 :
    lat < 8 ? -77 :
    lat < 10 ? -80 : // Panama
    lat < 14 ? -85 :
    lat < 17 ? -94 :
    -100;
  const atlanticEast = lat < 31 ? 20 : 45; // Africa's west coast / Europe
  if (lon > americas && lon < atlanticEast) return "Atlantic Ocean";
  if (lon >= 100 || lon <= americas) return "Pacific Ocean";
  return null;
}
