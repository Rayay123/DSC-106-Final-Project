// Alert markers: a "!" warning sign pointing at the largest-gap square in each area.
// Copied from pick-a-place-model/main.js (ALERT_AREAS) so the story page marks the
// same squares. If you change the areas in one, change them in the other.

import * as d3 from "https://cdn.jsdelivr.net/npm/d3@7/+esm";
import { waterAt } from "./place-names.js";

//   label:     shown on the map as "label: +gap"
//   countries: the area is the land of these countries (a square counts if its center is inside)
//   water:     ...or open water with this name (see waterAt)
//   test:      ...or any custom (cell) => boolean
//   region:    rough lat/lon pre-filter so the (slow) outline check only runs on nearby squares
//   side:      which side of the badge the label prefers ("right" by default); it still
//              flips if it would run off the edge of the map
//   pick:      "largest" (default) or "lowest" gap
function alertAreas(countries, countryAt) {
  // Canada's Arctic islands: every piece of Canada's outline except the mainland (the piece
  // with the most points) and the southern islands (Newfoundland, Vancouver Island, ...).
  const parts = countries.features.find((f) => f.properties.name === "Canada").geometry.coordinates;
  const mainland = d3.greatest(parts, (p) => p[0].length);
  const canadianArcticIslands = {
    type: "MultiPolygon",
    coordinates: parts.filter((p) => p !== mainland && d3.max(p[0], ([, lat]) => lat) > 60),
  };

  return [
    { label: "Antarctica", countries: ["Antarctica"], region: (cell) => cell.lat < -60 },
    {
      label: "Australia", countries: ["Australia"],
      region: (cell) => cell.lat < -8 && cell.lat > -45 && cell.lon > 110 && cell.lon < 156,
    },
    {
      label: "Saudi Arabia", countries: ["Saudi Arabia"],
      region: (cell) => cell.lat > 15 && cell.lat < 33 && cell.lon > 34 && cell.lon < 56,
    },
    {
      // The hotspot spans several countries (Mauritania, Mali, Algeria), so it's labeled by region.
      label: "NW Africa",
      countries: ["Morocco", "W. Sahara", "Algeria", "Tunisia", "Mauritania", "Mali",
        "Senegal", "Gambia", "Guinea-Bissau", "Guinea"],
      region: (cell) => cell.lat > 8 && cell.lat < 38 && cell.lon > -20 && cell.lon < 12,
      side: "left", // the right side is crowded by the Saudi Arabia marker
    },
    {
      label: "South Africa", countries: ["South Africa"],
      region: (cell) => cell.lat < -20 && cell.lat > -36 && cell.lon > 15 && cell.lon < 34,
      side: "left",
    },
    {
      // The Canadian Arctic Archipelago: Canada's Arctic islands plus the channels between them.
      label: "Canadian Arctic",
      test: (cell) =>
        d3.geoContains(canadianArcticIslands, [cell.lon, cell.lat]) ||
        (!countryAt(cell.lat, cell.lon) &&
          cell.lat >= 70 && cell.lat <= 80 && cell.lon >= -120 && cell.lon <= -80),
      region: (cell) => cell.lat > 60 && cell.lon > -125 && cell.lon < -60,
      side: "left", // the right side is crowded by the Atlantic marker
    },
    {
      // The North Atlantic "warming hole", where high emissions end up cooler than low.
      label: "Atlantic Ocean", water: "Atlantic Ocean", pick: "lowest",
      region: (cell) => cell.lat > -60 && cell.lat < 66 && cell.lon > -100 && cell.lon < 45,
    },
  ];
}

// Returns one marker per area: { label, cell, gap, side, pick, cells }, where
// cell is the area's most extreme square and cells are all the area's squares
// (for the area's average).
export function findAlerts(cells, countries, countryAt, gapOf) {
  return alertAreas(countries, countryAt).map(({
    label, countries: names, water, test, region, side = "right", pick = "largest",
  }) => {
    const shapes = names ? countries.features.filter((f) => names.includes(f.properties.name)) : [];
    const inArea =
      test ? test :
      names ? (c) => shapes.some((shape) => d3.geoContains(shape, [c.lon, c.lat])) :
      (c) => !countryAt(c.lat, c.lon) && waterAt(c.lat, c.lon) === water;
    const choose = pick === "lowest" ? d3.least : d3.greatest;
    const areaCells = cells.filter((c) => region(c) && inArea(c));
    const cell = choose(areaCells, gapOf);
    return { label, cell, gap: gapOf(cell), side, pick, cells: areaCells };
  });
}
